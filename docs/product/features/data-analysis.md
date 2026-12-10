# Data analysis

Last updated: 2026-12-10 06:23 UTC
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
- Each chart is shown as a picture under the answer text, sized to the chat.
  A click opens it larger; Save puts the PNG in Downloads and Copy puts the
  picture on the clipboard. This works in the Chats view and in the strip.
- The server sends each chart as a small "picture" event (an id, a name, a
  type and a size, never the bytes). The app then fetches the picture by its
  id with the user's sign-in. Only the user it was made for can fetch it.
- The server still sends the charts as a downloadable file as before (one
  chart as a PNG, several as `charts.pdf`). An older app shows that file
  card. A newer app leaves the card out when it already shows every chart
  in it as a picture.
- Outside services: the AI provider writes the program; the data itself is
  worked on only in the sandbox on the server.

## Longer calculations in the background
With long tasks also on for the company, a calculation that does not fit in
one answer can run in the background as a long task (see
[Long tasks](long-tasks.md)).
- The AI that writes the program decides this, from the data it sees (for
  example a year of records with a forecast). It has a tool for it; there is
  no list of words.
- The chat answer says the calculation runs in the background. The data
  files from the chat are saved with the job, with the same limits as a
  normal calculation (12 files, 20 MB), and deleted when the job ends. A file
  left out over those limits is named in the answer.
- The job runs the same way with more room: up to 10 runs and 15 minutes in
  total by default. Each single run keeps the sandbox's own limit (30 seconds,
  1 GB): a calculation that needs more than that in one run still does not
  fit, and the background job does not change that.
- When it is done, the answer is added to the same chat and the user gets a
  notice. Charts and result tables are saved as files for 24 hours, like
  other made files, and the answer lists them. Anything cut or left out
  (printed output, a table, a chart over the limit of 4, a file that could
  not be saved) is said in the answer.
- Runs count against the same daily limit as normal calculations.
- The sandbox has 2 job slots. A background job uses at most one, and only
  starts a run when no normal request is waiting and the other slot stays
  free, so normal answers keep priority.
- A company can use both slots while no other company waits. When another
  company has a job waiting, the next free slot goes to it, so one company
  holds at most one slot while others wait (`SANDBOX_COMPANY_RUNS`, 1 by
  default), for calculations and code tasks together. One company holds at
  most 5 of the 10 waiting places (`SANDBOX_COMPANY_WAITING`). A run waits
  up to a minute, or gets the "busy" message.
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
- The app does not show the files of a background calculation yet; they can
  be downloaded with `GET /api/long-tasks/<id>/files/<name>` until the app
  has a place for them.
- Chart pictures are kept on the server for 24 hours, like other made
  files. After that a reopened chat shows a placeholder with the chart's
  name and "This picture is no longer kept. Ask again to make a new one."
- An answer that also makes a PDF, Word or PowerPoint file puts the charts
  in that file and shows them as pictures too.
- Part 2 (data from Google Drive, OneDrive, SharePoint and MCP sources) is
  not started.

## Related
- #23, PR #39, PR #41, #9, #167
- #23, PR #39, PR #41, #9, #175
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
