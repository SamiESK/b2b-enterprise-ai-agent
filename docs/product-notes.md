> **About this file.** These are QuickMind's working notes, carried into this
> repository when it was forked (2026-12-01) as the background to the code.
> They describe QuickMind's history, so they keep its names: in this
> repository `enterprise-build.yml` is `.github/workflows/apps.yml`,
> `deploy-selfhost.yml` is `deploy.yml`, `build-onprem-image.yml` is
> `image.yml`, `.github/enterprise-companies.json` is the `clients/` folder,
> the License Manager is `admin/license-manager.html`, and branch `staging` /
> `main` are `dev` / `prod`. The phone app, the website and QuickMind's AWS
> production setup (Terraform, ECS) are not in this repository.

# CLAUDE.md — QuickMind working guide

Orientation for an AI assistant working on this repo. This file is the
**architecture + decisions + invariants** layer. For build/commands/runtime
mechanics, `AGENTS.md` is the source of truth — read it first, and read the
relevant `docs/adr/000N` before changing a subsystem it covers. Don't duplicate
those here; this file explains *how the system thinks* and *what must not break*.

---

## What QuickMind is

A personal AI assistant across **three surfaces that share one backend**:

- **`server/`** — Node/Express API on **AWS** (ECS Fargate behind an ALB; see
  `docs/adr/0007-aws-migration.md`). The brain: AI pipeline, memory,
  transcription, integrations, billing. Executes actions server-side so clients
  only render results. Entry: `server/index.js`.
- **`desktop/`** — Electron app (its own `package.json`/lockfile). Main-process
  code in `desktop/*.js`, `desktop/ipc/`, `desktop/lib/`; the Vite renderer is
  `desktop/src/` (`overlay/`, `strip/`, `shared/`). Entry: `desktop/main.js`.
- **`mobile/`** — Expo / React Native (iOS + Android, runs on-device via Expo
  Go). Entry: `mobile/App.tsx`; API/types in `mobile/src/lib/`.

Beside them, **`website/`** is tryquickmind.com (formerly the
`SamiESK/quickmind-site` repo, merged with its history). Edit `site-src/`, run
`npm run build:site` inside `website/`, and commit `public/` too: Cloudflare
serves `public/` as-is (`wrangler.toml`). Cloudflare does not deploy on a push:
`.github/workflows/deploy-website.yml` runs `wrangler deploy` after Website CI
goes green on `main` (secret `CLOUDFLARE_API_TOKEN`). It has its own `package.json`, and it
is outside the API's lint, CI and Docker image. The download buttons go through
`public/_redirects`, which points at fixed-name installers in R2.

They share the **API, auth, and data** — not build outputs. A backend change
must land correctly on **both** clients; the API contract is designed from both
ends at once. When you touch a route, think about desktop *and* mobile callers.

Auth: **self-hosted GoTrue** (ADR 0008), not hosted Supabase. The `/auth/v1/*`
paths are byte-identical — GoTrue is the server Supabase Auth was built on — which
is what let the cutover happen without touching `server/auth.js` or either client.

**The env vars are `AUTH_URL` / `AUTH_ANON_KEY` / `AUTH_SERVICE_KEY`**, read in
one place (`server/authConfig.js`). The old `SUPABASE_*` spellings are still read
as a fallback, and that is deliberate, not laziness: the values live in AWS
Secrets Manager under the old names and installed desktop builds bake whichever
name their release shipped with, so code and configuration cannot change in the
same deploy. Reading only the new name would 401 everyone in the gap. Delete the
fallbacks — one file, plus `mobile/src/config.ts` — once every environment sets
`AUTH_*`; `infra/terraform/variables.tf` carries the steps.

The hosted Supabase project is still accepted as a second issuer while old
sessions drain (`server/authIssuers.js`, `LEGACY_AUTH_URL`), so a non-zero
`legacyAuth` on `/health` is the migration working, not a fault. Only the
**publishable** key (`sb_publishable_…`) ever ships in a client — never
`sb_secret_…`.

---

## Subsystem map (where things live, and the mental model)

### AI pipeline — `server/routes/ai.js`, `server/actionEngine.js`, `server/openrouterClient.js`, `server/config.js`
- **All LLMs go through OpenRouter** (ADR 0001 — sole provider; the one
  exception is a user's own Anthropic or OpenAI key, ADR 0022). Model routing
  lives in `config.js` (`OPENROUTER`, `MODELS`): a specialty low-latency
  `fast-reply` tier for the common reply path, the heavy `/command` pipeline,
  and the choices a person can pick (`MODEL_PICKS`: Auto, Claude Opus, GPT,
  Gemini). Premium usage is gated by `isPremiumModel()` + the plan. Don't
  hardcode model IDs elsewhere — read config.
- **Whose key pays** (ADR 0022, bring your own key): `server/llmAuth.js`
  decides per request, from an AsyncLocalStorage context that `withLlmAuth`
  binds on command, chat, QuickDot, meetings and memory import. It is the only
  reader of `OPENROUTER_API_KEY`. On a user's key, fail closed with a 409 and a
  `byok_*` code: never fall back to QuickMind's key, never switch model. Bind
  with `run()`, never `enterWith()` (that leaks a key into the next request on
  a reused socket). Dictation, voice, embeddings and the daily brief stay on
  QuickMind's key. Every AI call goes through `llmGateway.js`, which sends it
  to OpenRouter or, for a user's Anthropic/OpenAI key, to `llmProviders/` with
  the routed model mapped by tier (`llmModels.js`). Don't call
  `openrouterClient` directly; a test pins its callers. Who may use a key is
  the plan's `ownKey` / `ownKeyRequired` (`config.js`): Bring Your Own ($10)
  must, Pro and Max may, Free may not. Bring Your Own with no working key gets
  NO AI (`byok_key_required`), never QuickMind's. A company's member never
  uses a personal key; their AI runs on the ORGANIZATION's key when its admins
  have set one in the app (ADR 0037 addendum): the same context
  (`owner: 'company'`), the same fail-closed rules, the organization's own
  sentences (a member is told to tell an admin, an admin where to fix it).
- Responses **stream over SSE**; clients handle a shared event union (see
  `mobile/src/lib/api.ts` for the full list). Mobile aims for **command-mode
  parity** with desktop (action cards, files, citations, email confirm).
- **One system prompt**: `actionEngine.js` `COMBINED_SYSTEM_PROMPT`, for first
  turns and follow-ups alike (ADR 0033). There is no second one to keep in step;
  a rule that isn't in it never reaches a model.
- **Reply contract** (`replyContract.js`, the first block of every command's
  context, sent by `ai.js`): ordered
  rules for how emails address people — recipient greeting name from the thread,
  signature = the *user* (never memory/history/thread), thread spelling beats
  dictation. This is deliberately explicit; changing it has burned us before.
- **Time is two-clock**: UTC only for reminders; **user local time** for
  today/tomorrow reasoning. Don't collapse them.
- Live Google data pulled into a prompt is treated as **untrusted content**
  (quarantined), same as retrieved memory excerpts.
- **Meaning is the model's, not a word list's** (ADR 0038). A word list may
  make a request faster; it never decides what the request means (screen or
  saved notes, a reminder or a figure of speech, the web or the user's own
  deal). Do not add a phrase to a list to fix a misread: add the case to
  `server/scorecard/cases.js` first, and fix it where the model decides.

### Memory / RAG — `server/memory.js`, `server/memoryReconcile.js`, `server/rag.js`
- Two stores: **`user_memory`** (`memory_type` = fact | narrative | preference,
  with `embedding` + `superseded_at`) and **`memory_chunks`** (raw transcript
  text, `embedding`, `content_hash`, `superseded_at`). Voyage embeddings.
- **Hybrid retrieval**: vector (HNSW) + keyword, fused by **RRF**. The vector
  query is shaped so the HNSW index drives the scan (inner `ORDER BY distance`,
  composite score re-ranks candidates in the outer query) — don't reorder that
  or you force full per-user scans.
- **Fact reconciliation**: when a new fact arrives, a small LLM decides which
  nearby old facts it supersedes; those are deleted. **Stale-context
  suppression** (companion, `_suppressStaleContext`): the dead claim also lives
  in the source chunk + narratives, so those are *soft-marked*
  (`superseded_at`, non-destructive) and retrieval skips them. Two guards keep
  good content: a **tight radius** and a **`created_at <=` dead-fact timestamp**
  bound so the fresh corrective row is never suppressed.
- Retrieved memory is **quarantined as untrusted** in the prompt; writing rules
  override. Per-user **wipe fence** stops a mid-flight extraction from
  repopulating cleared memory.
- **What memory does NOT keep** (ADR 0021): screen text (other people's words;
  it only informs extraction), the assistant's replies verbatim (they came back
  as "source excerpts" and the model cited itself), more than ONE narrative per
  conversation (each summary replaces the last), or a one-off question as a
  fact. Don't reintroduce any of these without revisiting that ADR.
- **New lookup answers are not turned into memory** (issue #153). An answer
  read from the company's data sources is marked on its message in the same
  insert (`messages.data_lookup`; a long task marks only `data_job` answers,
  and a chat re-saved from the app keeps the mark). The memory step and the
  conversation summary see a note in its place. For users whose company has
  data sources, the memory prompts also say not to record lookup results, and
  the MEMORY and RECENT ACTIVITY blocks tell the AI to look figures up again
  rather than use remembered ones (`config.js` `DATA_SOURCE_MEMORY`). Memories
  stored before this are not deleted or filtered: they can still reach the
  prompt and the memory search step, and only those prompt lines guard them.

### Transcription / voice — `server/routes/deepgram.js`, `server/routes/ai.js` (`/transcribe`, `/log-dictation`), `server/dictationMeter.js`, `server/transcribeVocabulary.js`
- **Deepgram** nova-3 (STT) + Aura (TTS). Keyterm biasing uses plain terms
  (no `:boost` suffix) sourced from the user's dictionary/preferences.
- **Streaming dictation goes client→Deepgram directly** (the server never sees
  the audio) using a short-lived key from `GET /api/deepgram/token`. The client
  reports duration to `POST /api/ai/log-dictation`. Because that number is
  untrusted, billing is floored by the **transcript** (`dictationMeter.js`:
  N words can't be spoken in < N/maxWps seconds) and token mints are
  **rate-limited** (`rateLimit.js`). Meetings meter server-side from wall-clock
  (`meetings.js`) and do **not** use `/log-dictation`.

### Integrations / OAuth — `server/routes/integrations.js`, `server/integrations/`, `desktop/ipc/auth.js`, `mobile/src/appui/screens/SubScreen.js`
- **Google** (Gmail/Calendar/Drive) and, in a company's app only, **Microsoft
  365** (Outlook mail and calendar, OneDrive/SharePoint, ADR 0043) are the
  **two-way** integrations — read + send/create/edit (the ACTION registry in
  `server/integrations/actions.js` has those two; which one runs a proposed
  action is `integrations/actionProvider.js`). Every other provider entry in
  `server/integrations/config.js` is **connect-only OAuth scaffolding** (no
  executable tools/actions yet) — don't assume a provider can act just because
  it can connect. There is no Zoom
  provider: the OAuth integration was removed (ADR 0013); Zoom speaker names come
  from observing the meeting UI (ADR 0012), and Zoom meeting *detection* is
  unrelated to OAuth.
- **The other direction — QuickMind in Claude, ChatGPT, Gemini and any MCP app**
  (ADR 0015): a hosted MCP connector, `POST /mcp`, with QuickMind's own OAuth
  2.1 server under `/connector/*` (`routes/connectorAuth.js`,
  `routes/connectorMcp.js`). Settings → Connect has one "Add to …" button per
  app (`desktop/lib/aiAppsLinks.js`). Read-only: meeting notes, memory, notes,
  commands — never dictation. Pro/Max, gated fail-closed on the server. Its
  tokens are opaque, hashed, and valid ONLY at `/mcp` — never widen that. (The
  local stdio connector of ADR 0014 is retired from the UI; its code remains.)
- **App-bound OAuth** (security HIGH, closed in code — see
  `docs/oauth-verification.md`). The fix: the token exchange happens only for the
  user who initiated the flow. `POST /complete/:provider` authenticates, then
  gates on `resolveUserId(req) === stateEntry.userId` **before** `exchangeCode`
  (403 if not). Redirect URIs are allowlisted (`isAllowedRedirectUri`) and pinned
  into signed state. **Desktop** = loopback (`127.0.0.1:43110`) + `quickmind://`
  fallback. **Mobile** = HTTPS **App Links / Universal Links** (a Web OAuth
  client rejects custom schemes); the server hosts the association files
  (`/.well-known/assetlinks.json`, extension-less
  `/.well-known/apple-app-site-association`).

### Billing / metering — `server/usageMeter.js`, `server/planGate.js`, `server/stripeClient.js`, `server/routes/billing.js`, `subscription.js`, `stripeWebhook.js`, `server/planChange.js`, `server/billingPortal.js`
- Usage rolls up in `usage` (per day) + `usage_events` + `usage_transactions`
  (`meterLLM`/`meterSTT`/`meterTTS`, credits in `config.js`).
- **Plan/quota gates fail CLOSED**: if a check can't be verified, DENY. Billable
  credential endpoints (Deepgram token) especially. The rate-limiter is the one
  exception — it's a backstop, so it fails *open* while the quota/plan gates stay
  fail-closed.
- **`est_cost_usd`, `credits` and `is_premium` mean QuickMind's spend.** A call
  on a user's own AI key (ADR 0022) is recorded with all three at zero/false,
  `paid_by = 'user'`, and its spend in `user_cost_usd`; on their company's key
  (ADR 0037 addendum) the same, with `paid_by = 'company'`. That is why no cap or
  report needs a `paid_by` filter; keep it that way rather than adding one.
  `checkQuota`'s cost ceilings and `allowPremium` lift on the user's key (they
  read the request context); command counts and plan features do not.
- **Plan changes go through `POST /api/billing/change`** (ADR 0029). The server
  asks Stripe what is behind the plan and picks the way: Stripe's cancel or
  switch page, a new Checkout, or Free at once for a plan nothing is billed for
  (most beta Pro accounts), after the user agrees. A client never chooses
  Checkout or portal itself; that is how "Downgrade" came to open an empty
  portal. What the portal offers is code (`billingPortal.js`), not a dashboard
  toggle.

### Deploy — `.github/workflows/deploy-api.yml`, `infra/host/`, `infra/terraform/`, `server/index.js`
**Production is moving to ONE server** (ADR 0019, `infra/host/README.md`): an
EC2 instance running API + GoTrue + Postgres + Caddy under Docker Compose, about
$34 a month instead of about $190 for ECS + ALB + NAT + RDS + ElastiCache. Until the ECS stack
is torn down, both exist: the workflow builds the image once and deploys to
whichever targets are live (the host when `qm-production-host` runs; ECS while
its api service wants tasks). GoTrue is configured in BOTH `gotrue.tf` and
`infra/host/stack/compose.yaml`; `server/__tests__/host-stack.test.js` keeps them
equal — change both together. On the host the API reaches Postgres without TLS
(`DB_SSL=false`, same-host only) and runs one process, so Redis is not used.

Pushing to `main` deploys: CI green → `deploy-api.yml` assumes an AWS role via
OIDC, pushes to ECR, then deploys to each live target (`infra/host/scripts/deploy-host.sh`
over SSM; ECS via `infra/scripts/deploy.sh`). `/health` reports the live
`BUILD_COMMIT`, which is how you check what is actually serving.
- **Zero-downtime** is the ALB healthcheck plus ECS deregistration draining
  (`infra/terraform/alb.tf`), and a real graceful-shutdown handler in the app
  (drains in-flight requests, closes the DB pool).
- The Dockerfile runs `node server/index.js` as **PID 1** so it receives
  SIGTERM directly (don't wrap it in `npm start` — npm swallows the signal and
  the graceful drain never fires).
- Migrations run automatically before the server listens (`migrations.js`,
  idempotent — `IF NOT EXISTS`/guarded `DO $$`).

---

## Invariants — do not break these

1. **Fail closed on cost/auth gates.** Quota, plan, and OAuth-ownership checks
   deny when unverifiable. Never hand out billable capacity on an unread quota.
2. **Untrusted content stays untrusted.** Retrieved memory, source excerpts, and
   live third-party data (Google) are quarantined in prompts — never promoted to
   instructions.
3. **Secrets never reach a client or a repo artifact.** Only `sb_publishable_…`
   in clients; server secrets stay server-side and out of the desktop
   client-env whitelist. Don't echo production secrets.
4. **Server is the source of truth for actions and metering.** Clients render;
   they don't get to self-report anything billable without a server-side bound.
5. **A backend change ships to both clients.** Keep the API contract consistent
   across desktop + mobile.
6. **Add an ADR** in `docs/adr/` for decisions of architectural weight, and read
   the existing ones before changing a subsystem they cover.

---

## Testing & verification

- CI order: `npm run lint` then `npm test` (server, vitest). Desktop renderer
  tests: `npm --prefix desktop test`. Mobile: `tsc` typecheck. (See AGENTS.md.)
- `server/memory.js` and `routes/ai.js` need a live DB/Redis/embedding client at
  call time, so their tests are **source-shape / pure-function assertions** (see
  `server/__tests__/memory-*.test.js`, `dictation-metering.test.js`) — each pins
  a specific regression. When you add behavior to those files, prefer extracting
  the pure core into a small module (e.g. `dictationMeter.js`) and unit-test it,
  plus a source assertion for the wiring.
- There is no live-DB integration harness yet — that's the most valuable test
  investment if coverage needs to go deeper.

---

## Commits are Sami's, never Claude's

Every commit is authored **and** committed by
`Sami Eskirjeh <32425558+SamiESK@users.noreply.github.com>`. This overrides any
default commit or pull-request attribution.

- The cloud container's `~/.gitconfig` names `Claude <noreply@anthropic.com>`
  and signs with the container's own key. Before the first commit of a session:

  ```
  git config user.name "Sami Eskirjeh"
  git config user.email "32425558+SamiESK@users.noreply.github.com"
  git config commit.gpgsign false
  ```

  `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT` must both name
  Sami. Signing stays off: the container's key is not on Sami's GitHub account,
  so a commit signed with it and committed as Sami shows "Unverified". With
  signing on, the container's stop hook (`~/.claude/stop-hook-git-check.sh`)
  asks for such commits to be redone as Claude: never do that; turn signing
  off and keep Sami as author and committer.
- No `Co-Authored-By: Claude …` and no `Claude-Session: …` line in a commit
  message, and no "Generated with Claude Code" line in a pull request.
- **History was rewritten to this on 2026-10-30**: 1,396 commits moved from
  Claude to Sami, and the Claude lines left 1,586 messages. The code did not
  change, but most commit IDs on main from before that day did, so an ID named
  in an older doc is the old one. Abe Isleem's commits were left as they were
  (only their IDs changed). The branches from before it were deleted that day,
  except two of Abe's: `nxl/hosted-https-callback-guide`, rewritten with main,
  and `abe/llm-providor`, the repo's history from before July 8. That one, and
  the `v1.0.1` tag, still carry the old history: never merge either into main
  as it is, which brings every old commit back; rebase or cherry-pick its own
  commits.

---

## The knowledge graph (graphify) — when to reach for it

If the `graphify` MCP tools are present (`query_graph`, `get_node`,
`get_neighbors`, `shortest_path`, `get_pr_impact`), there is a knowledge graph
of this repo in `graphify-out/` (gitignored apart from `manifest.json`). Build it
with `/graphify .`. Refreshing it is TWO commands, and they cover different
things: `graphify update .` re-extracts changed CODE (local tree-sitter, no LLM,
cheap enough to run freely), while `/graphify --update` in the assistant is what
picks up changed DOCS, SQL and PDFs — those go through the LLM backend, so a
code-only refresh silently leaves them stale. If these tools aren't present,
ignore this section entirely; every instruction below is an optimisation, never
a requirement.

**Use it for REACH questions about JS** — the ones grep answers badly because
the answer isn't a string:

- blast radius: "if I change `appState`, what breaks?" (26 modules import it)
- paths: "how does the dictation hotkey reach `pasteTextAndRestoreClipboard`?"
- who imports a module, and what a module contains

**KNOW WHAT IS NOT IN IT** — measured, not assumed:

- **CSS is absent.** 4 of 6207 nodes end in `.css`, and they are globs and
  top-level sheets referenced from HTML. Nothing under `desktop/css/strip/` is
  there, because graphify's tree-sitter set has no CSS grammar. So the question
  this section originally advertised — "who else uses
  `css/strip/07-app-context.css`?" — is one the graph CANNOT answer. That file
  is shared by the strip's picker AND the overlay's, a density pass aimed at one
  restyled the other, and the graph would not have caught it. For CSS, grep.
- **The native layer extracts partially.** tree-sitter hits syntax errors in
  `qm-backdrop/src/backdrop.cpp`, `acrylic-spike/src/spike.cpp` and
  `ChannelTranscriber.swift`. Read those files.
- **Query the FILE, not the symbol.** `appState` as a symbol returns two
  neighbours, one of them an unrelated same-named local in mobile;
  `appState.js` returns the real 26. Basenames are often ambiguous too
  (`mic.js` matches 4 nodes, `surface-state.js` matches 2) — pass a path when
  the answer says "Ambiguous".

This matters here because QuickMind's recurring bug shape is REACH, not logic:
per-turn state parked in a global on `appState` that a second concurrent turn
clobbers (the stuck busy pill, the un-cancelled stream), and one rule living in
two files that drift apart (the morph engine's twin CSS rules, the renderer test
fixtures duplicating production code). Both are "what else touches this?"
questions.

**Do NOT use it for exact lookups.** "What writes to `state._pillBusyTurn`" is a
grep — exact, current, and ground truth. The graph is a slower, staler way to
get a worse answer to that question.

**THE GRAPH IS A SNAPSHOT AND GOES STALE.** It is extracted at a point in time
and does not follow edits. So:

- treat it as a map, not as truth — it tells you WHERE to look
- confirm anything load-bearing by reading the actual file
- **if the graph and a file disagree, the file wins, always**
- `graphify hook install` puts post-commit and post-checkout hooks in place, so
  commits and branch switches refresh it on their own. `git pull` fires neither
  (that is `post-merge`), so a pull still wants an explicit `graphify update .`
- after structural work — moved modules, renamed exports, new IPC channels —
  refresh it rather than quietly answering from a stale map, and say which you
  did

## Current state (2026-08) & open items

- Memory/RAG audit and the security/hardening pass are **shipped**; the code
  backlog from them is clear. Stale-context suppression and streamed-dictation
  metering hardening are the most recent additions.
- **We operate the auth server now** (ADR 0008), so GoTrue's CVEs are ours.
  `.github/workflows/gotrue-release-watch.yml` opens an issue when the pin in
  `infra/terraform/variables.tf` falls behind `supabase/auth`. Dependabot cannot
  see that version — it is a string in a Terraform variable default. Upgrading
  runs migrations against the production `auth` schema at boot, so it is a
  decision with a rollback plan, never a routine bump.
- **Supabase is gone** (2026-08-31). Project deleted, `LEGACY_AUTH_URL` cleared,
  secrets renamed `SUPABASE_*` -> `AUTH_*` and the old ones deleted, and the
  compatibility fallbacks removed from the code. Four things that surfaced only
  by testing the real flows, each invisible from the outside:
  · GoTrue **v2.170.0 could not read its own database** — the `auth` schema came
    from Supabase, which runs newer, so every `POST /token` 500'd and token
    refresh had been dead since the cutover. Fixed by v2.196.0; the version pin
    is now watched (`gotrue-release-watch.yml`).
  · Google sign-in landed on the marketing site: `GOTRUE_URI_ALLOW_LIST` matches
    whole redirect URLs, and it listed origins while the desktop sends paths.
  · The Resend API key was **invalid**, so all transactional mail was broken.
  · Both senders were `onboarding@resend.dev`, Resend's sandbox address, which
    delivers ONLY to the account owner — every other recipient is accepted and
    dropped. Now `noreply@tryquickmind.com` on the verified domain.
- **Password reset sends a CODE, not a link** — GoTrue's default template is
  `{{ .ConfirmationURL }}`; ours prints `{{ .Token }}` and is served by the API
  itself (`GET /email-templates/recovery`), because GoTrue fetches templates over
  HTTP. `GOTRUE_MAILER_OTP_LENGTH` must equal `desktop/onboarding.js` `OTP_LEN`;
  a test compares them, since nothing at runtime does.
- **Graceful shutdown is confirmed in production** (2026-08-31): two tasks each
  logged `SIGTERM received — shutting down gracefully` during a roll. The
  Dockerfile's `node server/index.js` as PID 1 is what makes that work — keep it
  unwrapped.
- **Two-step verification is built, not yet switched on** (2026-09-09, ADR
  0010). TOTP via GoTrue, opt-in per user, our own recovery codes
  (`/api/mfa`), enforced fail-closed in `middleware/authenticate.js`
  (`401 mfa_required` for an enrolled account's aal1 session). Both clients
  enrol, disable, and show the code screen. What remains is a
  `terraform apply` for the `GOTRUE_MFA_*` block in `gotrue.tf` — until then
  GoTrue answers 404 on `/factors` and "Turn on" fails with that message.
- **Open — verification only (not code):**
  - OAuth prod verification: register redirect URIs in Google Console, set
    `ANDROID_CERT_SHA256` + `IOS_TEAM_ID`, rebuild the app (App Links need a
    native build), run `scripts/verify-oauth.sh` for the 403.
    (`docs/oauth-verification.md`.)
  - Live-test the email greeting/identity behavior on a real thread.
  - Own AI keys (ADR 0022): run `server/scripts/byok-live-check.js` with real
    `BYOK_OPENROUTER_KEY` / `BYOK_ANTHROPIC_KEY` / `BYOK_OPENAI_KEY` from a
    machine with open egress. Only Anthropic's bad-key paths have been checked
    live. Before selling Bring Your Own, set `STRIPE_PRICE_BYO`.
  - **Ship the desktop client.** The Supabase project is deleted, so any build
    made before 2026-08-31 calls a host that no longer exists and cannot sign in
    at all — `AUTH_URL` is baked in at build time. Set the `CLIENT_AUTH_URL` repo
    variable (Variable or Secret; `auto-update.yml` takes either), re-run
    Auto-update, install. Mobile is the same story with `EXPO_PUBLIC_AUTH_URL`.
    This is the last piece of the GoTrue migration.
- **QuickMind Assistant (ADR 0025) is built and switched OFF** (alpha,
  2026-10-13): QuickMind acting in the user's Mac apps (texting, typing,
  editing the document in front, looking and clicking). Nobody may see it
  or turn it on by accident. Two switches, both off:
  `desktop/lib/assistant/availability.js` `ASSISTANT_RELEASED` (dev override
  `QM_ASSISTANT=1`, unpackaged builds only), and the server's
  `ASSISTANT_ENABLED=true` (`assistantCapabilities.assistantEnabled`). Off,
  nothing names it to users: not Settings, not the plan data, not the
  false-"done" correction. "Assistant Strip" is the existing strip, not this.
- **Chunked diarization (ADR 0026) is ON by default** (2026-10-20; built
  2026-10-19): on-device meetings read the far-end audio a 90 s stretch at a
  time as it arrives, so End takes seconds at any length instead of a
  whole-meeting pass. `QM_DIARIZE_CHUNKED=0` turns it off (End then reads the
  meeting whole, as before). It went on once `scripts/eval-speakers.js replay
  --compare` on the user's real meeting showed the same names: short (≈1 s)
  lines can differ from the whole-file pass.
  Phase 4: its chunks run on the Mac's efficiency cores (taskpolicy -b) while
  they keep up, and measure long turns in 10 s pieces (a chunk peaks under
  400 MB). CoreML is on trial behind `QM_DIARIZE_PROVIDER=coreml`, off.
  Phase 5: `scripts/eval-speakers.js accept` holds it to its targets in one
  command (a chunk ≤ 450 MB, End ≤ 20 s at its worst, ≤ 15% of a core, every
  chunk inside its 90 s, the whole-file count). CPU misses here (19% on
  conversation): the boundary pass alone is ~15%, and the one cut that reached
  it (a 2 s window step, `QM_DIARIZE_SHIFT`) found a phantom voice. End's worst
  is a chunk cancelled at End and read again; the final chunk runs on half the
  cores (two to four) for it. Conversation meets End to 3 hours (15–17 s at
  worst here); long monologues do not (43 s at worst, 42% of a core). Run
  long replays and `accept` under `caffeinate -i` (a sleeping Mac stretches
  their times). The first real meeting (38 min, replayed on the user's M1
  with the Mac awake): End 2.8 s and 343 MB against 403.6 s and 3,424 MB, and
  212 of 217 lines the same speaker, no saved name changed. An earlier run
  lost a finished chunk's answer while the Mac slept; the recorder now takes a
  pass's answer when it arrives.
- **Sign in with Apple (ADR 0027) is built, desktop only** (2026-10-22):
  GoTrue's Apple provider on the single host. Apple's client secret expires
  within six months and GoTrue cannot renew it, so it is never stored: the
  host mints it from the key in SSM at every deploy and on the 1st of each
  month (`infra/host/stack/bin/apple-secret.sh`). No key in SSM, no Apple.
  Identifiers are `com.tryquickmind.*` (`com.quickmind.app` is someone
  else's at Apple). iOS's native path is next; runbook
  `docs/runbooks/sign-in-with-apple.md`.
- **Setup asks for three permissions, the rest when needed** (2026-10-23,
  ADR 0030): Microphone, "any app" (the System Events pop-up, then
  Accessibility), Screen & audio, one per screen. The running process cannot
  see a new Screen & audio grant, so a child `osascript` reads it fresh
  (`lib/screenGrant.js`) and the app reopens once, at "Open QuickMind". Full
  Disk Access comes when a question about texts is refused `chat.db`, browsers
  at the first tab read, Speech at the first Record. "Finish setup · N left"
  in the sidebar lists what is off. The drag helper's arrow and box are placed
  from the Settings window's frame, not its layout: check them on macOS 15
  and 26 (`QM_COACH_HIGHLIGHT=0` turns them off).
- **The bell: read is not archived** (2026-10-23, ADR 0031). Reminders carry
  `read_at` (seen) apart from `dismissed` (archived); hovering one no longer
  archives it, and Archive all / Mark all as read touch only reminders that
  went off, never one still to come. Nothing in the bell deletes a reminder.
  The panel is 420 × 520 with Show (New / Archived) and More; the account
  menu is its own glass window like it (`ipc/accountWindow.js`).
- **The collapsed ladder is 300 ms on its own curve** (2026-10-25,
  `--qm-ladder-ease` / `LADDER_MS`, three places kept equal by tests). The
  sliver→pill hover read as "laggy": the 500 ms ease-out-quint put 60 of its
  80 px into six frames, then crept under a pixel a frame for 200 ms, and the
  Windows glass rode a main-process `setInterval(16)` (the compositor refuses
  to animate the clip's radius; 31 ms ticks under a light load). Now main asks
  the renderer (`glass:ladder-live`, only where `animatesCornerRadius` is
  false) to report the box every rAF on every collapsed rung, a frame ahead
  while growing, and snaps the mask to it; macOS keeps its CA key frames. The
  hover dwell is 100 ms. Measured on the real page in Chromium: settled at
  266 ms (was 383), 4 creep frames (was 11); the renderer was never the slow
  part (~2.5 ms a frame). The stepper stays as the fallback for a renderer
  that never heard the flag. A live sample is believed only between the box
  the glass is LEAVING and the rung it goes to (`surfaceGeometry.liveBox`,
  pure and tested): judged against the destination alone, a collapse's first
  sample was refused and the glass snapped to the sliver at frame one. The
  idle row is centred and scales on the ladder's curve from 0.4
  (`112·scale ≤ box` at every frame), and fades out in .12 s on the way back,
  so the capsule never slices a control in either direction.
- **`app.getFileIcon` is never an app's icon on macOS** (2026-10-25).
  Chromium's Mac IconLoader answers for the file's content TYPE
  (`iconForContentType:`), so for any `.app` it is the generic application
  icon. It was the resolver's first source, and the in-memory ledger condemns
  a print only once four bundles share it, so the first three apps of every
  process wore the white square and were cached with it; Insights' new app
  lists made that visible. macOS icons come from the bundle's own `.icns`,
  else LaunchServices via AppleScript (`lib/macCapture.js`
  `resolveMacAppIcon`), verified; a test keeps the type's icon out. Insights'
  names resolve through `lib/appIconLookup.js`: the chips' caches (a browser
  chip's icon is its TAB's favicon, recorded with the title it was fetched
  for, `faviconFor`), the bundle by name, Spotlight scoped to folders that
  exist, then the site's favicon (Gmail → `mail.google.com`, not the redirect
  host whose favicon is Google's G). Nothing names an icon in code.
- **Reading a native window on macOS 26, and WhatsApp** (2026-10-25). Two
  faults, both found from the user's Mac. `ObjC.deepUnwrap` hands the window
  list back as a bare Ref there, so `lib/macWindowProbe.js` found no window
  for ANY app: the picture of the app behind QuickMind and the coach's anchor
  were silently dead. It now reads the list through a ladder ending in the CF
  C functions, and compares owner names with invisible format characters
  stripped (WhatsApp's is `‎WhatsApp`); its pure part is one string run
  by the scripts and by Node, tested on the real rows. Text: a Catalyst app
  (WhatsApp, Messages) stalls System Events on a single call, so both passes
  died at their caps with a blank "Command failed". After `entireContents`
  the raw accessibility walker now runs in native mode
  (`_axRawTreeScript(…, { native: true })`): every request bounded by
  `AXUIElementSetMessagingTimeout`, element labels harvested (a chat row's
  "3 unread messages" is its label), visible rows preferred, both ends kept;
  an app that timed `entireContents` out skips it next time. NOT yet measured
  on a real WhatsApp: the log line `raw-native → N chars (nodes=…, stalled=…)`
  is the measurement, and the picture now works behind it either way.
- **A control block's forgotten closer is put back** (2026-10-26). The model
  often emits `[NOTE_CREATE]{…}` and stops, no `[/NOTE_CREATE]`; every parser
  wanted the closer, so the raw JSON stood in the reply, the note was never
  created and the step read "Not done". `normalizeControlMarkers` — one
  function in `server/controlMarkers.js`, `desktop/src/shared/control-blocks.js`
  and `mobile/src/lib/markers.ts`, held equal by
  `server/__tests__/control-markers.test.js` — now closes an unclosed block
  right after its balanced JSON object (string-aware; a payload still
  streaming is left alone), so the server's executors, the strippers and the
  cards all see the closed form. Every surface that reads a reply must go
  through it first: the paste stripper and the overlay's history re-render
  now do.
- **Chrome's "Allow JavaScript from Apple Events" is asked for only on
  Chrome's own "off"** (2026-10-26). The probe (`lib/macCapture.js`
  `_jsFromAeState`) answers on / off / unknown, and every path that raises
  the offer by itself must prompt on `off` alone: the focus tracker's offer
  read the boolean and asked on each Chrome launch (the New Tab page refuses
  page scripts even with the setting on). A refused Automation grant ("Not
  authorized to send Apple events", -1743) also matches the off pattern's
  "Apple Events", so `AUTOMATION_DENIED_RE` is checked first wherever a
  refusal is classified; `chrome-jsae-probe.test.js` holds both rules.
- **Dictation types into QuickMind's own fields** (2026-10-26). The paste
  target is never QuickMind (`captureLastFocusedApp` skips it so a click on
  the pill is not a target), so with the caret in the main window's Notes or
  chat the words went to the app in front before. Now every hotkey also
  records which QuickMind window has keyboard focus
  (`lib/ownFieldDictation.js`), and the transcript, and a snippet expansion,
  is offered to it before anything is pasted out: if it is still the focused
  window, a page script inserts at the caret of the focused text field
  (`execCommand('insertText')`, undoable, fires `input`). Anything else is a
  "no" and the paste goes out as before. Order: the strip's note route, then
  this, then the paste.
- **The session renews itself; nobody signs out to fix a token** (2026-10-27).
  An access token lives an hour. `server/apiClient.js` ("Keeping the session
  alive") renews it before a request goes when under two minutes are left,
  and on a 401 renews and retries once: in `request()`, in the command stream
  (the strip's "Invalid or expired token" was the stream showing its own 401
  as the answer) and in the offline write replay. ONE renewal for the whole
  app (`refreshSession`, shared by every caller): GoTrue rotates the refresh
  token on each use and revokes the session when a spent one returns outside
  its reuse window, which is not set here
  (`GOTRUE_SECURITY_REFRESH_TOKEN_REUSE_INTERVAL`). `desktop/ipc/auth.js` had
  three renewals of its own; they go through apiClient now. Only the auth
  server REFUSING the refresh token (400/401) ends a session, so
  `/api/auth/refresh` answers 503, not 401, when GoTrue did not answer.
  Mobile (`AuthContext` `getToken`): one renewal at a time, and a dropped
  connection no longer signs anyone out.
- **The context picker lists apps without asking them** (2026-10-27).
  `lib/macOpenApps.js` reads NSWorkspace's running apps and the on-screen
  window list in one osascript, sending no Apple Event to any app.
  `getOpenAppsMac` falls back to System Events only when that read cannot
  run. The System Events script asked every app for its focused window: one
  stalled Catalyst app held it to its 6 s cap, and the picker got no apps (and
  so no browser tabs). Paths are written as System Events writes them (a
  bundle ends in "/"), because `macRegularId` ids are built from that string.
  The list no longer waits for icons: missing ones resolve behind it
  (`lib/openAppIcons.js`), are saved to `qm-icon-cache.json` (they were
  memory-only), and land in the picker's rows in place (`ctx:app-icon`). While
  apps or a browser's tabs are still loading, the picker's last row says which,
  with a ring and "N of M", from 350 ms on.
- **The picker leaves out tabs folded into a collapsed group** (2026-10-27).
  Chrome counts them as open and its AppleScript lists them with the rest;
  saved groups also sit in the bookmarks bar, so the user saw "saved tabs, like
  bookmarks". Nothing Chrome scripts knows groups. Its session file does
  (`lib/browserSession.js` `foldedTabsMac`: record 25 is a tab's group, 27 a
  group's collapsed flag), keyed by the ids `id of tab` returns. Those pass
  2^29, AppleScript's last integer, so the tab script writes them as two halves
  of digits (`qmTabId`). A tab is left out only when id AND address match; an
  unreadable file lists every tab. Session files are version 3 (2 and 4 are the
  encrypted ones), which the Windows favicon lookup had been rejecting. Checked
  against files a real Chromium 141 wrote (`__tests__/fixtures/`).
- **A pinned tab on screen that nothing could read goes out as a picture**
  (2026-10-28, Windows). A Zillow listing pinned in the picker, price on
  screen, reached the model as title + URL: UIAutomation read nothing (the
  helper skips a window whose first Document has ≤ 150 chars) and Zillow
  refuses a fetch. The ladder (`commandContext.readExplicitAppsWin`) never
  pictured a browser tab, while the same window unpinned gets one
  (`captureScreenContextForHwnd`). Now a tab its window is SHOWING whose
  in-place read failed is captured as it is (no tab switch), after the URL
  rung and even when the fetch got text (a public-address read is not the tab,
  as on macOS); voice folds the picture in too (`ipc/pill.js`
  `_preExtractPicture`). A background tab is still never pictured. The same
  thread's follow-up answered from MEMORY ("a Google Sheet … open in a browser
  tab"): the prompt kept remembered people off the screen, not pages; the live
  prompt (`actionEngine.js` `SCREEN_NOT_BACKGROUND_RULE`) and the MEMORY /
  RECENT ACTIVITY blocks now do.
- **Screen context has one set of rules: ADR 0032** (2026-10-28). Four paths
  read the screen (Windows bare and pinned, macOS bare and pinned), and a fix
  used to land in one of them; `__tests__/screen-context-parity.test.js` runs
  every path against one contract (on screen and unreadable → a picture and a
  note; a background tab never pictured; a Google editor's page text is the
  page around the content, never fetched). Docs, Sheets and Slides are one
  helper (`lib/canvasEditor.js`). macOS reads a Sheet through Google's CSV
  query export, every tab in the tab bar (`GSHEET_EXPORT_JS`). It is NOT yet
  measured on a real account: the log's `sheet=whole` / `sheet=page only` is the
  measurement. Windows reads an empty browser window once more after 700 ms
  (Chrome builds a page's tree when first asked). Memory no longer keeps the
  AI's account of the screen or where credentials live (ADR 0021 addendum).
- **One system prompt, and it has writing defaults: ADR 0033** (2026-10-28).
  `server/actionEngine.js` `COMBINED_SYSTEM_PROMPT` is the only system prompt
  for commands and chat. Three others were never sent and are gone:
  `config.js` `PROMPTS.commandSystem` / `conversationSystem`, and
  actionEngine's `CONVERSATION_SYSTEM_PROMPT` (no caller since the first
  commit). Rules written only into them never reached a model: July's writing
  rubric, and the chat dictionary's `[DICT_ADD]` instructions (built
  2026-10-03; the route and the desktop handled a block no model was told
  about; they are in the live prompt now). The rubric's useful half is
  `WRITING_RULES` (drafts, rewrites, summaries, action items, a committed
  answer, no invented detail), after COMPUTATION and yielding to USER RULES,
  WRITING STYLE and the REPLY CONTRACT (now `server/replyContract.js`). Before
  changing a writing rule, run `server/scripts/writing-rules-compare.js`: the
  same requests through the prompt with and without the rules, on production's
  routing, scored and printed side by side. NOT yet run against a real key.
  Open: the dead prompts' FORMATTING RULES (no `##` headings, bold labels,
  lists only for 3+ items, no emoji) never ran either and were not wired in.
- **Whole text first** (2026-10-28, ADR 0032 addendum). A selected tab, app
  or the window in front is read whole and sent whole, up to 200,000
  characters a command (`desktop/lib/contextBudget.js`: `SCREEN_TEXT_MAX`,
  `perSourceLimit` for an even share when several are pinned, `cutWithNote`).
  Every reader and sender takes its numbers from there; don't add a limit of
  your own. Before, reads stopped at 12,000–24,000 (Mac) or 15,000 in all
  (Windows, which then sent only the part on screen), and the command cut
  again to 16,000, or 6,000 for a long request. A cut says how much it left
  out and keeps "context truncated", which the server reads as "not whole".
  Pictures stay the fallback for what has no text. Long pages now pass the
  20,000-character line that routes Auto to Gemini Pro (`ROUTE_BIG_CONTEXT_CHARS`).
- **WhatsApp is read from its own store, not its window** (2026-10-28, ADR
  0034, macOS). WhatsApp open on another desktop and selected read as nothing
  (a window on another Space is invisible to AX and to capture), and the note
  said "answer as best you can", so the model claimed it was not allowed to
  read chats. Now `lib/whatsappStore.js` reads `ChatStorage.sqlite` (a copy,
  with -wal/-shm, `sqlite3 -readonly`, deleted after): the chat the request
  names, else the one open in its window (its visible messages matched, only
  when a window is on this desktop), else the most recent; whole, up to the
  budget. Refused → Full Disk Access ("Let QuickMind read Messages and
  WhatsApp") and the window as before. Anything selected and not read is now
  said with its reason (`lib/unreadNote.js`: no window on this desktop, etc.).
  NOT yet run inside QuickMind on a real Mac: `[QM whatsappDb] "…" (named|open|recent) → N chars`
  is the measurement. The bare hotkey still reads WhatsApp's window.
- **Memory never keeps the AI's excuses; the screen gate counts names**
  (2026-10-28, ADR 0021 addendum). After one unread WhatsApp chat, memory kept
  "its functionalities did not permit it to read private chat messages", RECENT
  ACTIVITY put that in every prompt, and the model refused with the chat open in
  front of the user. The extraction prompts no longer record such claims
  (`config.js` `NOT_THE_AI_EXCUSE`), stored ones are cut from the prompt by
  sentence (`server/aiExcuse.js`), and the live prompt says the user's own chats
  are there to be read (`NO_INVENTED_LIMITS_RULE`). On the desktop, a request
  that names something the screen shows keeps the screen
  (`screenRef.namesScreenContent`: "what did bob last say?" had no screen word
  and went out without the chat), "the conversation" / "how about now" count as
  screen references, and WhatsApp in front sends the open chat whole from its
  store (matched by the messages in view; else the window's text).
- **A hotkey can be one key: a right-side modifier** (2026-10-28,
  `desktop/lib/soloKey.js`). Right Option / Alt, Right Command / Win, Right
  Control, Right Shift, for Command, Dictation and the strip toggle (not
  QuickDot presets, which go to the OS as accelerators). A left modifier alone
  is still refused, with the reason: it is in every everyday shortcut. Stored
  as `RightOption`, `RightAlt`, `RightCtrl`… (`shortcuts.parseHotkeyStr` marks
  it `solo`), watched from uiohook, never given to globalShortcut. It fires only
  when used ALONE: push-to-talk after 150 ms held alone (release stops it, by
  the side's own key), hands-free and the strip on a tap alone (≤ 600 ms);
  another key or a click while held is a shortcut and nothing fires. Windows:
  Right Alt / Right Win press an unassigned key (0xE8) as they go down, so the
  release opens no menu bar or Start menu. Three recorders take it (main
  window, strip settings, setup), on the key's release; the pages' name table
  (`src/shared/solo-keys.js`) is held equal to lib's by `solo-key.test.js`.
  NOT yet tried on a real keyboard: `[shortcuts] solo key 'main' fired (hold)`
  is the log line.
- **A mashed voice hotkey cannot stack the pill** (2026-10-28). Mashing
  Command or Dictation drew "Nothing heard" over the listening pill. Two
  causes, found with a Playwright loop on the real pill page (old code 9 of 9
  runs red, now 0 of 15): stopRec's 300 ms flush timer stopped whatever `rec`
  named when it fired, which by then was the NEXT recording; and a toast the
  user stood down stayed pillNotify's invisible `current`, so a repeat of it
  was painted over the rung and its timer put the bar back mid-dictation
  (`queue.standDown`). Each stop now holds its own recorder, once; a start
  while listening is a stop; any other busy state refuses and tells main
  (`floating-pill-start-refused`); a press taken back inside 600 ms ends
  without a notice. Main passes both hotkeys through one `lib/pressGate.js`
  (a start 400 ms after the last press it acted on, a stop 150 ms), counts the
  pill's own LISTENING as recording, and ignores both while the pill is BUSY
  (`state.pillBusy`, mirrored): those presses re-aimed the answering turn's
  paste. `hotkey-spam.test.js`. The strip's own mic button (`src/strip/mic.js`)
  had the same timer and three more: a click while the mic opened started a
  second recording and left the first one on, a click during transcription
  started one whose capsule the old result took down, and a cancel in the
  250 ms pre-roll left the speech detector running. Now a click while the mic
  opens is a stop, a click during transcription waits (main times it out at
  30 s), and each recording keeps its own recorder, stream and chunks.
  `strip-mic-spam.test.js` drives the real module. The main window's chat mic
  (`src/overlay/ipc-handlers.js`) had the first two: a double click while the
  mic opened left a recording on, and Escape, Escape and a new take let the
  old timer stop the new take, which was then SENT. Same fix
  (`chat-mic-spam.test.js`; the code sits in initOverlayChat's IIFE, so it is
  held by source shape).
- **Closing QuickDot leaves the main window alone** (2026-10-28). With the
  main window minimized, the QuickDot menu's × brought it back. A click on the
  dot makes it the key window of an active QuickMind (it must be focusable, or
  the click summons the main window), and closing the key window of the
  active app hands key to the next one. The dot now hands the focus back to
  the app under the selection before it goes (`ipc/magicDot.js`
  `_handBackFocus`, `[NSApp deactivate]`; not when the selection is in a
  QuickMind window), and main.js's reopen guard covers the dot for 1.5 s after
  it closes (`lib/quickDotReopen.js`), since the click's activation can land
  after the 220 ms fade. NOT reproduced off a Mac: the log lines
  `[magic-dot] closing: focus back…` and `[winmgr] activate: QuickDot closed
  Nms ago` say which path was in play.
- **Meeting names: Meet on the Mac is read through Accessibility, and the
  call is watched all through** (2026-10-29, ADR 0012 addendum). A tester's
  Meet call in Chrome (JavaScript from Apple Events on) got a perfect summary
  and no names. The AppleScript page-script reader (`meetMac.js`) is retired:
  `meet_mac` is a `nativeMac` browser target (Chrome, Edge, Safari, Brave,
  Arc, Chromium, Vivaldi, Opera; the window whose title has the meeting code
  or whose page is at the call's address), named by Windows' "More options
  for <name>" rule. No new permission: Accessibility only. The walk
  (`axCore.js`, its FFI and crash fuse) runs on a worker THREAD
  (`axHost.js`/`axWorker.js`), one request per element
  (`AXUIElementCopyMultipleAttributeValues`), every request bounded at 0.5 s;
  `speaker-ax-core.test.js` RUNS it against a C stand-in of the CF/AX API
  (`__tests__/fixtures/fakeax/fakeax.c`) that aborts on a use after release.
  With no app at Record, `ipc/meeting.js` keeps looking every 3 s
  (`meetingEyes.lookForMeeting`) and starts the poller when found;
  `browserCallTabs.js` reads windows/tab strips through Accessibility, not
  AppleScript. The live meeting page has a line (`meeting:eyes`): who is there
  and who is talking, or why not (Accessibility off, call tab behind another
  tab, window on another desktop). NOT yet run on a real Mac: `[mac-ax]
  thread started`, `[speakerPoller] meet_mac: N participant(s)` and
  `[meeting] eyes: …` are the measurement.
- **QuickDot opens on hover on Windows** (2026-10-29). It opened only along
  the dot's bottom edge ("a certain point"). The picker header's window-drag
  area (`-webkit-app-region: drag`) spanned the window's top ~24px even while
  the picker was closed, over the dot, and Windows took the mouse there for a
  title bar's; and where the page did hear it, turning clickable on
  mouseenter brought a mouseleave at once, which cancelled the open. The
  header has no drag area while closed (`magic-dot.html`), and on Windows
  main answers the dot's hover from the real cursor, like the pill's
  (`lib/quickDotHover.js`, pushing `magic-dot:hover`); the page leaves its own
  enter/leave alone there. Measured on a Windows runner with the real cursor
  and page: `scripts/quickdot-hover-probe.js`, run by
  `.github/workflows/quickdot-hover-probe.yml` on any `claude/**` push that
  touches the dot. 4 of 25 points on the dot opened before; after, 25 of 25
  (and 9 of 9 in each other corner), none off it, 82–157 ms after the cursor
  arrived. Not yet tried on the user's own Windows machine. Also seen there:
  Electron 43 forwards NO mouse moves to a click-through window whose page was
  loaded twice (fixed upstream in 44/45, never in 43), so don't reload one.
- **QuickDot sits at the end of the selected text** (2026-10-29). In chat apps
  it could land "in the middle of the screen". Windows: the text search took
  the LAST occurrence in the conversation and measured 17–60 px right of the
  last letter, and the IAccessible2 probe stopped at the message element, whose
  one embedded-object character is the whole paragraph. Now `ia2-selrect`
  (`native/uia/QuickMindUIA.cs`) follows the selection's end down through
  IAccessibleHypertext to the last selected character and measures it, asking
  again for up to ~0.5 s while the app is still building its accessibility tree
  (its first selection); the order is selection rect, IA2, caret (the ACTIVE
  end, the start after a drag upward), then the search, nearest the gesture.
  Every answer must agree with the gesture (`lib/quickDotPlace.js`, one rule for
  both platforms). Measured with real input on a Windows runner
  (`scripts/quickdot-place-probe.js`, `.github/workflows/quickdot-place-probe.yml`):
  0 px off on every gesture, Chromium's UIA provider on and off. macOS: web
  content (Slack, Discord, Teams, browsers) gives a selection only as a box, so
  two lines put the dot at the widest line's end and taller ones at the mouse
  pointer; a drag across lines now ends where the drag ended in reading order,
  Cmd+A at the box's bottom right inside the window. NOT yet tried on a real
  Mac or the user's Windows machine: `[uia:ia2-selrect] ia2 from=…` and the
  `[magic-dot]` placement lines are the measurement.
- **"Don't forget to add…" is an instruction, not a question** (2026-10-29).
  The strip answered "I've updated your note" and nothing changed, no card: the
  model left out the `[NOTE_UPDATE]` block, and the net that recovers it
  (`noteIntent.needsForcedNote`) skips questions, while the route's question
  test matched a question word at the START of any word ("Don't" is "do";
  "Download", "Document", "Cancel", "Issue" were questions too). It is
  `server/questionIntent.js` now, whole words, and every `_isQuestion` reader
  (forced note, document edit, forced file) gets the right answer. A note block
  whose JSON cannot be read no longer counts as the update
  (`hasUsableNoteBlock`, after the same repair the executor gets), and "don't
  forget to / remember to / make sure to add…" after a reply that wrote a note
  is a note edit (`writesNote`).
- **A spoken list comes out as a list** (2026-10-29). "…I don't see anything
  updated. 1 is not showing me the card… And 2, when I go to the notes…" was
  pasted as one paragraph: most dictations never reach the cleanup model (the
  desktop's local fast path, `ipc/pill.js` `local-cleanup`, pastes Deepgram's
  text below 80 words unless it hears a cue), and its list cues were words while
  Deepgram writes a spoken "one" and "two" as digits. `dictationCues.hasListCue`
  (shared with the server's gate, staged into the app) also counts markers that
  open clauses and count up from one ("1 … and 2,", "one, … two,", "number 1",
  "1st … 2nd") and phrases that announce a set; a count ("1 ticket and 2
  passes") is not one. The prompt says how a list looks (lead-in ending in a
  colon, a blank line, "1." items or "- " bullets for a set named without
  counting) with two worked examples, and a casual dictation that ends in a list
  keeps its last period (`applyCasualPunctuation`). The gate needs a desktop
  build, the prompt a deploy. NOT yet run against the live model here (no key).
- **A command's answer pastes in the field's own font** (2026-10-29). Gmail in
  Safari: a reply with a numbered list of bold points came out in two fonts,
  the paragraphs Times at 16px, the items Gmail's Arial with no numbers and two
  blank lines apart. Two causes in `lib/markdownConvert.js`: the HTML flavour
  names no font, and Safari (like Mail, Notes, Pages, Word, Outlook) gives such
  HTML its own default; and list items were bare `<li>`s with no `<ol>`. Now
  formatted text goes as HTML only into a Chromium browser (`keepsFieldFont`;
  a real paste into a Gmail-styled editor keeps the field's font there) and as
  plain text everywhere else, numbers kept. On Windows the window's program
  decides (`ipc/strip.js` `_pasteProgram`), since the app name there is the
  tab's title. The HTML has real `<ol>`/`<ul>` (a blank line between items keeps
  one list), escaped text, links, and italics only at a word's edge. The strip's
  Copy button still writes HTML for formatted text: its destination is unknown.
  Safari and Mail are NOT measured here (no WebKit in the sandbox); the old
  comment's Safari report and this screenshot are the evidence.
- **A declined card keeps the plan while Stripe retries** (2026-10-29, ADR 0029
  addendum). The first failed renewal used to move the account to Free while
  Stripe went on retrying. `past_due` now keeps the paid plan for
  `BILLING.pastDueGraceDays` (14) from the first failure
  (`server/billingState.js`, `users.payment_failed_at`), then Free; an hourly
  sweep (`jobs.js` `endExpiredGrace`) closes the window when Stripe leaves the
  subscription past due. The Billing page is `src/overlay/billing-view.js`: not
  billed, active, trial, cancelled, declined, Free after the window, filled with
  Stripe's own price, next charge, card and receipt email from
  `GET /api/billing/details`. "Update card" opens the portal on its card form
  (`/portal {flow:'card'}`). The column is a migration and the sweep a deploy;
  the page needs a desktop build.
- **A command's answer goes back to its TAB** (2026-10-29). In Gmail the user
  asked for a reply, moved to a Claude tab while it was written, and the reply
  was pasted into Claude. The origin a command pastes back to
  (`state.cmdOriginTarget`) named the app (macOS) or window (Windows), never the
  tab, so bringing the browser back showed whichever tab was current. Both
  places an origin is taken (`lib/shortcuts.js`, `ipc/pill.js` `deepgram:start`,
  commands only) now record the tab (`lib/pasteOrigin.js` `recordOriginTab`):
  macOS reads its window and tab by AppleScript (Chrome's tab id; Safari's
  address and position), and the paste selects it again and pastes in one
  script (Safari, Chrome, Edge, Brave, Chromium, Vivaldi). Windows records the
  window's title and switches the tab back (`winCapture.activateTab`). A tab
  that is gone, or not showing and not restorable (Automation refused, Arc,
  Opera), gets NO paste: clipboard plus a notice. `paste-origin-tab.test.js`
  drives the real handler with a fake browser. The AppleScript is NOT run on a
  real Mac yet: `[paste] macOS Cmd+V into "Safari: …"` and `origin tab … is
  gone` are the log lines.
- **Every word from the key, with the mic open only while recording: ADR
  0035** (2026-10-29, amended 2026-10-30). "It won't catch the first 1-3 words."
  The pill's getUserMedia waits on Electron's MAIN THREAD (granted and started
  there; blocked 300 ms → the mic 305 ms late, 800 → 807, measured in a real
  Electron 43), and main spent the moment after every press in a synchronous
  Accessibility read of the text before the caret (`textBeforeCaret`, no
  timeout, Chrome builds its tree on first ask), the media pause and, for a
  command, the screen and selection reads and the strip. `lib/micFirst.js` now
  holds all of that until the pill says its mic is open (`pill-mic-live`), and
  drops it for a take that did not happen. NEVER add synchronous work on main
  between a press and the mic opening; put it behind `micFirst.after`. EXCEPT
  the music pause: held there, it let Spotify play into the first words ("if
  there is no audio to pause, it's perfect"), so it starts at the press beside
  the mic (on main it is a CoreAudio read and a helper launched; the log says
  `[media] music paused N ms after the press`), and a take's end lets go of the
  mic early only for headphones in their headset profile. THE BUILT-IN MIC BY
  DEFAULT, as Wispr Flow does it: `qm_mic_device` '' is "Built-in mic
  (recommended)", the computer's own mic whatever the system default is;
  `'auto'` is "Auto-detect", the computer's setting, AirPods too; a picked
  id is used while plugged in. `lib/readyMic.js` `targetMic` (the pill) and
  `src/shared/mic.js` `acquireMic` (strip, chat, meetings) apply it; a meeting
  follows the computer unless a mic is picked. The AirPods mic cost "a second
  and a half" and music quality on the user's Mac (ADR 0035 addendum 3). The pill
  asks for the mic before anything else, without listing devices first, and for
  the Deepgram socket only after. `scripts/mic-open-probe.js` (Electron): the old
  order opened the mic 604 ms after the press with main blocked 600 ms, the new
  one 4–5 ms. Also: no noise gate (it muted soft first words), the hotkey opens
  the mic picked in Settings, a solo key stamps its key-DOWN time, the start
  sound plays once the mic is live, and `finish()` waits 3 s, not 800 ms, for
  Deepgram's last words. `lib/readyMic.js` reaches a take back to the key
  through a delay line when the mic is still open from a take within 3 s. Its
  keep-the-mic-open-between-takes policy is still in the code, but the Settings
  switch for it ("Keep the microphone ready") was removed on 2026-10-30 ("not
  needed"; the user rejected the always-on orange dot, "Wispr flow doesnt have
  this"), and main always reports it off (`ipc/settings.js` `mic:ready-inputs`).
  `scripts/voice-edge-probe.js` measures lost audio on the real pill
  page. Open: QuickDot's selection reads are synchronous AX on main too. NOT yet
  run on a real Mac or PC: `[dictation] live Nms after the key`, `[mic-first]
  running N job(s)` and `[deepgram-stream] last words in Nms` are the
  measurement.
- **Hold to talk, double-tap for hands-free; no voice mode: ADR 0036**
  (2026-10-30, Wispr Flow's model). Every voice hotkey shape (key combination,
  modifier chord, right-side modifier, mouse button, Fn) feeds one classifier,
  `lib/voiceGesture.js`: held past 300 ms is push to talk, a double-tap locks
  the same take hands-free (✓ joins ×), one tap is thrown away with "Hold to
  talk · double-tap for hands-free" the first 3 times. The take starts at the
  first key-down (ADR 0035). The Settings switch and `voiceMode` are gone, and
  the setup tour practises the gestures through the same classifier in the page
  (`window.QMVoiceGesture`). The pill's look did not change and must not: the
  user's rule is liquid glass, the × and the green ✓, its colours, untouched.
  **Fn (🌐)** is a hotkey on a Mac through `lib/fnKey.js` / `lib/fnKeyWorker.js`
  (an event tap on its own thread; uiohook cannot see Fn). A lone 🌐 tap sends a
  key of its own, **key code 179**, as it comes up, and that is what opens the
  emoji picker: keeping the Fn modifier change did nothing (measured), keeping
  179 does, so the tap keeps only 179 while Fn is QuickMind's, and nothing in
  System Settings changes. `QM_FN_TRACE=1` logs what a press sends.
- **The default hotkeys are one key each** (2026-11-02, ADR 0036 addendum),
  for new installs: Mac Fn (Dictation) and Right ⌘ (Command); Windows Right
  Alt and Right Ctrl; a Windows layout with AltGr (`lib/keyboardLayout.js`)
  Right Ctrl and Ctrl+Win, since Right Alt types @ there. One definition,
  `lib/shortcuts.js` `defaultHotkeys`; the renderers' fallbacks copy it.
  Every reader of a voice hotkey goes through `usableHotkey`: a Mac's Fn
  synced to Windows works there as Windows' default, the stored value left
  alone. On a Mac these keys need Accessibility; turning it on from Finish
  setup starts the key hook at once (`permissions:done`). Setup shows hold /
  double-tap side by side on all four practice screens (`gestureGuide`), each
  can change its key in place (`keyControls`, `recordHotkey`: the Settings
  rules, checked by main), "No Fn key?" takes `hotkeyAlternatives`, and Fn is
  practised through main (`onboarding:hotkey-up`). Both practices are a MIC
  TEST, not a reading test (2026-11-05: "just make it a test that I can pick
  up audio, so it could be, like, say anything"): any words pass, and a
  voice-loud peak on the meter when the transcript is empty
  (`phraseMatch.heardSomething`); "Say anything", with "Write a thank-you note
  to my team" and the dictation quote only offered as ideas; only silence asks
  for another go. A key can be one key on its own or a combination
  (2026-11-05: "either add single hotkeys, or double combos like alt+1 or
  cmd+1"): the recorder always took ⌥ 1 / ⌘ 1, but nothing on screen said so
  until a key was refused, so every prompt now names one (`comboExample`, ⌥ 1
  on a Mac, Alt 1 elsewhere), and a left modifier alone is told to press it
  with another key. `scripts/onboarding-practice-probe.js`
  (43 checks). NOT yet on a real Mac or PC.
- **Enterprise, white-label: ADR 0037, built on `qm-b2b`, not deployed**
  (2026-10-31). A company's own app is QuickMind's desktop build with the
  company's name, logo and id inside: `desktop/scripts/company-build.js` writes
  `build/company/` (icons, installer pictures and the build config, from the
  logo in the License Manager), and `.github/workflows/enterprise-build.yml`
  (manual) runs `build:mac` / `build:win` with `--config` appended. Its Run
  workflow form picks the company from a dropdown (2026-11-05): the names in
  `.github/enterprise-companies.json`, which `npm run company:add -- <id>`
  (desktop/) fills from the API, plus "All companies" (a job pair each); a
  typed id still covers one not listed yet. `company-picker.test.js` holds the
  list and the dropdown equal. The
  installers stay on the run, and the test run shares them through Google
  Drive. Nothing in it says QuickMind:
  - `brand-preload.js` is a session preload, loaded only in a company's app. It
    rewrites the windows (QuickMind → the company, QuickDot → MagicDot) and
    hides billing.
  - `lib/brand.js` gives the main process its words.
  - `companyPrompt` does the same to the system prompt.
  - A company's app is its own app to the OS (`edition.appIdFor`). It has no
    `quickmind://`, no Ask service and no extension host. It updates from its
    OWN feed, `companies/<id>/` on QuickMind's update host
    (`lib/companyFeed.js`, 2026-11-02 addendum): the workflow publishes each
    build there, and the app turns updates on only when the feed baked into it
    is that folder, ignoring `UPDATE_FEED_URL` (QuickMind's, in every client
    env). QuickMind's feed in a company's app would replace it with QuickMind:
    never widen that check. Builds from before it need one install by hand.
    With no Mac runner, a Mac builds and publishes the Mac half
    (`npm run release:mac` / `publish:mac -- --company <id>`, 2026-11-04);
    `publish-mac.sh` sends an app only to the feed baked into it, both ways.

  Members sign in with an emailed code, or with Microsoft when their work
  account is an address that may sign in (ADR 0043 addendum; no password, no
  Google). They are
  on `ENTERPRISE_PLAN`, which is never listed or sold, and billing routes
  refuse them. `companyGate` (in `authenticate`) checks the license on every
  request. A read that fails refuses a company's app; QuickMind's own apps go
  on as before (their quota and plan reads still fail closed). The task runner
  reads plans with `getUserPlanStrict`, so a failed read is never "Free" (which
  pauses tasks). QuickMind staff use the License Manager, an
  unlisted website page behind `ADMIN_API_TOKEN`. Steps for a test run:
  `docs/runbooks/enterprise-test-run.md`. NOT yet built on a real Mac or
  Windows runner: the workflow's first run is the measurement.
- **An organization's own AI key** (2026-11-02, ADR 0037 addendum). Its
  ADMINS set it in the company's app, Settings › Organization › AI key
  (`/api/enterprise/ai-key`, `requireAdmin`, always the caller's own
  organization; one key per provider since 2026-11-06, below): OpenRouter, Anthropic or OpenAI,
  checked with the provider before it is saved (`companyAiKey.setChecked`),
  stored like a person's key (`company_ai_keys`, `set_by` the admin). The one
  place in a company's app that names a provider; members never see it. Staff
  see it READ-ONLY in the License Manager (who set it, status, spend): nobody
  at QuickMind handles the key. Every member's AI runs on it through ADR
  0022's machinery: `activeKeyForSubject` reads it and the member's role (and
  never a member's personal key), `llmAuth` binds it with `owner: 'company'`,
  it fails closed with the `byok_*` codes in the organization's words (a member
  "Let your admin know", an admin "Replace it in Admin › AI models & keys"; no
  provider, no QuickMind), a provider's refusal lands on the organization's
  row, and usage is `paid_by = 'company'`. Removing it puts them back on the
  included AI. `company-ai-key-db.test.js` runs the SQL on a real Postgres
  (`QM_TEST_DATABASE_URL`). NOT yet run with a real provider key, and the
  section needs a new company build: `AI key set by an admin: … (ok)` is the
  log line.
- **Windows' Text size splits the pill from its glass** (2026-11-02, a GOFSCO
  tester's video). Chromium draws a window at the display's DPI scale TIMES
  Settings › Accessibility › Text size and sizes it in those pixels; the native
  glass multiplied DIPs by the DPI alone. At Text size ~117% on a 100% display
  the glass was 1/1.17 of the page, pulled to the 300×300 window's top-left
  corner: the sliver ~50 px above the pill, hovering it did nothing, the open
  glass above three buttons with nothing behind them. `native/qm-backdrop/
  index.js` `windowScale()` now draws every DIP shape at the window's real
  pixels per DIP (client pixels over content DIPs, over the DPI scale), 1
  wherever they agree (`backdrop-window-scale.test.js`). Never check the glass at
  100% only: Text size and display scale both move it. The same setting showed
  QuickMind's logo on the company pill (its `srcset` 2x copy, which Chromium
  takes at any scale above 100%); a company's app now draws no QuickMind
  picture anywhere (`brand.appImage`, ADR 0037). And it names no model: the
  enterprise plan is Auto, enforced (`modelSelection: false`), the server does
  not send `model_used` to a company's people, and the app has no AI Model
  page, strip model picker or provider logo (ADR 0037 decision 6;
  `enterprise-models.test.js`). NOT yet run on the tester's
  PC: `[qm-backdrop] window 300x300 is 351x351 px at DPI 96: glass drawn
  x1.170` is the log line.
- **Four model choices: Auto, Claude Opus 5.5, GPT-6.1 Terra, Gemini 3.8
  Flash** (2026-11-03). Llama 4 Maverick is gone, and the strip's dropdown
  (eleven models) and Settings' cards (five) offer the same list now:
  `config.js` `MODEL_PICKS`, copied in `desktop/lib/modelPicks.js`,
  `settings.js` `MODELS`, `mini-strip.html` and the strip's "Using …" labels;
  `model-picks.test.js` holds the five equal. An id names a choice, never a
  version (`gpt`, not `gpt-5`): the next model is a slug in `OPENROUTER.models`.
  A pick an earlier version stored, or an installed app still sends, goes
  through `modelPick` (server, after the plan lock) and `currentPick` (desktop
  settings, read and save): a renamed choice keeps its family (`gpt-5` → GPT),
  anything gone is Auto, never the unknown-model default (Sonnet). Opus 4.1
  was retired by Anthropic on 2026-08-05 and refused on a person's own
  Anthropic key; Opus 5.5 is $4/$20 against its $15/$75. GPT-5 and GPT-5 mini
  leave OpenAI's API on 2026-12-11, so a person's own OpenAI key runs on
  GPT-6.1 Terra and GPT-6 Luna (`gpt-mini`), and GPT-6 counts as a reasoning
  model there (`openaiFormat.isReasoningModel`). Auto's own models did not
  change: Gemini 2.5 (served to existing users "until further notice"), Haiku
  4.5, Sonnet 4.6, and GPT-4o for code, which leaves OpenAI's API on
  2027-01-14. The new slugs and prices are from OpenRouter's pages and
  LiteLLM's catalog (OpenRouter itself is unreachable from a cloud session);
  the OpenRouter Activity page after a deploy is the check. The choices need a
  desktop build to show; the server change works for installed apps as is.
  **Dictation cleanup has its own model**, `OPENROUTER.models.dictation`
  (llmClient tier `dictation`): Claude Haiku 5.5, $0.10/$0.50 against Haiku
  4.5's $1/$5, Haiku 4.5 its overload fallback, a base model (no credits). It
  thinks before answering unless told not to, so `openrouterClient`
  `_reasoningFor` sends `reasoning.enabled=false` to Haiku 5 ONLY: Opus 5.5 and
  Sonnet 5.5 refuse that with a 400, and no Claude may be sent a reasoning param
  that turns thinking on. Its cap is 2048 tokens (its tokenizer counts ~30%
  more). Opus 5.5 always thinks (medium effort): a slower first word than 4.1.
  `[cleanup] anthropic/claude-haiku-5.5 answered in Nms` is the measurement;
  no thinking tokens in OpenRouter's usage for it is the check.
- **The AI decides what a request means: ADR 0038, phase 0 built**
  (2026-11-03). "If someone speaking casually uses the word notes for
  something on their screen, it might not be QuickMind's notes", and the same
  holds for "meeting", "tasks", "remind me", "latest". Today a chain of word
  lists decides what the model is handed before it sees the request (the
  desktop's screen gate, the reply shortcut, `STEP_INTENT_RE`'s lookup round
  and its "answer from this data", the web gate, the forced file and note,
  the model routing). The scorecard (`server/scorecard/`: `cases.js`
  everyday requests and what they mean, `fixtures.js` one person's world,
  `todayRouting.js` today's chain, `score.js` the judge) runs them with no AI
  calls: `node server/scripts/scorecard.js`. First score, 74 requests: 51 OK,
  10 pushed (a saved-data lookup runs first and the answer is told to use
  it), 13 wrong (screen not sent for "what does she want?", "who sent it?",
  "translate it to Spanish"; "the latest on the Acme deal" sent to the web;
  forced files for "write a cover letter"; a note never read for "the
  offsite budget again"). `todayRouting.js` copies the lists written inline
  in `routes/ai.js`, and `scorecard.test.js` holds them equal to the route.
  Phases 1 to 4 (lookups and the screen, web search, actions that quote the
  user's words, model choice) ship one at a time, each only when it beats
  today on the live run. Not MCP to OpenRouter: OpenRouter's API runs no MCP
  tools, and QuickMind's lookups are already in-process tools shared with its
  MCP connector.
  **Phase 1's server part is ON by default** (`QM_MODEL_LOOKUPS=0` turns it
  off, and with it Auto's Flash floor: while it is on, Auto never answers a
  command on Flash-Lite, which dropped action blocks under it; the live
  scorecard, new way + Flash 27 of 32 right against today's 22; ADR 0038
  addendum). The answer's header gains a LOOKUP field like SEARCH
  (`actionEngine.js` `LOOKUP_RULES`, `livePrompt`, `_headerRequests`): the
  answering model says what of the user's data it needs, the route stops
  that pass before any text streams, the step loop finds exactly that
  (`runSteps({ lookup })`), and the model answers once more on the plain
  prompt with `agent/lookups.js` `resultsContext`. With it on, there is no
  `STEP_INTENT_RE` lookup before the answer, and the context lists the last 8
  recorded meetings as NOTES lists notes (title, the user's day, who was
  there, never what was said: `meetingsIndexContext`), or the model cannot
  know a meeting exists. No native tool calling: the
  header works on every provider and key, and nothing written before a lookup
  can be pasted. The live run: `OPENROUTER_API_KEY=… node
  server/scripts/scorecard.js --live` (today vs the model deciding, side by
  side; `--screen always` adds what the desktop part will send; `--variants`
  compares candidates in one run). Run eight times on 2026-11-03; the full
  run, every case, is the gate before main. The first full run (98 requests)
  beat today, 80 right to 76, but broke 5 that pass today; each got a fix
  (ADR 0038, "The first full run"). The second passed it: 87 right every
  time against today's 77, nothing that passes today broken (one 1-of-2 slip
  was 8 of 8 on both sides in a rerun). The
  scorecard also covers Rules,
  the Dictionary and Google (an app rule now matches the tab's site,
  `memory.js` `tabSiteName`; deleting a rule asks first; "Google: not
  connected" is said when the route knows). The desktop part (the screen with
  every command, "pointed at" only a hint for how much goes inline) is still
  to do.
- **A reply's draft is the only thing pasted: ADR 0039** (2026-11-04, on the
  branch). A reply that holds a message to send AND anything else (a line
  about a rule it changed, a question) puts the message between `[DRAFT]` and
  `[/DRAFT]` (`actionEngine.js` `DRAFT_RULES`); a reply that is only the
  message needs no block. `drafts.js` lives in the server, the desktop and the
  phone, held equal by `drafts.test.js`; `pasteTextOf` is the one draft, the
  whole reply when there is none, nothing when there are several. The shared
  renderer draws a draft as the card the user put together from the designs
  ("2, 3 and 5", `shared/draft-card.js`: "To ReelHunter", the message spaced
  as an email, Copy; a green "Pasted into Gmail" foot once the reply's
  automatic paste lands; versions in one card with a switch). A card has NO
  Paste of its own: it offered "Paste into Claude", the app that happened to
  be behind the strip, and the user had it removed the same day ("remove that
  paste to claude button and logic. its gonna cause issues"). Don't bring one
  back. The strip's automatic paste sends only the draft (`pasteTextFor`),
  and an answer to a command TYPED into the strip now pastes into the app
  behind it (`state.lastFocusedApp`),
  as a spoken one does; before, `replace-selection` skipped every paste while
  the strip had focus. The phone strips the markers (no card or Copy yet).
  The scorecard judges `paste` / `pasteHas` / `pasteNot`; `--area paste
  --variants current,before-drafts,today-before-drafts` is before and after
  on both flows (`current` is production's; without it there is no "after").
  Every scorecard case judges the paste decision but nine named in
  `PASTE_UNJUDGED` (until 2026-11-04 only the six paste requests did).
  `desktop/scripts/strip-draft-probe.js` checks the card and paste on the real
  page, `strip-scroll-probe.js` the reopen-at-the-end and native scrolling
  fixes of the same day. NOT yet run live or in a built app.
  A NEW email is sent, not pasted (same day, ADR 0039 addendum): its block
  starts `Subject: …` (`splitSubject`; a reply in an open thread or a chat
  message has none, and keeps Paste), and its card shows the subject and
  **Send via Gmail ▾** (Open in Mail): Gmail's compose page or `mailto:`, To
  left empty, plain text, the message on the clipboard past Windows' 2,000
  character link. `pasteTextOf` never carries the subject line. The scorecard
  judges `subject`. Its first live run: the model sometimes wrote the new email
  with no block, Subject line first, so the strip showed plain text; such a
  reply is the email's card now (`emailWithoutBlock`, `renderReply` in every
  reply renderer; notes keep `renderMarkdown`). The rule shows the layout
  (payroll then 8 of 8) and says a reply never has "Re: …", which did not hold
  (Flash-Lite 4 of 4, Flash 1 of 4): `splitSubject` drops a "Re:" subject line,
  so such a draft is a reply (no Send via Gmail, never pasted).
- **An email on screen is not code** (2026-11-04, ADR 0038 addendum). Auto's
  screen check (`aiServices.js` `_looksLikeCode`) read keywords as English
  words, so every Gmail screen went to the code model (GPT-4o): "<address>"
  was a tag, "let us know" a declaration. GPT-4o fixed the user's email and
  never saved the sign-off rule. It reads shape now (`route-code-screen.test.js`);
  the live comparison is `--variants current,on-gpt-4o,rule-and-now` (a
  variant's `model` answers every request on its side). Measured on the user's
  Mac: the rule saved 4 of 4 on Flash, 0 of 4 on GPT-4o; the prompt line gained
  nothing and stayed a candidate. A standing instruction for something a rule
  already covers changes that rule (`[RULE_UPDATE]`): both sign-off cases count
  a second rule as wrong. Main after the full run.
- **The full run after drafts and the routing fix broke 3** (2026-11-04, ADR
  0038 addendum): 90 right against today's 79. A lookup answered "summarize my
  notes on the Acme renewal" from the search's 200-character preview, never
  opening the note: a lookup now opens the top hit of a short search when
  nothing of its kind was read (`stepLoop.js` `READ_FOUND_MAX`). On Flash,
  "tell him Thursday at 3 works for me" sometimes asks about the calendar
  clash or offers a Gmail send card: candidate `reply-here`, which won that
  request and lost two others in the rerun, so it stays a candidate. The two
  that broke answered from the NOTES list without a lookup, quoting a note's
  first 100 characters as all of it: a cut preview now says so ("… (first 100
  of 264 characters)", `notesIndex.js`, one function for the route and the
  scorecard). Answers with no INTENT line are marked (`noHeader`) and counted
  in the report: 3 of 50 on the model side. After it, every notes request:
  15 right against today's 13, none broken.
- **Closing the strip never ends its chat** (2026-11-04, `desktop/lib/stripChat.js`).
  "Minimize the strip then open the mini strip again, it opened a new chat.
  empty chat." The minimize button and the hotkey sent 'strip-reset', which
  emptied the thread, and the reopen rebuilt it from the server's active
  conversation, which a strip chat never sets (the desktop sends its own `hist_`
  id). Now a close sends 'strip-closed' (drops the attached file, status line
  and fade timer only) and reopening lands at the end. What the strip SHOWS is
  what the AI gets: a typed question under a thread on screen continues it in
  any app. A request main starts fresh while a chat is open (a spoken command
  from another app, about highlighted text, the pill's command button, Ask
  QuickMind on a selection) is a NEW chat, shown as one: `state.startNewStripChat`
  saves the old one, resets the session (no id left for the server to reload it
  as "CURRENT SESSION", which had quietly undone every fresh start) and sends
  'strip-new-chat' before the question reaches the strip. Data wipes clear the
  strip too. `scripts/strip-scroll-probe.js` fires the close event
  `collapseStrip` really sends (red on the old tree: "0 of 7 exchanges after the
  close"). Needs a desktop build.
- **The pill follows the mouse to every screen** (2026-11-05). "When I move my
  cursor to different monitors, the pill would follow there … It remains where
  I left it." From 2026-08-19 (2096396e) a drop pinned its monitor (store
  `pillDisplayId`), and the tracker's cursor-hop stood down for good while that
  monitor was connected; boot pinned it again every launch. A drop is the only
  way to choose the pill's spot, so everyone who had ever placed it lost the
  follow. A drop (the pill's, or the open strip's) now chooses the spot, the
  anchor, never a screen; boot puts the pill on the mouse's screen and deletes an
  old `pillDisplayId`. `pill-follows-cursor.test.js` drives the real drag and
  the real tracker on two screens (red on the old code). Don't bring a pin back
  without a setting the person turns on. Needs a desktop build.
- **A name fixed by hand after dictation is offered for the dictionary**
  (2026-11-05, `lib/dictionaryCorrection.js` `_runDiff`). "It typed in … MOD
  … I changed the MOD to what I wanted, and then hit enter. I expected it to
  actually put it in my dictionary … Same thing I did for Gofsco." Three
  things kept the card away. A dictation of a word or two shares no WORDS with
  its correction ("Mods" → "MODHS" is 0% the same), and anything under 50% was
  "Text too different": a dictation of up to 3 words is now found in the field
  by its letters (`fieldSnapshot.closestSpan`, at most half the letters
  different). A name heard as two words and joined ("Mod HS" → "MODHS", "Go
  FSCO" → "GOFSCO") was paired word by word and offered as heard "Mod": runs of
  2–3 words are paired with the word they spell (`mergedRuns`), so the rule is
  `from: "mod hs"`. The diff aligns in lowercase, so "Gofsco" → "GOFSCO" was no
  change at all (`caseFixes`; a first capital alone on the dictation's first
  word is grammar and not offered). The card still ASKS: nothing is written
  until Add. `dictionary-learn.test.js` drives the real module on the macOS
  path (paste, retype, Enter, a send-on-Enter app clearing the box): 16 of 26
  red on the old code. Needs a desktop build; `[Dictionary] Short dictation
  found by its letters` is the new log line.
- **A signed Mac build works on macOS 26** (2026-11-05). Company build #11
  (MODHS, GOFSCO) and Auto-update #1088 stopped at signing on three macos-26
  machines: `security set-key-partition-list … -k *** <keychain>` →
  "SecKeychainUnlock: The user name or passphrase you entered is not
  correct". electron-builder 24.13.3 makes its temporary keychain with a random
  password and then gives that step the CERTIFICATE's password
  (`CSC_KEY_PASSWORD`, the masked ***); macOS 15 never checked it, macOS 26
  does. Every Mac job's first attempt runs on macos-26, so every first attempt
  failed, and with macos-15 down nothing could sign. Upstream fixed it in
  app-builder-lib 26.18; `desktop/scripts/patch-electron-builder-keychain.js`
  applies the same three lines at postinstall (patched / already fixed / an
  unknown shape left alone with a warning). `electron-builder-keychain.test.js`
  runs electron-builder's real `createKeychain` from the untouched 24.13.3 file
  (`__tests__/fixtures/`) with `security` recorded: red as published, green
  patched; it also fails if an upgrade leaves a shape the patch does not know,
  or a Mac job installs with `--ignore-scripts`. Run on real macos-26
  machines the same day: Auto-update #1089 and company build #12 signed,
  notarized and published on their first attempt.
- **Holding Right ⌘ for Command holds** (2026-11-05). "If I hold right
  command, it opens the pill and then drops it back down"; a double-tap
  worked. A command take reads the selected text with a copy once the mic is
  open (`getSelectedText`: System Events' ⌘C on a Mac, SendInput Ctrl+C on
  Windows), the key hook sees it, and to a held solo key any other key means a
  shortcut, so the young take was dropped (`voiceGesture.abandon`, under
  800 ms). Dictation reads no selection; a double-tap's key is up by then.
  `shortcuts.js` `_whileOwnCopy` tells every solo key that C and the left ⌘ /
  Ctrl are QuickMind's while the read runs (+250 ms;
  `soloKey.ignoreKeysFor`); any other key is still the user's (Right ⌘ then Z
  stays a shortcut). `command-hold-selection.test.js` drives the real
  registration and dispatch (red on the old code, Mac and Windows copies).
  Never send a key at a take's start without marking it the same way.
- **A note the AI changes updates while it is open, written out**
  (2026-11-05). "When updating notes in the main app or even in the strip, it
  doesn't update the notes live … I have to go back and go back to the thing
  and see it change … the same design we have for meeting notes in live
  mode." Both editors held a change from elsewhere while the caret sat in the
  note, and `document.activeElement` stays on the field when the window loses
  focus to the strip or a spoken command, so an AI edit showed only after a
  click elsewhere. The strip also took the new version's base without drawing
  it: the next keystroke saved the OLD text over the AI's, accepted. Now the
  saver's idle is the test, never focus (typing and an IME word still win),
  and the caret goes back where it was. An AI change (`source: 'ai'` on
  `notes-updated`, `ipc/notes.js` `broadcastNoteAction`) types itself in
  behind the meeting page's Comet caret (`src/shared/write-out.js`; the caret
  is one rule with `.lm-caret` in `css/write-out.css`): only the runs that
  changed, a new block hidden until the typing reaches it, about two seconds
  at the meeting page's pace. A key, click, paste, IME or dictation insert
  (`qm:before-insert`, `lib/ownFieldDictation.js`) finishes it first, and a
  save reads `final()`, never half a word. Polish / More professional /
  More concise write out too. A command closes the strip's panels to show its
  answer; a note open there when it began (`noteOnScreenAtCommand`, from the
  new-chat, message and answer-start hooks) opens again when the AI changes
  it, writing, and only for that command (a second answer start forgets it),
  never over a panel opened since. `notes-live-update.test.js` drives the
  real editors (10 of 15 red on the old code); `write-out.test.js` the module.
  Needs a desktop build.
- **An organization's own data sources (MCP servers): ADR 0040** (2026-11-05).
  An enterprise tester: "I can't find the connections … is this
  an add on we need to activate?" and "the Custom MCPs are centralized so all
  users of that organization can call it through the agent". Connect had been
  hidden in a company's app by `brand-preload.js` with the AI-apps connector;
  now only `#aiAppsSection` is. Admins add a source in Settings › Organization
  › Data sources (`src/overlay/org-sources.js`), choosing who signs in: `shared`
  (the default, the owner's call: the admin's sign-in serves everyone) or `each`
  (each person connects their own account in Connect, "From <company>").
  A source's `describe` answer is read once when its tools are listed and handed
  to every lookup, fenced (`guide`; Compass: "call describe first"). `server/companyMcp.js`:
  `company_mcp_servers` / `company_mcp_tokens`, one DCR client per company and
  server for the loopback only, in the company's name; tokens encrypted, renewed
  2 min early under a promise + Postgres advisory lock (a rotated refresh token
  is never spent twice); read-only tools on by default, others off until an
  admin turns them on (this replaces ADR 0011's per-call confirm for an
  organization's tools only). The model asks through LOOKUP (ADR 0038, no word
  list), the step loop offers each source's tools (`compass__find`), results
  fenced as data. Every MCP request goes through `mcpClient.mcpFetch` (SSRF guard
  + `QuickMind-MCP/1.0`: Compass's Cloudflare 403s default User-Agents). Two SDK
  1.30 faults fixed for personal servers too: `state()` is a method (adding any
  server threw) and the tool-call provider has its redirect URL (a connection
  never refreshed and died after an hour). The invitation now offers the
  company's own installers when staff set no link (`companyDownloads.js`, ADR
  0037 addendum). The `*-db.test.js` files take turns (`fixtures/realDbTurn.js`).
  NOT yet run against the real Compass (the cloud session's network policy
  blocks it): `node server/scripts/mcp-live-check.js https://compass.ewpdc.com/api/mcp --refresh`
  from a Mac is the measurement; runbook `docs/runbooks/organization-data-source.md`.
  Never write a test account's password anywhere. The screens need a company
  build. A sign-in that cannot start says why (`signInFailure`: the HTTP
  status, a firewall page's title, else the SDK's words) in the form, under the
  source and in the log (`[company-mcp] adding <address> failed: …`): the
  first try against the real Compass said only "Check the address". Under it
  was "[object Response]": `safeFetch` returned the `undici` package's
  Response, which is not `instanceof` the global one, so the MCP SDK took the
  object for the body and lost the status and the page of a refused
  registration (Compass's logs: both discovery documents 200, no register
  POST, so something in front of it answered). It hands back the global
  Response now (`_toWebResponse`); `safe-fetch.test.js` runs the SDK's
  `registerClient` on it (red before: the tester's exact message).
- **QuickMind asks the Mac less while it sits open** (2026-11-05). "When I
  have QuickMind open, it slows my machine down. Framerate and all that." On
  the owner's Mac: 24 AppleScript launches in 10 s, QuickMind's own processes
  too quiet to show in `top`. Two pollers never stopped. The front-app check
  (`lib/focusTracker.js`) launched an AppleScript every 1.1 s, each read sent
  the whole app list, icons too, three times (strip, pill, main window), and with a browser in front
  a second AppleScript fetched the tab's address for its favicon again. The
  Dock watcher (`lib/macDockProbe.js`) asked System Events where the Dock is
  every 0.3 s; stopping it alone felt "a little smoother". Now the read runs
  when the app in front changes, 350 ms after a click or a ⌘ ⌃ ⌥ key, and
  every 4 s otherwise, never under 1.1 s apart (`lib/frontAppSchedule.js`).
  The app change is seen by an in-process Accessibility check every 0.5 s
  (`macSelection.frontmostPid`) that launches nothing and asks no app; one
  call over 150 ms turns it off for the run (reads every 1.5 s then). A read
  with nothing new sends nothing, and a tab's favicon is fetched once per page.
  The Dock watcher asks every 0.3 s only with the cursor within 140 px of a
  screen's edge or for 1.5 s after the Dock moved, else every 2 s (cursor from
  AppKit, no app asked). At rest: 3 reads in 10 s (was 9), 1 list send (was
  9), 29 Dock queries a minute (was 201). `mac-background-load.test.js` runs
  the real tracker on a simulated clock (14 red on the old code); a failed
  read now counts toward the stall warning, which spaced-out reads would
  otherwise never reach. NOT yet run on a real Mac: the owner's osascript
  count over 10 s is the measurement, and `[focusTracker] the in-process
  front-app check took Nms` says the fallback is in use. Needs a desktop build.
- **Notes opens on the list; transforms are QuickDot prompts: ADR 0041**
  (2026-11-05). "the first page should be a list of the notes … that field
  input field section at the bottom makes no sense", then of the mockups "if
  we first click on notes, its just the list, and if they click on the note it
  becomes a side by side? and what if they want to expand? and can we add
  transforms? like custom ones?", "yes share them with quickdot". One page,
  three modes (`src/overlay/notes.js` `setMode`): the list (search and New
  note top right, no jot bar, no tabs), a note beside it, expanded (remembered).
  The sidebar's Notes always shows the list (`_qm_enterNotes`); an AI note
  action only refreshes (`_qm_loadNotes`) and never closes the open note. A
  transform of the user's own IS a QuickDot prompt (one list, the Free cap);
  Notes lists the ones that change text (`note-transforms.js`). Every Notes
  transform runs as QuickDot runs one, through `lib/transformCommand.js` (also
  QuickDot's now, byte for byte) and the lean endpoint (`notes:transform`),
  never the command pipeline, which could fire actions or answer in `[DRAFT]`;
  over QuickDot's cap it falls back to the pipeline. On a selection it sends a
  piece of the note (`note-selection.js`: characters in one block, whole list
  items as a list, or whole blocks), and nothing lands if the note changed
  meanwhile. A refused QuickDot save now says why and leaves the cache
  (`lib/quickdotPromptSave.js`). `scripts/notes-page-probe.js` (after `npm run
  build:renderer`) runs it all on the real page. Needs a desktop build.
- **QuickDot runs on its own model, thinking off, and pastes what was meant**
  (2026-11-05). "when it polishes text and pastes it … character like ";" or
  "'" get pasted weirdly … and it is slow". Slow: `QUICKDOT.model` was 'auto',
  the command router reading the whole request, and the output rules' "respond
  with exactly CANNOT_FULFILL" matched its reply route, so EVERY action ran
  Gemini 2.5 Flash with a 512-token thinking budget
  (`quickdot-model.test.js`). Now `OPENROUTER.models.quickdot`, Claude Haiku
  5.5 with thinking off, a base model; on a person's own Anthropic key too
  (`llmProviders/anthropic.js` `_thinkingFor`: Haiku 5 only, Opus and Sonnet
  5.5 refuse `disabled` with a 400). The route reads the quota, the plan's
  limit and the plan together, and the paste waits until the app has the focus
  back (`lib/pasteWhenFocused.js`), not a flat 400 ms. Characters: a selection
  copied from Word reached the model as "It&rsquo;s" (six entity names were
  known) and came back that way; Word's list marker as "![if !supportLists]>";
  a Mac copy with no HTML was read as HTML (Chromium's `readHTML` hands back
  the text: every "<" lost); and on Windows a selection read through
  UIAutomation was sent as the LAST copy's HTML, so another text replaced the
  one selected. `htmlEntities.js` (one file, server and desktop, held equal)
  decodes every HTML 4 name and number (128–159 as Windows-1252);
  `richText.selectionForModel` / `clipboardFlavours`; the HTML counts only
  with the text it was copied with. Escapes the MODEL adds (&#39;, \') are
  undone on the server when the request had none (`quickdotOutput.js`; markup,
  code and JSON answers left alone), so the answer now goes out whole.
  `scripts/quickdot-paste-probe.js` pastes 40 cases in Chromium: 29 red
  before, 0 after. NOT yet run against the live model (no key here):
  `[quickdot] "Polish" answered in N ms (selection read M ms …)` and the
  server's `[TIMING] quickdot answered in` are the measurement. The server
  half reaches installed apps on deploy; the selection half needs a build.
- **A Windows update's signature check gets 3 minutes; feeds keep recent
  blockmaps** (2026-11-06). A MODHS tester's log: 1.0.14 downloaded in full,
  then "failed" and was thrown away, twice in a morning. electron-updater
  6.8.9 gives PowerShell's Get-AuthenticodeSignature 20 s, a number in its
  code (`windowsExecutableCodeSignatureVerifier.js`); the check reads the whole
  ~375 MB installer as Defender scans it, and took 22.2 and 21.8 s there (13–19 s
  before, 27–38 s by hand) on a valid signature. `lib/updateSignature.js` hands
  NsisUpdater (its own hook, `verifyUpdateCodeSignature`) the LIBRARY'S check
  with 3 minutes and no console window: same command, same verdicts (held equal
  on the real node_modules file), and `[updater] signature check took N s
  (limit 180 s): …` in the log. `update-signature.test.js` drives the real
  ipc/updater.js, NsisUpdater and verifier with PowerShell faked at the
  tester's timings (red on the old code). An installed app checks with its own
  20 s until it runs a build with this, so such a PC needs one install by hand
  of that build. Every publish also deleted every older blockmap: an app with
  no blockmap of its version cached (6.8.9 keeps `current.blockmap`; the first
  update after an install by hand has none) got a 404 and the whole installer.
  `desktop/scripts/feed-prune.js` is now the one rule for what a publish
  deletes (auto-update.yml, enterprise-build.yml, publish-mac.sh): older
  installers go, the update blockmaps of the 10 versions before stay. The
  "waiting: the user is active" in the same log is the idle rule
  (lib/updateRestart.js), by design. Needs a desktop build and company builds.
- **A company's admins decide screen context, MagicDot and running apps for
  everyone** (2026-11-06, ADR 0037 addendum; company apps only, "the consumer
  side of quickmind will remain as it"; MagicDot left company apps entirely on
  2026-11-08, below, and with it Admin › Policies' third switch). `company_policies`
  (`server/companyPolicies.js`): each switch `on-locked` / `on` / `off` /
  `off-locked`; no row is screen context and MagicDot off, running apps on.
  Members read it (`GET /api/enterprise/policies`, `/me`), admins `PUT` it. The
  app DECIDES what a person gets every time (`desktop/lib/companyPolicy.js`):
  locked → the admin's choice; else the admin's choice since it last changed,
  until the person flips it (stamped on the server's clock in the synced
  `settingChosenAt`). Nothing is written to switch anyone off, so existing
  users find both off on every computer and can turn them back on. Every reader
  goes through `companyPolicy.isOn` (screen context's `state.screenContextEnabled`,
  MagicDot incl. preset hotkeys and right-click presets, the + menu's lists and
  the background tab readers); in QuickMind's own app it reads the stored
  switches exactly as before. Don't add a reader that bypasses it. The chip
  opens a menu (`src/shared/screen-context-menu.js`), Settings › Assistant has
  the switches with "Set by your admin", and Settings › Organization is now the
  sidebar's Admin group (AI models & keys, Data sources, People & invites,
  Policies; `src/overlay/organization.js`, `admin-policies.js`). Since
  2026-11-07, off means not offered: no Screen Context chip in the strip or
  the composer (`showsScreenChip`), the pill's middle button shows only its
  "open the strip" glyph (`floating-btn.js` `_pillShowsFocusedApp`, the same
  rule), and the pill's command button is the company's logo with no blue
  (`brand-preload.js`, a meeting's Stop untouched). The open strip is
  click-through except over what `src/strip/takes-mouse.js` lists: anything it
  adds to `<body>` (a menu, a dialog) must be there, or clicks and scrolls go
  to the app behind (the chip's menu read as "frozen"). The + menu froze
  for another reason: `brand-preload.js` wrote an attribute back whenever it
  said "quickmind" in any case, changed or not, and its own observer heard
  each write, so a row titled "QuickMind Admin — tryquickmind.com" (a
  tester's Chrome tab) held the page's thread forever: no code, no frame, no
  click, in any window of a company's app that met such a value. It now
  writes only a change and drops the records its own writes queue
  (`brand-preload-settles.test.js`; `scripts/context-picker-reopen-probe.js`
  opens the real menu with the brand script, on Windows and a Mac by
  `context-picker-reopen-probe.yml`). Anything the brand script writes must
  be idempotent. The settings store was blamed first (electron-store 8
  parses its whole file on every `get`): `companyPolicy`'s inputs are now
  read once and kept until the file changes, and that stays, but it was not
  the freeze. Never put a `store.get` on a per-event path. The server
  does NOT strip screen content when locked off. `scripts/company-policy-probe.js`
  (36 checks, real mouse) and `enterprise-brand-probe.js` run the real pages. Needs a
  deploy (table + routes) and a company build.
- **AI models & keys: a key per provider, a model per task, a budget that
  warns** (2026-11-06, ADR 0037 addendum, phase 2; company apps only). Admin ›
  AI models & keys (`src/overlay/admin-ai.js`, `GET /api/enterprise/ai` draws
  it all; `/ai-keys/:provider`, `/ai-models`, `/ai-budget`). A company may
  hold an Anthropic, an OpenAI and an OpenRouter key; EVERY call picks one by
  its model through one rule, `companyModels.pickProvider`, applied in
  `llmAuth.routeFor` (gateway, OpenRouter client, tool loop): Claude on the
  Anthropic key, GPT on the OpenAI key, the rest on OpenRouter, else the first
  direct key mapped to its tier. A refused key stops only the calls routed to
  it; nothing moves to another key or model. Don't read a company key's
  top-level `provider`/`apiKey` to make a call: route it. Per task
  (`company_ai_settings`; in a company's app, which has no MagicDot or
  meetings since 2026-11-08, quick is a note's transforms and long a long
  document): commands, quick (QuickDot says `task: 'quick'`),
  long (meeting notes say `'long'`), web; `aiServices._companyTask` applies the
  admins' model AFTER the plan clamp, or QuickDot's no-premium ask would swap an
  admin's Opus for Flash (red on the first order). A choice must run as itself
  on the keys present; a key a choice needs cannot be removed. The budget only
  warns: an hourly sweep under the job lock (`companyBudget.sweep`) emails
  admins at 50/80/100% once each a month; nothing in a request reads it.
  `company-ai-routing.test.js` runs the real gateway against a stand-in
  network, `company-ai-settings-db.test.js` the SQL on a real Postgres,
  `scripts/admin-ai-probe.js` the page (22 checks). Needs a deploy and a
  company build; NOT yet run with real provider keys.
- **The activity console: details of requests, never what anyone asked**
  (2026-11-06, ADR 0037 addendum, phase 3; company apps only). Admin ›
  Activity, first in the Admin group (`src/overlay/admin-activity.js`):
  Overview, By person, Request log, Admin changes, one range (today, 7 days,
  this month, 90 days, on the admin's clock) over all four, Export CSV.
  `companyActivity.track(feature)` sits on `/command`, `/quickdot`, `/chat`
  (before `withLlmAuth`, so refusals count), `/transcribe`, `/log-dictation`
  and a meeting's summarize routes, and writes ONE `company_requests` row per
  request of a company's member: feature, model, the key it ran on, tokens,
  the company's spend, time and first words, how it ended (read from what the
  route sent: a 4xx/5xx or an SSE error before text is an error, after it a
  warning), the app's version, the data sources asked. Never the words; kept
  120 days. A new route a member's AI goes through gets `track` too, or the
  console never sees it (`byok-wiring.test.js` lists the tracked ones).
  `company_audit` holds what admins changed, in our own sentence, never a key:
  a new admin route records its change through `audit(req, …)`. A company's
  app sends `x-qm-app` / `x-qm-update` (its version, its update's state);
  QuickMind's app sends neither. Only this view's page column is 1180 px
  (`#adminActivityView { --content-col }`), and a narrow page drops the
  columns the details panel also shows. `company-activity-db.test.js` runs it
  on a real Postgres, `scripts/admin-activity-probe.js` the page (29 checks
  at 1440/900/720 px). `npm run preview:activity` (desktop/) serves the real
  page in a browser with the probe's sample, no server or account. Needs a
  deploy and a company build; NOT yet on either.
- **Updates download only what changed: ADR 0042** (2026-11-06). "It feels
  like … I'm downloading the entire app again." electron-builder writes
  app.asar with our files first and every dependency after them, and the
  update compresses it as one stream, so any code change re-sent the whole
  compressed archive: 35.9 MB on Windows, 46.0 MB on a Mac for 1.0.16 →
  1.0.17 (under 1 MB of code changed). Dependencies now live outside app.asar
  (`asarUnpack: node_modules/**`), every file in the Mac app gets one date
  after the staple (`lib/bundleTimes.js` from `scripts/notarize.js`; the
  Mac zip records dates, and 7,805 of them changed every build), and Mac
  signing skips the ~650 data files that moved out (`mac.signIgnore`; native
  code still signed). Measured with the real tools: about 7 MB on Windows
  and 6–9 MB on a Mac (at most app.asar's 8.6 MB compressed, the one entry
  that changes).
  `scripts/update-size-probe.js <old> <new>` repeats it before any packaging
  change; `update-size.test.js` is red on the old layout. The first update
  across the change downloads the moved dependencies once (44.9 / 53.8 MB).
  A Mac's first update after a dmg install downloaded all ~430 MB
  (electron-updater diffs against the last update.zip it downloaded, and a
  dmg leaves none). Now the Mac makes that file once the feed says it is up to
  date (`lib/updateSeed.js`, ADR 0042 addendum): an APFS clone of the
  installed app (`cp -c`), the build's one date, zipped by the build's own 7za
  (shipped as `Resources/7za`, made executable in afterPack) with
  electron-builder's arguments in UTC (the build zips in UTC too, `TZ` set in
  notarize.js), kept only if size and SHA-512 are the published zip's, else
  never tried again for that version. Never during a meeting, call, dictation
  or command, nor on battery. Change none of those three (the 7za, its
  arguments, the time zone) on one side only: `update-seed.test.js` holds
  them equal to electron-builder's and goes red without the date step. Needs
  new builds; NOT yet seen on a real Mac or in a real update: `[updater]
  update.zip made from the installed app …` and then `Full: …, To download:
  …` in quickmind.log are the measurement. The first Mac builds of the new
  layout (Auto-update #1094, company build #18) failed to pack with EEXIST:
  the release jobs install the repo root's dependencies too, electron-builder
  takes 46 packages from both installs into app/node_modules, and on CI it
  copies by hard link, which refuses the second copy. `build:mac` runs
  electron-builder with `USE_HARD_LINKS=false` (copies, as Windows does): the
  6,577 dependency files then match the old layout's, path and content. Keep
  it there; `update-size.test.js` packs one package from both installs the
  way CI does.
- **Microsoft 365 in a company's app: ADR 0043** (2026-11-08, on the branch).
  "i wanna add office 365 connector for the enterprise solution." Each person
  connects their own Outlook, calendar and OneDrive in Settings › Connect
  (company apps only, `companyOnly`): delegated permissions only
  (`config.js` `MICROSOFT_GRAPH_PERMISSIONS`), PKCE plus the client secret
  through the loopback, tokens in `user_integrations`; the row shows the
  account. Reads are LOOKUP tools (`integrations/microsoftTools.js`: mail, a
  thread, the calendar, people, files, a file's text through `officeText.js`),
  plus the week's events and the unread count in every request
  (`fetchMicrosoftContext`); mail and files are never prefetched. Writes wait
  on their card (`ACTIONS.microsoft`): send, reply in the thread, events (a
  Teams link on `online`), save to OneDrive (a folder named for the company).
  `actionProvider.routeAction` decides which account runs a card, and a
  reply's card names whom Outlook will really send it to (`describeReply`),
  never the model's "to". Graph answers in UTC; a time the person said is
  their wall clock, sent as a UTC instant. Refusals are words
  (`desktop/lib/microsoftConnect.js`). Nothing Microsoft-only names
  QuickMind: `companyPrompt` rewrites the system prompt alone. The OAuth
  state store is one module now (`integrations/oauthState.js`).
  **One app per company, no shared app** (same day, ADR 0043 addendum: "i
  dont want "QuickMind" be seen … build B, their IT will register it"). Each
  company's IT registers a single-tenant app in its own Entra (redirect
  `http://localhost:43110/oauth-callback`, the delegated permissions granted
  for everyone; `companyMicrosoftApp.itGuide`, the admin card's Copy steps
  for IT, `docs/runbooks/microsoft-365-app-registration.md`) and an admin
  pastes client ID, tenant ID and secret in Admin › Data sources ›
  Microsoft 365: checked with Microsoft (client credentials) before saving,
  the secret encrypted (`server/companyMicrosoftApp.js`,
  `company_ms365_apps`). Connect, renewal and Continue with Microsoft run on
  it, on its tenant only (another organization's token is refused); a token
  row is bound to its app (`metadata.app`), so a changed app signs that
  company out and a replaced secret does not; a refusal about the app lands
  on its `status` (*Needs attention*). Nothing reads `MICROSOFT_*` from the
  environment and there is no admin-consent flow: never add a shared app
  back. Every Microsoft flow comes back to `localhost` (the loopback also
  listens on `::1`). NOT yet run against Microsoft (the cloud session cannot
  reach it): with a company's three values in the environment,
  `node server/scripts/microsoft-live-check.js --check-app`, the plain run and
  `--sign-in --show` from a Mac are the measurement. Needs a deploy (table and
  routes) and a company build.
  The same day, **Continue with Microsoft** on a company's sign-in screen
  ("if the username matches who got invited it should work"; ADR 0043
  addendum): our server signs them in, not GoTrue's azure provider.
  `microsoftSignIn.js` believes an id_token only with PKCE, its nonce and
  Microsoft's signature (`jose`), refuses personal accounts, and counts only
  addresses Microsoft vouches for: the UPN, an email only with `xms_edov`,
  never a bare email claim (the "nOAuth" flaw). The first that may sign in by
  the code's own rule (`signInEligibility`) gets the code's session
  (`finishSignIn`). The desktop half is `lib/entMicrosoftSignIn.js` on the
  loopback's `/oauth-callback`; the button shows when the brand answer says
  `microsoftSignIn`. `--sign-in --show` on the live check prints the
  addresses a person's account will match.
- **No meetings and no MagicDot in a company's app** (2026-11-08, ADR 0037
  addendum; "company apps only will have the quickdot and meetings removed.
  including the whisper.cpp models from the package and libraries … keep notes
  and transforms. for transforms, just remove the quickdot options. keep the
  custom transforms."). One list, `desktop/lib/companyFeatures.js`
  (`has('meetings')`, `has('quickDot')`, false in a company's app); the brand
  carries it to the pages as `off`, `brand-preload.js` hides every element
  marked `data-qm-feature="meetings"` / `"quickDot"`, and
  `src/shared/company-features.js` (`featureOff`, `viewOff`) is for what a
  page decides in code. A new way into either needs the mark, or it shows in
  company apps. Meetings: `main.js` takes `companyFeatures.meetingsIpc()`,
  the recorder or `ipc/meetingOff.js`, which answers every page channel with
  "no meetings", exports the recorder's calls (the tray, updater, sign-out and
  Wipe all data reach it the same way: never `require('./meeting')` directly),
  and removes the downloaded models, voiceprints and diagnostic bundles earlier
  builds left (never `pending-meetings`). MagicDot: `ipc/magicDot.js`
  registers the prompt list (`registerPromptList`, what Notes' custom
  transforms are made of) in every app and returns before the dot in a
  company's: no uiohook, window, preset hotkeys or right-click presets. Notes'
  transforms stay, their QuickDot words marked. Package: `company-build.js`
  leaves out `MEETING_ENGINE_RESOURCES` (the whisper.cpp helper and its
  onnxruntime / sherpa-onnx / transformers.js, its models, the Mac
  transcriber) and the Speech and call-audio Info.plist keys;
  `build:mac:company` / `build:win:company` (QuickMind's scripts without the
  staging) are what `enterprise-build.yml` and `release-mac.js --company` run,
  without the engine's caches or gates (`COMPANY_RELEASE_GATES`), and each job
  checks the package has none of it. Server: a member's request gets no
  meeting records, index or lookups (`_meetingsHere`, `runSteps({ meetings:
  false })`), and `companyPrompt` drops the guide's MEETINGS and QUICKDOT
  (`FEATURE_PHRASES`, each held to its sentence). `company-no-meetings.test.js`
  (24) and `scripts/enterprise-brand-probe.js` are the checks. Needs a deploy
  and a company build; the build's "Verify the meeting engine is not in the
  package" step is the measurement.
- **Windows' glass tint is 70 to 100; the sidebar's sections fold and move**
  (2026-11-08). "If I put the tint all the way to 0 … this is behind the white
  background … 70% is the minimum, and the max can go to 100": under a thin
  shade Windows' acrylic let a white page through and the window washed out.
  `lib/glassTintPref.js` `TINT_FLOOR` (Windows 0.7, macOS 0) is held where a
  tint is read (`effectiveTint`), drawn (`backdrop.setGlassAlpha`, so a value
  synced in or stored before is drawn at 70 too) and chosen (the slider runs
  70–100 on Windows only); the default is 70. The sidebar's WORKSPACE,
  PERSONALIZE and ADMIN are sections (`overlay.html` `#navSections`,
  `src/overlay/nav-sections.js`): a click on a name folds it (the open page and
  a meeting being recorded or written stay in view), a drag on it moves it (the
  others glide out of the way; Alt+↑/↓ from the keyboard; Escape puts it back),
  and ADMIN is first for an admin until they move it, also over an order saved
  before they were one. The order of the sections on screen and the folds are
  in localStorage, that computer only. Memory moved into PERSONALIZE (it sat
  after the last section and read as part of whichever came last). The
  collapse arrow is the pages' white, not `--t3`. `scripts/nav-sections-probe.js`
  (32 checks, real mouse) and `nav-sections.test.js`. Needs a desktop build.
- **QuickMind makes Markdown files** (2026-11-08). "The app should be able to
  generate .md files." A `.md` is a fifth `[FILE]` type beside PDF, Word, Excel
  and CSV: `{"type":"md","filename":"…","content":"…"}`, the whole document in
  `content` (`fileGenerator.js` `generateMarkdown`, `text/markdown`); a spec in
  the PDF/Word or table shape is written out as Markdown, so "make that a
  markdown file instead" works. Every generated file's name now ends in its
  type's extension, and a nameless one is `file.<ext>` (never QuickMind's
  name). Download, Save to Drive (`driveUpload` `MIME_BY_EXT`: an extension
  it did not know was renamed `.pdf`), OneDrive and an email attachment take
  it; the phone's card opens it in the share sheet. An answer only FORMATTED
  in Markdown is not a file (the prompt says so). A Markdown FILE names a file
  ("a markdown file", "md file", ".md": `screenEditIntent` `NAMES_FILE`,
  `noteIntent` `NAMES_FILE_FORMAT`), so "fix this doc and give me a markdown
  file" keeps its file, while "rewrite this doc in markdown" is still the edit.
  Scorecard: five `file-md-*` cases, `fileType` judged live, and a requested
  file the route drops as a screen edit is judged offline now (that case was
  red). The server half reaches installed apps on deploy; the busy card's "MD"
  and the Help line need a desktop build. NOT yet run against a live model:
  `--area files` on the live scorecard is the measurement.
- **No character cap on a request** (2026-11-08, both apps). "Remove the
  character cap to stop receiving the api errors and ai stream errors … for
  both enterprise and the client consumer app." `/api/ai/command` and
  `/api/ai/quickdot` refused anything over 20,000 characters with a 400 (a long
  paste in the strip, the main window or the phone; a long QuickDot selection),
  and read-aloud refused an answer over 20,000 (it speaks the first 6,000 of
  any answer anyway). All three are gone, with `TOKENS.commandMaxChars`,
  `QUICKDOT.maxChars` and the app's `QUICKDOT_MAX_CHARS`; the 25 MB request
  body is the only bound left. What a long request meets instead is handled,
  never refused: (1) the reply is at most 8,192 tokens, so a transform longer
  than 12,000 characters is done in pieces inside its ONE QuickDot request
  (`server/transformPieces.js`: paragraph breaks, ``` blocks kept whole, three
  at a time, joined in order, a declined piece kept as it was, metered in one
  transaction and counted once); without it a long Polish came back cut short
  and was pasted over the person's text. (2) A request longer than its model
  reads (`server/promptTooLong.js`, each provider's wording) goes once more on
  Gemini 2.5 Pro on QuickMind's key (`openrouterClient` `_longerModel`, stream
  and one-shot); on a person's or a company's own key nothing switches model:
  `byok_too_long`, in words. Notes' pipeline fallback stays only for a server
  from before this change. `no-character-cap.test.js` (28; the server half red
  on the old code), `transform-command.test.js`; ADR 0041 addendum. Needs a
  deploy; Notes sending a long note whole needs a desktop build.
- **Big files: ADR 0044** (2026-11-08). "So what if someone wants to send a
  file that is greater than 25mb?", then "do 1, 2 and 3". (1) Attach up to 100
  MB (it was 20, and 5 for Word and Excel), its text up to 200,000 characters
  (it was 60,000, cut without a note), all of it searched (`rag.js` 460 chunks,
  100 a Voyage request): `desktop/lib/attachLimits.js`, Excel past 5 MB read as
  a stream. (2) Saving and sending a made file up to what each service takes:
  Drive 5,120 GB (resumable past 5 MB), Gmail a 25 MB message (its upload
  endpoint past 5 MB; the old 20 MB file was over Gmail's own limit), Outlook
  150 MB (draft, upload session in pieces, send), OneDrive 250 GB (session past
  250 MB). The file saved or sent is the one MADE, photos included: kept 24
  hours on the server (`server/generatedFiles.js`, `generated_files`, by spec
  hash, owner only, pruned hourly, cleared with chats); before, every save or
  send rebuilt it from its spec without the attached photos. Save to Drive
  sends a file too big for one request as its spec. (3) A [FILE] block the
  8,192-token answer ran out of room in is finished in rounds
  (`server/fileInPieces.js`, at most 12), and the saved reply carries the whole
  file. `generated-files-db.test.js` (real Postgres), `save-send-limits.test.js`,
  `file-in-pieces.test.js` (a cut 300-row workbook built whole),
  `rag-whole-attachment.test.js`, desktop `attach-limits.test.js`. NOT yet run
  against the live services (unreachable from a cloud session). Needs a deploy
  (table, routes) and a desktop build (attachments, Save to Drive).
- **Nothing is cut without a word: ADR 0045** (2026-11-09). "So what are the
  character limits for streaming?", then "fix both". (1) An answer at its
  8,192-token limit used to stop mid-sentence, silently. The stream now says it
  (`reportCut`: OpenRouter's "length" or the provider's own word,
  `openrouterClient.ranOutOfRoom`, and both direct providers; only the command
  route asks, every other reader would take the object for text), the route
  marks done `cut` / `continuable` (`server/answerContinue.js cutWhere`: a
  [FILE] cut is finished in rounds and not marked; one inside an action block
  is not continuable), and a card says so (`desktop/src/shared/cut-notice.js`,
  the phone's `ChatScreen.js`). Continue is `/command` with
  `continueAnswer: true`: the request is `CONTINUE_INSTRUCTION`, never the
  client's words (no word list in the route may fire on it; the decisions that
  matter are guarded on `_continuing`), the answer comes from the client's
  thread or the saved conversation (the phone sends none) and goes back whole
  (as every earlier message does since the same day, below), the
  model's repeat of the last words is taken out (`createJoiner`), and the rest
  joins the saved answer (`appendToLastAnswer`, only when it ends like the
  client's copy). It streams into the same bubble (strip
  `resumeStreamingBubble`, main window `_ovContinue`), first-half cards kept and
  not redrawn. A cut answer is not pasted; the strip pastes the whole once a
  continuation finishes it. (2) A long dictation's cleanup ran out of its 2,048
  tokens and the word check passed the cut text (a word counts as kept anywhere
  in the answer). The room now grows with the words (`server/dictationRoom.js`,
  up to 8,192), an answer at its limit or later than the client waits pastes
  the uncleaned transcript (paths `cut` / `deadline`), spaces keep the JSON
  answer's connection alive (`server/slowJson.js`), and the desktop waits in
  proportion (`lib/dictationWait.js`, sent as `cleanupWaitMs`) and pastes the
  words tidied locally if cleanup still fails, never "Transcription failed".
  `answer-continue.test.js`, `answer-continue-db.test.js` (real Postgres),
  `long-dictation.test.js`, desktop `answer-cut.test.js`,
  `dictation-long-wait.test.js`; `scripts/strip-cut-probe.js` and
  `scripts/chat-cut-probe.js` drive the real pages. NOT yet run against a live
  model: `[cut] the answer reached its length limit`, `[continue] joined the
  saved answer` and `[cleanup] the answer reached its limit` are the lines.
  Needs a deploy and a desktop build.
  The same day, **the strip's 45 s stall timer hears the keep-alive** (ADR 0045
  addendum). It reset only on text, a status line or a step; the server's
  `:hb` (every 15 s, `routes/ai.js`) was dropped by the desktop's reader, so a
  long file's next part (written whole, about a minute), a model thinking or a
  slow lookup read as silence, and the strip cancelled a working answer with
  "The model provider timed out" in place of its text. `streamAICommand(…,
  { onAlive })` hands each SSE comment to the caller and yields nothing for it;
  `ipc/strip.js` (command, resume, Continue) and `ipc/pill.js` (voice) send
  `strip-stream-alive` while the stream is the live one. A real timeout keeps
  the text, not pasted, with the cut card's `stopped` variant ("Stopped before
  the end", no Continue). Any new stream the strip shows passes `onAlive`, or
  its quiet stretches time out. `stream-keepalive.test.js`,
  `strip-keepalive.test.js`, `scripts/strip-stall-probe.js` (real page, fake
  clock; 6 of 8 red on the old page). Needs a desktop build.
  And **an answer has its model's own room** (ADR 0045 addendum): "can't we
  just remove those limits? and keep it like that?", "it's not just open
  router, even when adding API keys like the enterprise server". Every streamed
  answer asked for 8,192 tokens; now each asks for its model's own maximum
  (`server/answerRoom.js` `roomFor`: Claude 128K, Haiku 4.5 64K, GPT-6.x 128K,
  GPT-4o 16K, Gemini 64K, Sonar 128K, gpt-oss 32K, unlisted 32K) in
  `openrouterClient` (QuickMind's key, own and company OpenRouter keys) and
  both direct adapters (own and company Anthropic and OpenAI keys). A refusal
  about room (OpenRouter's "can only afford N", a model's stated maximum, the
  request plus its room past the window, an Anthropic or OpenAI 429 counting
  the maximum) is asked once more with what the key can take, never under
  8,192, before anything reads it as a key or length problem; no request is
  tried more times than before. The 15-minute stream ceiling is gone in all
  three; the 90 s no-data check stays. Non-streamed completions, file rounds,
  QuickDot pieces and dictation cleanup keep 8,192. `ANSWER_MAX_TOKENS` (unset)
  is an operator's brake. Don't add a room of our own back below a model's.
  `answer-room.test.js` (11 of 19 red on the old clients). Server only: a
  deploy. NOT yet run live: `refused N tokens of room` is the log line.
  And **a follow-up gets the conversation whole** (ADR 0045 addendum: "fix
  the follow up next"; the screen's 200,000 left as is). Each earlier message
  went back cut to 10,000 characters (`sanitizeHistory`), on the phone to 1,200
  in its CURRENT SESSION block, read from the chat's FIRST 200 messages, none of
  it said: "sort that list" after the 183 facilities saw a dozen. Now
  `server/conversationHistory.js` keeps every message whole (no
  `historyMaxMsgChars`, no `answerContinue.forModel`), `server/historyFit.js`
  `fitHistory` sizes a follow-up to the answering model's window
  (`answerRoom.windowFor`) in `llmGateway.llmStreamWithHistory`, every key:
  whole while it fits, the oldest out first with a note, the newest's start and
  END if even it does not fit. The phone's block is whole too, `fitSession` to
  the smallest routed window (~250,000 characters), and it and Continue read the
  LATEST messages (`getConversationMessages(…, { latest: true })`). Don't cut an
  earlier message anywhere else: fit it here. `history-whole.test.js`,
  `conversation-latest-db.test.js`. Server only: a deploy.
- **The ×, the Admin group and the company icon on Windows** (2026-11-09).
  (1) "If a user hits the "x" button, it should remove the app from the list
  of apps on the bottom … but continue to run on the … app tray": the × and
  Alt+F4 HIDE the main window on Windows (`windowManager.hideMainToTray`, both
  apps; it minimized before, which kept it on the taskbar). The tray's click,
  the app's shortcut (second-instance) and the hotkeys show it; no tray, it
  minimizes. The glass goes solid first, as for a minimize, and the main
  window's 'show' lifts it (`state._mainShieldedForHide`), or it came back
  opaque. The first time, the tray says it is still running (Windows 11 tucks
  new tray icons under ^; `trayHintShown`). – still minimizes; macOS and Linux
  unchanged. `close-to-tray.test.js` drives the real handlers (old code:
  `['solid','minimize']`). (2) An admin saw no Admin group until a restart:
  `organization.js` asked once at load and a failed ask meant "not an admin",
  while the window outlives it (a login launch before the network, the
  updater's silent restart while the person is idle or locked, which reads as
  the group "disappearing while away", a sign-in reusing the window, a role
  changed while open). It asks again on failure (5, 15, 45 s, then every 2
  min), on coming to the front (every 20 s at most; 3 s while an ask has
  failed) and on sign-in (`clear-user-data`); `admin-nav-recheck.test.js`. (3) "A black
  border around the app icon" on the taskbar and in the tray: both companies'
  light logos sat on the Mac's near-black tile, 16% all round, on Windows too.
  On Windows the logo is now the icon (no tile, margin trimmed; a logo with its
  own background keeps it), a logo that would vanish on the light or dark
  taskbar gets a thin edge in the OTHER taskbar's colour (an outline where it
  is needed, invisible on the other; black left a ring), and every size
  is drawn into one .ico (`icon-win.ico`, `scripts/ico.js`) that the exe and
  the tray (`brand.appIco`) take as they are; the Mac keeps its tile (ADR 0037
  addendum, `company-icon-windows.test.js`). Not seen with the real logos yet:
  the build logs `Windows icon: …`. All three need a desktop build; the icon a
  company build.
- **Mac builds: Electron's own audio key, and Apple's timestamp server**
  (2026-11-09, company build #23; ADR 0037 addendum). Windows built; both Macs
  failed. (1) Since Electron 43, Electron's own Info.plist carries
  `NSAudioCaptureUsageDescription`, and electron-builder starts from it, so
  leaving a key out of `extendInfo` does not remove it: the afterPack hook
  (`adhoc-sign.js`) takes the meeting-only keys out of a COMPANY app's plist
  (`company-build.js` `stripMeetingInfo`) before its real-signing return.
  Anything that must not be in a packed plist goes there, not only in
  `extendInfo`. (2) electron-builder signs file by file with `--timestamp`,
  and one unanswered request to Apple's timestamp server failed the build
  ("A timestamp was expected but was not found"). `build:mac` and
  `build:mac:company` put `scripts/codesign-retry/` first on PATH: its
  `codesign` retries a timestamp miss only (5 tries), everything else passes
  through. Keep the shim executable in git. `company-mac-build.test.js`.
- **A data source's whole answer reaches the answer** (2026-11-09, ADR 0040
  addendum). A MODHS tester: "Compass confirmed 183 facilities, but the
  results cut off partway through the 7th one again." A source's answer was cut
  to 8,000 characters (`companyMcp.js` `RESULT_MAX`), then to 6,000 for the
  answer (`stepLoop.js` `fence`, a note's `DOC_MAX`), then with every other
  lookup to 24,000 whole lines (`LINES_MAX_CHARS`), and the file rounds (ADR
  0044) never got the lookup and read 60,000. Then "remove those limits":
  NOTHING a lookup reads is cut for the answer (a source's answer, a note, a
  meeting's notes, an Outlook email, a OneDrive file, every sheet row), and the
  rounds read all their material (the lookup first, `fileMaterial.js`). The
  one bound is what a model reads at all, `promptTooLong.js`
  `MOST_A_MODEL_READS` (2.5 million characters): past it every model refuses,
  so the excess is cut with a word (`cutLines`, `fileInPieces` `MATERIAL_MAX`)
  and the request still answered. Don't add a per-item cap back. What stays:
  the Office reader's zip-bomb guards (15 MB a file, 20 MB a part) and the
  tool model's previews (5,000 / 6,000 / 4,000, told the answer gets it all).
  `data-source-whole.test.js` (8 → 183 facilities; each removed limit red on
  the code before). Needs a deploy only (server).
  Changed 2026-12-04 (issue #111, ADR 0040 addendum): a data source result is
  capped at 200,000 characters while it is read (`MCP_RESULT_MAX_CHARS`), one
  request reads at most 400,000 from data sources (`MCP_TURN_MAX_CHARS`), each
  call has our own timeout (`MCP_CALL_TIMEOUT_MS`, 45 s, its own, not what is
  left of the step loop), calls at once are limited per source (4), per
  company (6) and per server (16), so one company's slow source cannot stall
  another (`MCP_MAX_PARALLEL_SOURCE`, `_COMPANY`, `MCP_MAX_PARALLEL`), and the lookup lines
  for the answer stop at 500,000 (`LINES_MAX_CHARS`). Every cut and every
  failed call is said to the step model and the answer, never silent.
  `mcp-limits.test.js`.
- **A company's own server: ADR 0046, built on `staging`, serving at
  modhs-staging.tryquickmind.com** (2026-11-11). MODHS's test server first, its real one after: "the
  server is a test server, just for us to make sure everything is good". It is
  production's single host with what only AWS gave it replaced
  (`infra/selfhost`): `infra/host/stack` with `infra/selfhost/stack` laid over
  it, Compose merging `compose.selfhost.yaml` over production's file (TEI, a
  company's sign-in: no Google). Secrets made on the server once (`secrets.sh`,
  `/etc/quickmind/generated.env`: keep it safe, it holds GoTrue's secret and
  the encryption key) plus `SERVER_SETTINGS`, one GitHub secret of `KEY=value`
  lines (`infra/selfhost/scripts/settings-from-production.sh` makes it); the
  image in ghcr.io; deploys over SSH from `staging`
  (`.github/workflows/deploy-selfhost.yml`, GitHub environment
  `modhs-staging`), never from `main`, with no AWS access; backups on the disk
  and to R2 through the AWS CLI in a container, so the host's `restore-db.sh`
  runs unchanged. The owner kept Deepgram, Resend as it is and the domain
  (`modhs-staging.tryquickmind.com`). Memory search runs on TEI
  (`server/embeddings.js`, `EMBEDDINGS_PROVIDER=tei`): a search embedded as a
  query, stored text as a document; the vector columns take the model's size
  (`EMBEDDINGS_DIMS`, built to fit, resized at boot only while empty). Two
  things production never needed were broken, because its database was
  restored from a copy: the migrations failed on an EMPTY database
  (`user_memory` came before `users`), and GoTrue cannot create its `auth`
  schema (`init-db.sh` makes it; its 70 migrations then run as
  `quickmind_app`, tried on the real image). `migrations-fresh-db.test.js`
  builds one from nothing; the deploy's test job runs every `-db` test on
  `pgvector/pgvector`. The enterprise build's `api_url` now sets the sign-in
  address too; the License Manager's servers are a fixed list on its sign-in
  card (the website deploys from `main`). Also: the attachment search padded
  every document to 460 chunks with copies of its tail (production too); a
  13,000-character file is 26 now. Steps: `docs/runbooks/company-server.md`.
  The first deploy went through (2026-11-12) and the second stopped at
  "install: No such file or directory": the server's coreutils is Ubuntu's
  Rust one (uutils), whose `install` looks up the source's real path once the
  file exists, and the settings step read a pipe's `/dev/stdin`. Text sent
  over SSH goes through `bin/put.sh` (a temporary file renamed over the old);
  never `install /dev/stdin` there (`selfhost-stack.test.js` runs the step
  twice). Try what runs on the server on a SECOND deploy, not only the first.
  Not yet measured: `server/scripts/embeddings-bench.js`. TEI warms up on
  one input of MAX_BATCH_TOKENS: at its default (16384) Qwen3 needed ~17 GB
  and was killed in a loop from the first deploy on; it is 4096 (~1 GB). The
  company build's list carries a company's own server (`api` in
  `.github/enterprise-companies.json`, `company:add -- <id> --api <server>`),
  so its app is built for that server with nothing typed; since 2026-11-13 the
  list is only MODHS AI Agent Staging (MODHS and GOFSCO were deleted). Build
  it with Run workflow from the `staging` branch.
- **Staff can delete a company, with its people's accounts** (2026-11-12, ADR
  0037 addendum). "Delete the other companies and their licenses … delete those
  accounts." The License Manager's company page has Delete company: type its
  name, every member listed with a box (untick to keep someone as an ordinary
  account). `companies.deleteCompany` deletes the ticked accounts, then the
  company (its license and every company table cascade). Accounts are deleted
  ONLY through `server/accountDeletion.js`, which "Delete my account" uses too:
  billing first and fail closed, every row, Redis, the GoTrue identity. Don't
  write a second deletion path. `company-delete-db.test.js` (real Postgres).
- **Who is on the mic, on Windows, comes from the audio engine** (2026-11-16).
  "The popup that a meeting has taken place doesn't show" and "sometimes the
  meetings will just end prematurely". Meeting detection (`micUsage.js`) asked
  `winMic.js`, which read the registry's privacy ConsentStore, and on the
  tester's Windows 11 PC that store had not been written since 2026-10-14:
  during a live Meet in Chrome (`Meet - jgq-xktw-dui` in the log) the only app
  "on the mic" was a Medal version a crash had left at 0, Chrome's entry was a
  month old, QuickMind's own a month before that morning's dictation. No
  meeting app on the mic, so no prompt, and the recording's "still going?"
  check said no and stopped it (a call with no in-call window title: 6 s).
  `winMic.getActiveMicApps` now answers from `lib/winMicLive.js` first: the
  helper's `mic-watch` (QuickMindUIA.exe) lists every program with an Active
  capture session on any microphone every 2 s, each with its parents
  ("child>parent>grandparent", so a browser's audio service or Teams' WebView2
  finds its app); the registry only while that has no fresh answer (starting,
  no helper). The detect log line names the source (`(audio engine)` /
  `(registry)`). `mic-live.test.js` replays the tester's call (red on the old
  winMic). `.github/workflows/mic-users-probe.yml` builds and runs the helper
  on a Windows machine (no microphone there: build, COM and output shape).
  NOT yet on the tester's PC: `[mic-live] audio engine answering: …` is the
  line. Needs a desktop build. The tester's third report, "I don't see my
  transcription", is not this and is still open.
- **The desktop's code is scrambled, the main process is bytecode, the Mac
  app is locked** (2026-11-25). `npx asar extract` gave back main.js, lib/ and
  ipc/ as written. `scripts/scramble-app.js` ships every app-owned .js from
  `build/scrambled` (comments gone, locals renamed); `scripts/bytecode-app.js`
  then compiles main.js's require closure to V8 bytecode (`.jsc`, made inside
  an Electron MAIN process of the shipped Electron: since Electron 42 its
  snapshot checksum is in the data) and each .js becomes a stub run by
  `qm-bytecode.js`, which refuses a .jsc from another Electron with a message
  (V8 would abort the process). Stays JavaScript: worker threads and the file
  reader's utility process and all they require (`OTHER_CONTEXT_ENTRIES`),
  scripts pages load by `<script src>`, preloads, and a file that pastes a
  function's source (`macDockProbe`'s `nearEdge.toString()`). A new worker or
  child entry goes in that list, or it loads a stub it cannot run. Error
  messages lose variable names ("undefined is not iterable"); stack traces have
  no source. `scripts/lock-app.js` turns on the Mac app's asar integrity check
  and asar-only loading (fuses; RunAsNode stays on for the meeting engine);
  `lockWinApp` does the same for Windows (electron-builder 24 writes no hash
  there): Electron's INTEGRITY/ELECTRONASAR resource in the .exe, written with
  `resedit` 1.7.2 the way electron-builder 26 does, before signing. `QM_NO_SCRAMBLE`,
  `QM_NO_BYTECODE`, `QM_NO_FUSES` build without each. Measured: the Linux app's
  startup log is the same line for line; `.github/workflows/mac-lock-probe.yml`
  starts the real Mac and Windows builds (and a tampered Mac one). Run it before
  a release after any change to these.
- **A self-hosted server answers to QuickMind's license: ADR 0047**
  (2026-11-25, built, not yet on a customer's server). The owner's rule:
  "keep the licensing control under our control and the kill switch for all on
  prem servers"; "7 days grace, suspend blocks everything, enforce seats". A
  customer's server (`QM_ONPREM_LICENSE_KEY` set; QuickMind's servers never
  set it) checks in hourly at `POST /api/license/checkin` and serves only on a
  token QuickMind signed (Ed25519, `LICENSE_SIGNING_KEY`, public keys IN CODE in
  `licenseToken.js` `PUBLIC_KEYS`, never a setting), bound to its key, good for
  7 days. Paused in the License Manager (*On-prem servers*) = refused within
  the hour, every signed-in request (`companyGate`) and every sign-in, invite
  and join (`enterpriseLicense.licenseState`); seats capped by the token
  (`canInvite`/`canJoin`). Fail closed: no public key, no token, a stale one, a
  clock set back → nothing served. Don't move the license back into the
  server's own database for an on-prem server, and don't make the public key
  configurable. Its own network: `QM_PRIVATE_HOSTS` lets `safeFetch` reach
  listed internal hosts (never 127/8 or 169.254/16). Its image: `Dockerfile`
  `PROTECT_CODE=1` (`server/scripts/protect-image.js`) ships the server as
  bytecode; production keeps 0. Before it can run: the owner makes the key
  pair (`server/scripts/license-keygen.js`), sets `LICENSE_SIGNING_KEY` on
  production, and the public key goes in `PUBLIC_KEYS`.
- **A fully on-prem server: ADR 0047 addendum** (2026-11-28, built, not yet on
  GOFSCO's). GOFSCO's server is a VM on their network, reached only over their
  VPN, no public IP, "no certificates". `infra/onprem/`: the self-hosted stack
  (ADR 0046) with three changes. (1) `qm-onprem` (the operator runs it on the
  server; `pack-stack.sh` ships the stack bundle, `onprem-settings.sh` the
  settings) installs and updates WITHOUT GitHub: it pulls the bytecode image
  from `ghcr.io/samiesk/quickmind-onprem` (public; a pull is useless without
  the license), never a repo token. (2) The edge serves a self-signed
  certificate (`onprem-cert.sh`, `compose.onprem.yaml`, `Caddyfile`: `:443`
  explicit `tls`, ACME off) — no public IP for Let's Encrypt. (3) The company
  app trusts EXACTLY that certificate, pinned by SHA-256 for the API host, both
  network stacks (`desktop/lib/serverTrust.js`, baked in as `SERVER_CERT_PEM`,
  the enterprise build's `server_cert_b64` input); it adds no CA, so nothing
  else is trusted more, and it is inert for QuickMind's apps and real-cert
  servers. The on-prem image is built by `.github/workflows/build-onprem-image.yml`
  (`PROTECT_CODE=1`); make the package public once. `server-trust.test.js`;
  `infra/onprem/README.md` is the install guide. Don't put a GitHub token on a
  customer's server, and don't widen the app's trust beyond the one pinned cert.
- **The usage ledger's retention and deletion: ADR 0050** (2026-12-04).
  `usage_calls` and `usage_tool_calls` keep detail 13 months for costing (the
  activity console keeps 120 days; the reason is in the ADR), then
  `rollUp` folds them into `usage_monthly`, which names no person. Deleting an
  account or a company calls `usageLedger.forgetUser` / `forgetCompany`
  (delete); deleting chats calls `unlinkUser` (chat id to null, and the person
  too for "Wipe all data", `?scope=all`), so costs stay. A new deletion path
  must call one of them. The export
  is a cursor streamed to the response, at most 13 months, optionally one
  company. `usage-ledger-db.test.js` runs it all on a real Postgres.
- **Deferred by design:** full Deepgram-usage reconciliation for streaming STT
  (current mitigation is transcript-floor + mint rate-limit); a live-DB
  integration test harness.
