# Long tasks

Last updated: 2026-12-08 12:00 UTC
Maintained by: EWP
Status: draft

## What it does
Some company data sources need minutes to answer, for example a full year's
sales export. A normal answer cannot wait that long. With long tasks on, the
server runs such a job in the background: the chat answer says the job has
started, the server waits for the data source, and when the job is done the
answer is added to the same chat and the user gets a notice.

## Who uses it and when
Users who ask a company data source for something big. Nothing changes in how
they ask: the data source itself says that its answer will take a while.

## How it works (in plain words)
- The agent calls the data source's tool as today. If the data source answers
  "this is a job" (see "For data source builders" below), the server saves a
  job and the chat answer says what was started.
- A runner on the server checks the data source every 5 to 60 seconds (the
  data source says how often). The AI model is not used while waiting.
- When the data source has the result, the server makes one AI call to write
  the answer from the result and adds it to the chat. The user gets a notice
  in the bell, as a reminder does.
- Jobs are kept in the database, not in Redis. A server restart or update
  pauses a job; it continues from where it was afterwards. A job interrupted
  three times stops and says so.
- The user can cancel a job (`POST /api/long-tasks/<id>/cancel`); the server
  also asks the data source to cancel it when the data source has a way to.
- Jobs are stopped the same way, running and waiting, when long tasks are
  turned off for the company, when the person is removed from the company,
  and when the company or the account is deleted.
- What the data source sends is treated as data, never as instructions.

## Background calculations
A data analysis calculation can also run as a long task, when both data
analysis and long tasks are on for the company. The AI that writes the
calculation chooses it when the work does not fit in one answer. Details are
in [Data analysis](data-analysis.md). In short:
- The data files go with the job and are deleted when it ends (done, failed
  or cancelled).
- It runs the same calculation loop with more runs and more time, and saves
  its progress after each run. After a restart it continues with the runs it
  has left; the runs already made stay counted.
- The answer, and a list of the chart and table files, go into the same chat;
  the files can be downloaded with `GET /api/long-tasks/<id>/files/<name>`
  for 24 hours. The task's `files` field lists them.
- Cancel stops the loop and the run in the sandbox at once.
- Deleting the chat deletes its jobs (data source jobs too), their inputs and
  their files. If a job is just saving its files when the chat is deleted,
  it removes them itself and writes nothing. Turning data analysis off for
  the company cancels its background calculations.
- The per-person and per-company counts are checked when the job is saved,
  in the same short database transaction, with locks that end with it. A
  start uses one database connection and never waits for a second one, so
  many starts at once cannot use up the connection pool. A start that waits
  more than 5 seconds for the check is refused with a plain line: the
  server was too busy to save the job.
- The task list and the pending results read only what the app shows, not
  the job's data files.

## Limits (defaults; each an environment setting on the server)
| Limit | Default | Setting |
|---|---|---|
| Jobs running on the server at once | 4 | `LONG_TASKS_AT_ONCE` |
| Jobs running per company | 3 | `LONG_TASKS_PER_COMPANY` |
| Jobs running per person | 1 | `LONG_TASKS_PER_USER` |
| Jobs waiting per person | 3 (a fourth is refused) | `LONG_TASKS_QUEUED_PER_USER` |
| Jobs waiting per company | 20 (more are refused) | `LONG_TASKS_QUEUED_PER_COMPANY` |
| Longest one check of the data source may take | 45 seconds | `LONG_TASK_POLL_TIMEOUT_MS` |
| Longest a check waits for a free data source slot | 2 seconds (then it tries at the next check) | `LONG_TASK_POLL_WAIT_MS` |
| Longest a data source job may take | 15 minutes | `LONG_TASK_DATA_JOB_MINUTES` |
| Most a job may spend on AI | $0.50 | `LONG_TASK_DATA_JOB_CAP_USD` |
| Runs of one background calculation | 10 (at most 30) | `LONG_CALC_RUNS` |
| Longest a background calculation may take | 15 minutes | `LONG_CALC_MINUTES` |
| Most a background calculation may spend on AI | $1.00 | `LONG_CALC_CAP_USD` |
| Background calculations per person (running or waiting) | 1 | `LONG_CALCS_PER_USER` |
| Background calculations per company (running or waiting) | 2 | `LONG_CALCS_PER_COMPANY` |
| Finished jobs kept | 30 days (labels and costs only) | `LONG_TASK_KEEP_DAYS` |

Cost limits fail closed: when the price of the AI model is not in the
server's price table, the job does not run. Every call a job makes is
recorded in the usage ledger under the job's id.

The company's monthly AI budget (set by its admins, the same one that emails
them) also stops jobs once it is reached: a new job is not started, a waiting
job does not start, and a running job finishes the step it is on and stops.
Each time the user is told in the chat and in the bell that the monthly AI
budget is reached and to ask an admin to raise it. Normal chats are not
blocked, and the admin email works as before. With no budget set nothing is
blocked; a budget that cannot be checked counts as reached for jobs.

## For data source builders
A tool that starts something slow answers at once with a job object, either as
structured content or as the tool's only text, written as JSON:

```json
{ "job": { "id": "abc-123", "poll_tool": "get_result", "after_seconds": 20, "cancel_tool": "cancel_job" } }
```

- `id`: the data source's own id for the job (text, at most 200 characters).
- `poll_tool`: the tool the server calls to check the job. It must be on the
  same data source, allowed by the admin, and marked read-only
  (`readOnlyHint: true`); otherwise the answer is read as a normal answer.
- `after_seconds`: how long to wait between checks (5 to 60; 20 if missing).
- `cancel_tool` (optional): a tool the server calls when the user cancels.

The server calls `poll_tool` (and `cancel_tool`) with `{ "job_id": "<id>" }`.
The poll tool answers:

```json
{ "job": { "status": "running", "progress": "40% of rows read" } }
{ "job": { "status": "done", "result": "the answer, as text or JSON" } }
{ "job": { "status": "failed", "error": "why, in one line" } }
```

When `status` is `done` and there is no `result`, the poll tool's whole text
is taken as the result. The data source must keep a job's result until it is
collected (at least 15 minutes after it is done).

A data source that supports MCP Tasks (a tool with `execution.taskSupport`
set, and the server's `tasks` capability) is called as a task instead, and the
server uses `tasks/get`, `tasks/result` and `tasks/cancel`. MCP Tasks are
still marked experimental in the MCP SDK, so the convention above is the one
to build first.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-09 | Turned on with `qm-onprem feature longTasks on` for the v1.2.0-rc.3 retest. Server on v1.2.0-rc.3. |
| MODHS | On hold | | |

## Limits and known issues
- The app does not show a job card, progress or a Cancel button yet, and an
  open chat shows the added answer when the chat is opened again. That needs
  an app update.
- Asking in chat to stop a job is not there yet (it needs the app to hide a
  new block).
- Checks go through the data source limits of #111: a result over 200,000
  characters is cut while it is read, and the answer says so. Jobs take turns
  across companies, so one company's many jobs do not keep another's waiting.
- The written answer is at most 4,000 tokens; one that reaches that limit
  ends with a note that it was cut (ADR 0045).
- Only models whose price the server knows can run jobs (today the Anthropic
  models in the price table). Prices for other providers are added when a
  client needs them.

## Related
- #123, #111, #167
- [MCP data sources](mcp-data-sources.md), [Company switches](company-switches.md),
  [Scheduled tasks](scheduled-tasks.md), [Reminders](reminders.md)
