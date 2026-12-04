# Reminders

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
Users ask the agent to remind them of something at a time ("remind me at 3pm
to call the supplier"). At that time the app shows a notification.

## Who uses it and when
Any user who wants a nudge later in the day or on another day.

## How it works (in plain words)
- The user asks in chat. The agent creates the reminder and shows a card
  with an undo button.
- The reminder is kept in the server's database.
- The app asks the server for due reminders every 30 seconds (less often
  when there is nothing due) and shows a system notification. Reminders also
  appear under the bell in the main window, where they can be read, dismissed
  or archived.
- Outside services: none. Notifications are shown by Windows or macOS.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | |
| MODHS | On hold | | |

## Limits and known issues
- The app must be running and signed in to show a reminder. A reminder due
  while the PC is off shows when the app next starts.
- No reminders by email or on a phone.

## Related
- [Scheduled tasks](scheduled-tasks.md), [Chat and history](chat-and-history.md)
