# Data analysis

Last updated: 2026-12-04 16:52 UTC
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
- Part 2 (data from Google Drive, OneDrive, SharePoint and MCP sources) is
  not started.

## Related
- #23, PR #39, PR #41, #9
- [Files](files.md), [Company switches](company-switches.md)
