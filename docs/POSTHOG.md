# PostHog — Product Analytics & Feature Flags

> **Maintenance contract:** this document is the single source of truth for
> QuickMind's analytics. **Any change to events, flags, identity, or privacy
> rules MUST update this file in the same commit.** If code and this doc
> disagree, treat it as a bug.

Project: PostHog **US Cloud** · host `https://us.i.posthog.com` · project key `phc_…` (write-only, safe in clients).

---

## 1. Architecture

**Zero-dependency clients.** No PostHog SDK. Two small modules speak the plain
HTTP API (`/batch/` for events, `/decide/?v=3` for flags):

| Module | Runs in | Identity | Notes |
|---|---|---|---|
| `server/analytics.js` | the API on AWS ECS | the user's DB UUID | per-user 60s flag cache |
| `desktop/lib/analytics.js` | Electron main | anonymous per-install device UUID | flags prefetched at launch + every 5 min |

Shared behavior: events batch (flush every 10 s or 20 events), never throw into
a request path, and no-op entirely unless `POSTHOG_API_KEY` is set.

**Config** (root `.env` for desktop dev; on the server `POSTHOG_API_KEY` is an
AWS Secrets Manager entry — `quickmind/<env>/POSTHOG_API_KEY`, listed in
Terraform's `secret_env_names` — injected into the ECS task;
`POSTHOG_API_KEY`/`POSTHOG_HOST` are whitelisted into the packaged client env
via `desktop/scripts/make-client-env.js`):

```bash
POSTHOG_API_KEY=phc_xxxxxxxx
POSTHOG_HOST=https://us.i.posthog.com
```

## 2. Privacy contract (absolute)

Events carry **names, counts, durations, booleans, and short enums only** —
never transcript text, dictation content, commands, filenames, screen context,
emails, or names. Enforced mechanically, not by convention:

- A sanitizer in both modules **drops content-shaped keys**
  (`text|content|transcript|command|question|prompt|answer|summary|title|filename|name|email|body|message|notes|glossary|screen|context`)
  and any string over 60 chars; objects/arrays are dropped (except sanitized `$set`).
- Desktop identity is a **random UUID** minted per install (`telemetryDeviceId`
  in electron-store) — never derived from personal data.
- **Session replay is never used.**
- **Always on.** The Settings toggle ("Share anonymous usage stats",
  `telemetryEnabled`) was removed in 2026-09; a stale `false` in an older
  install's store is ignored. The sanitizer, not a switch, is what keeps this
  acceptable.
- User content lives only in our own database. If operator access to content is
  ever needed (support/debugging), that is an admin-view + consent problem on
  our DB — **content never goes to PostHog.**

## 3. Identity model

- **Server events** → `distinct_id` = user's DB UUID.
- **Desktop events** → `distinct_id` = anonymous device UUID.
- **Linking:** on sign-in (`postAuthSync`, `desktop/ipc/auth.js`) the desktop
  emits `$create_alias` (user UUID ↔ device UUID) so PostHog merges both
  streams into one person → the per-user journey view.
- **Person properties (`$set`, sanitized like everything else):**
  - `plan` (`free|pro|max`) — stamped by `server/planGate.js` on limit checks
    and by the Stripe webhook on subscription changes. Enables plan-filtered
    charts and plan-targeted flag rollouts.
  - Desktop events also carry `platform` and `app_version` as event properties.

> Funnels follow one person across steps — use **desktop** events for
> funnel steps (e.g. `meeting_stopped`, not `meeting_summarized`) unless you
> know identities are merged.

## 4. Event catalog

### Desktop (`desktop/lib/analytics.js` callers)
| Event | Fired | Properties | Answers |
|---|---|---|---|
| `app_launched` | app ready (`main.js`) | platform, app_version | DAU / retention |
| `sign_in` | auth sync success (`ipc/auth.js`) | — | funnel top |
| `dictation_completed` | paste complete (`ipc/pill.js`) | `total_ms` (mic-open→paste, includes talk time), `processing_ms` (stop-talking→text-ready), `chars` | dictation usage + the latency regression metric |
| `dictation_cancelled` | abort (`ipc/pill.js`) | — | abandon rate |
| `meeting_started` | record start (`ipc/meeting.js`) | `engine` (whisper/mac-native/deepgram), `capture` | meeting funnel |
| `meeting_stopped` | stop (all outcomes incl. summarize failure) | `duration_s`, `segments`, `summarized`, `pending_save` | meeting funnel + failure visibility |
| `meeting_channel_crashed` | local engine crash (`lib/localMeetingStream.js`) | `channel` (mic/system/mac-native), `restarts`, `gave_up`, `exit_code` | field crash telemetry; `mac-native` = SpeechAnalyzer helper died and the recorder fell back to bundled whisper |
| `local_setup_completed` | prepare-local finished (`ipc/meeting.js`) | `ok`, `duration_s` | does the ~150 MB default-engine setup survive real machines? |
| `live_chat_asked` | live-meeting sidebar question | — | sidebar adoption |
| `engine_toggled` | Settings STT mode change (`ipc/settings.js`) | `from`, `to` | every flip to Deepgram = a verdict on local quality |
| `meeting_pending_saved` | summarize failed → transcript saved to disk | `segments`, `duration_s` | durability net fired |
| `meeting_pending_recovered` | disk-saved meeting re-submitted OK | `segments` | durability net succeeded |

### Server (`server/analytics.js` callers)
| Event | Fired | Properties | Answers |
|---|---|---|---|
| `ai_command` | `/api/ai/command` complete (`routes/ai.js`) | `latency_ms`, `command_chars`, `response_chars`, `file_generated`, `skip_save`, `has_history` | AI usage, speed, file-gen rate |
| `ai_command_failed` | pre-stream error (`routes/ai.js`) | `stage` | users seeing error bubbles |
| `quickdot_used` | `/api/ai/quickdot` complete | `command_chars`, `response_chars` | QuickDot adoption |
| `meeting_summarized` | meeting saved (`routes/meetings.js`) | `segments`, `duration_s`, `engine` (local/deepgram), `summary_parse_failed`, `action_items`, `decisions` | meeting volume + engine mix + pipeline health |
| `summary_failed` | summary LLM threw (`routes/meetings.js`) | `stage` | server-side meeting failures |
| `live_notes_failed` | live-notes tick rejected/errored | `stage` (parse/truncated/shrunk/request), bullet counts | live-notes reliability |
| `plan_limit_hit` | any plan-gate denial (`planGate.js`) | `kind`, `code`, `plan` + `$set plan` | **which limit drives upgrades** |
| `subscription_activated` | Stripe checkout completed | `plan` + `$set plan` | conversion |
| `subscription_cancelled` | Stripe subscription deleted | `$set plan: free` | churn |

## 5. Feature flags

Evaluated via `/decide` with the project key. **Fail-safe by construction:** no
key / timeout / missing flag / opt-out → the in-code default. Flags can only
degrade to shipped behavior. Desktop reads are sync from a prefetched cache
(launch + every 5 min); server reads are per-user with a 60 s cache. A flipped
flag reaches running apps within ~5 minutes.

| Flag key | In-code default | ON means | OFF means | Wired in |
|---|---|---|---|---|
| `live-meeting-notes` | **true** | live AI notes tick every ~30 s | desktop skips the cadence; server `/live-notes` returns a cheap no-op (authoritative cost stop, covers stale clients). Live transcript unaffected. | `ipc/meeting.js`, `routes/meetings.js` |
| `meeting-diarization` | **false** | far-end speaker splitting in local meetings | single merged "others" speaker | `ipc/meeting.js` → `localMeetingStream` (env `QM_DIARIZE=1/0` overrides the flag) |

**Creating/flipping:** PostHog → Feature flags → key must match exactly.
`live-meeting-notes` should exist **Enabled @ 100%** (creating it disabled IS
the kill switch). Release conditions can target person properties — e.g.
`plan = max` for staged rollouts.

**Adding a flag:** call `getFlag(key, default)` (desktop, sync) or
`await getFlag(key, default, userId)` (server), pick a conservative default,
and **add it to the table above.**

## 6. Dashboard — "QuickMind Health"

Built in PostHog → Dashboards (pinned). Current tiles:

| Chart | Insight config |
|---|---|
| Activation funnel | Funnels: `app_launched` → `dictation_completed` → `meeting_stopped` (desktop events — same-person chain) |
| Dictation latency p95 | Trends: `dictation_completed`, Property value 95th pct of `total_ms` (add `processing_ms` series for pipeline-only speed) |
| Meeting pipeline failures | Trends: `meeting_channel_crashed` + `live_notes_failed` (success = flat zero) |
| Meetings by engine | Trends: `meeting_summarized`, Total count, breakdown by `engine` |
| AI commands per day | Trends: `ai_command` + `live_chat_asked` + `quickdot_used` |
| AI answer latency p95 | Trends: `ai_command`, Property value 95th pct of `latency_ms` |
| AI failures & files | Trends: `ai_command_failed` + `ai_command` filtered `file_generated = true` |

## 7. Ops runbook

- **Event missing from an insight picker:** PostHog only lists event names it
  has *received once*. Success events self-register through use; failure events
  need a one-off registration:
  ```powershell
  $key = "phc_…"
  Invoke-RestMethod -Uri "https://us.i.posthog.com/capture/" -Method Post -ContentType "application/json" -Body (@{api_key=$key; event="EVENT_NAME"; distinct_id="setup-test"; properties=@{is_test=$true}} | ConvertTo-Json)
  ```
  Test events are tagged `is_test: true` under identity `setup-test`.
- **Kill live notes in an emergency:** Feature flags → `live-meeting-notes` →
  Disable. Cost stops server-side within ~60 s (server cache TTL); desktop
  cadences stop within ~5 min.
- **Left-over template insights** (Generations by HTTP status, Cost by model,
  Traces…): PostHog's LLM-observability template — we don't emit `$ai_*`
  events; safe to delete.
- **The wizard / autocapture / session replay:** deliberately unused. Don't
  enable — see the privacy contract.

## 8. Deliberately NOT done (with reasons)

- **Content to PostHog** — never (privacy contract, §2).
- **Session replay** — app windows display transcripts; radioactive.
- **Data-warehouse Supabase connection** — would grant the vendor read access
  to user content; if ever needed, a read-only role over non-content tables.
  Stripe warehouse connect is fine post-launch.
- **Per-segment / per-keystroke events** — volume with no decision attached.

## 9. Change log

- **2026-07-17** — Phase 1: zero-dep event spine (server + desktop), privacy
  sanitizer, opt-out toggle, first events, QuickMind Health dashboard.
- **2026-07-20** — Phase 2a: identity alias at sign-in, `$set` person
  properties (plan), monetization events (plan limits, Stripe lifecycle),
  reliability events (local setup, processing_ms, cancels, engine toggles);
  meeting durability events (`meeting_pending_saved/recovered`).
- **2026-07-21** — AI-surface events (`quickdot_used`, `ai_command_failed`);
  AI dashboard tiles; **Phase 2b: feature flags** (`live-meeting-notes`,
  `meeting-diarization`).
