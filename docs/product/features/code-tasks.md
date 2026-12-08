# Code tasks

Last updated: 2026-12-07 20:30 UTC
Maintained by: EWP
Status: draft

## What it does
The agent can make a picture or a file by writing a short program and running
it in the sandbox on the company's server: a QR code, a drawing, a diagram,
a map, a designed page as a PDF or a picture, a Word, Excel or PowerPoint
file, a CSV or a text file. This covers requests that have no tool of their
own and that the agent cannot write as plain text.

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
- Each file is checked by its content, not by its name, in the sandbox and
  again on the server before it is kept or sent. Refused: any other type, a
  file over 5 MB, more than 5 files in one run, files past 8 MB together in
  one run, and:
  - an Office file with macros, an outside link of any kind (web links
    included), a remote or attached template, an embedded OLE object or
    ActiveX control, a data connection or link to another workbook, a field
    that calls out (DDE, INCLUDETEXT, INCLUDEPICTURE, IMPORT, LINK,
    HYPERLINK, DATABASE), a formula that calls out (DDE, WEBSERVICE, IMAGE,
    HYPERLINK, RTD, CALL, REGISTER), or a slide action that starts a
    program. An embedded Word, Excel or PowerPoint file is checked the same
    way;
  - a PDF with an action, a link or an attached file (JavaScript, launch,
    web links, form submit or import, links to other files, media, an
    open action or event actions other than going to a page). Name escapes
    such as `/J#61vaScript` are decoded first. A PDF that is encrypted or
    keeps its objects in compressed object streams is refused as not
    checkable, because those objects cannot be checked in plain sight;
  - an SVG that has a script or points outside the file;
  - a CSV with a cell that starts with `=`, `+`, `-` or `@` and is not a
    plain number, because a spreadsheet would run it as a formula.
- The answer names every file that was refused or not sent, with the reason.
- A file reaches the user as a normal generated file (a download card, kept
  24 hours on the server like other generated files). PNG pictures are sent
  the same way charts are.
- Everything the program can use is installed in the sandbox image in
  advance (image 1.4.0). Nothing is downloaded or installed when a request
  runs. When a request needs a library that is not there, the answer says so
  and names it.
- Libraries: pillow, matplotlib, seaborn, qrcode, python-barcode, reportlab,
  pypdf, pdfplumber, python-docx, python-pptx, openpyxl, xlsxwriter, pandas,
  numpy, scipy, scikit-learn, statsmodels, sympy, networkx, duckdb,
  beautifulsoup4, lxml, jinja2, tabulate, shapely and pyshp.
- Designed pages: the program writes a page in HTML and CSS and WeasyPrint
  turns it into a PDF or a PNG picture. There is no JavaScript. A page can
  load only `data:` URLs and files in the job's own folder.
- Diagrams: Graphviz draws a diagram from DOT text as SVG, PNG or PDF.
- Maps: country borders (1:50m) and first-level regions (1:10m) from Natural
  Earth are in the image. The answer says that the borders come from Natural
  Earth and are not official.
- Arabic text: the Noto Sans, Noto Naskh Arabic and Noto Sans Arabic fonts
  are in the image. HTML pages and Graphviz pictures join the letters and
  order them right to left by themselves. For matplotlib, pillow and
  reportlab a helper does it.
- The list of everything added, with versions, licences and sizes, is in
  `infra/sandbox/THIRD_PARTY.md`.
- Nothing runs on the user's PC.
- Outside services: the AI provider writes the program; the program runs only
  in the sandbox on the server.

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| All clients | Off | | The `codeTasks` switch is off unless set. It needs sandbox image 1.3.0. Designed pages, diagrams, maps, Arabic text and the wider library set need image 1.4.0. Each image is published and pinned in a later pull request. |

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
- Maps have country and first-level region borders only: no streets, no
  cities, no satellite pictures. Disputed borders are drawn the way Natural
  Earth draws them.
- The page renderer runs no JavaScript and cannot open a web address, so a
  page cannot use web fonts or pictures from the internet.
- A program cannot start another program. Graphviz therefore runs inside
  the program through a helper, and the `dot` command does not run.
- Arabic is joined in matplotlib, pillow and reportlab only when the program
  uses the helper. Other joined scripts (for example Devanagari) are drawn
  correctly in HTML pages only, and only if one of the fonts has the script.
- The image is larger: about 1.35 GB on the server's disk, up from 562 MB.
- A PDF with a web link, or an Office file with a web link, is refused even
  though a link only opens when clicked. A program can write the address as
  text instead.
- A PDF saved with compressed object streams is refused. reportlab,
  matplotlib and pypdf do not write them. WeasyPrint and the Graphviz PDF
  output do, so `html_to_pdf` and `dot_to` rewrite the PDF with pypdf
  inside the job before it is checked, and `plain_pdf("name.pdf")` does the
  same for any other PDF.
- Usage: each run is recorded in the usage ledger as `code_task`, apart from
  data analysis (`sandbox`).

## Related
- #182, #168, #172, #166, #220, the impact review "General sandbox" (PR #191)
- ADR 0048 (sandbox under gVisor), ADR 0038 (the model decides), ADR 0045 (no silent cuts)
- [Data analysis](data-analysis.md), [Files](files.md), [Company switches](company-switches.md)
