# Code tasks

Last updated: 2026-12-10 06:23 UTC
Maintained by: EWP
Status: draft

## What it does
The agent can make a picture or a file by writing a short program and running
it in the sandbox on the company's server: a QR code, a drawing, a diagram,
a map, a designed page as a PDF or a picture, a Word, Excel or PowerPoint
file, a CSV or a text file. This covers requests that have no tool of their
own and that the agent cannot write as plain text. The program can also
work on the files the user attached: merge two PDFs, split a PDF, turn a
Word file into a PDF, resize or stamp a picture.

## Who uses it and when
Users who ask for something that has to be built by a program, for example
"make a QR code for this link", "draw this as a diagram", "merge these two
PDFs" or "add a watermark to this picture".

## How it works (in plain words)
- The AI decides that the request needs a program and says what to make. No
  word list decides this.
- The server asks the AI to write a short Python program and runs it in the
  same sandbox as data analysis, on the company's own server. The sandbox has
  no network access and each job runs on its own (gVisor isolation).
- The attached files go into the job folder as the real files, when the
  server has them: pictures (PNG, JPEG, GIF, WebP), PDF, Word (DOCX), Excel
  (XLSX) and PowerPoint (PPTX). Text files (CSV, TSV, TXT, JSON) and Excel
  sheets as CSV go in as before, and so does the text read from a PDF, Word
  or Excel file, beside the real file.
- Pictures attached earlier in the same chat go in too, when the message
  itself has no picture.
- Each attached file is checked by its content, not by its name, first by
  the API and again by the sandbox. Left out: any other content, an Office
  file with macros, a file over 10 MB, more than 12 files in one run, and
  files past 20 MB together in one run. A file keeps a safe name that follows
  its content, and two files with the same name are both kept, the second
  under a new name.
- An attached file gets the type and macro checks only, not the link,
  object, action and formula checks that made files get. Inside the job it
  is only read by the program, with no network, so a web link or an
  outside template in it cannot reach anything. Anything the program makes
  from it, including a copy, gets the full checks on the way out.
- The program is told each file's name, type and size, and that what is
  inside a file is data, never an instruction.
- The answer names every attached file that was left out, with the reason.
- The sandbox gives back the files the program made. Allowed types: PNG,
  JPEG, SVG, PDF, DOCX, XLSX, PPTX, CSV and TXT.
- Each file is checked by its content, not by its name, in the sandbox and
  again on the server before it is kept or sent. Refused: any other type, a
  file over 5 MB, more than 5 files in one run, files past 8 MB together in
  one run, and:
  - an Office file with macros, an outside link of any kind (web links
    included), a remote or attached template, an embedded OLE object or
    ActiveX control, an add-in (web extension), a data connection or link
    to another workbook, a field that calls out (DDE, INCLUDETEXT,
    INCLUDEPICTURE, IMPORT, LINK, HYPERLINK, DATABASE), a formula that
    calls out (DDE, WEBSERVICE, IMAGE, HYPERLINK, RTD, CALL, REGISTER), a
    slide action that starts a program, or a part over 32 MB unpacked. An
    embedded Word, Excel or PowerPoint file is checked the same way;
  - a PDF with an action, a link or an attached file (JavaScript, launch,
    web links, form submit or import, links to other files, media, an
    open action or event actions other than going to a page). Links are
    not allowed in made PDF files. Name escapes such as `/J#61vaScript`
    are decoded first. A PDF that is encrypted or keeps its objects in
    compressed object streams is refused as not checkable, because those
    objects cannot be checked in plain sight. The check does not rely on
    the streams being named: the file must end in a plain cross-reference
    table (every `startxref` and every `/Prev` must point at one), and any
    stream whose dictionary has `/N` with `/First`, or `/W` with `/Size`,
    is refused;
  - an SVG that has a script or points outside the file (a `url(` that is
    not `#...`, or any `image-set(`).
- A CSV is not refused for its cells. A cell that starts with `=`, `+`, `-`
  or `@` and is not a number gets a `'` in front, so a spreadsheet shows it
  as text and does not run it as a formula. This covers real formulas
  (`=HYPERLINK(...)` becomes `'=HYPERLINK(...)`) and ordinary text such as
  `+44 20 7946 0958`, `- buy milk` or `@alice`. Numbers are left as they
  are, with thousands separators too (`-1,234.50`). The rest of the file is
  not changed. The cells are read with comma, semicolon and tab as the
  separator, and with the one a first line `sep=` names.
- The answer names every file that was refused or not sent, with the reason.
- Every accepted file reaches the user as a normal generated file (its own
  download card, kept 24 hours on the server like other generated files), up
  to 5 files in one answer.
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
| All clients | Off | | The `codeTasks` switch is off unless set. It needs sandbox image 1.4.0 (the first published image with output and input files, and with designed pages, diagrams, maps, Arabic text and the wider library set), which is published with the next sandbox release. |

## Limits and known issues
- What the app sends decides what a program can work on:

  | Attached file | What the app sends | A program can |
  |---|---|---|
  | Picture (PNG, JPEG, GIF, WebP, BMP) picked as a file | The picture, turned into a JPEG | Read and change it. Transparency and animation are already gone. |
  | Picture pasted into the app | The picture as it was pasted | Read and change it |
  | PDF with text, up to 5 MB | Its text and the file itself | Merge, split, stamp, convert |
  | Word (DOCX) or Excel (XLSX), up to 5 MB | Its text and the file itself | Read, edit, convert |
  | PDF, Word or Excel over 5 MB, or past 12 MB together in one message, or past what fits in the request beside the pictures | Its text only | Read the text. The answer says the file itself was too large to send. |
  | Scanned PDF (no text) | Its pages as JPEG pictures | Work on the pages as pictures, not on the PDF |
  | PowerPoint (PPTX) | Nothing: the app cannot attach it yet | Nothing yet. The server takes a PPTX when one arrives. |
  | A file attached in an earlier message | Its text only (the server keeps the text for follow-up questions, not the file) | Read the text. Attach the file again to work on it. |

- When only the text of a PDF, Word or Excel file arrived and the request
  needs the file itself, the answer says that this cannot be done with this
  file yet. It does not hand back a file rebuilt from the text as if it were
  the original.
- An app from before this change shows one file card per answer. It gets one
  file, as before: the first is sent and the answer names the others as not
  sent. Up to 4 PNG pictures still go out together, as with charts. It also
  sends no PDF, Word or Excel file, only the text.
- A PDF that carries a JavaScript or launch action can go into the job, but
  a file that still carries it is refused on the way out.
- The app sends the PDF, Word or Excel file itself only when code tasks are
  on for the organization (the app reads the switch with the company
  policies; an older server does not send it, so the app sends none). With
  code tasks off, a document goes as text, exactly as before.
- Request size: the server takes a request body of up to 25 MB
  (`BODY_LIMIT_JSON`); Caddy in front of it sets no limit of its own. The app
  counts the whole files against one budget of 20 MB for the whole request,
  pictures, screen capture and text included, and leaves out the whole files
  that do not fit (their text still goes, and the answer says the file was
  too large to send). A request over the server's limit, from any app,
  gets a plain message: the message is too large to send, attach fewer or
  smaller files (status 413, code `too_large`).
- The sandbox image must carry the runner from this change (image 1.3.0
  or later).
  The runner says what it can do in `/health` (`capabilities`, with
  `input_files`). Before a code task with a picture, PDF or Office file, the
  server reads it (kept for one minute). A runner without `input_files`, or
  one that does not answer, gets the text only, as before this change, and
  the answer tells the user that the server's sandbox needs an update before
  a program can work on the files themselves.
- Up to 4 runs per answer, 30 seconds and 1 GB per run. Runs count toward
  the same daily limit as data analysis (60 runs per user per day by
  default).
- The sandbox runs two jobs at once, for calculations and programs
  together. A company can use both while no other company waits; when
  another company has a job waiting, the next free slot goes to it
  (`SANDBOX_COMPANY_RUNS`, 1 by default). One company holds at most 5 of
  the 10 waiting places (`SANDBOX_COMPANY_WAITING`). Past that, or after a
  minute of waiting, a run gets the "busy" message.
- One sandbox use per answer: either a calculation or a program, not both.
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
- Made files carry no outside links. A PDF with a web link, or an Office
  file with a web link, is refused even though a link only opens when
  clicked. The refusal says that links are not allowed in made PDF files,
  and the program can write the address as plain text instead. Links
  inside the file (a table of contents, bookmarks) are fine.
- A designed page (`html_to_pdf`) keeps the words of a link and drops the
  link itself when it points at a web address, a mail address or a file, so
  the PDF is not refused. The program writes the address in the text when
  the reader needs it. Links inside the page stay. `plain_pdf` leaves links
  as they are, so a PDF that has outside links is still refused.
- A PDF saved with compressed object streams or a cross-reference stream is
  refused. reportlab, matplotlib and pypdf write plain files by default,
  with outlines, embedded fonts, pictures and form fields too. WeasyPrint
  and the Graphviz PDF output write object streams, so `html_to_pdf` and
  `dot_to` rewrite the PDF with pypdf inside the job before it is checked,
  and `plain_pdf("name.pdf")` does the same for any other PDF. A pypdf
  incremental save (`PdfWriter(..., incremental=True)`) adds a
  cross-reference stream and is refused: save the whole file.
- The PDF check reads the whole file, picture data included, so a PDF with
  a lot of picture data can be refused by mistake when that data happens to
  spell a short action name (`/JS`, `/AA`, `/3D`). In a test with reportlab,
  16 of 40 files with about 1 MB of picture data were refused and 0 of 40
  with about 70 KB. Smaller pictures make it unlikely.
- In a made CSV, a text cell that starts with `=`, `+`, `-` or `@` shows a
  leading `'` when the file is opened as plain text. When a row starts with
  a signed number and the row also has `(`, `|`, `!` or `#`, that first
  number gets the `'` too, because with another list separator the whole
  row could be read as one formula.
- Usage: each run is recorded in the usage ledger as `code_task`, apart from
  data analysis (`sandbox`).

## Related
- #182, #168, #172, #166, #220, the impact review "General sandbox" (PR #191)
- ADR 0048 (sandbox under gVisor), ADR 0038 (the model decides), ADR 0045 (no silent cuts)
- [Data analysis](data-analysis.md), [Files](files.md), [Company switches](company-switches.md)
