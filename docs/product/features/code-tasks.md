# Code tasks

Last updated: 2026-12-07 23:00 UTC
Maintained by: EWP
Status: draft

## What it does
The agent can make a picture or a file by writing a short program and running
it in the sandbox on the company's server: a QR code, a drawing, a PDF, a
Word, Excel or PowerPoint file, a CSV or a text file. This covers requests
that have no tool of their own and that the agent cannot write as plain text.

## Who uses it and when
Users who ask for something that has to be built by a program, for example
"make a QR code for this link" or "draw this as a diagram".

## How it works (in plain words)
- The AI decides that the request needs a program and says what to make. No
  word list decides this.
- The server asks the AI to write a short Python program and runs it in the
  same sandbox as data analysis, on the company's own server. The sandbox has
  no network access and each job runs on its own (gVisor isolation).
- The sandbox gives back the files the program made. Allowed types: PNG,
  JPEG, SVG, PDF, DOCX, XLSX, PPTX, CSV and TXT.
- Each file is checked by its content, not by its name. Refused: any other
  type, an Office file with macros, an SVG that has a script or points
  outside the file, a PDF that runs something when opened, a file over 5 MB,
  more than 5 files in one run, and files past 8 MB together in one run.
- The answer names every file that was refused or not sent, with the reason.
- A file reaches the user as a normal generated file (a download card, kept
  24 hours on the server like other generated files). PNG pictures are sent
  the same way charts are.
- Libraries in the sandbox: pillow, matplotlib, qrcode, reportlab, pypdf,
  python-docx, python-pptx, openpyxl, pandas and numpy.
- Nothing runs on the user's PC.
- Outside services: the AI provider writes the program; the program runs only
  in the sandbox on the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All clients | Off | | The `codeTasks` switch is off unless set. It needs sandbox image 1.3.0, which is published and pinned in a later pull request. |

## Limits and known issues
- The app shows one file per answer. When the program makes more than one,
  the first is sent and the answer names the others as not sent. Up to 4 PNG
  pictures can go out together, as with charts.
- Up to 4 runs per answer, 30 seconds and 1 GB per run. Runs count toward
  the same daily limit as data analysis (60 runs per user per day by
  default).
- One sandbox use per answer: either a calculation or a program, not both.
- The program gets attached files as text (CSV, TSV, TXT, JSON, and Excel
  sheets as CSV). Attached PDF, Word, PowerPoint and image files are not
  passed in yet, so merging or converting those files is not possible yet.
- No map or boundary data, no HTML to PDF renderer and no extra fonts yet.
  Arabic and other joined or right-to-left scripts may not draw correctly in
  pictures and PDFs.
- The PDF check looks for the plain markers of JavaScript and launch
  actions. It does not open compressed parts of the PDF.
- Usage: each run is recorded in the usage ledger as `code_task`, apart from
  data analysis (`sandbox`).

## Related
- #182, #166, the impact review "General sandbox" (PR #191)
- ADR 0048 (sandbox under gVisor), ADR 0038 (the model decides), ADR 0045 (no silent cuts)
- [Data analysis](data-analysis.md), [Files](files.md), [Company switches](company-switches.md)
