# Import chats

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
Users can bring in their past chats from ChatGPT, Claude or Gemini. They can
read and continue those chats in the agent, and the agent learns from them.

## Who uses it and when
New users who already have useful history in another AI app, usually once,
when they start.

## How it works (in plain words)
- The user exports their data from the other app, then opens Settings,
  Import Chats, and picks the export file (ChatGPT, Claude, Gemini or a
  custom file).
- The app reads the file on the PC and sends the chats to the company's
  server, which keeps them with the user's other chats.
- The server then takes [memory](memory.md) notes from the imported chats.
- The user can continue an imported chat, delete one or clear all.
- Outside services: the AI provider, for the memory notes.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | |
| MODHS | On hold | | |

## Limits and known issues
- Imported chats may hold personal or outside-company text. They are kept on
  the company server and can feed memory.
- Memory known issues apply (see [Memory](memory.md)).
- Older guide: `docs/IMPORT_CHATS.md` (written for QuickMind, not yet reviewed).

## Related
- [Memory](memory.md), [Chat and history](chat-and-history.md)
