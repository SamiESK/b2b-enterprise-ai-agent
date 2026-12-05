# Data analysis

Last updated: 2026-12-05 14:03 UTC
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
- Outside services: the AI provider writes the program; the data itself is
  worked on only in the sandbox on the server.
- It is behind the company switch `dataAnalysis`, off until turned on.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | On | 2026-12-05 | Server on v1.2.0-rc.2 with sandbox 1.2.2 under gVisor (`runsc`). |
| MODHS | On hold | | |

Released in v1.2.0-rc.1 (sandbox 1.2.2: #88, PR #104).

## Limits and known issues
- A third security review of the sandbox (ADR 0048) is in progress.
- Each run has up to 30 seconds and 1 GB per process, with at most 2
  processes or threads per job, held by the kernel. Up to 4 runs and 150
  seconds per answer; 60 runs per user per day by default. The sandbox runs
  2 jobs at a time.
- A request that carries its own table of numbers gets data analysis instead
  of web search (PR #160). Years alone do not count.
- With data analysis off, a chart request skips the company data sources
  (#152).
- Part 2 (data from Google Drive, OneDrive, SharePoint and MCP sources) is
  not started.

## Related
- #23, #88, #89, #152, PR #39, PR #41, PR #104, PR #106, PR #160, #9
- ADR 0048
- [Files](files.md), [Company switches](company-switches.md)
