# Daily brief

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
A short card on the Home screen, and an optional morning notification, that
sums up a day's work: meetings, dictations, chats and open action items, with
a one-line headline.

## Who uses it and when
Users who want a quick look back at their day. It is a company switch.

## How it works (in plain words)
- When the user opens Home, the app asks the server for the brief of a day.
- The server counts that day's meetings, dictations and chats, collects
  action items from meetings, and asks the AI for a one-sentence headline.
  The brief is saved so it is built once per day.
- The user can expand it, hide it until tomorrow, or open a meeting from it.
- Outside services: the AI provider, for the headline.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | 2026-12-03 | Switched off with `qm-onprem feature` (#12). |
| MODHS | On hold | | |

## Limits and known issues
- Most of its content comes from meetings and dictation, which are off in
  GOFSCO's app. With chats only, it would add little.

## Related
- #12, PR #15, PR #18
- [Company switches](company-switches.md), [Meetings](meetings.md), [Voice](voice.md)
