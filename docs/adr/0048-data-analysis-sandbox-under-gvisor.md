# ADR 0048: Data analysis runs in a sandbox container under gVisor

Date: 2026-12-04 · Status: Proposed (not yet reviewed by Sami)

Last updated: 2026-12-10 05:48 UTC

## Context

The agent could not calculate over a spreadsheet or draw a chart. Asked for
"total sales by region, and a chart", it guessed from the text, and the
numbers could be wrong (issue #23). Doing this well means running code that
the chat model writes. That code is untrusted: the model can be steered by
text in a file, a web page or an email.

The code must run on the client's own server, so the data stays there. It
must not be able to reach the network, the database, the keys or the rest of
the stack. It must work with any chat model (model-neutral), not only with a
provider's own code tool.

The brief is `docs/product/briefs/2026-12-04-data-analysis-sandbox.md`. The
code came in PR #39, the isolation fixes in PR #41, and the gVisor socket fix
in PR #55.

## Decision

**A separate `sandbox` container runs the code, under gVisor.**
`infra/onprem/stack/compose.onprem.yaml` adds the service with
`runtime: runsc` (gVisor's runtime, a kernel in user space between the code
and the host kernel). The image is `infra/sandbox` (Python with pandas,
numpy, matplotlib and openpyxl), built and published by
`.github/workflows/sandbox-image.yml`. `qm-onprem gvisor` installs runsc from
its signed apt release and adds it to Docker; `qm-onprem sandbox` pulls the
image, starts it and checks its health.

**No network, no secrets.** The container has `network_mode: none` and
`ipc: none`. Its file system is read-only. It holds no keys, settings or
database access. The API reaches it only through a Unix socket in a small
shared volume (`sandbox-sock`, `SANDBOX_URL=unix:/run/sandbox/runner.sock`),
which only the API's user can open. The API never gets the Docker socket.

**Each job is walled off from the others.** `infra/sandbox/runner.py` runs
each job as a new user from a pool, in a fresh folder on its slot's own
256 MB memory disk. All capabilities are dropped except the five the runner
needs to switch users and kill a job (CHOWN, DAC_OVERRIDE, SETUID, SETGID,
KILL), with `no-new-privileges`. A job has 30 seconds, 1 GB per process and
2 processes or threads, held by the kernel (RLIMIT_AS and RLIMIT_NPROC), so
two jobs together never hold more than 4 GB. The runner refuses to start if
jobs x processes x memory is above `SANDBOX_TOTAL_RSS_MB`. The container gets
that plus 1.5 GB (job disks, runner, gVisor): `qm-onprem` sets it to a
quarter of the server's memory, at least 5.5 GB and at most 8 GB. A watchdog
also stops a job whose processes use more than 1.5 GB together, and the
biggest job when all jobs together pass the shared cap. A seccomp filter
refuses System V IPC and memory files, whose memory is not in a process's
address space. After the job, the runner kills every process of that user and
checks none is left before it reads a result. If it cannot confirm this, the
job fails (fail closed) and that user is never used again.

**Runtimes.** CI runs the isolation tests under runsc and under runc.
`qm-onprem` does not start the sandbox under runc unless
`SANDBOX_ALLOW_RUNC=1`. Under gVisor the container's `pids_limit` counts
gVisor's host threads, and reaching it stops the whole sandbox; the job's own
process limit keeps jobs far below it.

**The image is pinned.** The stack's `sandbox.pin` holds the version, registry
digest and config digest; the image is pulled and run by digest, and
published only from a `sandbox-v<version>` tag on `dev` (two-step release,
PR #106).

**The model calls it as a plain function tool.** `server/agent/analysisLoop.js`
and `server/sandboxClient.js` give the chat model a standard tool, so any
model can use it. At most two jobs run at a time from the API, and more wait
in a short queue. Results (numbers, tables, PNG charts) come back size-checked
and are treated as untrusted data in the answer. The API waits 75 seconds
from when the job is sent (longer than the sandbox's worst case); waiting for
a free slot has its own limit. When the API gives up, it hangs up, the runner
stops the job, and the run is not counted against the daily limit, unless its
result had started to arrive.

**Off until switched on.** The `dataAnalysis` company switch is off unless
set with `qm-onprem feature dataAnalysis on`.

## Consequences

- Code from the model never runs in the API process or on the host kernel
  directly. A break-out must get past both the runner's per-job user and
  gVisor.
- The server needs gVisor installed. If it is missing, the rest of an install
  still finishes and `qm-onprem status` warns.
- Jobs can still see the process list in `/proc` (names and owners, not each
  other's files). Hiding it is not available in a container.
- Data in part 1 is only chat attachments and files from earlier in the chat.
  Drive, OneDrive, SharePoint and company MCP data are a later part.

## Open points

These must be settled before this ADR is accepted:

- **Sandbox 1.2.2 release.** The runner changes from #88 reach a server only
  after `sandbox-v1.2.2` is published and the pin pull request lands. No
  client bundle is packed between #88 merging and that pin pull request: the
  1.2.1 runner with the new compose settings is untested.
- A third security review is still to be done before the switch is turned on
  for a client.

## Addendum, 2026-12-07: namespaces are refused (third security review)

The third security review (issue #166) found that a job could make a user
namespace and a mount namespace, mount its own memory disk and write to it.
That memory is not in a process's address space, so the 1 GB limit, the
watchdog and the slot disk did not count it. One job could hold far more
than its limit and bring the sandbox container to its memory cap. No data
was exposed.

The seccomp filter in `infra/sandbox/bootstrap.py` now also refuses:

- `unshare` and `setns` (EPERM);
- `clone` when any namespace flag is set (mask `0x7E020080`: mount, cgroup,
  UTS, IPC, user, PID, network and time) (EPERM);
- `clone3` (ENOSYS), because its flags sit in memory the filter cannot read.
  libc then falls back to `clone`, so threads and child processes still
  start.

This is the same kind of rule as the one for System V IPC and memory files:
it closes memory that the limits cannot see. gVisor, no network, the per-job
user and the other limits are unchanged.

The same review found that a folder named like a result file (`x.csv`,
`x.png`) made the runner answer 500 and left one file handle open. The
runner now checks that an entry is a regular file before it reads it, and
closes the handle on every path. Such a folder is counted as a dropped
result.

Tests: `infra/sandbox/test_runner.py` checks the filter's program, and inside
the image (under runsc and under runc in CI) that `unshare`, `setns`,
`clone3` and `clone` with each namespace flag fail in a job while a thread
still starts.

## Addendum, 2026-12-07: the sandbox also gives back files (image 1.3.0)

The same sandbox now serves a second use, code tasks (#182): a program that
makes a picture or a file. The isolation is the same for both uses: gVisor,
no network, a new user per job, the seccomp filter and the limits above.

What is new is on the way out. When the API asks for files, the runner reads
each file the job left with the same no-follow, regular-file-only read as
for charts, and checks it by its content: PNG, JPEG, SVG, PDF, DOCX, XLSX,
PPTX, CSV and TXT only. It refuses a file over `SANDBOX_OUT_FILE_BYTES`
(5 MB), more than `SANDBOX_MAX_OUT_FILES` (5) files, files past
`SANDBOX_OUT_TOTAL_BYTES` (8 MB) together, and content that can run or
reach outside the file when it is opened (#220):

- Office: macros; any relationship with `TargetMode="External"` (web links
  included); remote or attached templates, frames, sub-documents, external
  workbook links, data connections and query tables; OLE objects, ActiveX
  parts and controls, add-ins (web extensions and their task panes, by
  relationship, content type or part), and any other embedded part except
  a Word, Excel or PowerPoint package, which is checked the same way one
  level down; fields
  that call out (DDE, INCLUDE*, IMPORT, LINK, HYPERLINK, DATABASE) read
  across runs, with comments removed and character references decoded;
  formulas and defined names that call out (DDE `|`, WEBSERVICE, IMAGE,
  HYPERLINK, RTD, CALL, REGISTER); slide actions other than jumps between
  slides; and XML with a DOCTYPE, an entity or CDATA, looked for in the
  decoded text. Parts are read in UTF-8 or UTF-16 (a UTF-32 part is
  refused), with a 32 MB cap on one part and 64 MB on what is unpacked in
  all. Comments and processing instructions are removed in one pass, and
  no check reads past the next `<` inside a tag, so the time stays linear
  in the size of the part.
- PDF: name escapes (`#xx`) are decoded first, then any JavaScript, launch,
  URI, form submit or import, remote go-to, thread, sound, movie,
  rendition, rich media, 3D, XFA, embedded or attached file, `/AA`, or an
  `/OpenAction` that is not a plain destination array is refused. A PDF
  that is encrypted, or has object streams or cross-reference streams, is
  refused as not checkable. Objects inside a compressed object stream are
  only reachable through those streams, so refusing them leaves every
  object in plain sight. This was chosen over unpacking the streams in the
  runner (pypdf or our own decoder) because it adds no PDF parser to the
  trusted side, and none of the libraries in the image write object
  streams. A viewer does not need `/Type /ObjStm` or `/Type /XRef` to use
  such a stream, so the names alone are not trusted: the file must have a
  `startxref`, every `startxref` and every `/Prev` number must point at a
  plain `xref` table, a trailer's `/Prev` must be a number, and a stream
  whose dictionary has `/N` with `/First`, or `/W` with `/Size`, is
  refused. The dictionaries are read with a small tokenizer (strings,
  comments, name escapes) that has a work budget; past the budget the file
  is refused. Web links (`/URI`) stay refused: made files carry no outside
  links.
  WeasyPrint and the Graphviz PDF output write object streams, so the
  helpers `html_to_pdf` and `dot_to` rewrite their PDF with pypdf inside
  the job, and `plain_pdf` does it for any other PDF. `html_to_pdf` and
  `dot_to` also drop link annotations that point outside the page (web,
  mail, file), so the words stay and the PDF is not refused; links inside
  the page stay.
- SVG: a script or a reference outside the file (`url(` to anything but
  `#`, and any `image-set(`).
- CSV: a file is not refused for its cells. A cell that starts with `=`,
  `+`, `-` or `@` (or their full-width forms) and is not a number gets a
  `'` in front, under comma, semicolon, tab and the separator a first line
  `sep=` names. The rest of the file is kept byte for byte. A cell that
  holds a separator and starts with a number is left alone unless it has
  `(`, `|`, `!` or `#`, which a call or an outside reference needs. The
  file is refused only when it still has such a cell after the change, or
  when `sep=` names a letter, a digit, a quote or a formula sign.

Each refusal is returned with the file's name and a reason, so the answer
can say it. The API runs the same content checks again
(`server/fileChecks.js`), not only the type and size, before it keeps or
sends a file. A job that does not ask for files is answered exactly as
before.

A code task can also bring the user's own files into the job (#182). When
the API asks for it (`"input_files": true`), the runner takes pictures (PNG,
JPEG, GIF, WebP), PDF, DOCX, XLSX and PPTX files beside the text files, and
checks each one by its content with the same code as on the way out, but
only for its type and for macros: the link, object, action and formula
checks of #220 are left out for inputs, because nothing opens an input
except the program, which has no network, and every file the program makes
from it, a copy included, gets the full checks on the way out. The API does
the same (`server/agent/codeInputs.js` calls `fileChecks.officeType` with
`deep: false`). It leaves out other content, an Office file with macros, a file over
`SANDBOX_IN_FILE_BYTES` (10 MB), more than `SANDBOX_MAX_IN_FILES` (12)
files, and files past `SANDBOX_IN_TOTAL_BYTES` (20 MB) together, and returns
each with its name and a reason. A name must pass the same name rule as
before; two files with one name are both written, the second under a new
name, and no file is ever written over another. The files are data inside
the job folder and nothing else changes: the same user per job, no network,
the same filter and limits. A job that does not ask for this is checked by
the old rules, unchanged. The runner lists what it can do in `/health`
(`"capabilities": ["output_files", "input_files"]`, from image 1.3.0). The
API reads that before it sends a picture, PDF or Office file, and sends an
older runner, which would refuse those names, the text files only.

The image adds pypdf, reportlab, python-docx, python-pptx and qrcode, with
lxml, charset-normalizer, typing-extensions and xlsxwriter as their
dependencies, all pinned by hash. More code inside the sandbox is more code
a job can attack, but only inside the same walls.

The `codeTasks` company switch is separate from `dataAnalysis` and off
unless set.

## Addendum, 2026-12-07: libraries are installed in advance (image 1.4.0)

Code tasks need more than the first library set: designed pages (#168),
diagrams (#172), maps and Arabic text (#182). The decision is to put a
broad, reviewed set into the image in advance. Nothing is downloaded or
installed when a request runs, and the sandbox still has no network. A
request that needs something the image lacks is told so.

What image 1.4.0 adds:

- Libraries: scipy, scikit-learn, statsmodels, sympy, networkx, seaborn,
  duckdb, pdfplumber, beautifulsoup4, jinja2, tabulate, python-barcode,
  arabic-reshaper and python-bidi, with the dependencies they need.
- HTML to PDF and PNG: WeasyPrint with Pango, HarfBuzz and fontconfig. A PDF
  page becomes a PNG through PDFium, which pdfplumber already brings.
- Diagrams: Graphviz and the `graphviz` Python package.
- Maps: Natural Earth 5.1.2 countries (1:50m) and first-level regions
  (1:10m) in `/opt/naturalearth`, read with pyshp and shapely. geopandas was
  left out: it adds about 146 MB against 10 MB.
- Fonts: Noto Sans, Noto Naskh Arabic and Noto Sans Arabic.
- `sandbox_tools.py`, a small helper module for jobs.

Python packages are pinned by hash and the map files by commit and SHA-256.
System packages are pinned by version and come from one dated Debian
snapshot (see "Updating the image's system packages" below), so the same
commit builds the same image. Versions, licences and sizes are in
`infra/sandbox/THIRD_PARTY.md`. The image grows from 562 MB to 1.35 GB.

Why the isolation is unchanged:

- gVisor, no network, the read-only file system, the per-job user, the
  seccomp filter, the limits (30 seconds, 1 GB, 2 processes or threads) and
  the checks on returned files are the same. `bootstrap.py` is not changed.
  `runner.py` gets one more environment variable for the job
  (`JOBLIB_MULTIPROCESSING=0`, which stops a warning).
- A job still cannot start a child process, so the `dot` program is not
  used. `sandbox_tools.dot_to` loads the Graphviz libraries into the job's
  own process. With the audit hook off, `dot` as a child also fails: it is
  the job's second process and its first thread would be a third.
- Pango starts two short threads for every font lookup, which is one more
  than a job may have. The limit was not raised. A small library
  (`pango_threads.c`, loaded before Pango) runs these two lookups on the
  calling thread. After a page or a diagram is drawn the job has one thread
  (tested).
- WeasyPrint's default loader is replaced in the image by one that reads
  only `data:` URLs and files inside the job's folder, and never opens a
  network address. `sandbox_tools.html_to_pdf` uses it, and so does a
  program that calls WeasyPrint directly without naming a loader. A program
  can pass its own loader; it is then still bound by the job's walls: no
  network, and only the files the job's own user may read.
- WeasyPrint needs cffi. With cffi a job can call native code without
  passing the Python audit hook (the hook stops `ctypes`, child processes
  and sockets at the Python level). The hook was never the wall: the
  isolation tests have always run with the hook off. A new test calls
  `socket`, `fork`, `unshare`, `memfd_create` and `shmget` through cffi
  inside a job and checks that the kernel-level walls answer as before.
- More code in the image is more code a job can attack, but only inside the
  same walls. No GPL, AGPL or SSPL library is linked. Debian's `libgvc6`
  package needs libgd, which brings libx265 (GPL-2.0), so that package is
  installed only in a builder stage. The image gets Graphviz's main library,
  four plugins (core, dot, neato, pango) and the `dot` program copied from
  there, without the gd plugin. The build fails if libx265, libgd or libheif
  is in the image, and if `dpkg --audit` or `apt-get check` reports a
  problem.

Tests: `infra/sandbox/test_libs.py` runs inside the image in CI, under runsc
and under runc, with the server's container settings. Every job goes through
the runner as its own user, and every result comes back through the checks
on returned files.

### Updating the image's system packages

The system packages come from `snapshot.debian.org` at one fixed date. The
date is `DEBIAN_SNAPSHOT` at the top of `infra/sandbox/Dockerfile`
(`20261123T000000Z`, the date the base Python image itself was built from).
Both stages of the build use it. Package signatures are still checked with
Debian's keyring; only the "this list is too old" check is off, because a
snapshot is old on purpose.

To move it forward, in a pull request of its own:

1. Set `DEBIAN_SNAPSHOT` to the new date. When the base image
   (`PYTHON_IMAGE`) is raised too, use the date written in its
   `/etc/apt/sources.list.d/debian.sources`.
2. Build. A pinned version that the new date no longer has stops the build
   with the package's name. Raise that pin to the version the snapshot has
   (`apt-cache policy <package>` in the base stage shows it).
3. Check that the build's own checks pass (no libx265, libgd or libheif,
   `dpkg --audit`, `apt-get check`) and that `test_runner.py` and
   `test_libs.py` pass under runsc and under runc. CI does both.
4. Update the versions and sizes in `infra/sandbox/THIRD_PARTY.md`, raise
   `infra/sandbox/VERSION`, and note the change in the changelog.

A weekly CI run (Monday 03:17 UTC, `sandbox-image.yml`) builds the image
from `dev` and runs the same tests. It publishes nothing. It shows whether
the snapshot, PyPI, the map files and the pinned gVisor release can still be
fetched, and whether the tests still pass on GitHub's current runners.
