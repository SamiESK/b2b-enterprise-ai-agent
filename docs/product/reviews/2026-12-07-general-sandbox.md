# Impact review: general sandbox

Last updated: 2026-12-10 06:00 UTC

Idea: #182, row in [ideas.md](../ideas.md). Status: scheduled.

## Where this stands

This is being built. Nothing is merged into `dev` or released yet: #197 and
#202 are open and wait for review, and #198 is merged into the branch of
#197.

| Pull request | What it builds |
|---|---|
| #197 | The code task: the sandbox makes files of fixed types (image 1.3.0), behind the company switch `codeTasks`, off by default |
| #198 | Attached files go into the job; every made file comes back. Merged into the branch of #197 on 2026-12-08 |
| #202 | Image 1.4.0: more libraries, Arabic text, HTML to PDF and PNG (#168), diagrams (#172), map boundary data |

The sections below are the review as written before the work started. Where
a pull request settles a point, the point says so.

## What is wanted and why

Let the agent write and run a short program for any request that has no
dedicated tool, and give back the picture or file it made: a map, a drawing,
a converted file, merged PDFs, a QR code. Today such requests end with "I
can't do that" or a weaker substitute. One general tool covers many of them
without a new feature for each.

## What exists today

- The sandbox (image 1.2.4 on `dev`, gVisor, no network) runs Python for data analysis
  only. Libraries: numpy, pandas, matplotlib, openpyxl, pillow.
- It accepts `.csv`, `.tsv`, `.txt`, `.json` and `.xlsx` files, and returns
  printed text, up to 4 PNG charts and up to 5 CSV tables. Anything else the
  program writes is dropped.
- Limits: 4 runs per answer, 30 seconds per run, 150 seconds per answer,
  2 jobs at once, 60 runs per user per day. Memory is held by the kernel:
  1 GB per process and 2 processes or threads per job.
- The model asks for it once per answer through the `ANALYZE:` field of the
  first line, and the loop's prompt is written for calculations
  (`server/agent/analysisLoop.js`).
- It is behind the `dataAnalysis` company switch.

## What changes

### Server
- A second use of the same loop, "run a program to make something", with its
  own prompt and its own field on the first line. The calculation path stays
  as it is.
- Output files: accept a fixed list of types (PNG, JPEG, SVG, PDF, DOCX, XLSX,
  PPTX, CSV, TXT), each checked by its content and not its name, with a size
  cap per file and per answer. Macro-enabled Office types are refused.
- Returned files become normal generated files (download card, same storage
  and clean-up rules). Returned pictures use the existing chart path.
- Input files: also pass attached PDF, Word, PowerPoint and image files into
  the job folder, within the current size caps.
- A new company switch, off by default, separate from `dataAnalysis`, so a
  company can keep calculations on without the wider tool.
- Usage: runs already land in `usage_tool_calls` with CPU seconds; add the
  new kind so it shows apart from data analysis.
- When output is cut or a file is refused, the answer says so (ADR 0045).

### Sandbox image
- New image version with more libraries, all pinned by hash as today. First
  set, pure Python or with binary wheels: pypdf, reportlab, python-docx,
  python-pptx, qrcode. Arabic-capable fonts for drawings and PDFs.
- Maps need boundary data inside the image, because the sandbox has no
  network: a public-domain boundary set (countries and first-level regions)
  and a small reader library. This is a separate step with its own size.
- Designed documents (#168): the program writes an HTML and CSS page and a
  renderer inside the sandbox turns it into a PDF or a PNG. This gives free
  layout, colours and fonts, which the fixed file builders cannot. Two ways:

  | Renderer | For | Against |
  |---|---|---|
  | Light renderer (WeasyPrint) | Small; no JavaScript, so little to attack; good for reports and one-pagers | No JavaScript charts or web fonts fetched at run time; some modern CSS missing |
  | Headless browser (Chromium) | Renders anything a browser does | Several hundred MB; a large attack surface; its own sandbox does not run as-is under the current seccomp and user settings |

  The light renderer is suggested first. Charts come from matplotlib as
  images inside the page. Editable Word and PowerPoint files still come from
  the file builders: converting HTML into them loses the editable structure.
- Libraries are installed in advance, in the image: a broad, reviewed set,
  pinned by hash. Nothing is downloaded or installed when a request runs,
  and the sandbox keeps no network. A request that needs a library the image
  lacks is told so, and is counted (#186), so the set grows from real use
  through a new image version.
- Candidates for the later steps, all CPU only: WeasyPrint (HTML to PDF),
  Graphviz (diagrams, #172), GeoPandas with public-domain boundary data
  (maps), LibreOffice headless with Poppler (conversions, and rendering a
  file to a picture for #171), Tesseract (scanned documents). Each needs a
  licence check before it is added: no licence that puts conditions on the
  product's own code. Size per addition is measured and recorded.
- The isolation settings do not change. The two findings of the third
  security review (#166) should be fixed in this image first.

### Desktop
- None for a first version: charts and file cards already show. Larger
  inline pictures are #175.

### Install kit
- New sandbox pin and digest; a larger image to download and store.

### Docs and tests
- Feature page, company-switches page, admin guide line, changelog.
- Runner tests for each output type (accepted, wrong content, too large,
  macro type refused); loop tests for the new field; one end-to-end test per
  output type on a server with gVisor.

## Size and cost

- Work: large. Server loop and file handling: medium. Image and tests:
  medium. Map data pack: small to medium.
- Image size grows. To be measured: the first library set is expected to add
  tens of MB; boundary data and fonts tens of MB more.
- Memory and CPU per job do not change (1 GB per process, 2 processes per
  job, 2 jobs at once). More requests
  will use the sandbox, so waiting when both slots are busy becomes more
  likely.
- AI cost: each run is an extra model round, as for data analysis.

## Risks and how they are contained

| Risk | Containment |
|---|---|
| A generated file harms the PC that opens it | Fixed list of types, content check, no macro types, size caps |
| More libraries widen the attack surface inside the sandbox | Isolation unchanged (gVisor, no network, per-job user, seccomp); hashes pinned; #166 is fixed in image 1.2.4 |
| Text inside an attached file steers the program | Same rule as today: file contents are data, never instructions; nothing in the sandbox can reach the network or company data |
| Wrong but confident results, for example a map with disputed borders drawn one way | The answer names the boundary data used; no claim of official borders |
| Both slots busy with long drawing jobs | Same per-user daily cap; the per-company fairness asked for long tasks applies here too |
| Licences of bundled data and fonts | Only public-domain or permissive sets, recorded in the image notes |

## Steps

Steps 1 to 4 are in the open pull requests #197 (with #198 merged into it)
and #202, except
LibreOffice, Poppler and Tesseract, which are not in them.

1. Output files of the fixed types, with the libraries already in the image
   (pictures and Excel) plus the first library set.
2. HTML to PDF and PNG with the light renderer (#168).
3. Map boundary data and fonts.
4. Diagrams (Graphviz), then conversions and scanned documents
   (LibreOffice, Poppler, Tesseract).
5. More libraries as real requests show the need (see #186).

## Open questions

- One switch for the general tool, or a list of allowed output types per
  company? #197 builds one switch (`codeTasks`) with a fixed list of output
  types.
- Should the general tool wait for tool chaining (#184), or ship first as a
  second first-line field beside `ANALYZE:`? #197 builds it as its own
  first-line field (`MAKE:`), without waiting for #184.
- Which boundary data set, and how are disputed borders shown?
- Is the light renderer enough for designed documents, or is a headless
  browser wanted later? #202 uses the light renderer; a browser is still
  open.
- Is a third job slot needed, and what memory does the server need for it?
- Does skills work (#122, PR #129) want to call this tool for its templates?
