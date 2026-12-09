# Data analysis

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft

## What it does
The agent does real calculations and makes charts from data the user gives
it: an attached Excel or CSV file, a file it made earlier in the chat, or a
table of numbers typed into the request. It writes a small program, runs it
in a locked-down sandbox on the company's server, and answers from the
results.

## Who uses it and when
Users who ask questions that need numbers worked out: totals, trends,
comparisons, forecasts and charts.

## How it works (in plain words)
- The user attaches a data file, or puts the numbers in the message, and asks
  a question.
- The server asks the AI to write a short Python program, then runs it in the
  sandbox on the company's own server. The sandbox has no network access and
  each job runs on its own, under gVisor.
- The server gives the results, tables and up to 4 charts back to the AI,
  which writes the answer using only those figures. Charts can go into a PDF,
  Word or PowerPoint file.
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
- It is behind the company switch `dataAnalysis`, off until turned on.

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
| GOFSCO | On | 2026-12-05 | Server on v1.2.0-rc.3 with sandbox 1.2.4 under gVisor (`runsc`) since 2026-12-09. `longTasks` and `toolChaining` on since 2026-12-09. |
| MODHS | On hold | | |

Released in v1.2.0-rc.1 (sandbox 1.2.2: #88, PR #104). Sandbox 1.2.4, long
calculations and tool chaining in v1.2.0-rc.3.

## Limits and known issues
- The third security review of the sandbox (ADR 0048, #166) found two
  problems: a job could use memory outside its limit, and a folder named
  like a result file broke the run. Both are fixed by PR #232
  (sandbox 1.2.4), released in v1.2.0-rc.3 and running on GOFSCO since
  2026-12-09; data analysis stays on. Retest pending.
- Each run has up to 30 seconds and 1 GB per process, with at most 2
  processes or threads per job, held by the kernel. Up to 4 runs and 150
  seconds per answer; 60 runs per user per day by default. The sandbox runs
  2 jobs at a time.
- A request that carries its own table of numbers gets data analysis instead
  of web search (PR #160). Years alone do not count.
- With data analysis off, a chart request skips the company data sources
  (#152).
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
- #23, #88, #89, #152, #167, #175, #184, PR #39, PR #41, PR #104, PR #106, PR #160, #9
- ADR 0048, [ADR 0053](../../adr/0053-tool-chaining-lanes.md)
- [Files](files.md), [Company switches](company-switches.md)
