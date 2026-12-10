# PRD: The enterprise AI agent

Last updated: 2026-12-10 05:45 UTC
Maintained by: EWP
Status: draft

This PRD describes the product as it is today, and where it is going. It is
the starting point for every other document in `docs/product/`. Each
capability has its own page in `../features/`.

## Goal

Give the staff of a company an AI assistant on their own computer that knows
their work, reads what they are looking at when they allow it, and answers
with the company's own data, while the company keeps control:

- the company's data stays on the company's own server wherever possible;
- the company chooses the AI model and pays for it with its own key;
- the company's admins decide which features its people can use;
- each person's chats and memory are private to that person.

The product is the enterprise AI agent (repo `SamiESK/b2b-enterprise-ai-agent`).
It was forked from QuickMind on 2026-12-01 and is developed on its own since.
Each client gets a white-labelled app with its own name and logo.

## Clients today

| Client | Delivery | State |
|---|---|---|
| GOFSCO | On-prem: one server of their own, used for test and live (no staging) | Server on release candidate v1.2.0-rc.3 since 2026-12-09, healthy, licence active. The desktop app tested so far is the 1.2.0-rc.2 test build; the 1.2.0-rc.3 test app is built and not installed yet. Neither is published to live. One user today: a tester |
| MODHS | Cloud: a server we run for them | On hold |

## Users and their jobs

| User | Who they are | Their jobs |
|---|---|---|
| Company staff | People at the client who use the desktop app every day | Ask questions and get clear answers; draft and rewrite emails and documents; summarise files, web pages and what is on screen; make PDF, Word, Excel, CSV and PowerPoint files; search the web; keep notes and reminders; run tasks on a schedule; find their own earlier chats; analyse data and draw charts; ask about company documents |
| Company admins | Staff with the admin role in the company | Invite and remove members; set the company's AI key and models; set screen-context policy; connect company data sources (MCP servers); see usage and cost; see (read only) which switches are on |
| Client operator / IT | The person or team that runs the client's server with `qm-onprem` | Install and update the server; set company switches (`qm-onprem feature`) and admin web page sections; add company library documents and starter prompts; watch health and logs; keep the licence active |

Other product and repository roles are to be agreed with Sami.

## Capabilities

Status is for GOFSCO on 2026-12-09, server v1.2.0-rc.3. "On" means it works
in the GOFSCO app today. "Off" means a company switch or the company build turns it off.

### Getting in and running the company

| Capability | What it does | GOFSCO | Page |
|---|---|---|---|
| Sign-in and accounts | Sign in with an email code. Microsoft sign-in exists in code but is not set up | On (email code) | [sign-in-and-accounts](../features/sign-in-and-accounts.md) |
| Admin console | Members, AI key and models, policies, data sources, usage; a view-only admin web page on the server | On, admins only; admin web page: all four sections on | [admin-console](../features/admin-console.md) |
| Company switches | Turn whole features on or off for a company; enforced by the server | On (voice and daily brief off; data analysis, prompt library, company library, long tasks, canvas, web files and tool chaining on) | [company-switches](../features/company-switches.md) |
| Prompt library | Starter prompts the company publishes for its people | On (server part; app screens in a later desktop build) | [prompt-library](../features/prompt-library.md) |
| Settings | The person's own preferences: look, shortcuts, writing style | On | [settings](../features/settings.md) |
| Updates | The app updates itself from the company's update feed | On only if the company feed is enabled | [updates](../features/updates.md) |
| Analytics | Usage events from the desktop app | Unknown: active only if the build includes a key; to confirm | [analytics](../features/analytics.md) |

### Asking and answering

| Capability | What it does | GOFSCO | Page |
|---|---|---|---|
| Chat and history | Chat in the main window; earlier chats listed and searchable | On | [chat-and-history](../features/chat-and-history.md) |
| Strip and pill | A small floating bar to ask from anywhere | On (typing only) | [strip-and-pill](../features/strip-and-pill.md) |
| Screen context | The agent reads the window in front when the person allows it | On, by company policy | [screen-context](../features/screen-context.md) |
| Web search | Answers with fresh results and source links | On | [web-search](../features/web-search.md) |
| Web pages | Reads a page the person links to | On | [web-pages](../features/web-pages.md) |
| Files | Reads attached files; makes PDF, Word, Excel, CSV, Markdown and PowerPoint (with editable charts) | On | [files](../features/files.md) |
| Data analysis | Calculations and charts from data, run in a locked sandbox on the server | On (third security review done; its fixes released in v1.2.0-rc.3 with sandbox 1.2.4, running on GOFSCO) | [data-analysis](../features/data-analysis.md) |
| Company library | Company documents kept on the server, searched and cited with document and page | On (no documents yet) | [company-library](../features/company-library.md) |

### Remembering and organising

| Capability | What it does | GOFSCO | Page |
|---|---|---|---|
| Memory | Remembers facts and preferences from chats and recalls them later | On | [memory](../features/memory.md) |
| Notes | Personal notes the agent can read and write | On | [notes](../features/notes.md) |
| Snippets | Saved pieces of text to paste quickly | On | [snippets](../features/snippets.md) |
| Reminders | Reminders with desktop notifications | On | [reminders](../features/reminders.md) |
| Scheduled tasks | Prompts the server runs on a schedule | On | [scheduled-tasks](../features/scheduled-tasks.md) |
| Import chats | Bring in chats from ChatGPT and Claude | On | [import-chats](../features/import-chats.md) |
| Dictionary | Words for speech-to-text. Only used by voice, so unused and hidden while voice is off | Hidden | [dictionary](../features/dictionary.md) |

### Connecting to other systems

| Capability | What it does | GOFSCO | Page |
|---|---|---|---|
| Integrations | Google and Microsoft 365: mail, calendar, files | Code on; none connected | [integrations](../features/integrations.md) |
| Company data sources (MCP) | Company systems the agent can query through MCP servers the admin adds; result size, time and parallel limits | Code on; none connected | [mcp-data-sources](../features/mcp-data-sources.md) |

### New in v1.2.0-rc.3

On the GOFSCO server since 2026-12-09, switched on there the same day for the
retest: long tasks in the background (PR #126, PR #210), canvas (PR #211), web
files (PR #192) and tool chaining (PR #203). Central server logs (PR #149) are on
there too. Off until set up: brand kit (PR #199). Other parts of v1.2.0-rc.3 need no switch: richer Word and
PowerPoint files with real Word tables (PR #195), editable diagrams (PR #206),
charts shown in the answer (PR #196), web search settings (PR #205), the tool
catalogue (PR #207) and the count of requests the agent could not do
(PR #193). The parts that need the app come with the 1.2.0-rc.3 test app.

### Not released yet

Open pull requests, not in any release: company skills (PR #129), skill
proposals (PR #209), Arabic answers and search (PR #127), code tasks
(PR #197), sandbox 1.4.0 (PR #202), the file check (PR #204), sub-agents
(PR #208) and a sandbox test fix (PR #234).

### Off in company apps

| Capability | Why off | Page |
|---|---|---|
| Voice (dictation, spoken commands, read aloud) | Company switch, off for GOFSCO at their request | [voice](../features/voice.md) |
| Daily brief | Company switch, off for GOFSCO | [daily-brief](../features/daily-brief.md) |
| Meetings | Off in every company app | [meetings](../features/meetings.md) |
| QuickDot (MagicDot) | Off in every company app | [quickdot](../features/quickdot.md) |
| Assistant actions (typing, editing and clicking in apps) | Never released; Mac only today. Windows is issue #26 | [assistant-actions](../features/assistant-actions.md) |

The personal "AI model" tab and the AI Apps section are also hidden in
company apps: the company, not the person, picks the model.

## How it is built, in plain words

| Part | What it is |
|---|---|
| Desktop app | An Electron app for Windows and Mac. Each client's app is a build of it with the client's name, logo and server. Sami builds, signs and publishes it |
| API server | A Node.js server. The app talks only to it. It holds accounts, chats, memory, files and the AI calls |
| License Manager | Our admin tool that issues and checks client licences |
| Client folders | `clients/<name>`: one folder per client with its brand and settings |
| On-prem install kit | `infra/onprem` and the `qm-onprem` command: installs and updates the stack on a client's server and sets switches |

### The on-prem stack (GOFSCO)

All of these run in Docker on the client's own server:

| Service | Job |
|---|---|
| API | The server above |
| PostgreSQL with pgvector | Accounts, chats, memory, notes, usage |
| Redis | Short-lived data: attachments carried into later messages, limits, locks |
| GoTrue | Sign-in |
| Caddy | HTTPS. Its certificate is self-signed and pinned in the app |
| TEI | Embeddings (the numbers used to search memory), with a local model |
| Netdata, Dozzle | Server health and live container logs |
| Sandbox | Runs analysis code with no network, under gVisor (sandbox 1.2.4) |

The GOFSCO server has 32 CPU cores, 256 GB of memory and no GPU.

### AI providers

- The company brings its own AI key. GOFSCO uses an Anthropic key.
- Chat uses Claude Sonnet 5.5 (Opus 5.5 for long work). Tool steps and
  background jobs (memory notes, summaries, titles) use Claude Haiku 5.5.
- Web search uses Anthropic's web search tool.
- The server code can talk to Anthropic, OpenAI and OpenRouter only. It cannot
  yet talk to a model running on the client's own server.

### What stays on the client's server, and what leaves it

| Stays on the server | Leaves the server |
|---|---|
| Accounts and sign-in | The text of each chat request (question, screen text when allowed, attachment text, recalled memory) goes to the company's AI provider |
| Chat history and memory store | Memory writing (notes, summaries, titles) goes to the company's AI provider |
| Embeddings, memory search and the company library | Web search queries go to the provider's search tool |
| Notes, snippets, reminders, tasks | Pages the person links to are fetched from the internet |
| Files the agent makes | Licence check-in to the License Manager |
| Analysis code and data | App updates come from the company's update feed |
| Server logs | Desktop analytics, only if the build includes a key (to confirm) |

Desktop logs stay on each PC until central logging (#6) is built.

## Delivery models

| | On-prem | Cloud |
|---|---|---|
| Where the server runs | The client's own server | A server we run for one client |
| Who runs it | The client's operator or IT, with `qm-onprem` | To be agreed with Sami |
| Data at rest | On the client's premises | In our hosting, one server per client |
| Client today | GOFSCO | MODHS (on hold) |
| Notes | One server for test and live at GOFSCO; changes are tested there with care | Needs deploy secrets (#7) before it can start |

## Requirements

| # | Requirement | Must / should / could | Acceptance check |
|---|---|---|---|
| 1 | Company data stays on the client's server, except the text sent to the company's chosen AI provider | Must | Review of every outside call lists only the provider, licence check, update feed and linked pages; nothing else leaves |
| 2 | The company uses its own AI key; the vendor's key is never used for company data | Must | Every AI call on a company account shows "company key" in the server log; a company with no key gets a clear error, not a silent fallback |
| 3 | Agent tools run on our server and work with any model the company sets (model-neutral harness). Provider-run tools are only a fallback | Must | Each new tool uses plain function tools; a test runs it through each supported route |
| 4 | Each whole feature can be turned on or off per company, and the server enforces it | Must | With a switch off, the server refuses the feature with a plain message and the app hides it |
| 5 | Each person's chats, memory, notes and files are private to that person | Must | Every read and write filters by person; a test with two people shows no crossover |
| 6 | Fail closed: if a check, a provider or a service fails, the feature stops with a clear message; it never falls back to a weaker or outside path | Must | Tests for each failure path (no key, provider down, sandbox cleanup failed) show a refusal or a queue, never an outside call |
| 7 | Analysis code runs only in the sandbox: no network, no secrets, strict limits, each job isolated | Must | Sandbox tests in CI pass; independent security review passes |
| 8 | Admins can see what each feature costs | Should | Usage page matches the provider's bill within 10 percent (the usage ledger, #75, prices cache rates, long prompts and web search fees that the meter misses) |
| 9 | Every release passes the standard desktop test round before it goes live | Must | Run results stored; every A to F test is PASS or PARTIAL and every change test is PASS |
| 10 | Every problem has one GitHub issue; each PR and changelog entry links to it | Must | Each merged PR names its issue |
| 11 | Logs from the server and every desktop app can be searched in one place on the client's server | Should | An admin-side search finds one user action across app, proxy and API (#6) |
| 12 | A company can connect its own data systems read only, with each person signed in as themselves | Should | An MCP source set to "each person signs in" shows only the data that person may see |
| 13 | Memory writing runs on a local model on the client's server | Should | With the provider unreachable, memory notes are still written; no memory text leaves the server |
| 14 | When a person leaves the company, their company memory can be removed | Should | Removing a member removes or hands over their memory, by company setting |
| 15 | The app works in Arabic as well as English | Could | Arabic questions find Arabic memory by keyword and by meaning |
| 16 | The agent can act on the person's Windows PC (type, edit, click), with confirmation before anything risky | Could | Windows test of each action with the safety stops (#26) |

## Out of scope

- Personal choice of AI model in company apps. The company picks.
- Meetings, QuickDot and AI Apps in company apps.
- Speech features for GOFSCO while their voice switch is off.
- Per-person or per-role visibility of company MCP tools. Today every member
  of a company sees the same tools.
- A staging server for GOFSCO.
- Running the main chat model on the client's server (only background jobs
  are planned for a local model).

## Success measures

| Measure | Target |
|---|---|
| Desktop test round on each release | Every A to F test PASS or PARTIAL; no FAIL |
| Outside calls with company data | Only to the company's own provider; zero on the vendor key |
| Answer time for a normal chat question | Under 60 seconds; under 120 for files and web search |
| Memory notes written | Every exchange that should make a note does, also when the provider is down (after the local model) |
| Cost shown to admins | Within 10 percent of the provider's bill |
| Open problems | Each one has an issue; fixed server problems retested before close |
| Adoption at GOFSCO | More than one user once a v1.2.0 release is live |

## Risks and open questions

| Risk or question | Notes |
|---|---|
| One server for test and live at GOFSCO | Every install is a live change. Mitigation: test workflow, small installs, health checks |
| Memory stops silently when the provider is down | No retry, no alert. Fixed by the local model and a retry queue |
| Remembered text can steer later answers | Text on screen can become a lasting preference. Quality fixes planned |
| Model-written code on the client's server | Sandbox under gVisor, memory and processes held by the kernel (sandbox 1.2.4); three security reviews done; the third review's fixes are in v1.2.0-rc.3 |
| Desktop analytics | It is not known whether the build sends analytics, and where. To confirm with Sami |
| Desktop logs stay on the PC | Problems are hard to trace until #6 is built |
| Desktop builds depend on one person | Sami builds and signs; delays block releases |
| Local model speed | CPU only, no GPU. A speed test decides the model size |
| Open: which desktop version goes live first | 1.2.0-rc.2 is the test build tested so far; the 1.2.0-rc.3 test app is built and waits to be installed and tested |

## Roadmap

| When | Item | Brief or issue |
|---|---|---|
| Now | Data analysis sandbox: retest on GOFSCO with sandbox 1.2.4 after the third security review's fixes (v1.2.0-rc.3) | [brief](../briefs/2026-12-04-data-analysis-sandbox.md), #23, #88 |
| Now | Company skills, Arabic (open pull requests) | PR #129, PR #127 |
| Now | Local model for memory writing, with queue and retry | [brief](../briefs/2026-12-04-local-memory-model.md) |
| Now | Standard desktop test workflow for every release | [brief](../briefs/2026-12-04-desktop-test-workflow.md) |
| Next | Assistant actions on Windows | #26 |
| Next | Central logging on the client's server: phase 1 (server logs) released in v1.2.0-rc.3, on at GOFSCO since 2026-12-09; desktop logs to follow | #6, PR #149 |
| Next | A v1.2.0 desktop release to live at GOFSCO, after a passing test round | #20, #40 |
| Later | Data analysis part 2: Drive, OneDrive, SharePoint and MCP data | #23 |
| Later | Memory per company, leaver clean-up, quality fixes, cost meter fix | memory brief |
| Later | Supporting services for every on-prem server | #9 |
| Later | Other Claude platforms and current Claude handling | #11, #21 |
| Later | MODHS cloud delivery | #7 |
| Later | Per-person or per-role tool visibility | none yet |

## Related

- Briefs: `../briefs/`
- Issues: #4, #6, #9, #11, #12, #20, #21, #23, #24, #25, #26, #40
- Pull requests: #39 (sandbox part 1), #41 (sandbox isolation), #42 (web search on the company key), #104 (sandbox 1.2.2), #124 (prompt library), #125 (data source limits), #128 and #130 (company library)
- Release notes: `CHANGELOG.md`, v1.2.0-rc.1, v1.2.0-rc.2 and v1.2.0-rc.3
- Earlier QuickMind material: `docs/BRD.md`, `docs/SRS.md` (background only, not reviewed for this product)
