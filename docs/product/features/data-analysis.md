# Data analysis

Last updated: 2026-12-07 19:47 UTC
Maintained by: EWP
Status: draft

## What it does
The agent will be able to do real calculations and make charts from data the
user attaches, such as an Excel or CSV file. It writes a small program, runs
it in a locked-down sandbox on the company's server, and answers from the
results.

## Who uses it and when
Users who ask questions that need numbers worked out: totals, trends,
comparisons and charts.

## How it works (in plain words)
- The user attaches a data file and asks a question.
- The server asks the AI to write a short Python program, then runs it in the
  sandbox on the company's own server. The sandbox has no network access and
  each job runs on its own (gVisor isolation).
- The server gives the results, tables and up to 4 charts back to the AI,
  which writes the answer using only those figures.
- Nothing runs on the user's PC. Results stay in the chat.
- Outside services: the AI provider writes the program; the data itself is
  worked on only in the sandbox on the server.

### Data that is looked up first (tool chaining, #184)
- With the company switch `toolChaining` also on, a lookup can calculate and
  chart what it finds in the same answer. Example: "get the work orders per
  month from the maintenance system and chart them".
- The lookup gets the data from a data source, notes, mail, files, the
  calendar, a web page or the company library. It then calls the
  calculation tool and names the earlier results to use. Those results go to
  the sandbox as data files (CSV, JSON or text) directly from the server; the
  AI does not copy them.
- Charts made this way reach the user the same way as other analysis
  charts, and can go into a PDF, Word or PowerPoint file made in the same
  answer.
- With `toolChaining` off, nothing changes: calculations run only on
  attached files and files made earlier in the chat.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off (being built) | | Part 1 is in the server code. gVisor installed on 2026-12-04; the sandbox is not running yet. Switch is off. |
| MODHS | On hold | | |

## Limits and known issues
- Isolation fixes are in PR #41 after two security reviews; a third review
  is pending. Then install on GOFSCO and switch on.
- Each run up to 45 seconds; up to 4 runs per answer; 60 runs per user per
  day by default.
- Calculations on looked-up data need both `dataAnalysis` and
  `toolChaining` on. A lookup keeps its normal 20 second budget; only when
  it asks for a calculation does the budget grow to 2 minutes by default
  (`TOOL_CHAIN_DEADLINE_MS`) for the lookup and its calculations together.
  A calculation needs at least 20 seconds of it left; when less is left it
  is not run, and the answer says so.
- When one answer makes charts both in a lookup and with `ANALYZE`, both
  sets go with the answer, at most 4 charts in all; any chart over that is
  left out and the answer says so.
- At most 2 calculations in one lookup. The daily runs per user still apply.
- A data source answer that was only partly read is calculated on that part
  only, and the answer says so.

## Related
- #23, PR #39, PR #41, #9, #167, #184, [ADR 0053](../../adr/0053-tool-chaining-lanes.md)
- [Files](files.md), [Company switches](company-switches.md)
