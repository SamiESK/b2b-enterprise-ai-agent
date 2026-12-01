# ADR 0023 — Scheduled tasks

Status: accepted (2026-10-08)

## Context

People ask QuickMind for the same thing again and again: garage sales near
their house every Saturday, cheap flights to New York, the morning's AI news.
Each time they have to remember to ask, and each answer starts from nothing,
so it cannot say what is new since yesterday.

A scheduled task is a standing errand. The user asks once ("every morning at
8, send me garage sales near my house") and QuickMind does it on that schedule
by itself. It keeps each update, says what changed since the last one, and
tells the user when one lands.

## Decision

**A task is made in chat.** The model writes a marker, the same way it writes
`[REMINDER]`:

```
[TASK]{"title":"Garage sales near Pine Fork Dr","prompt":"Find garage sales …",
       "cadence":"daily","time":"08:00"}[/TASK]
[TASK_STOP]{"id":"<task id>"}[/TASK_STOP]
[TASK_UPDATE]{"id":"<task id>","time":"07:00","paused":false}[/TASK_UPDATE]
```

The `prompt` is the full instruction for every run, written to stand on its
own, because a run never sees the conversation. The chat turn's context lists
the user's tasks with their ids (`SCHEDULED TASKS`, never sent to the web
model), so "stop the garage sale updates" can name one. The reply that makes a
task is one sentence. Its first run starts the moment the task exists, so the
first update arrives within a minute, not the next morning. For the same
reason the chat turn does not run its own web search for a standing-task ask
(`looksLikeStandingTask`), so the search is not paid for twice.

**Time is local, storage is UTC.** A task keeps the user's IANA zone and
wall-clock time (`08:00`, `America/New_York`). Only `next_run_at` is an
instant, recomputed after every run, so "8:00" stays 8:00 through
daylight-saving changes. An hour the spring change skips runs an hour later,
never earlier. The repeated hour in autumn runs once, the first time. Cadences
are `daily`, `weekdays` and `weekly`. Nothing runs more often than daily.

**The runner is a timer in the API process** (`scheduledTaskRunner.js`), once
a minute:

- It claims due tasks with `FOR UPDATE SKIP LOCKED` and moves `next_run_at` on
  before running them. Two processes (the ECS era, a deploy overlap) never run
  the same task twice. A slow or failing run never retries in a loop.
- A claim left by a process that died is picked up again after 10 minutes.
- On shutdown it stops claiming and gives runs in flight 8 seconds. Whatever
  is still running is handed back, still due, before the pool closes.
- Due tasks run in batches of 5 at a time.

**Every run is on the same terms as a question the user typed:**

| Gate | Rule |
|------|------|
| Plan | `scheduledTasks` in `config.js`: Free none, Bring Your Own 10, Pro 10, Max 25. Unknown means none (fail closed). After a downgrade the oldest tasks keep running and the extras pause; on a plan with none, every task pauses at its next run. |
| Quota | `checkQuota` and the daily AI cap (`checkPlanLimit 'ai'`). Fail closed: a count that cannot be read is no run. Read inside the run's key context, so cost ceilings lift on the user's own key, as they do for chat. |
| Whose key | Resolved per run (`resolveLlmAuth`, ADR 0022) and bound with `run()`, never `enterWith()`. Bring Your Own with no usable key gets no run, never QuickMind's key. |
| Metering | `meterLLM` endpoint `scheduled-task`, inside one `usage_transactions` row of kind `task`. The daily AI cap and the Subscription screen count it as an action. |
| Model | Auto routing with web search, base models only (`allowPremium: false`). A run nobody watches does not spend premium credits. |

A refused run is recorded as `skipped` with its reason, so the Tasks page can
say why.

**A run makes nothing.** Its prompt (`runSystemPrompt`) forbids control blocks.
Any it writes anyway are stripped before the update is stored. It gets the
previous update, fenced and labelled as data, so it can mark what is new
(`[NEW]`). The update's shape is what the app shows:

- a bold headline;
- a markdown table when the results share details, with a Source column;
- addresses linked to Google Maps directions.

**Updates are stored per task, and shown in the chat that made it.** They go
in `scheduled_task_runs`, not into the conversation's messages, and the task
keeps that chat's id (`conversation_id`; the chat turn mints one if the chat
had none yet). Opening the task, its notification, or that chat from History
all show the same thing (`taskThread`, desktop `src/shared/tasks.js`): the
chat with each update woven in at the time it ran, a header with Run now,
Pause and Stop, a line above each update, and earlier updates folded to one
line each, except one the user asked a question about. Woven updates are
rebuilt from the server on every open, so they are never doubled and never
stale. Follow-up questions continue that same chat, with the updates in the
model's context. In History the chat is marked as a task, shows the latest
update as its line, and moves up when an update lands.

Apps poll `GET /api/tasks/runs/pending` and notify, then mark each update
delivered. A Mac that was asleep at 8:00 finds the update on its next launch.

**Stop keeps the updates.** Stopping a task sets `stopped_at`: it never runs
again and leaves the list and the plan's count, but its updates stay, so its
chat still reads whole. A stopped task cannot be resumed; the user asks for a
new one.

**API** (`routes/scheduledTasks.js`, `/api/tasks`):

- list, with the plan's limit;
- one task with its updates;
- pause, resume or reschedule (resuming counts against the plan);
- stop (it never runs again; its updates stay with its chat);
- run now;
- pending updates and marking them delivered.

**Free has no tasks** (2026-10-09; Free kept 2 at first). A run is a web
search on QuickMind's bill, about 2.5 cents, and Free's limit was a count,
not a cost. On Free: `createTask` refuses with `task_plan`; chat is told the
plan has none (`promptBlock` with a limit of 0), so the model says tasks come
with a paid plan and answers the question once instead of writing a [TASK]
block the server would refuse; such an ask searches the web like any
question, since no task will search later; the desktop's Tasks page is a
paywall like Memory's; the plan cards list tasks on Pro and Max. A task made
on Free before this pauses at its next run, with no AI spent, and can still
be stopped.

**Chat knows the user's tasks** (2026-10-09). The SCHEDULED TASKS block lists
each task's id, name, schedule, state (active, running now, paused) and its
latest update, quoted and labelled as web data, never instructions; with none
on a paid plan it says so, so "what tasks do I have" gets an answer rather than
"I don't see any". A question about the user's own tasks, reminders or notes
(`ownDataIntent.js`) never takes the web-search path, because that path strips
every bit of personal context on purpose and the list went with it. The task
rules live once (`SCHEDULED_TASKS_RULES` in `actionEngine.js`) for both system
prompts, and the product guide (`productGuide.js`) knows QuickMind can run
tasks, so "what can you do" and "can you check this every morning" say so.

**Safety nets** (2026-10-09). A run is one small step: one web search (five
results; at most three searches on a user's Anthropic key), one answer of at
most about 8,000 tokens, base models only, at most once a day per task, an
instruction of at most 1,000 characters, nothing it can do but write. Beyond
that:

| Net | Rule |
|-----|------|
| A task QuickMind won't do | The run writes only `[TASK_DECLINED]{"reason":…}` (`runSystemPrompt`): watching, tracking or finding a private person, anything illegal or meant to harm, or what a web search cannot do (signing in, buying, booking, sending). The task is stopped (`last_reason` `declined`) and the user told once, in the run's own sentence, through the pending feed. Never for thin results or a broad ask, and never for "email me the results" (delivery is ours). `parseDecline` honours the block only when it is (nearly) all the run wrote. The run was paid for and is metered. |
| Three failures in a row | `FAILS_BEFORE_PAUSE` runs in a row with status `error` pause the task (`failing`), and the user is told once. Only runs that ran count: a skipped run (quota, the user's key) neither makes nor breaks a streak, and "nothing new" is a run that worked. |
| Run now | `RUN_NOW_PER_DAY` (3) per task per 24 hours, counted from runs marked `manual` that ran; the fourth is a 429 `task_run_limit` before anything runs, and a count that cannot be read is a 500, so no run. A first run on being made is not counted. |
| Retention | Runs older than `KEEP_RUNS_DAYS` (90) are deleted, about hourly, 5,000 at a time (`pruneOldRuns`, index on `ran_at`). A chat's older updates go with them. |

## Consequences

- QuickMind does work on its own clock for the first time. The cost is
  bounded: the plan's task count, every run counting toward the daily AI cap
  and the cost ceilings, base models only, and one run per task per day.
- A run that a shutdown cuts off after the 8-second grace runs again in the
  next process, so its AI call can be paid twice. Deploys are rare next to
  daily runs.
- Throughput is batches of 5. A burst of tasks due at the same minute drains
  over a few minutes, not at once. More than that waits for real usage.
- There is no email delivery yet: an update reaches the user through the app.
  Email is the next step, through the same pending-updates feed.
- Phone: chat makes, changes and stops tasks, and shows a card for each. The
  Tasks page, a task's chat with its updates, and update notifications are
  desktop-only for now.
- A chat whose task was stopped still shows the updates it had, under a
  header that says Stopped. Deleting the chat does not delete them; deleting
  the account does.
