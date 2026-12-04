# Scheduled tasks

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: draft

## What it does
A scheduled task is a question the agent runs by itself on a schedule, for
example "every weekday at 8:00, find news about our competitors". The result
waits for the user in the app.

## Who uses it and when
Users who want the same research or check done daily or weekly without
asking each time.

## How it works (in plain words)
- The user creates a task in the Tasks view (prompt, name, daily, weekdays
  or weekly, and a time), or asks for one in chat.
- The task is kept in the server's database. The server checks every minute
  for due tasks and runs them itself, even when the user's PC is off. The run
  may use web search.
- The result is stored on the server and delivered to the app the next time
  it is open. The user can run a task now, pause, resume or stop it.
- Outside services: the AI provider and its web search, on the company key.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | Before 2026-12-03 | |
| MODHS | On hold | | |

## Limits and known issues
- Up to 25 active tasks per user (company plan). "Run now" up to 3 times a
  day per task.
- A task pauses itself after 3 failed runs in a row.
- Run history is kept for 90 days.
- Prompt between 8 and 1,000 characters. Times follow the user's time zone.
- Runs use the company's AI key and count towards its budget.

## Related
- [Reminders](reminders.md), [Web search](web-search.md)
