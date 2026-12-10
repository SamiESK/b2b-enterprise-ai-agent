# SRS: Enterprise AI agent

Last updated: 2026-12-10 05:45 UTC
Maintained by: EWP
Status: draft

Software Requirements Specification for the enterprise AI agent as it is
today (release candidate v1.2.0-rc.3: server and desktop app). The business side is in the
[BRD](../brd/enterprise-ai-agent-brd.md) and the product view in the
[PRD](enterprise-ai-agent.md). This document replaces QuickMind's
pre-fork SRS (see the last section for what changed).

Status words used below: **On** (built and on for GOFSCO), **Off** (built, off
for GOFSCO or in all company apps), **Building** (work in progress),
**Planned** (decided, not started), **Gap** (known shortfall).

## 1. Purpose and scope

### 1.1 Purpose

This SRS states what the system does, its quality rules, its interfaces and its
data, so that the people who build it, run it and use it share one description.
Each functional requirement names the feature page in
[`../features/`](../features/README.md) it belongs to.

### 1.2 Scope

In scope: the desktop app, the API server, the on-prem stack, the License
Manager's role in licensing, and the outside services the system contacts.

Out of scope: code-level design (see `docs/product-notes.md`, ADRs in
`docs/adr/`), install steps (see `infra/onprem/README.md` and
`docs/runbooks/`), and QuickMind's consumer billing.

### 1.3 Terms

| Term | Meaning |
|---|---|
| Company | A client organisation. Its people are members; some are admins |
| Company app | The desktop app built for one company, with its name, logo, server address and certificate |
| Operator | The client's IT person who runs the server with `qm-onprem` |
| Company switch | A feature switch per company set on the server (`qm-onprem feature`), read-only for admins |
| Policy | A setting a company admin sets for all members, optionally locked |
| Strip and pill | The small floating chat panel and its launcher |
| MCP | Model Context Protocol: how the agent reads company data sources |
| Sandbox | The isolated Python service for data analysis |

## 2. System overview

### 2.1 Parts

| Part | What it is | Where it runs |
|---|---|---|
| Desktop app | Electron app: main window, strip and pill, sign-in, popovers. Windows first; Mac built from the same code | Staff PCs |
| API server | Node.js / Express. AI requests, tool loops, memory, files, integrations, MCP client, admin, licence | Client server (Docker) |
| PostgreSQL with pgvector | All stored data and vector search | Client server |
| Redis | Cache, rate limits, attachments for a turn, locks | Client server |
| GoTrue | Sign-in sessions | Client server |
| Caddy | HTTPS in front of the API; self-signed certificate on-prem, pinned in the app | Client server |
| TEI embeddings | Text embeddings, Qwen/Qwen3-Embedding-0.6B, 1024 numbers, CPU | Client server |
| Netdata, Dozzle | Server and container monitoring and logs | Client server |
| Sandbox | Python for data analysis under gVisor (`runsc`), no network; sandbox 1.2.4 | Client server |
| `qm-onprem` | Operator tool: install, update by version, settings, feature switches, admin web page sections, company library documents, starter prompts | Client server |
| License Manager | The provider's staff page: companies, licences, on-prem servers | The provider |
| AI provider | Chat and background models on the company's key | Outside (Anthropic today) |

### 2.2 AI models on GOFSCO

| Use | Model |
|---|---|
| Chat answers | Claude Sonnet 5.5; Claude Opus 5.5 for long work |
| Tool steps and background work (memory notes, summaries, titles) | Claude Haiku 5.5 |
| Web search | The provider's own web search tool (Anthropic) |
| Embeddings | TEI on the server (local) |

The server supports Anthropic, OpenAI and OpenRouter keys, at fixed addresses.
There is no local chat model yet.

### 2.3 How a request flows

1. The app gathers context: the typed message, attachments turned into text or
   images, screen context if allowed, and links in the message.
2. It posts to `POST /api/ai/command` on the client's server.
3. The server checks sign-in, membership, licence, quota and budget.
4. It gathers memory, notes, reminders and integration and data source context.
5. The main model streams an answer. A header line can ask for more work: a
   lookup (tool step loop), a web search, or data analysis.
6. After the answer the server handles files, action cards, notes and reminders,
   saves the chat, and writes memory in the background.

## 3. Functional requirements

Each table: requirement number, requirement, feature page, status for GOFSCO.

### 3.1 Sign-in and accounts (`sign-in-and-accounts`)

| # | Requirement | Status |
|---|---|---|
| FR-SIGN-1 | A person signs in with their work email and a one-time code sent to that email | On |
| FR-SIGN-2 | Only invited people, or people whose email domain the admin allows, can join a company | On |
| FR-SIGN-3 | The server refuses non-members on a company app and removed members on their next request | On |
| FR-SIGN-4 | The server refuses everyone when the company licence is not active (fail closed) | On |
| FR-SIGN-5 | Microsoft sign-in can prove the email address for Microsoft 365 companies | Off (in code, not set up) |
| FR-SIGN-6 | Two-step verification (TOTP) is supported | On (in code) |
| FR-SIGN-7 | The app keeps the session in OS-encrypted storage and offers "remember me" | On |
| FR-SIGN-8 | No plans, billing or upgrade screens are shown to company people | On |

### 3.2 Admin console (`admin-console`)

| # | Requirement | Status |
|---|---|---|
| FR-ADM-1 | Admins invite people by email with a role, change roles, remove members, resend or cancel invites, and allow email-domain join | On |
| FR-ADM-2 | Admins add, check, replace and remove the company AI key (Anthropic, OpenAI, OpenRouter) | On |
| FR-ADM-3 | Admins choose Automatic or a model per task (commands, note transforms, long documents, web) | On |
| FR-ADM-4 | Admins set a monthly budget; admins get email at 50%, 80% or 100% | On |
| FR-ADM-5 | Admins set policies for screen context and listing open apps: on-locked, on, off, off-locked | On |
| FR-ADM-6 | Admins add company MCP data sources (shared or per-person sign-in), toggle and refresh tools, and set up the Microsoft 365 app | On (none connected) |
| FR-ADM-7 | Admins see activity: overview, by person, request log (no prompt or answer text), admin changes; export CSV | On |
| FR-ADM-8 | Admins see company switches read-only | On (the app shows voice and daily brief; the admin web page shows all) |
| FR-ADM-9 | Admin actions are written to an audit list | On |
| FR-ADM-10 | On-prem, admins can open a view-only admin web page at `/admin` with its own sign-in; four sections (people, usage, sources, server), each off until the operator turns it on; no keys, tokens or data source addresses shown | On (all four sections on; #91 fixed in v1.2.0-rc.1) |

### 3.3 Chat and history (`chat-and-history`)

| # | Requirement | Status |
|---|---|---|
| FR-CHAT-1 | A person types a message and gets a streamed answer in the main window or the strip | On |
| FR-CHAT-2 | A person can stop, regenerate, copy and continue an answer that hit its length limit | On |
| FR-CHAT-3 | Chats are saved on the server; history can be searched, opened, continued and deleted one by one or all | On |
| FR-CHAT-4 | Answers that used tools show the steps taken and their sources | On |
| FR-CHAT-5 | Images pasted or attached stay available in later turns of a new chat | On (fixed 2026-12-04, PR #42) |
| FR-CHAT-6 | The answer does not name the model or provider | On |

### 3.4 Strip and pill (`strip-and-pill`)

| # | Requirement | Status |
|---|---|---|
| FR-STRIP-1 | A floating pill opens the strip, a small chat panel above other windows | On |
| FR-STRIP-2 | A hotkey opens the strip for typing; with voice off it never opens the microphone | On (typing only) |
| FR-STRIP-3 | The strip can copy a result or replace the selected text | On |
| FR-STRIP-4 | Strip size, auto-dismiss, always-show and glass tint are settings | On; Gap: glass tint has no visible effect (#40) |

### 3.5 Screen context (`screen-context`)

| # | Requirement | Status |
|---|---|---|
| FR-SCR-1 | When allowed, the app sends the text of the front window, and a screenshot only when the text is too thin | On (by company policy) |
| FR-SCR-2 | A person can pin up to 4 apps or browser tabs as context from the + menu | On (by company policy) |
| FR-SCR-3 | Admin policies decide whether screen context and the open-apps list are offered, and can lock them | On |
| FR-SCR-4 | If the screen could not be read, the agent says so and does not invent it | On |

### 3.6 Files (`files`)

| # | Requirement | Status |
|---|---|---|
| FR-FILE-1 | A person attaches files (PDF, Word, Excel, CSV, Markdown, PowerPoint, images, text), parsed on the PC in a worker process; up to 100 MB a file | On |
| FR-FILE-2 | The agent creates PDF, Word, Excel, CSV and Markdown files on request | On |
| FR-FILE-3 | The agent creates PowerPoint decks with native, editable charts, in a company theme set on the server | On |
| FR-FILE-4 | Created files can be downloaded, shown in the folder, or saved to Google Drive or OneDrive | On (Drive and OneDrive need a connection) |

### 3.7 Web search (`web-search`)

| # | Requirement | Status |
|---|---|---|
| FR-WEB-1 | The agent searches the web when the question needs current information, on the company's key | On |
| FR-WEB-2 | Answers from the web show their source links | On (fixed 2026-12-04) |
| FR-WEB-3 | At most 3 searches per answer | On |

### 3.8 Web pages (`web-pages`)

| # | Requirement | Status |
|---|---|---|
| FR-PAGE-1 | The server reads a web page only from a link the user gave (message, attached file or screen) | On |
| FR-PAGE-2 | It refuses internal, loopback and link-local addresses and redirects to them, unless the operator lists internal hosts | On |
| FR-PAGE-3 | Each page: 10 seconds, 5 MB, HTML or plain text, at most 3 a request | On |
| FR-PAGE-4 | The desktop also fetches up to 3 links in a command from the PC | On; Gap: weaker address filter than the server (tools review 2026-12-03) |

### 3.9 Memory (`memory`)

| # | Requirement | Status |
|---|---|---|
| FR-MEM-1 | After each exchange the server saves the user's words as searchable pieces and extracts facts, summaries, preferences and open loops | On |
| FR-MEM-2 | Relevant memory is recalled into new chats by vector and keyword search on the server, within 1.2 seconds or skipped | On |
| FR-MEM-3 | A person can list, search, edit and forget one memory, or forget all | On |
| FR-MEM-4 | Secrets are removed before memory is stored | On; Gap: not removed before the text goes to the model |
| FR-MEM-5 | Memory writing runs on a local model on the server, queues and retries when it is down, and never falls back outside | Planned |
| FR-MEM-6 | Admin memory on/off switch; a leaver's memory is cleaned up | Planned |
| FR-MEM-7 | Screen text is not turned into lasting preferences; long chats are summarised in full; deletes are recoverable; Arabic keyword search works | Planned |

### 3.10 Dictionary (`dictionary`)

| # | Requirement | Status |
|---|---|---|
| FR-DICT-1 | A person's word list is stored on the server and can be read and changed through the API | On |
| FR-DICT-2 | The words help speech-to-text recognise names and terms | Off (voice off); the Dictionary tab is hidden |

### 3.11 Notes (`notes`)

| # | Requirement | Status |
|---|---|---|
| FR-NOTE-1 | A person creates, edits, searches and deletes notes | On |
| FR-NOTE-2 | Notes can be transformed by preset prompts (summarise, rewrite and others) | On |
| FR-NOTE-3 | The agent can create and update notes from chat, with undo | On |
| FR-NOTE-4 | The agent can search and read notes in a tool step | On |

### 3.12 Snippets (`snippets`)

| # | Requirement | Status |
|---|---|---|
| FR-SNIP-1 | A person keeps short text snippets with a trigger and pastes them | Stored, unused (the Snippets tab is hidden while voice is off) |
| FR-SNIP-2 | Spoken snippet triggers | Off (voice off) |

### 3.13 Reminders (`reminders`)

| # | Requirement | Status |
|---|---|---|
| FR-REM-1 | A person or the agent creates a reminder with a time; it fires as an app and OS notification | On |
| FR-REM-2 | Reminders can be dismissed and undone | On |

### 3.14 Scheduled tasks (`scheduled-tasks`)

| # | Requirement | Status |
|---|---|---|
| FR-TASK-1 | A person schedules a prompt to run daily, on weekdays or weekly, on the server | On |
| FR-TASK-2 | Up to 25 tasks a person; up to 3 "run now" a day; a task pauses after 3 failures | On |
| FR-TASK-3 | Results are kept 90 days and shown with sources | On |

### 3.15 Integrations (`integrations`)

| # | Requirement | Status |
|---|---|---|
| FR-INT-1 | A person connects Google (Gmail, Calendar, Drive) or Microsoft 365 (Outlook, calendar, OneDrive, SharePoint) by OAuth | On (none connected) |
| FR-INT-2 | Tokens are stored encrypted (AES-256-GCM) on the server and deleted on disconnect | On |
| FR-INT-3 | The agent reads mail, calendar and files in tool steps | On |
| FR-INT-4 | Sending mail and changing calendars go through an action card the person confirms | On |
| FR-INT-5 | Other providers in the code (Slack, GitHub, Jira, and more) | Not offered to companies |

### 3.16 MCP data sources (`mcp-data-sources`)

| # | Requirement | Status |
|---|---|---|
| FR-MCP-1 | The server is an MCP client to company data sources the admin adds | On (none connected) |
| FR-MCP-2 | A source signs in once for the company or once per person (OAuth) | On |
| FR-MCP-3 | Results from a source are fenced as untrusted data | On |
| FR-MCP-4 | Calls to a tool that changes data need the person's confirmation | On |
| FR-MCP-5 | Data sources inside the client network are reachable only when listed by the operator | On |
| FR-MCP-6 | Tool visibility per user or role | Gap: all members see the same tools |
| FR-MCP-7 | A data source result is used up to 200,000 characters and a question reads at most 400,000; a call is given up after 45 s; at most 4 calls at once per source, 6 per company and 16 per server | On (v1.2.0-rc.1, #111) |

### 3.17 Import chats (`import-chats`)

| # | Requirement | Status |
|---|---|---|
| FR-IMP-1 | A person imports chats exported from ChatGPT or Claude, views and continues them | On |
| FR-IMP-2 | Imported chats can be sent to the server for memory (up to 200 chats) | On |

### 3.18 Settings (`settings`)

| # | Requirement | Status |
|---|---|---|
| FR-SET-1 | Settings are stored on the server and on the PC: shortcuts, strip, start at login, notifications, interface size, writing styles and rules, profile | On |
| FR-SET-2 | Settings locked by a company policy cannot be changed | On |
| FR-SET-3 | "Clear all data" deletes the person's local data | On |
| FR-SET-4 | Personal AI model tab and AI Apps section are hidden | On (hidden) |

### 3.19 Updates (`updates`)

| # | Requirement | Status |
|---|---|---|
| FR-UPD-1 | The app updates from the company's own update feed, only to a higher version, after a signature check | On (only if the company feed is enabled) |
| FR-UPD-2 | Only a version promoted to the client's live stage is published to its feed | On |
| FR-UPD-3 | The operator updates the server with `qm-onprem update <version>` | On |

### 3.20 Analytics (`analytics`)

| # | Requirement | Status |
|---|---|---|
| FR-ANA-1 | Usage and cost are metered per person and per company on the server | On; Gap: cache rates, Haiku 5.5 prompts over 100K tokens and web search fees not priced (usage ledger #75) |
| FR-ANA-2 | Desktop product events go to PostHog only if the build has a key; text fields are blocked | Unknown: depends on Sami's build settings |
| FR-ANA-3 | Server product events go to PostHog only if a key is set | Off (no key) |

### 3.21 Voice (`voice`)

| # | Requirement | Status |
|---|---|---|
| FR-VOI-1 | Dictation, spoken commands, read aloud and AI Voice mode | Off (company switch) |
| FR-VOI-2 | With voice off the app never opens the microphone and the server refuses voice requests | On |

### 3.22 Meetings (`meetings`)

| # | Requirement | Status |
|---|---|---|
| FR-MTG-1 | Meeting capture, transcription and notes | Off in all company apps |

### 3.23 Daily brief (`daily-brief`)

| # | Requirement | Status |
|---|---|---|
| FR-BRF-1 | A morning brief on Home and as a notification | Off (company switch) |

### 3.24 QuickDot (`quickdot`)

| # | Requirement | Status |
|---|---|---|
| FR-QD-1 | A dot beside selected text that runs preset prompts | Off in all company apps; the prompt list is kept for note transforms |

### 3.25 Assistant actions (`assistant-actions`)

| # | Requirement | Status |
|---|---|---|
| FR-AST-1 | The agent acts in apps on the PC (typing, clicking) with confirmation | Off everywhere (`ASSISTANT_RELEASED=false`); Windows version is issue #26 |

### 3.26 Data analysis (`data-analysis`)

| # | Requirement | Status |
|---|---|---|
| FR-ANL-1 | The agent writes Python to calculate and chart from attached data, earlier chat files and numbers in the request; it runs in the sandbox | On (v1.2.0-rc.1; numbers in the request in v1.2.0-rc.2) |
| FR-ANL-2 | The sandbox has no network, no secrets, a read-only file system, a separate user per job and a watchdog | On (sandbox 1.2.4); third security review done; its fixes released in v1.2.0-rc.3 (PR #232, PR #235) |
| FR-ANL-3 | Up to 4 runs per question, 150 seconds per question, 60 runs a person a day | On |
| FR-ANL-4 | Charts (up to 4) can go into PDF, Word and PowerPoint files | On |
| FR-ANL-5 | Data from Drive, OneDrive, SharePoint and MCP sources | Planned (part 2) |
| FR-ANL-6 | Off unless the company switch is on | On (on for GOFSCO) |

### 3.27 Company switches (`company-switches`)

| # | Requirement | Status |
|---|---|---|
| FR-SW-1 | `voice`, `dailyBrief` (on by default), `dataAnalysis`, `promptLibrary`, `library`, `longTasks`, `canvas`, `webFiles` and `toolChaining` (off unless set) are set per company with `qm-onprem feature` | On (GOFSCO: voice and daily brief off; the other seven on) |
| FR-SW-2 | A switched-off feature is hidden in the app and refused by the server | On |
| FR-SW-3 | Admins see switches read-only | On |
| FR-SW-4 | Stored data of a switched-off feature is kept and hidden, not deleted | On |

### 3.28 Prompt library (`prompt-library`)

| # | Requirement | Status |
|---|---|---|
| FR-PL-1 | Company admins, or the operator with `qm-onprem prompt`, publish starter prompts (title, text, optional attachment hint); members get the enabled ones | On (server, v1.2.0-rc.1) |
| FR-PL-2 | Each use of a prompt is one usage ledger row; admins see use counts | On |
| FR-PL-3 | App screens: Home card, strip picker, admin editor | Planned (later desktop build) |

### 3.29 Company library (`company-library`)

| # | Requirement | Status |
|---|---|---|
| FR-LIB-1 | The operator adds documents with `qm-onprem library`; the server reads PDF per page, Word, PowerPoint, Excel, Markdown and text in a limited worker and indexes passages with the server's own TEI and an Arabic and English word index | On (v1.2.0-rc.1; no documents at GOFSCO yet) |
| FR-LIB-2 | The AI searches the library through LOOKUP (at most 8 passages, about 14,000 characters, 3 s a search) and cites document and page | On (v1.2.0-rc.1) |
| FR-LIB-3 | Citation chips in the app; OCR; sync from SharePoint or OneDrive | Planned (#137) |

## 4. Non-functional requirements

### 4.1 Security

| # | Requirement | Status |
|---|---|---|
| NFR-SEC-1 | No secrets in the desktop app; only public values are bundled (allow-list) | On |
| NFR-SEC-2 | HTTPS between app and server; on-prem the app pins the server's self-signed certificate | On |
| NFR-SEC-3 | Every request is signed in and checked for membership and licence; checks fail closed | On |
| NFR-SEC-4 | Company AI keys and integration tokens are encrypted at rest | On |
| NFR-SEC-5 | Web pages, emails, files, MCP results and recalled excerpts are fenced as untrusted | On; Gap: recalled facts and preferences are not marked as "not instructions" |
| NFR-SEC-6 | Model-written code runs only in the sandbox: gVisor, no network at all (`network_mode: none`, reached only through a local socket), read-only, all capabilities dropped except the five the runner needs, 2 CPUs, 1 GB per process and 2 processes or threads per job held by the kernel, 30 s per run, 2 jobs at a time; container memory a quarter of the server's, 5.5 to 8 GB; `qm-onprem` refuses `runc` unless allowed | On (sandbox 1.2.4; first in sandbox 1.2.2, #88, PR #104); third security review done; its fixes released in v1.2.0-rc.3 (PR #232, PR #235) |
| NFR-SEC-7 | HTTP hardening: helmet headers, CORS allow-list, request validation | On |
| NFR-SEC-8 | Company people never use the vendor AI key | Planned |
| NFR-SEC-9 | Signed installers (Windows code signing, Mac hardened runtime) and signed updates | On |

### 4.2 Privacy and data residency

| # | Requirement | Status |
|---|---|---|
| NFR-PRIV-1 | All stored content stays in the client's database and server | On |
| NFR-PRIV-2 | Embeddings and memory search run on the server | On |
| NFR-PRIV-3 | AI requests (including memory writing and web search) go to the provider on the company's key | On; memory writing to move to a local model (Planned) |
| NFR-PRIV-4 | Activity log holds no prompt or answer text | On |
| NFR-PRIV-5 | Desktop analytics block text fields | On (if a key is built in) |
| NFR-PRIV-6 | Every outside contact is listed (section 5.3) | This document |

### 4.3 Availability

| # | Requirement | Status |
|---|---|---|
| NFR-AV-1 | `/health` reports version, database, Redis and licence state | On |
| NFR-AV-2 | The on-prem server keeps serving for 7 days if it cannot reach the licence server | On |
| NFR-AV-3 | AI calls retry up to 3 times with back-off on overload | On |
| NFR-AV-4 | Recall works when the AI provider is down (needs only the database and TEI) | On |
| NFR-AV-5 | Background AI work does not fail silently | Gap: memory stops silently; queue and retry Planned |
| NFR-AV-6 | GOFSCO runs one server for test and live; no staging, no high availability | Constraint |

### 4.4 Performance (targets the code implies)

| Item | Value |
|---|---|
| Answers | Streamed token by token |
| Main answer stream timeout | 90 s |
| Outside HTTP request timeout | 10 s |
| Memory recall deadline | 1.2 s (0.2 s for reply requests), else skipped |
| Embedding timeout | 15 s |
| Background AI queue | 8 at a time; a call waiting over 60 s is dropped |
| Web page read | 10 s, 5 MB |

### 4.5 Limits

| Item | Limit |
|---|---|
| Tool step loop | 5 rounds, 8 steps a request |
| Integration tool loop | 3 rounds |
| Data analysis | 4 runs, 6 rounds, 150 s a question; 60 runs a person a day |
| Sandbox | 30 s and 1 GB a process a run, 2 processes a job; 2 running, 10 waiting; 4 charts; the API waits 75 s from when the job is sent |
| Data sources (MCP) | 200,000 characters a result, 400,000 a question; 45 s a call; 4 calls at once a source, 6 a company, 16 a server |
| Company library | 50 MB, 2,000 pages and 5,000 passages a document; 20 GB of files and 1,000,000 passages a company |
| Web search | 3 searches an answer |
| Web pages | 3 a request |
| Attachment | 100 MB a file |
| Request body | 25 MB |
| Rate limits | 600 requests a minute a user; 20 a minute for sign-in and licence |
| History sent to the model | Last 100 messages, each cut to 10,000 characters |
| Memory | Facts 1,500, summaries 400, preferences 100, chat pieces 10,000 a person |
| Scheduled tasks | 25 a person; prompt 1,000 characters; 3 run-now a day |
| Enterprise fair use | 1,000 AI requests a day; daily and monthly cost ceilings (settable) |

### 4.6 Logging and monitoring

| # | Requirement | Status |
|---|---|---|
| NFR-LOG-1 | The server logs to stdout and a rotating file (5 MB); container logs are capped | On |
| NFR-LOG-2 | Logs hold no tokens or keys; AI cost lines carry labels and counts, not text | On |
| NFR-LOG-3 | Netdata and Dozzle show server and container health and logs to the operator | On |
| NFR-LOG-4 | Desktop logs and crash breadcrumbs stay on the PC | On; central logging is issue #6. Phase 1 (server logs only, PR #149) is in v1.2.0-rc.3, off unless the operator turns it on; on at GOFSCO since 2026-12-09 |
| NFR-LOG-5 | Sentry error reporting only if configured | Off |

### 4.7 Accessibility

The desktop windows use ARIA labels on controls, support keyboard use in the
navigation (for example reordering groups with Alt+Up/Down), honour reduced
motion, and offer an interface size of 100 to 145%. No formal accessibility
audit has been done.

### 4.8 Maintainability

- One `dev` branch; releases are version tags; a client runs the versions in
  `clients/<client>/client.json`.
- CI runs lint, server tests and desktop tests on every push.
- Tunables live in `server/config.js` and can be set by environment.
- The code carries no comments by decision; background is in `docs/`.

## 5. Interfaces

### 5.1 API groups

All under `/api` on the client's server, signed in unless noted.

| Group | Purpose |
|---|---|
| `/auth`, `/mfa` | Session, profile, two-step verification (strict rate limit) |
| `/enterprise` | Company sign-in, membership, admin console (people, AI keys, models, budget, policies, data sources, activity), company prompts; `/enterprise/admin-page` holds the admin web page's read routes |
| `/license` | On-prem licence (strict rate limit) |
| `/ai` | Commands (streamed), chat, note transforms, usage; voice routes refused when voice is off |
| `/conversations` | Chat history, sync, import |
| `/memory` | List, graph, edit, forget, import extraction |
| `/notes`, `/snippets`, `/dictionary`, `/reminders`, `/tasks`, `/settings`, `/quickdot` | Personal data |
| `/integrations` | OAuth connect, callback, disconnect, Drive save |
| `/mcp`, `/connector` | MCP servers and connector sign-in |
| `/daily-brief`, `/meetings`, `/deepgram` | Off features |
| `/agent` | Assistant action steps (off) |
| `/ai-keys`, `/ai-apps`, `/billing`, `/subscription` | Personal keys, AI Apps and billing: refused or hidden for company people |
| `/admin` | Vendor admin (server token), including switches, admin web page sections, library documents and prompts set by `qm-onprem` |
| `/health` | Health, no sign-in |

### 5.2 MCP

The server is an MCP client. Admins add servers by address; sign-in is OAuth,
shared for the company or per person. Tools are listed, can be switched on or
off, and are called from the tool step loop. On-prem, internal hosts must be
listed by the operator (`QM_PRIVATE_HOSTS`).

### 5.3 Outside services and when they are contacted

| Service | When | What it gets | GOFSCO |
|---|---|---|---|
| AI provider (Anthropic) | Every answer, tool step, memory note, title, summary, web search | The message, context, history and tool results | On, company key |
| Provider web search | When an answer needs the web | Search query and conversation | On |
| Web pages | When a user gives a link | An HTTP request to that page | On |
| Google, Microsoft 365 | When a person connects and the agent reads or acts | OAuth tokens; API calls | None connected |
| Company MCP sources | When the agent calls a tool | Tool arguments | None connected |
| Email service (Resend) | Sign-in code and admin budget emails | Recipient address and code | On |
| Licence server (provider) | Hourly check-in | Licence key, member count, version, host name | On |
| Update feed | App update check | App version | Only if the company feed is enabled |
| PostHog | Desktop events, only if the build has a key | Event names and counts, no text | Unknown |
| Deepgram | Voice only | Audio | Off (voice off) |
| Image search (Pexels, Brave), Sentry, Voyage | Only if keys are set | Varies | Off |

## 6. Data

### 6.1 Main tables (high level)

| Area | Tables |
|---|---|
| People and companies | `users`, `companies`, `company_members`, `company_invites`, `mfa_recovery_codes` |
| Company admin | `company_ai_keys`, `company_ai_settings`, `company_policies`, `company_features`, `company_audit`, `company_requests` (activity), `company_ms` (Microsoft app) |
| Licences | `onprem_licenses`, `onprem_license_state` |
| Chats | `conversations`, `messages`, `generated_files` |
| Memory | `user_memory` (facts, summaries, preferences), `memory_chunks`, `open_loops` (vectors of 1024 numbers) |
| Personal data | `notes`, `snippets`, `dictionary`, `reminders`, `scheduled_tasks`, `scheduled_task_runs`, `user_settings`, `user_rules`, `quickdot_prompts` |
| Integrations and MCP | `user_integrations`, `company_mcp_servers`, `company_mcp_tokens`, `user_mcp_servers`, `connector_*` |
| Metering | `usage`, `usage_events`, `usage_transactions` |
| Off or consumer-only | `meetings`, `daily_briefs`, `dictation_pairs`, `user_llm_keys`, `billing_periods`, `credit_topups`, `support_tickets` |

### 6.2 Retention

| Data | Kept |
|---|---|
| Chats, notes, memory facts and summaries | Until the person deletes them |
| Chat memory pieces | 90 days (daily job); imported and meeting pieces until their source is deleted |
| Superseded memory rows | Never deleted (Gap) |
| Admin activity log | 120 days |
| Usage ledger detail (costing: per call and tool use, no text) | 13 months, then monthly totals with no person; a person's rows are deleted with the account and a company's with the company; deleting a chat or all chats removes the chat id, "Wipe all data" also the person, and the costs stay (ADR 0050) |
| Scheduled task results | 90 days |
| Chats on the PC | Last 200, in local app storage |
| Caches (auth, attachments, data source reads) | Minutes |
| A removed member's memory | Kept (Gap: leaver clean-up Planned) |

## 7. Constraints and assumptions

- Company data stays on the client's server; outside contacts are limited to
  section 5.3 and must be agreed.
- Model-neutral: new tools run on the server as standard function tools.
  Provider-run tools are a fallback only.
- The client supplies the AI key and pays its provider.
- The server has no GPU; any local model runs on CPU.
- On-prem servers may have no public address; they are reached over the
  client's VPN.
- Staff PCs run Windows; the Mac build is kept working.
- Desktop apps are built and signed by the release workflow; server images are
  built by CI and installed on the client's server with `qm-onprem`.
- The server needs to reach the licence server at least once every 7 days.

## 8. Open issues

| # | Issue | Link |
|---|---|---|
| 1 | Company people never fall back to a vendor AI key; a company with no key gets a clear error | Planned |
| 2 | Memory writing on a local model; queue and retry | Memory review |
| 3 | Fix the Haiku 5.5 cost meter | Memory review |
| 4 | Company memory switch and leaver clean-up | Memory review |
| 5 | Memory quality fixes (secrets before sending, screen text preferences, long chats, recoverable deletes, Arabic search) | Memory review |
| 6 | Data analysis sandbox: third security review fixes (#166, PR #232, released in v1.2.0-rc.3 with sandbox 1.2.4; retest on GOFSCO pending); part 2 data sources | #23, #88 |
| 7 | Central logging: phase 1 (server logs) in v1.2.0-rc.3, off by default, on at GOFSCO since 2026-12-09; desktop logs still to do | #6 |
| 8 | Windows agent actions | #26 |
| 9 | Glass tint slider | #40 |
| 10 | Per-user or per-role tool visibility for MCP sources | Not filed |
| 11 | Web search uses the provider's own search tool, not a server tool | Rule: provider tools only as fallback |
| 12 | Sign-in code email goes through an outside service; consider the client's own mail server | Not filed |
| 13 | Confirm whether client desktop builds carry an analytics key | Sami |
| 14 | `/api/ai/chat` accepts any system prompt from the app | Memory review |
| 15 | Desktop link fetcher has a weaker address filter than the server | Tools review 2026-12-03 |
| 16 | A company question goes to web search when a connected data source holds the answer | #151 |
| 17 | A chart request skips the data sources when data analysis is off | #152 |
| 18 | Data source results and figures carry into new chats through memory | #153 |
| 19 | Word files: tables come out as pipe-separated text (fixed in v1.2.0-rc.3 by PR #195; retest on GOFSCO pending) | #154 |
| 20 | "Send via Gmail" is offered when Gmail is not connected | #155 |
| 21 | `/health` shows the version cut to 7 characters (`v1.2.0-`) | #157 |

## 9. Changes from the QuickMind SRS

The old SRS ([`docs/SRS.md`](../../SRS.md), kept for reference) described
QuickMind's cloud system before the fork. It is pre-fork reference only: it
has no companies, enterprise routes, licence, admin page or sandbox, and does
not describe the current code. What changed:

| QuickMind SRS | This SRS |
|---|---|
| Server on AWS ECS with RDS, Supabase auth | Client's own server: Docker stack with PostgreSQL, GoTrue, Caddy, Redis, TEI |
| Voyage embeddings, 1536 numbers | TEI on the server, Qwen3-Embedding-0.6B, 1024 numbers |
| Vendor keys: Anthropic, OpenRouter, Groq, Deepgram | Company's own key (Anthropic, OpenAI or OpenRouter); no vendor key for company people (to be enforced) |
| Voice, dictation, meetings, QuickDot as core requirements | Off in company apps; typing first |
| Many OAuth providers | Google, Microsoft 365 and company MCP sources |
| No companies | Companies, admins, policies, switches, licences, activity log |
| Detailed schema and config tables | High-level tables; code is the reference |
| Sonnet 4.6 and Haiku 4.5 | Sonnet 5.5, Opus 5.5, Haiku 5.5 |
| No sandbox, no server tool loop limits | Tool step loop, MCP client, analysis sandbox |

Kept: streaming answers, no secrets in the client, encrypted tokens, per-user
scoping, rate limits (600 and 20 a minute), retries, memory design, signed
installs and updates, no made-up context.
