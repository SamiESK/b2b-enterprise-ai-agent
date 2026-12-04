# Standard desktop test workflow

Last updated: 2026-12-04 16:21 UTC
Owner: EWP
Status: agreed

## The problem or request

Each desktop build and each server install at GOFSCO was tested by hand, in a
different way each time. Results were hard to compare, failures were hard to
match to server logs, and there was no clear rule for when a version may go
live. GOFSCO has one server for test and live, so testing must be careful and
repeatable.

## Who asked, and who it helps

- Set up by the owner (EWP).
- Helps EWP: the same tests every time, with times that can be matched to
  the server log.
- Helps Sami: desktop problems arrive as GitHub issues with steps, times and
  what was seen.
- Helps GOFSCO: a version goes live only after a full round passes.

## Proposed answer

A standard suite run in the desktop app by Claude Cowork on a test PC, with
results kept on the test PC and the client's server and analysed against the
server log. They are not sent to any outside service until Sami and GOFSCO
agree where client test data may be stored.

| Step | Who | What |
|---|---|---|
| 1. Prepare | Claude Code (server session) | Check server version and health; pick the run id; write a run sheet with tests for what changed |
| 2. Run | Claude Cowork on the test PC | Run the standard suite and the change tests; save results and screenshots |
| 3. Analyse | Claude Code | Match each failure to the server log; sort it as server, desktop or model; fix server problems; open issues for desktop problems |
| 4. Record | Claude Code | One line per run in the run history; a short report to the owner |

The standard suite has fixed test ids, by section:

| Section | Covers |
|---|---|
| A | Chat |
| B | Web search |
| C | Links (web pages), including a blocked internal address |
| D | Files: PDF, Word, Excel, PowerPoint, CSV |
| E | Data and spreadsheets (charts only when data analysis is on) |
| F | Settings and app behaviour |
| G | Integrations, only when an account is connected |
| L | App log |
| X | Change tests for this run |

Pass rules: PASS within 60 seconds (120 for files and web search); PARTIAL
if slower or something is missing; FAIL otherwise. A round passes when every
A to F test is PASS or PARTIAL and every X test is PASS. Run ids look like
`DT-YYYYMMDD-N`.

### First run

| Run | Server | App | Result |
|---|---|---|---|
| DT-20261204-1 | 0106db7 | 1.1.0 | 12 pass, 3 partial, 3 fail |

Fixed since: web search with the company key, and images kept in new chats
(PR #42, installed). Still open: the glass tint slider has no visible effect
(#40, desktop).

## What it would take (rough size, who)

- The runbook and suite are written (version 1). Small.
- Each round: about an hour of Cowork time and an hour of analysis.
- Sami: fixes for desktop issues the rounds find, and builds for retest.

## Decision needed

- None to use it: the workflow is in use.
- Next: run a full round on the current desktop build (v1.1.1 or later)
  before it is promoted to live.
