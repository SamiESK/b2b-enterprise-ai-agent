# Assistant actions

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
Assistant actions let the agent work in the user's other apps for them: open
an app, type, paste and send a message, step by step, asking the user when
unsure.

## Who uses it and when
Not released. Only developers can run it, on test builds.

## How it works (in plain words)
- The user would ask for a task. The app sends what is on screen to the
  server, the server asks the AI for the next step, and the app carries it
  out with the keyboard and mouse. The user can answer questions, confirm or
  stop at any time.
- The current code works on Mac only (through AppleScript).
- Outside services: the AI provider.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | Always | Not released in any app. The server also refuses the requests unless it is set to allow them. |
| MODHS | On hold | | |

## Limits and known issues
- Windows support is not built yet and needs Sami (#26).
- Letting an AI control a PC needs careful limits and a company decision
  before release.

## Related
- #26
- [Strip and pill](strip-and-pill.md), [Company switches](company-switches.md)
