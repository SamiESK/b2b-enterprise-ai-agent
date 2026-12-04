# BRD: Enterprise AI agent

Last updated: 2026-12-04 15:00 UTC
Owner: EWP
Status: draft

The business requirements for the enterprise AI agent: a white-labelled AI
assistant that organisations buy for their staff and run on their own server.
The software requirements are in the [SRS](../prd/srs.md). This document
replaces QuickMind's pre-fork BRD (see the last section for what changed).

## 1. Business need

Staff in large organisations spend much of their day reading, writing and
looking things up across email, documents, internal systems and the web. Public
AI chat tools help, but organisations often cannot allow them:

- Company data would leave the organisation and sit with an outside vendor.
- The organisation cannot choose or control the AI provider, its key or its cost.
- There is no admin control over who uses it, what it can see, or what it costs.
- The tool carries another company's brand, not the organisation's own.

The enterprise AI agent answers this need. It is a desktop assistant that sits
beside the staff member's work, can see their screen when allowed, reads their
files and company data sources, and answers in place. It runs on the
organisation's own server, uses the organisation's own AI key, and carries the
organisation's name and logo.

## 2. Product in one paragraph

A desktop app (Windows first, Mac also built) that each staff member signs in
to with their work email. It offers chat with history, a small always-available
strip and pill, screen context, file reading and file creation (PDF, Word,
Excel, CSV, PowerPoint), web search and web page reading, memory across
sessions, notes, snippets, reminders, scheduled tasks, and connections to
Google, Microsoft 365 and the company's own data sources through MCP. Company
admins manage people, AI keys and models, budgets, policies and data sources in
an admin console inside the app. Everything is stored on the organisation's
server.

## 3. Target customers and buyers

| Group | Who | What they want |
|---|---|---|
| Target customers | Medium and large organisations with sensitive data: government bodies, health services, regulated companies | An AI assistant their security and data rules allow |
| Buyer | The organisation's IT or digital leadership | Control, data residency, predictable cost, their own brand |
| Approver | Security, data protection and IT operations teams | Data stays inside; clear list of outside contacts; audit trail |
| Users | Office staff: managers, analysts, administrators, clinicians in office roles | Faster reading, writing, looking up and reporting |

Current clients:

| Client | Delivery | State on 2026-12-04 |
|---|---|---|
| GOFSCO | On-prem: the client's own server, one server for test and live | Server running and licensed; Windows test app v1.1.0 in retest; owner is the only user |
| MODHS | Cloud: a server we run for the client | On hold |

## 4. Value

| For | Value |
|---|---|
| Staff | AI help in the flow of work: no copying into a separate website; answers that use their files, screen and company data |
| Organisation | Company data stays on its own server; it owns the AI key and sees the cost; its own brand |
| Admins | One console for people, AI keys and models, budget alerts, policies, data sources and an activity log |
| IT / operator | A single install kit (`qm-onprem`), a health check, monitoring, and updates by version |
| EWP | A repeatable product sold per organisation under licence |

## 5. Scope

### In scope

- The desktop app (white-labelled build per client), Windows first, Mac also built.
- The API server and its on-prem stack (database, sign-in, HTTPS, embeddings,
  monitoring, Redis, the analysis sandbox).
- The License Manager (EWP staff page) and the on-prem licence check.
- Company admin console: people and invites, AI models and keys, budget,
  policies, data sources, activity.
- Company switches set by EWP per company (voice, daily brief, data analysis).
- The features listed as "on" for GOFSCO in the [SRS](../prd/srs.md), and the
  data analysis sandbox now being built (issue #23).

### Out of scope (for now)

- Consumer plans, subscriptions, credits, top-ups and in-app billing. The
  licence is invoiced outside the app.
- A personal AI key per staff member, and a personal model picker.
- Exposing the agent to other AI apps (the "AI Apps" connector).
- Meetings capture, QuickDot (MagicDot), assistant actions on the PC, and the
  personal AI model tab: off in all company apps.
- Mobile apps.
- Per-user or per-role visibility of company data source tools (all members see
  the same tools today).

## 6. Business requirements

Priority: Must, Should, Could.

| # | Requirement | Priority | How we know it is met |
|---|---|---|---|
| BR-01 | Company data (chats, memory, files, notes, settings) is stored only on the client's server | Must | Database, files and embeddings run in the client's stack; no content table outside it; data handling page lists every outside contact |
| BR-02 | The AI runs on the client's own AI key; the vendor key is never used for a company's people | Must | Admin console shows the company key; with no company key, AI requests fail closed. Not met yet: a vendor key is still set on the GOFSCO server and used silently (see Risks) |
| BR-03 | The product is model-neutral: it works with any supported provider the client chooses, and new harness features run on the client's server | Must | Anthropic, OpenAI and OpenRouter keys accepted; tools run as standard function tools on the server; provider-only tools are a fallback only |
| BR-04 | Every person proves a work email before they get in, and only members of the company can use its app | Must | Email code sign-in; non-members refused; removed members lose access on the next request |
| BR-05 | The app carries the client's name and logo and names no vendor or model | Must | Client build shows client name and logo in windows, installer and OS prompts; no model names in the UI |
| BR-06 | Company admins manage people, roles, invites and email-domain join | Must | Admin console People & invites works for an admin; non-admins do not see it |
| BR-07 | Company admins add, check and remove the company AI key, choose models per task, and set a monthly budget with alerts | Must | Admin console AI models & keys; budget emails at 50, 80 or 100% |
| BR-08 | Company admins set policies for screen context and listing open apps, and can lock them | Must | Admin console Policies; locked settings cannot be changed by staff |
| BR-09 | EWP can switch features on or off per company (voice, daily brief, data analysis) | Must | `qm-onprem feature` changes the switch; the app hides the feature; admins see it read-only |
| BR-10 | The on-prem server serves only while its licence is valid; seats are enforced | Must | Hourly signed check-in; 7 days grace offline; paused licence blocks every request; invites stop at the seat count |
| BR-11 | Staff can chat with the agent, keep and search history, and continue long answers | Must | Chat and history feature pages; retest suite passes |
| BR-12 | Staff can attach files and get new files back (PDF, Word, Excel, CSV, Markdown, PowerPoint with editable charts) | Must | Files feature page; retest suite |
| BR-13 | The agent can search the web and read links the user gave, with sources shown | Must | Web search and web pages feature pages; source links appear in answers |
| BR-14 | The agent remembers useful facts across sessions, and staff can see, edit and delete them | Must | Memory page shows, edits and forgets items |
| BR-15 | The agent can read company data sources through MCP, set up by the admin | Should | Admin adds a source; tools appear; answers cite the source |
| BR-16 | The agent can read Google and Microsoft 365 data a person connects, and propose actions that the person confirms | Should | Integrations feature page; action cards need a click before anything is sent |
| BR-17 | The agent can calculate and chart from attached data in an isolated sandbox on the client's server | Should | Sandbox installed under gVisor, no network; analysis answers with charts; switch on per company (issue #23) |
| BR-18 | Notes, snippets, reminders and scheduled tasks are available to each person | Should | Feature pages; retest suite |
| BR-19 | Admins see an activity log (who, when, cost; no prompt or answer text) and can export it | Should | Admin Activity view and CSV export |
| BR-20 | The client's operator installs and updates the server by version, with a health check and monitoring | Must | `qm-onprem update <version>`; health endpoint shows version, database and licence; monitoring dashboards run |
| BR-21 | Staff apps update only to versions promoted for that client | Must | Client update feed only when enabled; a version reaches live only after its test stage |
| BR-22 | Untrusted content (web pages, emails, files, data sources) never gives the agent instructions | Must | Fenced as untrusted in prompts; security reviews; known memory gap tracked |
| BR-23 | Outside contacts are known and listed per client | Must | A data handling page per delivery model lists each service, what it gets and when |
| BR-24 | Desktop logs and server logs can be collected centrally for support | Should | Central logging (issue #6); today desktop logs stay on the PC |
| BR-25 | Memory belongs to the company: admin on/off switch and clean-up when a person leaves | Should | Owner decision 2026-12-04; not started |

## 7. Business rules

Kept from the QuickMind BRD where they still apply, updated for companies.

- **R-1 Sign-in required.** Every feature needs a signed-in member of the company.
- **R-2 Per-user isolation inside a company.** Each person's chats, memory,
  notes and files are theirs; every query is scoped to the user.
- **R-3 Metering.** Every AI request is metered (tokens and estimated cost) per
  person and per company; company budgets use these numbers.
- **R-4 Secrets never ship in the client.** The app talks only to the client's
  server; AI keys live on the server, encrypted.
- **R-5 Integration tokens are encrypted at rest** (AES-256-GCM).
- **R-6 Signed distribution.** Windows apps are code-signed; Mac apps use a
  hardened runtime. Sami's team builds and signs each client app.
- **R-7 No made-up context.** If the agent could not read the screen, a file or
  a page, it says so and does not invent it.
- **R-8 Actions need a click.** Sending email, changing a calendar or calling a
  data source tool that writes needs the person to confirm.
- **R-9 Fail closed.** Licence, cost and sign-in checks refuse when they cannot
  decide.

## 8. Constraints

| Area | Constraint |
|---|---|
| Data | Company data stays on the client's server. Any outside contact must be known, listed and agreed |
| AI provider | Model-neutral. The client's own AI key. The vendor key is not used for company people. Code today supports Anthropic, OpenAI and OpenRouter at fixed addresses; a local model needs an OpenAI-compatible endpoint (planned) |
| Hosting | On-prem: the client's server, often with no public address, reached over VPN; self-signed certificate pinned in the app. Cloud: a server EWP runs per client |
| Hardware | GOFSCO: 32 CPU cores, 256 GB RAM, no GPU. Local models must run on CPU |
| Security | Fail closed on licence, cost and sign-in; untrusted content stays untrusted; sandbox code runs isolated with no network |
| Licensing | Signed on-prem licence with seats, hourly check-in, 7 days grace, remote pause |
| White label | Client name and logo; no vendor name, no model names; licence invoiced outside the app |
| Desktop | Windows first (GOFSCO staff use Windows); Mac built from the same code |
| Release | One `dev` branch; a client gets only a version promoted through its test stage; GOFSCO has one server for test and live, no staging |
| Team | EWP writes and installs server changes; Sami's team reviews, builds and signs the desktop app; requests to Sami go through GitHub issues |

## 9. Stakeholders

| Stakeholder | Role | Interest |
|---|---|---|
| Client staff | Daily users | Fast, correct help inside their work; privacy |
| Client admins | Manage their company in the admin console | People, keys, models, budget, policies, data sources, activity |
| Client operator / IT | Runs the server and network | Install, update, health, monitoring, backups, VPN, certificate |
| Client security / data protection | Approves use | Data residency, outside contacts, audit |
| EWP (Everyware Pro) | Product owner, delivery and support | Requirements, server work, installs, licences, client relations |
| Sami's team (sister company) | Repository owner, desktop build and signing | Code review, desktop builds, update feed, release workflow |
| AI providers (Anthropic today) | Process requests on the client's key | Terms of use under the client's account |
| Outside services | Email code delivery, licence server, web search | Each listed in the SRS interfaces section |

## 10. Commercial model

What the repository states, nothing more:

- Each client gets a licence from the License Manager: a key, a number of seats
  and an end date. On-prem licences are signed and checked hourly.
- The licence is invoiced outside the app. Company people see no plans,
  subscriptions, credits or upgrade prompts.
- The client pays its AI provider directly through its own key. The admin sets
  a monthly budget and gets email alerts.
- Internal safety ceilings exist in code for the enterprise plan (fair-use
  request counts, daily and monthly cost caps, 25 scheduled tasks per person).
- Prices are not set in the repository. `docs/COSTS-AND-PLANS.md` is QuickMind's
  consumer pricing and does not apply.

## 11. Success measures

| Area | Measure |
|---|---|
| Adoption | Share of licensed seats active each week |
| Value | Chats per active person per week; files created; data source answers |
| Quality | Retest suite pass rate per release (first run DT-20261204-1: 12 pass, 3 partial, 3 fail) |
| Reliability | Server health uptime; failed AI requests; memory extraction failures |
| Cost | AI cost per active person per month, against the company budget |
| Trust | No unlisted outside contact; security review findings closed before switch-on |

## 12. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Vendor OpenRouter key on the GOFSCO server is used silently if the company has no key | Company data leaves under the vendor account | Owner decided 2026-12-04 to remove it and fail closed; not done yet |
| Memory writing calls the outside AI provider; it stops silently if the provider is down | Data leaves for memory; gaps in memory | Move to a local model on the server; queue and retry; never fall back outside (owner decision, not started) |
| Cost meter misses cache rates, long Haiku 5.5 prompts and web search fees | Budgets slightly under-count | Usage ledger (#75) prices them; the earlier "10x too low" note was wrong |
| Text on screen or in email can become a lasting memory preference | Agent steered by planted text | Memory quality fixes (owner decision) |
| Memory stays with a person who leaves the company | Company data kept outside its control | Company memory switch and leaver clean-up |
| Sign-in code emails and the licence check-in reach outside services | Data residency questions from the client | List them; consider client SMTP for codes |
| One server for test and live at GOFSCO | A bad test install affects live users | Retest suite; versions by tag; quick rollback by version |
| Desktop logs stay on the PC | Slow support | Central logging (issue #6) |
| Desktop analytics key in a client build is unknown | Usage events to an outside service | Confirm with Sami's build settings |
| Code from the model runs in the sandbox | Escape or data leak | gVisor, no network, per-job user, limits, security reviews before switch-on |
| Depends on one AI provider in practice (Anthropic) | Outage or price change | Model-neutral code; local model for background work |

## 13. Related PRDs and briefs

- [PRD: enterprise AI agent](../prd/enterprise-ai-agent.md).
- [SRS](../prd/srs.md): software requirements for the current system.
- Briefs: [data analysis sandbox](../briefs/2026-12-04-data-analysis-sandbox.md),
  [local memory model](../briefs/2026-12-04-local-memory-model.md),
  [remove the vendor key](../briefs/2026-12-04-remove-vendor-key.md),
  [Data Fabric MCP](../briefs/2026-12-04-data-fabric-mcp.md),
  [desktop test workflow](../briefs/2026-12-04-desktop-test-workflow.md).
- Feature pages in [`../features/`](../features/README.md).
- Issues: #6 central logging, #9 supporting services, #20 desktop build, #23
  data analysis sandbox, #26 Windows agent actions, #40 glass tint slider.
- ADRs: 0037 enterprise companies, licences and white label; 0040 organisation
  data sources; 0043 Microsoft 365 connector; 0046 a company's own server;
  0047 self-hosted licence and kill switch.
- Background: `docs/DATA-HANDLING.md` and `docs/SECURITY-PRACTICES.md`
  (QuickMind cloud versions, not yet reviewed for this product).

## 14. Changes from the QuickMind BRD

The old BRD (`docs/BRD.md` before 2026-12-04) described QuickMind, a personal
product for individual users. What changed:

| QuickMind BRD | This BRD |
|---|---|
| Individual knowledge workers, students | Organisations; buyers are IT and digital leaders |
| Cloud on AWS, vendor-owned AI keys | Client's own server (on-prem) or a per-client cloud server; client's own AI key |
| Plans, usage limits, subscriptions | Licence with seats, invoiced outside the app; company budget |
| QuickMind brand | Client's brand; no vendor or model names |
| Voice, dictation, meeting capture, QuickDot as core | Typing first; voice, meetings, QuickDot and assistant actions off in company apps |
| Many OAuth integrations | Google, Microsoft 365 and company MCP data sources |
| No admin controls, SSO on the roadmap | Admin console, policies, company switches, email-code sign-in (Microsoft sign-in in code) |
| Solo owner | EWP owns the product; Sami's team builds the desktop |

Kept: AI in the flow of work, signed installs, secrets only on the server,
encrypted tokens, per-user isolation, no made-up context, memory across
sessions, notes, snippets and reminders.
