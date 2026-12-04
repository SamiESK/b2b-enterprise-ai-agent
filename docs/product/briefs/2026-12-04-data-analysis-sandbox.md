# Data analysis sandbox

Last updated: 2026-12-04 16:52 UTC
Maintained by: EWP
Status: agreed

Issue #23. Part 1 merged in PR #39. Isolation fixes in PR #41.

## The problem or request

The agent cannot calculate over a spreadsheet or draw a chart. Asked "total
sales by region for Q3, and chart it", it guesses from the text, and the
numbers can be wrong. There was no safe place on the server to run code.

## Who asked, and who it helps

- Asked by GOFSCO, through EWP.
- Helps company staff who work with spreadsheets, CSV exports and reports.
- Helps admins: data stays on the company's own server.

## Proposed answer

A locked sandbox on the client's own server runs Python code that the
company's chat model writes.

| Point | Decision |
|---|---|
| Where code runs | A sandbox container on the client's server, under gVisor (a second wall between the code and the server) |
| Network | None. The sandbox has no network at all; the API reaches it through a local socket |
| Secrets | None in the sandbox: no keys, no database |
| Who writes the code | The company's chat model, through a plain function tool, so it works with any model |
| Limits | 30 seconds and 1 GB per run; one or two jobs at a time; a daily limit per person |
| Isolation | Each job runs as a new user with its own folder; every process of the job is killed after it; if clean-up cannot be confirmed, the result is not read and the job fails (fail closed) |
| Switch | `dataAnalysis` company switch, off unless set |
| Results | Numbers and charts come back into the answer as untrusted data. Charts can go into PDF, Word and PowerPoint files |

How it flows for the person:

1. Attach a spreadsheet or CSV and ask a question that needs calculating.
2. The agent shows a step ("Running a calculation").
3. The answer gives the numbers, and the chart arrives as a file.
4. "Put it in a PowerPoint" places the chart on a slide.

Data in two parts:

| Part | Data | State |
|---|---|---|
| 1 | Chat attachments and files from earlier in the chat | Merged (PR #39); isolation fixes in PR #41 |
| 2 | Google Drive, OneDrive and SharePoint files, and company MCP data | Not started |

## What it would take (rough size, who)

| Step | Who | State |
|---|---|---|
| Part 1 code | EWP | Done, PR #39 |
| Two security reviews and fixes (job isolation, no network, local socket, a user per job, watchdog) | EWP | PR #41 open |
| Third security review | Independent reviewer | Pending |
| gVisor on the GOFSCO server | EWP | Installed 2026-12-04 |
| Sandbox image build and publish | Sami's CI | With PR #41 |
| Install on GOFSCO and switch on | EWP | After the third review |
| Test round with section E (data and spreadsheets) | EWP with Claude Cowork | After install |
| Part 2 | EWP | Later |

Size: large. No desktop build is needed for part 1.

## Decision needed

- None to start part 1: the owner decided the design on 2026-12-04.
- After the third review: approve the install and switching it on for GOFSCO.
- Before part 2: confirm which data sources come first.
