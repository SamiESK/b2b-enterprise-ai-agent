> **Note (added 2026-12-04 16:52 UTC):** This document was written for QuickMind before the fork on 2026-12-01.
> It is pre-fork reference only. It does not describe the current code: it has no companies, no enterprise routes, no licence, no admin page and no sandbox, and parts of it (consumer plans, the AWS cloud setup, the old sign-in) no longer apply.
> The current product documents are in [docs/product/](product/README.md): the [BRD](product/brd/enterprise-ai-agent-brd.md), the [PRD](product/prd/enterprise-ai-agent.md) and the [SRS](product/prd/srs.md). For anything else, the code is the reference.
>
> Last updated: 2026-12-04 16:52 UTC

# QuickMind — Software Requirements Specification (SRS)

> **Status:** Living document — updated progressively as the codebase evolves.
> **Last updated:** 2026-06-13 (cost instrumentation added)
> **Companion document:** [`BRD.md`](./BRD.md) — Business Requirements Document.
> **Scope:** Technical & functional specification — architecture, components,
> data model, interfaces, and non-functional requirements.

---

## 1. Introduction

### 1.1 Purpose
This SRS specifies the software architecture, components, data model, interfaces,
and quality attributes of **QuickMind**, an AI command overlay for Windows and
macOS. It is the technical companion to the [BRD](./BRD.md).

### 1.2 System Context
QuickMind is a **two-tier system**:

- **Desktop client** — an Electron 43 application (main process + Vite-built
  renderer windows + a signed native helper) running on the user's Windows/macOS
  machine. It owns OS integration (hotkeys, accessibility reads, screenshots,
  clipboard/paste, audio capture) and the entire UI.
- **Backend server** — a Node.js/Express service (hosted on AWS ECS Fargate
  behind an ALB at `https://api.tryquickmind.com`) that owns AI orchestration,
  semantic memory, authentication, persistence (AWS RDS PostgreSQL + pgvector),
  optional caching (Redis — supported but not deployed today; the in-process
  fallback is what runs), and OAuth integrations. **All third-party API keys
  live here**; the client never ships secrets.

```
┌────────────────────── User's Machine ──────────────────────┐        ┌──────────────── Cloud ────────────────┐
│  Electron Desktop Client                                    │        │  Backend (Node/Express on AWS ECS)     │
│  ┌───────────────┐  ┌───────────────┐  ┌────────────────┐   │ HTTPS  │  ┌──────────┐  ┌──────────────────┐   │
│  │ Main process  │  │ Renderer wins │  │ Native helper  │   │◄──────►│  │  Routes  │  │  Action/AI engine │   │
│  │ (Node/CJS)    │  │ (overlay,     │  │ QuickMindUIA   │   │  WSS   │  │ /api/... │  │  memory, RAG      │   │
│  │ hotkeys, IPC, │  │  strip, pill, │  │ .exe (UIA,     │   │        │  └────┬─────┘  └─────────┬────────┘   │
│  │ windows       │  │  quickdot)    │  │  capture,media)│   │        │       │                  │            │
│  └──────┬────────┘  └───────────────┘  └────────────────┘   │        │  ┌────┴──────────────────┴────────┐   │
│         │ koffi/Win32 · uiohook · desktopCapturer            │        │  │ RDS Postgres + pgvector (AWS)    │   │
└─────────┼───────────────────────────────────────────────────┘        │  └──────────────────────────────────┘   │
          │ Deepgram WSS (audio, via minted token)                      └──────┬───────────────────────────────┘
          ▼                                                                    ▼
   Deepgram (STT)                          Anthropic · Groq · Voyage AI · OAuth providers · Resend · Cloudflare R2
```

### 1.3 Definitions
See the [BRD Glossary](./BRD.md#14-glossary). Additional technical terms appear
inline.

---

## 2. Technology Stack

| Layer | Technology |
|-------|-----------|
| Desktop shell | Electron 43 |
| Renderer build | Vite 5 (ESM renderer; CommonJS main process) |
| Native helper | .NET Framework console exe `QuickMindUIA.exe` (compiled by in-box `csc.exe`) |
| Native FFI | koffi (Win32 calls), uiohook-napi (global input hooks) |
| AI (user-facing) | Claude Sonnet 4.6 (Anthropic API) |
| AI (background) | Gemini 2.5 Flash via OpenRouter (memory extraction, meeting summary, reconcile); Claude Haiku 4.5 fallback |
| AI (optional routing) | OpenRouter (`OPENROUTER_API_KEY`) |
| Dictation cleanup | Groq Llama 3.3 70B (fallback: Haiku) |
| Speech-to-text | Deepgram Nova-3 (WebSocket streaming) |
| Embeddings | Voyage AI (1536-dim vectors) |
| Backend | Node.js + Express |
| Database | PostgreSQL (AWS RDS `qm-production-pg`, Multi-AZ) + pgvector |
| Cache / rate-limit | Redis (ioredis) — optional; **not deployed today**, in-process fallback |
| Auth | Supabase Auth (JWT) + email OTP |
| Email | Resend (transactional / OTP) |
| Error tracking | Sentry (optional) |
| Update hosting | Cloudflare R2 (generic electron-updater feed) |
| Hosting | AWS ECS Fargate + ALB (`api.tryquickmind.com`) |
| Code signing | Azure Trusted Signing (Windows); hardened runtime (macOS) |

---

## 3. System Architecture

### 3.1 Desktop Client

**Process model:**
- **Main process** (`desktop/main.js`, CommonJS): app lifecycle, window
  management, global hotkeys, IPC handlers, OS integration, crash capture,
  auto-update, local persistence (`electron-store`).
- **Renderer windows** (Vite-bundled ESM under `desktop/src/`): the overlay/home
  window, mini-strip, floating pill, QuickDot/magic-dot, and notifications.
- **Native helper** (`QuickMindUIA.exe`): a **signed** out-of-process worker
  invoked by the main process for OS reads/actions that would otherwise require
  PowerShell (which triggers EDR alerts). Commands include UI Automation text
  reads, window/screenshot capture, tab enumeration/activation, icon extraction,
  and media pause/resume (GSMTC via WinRT). *(Command inventory — see §7.)*

**Windows (BrowserWindows):** *(detailed inventory populated from exploration — see §6)*
- Overlay / home / settings window (`overlay.html`)
- Mini-strip (`mini-strip.html`)
- Floating pill / button (`floating-btn.html`)
- QuickDot / magic-dot window
- Notifications window

**Key main-process responsibilities:**
- **Startup (`app.whenReady`)**: login-item setup, window creation (gated on
  logged-in state), Deepgram WebSocket pre-warm, cloud sync of conversations.
- **Deferred heavy init** (staggered timers to keep launch light): `uIOhook.start()`
  (low-level input hook, ~5s) and the focus tracker (~3s).
- **Global shortcuts**: registered via `globalShortcut` (OS API) with `uiohook`
  fallback for combos/mouse buttons; command and dictation hotkeys.
- **Crash diagnostics**: `crashReporter` (local minidumps), JS guards
  (`uncaughtException`/`unhandledRejection`), `child-process-gone` and
  `render-process-gone` handlers, plus **synchronous boot breadcrumbs**
  (`lib/crashLog.js`) flushed to `quickmind.log` before each risky native call so
  hard native crashes are still localized. (See §10.4.)
- **Auto-update** (`ipc/updater.js`): electron-updater against a generic R2 feed;
  manual download trigger; progress + "restart to install."

### 3.2 Backend Server
- **Express app** (`server/index.js`) exposing `/api/*` routes.
- **Action/AI engine** (`actionEngine.js`, `anthropicClient.js`, `aiServices.js`,
  `openrouterClient.js`, `rag.js`): command processing, intent classification,
  streaming Claude completions, transcription/cleanup/embeddings, retrieval.
- **Memory subsystem** (`memory.js`, `memoryReconcile.js`): extraction, embedding,
  storage, semantic retrieval, dedup/reconciliation.
- **Auth** (`auth.js`, `otp.js`, `middleware/authenticate.js`): Supabase JWT
  verification + email OTP; token caching in Redis.
- **Integrations** (`server/integrations/`): OAuth connect/callback, encrypted
  token storage (AES-256-GCM), provider data fetchers.
- **Infra**: `redis.js` (cache + distributed rate limiting), `jobs.js`
  (background work), `db.js` + `db/*.js` (data access), `logger.js`,
  `fileGenerator.js` (docx/xlsx/pdf export).
- **Concurrency**: optional multi-worker mode (`WORKERS` env).

*(Detailed route/endpoint and engine inventory — see §8, populated from exploration.)*

### 3.3 Communication
- **Client ↔ Server**: HTTPS REST under `API_BASE_URL`; bearer JWT auth.
- **Client ↔ Deepgram**: direct **WebSocket** streaming using a short-lived token
  minted by the server (`GET /api/deepgram/token`) so the permanent key never
  ships.
- **Server ↔ AI/3P**: Anthropic, Groq, Voyage AI, OAuth providers, Resend.

---

## 4. Data Model (Relational Schema)

**Engine:** PostgreSQL with the `pgvector` extension. Embeddings are `vector(1536)`.
All user-scoped tables have **Row-Level Security (RLS)** enabled with an
`<table>_owner` policy keyed on `current_setting('app.current_user_id')`; the
application's service-role connection bypasses RLS, so app-level `user_id`
filtering is the primary control and RLS is defense-in-depth.
Source of truth: [`server/migrations.js`](../server/migrations.js).

### 4.1 Entity Overview

| Table | Purpose | Key relationships |
|-------|---------|-------------------|
| `users` | Account record (Supabase identity mirror). | Root of all user-owned data. |
| `conversations` | A command/chat thread. | `user_id → users`. |
| `messages` | Ordered turns within a conversation. | `conversation_id → conversations`. |
| `user_settings` | Per-user settings blob (JSONB). | `user_id → users` (PK). |
| `user_memory` | Extracted facts/narratives/preferences (embedded). | `user_id`, `source_conversation_id`, `source_meeting_id`. |
| `memory_chunks` | Verbatim source text chunks (embedded) for lossless retrieval. | `user_id`, `source_meeting_id`. |
| `usage` | Daily AI request counter per user. | `user_id → users`; unique `(user_id, date)`. |
| `support_tickets` | In-app support requests. | `user_id → users`. |
| `snippets` | Text-expansion triggers. | `user_id → users`. |
| `dictionary` | Custom transcription vocabulary. | `user_id → users`. |
| `user_integrations` | OAuth tokens per provider (encrypted). | `user_id → users`; unique `(user_id, provider)`. |
| `notes` | User notes. | `user_id → users`. |
| `quickdot_prompts` | User-defined reusable prompts. | composite PK `(user_id, id)`. |
| `dictation_pairs` | (raw → cleaned) dictation training log. | `user_id → users` (nullable, `ON DELETE SET NULL`). |
| `meetings` | Captured meetings + AI summary artifacts (JSONB). | `user_id → users`. |
| `reminders` | Scheduled reminders. | `user_id → users`; optional `conversation_id`. |

### 4.2 Detailed Schema

#### `users`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` PK | `gen_random_uuid()` |
| `supabase_id` | `TEXT` UNIQUE NOT NULL | Supabase identity (migrated from `auth0_sub`). |
| `email` | `TEXT` | |
| `name` | `TEXT` | |
| `avatar_url` | `TEXT` | |
| `created_at`/`updated_at` | `TIMESTAMPTZ` | |

#### `conversations`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `TEXT` PK | Client-generated id. |
| `user_id` | `UUID` FK→users `ON DELETE CASCADE` | |
| `title` | `TEXT` | |
| `source` | `TEXT` DEFAULT `'quickmind'` | Origin of the conversation. |
| `source_text` | `TEXT` | Captured context. |
| `message_count` | `INTEGER` DEFAULT 0 | |
| `last_result` | `TEXT` | |
| `created_at`/`updated_at` | `TIMESTAMPTZ` | |

Indexes: `(user_id)`, `(user_id, created_at DESC)`.

#### `messages`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` PK | |
| `conversation_id` | `TEXT` FK→conversations `ON DELETE CASCADE` | |
| `role` | `TEXT` NOT NULL | e.g. user/assistant. |
| `content` | `TEXT` NOT NULL | |
| `position` | `INTEGER` NOT NULL DEFAULT 0 | Ordering within thread. |
| `created_at` | `TIMESTAMPTZ` | |

Indexes: `(conversation_id)`, `(conversation_id, position ASC)`.

#### `user_settings`
| Column | Type | Notes |
|--------|------|-------|
| `user_id` | `UUID` PK FK→users `ON DELETE CASCADE` | One row per user. |
| `settings` | `JSONB` NOT NULL DEFAULT `'{}'` | Arbitrary settings blob. |
| `updated_at` | `TIMESTAMPTZ` | |

#### `user_memory`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` PK | |
| `user_id` | `UUID` FK→users `ON DELETE CASCADE` | |
| `content` | `TEXT` NOT NULL | The memory text. |
| `memory_type` | `TEXT` NOT NULL DEFAULT `'fact'` | `fact` \| `narrative` \| `preference`. |
| `source_conversation_id` | `TEXT` FK→conversations `ON DELETE SET NULL` | |
| `source_meeting_id` | `UUID` FK→meetings `ON DELETE CASCADE` | |
| `embedding` | `vector(1536)` | Voyage AI embedding. |
| `created_at` | `TIMESTAMPTZ` | |

Indexes: `(user_id, created_at DESC)`, `(user_id, memory_type, created_at DESC)`,
HNSW `(embedding vector_cosine_ops)`.

#### `memory_chunks`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` PK | |
| `user_id` | `UUID` FK→users `ON DELETE CASCADE` | |
| `source_type` | `TEXT` NOT NULL | |
| `source_ref` | `TEXT` | |
| `content` | `TEXT` NOT NULL | Verbatim source text. |
| `content_hash` | `TEXT` | For dedup. |
| `source_meeting_id` | `UUID` FK→meetings `ON DELETE CASCADE` | |
| `embedding` | `vector(1536)` | |
| `created_at` | `TIMESTAMPTZ` | |

Indexes: `(user_id, created_at DESC)`, partial UNIQUE `(user_id, source_ref, content_hash)`
where both non-null (dedup), HNSW `(embedding vector_cosine_ops)`.

#### `usage`
| Column | Type | Notes |
|--------|------|-------|
| `id` | `UUID` PK | |
| `user_id` | `UUID` FK→users `ON DELETE CASCADE` | |
| `date` | `DATE` NOT NULL DEFAULT `CURRENT_DATE` | |
| `ai_requests` | `INTEGER` NOT NULL DEFAULT 0 | Command/QuickDot/chat requests. |
| `input_tokens` | `BIGINT` NOT NULL DEFAULT 0 | Estimated prompt tokens (cost metering). |
| `output_tokens` | `BIGINT` NOT NULL DEFAULT 0 | Estimated completion tokens. |
| `embedding_tokens` | `BIGINT` NOT NULL DEFAULT 0 | Estimated embedding tokens (reserved). |
| `stt_seconds` | `NUMERIC` NOT NULL DEFAULT 0 | Deepgram-billed audio seconds. |
| `est_cost_usd` | `NUMERIC` NOT NULL DEFAULT 0 | Estimated USD cost accumulated. |
| | | UNIQUE `(user_id, date)`; index `(user_id, date)`. |

> **Cost instrumentation** (`server/usageMeter.js` + `PRICING` in `config.js`):
> per-request token/STT consumption and an estimated USD cost are accumulated into
> this table per user per day, surfaced via `GET /api/ai/usage` (today + 30-day
> totals) and a `[cost]` server log line. Token counts are **length-estimated**
> (~4 chars/token), so costs are an order-of-magnitude guide (±~25 %) for unit
> economics — not an invoice. Background memory extraction, reconciliation, and
> embedding costs ARE now metered (each emits a `[cost]` line; the meeting "Keep"
> pipeline rolls them into a `[TOTAL] meeting-keep` line + a `usage_transactions`
> row).

#### `support_tickets`
`id` UUID PK · `user_id` FK · `issue_type` TEXT · `description` TEXT ·
`status` TEXT DEFAULT `'open'` · `admin_note` TEXT · timestamps. Index `(user_id, created_at DESC)`.

#### `snippets`
`id` UUID PK · `user_id` FK · `trigger` TEXT · `expansion` TEXT · `created_at`.
Index `(user_id, created_at DESC)`.

#### `dictionary`
`id` UUID PK · `user_id` FK · `word` TEXT · `created_at`. Index `(user_id, created_at DESC)`.

#### `user_integrations`
`id` UUID PK · `user_id` FK · `provider` TEXT · `access_token` · `refresh_token`
· `expires_at` · `scope` · `metadata` JSONB · timestamps. UNIQUE `(user_id, provider)`;
index `(user_id)`. **Tokens stored encrypted (AES-256-GCM).**

#### `notes`
`id` UUID PK · `user_id` FK · `title` TEXT · `body` TEXT · timestamps.
Index `(user_id, updated_at DESC)`.

#### `quickdot_prompts`
Composite PK `(user_id, id TEXT)` · `name` · `description` · `prompt` ·
`shortcut` · `is_builtin` BOOL · `settings` JSONB · `position` INT · timestamps.
Index `(user_id, position ASC)`.

#### `dictation_pairs`
`id` UUID PK · `user_id` FK (`ON DELETE SET NULL`) · `raw_text` · `cleaned_text`
· `app_context` · `field_context` · `confidence` REAL · `word_count` INT ·
`skipped_llm` BOOL · `model_used` · `cleanup_path` TEXT · `created_at`.
Index `(created_at DESC)`. *(Training data for future dictation fine-tuning.)*

#### `meetings`
`id` UUID PK · `user_id` FK · `started_at` · `ended_at` · `duration_seconds` ·
`app_context` · `transcript_json` JSONB · `summary` · `key_decisions` JSONB ·
`action_items` JSONB · `topics_discussed` JSONB · `notable_quotes` JSONB ·
`speaker_names` JSONB · `deepgram_minutes` NUMERIC · `memories_kept` BOOL ·
`created_at`. Index `(user_id, started_at DESC)`.

#### `reminders`
`id` UUID PK · `user_id` FK · `title` · `body` · `remind_at` TIMESTAMPTZ ·
`conversation_id` TEXT · `fired` BOOL · `dismissed` BOOL · `created_at`.
Partial index `(user_id, remind_at)` where `fired=false AND dismissed=false`.

### 4.3 Referential Integrity & Cascades
- Deleting a **user** cascades to nearly all owned rows.
- Deleting a **conversation** cascades its `messages`; nulls
  `user_memory.source_conversation_id`.
- Deleting a **meeting** cascades dependent `user_memory` / `memory_chunks`.
- `dictation_pairs.user_id` is `ON DELETE SET NULL` (training data is retained
  anonymized).

---

## 5. Functional Requirements

> Cross-references the BRD capabilities (§6) and workflows (§7). Detailed
> per-feature acceptance criteria are tracked here as the spec matures.

| ID | Requirement (summary) | Source |
|----|------------------------|--------|
| FR-CMD-1 | Global hotkey opens command mode and begins listening. | BRD §6.1 |
| FR-CMD-2 | Capture on-screen text (accessibility) + screenshot + any selection as context. | BRD §6.1 |
| FR-CMD-3 | Classify intent and stream the AI answer into the mini-strip. | BRD §6.1 |
| FR-CMD-4 | Allow copy / paste / replace-selection and follow-up turns. | BRD §6.1 |
| FR-CMD-5 | Context picker selects up to 4 apps/tabs with fair token budget. | BRD §6.1 |
| FR-DCT-1 | Dictation hotkey (hands-free toggle or push-to-talk) streams STT. | BRD §6.2 |
| FR-DCT-2 | Clean transcript for tone/structure (fast-path or LLM) and paste into focused field. | BRD §6.2 |
| FR-DCT-3 | Apply custom dictionary; learn from auto-corrections. | BRD §6.2 |
| FR-MTG-1 | Capture system audio + mic; transcribe with diarization; auto-detect end. | BRD §6.3 |
| FR-MTG-2 | Generate structured summary; Keep/Discard gates memory extraction. | BRD §6.3 |
| FR-MEM-1 | Extract & embed facts/narratives/preferences; retrieve by semantic similarity. | BRD §6.4 |
| FR-MEM-2 | Inject relevant memory into requests; visualize/manage memory graph. | BRD §6.4 |
| FR-QD-1 | Create/edit/run user-defined QuickDot prompts. | BRD §6.5 |
| FR-PROD-1 | Notes, snippets (expansion), reminders, conversation history. | BRD §6.6 |
| FR-INT-1 | OAuth connect providers; encrypted token storage; enrich context. | BRD §6.7 |
| FR-ACC-1 | Email OTP sign-in; cloud sync of user data; daily usage metering. | BRD §6.8 |
| FR-SYS-1 | Signed installer + auto-update with progress and restart-to-install. | BRD §6.9 |

*(Expanded with explicit pre/postconditions in subsequent revisions.)*

---

## 6. Desktop Windows & Renderer

The renderer is built with Vite into `dist-renderer/`; each window loads a static
HTML entry that pulls the compiled bundle and a dedicated preload script for the
IPC bridge. Windows are created/managed by `desktop/lib/windowManager.js`.

| Window | HTML / Preload | Purpose | Notable behavior |
|--------|----------------|---------|------------------|
| **Overlay / Home** | `overlay.html` / `preload.js` | Full dashboard: Home, Insights, Chats, Dictations, Meetings, Notes, QuickDot, Dictionary, Snippets, Style, Settings, Help, Memory. | Frameless; Win11 acrylic / Win10 transparent / macOS `panel` + `hud` vibrancy; persists `windowBounds`, `opacity`. |
| **Mini-strip** | `mini-strip.html` / `preload-strip.js` | Inline conversational assistant: command input, streaming result, app-context chips, listening pill, meeting controls. | Frameless, transparent, always-on-top, resizable 380×280–635×1020; auto-dismiss after `stripDismissDelay`; persists `stripPosition`/`stripSize`/`stripOpacity`. |
| **Floating pill** | `floating-btn.html` / `preload-floating.js` | 300×130 non-focusable launcher at bottom-center; shows app-context + listening state. | `focusable:false`, `skipTaskbar`, click-through; follows the monitor under the cursor (150 ms poll); level `screen-saver`. |
| **Magic Dot / QuickDot** | `magic-dot.html` / `preload-magic-dot.js` | Dot that appears by a text selection; expands to a QuickDot prompt picker; reads or replaces the selection. | Triggered by uiohook mouseup after a drag-select; resizable/draggable; auto-shrinks to content. |
| **Onboarding** | `onboarding.html` / `preload.js` | Sign-up/sign-in, email OTP verification, macOS permission requests. | Frameless, centered; shown on `did-finish-load` to avoid flash. |
| **Notifications** | (overlay-hosted popup) | Notification bell popup: reminders + update notifications (available/downloading/ready). | Progress updates patched in place to avoid flicker (`src/overlay/notifications.js`). |
| **System Tray** | n/a | Tray menu: Show QuickMind, Show Strip, Always-on-Top, Settings, Quit. | Template icon on macOS; white icon on Windows. |

**Key renderer modules:** `src/strip/` (`mic.js` recording/VAD, `run-command.js`
command execution, `app-context.js` context-chip picker capped at 4),
`src/overlay/` (`settings.js`, `quickdot.js`, `meetings.js`, `notifications.js`,
`context-picker.js`, memory visualization).

---

## 7. Native Helper (`QuickMindUIA.exe`) & OS Integration

### 7.1 Signed Native Helper (`desktop/native/uia/QuickMindUIA.cs`)
A first-party **signed** .NET Framework console exe (compiled by in-box `csc.exe`
via `scripts/build-uia-helper.js`, signed through the same Azure Trusted Signing
pipeline). It replaces PowerShell so endpoint security (EDR) no longer flags the
app. Invoked out-of-process via `lib/uiaHelper.js` (`available()`, `run(cmd, args, opts)`),
returning trimmed stdout or `null` (which triggers a PowerShell fallback only when
the helper is missing/stale).

**Command inventory:**

| Command | Function |
|---------|----------|
| `selected-text [maxChars]` | Read selected text in the focused element (UIA TextPattern). |
| `field-context` | ~500 chars of text before the cursor (dictation continuity). |
| `field-value` | Full focused-field value (ValuePattern/TextPattern). |
| `editable` | `1`/`0`/`""` — is the focused control editable. |
| `line-indent` | Leading whitespace of the current line (auto-indent on paste). |
| `url [hwnd]` | Read the browser address bar (Chrome/Edge/Firefox). |
| `tabs [hwnd]` | Enumerate open browser tabs. |
| `omnibox [hwnd]` | Read/set the omnibox value. |
| `extract-windows` | Enumerate visible windows (title/class/exe). |
| `uwp-icon [appPath]` | Extract a UWP app icon. |
| `capture-window[-bottom] [hwnd] [path]` | Screenshot a window (top- or bottom-anchored). |
| `stitch-images [paths…]` | Vertically concatenate PNGs (tall-window capture). |
| `activate-tab [hwnd] [index]` | Switch to a browser tab by index. |
| `media-pause` / `media-resume` | Pause/resume playback via WinRT **GSMTC**. |

### 7.2 `desktop/lib` Native Modules

| Module | Capability |
|--------|-----------|
| `uiaHelper.js` | Bridge that locates and runs `QuickMindUIA.exe`. |
| `winFocus.js` | Win32 via **koffi** FFI: capture focus, editability heuristic, focus+paste, send Ctrl+V/C/A/Z, backspaces, media key, fullscreen detection; async UIA reads (helper-first). |
| `winEnum.js` | Enumerate visible windows + exe paths (EnumWindows) in sub-10 ms. |
| `focusTracker.js` | Track the foreground app to build the recent-apps context list; native foreground poll (300 ms) on Windows, osascript on macOS; icon caching. |
| `screenCapture.js` | Active-window screenshot (desktopCapturer capped to 1600 px + JPEG; macOS CGWindowList) + accessible-text extraction; batch multi-window capture. |
| `clipboard.js` | Save/restore clipboard; `getSelectedText`; paste-and-restore. |
| `deepgramStream.js` | Warm WebSocket **pool** to Deepgram STT (nova-3); `prewarm({keywords})`; keepalive/idle management. |
| `shortcuts.js` | Global hotkey registration (`globalShortcut` + uiohook fallback); captures screen context at press time. |
| `pdfExtract.js` | Extract text from browser PDFs / Gmail threads (with SSRF protection). |
| `macCapture.js` | macOS window capture + accessibility text; re-asserts Dock icon. |
| `iconExtractor.js` / `uwpIcon.js` | App-icon extraction (Win32 / UWP / macOS). |
| `dictionaryCorrection.js` | Learns from a dictation the user corrected before sending: diffs the paste against the field at Enter and offers the fixed word for the dictionary (asks; Add writes). Pure core in `fieldSnapshot.js`. |
| `crashLog.js` | Synchronous boot breadcrumbs (see §10.4). |

Global input hooking uses **uiohook-napi** (`uIOhook.start()`, deferred ~5 s after
launch) for hold-to-talk and selection detection; `koffi` and `uiohook-napi` are
unpacked from the asar (`asarUnpack`).

---

## 8. Backend API & AI Pipelines

### 8.1 HTTP API Inventory
All routes are mounted under `/api/*` in `server/index.js`. General routes use a
rate limiter (600 req/60 s); auth routes use a stricter limiter (20 req/60 s).
Unless noted, endpoints require a valid Supabase JWT (`authenticate` middleware).

**Auth & account** (`routes/authRoutes.js`)
- `POST /api/auth/sync` — upsert user from JWT → `{ userId }`.
- `POST /api/auth/login` · `POST /api/auth/signup` · `POST /api/auth/refresh` — *(no auth)* Supabase email/password + token refresh.
- `PUT /api/auth/profile` · `PUT /api/auth/avatar` · `GET /api/auth/avatar` — profile/avatar (avatar ≤700 KB).
- `DELETE /api/auth/account` — delete all user data (cascade) + optional Supabase auth identity.

**Conversations** (`routes/conversations.js`)
- `GET /api/conversations` (paged) · `POST /api/conversations` (upsert) · `POST /api/conversations/bulk` (≤500) · `DELETE /api/conversations` (clear) · `DELETE /api/conversations/:id`.
- Active-conversation threading: `GET|POST|PUT|DELETE /api/conversations/active`.

**Settings** (`routes/settings.js`) — `GET` · `PUT` (replace, ≤50 keys/1 MB) · `PATCH` (whitelisted merge).

**AI** (`routes/ai.js`)
- `POST /api/ai/command` — **SSE streaming** command (screen text + screenshot(s) + history + RAG file/meeting). Emits typed events: `chunk`, `done`, `error`, `memories_used`, `action`, `file_ready`, `reminder_created`, `note_created/updated/deleted`, `conversation_saved`, `model_used`. Two-phase context (fast: narratives/preferences/reminders/notes; slow: integrations/semantic memory with deadline racing). Parses `ACTION_JSON`/`[FILE]`/`[REMINDER]`/`[NOTE_*]` blocks; extracts memory async; auto-titles.
- `POST /api/ai/quickdot` — SSE streaming fast transform (no context gathering).
- `POST /api/ai/chat` — non-streaming chat (optional vision image).
- `POST /api/ai/transcribe` — Deepgram Nova-3 transcription with vocabulary biasing; confidence-gated retry (<0.72); `clean` path (Groq→Haiku) vs deterministic command path.
- `POST /api/ai/log-dictation` — log (raw→cleaned) pair for training.
- `GET /api/ai/usage` — today's count + history.

**Memory** (`routes/memory.js`) — `GET /api/memory` · `GET /api/memory/graph` (UMAP + similarity edges) · `DELETE /api/memory` · `DELETE /api/memory/:id` · `POST /api/memory/extract-from-import` (background).

**Integrations** (`routes/integrations.js`) — `GET /api/integrations/auth-url/:provider` · `GET /api/integrations/callback/:provider` *(no auth, browser redirect)* · `GET /api/integrations` · `DELETE /api/integrations/:provider`.

**Productivity** — Notes (`/api/notes` GET/POST/PUT/DELETE), Dictionary (`/api/dictionary`), Snippets (`/api/snippets`), Reminders (`/api/reminders` + `/due` + `PATCH /:id/dismiss`), QuickDot (`/api/quickdot` + `/reset`), Meetings (`/api/meetings`, `/summarize`, `/import-segments`), Tickets (`/api/tickets`).

**Other** — `GET /api/deepgram/token` (ephemeral STT key, TTL 300 s) · `GET /health` *(no auth)* DB connectivity check.

### 8.2 AI Pipeline
- **`anthropicClient.js`** — `sonnetStream`/`haikuStream` (+ history variants), non-streaming completions; vision support (base64 image blocks); up to 3 retries with exponential backoff on 429/529/overloaded. Models: `claude-sonnet-4-6` (foreground), `claude-haiku-4-5-20251001` (background).
- **`actionEngine.js`** — `processCommandStream` / `processConversationStream` (+ `…WithSearch`); heuristic intent (email-action vs recall; web-search via place/photo cues); optional Haiku command-casing correction (300 ms, safety-gated).
- **`aiServices.js`** — `transcribeAudio` (Deepgram, keyword biasing), `cleanDictation` (Groq Llama 3.3 70B; Haiku fallback >1.5 s), deterministic command cleanup (`removeFillers`/`collapseDisfluencies`/`applyTermCasing`), `getEmbedding`/`getBatchEmbeddings` (Voyage `voyage-large-2`, 1536-dim), streaming model selector.
- **`openrouterClient.js`** — optional OpenRouter routing (throughput provider sort; Claude/GPT/Gemini ids); retries + Sonnet fallback.
- **`rag.js`** — chunk 600 chars (overlap 80, sentence-snapped); Voyage embeddings; cosine top-K=6; only engaged when text >2500 chars.

### 8.3 Memory Pipeline (`memory.js`, `memoryReconcile.js`)
- **Three tiers:** facts, narratives (2–5 sentence exchange summaries), preferences (stable habits). Caps: facts 1500, narratives 400, preferences 100, chunks 10 000.
- **Extraction** per exchange (combined LLM prompt): facts always; preferences every 3 exchanges; narrative every 4. Dedup by cosine distance (facts ≤0.12, preferences ≤0.25).
- **Retrieval:** query embedded → pgvector cosine; max distance 0.4 (high-confidence <0.25 always included); recency penalty (+0.002/day, cap 0.2); same-session boost (−0.1); quota split facts 40 % / narratives 35 % / chunks 25 %.
- **Always-on context:** recent narratives (7 d, ≤5) + pinned preferences (≤10), cached L1 (in-proc 5 min) + L2 (Redis 5 min).
- **Reconciliation:** new facts trigger Haiku check of nearby old facts (≤0.45) for supersession/contradiction; superseded facts deleted (conservative, same-subject/attribute only).
- **Raw chunks** (`memory_chunks`) pruned after 90 days by `jobs.js`.

### 8.4 Auth (`auth.js`, `otp.js`, `middleware/`)
- **Supabase Auth** (REST): signup/login/refresh/profile. JWT verified against Supabase `/auth/v1/user`; result cached L1 (in-proc) + L2 (Redis), TTL `AUTH_CACHE_TTL` (300 s), keyed by SHA-256 of the token; sets `req.user = { sub, email, name }`.
- **Email OTP** (`otp.js`): 6-digit code via Resend, stored in Redis (or in-memory) 10 min, ≤5 attempts.
- **Validation** (`middleware/validate.js`): typed validators (`str`/`int`/`arr`/`obj`/`email`/`id`) with bounds.

### 8.5 Integrations (`server/integrations/`)
- **Providers:** Google, Microsoft, Slack, GitHub, Jira, Linear (PKCE), Notion (PKCE), HubSpot (+ client creds for Salesforce/Asana/ClickUp/Trello/Dropbox per `.env`).
- **Token storage:** AES-256-GCM (`crypto.js`) in `user_integrations`; auto-refresh on expiry.
- **Read context** (`dataFetchers.js`): concurrent per-provider fetch (3 s timeout each; returns `[]` on failure) — events/emails/messages/issues, injected into command context.
- **Write actions** (`actions.js`): e.g. Google `sendEmail`/`createCalendarEvent`, Slack `postMessage`, GitHub `createIssue`; never throw (`{ ok:false, error }`).

### 8.6 Supporting Services
- `jobs.js` — background pruning of old `memory_chunks` (24 h interval, 30 s boot delay).
- `redis.js` — optional; OAuth state, user-id cache, always-on memory cache, auth-token cache, distributed rate limiting; degrades to in-memory when absent.
- `fileGenerator.js` — CSV/XLSX/PDF/DOCX export from AI specs.
- `transcribeVocabulary.js` — builds Deepgram keyword list (dictionary→preferences→narratives→app names; cap 100).
- `logger.js` — stdout + rotating file log (5 MB). `db.js` + `db/*.js` — pg pool (Drizzle) + data access.

---

## 9. External Interfaces

| Interface | Protocol | Notes |
|-----------|----------|-------|
| Backend API | HTTPS REST (`API_BASE_URL`) | Bearer JWT. |
| Deepgram STT | WSS | Short-lived token via `GET /api/deepgram/token`. |
| Anthropic | HTTPS (server-side) | Sonnet 4.6 (foreground), Haiku 4.5 (background). |
| Groq | HTTPS (server-side) | Llama 3.3 70B dictation cleanup. |
| Voyage AI | HTTPS (server-side) | 1536-dim embeddings. |
| OAuth providers | HTTPS OAuth2 | Google, Microsoft, Slack, GitHub, Jira, Linear, Notion, HubSpot, Salesforce, Asana, ClickUp, Trello, Dropbox. |
| Resend | HTTPS (server-side) | OTP / transactional email. |
| Cloudflare R2 | HTTPS | Update feed (generic electron-updater provider). |
| Sentry | HTTPS | Optional error tracking. |

---

## 10. Non-Functional Requirements

### 10.1 Performance
- Dictation **fast-path** (≤15 words, high confidence) bypasses the LLM (~tens of
  ms); LLM cleanup path adds latency for tone/structure.
- Command responses **stream** token-by-token; Deepgram WebSocket is **pre-warmed**
  at launch to remove first-use connection latency.
- Heavy native init (input hook, focus tracker) is **deferred/staggered** so app
  launch stays responsive; screen capture is size-capped and JPEG-encoded to
  avoid main-thread stalls.

### 10.2 Security
- **No secrets in the client**; server holds all third-party keys. Ephemeral
  Deepgram tokens minted on demand (`DEEPGRAM_TOKEN_TTL`, default 300s).
- **OAuth tokens encrypted at rest** with AES-256-GCM (`INTEGRATION_ENCRYPTION_KEY`).
- **Row-Level Security** on all user-scoped tables; app-level `user_id` scoping.
- **JWT auth** (Supabase) with optional Redis token cache (`AUTH_CACHE_TTL`).
- HTTP hardening: `helmet`, CORS, rate limiting (`express-rate-limit` +
  `rate-limit-redis`), request validation (`zod`).
- **Signed distribution**: Azure Trusted Signing (Windows, Individual identity
  "Sami Eskirjeh"); macOS hardened runtime + entitlements (mic, AppleEvents,
  Accessibility, Screen Recording).
- **No PowerShell spawns** at runtime (replaced by the signed native helper) to
  avoid EDR alerts.

### 10.3 Privacy
- Screen content and audio are sensitive; transmitted over HTTPS/WSS to the
  server/AI vendors only as needed. Meeting content becomes long-term memory only
  on explicit **Keep**. The AI must not fabricate content it could not read.

### 10.4 Reliability & Observability
- **Crash capture:** `crashReporter` minidumps (local, not uploaded), JS guards,
  `child-process-gone`/`render-process-gone` handlers, and **synchronous boot
  breadcrumbs** (`desktop/lib/crashLog.js`) appended to
  `%APPDATA%/QuickMind/quickmind.log` (macOS: app `userData`) before each risky
  native boundary — so even hard native crashes are localized.
- Server logging (`logger.js`); optional Sentry.
- **Auto-update** via electron-updater with progress + restart-to-install;
  unsigned builds still function when signing env is absent.

### 10.5 Portability
- Windows and macOS supported; platform-specific implementations behind common
  module interfaces (see Platform Support matrix below).

### 10.6 Maintainability
- Single owner; CI/CD via GitHub Actions (`ci.yml`, `release.yml`,
  `test-build.yml`, `auto-update.yml`); server tests via Vitest; ESLint.
- Tunables centralized in `server/config.js` (env-overridable) with feature **kill
  switches**.

### 10.7 Scalability
- Stateless server processes (optional multi-worker via `WORKERS`); Redis for
  shared rate-limit/auth state; Postgres connection pooling; HNSW vector indexes
  for sub-linear memory retrieval.

---

## 11. Platform Support Matrix

| Feature | Windows | macOS |
|---------|---------|-------|
| Voice commands | Full | Full |
| Dictation | Full | Full |
| Screen text capture | UI Automation (UIA) | Accessibility API |
| Screenshot capture | desktopCapturer + PrintWindow | `screencapture` |
| Meeting capture | Full (system audio + mic) | Roadmap |
| Media pause/resume | GSMTC + media keys | AppleScript (Spotify/Music) |
| Clipboard paste | koffi SendInput | osascript Cmd+V |

---

## 12. Build, Packaging & Deployment

### 12.1 Desktop
- **App id:** `com.quickmind.app`; **product:** `QuickMind`.
- **Windows targets:** `nsis` installer + `portable`; icon `icons/icon-win.ico`;
  custom sign hook `scripts/sign-windows.js`; `signDlls: true`; bundles
  `native/uia/QuickMindUIA.exe` as an extra resource.
- **macOS targets:** `dmg` + `zip` for `x64` and `arm64`; hardened runtime;
  `entitlements.mac.plist`; usage-description strings for mic/AppleEvents/
  Accessibility/Screen Recording.
- **Update feed:** generic provider at a Cloudflare R2 URL, channel `latest`.
- **Build tooling:** Vite (renderer), electron-builder (packaging); npm scripts
  include `build:renderer`, `build:uia`, `build:win`, `build:mac`, `build:all`,
  `dist`.

### 12.2 Backend
- Node/Express on **AWS ECS Fargate** behind an ALB (`api.tryquickmind.com`);
  PostgreSQL via **AWS RDS** (`qm-production-pg`, Multi-AZ, private subnets
  reachable only from the API's security group) + pgvector; Supabase is retained
  for **auth only**. Redis cache is optional and **not deployed** (`REDIS_URL`
  is the sentinel string `unused`, so `redis.js` takes its in-memory path). Migrations run via `server/migrations.js` (idempotent
  `CREATE … IF NOT EXISTS` + guarded `ALTER`s). Configurable `PORT`, `WORKERS`,
  `NODE_ENV`.

### 12.3 CI/CD
- GitHub Actions: `ci.yml` (lint/test), `test-build.yml` (build smoke),
  `release.yml` (signed build + publish), `auto-update.yml` (update artifacts).
- **API deploy:** `deploy-api.yml` — fires on a green `CI` run on `main`,
  assumes an AWS role via OIDC (no stored keys), pushes the image to ECR and
  rolls the ECS service. Merging to `main` is what ships the server.

---

## 13. Configuration Reference

Server configuration lives in `server/config.js` (all env-overridable). Required
env keys: see [`.env.example`](../.env.example).

**Models** — `sonnet=claude-sonnet-4-6`, `haiku=claude-haiku-4-5-20251001`,
`deepgram=nova-3`, `dictationCleanup=llama-3.3-70b-versatile`, `embedding=voyage-large-2`.

**Tokens / limits** — stream caps 8192 (an answer that reaches it says so and can be
continued, ADR 0045); history: the last `historyMaxMessages` 100 messages, each cut to its
first `historyMaxMsgChars` 10 000 (the answer being continued keeps its end instead);
`historyMaxChars` 24 000 is defined but read by nothing; no character cap on a
command or a QuickDot transform (removed 2026-11-08; the 25 MB request body is the
bound, a long transform runs in pieces); dictation cleanup 2048 to `dictationCleanupMax`
8192, by the words said (ADR 0045); `screenCaptureMaxBytes` ~7 MB; `embeddingMaxChars` 8000.

**Timeouts (ms)** — `sonnetStream` 90 000; `httpRequest` 10 000; `retryMaxAttempts`
3; `retryBaseDelayMs` 1000; `embeddingTimeoutMs` 15 000.

**Memory** — `retrievalMaxDistance` 0.4; `retrievalHighConfidence` 0.25; caps
facts 1500 / narratives 400 / preferences 100 / chunks 10 000; `dedupMaxDistance`
0.12; `prefDedupDistance` 0.25; quota 0.40/0.35/0.25; `recencyPenaltyPerDay`
0.002; `sameSessionBoost` 0.1; `chunkMaxAgeDays` 90; `summaryEveryNExchanges` 4;
`prefExtractEvery` 3; `factReconcileMaxDistance` 0.45.

**Transcribe** — `confidenceThreshold` 0.72; `maxKeywords` 100; boosts
dictionary 2 / preferences 1.5 / narratives 1.

**Server** — `port` 5000; `bodyLimitJson` 10 mb; API rate 600/60 s, auth 20/60 s;
`authCacheTtlSeconds` 300; `importMaxConversations` 200.

**Kill switches / opt-ins** — `MEMORY_FACT_RECONCILE_ENABLED`,
`TRANSCRIBE_KEYWORDS_ENABLED`, `COMMAND_CORRECTION_ENABLED`, plus
`DICTATION_POSTPROCESS_ENABLED`, `MEETING_CAPTURE_ENABLED`,
`DEEPGRAM_POOLED_CONNECTION`, `MARKDOWN_CONVERT_ENABLED`.

**Customizable prompts** (env-overridable) — extraction, narrative, preferences,
conversationSummary, combinedExtraction, continuity, dictationCleanup, and
QuickDot's. The command and chat system prompt is not one of them: it is
`actionEngine.js`'s `COMBINED_SYSTEM_PROMPT` (ADR 0033).

**Pricing** (`PRICING`, env-overridable) — per-model USD/1M tokens (Sonnet
3/15, Haiku 1/5, Gemini 2.5 Flash 0.30/2.50, Groq 0.59/0.79 defaults), Deepgram
USD/min (streaming 0.0048 / batch 0.0043), Voyage USD/1M (0.12), vision
tokens/image (1600), chars/token (4). List-price defaults for cost estimation —
set to your observed rates. *(Meeting audio opens two Deepgram streams — system
+ mic — so billed STT seconds ≈ 2× wall-clock; see §8/§10.)*

---

## 14. Open Items / To Be Specified
- Per-FR explicit acceptance criteria (pre/postconditions) and sequence diagrams
  for the command, dictation, and meeting pipelines.
- macOS meeting system-audio capture (roadmap) — spec once implemented.
- Formal API request/response JSON schemas (currently summarized in §8.1).
- Test-coverage matrix mapping FRs → server Vitest suites.

---

*Maintenance note: keep this SRS in sync with `BRD.md` and the code. Update §§6–8
as the exploration results are folded in.*
