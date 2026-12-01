# ADR 0017 — Multi-step answers and the step trail

**Status:** accepted · 2026-09-29

## Context

Many requests need several lookups before they can be answered: "what did I
promise people in this week's meetings? set reminders for each" means finding
the week's meetings, reading the ones with commitments, and checking the
calendar. QuickMind had exactly one lookup loop, `integrations/toolLoop.js`,
and it only knew Google (calendar; Gmail and Drive, now switched off — see
`integrations/googleScopes.js`). Meetings, notes and memory reached the answer
only through fixed prefetches, so questions about them depended on whatever
the prefetch happened to include.

The user also asked to see the work while it happens, without showing model
reasoning ("thinking out loud, but not really"). The desktop and mobile apps
already narrate one status line per request ("Looking at your screen…",
"Using Gemini Flash…"); the design (reviewed as an artifact, option A, "step
trail") keeps that line and grows it into a list only when there is real work.

## Decision

**A read-only step loop on the server, and a step trail on every client, fed
by one event.**

### Server

- `server/agent/stepLoop.js` runs a small tool-calling loop on the fast tool
  model (the same `_toolCompletion` as `toolLoop.js`). Tools: `searchMeetings`,
  `readMeeting`, `searchNotes`, `readNote`, `searchMemory` (through
  `aiAppsService.js`, the read-only service the Claude connector already uses,
  so a tool reads the same everywhere) and `listCalendarEvents` when Google is
  connected. No Gmail or Drive tool.
- Each tool call is one **step**. The route sends it to the app as
  `{ type: 'step', step: { id, state: 'run'|'done'|'fail', label, result } }`,
  plus a `status` flagged `step: true` so builds from before the trail still
  narrate it.
- What a step says comes from `server/agent/stepLabels.js`: written from the
  call's arguments and its result ("Reading Product sync" · "32 min"), never
  from model prose. A line cannot claim a step that did not happen.
- What the steps gathered goes into the answer's context as `LIVE DATA`,
  quarantined as untrusted text like every other retrieved source (invariant 2).
- **The loop only reads.** Anything a request asks to change (reminders,
  events, emails, notes) is produced by the answer exactly as before, behind
  the existing confirm-first cards (invariant 4).
- Limits: 8 steps, 5 model rounds, 20 s (`STEPS_DEADLINE_MS`), each round
  metered (`endpoint: 'steps'`, not counted as an extra request). Fail-open:
  any failure answers with what was gathered, or without it.

### When it runs

No separate classifier. The route skips the loop for lean-mode transforms
(rewrite, reply, fix this with the screen as the subject) and the explicit
web-search path, and runs it for calendar questions and requests that mention
the user's own data (meetings, notes, promises, "this week", "prep me"…). The
model then decides what, if anything, to look up:

| Steps run | What the user sees |
|---|---|
| 0 | today's status line, unchanged |
| 1 | today's status line, saying what it's doing |
| 2 or more | the step trail, folding to "Worked through N steps" above the answer |

It replaces the calendar path of `runGoogleReadTools`; that function remains
for Gmail/Drive reads while their restricted scopes are off.

### Clients

One renderer per platform draws the same events: `desktop/src/shared/step-trail.js`
(the strip and the main window) and the mobile chat. The trail shows finished
steps with their result and the one running; never a count of steps to come,
because the loop picks each next step from what the last one found.

## Consequences

- Questions about meetings, notes and memory are answered from targeted reads,
  not from whatever a prefetch included.
- Requests that mention the user's data pay one fast model round (~0.5–1.5 s)
  even when no lookup is needed. Simple transforms pay nothing.
- A future "agents that run on their own" feature (scheduled or triggered)
  reuses this loop; it will need its own approval inbox, since the user is not
  there to confirm.

## Addendum — write steps, and what the first live test showed (2026-09-29)

The first live run ("go through yesterday's meeting, remind me to talk to
Ayub at 5, make a PDF, email it to ayoub@gmail.com") showed no trail at all,
cards landing above and below the text, and no email card.

- **No steps ran.** The tool model (Gemini 2.5 Flash) thinks before it
  answers, and each round allowed 1024 output tokens: a round could spend them
  thinking and return no tool call, which the loop read as "nothing to look
  up". Rounds now allow 4096 tokens with low reasoning (retried without those
  options if the provider refuses them), the prompt says that gathering for
  what is made afterwards (a PDF about a meeting) is the loop's job, a
  meeting request with no chosen lookup starts from `searchMeetings`, and a
  zero-call round is logged with its finish reason.
- **Write steps.** After the answer, the route sends what it made or
  proposed as steps `w1…` in reading order: the reminder (with its local
  time), the note, the file, then the email or event, whose state is `wait`
  ("waiting for you") until its confirm card is used. They join the folded
  trail and open it, so the request ends as one checklist. Only for requests
  that ran lookups; labels come from the created rows (`writeStep`).
- **The email card.** `send_email` can attach the file the reply made
  (`attach_file`, see `integrations/actions.js`). When a request names an
  address and asks to send but the reply has no ACTION_JSON, the route asks
  once more for just that action; it is still only a proposal behind the Send
  card, with the recipient check applied.
- The prompt now says the blocks can all appear in one reply, and to keep the
  prose short rather than restating each card.

## Addendum — live progress (2026-09-29)

Second live test: the trail appeared, but only with finished rows. A lookup
takes a fraction of a second; the model's pause to choose the next one is the
long part, and nothing showed during it. The write steps all arrived at once
at the very end, already finished.

- **A finished step never disappears.** The trail replaces the status line as
  soon as the first step finishes, not from the second step on.
- **Something always moves.** While no step runs, the trail ends in a tail
  row: "Choosing the next step…", then each status the route sends
  ("Recalling what I know…", "Using Gemini Flash…").
- **Writes are announced, then updated live.** When the answer ends, the route
  sends every write it is about to do as `queued`, with fixed ids so they
  always read in the same order (w1 reminder, w2 note, w3 file, w4 email or
  event). Each goes `run` → `done`, `wait` or `fail` where the work happens.
  Anything announced and never finished ends as `fail` · "not done".
- The reminder is created before the file and the email, so the work runs in
  the order the trail reads.
