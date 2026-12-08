# Feature index

Last updated: 2026-12-08 19:46 UTC
Maintained by: EWP
Status: draft

All features of the enterprise AI agent, with their status for GOFSCO. MODHS
is on hold, so every feature is "on hold" for MODHS. Each page has the
details, limits and links to GitHub issues.

| Feature | What it does | GOFSCO |
|---|---|---|
| [Sign-in and accounts](sign-in-and-accounts.md) | Sign in with a work email and an emailed code; roles and invites | On (email code; Microsoft sign-in not set up) |
| [Admin console](admin-console.md) | Admins manage people, AI keys and models, data sources, policies and usage | On for admins |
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
| [Data analysis](data-analysis.md) | Calculations and charts in a sandbox on the server | Off (being built, #23) |
| Tool chaining, in [Data analysis](data-analysis.md) | Calculate and chart looked-up data in one answer | Off (switch, being built, #184) |
| [Prompt library](prompt-library.md) | Starter prompts the company publishes for its people | Off (switch, server only) |
| [Company skills](company-skills.md) | The company's own task instructions and Word, Excel and PowerPoint templates | Off (switch, server only) |
| [Skill proposals](skill-proposals.md) | Programs that solved a request, kept for an admin to approve as skills | Off (switch, server only) |
| [Company library](company-library.md) | Company documents indexed on the server and cited in answers | Off (being built, #121) |
| [Long tasks](long-tasks.md) | Data source jobs that take minutes run in the background; the answer is added to the chat | Off (switch off by default, #123) |
| [Canvas](canvas.md) | A document beside the chat that the person and the agent change in place, with versions | Off (switch, step 1 of #185) |
| [Brand kit](brand-kit.md) | The company's logo, colours, fonts and footer line in every file the agent makes | No kit set (server only) |
| [Company switches](company-switches.md) | Turn whole features on or off for one company | In use |
| [Server logs](server-logs.md) | Every server log in one place on the server, kept 30 days, searchable by the operator | Off (switch, server only, #6) |

Template for new pages: [README.md](README.md).
