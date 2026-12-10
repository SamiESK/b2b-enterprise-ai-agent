# Feature index

Last updated: 2026-12-10 05:45 UTC
Maintained by: EWP
Status: draft

All features of the enterprise AI agent, with their status for GOFSCO. MODHS
is on hold, so every feature is "on hold" for MODHS. Each page has the
details, limits and links to GitHub issues.

The current release candidate is v1.2.0-rc.3 (2026-12-09, after
v1.2.0-rc.2 on 2026-12-05); see `CHANGELOG.md`. The GOFSCO server runs
v1.2.0-rc.3 since 2026-12-09. GOFSCO's test app 1.2.0-rc.3 is built but not
installed yet; the app tested so far is 1.2.0-rc.2.

| Feature | What it does | GOFSCO |
|---|---|---|
| [Sign-in and accounts](sign-in-and-accounts.md) | Sign in with a work email and an emailed code; roles and invites | On (email code; Microsoft sign-in not set up) |
| [Admin console](admin-console.md) | Admins manage people, AI keys and models, data sources, policies and usage; a view-only admin web page on the server | On for admins; admin web page: all four sections on |
| [Chat and history](chat-and-history.md) | Ask questions, get answers, keep and reopen past chats | On |
| [Strip and pill](strip-and-pill.md) | A floating bar and compact chat panel over other apps | On (typing only) |
| [Screen context](screen-context.md) | The agent sees the window in front, and pinned apps and tabs | Set by company policy |
| [Files](files.md) | Read attached files; make PDF, Word, Excel, CSV, Markdown and PowerPoint | On |
| [Web search](web-search.md) | Search the internet and show source links | On |
| [Web pages](web-pages.md) | Read a web page from a link the user gives | On |
| [Memory](memory.md) | Remember facts and preferences from chats | On |
| [Dictionary](dictionary.md) | Personal word list for speech to text | Stored, not used (voice off) |
| [Notes](notes.md) | Write and keep notes; the agent can make and rewrite them | On |
| [Snippets](snippets.md) | Spoken phrases that expand to longer text | Stored, not used (voice off) |
| [Reminders](reminders.md) | Reminders set in chat, shown as notifications | On |
| [Scheduled tasks](scheduled-tasks.md) | Questions the server runs by itself on a schedule | On |
| [Integrations](integrations.md) | Google and Microsoft 365 mail, calendar and files | On in code; none connected |
| [MCP data sources](mcp-data-sources.md) | Company systems connected through MCP | On in code; none connected |
| [Import chats](import-chats.md) | Bring in chats from ChatGPT, Claude or Gemini | On |
| [Settings](settings.md) | Each user's shortcuts, look, connections and data | On |
| [Updates](updates.md) | The app updates itself from the company's own feed | Only if the company feed is enabled |
| [Analytics](analytics.md) | Usage counts sent to PostHog, without user text | Unknown, to confirm |
| [Voice](voice.md) | Dictation, spoken questions and read aloud | Off since 2026-12-03 |
| [Meetings](meetings.md) | Record, transcribe and summarise meetings | Off (always in company apps) |
| [Daily brief](daily-brief.md) | A short summary of the day on Home | Off since 2026-12-03 |
| [QuickDot](quickdot.md) | A dot by highlighted text that runs a prompt on it | Off (always in company apps) |
| [Assistant actions](assistant-actions.md) | The agent works in other apps for the user | Off (not released) |
| [Data analysis](data-analysis.md) | Calculations and charts in a sandbox on the server | On (released in v1.2.0-rc.1; third security review done, its fixes released in v1.2.0-rc.3 with sandbox 1.2.4) |
| [Prompt library](prompt-library.md) | Starter prompts the company publishes for its people | On (released in v1.2.0-rc.1; server only, app screens later) |
| [Company library](company-library.md) | Company documents indexed on the server and cited in answers | On (released in v1.2.0-rc.1; no documents yet) |
| Tool chaining, in [Data analysis](data-analysis.md) | Calculate and chart looked-up data in one answer | On (released in v1.2.0-rc.3, on since 2026-12-09, switch, #184) |
| [Long tasks](long-tasks.md) | Data source jobs that take minutes run in the background; the answer is added to the chat | On (released in v1.2.0-rc.3, on since 2026-12-09, switch, #123) |
| [Canvas](canvas.md) | A document beside the chat that the person and the agent change in place, with versions | On on the server (released in v1.2.0-rc.3, on since 2026-12-09, switch, step 1 of #185); the app part waits for the 1.2.0-rc.3 test app |
| [Brand kit](brand-kit.md) | The company's logo, colours, fonts and footer line in every file the agent makes | No kit set (released in v1.2.0-rc.3, server only, #169) |
| [Company switches](company-switches.md) | Turn whole features on or off for one company | In use |
| [Server logs](server-logs.md) | Every server log in one place on the server, kept 30 days, searchable by the operator | On (released in v1.2.0-rc.3, on since 2026-12-09, server only, #6) |

## New in v1.2.0-rc.3

Released in v1.2.0-rc.3 (2026-12-09) and on the GOFSCO server; the switches for long
tasks, canvas, web files and tool chaining are on there since 2026-12-09: [long tasks](long-tasks.md) and long calculations (#123, #167),
[canvas](canvas.md) (#185), [brand kit](brand-kit.md) (#169), richer file
layouts and real Word tables (#170, #154), editable diagrams (#173), pictures
and charts in the answer (#175), web files (#183), web search settings (#176),
tool chaining (#184), the tool catalogue (#188), the count of requests the
agent could not do (#186), [server logs](server-logs.md) (#6) and sandbox
fixes with sandbox 1.2.4 (#166, #230). The parts that need the app come with
the 1.2.0-rc.3 test app, which is built but not installed yet.

## Not released yet

Open pull requests into `dev`, not released: company skills (#122, PR #129),
Arabic answers and search (#120, PR #127), code tasks (#182, PR #197),
sandbox 1.4.0 (PR #202), the file check (#171, PR #204), sub-agents (#189,
PR #208), skill proposals (#187, PR #209) and a sandbox test fix (#233,
PR #234).

Template for new pages: [README.md](README.md).
