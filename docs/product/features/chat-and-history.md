# Chat and history

Last updated: 2026-12-07 18:36 UTC
Maintained by: EWP
Status: draft

## What it does
Users ask the agent questions in plain language and get written answers. They
can attach files, add what is on their screen, and continue earlier chats.
Past chats are kept so users can search, reopen or delete them.

## Who uses it and when
Every user, many times a day: for drafting, questions, summaries and
working with files.

## How it works (in plain words)
- The user types in the Chats view of the main window, or in the floating
  [strip](strip-and-pill.md). They can stop an answer, ask again, copy it,
  continue a cut-off answer and open source links.
- The app sends the question, any attachments and any screen context to the
  company's server.
- The server adds what it knows about the user (memory, notes, rules), picks
  the model, and streams the answer back. It may use tools on the way: web
  search, reading a web link, the company's data sources, or Google or
  Microsoft 365 if connected.
- Some answers end with an action card, for example "send this email" or
  "create this event". Nothing is sent until the user confirms.
- Pictures made for an answer, such as charts from
  [data analysis](data-analysis.md), are shown under the answer text with
  Save and Copy, and open larger on a click. Photos found by image search
  look as they did before, in their own grid above the answer.
- The chat keeps a small record of each picture with the answer (its id,
  name, type and size). When the chat is reopened the app fetches the
  pictures again by id.
- Chats are kept in the server's database. The app also keeps a local copy
  of recent history and merges the two.
- Outside services: the AI provider on the company's key. For GOFSCO this is
  Anthropic: Claude Sonnet 5.5 for chat, Claude Opus 5.5 for long work and
  Claude Haiku 5.5 for tool steps and titles.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | Claude 5.5 models since 2026-12-03. |
| MODHS | On hold | | |

## Limits and known issues
- No local chat model yet. The server can only talk to Anthropic, OpenAI and
  OpenRouter.
- Images attached to a chat are kept when a new chat starts (fixed in PR #42).
- A picture can be fetched for 24 hours. After that, or after the user
  clears their chats, a reopened chat shows a placeholder in its place. If
  the server cannot be reached the placeholder says so and offers
  "Try again".
- The app has one colour theme and no right-to-left layout today. The
  picture styles use the theme's colours and do not name a side, so they
  follow when those are added.
- Desktop logs stay on the PC; there is no central log yet (#6).

## Related
- [Files](files.md), [Web search](web-search.md), [Web pages](web-pages.md),
  [Memory](memory.md), [Screen context](screen-context.md),
  [Import chats](import-chats.md)
- #11, #21, PR #19, PR #22, PR #42, #175
