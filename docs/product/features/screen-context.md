# Screen context

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
The agent can see what the user is looking at, so they can ask "what does
this mean?" or "reply to this" without copying text. The user can also pin
open apps and browser tabs to a question.

## Who uses it and when
Users who want help with what is on their screen: an email, a document, a web
page. The company admin decides whether it is allowed.

## How it works (in plain words)
- The user turns on Screen Context in the + menu of the chat or strip, or
  pins up to 4 open apps or browser tabs.
- The app reads the text of the window in front (and can take a screenshot of
  it) and sends it with the question to the company's server. It does not
  send anything while the switch is off.
- The server passes it to the AI with the question. Links seen on screen may
  be read as [web pages](web-pages.md).
- Two company policies control it, set in the admin console: "Screen context"
  (default off) and "Open apps and tabs in the + menu" (default on). Each can
  be on, on and locked, off, or off and locked. When not locked, each user can
  change their own setting.
- Screen text is not stored as such, but it can feed the memory notes taken
  after a chat (see [Memory](memory.md)).
- Outside services: the AI provider used for chat.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Server default | Before 2026-12-03 | No company policy has been saved (checked 2026-12-04), so the server default applies. An admin can change it in the admin console. |
| MODHS | On hold | | |

## Limits and known issues
- Screen text can end up in memory notes. The memory review asks that screen
  text is not turned into permanent preferences. Not done yet.
- On a Mac the user must grant screen recording and accessibility
  permissions first.

## Related
- [Admin console](admin-console.md) (Policies), [Strip and pill](strip-and-pill.md),
  [Memory](memory.md)
