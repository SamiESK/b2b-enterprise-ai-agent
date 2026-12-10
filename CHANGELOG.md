# Changelog

What changed in this repository, in plain language, newest first. Git and the
pull requests hold the detail (who, when, the code); this file says what a
change means for the clients.

## How to use it

- Every pull request into `dev` adds one entry under **Unreleased**, in the
  same pull request as the change.
- For a release, rename **Unreleased** to the version and date (for example
  `## v1.9.0, 2026-12-10`) in its own pull request, start a new, empty
  **Unreleased** above it, then tag that commit `v1.9.0`; the GitHub release
  takes its notes from this section.
- Dates are UTC. Keep an entry to a few lines.

An entry:

```
### 2026-12-03  Short title of the change
- Requested by: GOFSCO | MODHS | all | internal
- Area: server | desktop | admin | infra | clients | docs
- Needs: server update | app update | a setting | nothing
- Effect: what people will notice
- Pull request: #12
```

## Unreleased

### 2026-12-04  Arabic: answers in the user's language, Arabic keyword search, right-to-left files
- Requested by: GOFSCO
- Area: server
- Needs: server update; the `arabicText` switch on (`qm-onprem feature arabicText on`) for the search and file parts
- Effect: The AI is told to answer the user in the language they wrote in (any language); a draft, reply or fix of existing text keeps the language of the thread or text unless the user names one. With the switch on: memory and notes keyword search work in Arabic (normalized spelling; search indexes are built concurrently, without rewriting any table, and only on a server where a company has the switch on); made Word, PowerPoint and Excel files set mainly Arabic text right-to-left, with Arial for Arabic words in PowerPoint (a deck with no Arabic is made exactly as before); made PDFs draw Arabic readably with an embedded Noto Naskh Arabic font, and split a word too wide for its line or table cell, such as a long link, by letters; company Word and Excel templates filled with Arabic follow the same right-to-left rule (a template filled with no Arabic is made exactly as before); the newer layout parts and brand kit fonts keep Arabic letters in an Arabic font, and an Arabic brand footer on slides is right-aligned in Arial; a search index build that times out is tried again in the background without a restart. Off by default: files and search are as before, and no search index is built. Issues #120, #218.
- Pull request: #127

### 2026-12-07  Skill proposals: a solved request can become an approved skill (server)
- Requested by: internal
- Area: server, infra
- Needs: server update; the new stack bundle for `qm-onprem skill-proposals`; the switches `skillProposals`, `dataAnalysis` and `skills` turned on
- Effect: Nothing changes until the switch is on. Then the program of the last run that worked in a calculation is kept as a proposal: the cleaned program, a one-line description the model writes from the program alone, input and output kinds and the columns it uses. Never the request, the answer, the data or the file names; text values in the program (names, emails, phone numbers, ids, in any script or letter case) are replaced by `value_1` and so on, numbers of four or more digits by `number_1` and so on, and the variable names the program sets by `var_1` and so on; code inside f-strings and query strings is kept and only its text is taken out. A program with a written-out list of data, or whose text cannot be told apart from its code, is not kept at all (only counted). Column headers, attribute, keyword, function and parameter names (apart from runs of five or more digits in them, which become `number_1` and so on) and numbers of up to three digits stay as written, and the admin sees a note saying so with the program. The person sees a step with the answer only when the program was kept or is already waiting for review ("Program kept for an admin to review as a company skill"), never when it was already approved or rejected, the list is full or it could not be stored; it is never part of the answer text, so it is not pasted and does not sit inside a cut answer. Invisible direction characters are removed from programs, descriptions and names (#214). Admins (or the provider with `qm-onprem skill-proposals`) approve one as a new skill or a new version, writing the description themselves, or reject it. A new version is built from the published one and is refused while the skill has an unpublished draft or is archived (#214). A reject that comes after an approve of the same proposal is refused and not logged. An approved skill's program runs first, as a normal sandbox run, when the skill is used; its column names are not put into the skill's instructions, and the text inside the program is marked as data, never instructions. Proposals go with the person, the company and "Wipe All Data", and after 30 days unseen. Part of #187.
- Pull request: #209

### 2026-12-04  Company skills (server)
- Requested by: internal
- Area: server, infra
- Needs: server update; the new stack bundle for `qm-onprem skill`; the switch `skills` turned on; admin screens come in a later desktop build
- Effect: Nothing changes until the switch is on. Then a company's admins (or the provider with `qm-onprem skill` or the staff API) write skills: when to use it, instructions, reference text and Word, Excel or PowerPoint templates, published as versions that never change. The agent sees a short list of skills, asks for one with a new `SKILL:` header field (or gets it straight from a library prompt's `skillId`), follows its instructions, and fills the company's Word or Excel template or uses its PowerPoint look. Templates with macros, external links, Word fields or Excel formulas that reach outside the file, or embedded objects are refused at upload, naming what was found, and checked again each time a file is built from them (#219). The Word field check reads the file's markup the way Word does: field names written as CDATA, without a prefix, split by comments or hidden characters, partly built by another field, saved as UTF-16 or put in a part with another name or place are refused too, and a part that cannot be read for checking is refused (#219). A saved file is rebuilt from its template only while the skill is published with that version and the switch is on; Continue keeps the skill the cut answer used (#219). Each use is a usage ledger row. Deleting the account of an admin who wrote a published version keeps the version and clears only its author (#140). Closes #122.
- Pull request: #129

## v1.2.0-rc.3, 2026-12-09

### 2026-12-09  On-prem servers run sandbox 1.2.4
- Requested by: internal
- Area: infra
- Needs: server update to a release with this pin (the new stack bundle)
- Effect: `infra/onprem/stack/sandbox.pin` names sandbox 1.2.4 (published from `sandbox-v1.2.4` after approval), which carries the two sandbox fixes below.
- Pull request: #235

### 2026-12-08  Sandbox: a job cannot step outside its memory limit
- Requested by: internal (third security review)
- Area: infra
- Needs: a new sandbox image (1.2.4), then a server update
- Effect: a calculation can no longer make its own namespace and memory disk, which the per-job memory limits did not count; one job could use memory up to the sandbox's cap and end other people's running calculations. A job that leaves a folder named like a result file (x.csv, x.png) no longer makes the run fail with an error.
- Issue: #166
- Pull request: #232

### 2026-12-08  Sandbox: two jobs are no longer both stopped when one is enough
- Needs: a new sandbox image (1.2.3), then a server update
- Effect: when two calculations together go over the sandbox's shared memory limit, one is stopped and the other goes on. Before, two jobs of almost the same size could both be stopped, because each job's watchdog chose on its own reading. A test that failed at random for this reason now holds.
- Issue: #230
- Pull request: #231

### 2026-12-07  Data analysis: a run ends within the answer's time limit
- Effect: a calculation run no longer goes past the answer's own time limit when counting it against the daily limit is slow, and a run is not started, and is given back, when that count leaves too little time. A timing test that failed at random on slow machines is fixed.
- Issue: #200, #217. Pull request: #201

### 2026-12-07  Long calculations: data analysis runs in the background
- Needs: server update, with both `dataAnalysis` and `longTasks` on; no app update (the app does not show the chart files of a background calculation yet)
- Effect: When a calculation does not fit in one answer (for example a year of records with a forecast), the AI that writes it can hand it to a background job. The chat answer says so; the job runs the same calculation with up to 10 runs and 15 minutes (each run keeps the sandbox's 30 second limit), adds the answer to the chat and leaves a notice in the bell. Charts and tables are saved as files for 24 hours and listed in the answer; every cut is said. Runs count against the same daily limit; at most 1 background calculation per person and 2 per company at once; a background job uses at most one of the sandbox's 2 slots and only when no normal request waits. Cancel stops the run in the sandbox. Deleting a chat deletes its long tasks and their files, also when the job is saving them at that moment. The start check takes one database connection in one short transaction, so many starts at once cannot stall the connection pool; a start that waits over 5 seconds is refused with a plain line. The task list no longer loads the jobs' data files. Part of #167; review fixes #216.
- Pull request: #210

### 2026-12-04  Long tasks: data source jobs run in the background on the server
- Needs: server update and `qm-onprem feature longTasks on`; no app update (a job card with progress and Cancel comes with a later app build)
- Effect: Behind a new company switch `longTasks`, off by default, so nothing changes until it is turned on. When a company data source answers that a request will take minutes (a small job object, or MCP Tasks when the source declares them), the chat answer says the job started; a runner on the server waits for the source, writes the answer with one AI call, adds it to the chat and leaves a notice in the bell. Jobs are kept in Postgres with leases and a checkpoint per step, so a restart or update pauses them and they continue. Limits: 4 jobs at once on the server, 3 per company, 1 per person (3 waiting), 15 minutes and $0.50 per job; an unknown model price stops the job. When the company's monthly AI budget is reached, no job starts and a running job stops after its current step, and the user is told to ask an admin; normal chats are not blocked. Every call is in the usage ledger under the job's id. Issue #123.
- Pull request: #126

### 2026-12-07  Tool catalogue: the AI loads only the tools a question needs
- Requested by: internal
- Area: server
- Needs: server update; no switch
- Effect: When the tools one question could use are described in more than 12,000 characters (about 3,000 tokens), the lookup step first gets a short catalogue (each tool's name and one line, grouped by calendar, mail, files, notes, meetings, memory, web pages, library and each data source) and a `findTools` tool, and only the tools it loads are sent after that. With two data sources of 9 and 30 tools the first step sends about 4,900 characters of tools instead of 27,600, and the next about 10,400 when one source is loaded. Smaller setups (no data source; Microsoft 365, calendar and library) send exactly what they sent before. Loading tools counts as a step, not a round. Switched-off tools are never listed. `STEP_TOOLS_CATALOGUE_CHARS` changes the size. Issue #188
- Pull request: #207

### 2026-12-07  Tool chaining, lane 1: calculations on looked-up data
- Requested by: GOFSCO
- Needs: server update | a setting
- Effect: with the new company switch `toolChaining` on (and data analysis on), a lookup can calculate and chart what it found in the same answer, for example work orders per month from a data source as a chart. The data goes to the sandbox from the server, not through the AI. A lookup keeps its normal 20 second budget unless it runs a calculation (then up to 2 minutes). Charts from a lookup and from a calculation on attached files in the same answer both go with it, at most 4 in all. With the switch off nothing changes.
- Pull request: #203 (review fixes: #225)

### 2026-12-07  Links to PDF and Office files are read, and a linked image can go in a file
- Needs: server update, a setting (`qm-onprem feature webFiles on`)
- Effect: with the Web files switch on, a link the user gives to a PDF, Word, Excel or PowerPoint file is read like a web page, and a linked image can be placed in a file the agent makes in the same answer, at the image index the agent is given. A file read ends within the lookup's time limit, and the server parses one linked file at a time (`WEB_FILE_READS_MAX`). Off by default; nothing changes while it is off.
- Issue: #183, #224
- Pull request: #192

### 2026-12-07  Web search: blocked and preferred sites, location, better sources
- Area: server | infra
- Effect: Each company can block sites from web search, name sites to look at first, and set a country and city for local results (`qm-onprem web-search`). Answers now cite the original publisher over an aggregator or re-post, use more than one outlet for news, and show the same story from the same publisher once. With no settings, the request to the AI provider is unchanged.
- Pull request: #205

### 2026-12-07  Brand kit: company logo, colours and fonts in generated files
- Area: server | infra | docs
- Needs: server update and the new stack bundle (for qm-onprem); an app update for downloads from history to carry the kit
- Effect: A company can have a brand kit: a logo, a primary and an accent colour, a heading and a body font, and a short footer line. While it is on, every Word, PDF, PowerPoint and Excel file the agent makes for that company's people uses it without being asked. It is set with `qm-onprem brand` or the admin API; there is no app screen yet. A company with no kit sees no change: its files are the same as before. Files made again later keep the kit: Save to Drive or email after the 24-hour copy is gone, and a download from chat history in the app, which now asks the server to build the file. If the server cannot be reached the app builds it on the computer without the kit and says so.
- Issue: #169, #223
- Pull request: #199

### 2026-12-07  Editable diagrams in PowerPoint and Word
- Area: server | desktop | docs
- Needs: server update, app update
- Effect: A slide or a Word section can hold a flow chart, org chart, timeline, cycle, layer diagram or 2x2 matrix. In PowerPoint every box and arrow is a real shape that can be clicked and edited, in the deck colours. In Word the diagram is built as a table. A diagram that is too big or broken becomes a bullet list and the answer says why. Files without a diagram look as before.
- Issue: #173, #172
- Pull request: #206

### 2026-12-07  Richer Word and PowerPoint layouts, real tables, honest page counts
- Area: server | docs
- Needs: server update
- Effect: Word files can have heading levels, bullet and numbered lists, a table of contents, callouts, quotes, key figures, a page header and footer with page numbers, landscape sections and styled tables. Decks can use slide layouts (two columns, big number, picture, table, chart and more) and one theme of colours and fonts. All of it stays editable in Word and PowerPoint. A table the AI wrote as lines with "|" is now a real table and appears once. "Add a title page" in a PDF or Word file makes a page of its own, and when a PDF cannot have the number of pages asked for, the answer says how many it has. Key figures and big numbers follow the chart rule: they hold only numbers someone gave or a source holds, never made-up ones. A Word table of contents lists the headings on opening without asking to update fields. Two plain lines with a "|" stay text. Files that use none of this look as before.
- Issue: #170, #179, #180, #154, #222
- Pull request: #195

### 2026-12-07  Pictures and charts shown in the answer
- Area: server, desktop
- Effect: a chart made by data analysis shows as a picture under the answer, in the Chats view and the strip, instead of only as a file to download. A click opens it larger, with Save and Copy. Reopening the chat shows the pictures again for 24 hours; after that a placeholder says the picture is no longer kept. An older app with the new server still gets the file card; the new app with an older server works as before.
- Pull request: #196

### 2026-12-07  Canvas, step 1: a document beside the chat, changed in place
- Needs: server update, app update; then the company switch `canvas` on
- Effect: Nothing changes until the switch `canvas` is on (off by default). Then the Chats view has a canvas: one working document per chat, shown as formatted text beside the chat. The person types in it, and the agent changes it in place (whole sections by heading, or the whole document) instead of making a new file for each change; the answer says in a line what changed. Each change is a new version kept on the server with the chat; Back and Next show earlier versions and one can be made current again. Export to Word or PDF; a file the agent made in the last 24 hours opens in the canvas (also from the strip). Limits `CANVAS_MAX_CHARS` (100,000) and `CANVAS_MAX_VERSIONS` (50); a change over the limit is refused, and dropped old versions are named. Deleted with the chat, the person and the company. Tables are view only in step 1. Issue #185.
- Pull request: #211

### 2026-12-07  Count of requests the agent could not do
- Area: server | admin
- Needs: server update (adds one table at start); the Usage section of the admin web page must be on to see it
- Effect: when the agent says it cannot do something, or gives a weaker answer in its place, the server counts it by kind of request (image, diagram, file conversion and so on). Admins see the counts per kind in the Usage section of the admin web page. The question and the answer are not kept.
- Issue: #186
- Pull request: #193

### 2026-12-05  Central logging, phase 1: log store, collector and search screen on the on-prem server
- Area: infra
- Needs: the new stack bundle (for qm-onprem and the compose files); then `qm-onprem central-logs on`
- Effect: Nothing changes until the operator turns it on (off by default, on-prem servers only). Then every container's log and the proxy's access log go into a log store on the server (Loki, collected by Grafana Alloy), kept 30 days with a disk ceiling (`LOGS_MAX_GB`, 10 by default), and searchable in Grafana on `127.0.0.1:3000` through an SSH tunnel, with a generated password kept in the server's settings. The access log keeps no headers, cookies or query strings. The store keeps no user text: the API's log lines print sizes and ids instead of what people asked, answers, file names, titles and email addresses, and the collector replaces quoted text in API and database lines and every email address before a line is stored. Loki is on its own internal network, reachable only by the collector and the search screen. `qm-onprem central-logs purge --yes` deletes the stored logs after `off`. About 300 to 750 MB of memory; images pinned by version and digest (ADR 0052). CI now checks the stack's compose files, the log store and collector settings, and the on-prem scripts. Issue #6.
- Pull request: #149

### 2026-12-07  Capability test set: 42 everyday requests, scored
- Area: tests
- Needs: nothing
- Effect: nothing changes for users. A script can now run a fixed set of 42 everyday requests against a server and score what comes back (files, figures, sources, pictures), so each release has a measured number. The requests the agent does not do yet are in the set, each with its idea issue. See docs/testing/capability-test-set.md.
- Pull request: #194

## v1.2.0-rc.2, 2026-12-05

- **Renaming a client's app no longer makes a second app.** The app's name also named its install folder, its program and its data folder, so "GOFSCO" → "GOFSCO AI Agent" installed beside the old app with an empty data folder (signed out, settings gone). A client can now keep an `installName` in `client.json` (GOFSCO's is "GOFSCO"): folders, program and updater keep it, while shortcuts, Installed apps, the windows and the Mac app show the new name. Someone who only ever ran a build under the new name has their data folder moved back on first start.

- **Your own numbers are worked out, not searched for.** A request that carries its own table of numbers ("here are our monthly sales… make a forecast and a chart") went to web search because "forecast" sounds like the weather; with web search on, data analysis was not offered, so the chart was never made and the answer said it was. Such a request now brings its own data, like an attached file, and gets data analysis. Years alone do not count, so "AAPL in 2020, 2021…" still searches.

- **A strip you open yourself stays open, for real this time.** The fix in v1.1.1 never reached the strip: the message that says "the person opened it" was wired to the pill's bridge, not the strip's, so the strip still minimized itself 5 seconds after an answer. It is on the strip's bridge now, and a new check loads the real bridge and fails if anything the strip page calls is missing from it.

- **No stock photos next to your own chart or file.** An answer that ran a calculation, made a chart or made a file no longer shows unrelated web photos under it (a sales chart came back with stock pictures of paperwork). The model is also told that numbers, data and charts are not photo subjects.

## v1.2.0-rc.1, 2026-12-05

### 2026-12-05  On-prem servers run sandbox 1.2.2
- Requested by: internal
- Area: infra
- Needs: server update to a release with this pin (the new stack bundle)
- Effect: `infra/onprem/stack/sandbox.pin` names sandbox 1.2.2 (published from `sandbox-v1.2.2` after approval), so the 1.2.2 runner and its compose settings ship together. Data analysis stays off on client servers until its security review (ADR 0048)
- Pull request: this release's

### 2026-12-04  Company library, part 2: answers search the library and cite the page
- Requested by: internal
- Area: server
- Needs: server update (after part 1); the `library` switch on
- Effect: With the switch on and documents indexed, the AI can choose to search the company library (through LOOKUP) and read a page; answers cite the document and page as text, for example "(Travel Policy, p. 12)". At most 8 passages (about 14,000 characters) and one page or section go to the AI; each search has 3 seconds. Cited documents are saved with the answer for a later app version to show as chips; Continue keeps them. Markers inside action blocks (notes, files) are left alone. When the query embedding does not match the stored vectors' size, search uses words only. Each search and read is recorded in the usage ledger. Issues #121, #142.
- Pull request: #130

### 2026-12-04  Company library, part 1: documents read and indexed on the server
- Requested by: internal
- Area: server, infra
- Needs: server update and the new stack bundle (for qm-onprem); then `qm-onprem feature library on`
- Effect: Nothing changes until the company switch `library` is turned on (off by default). Then the operator adds company documents with `qm-onprem library add|list|remove`. The server reads PDF (page by page, new), Word, PowerPoint, Excel, Markdown and text in a worker with memory and time limits, cuts them into passages with their page or section, and indexes them with the server's own TEI and an Arabic and English word index. A document that failed (for example during a TEI restart) is queued again by `qm-onprem library retry` or by adding the same file again. Plan disk for about 9 times the library's size, since backups hold the files (ADR 0051). Answers do not use the library yet (part 2). Issues #121, #114, #141.
- Pull request: #128


### 2026-12-04  Data sources: large results and slow sources are limited
- Requested by: internal
- Area: server
- Needs: server update
- Effect: A data source answer is used up to 200,000 characters and is cut while it is read, so a 50 MB answer no longer fills memory or a $1+ prompt; the agent and the user are told only part was read, and the agent can ask for a narrower search or the next page. A call that does not answer is given up after 45 s, and the answer says it did not answer in time instead of "nothing matched". Calls at once are limited per data source (4), per company (6) and per server (16), so one company's slow source does not hold up another, and one question reads at most 400,000 characters from data sources. Settings: `MCP_RESULT_MAX_CHARS`, `MCP_CALL_TIMEOUT_MS`, `MCP_MAX_PARALLEL_SOURCE`, `MCP_MAX_PARALLEL_COMPANY`, `MCP_MAX_PARALLEL`, `MCP_TURN_MAX_CHARS`. Issue #111.
- Pull request: #125

### 2026-12-04  Data analysis sandbox: tested under gVisor, memory held by the kernel, runc refused (sandbox 1.2.2)
- Requested by: internal (review)
- Area: infra, server
- Needs: server update and the new stack bundle; sandbox image 1.2.2, released in two steps (publish from `sandbox-v1.2.2`, then the pin pull request)
- Effect: CI runs the sandbox's isolation tests under gVisor as well as runc. Under gVisor a job could write to a shared `/tmp`, kept System V shared memory and message queues after it ended, and had one process more than its limit; all are fixed. Memory is held by the kernel: 1 GB per process and 2 processes or threads per job, so two jobs never exceed 4 GB; the container gets that plus 1.5 GB (`qm-onprem` sizes it from the server, at least 5.5 GB), and memory files are refused. `qm-onprem` does not start the sandbox under runc unless `SANDBOX_ALLOW_RUNC=1`. The API's 75 seconds start when the job is sent; when it gives up, the job is stopped and the run is not counted, unless its result had started to arrive. Issue #88.
- Pull request: #104

### 2026-12-04  Prompt library (server)
- Requested by: internal
- Area: server, infra
- Needs: server update; the new stack bundle for `qm-onprem prompt`; the switch `promptLibrary` turned on; app screens come in a later desktop build
- Effect: Nothing changes until the switch is on. Then company admins (or the provider with `qm-onprem prompt` or the staff API) publish starter prompts with a title, text, and optional attachment hint; every member gets the company's enabled prompts from the server. A request sent from a prompt carries its id, and each use is one row in the usage ledger, which gives admins use counts. Part of #122.
- Pull request: #124

### 2026-12-04  Sandbox image pinned by digest in one place; published only from a tag on dev
- Requested by: internal (review)
- Area: infra
- Needs: the new stack bundle (for qm-onprem); nothing else
- Effect: The server pulls and runs the analysis sandbox image by its digest, not its tag, so re-pushing a tag can no longer change what runs on a client server. The pin (version, registry digest, config digest) lives in one file, the stack's `sandbox.pin`; `install`, `update` and `sandbox` copy it into `onprem.conf` unless the operator pinned both version and digest (GOFSCO's conf, with only `SANDBOX_TAG`, follows the bundle). An offline image file is checked against the pinned config digest before it is loaded, and run by its local ID. `qm-onprem` refuses an image whose version label is not the pinned version. The image is published only from a `sandbox-v<version>` tag on a commit of `dev`, in the `sandbox-publish` environment, then pinned by a second pull request (two-step release, in the on-prem README). Issue #89.
- Pull request: #106

### 2026-12-04  Data source tools: list and object inputs are not hidden from the model
- Requested by: internal
- Area: server
- Needs: server update
- Effect: When a data source tool input accepts either text or a list or object (`anyOf`/`oneOf`), the model is now shown the list or object form instead of only the first choice, so it can send what the tool really takes. Issue #105.
- Pull request: #108

### 2026-12-04  On-prem: an added CA is trusted only for listed data sources
- Requested by: internal
- Area: server, infra
- Needs: server update and the new stack bundle (for qm-onprem); no new app
- Effect: A CA added with `qm-onprem trust add` is no longer put in the API's default trust store. Only data-source requests to hosts in `QM_PRIVATE_HOSTS` use it; AI providers, Microsoft Graph, email, transcription and the license check-in keep the standard trust store. `trust add` keeps every certificate of a chain file, refuses a certificate that has expired or is neither a CA nor a data source's own self-signed certificate, and shows each fingerprint and asks before adding (`--yes` for scripts). The next `qm-onprem update` moves an existing install over by itself, so a data source trusted today keeps working. Issue #90.
- Pull request: #103

### 2026-12-04  Charts: no made-up figures when nobody gave the numbers
- Requested by: internal
- Area: server
- Needs: server update
- Effect: A chart in a deck or file uses only numbers from the user, the screen or this conversation, a lookup, a file or a cited web source. With none of those, the agent asks for the numbers or makes the deck without that chart and says why, instead of filling it with example figures marked illustrative. Issue #81.
- Pull request: #98

### 2026-12-04  Usage ledger: deleting chats keeps the costs; shutdown writes every queued row; stalled exports are stopped
- Requested by: internal (review)
- Area: server, desktop
- Needs: server update; an app update for "Wipe all data" to also remove the person from the cost rows (older apps only remove the chat ids)
- Effect: Deleting a chat or "Clear all chats" no longer deletes the person's cost rows; it only removes the chat id, so the export still shows the costs the activity console shows. "Wipe all data" removes the chat id and the person, and keeps the costs. Deleting an account or a company still deletes its rows. On shutdown the server keeps writing queued rows until none are left or 2 seconds pass, even if a write was already running. An export whose caller stops reading for a minute is stopped and its database connection freed. Issue #107.
- Pull request: #110

### 2026-12-04  Web search: the model decides when a request brings its own data; word lists from #65 and #74 removed
- Requested by: internal
- Area: server
- Needs: server update
- Effect: A request with a file attached to it, or from someone with a company data source connected, is no longer sent straight to web search because of a word like "latest" or "bar"; the AI answers with the file and data tools and can still search the web itself. A file attached earlier in the chat no longer turns web search off, so "what's the EUR/USD rate right now?" searches again. The word lists added in #65 and #74 are gone, so "take a note: Bob wants the PDF by Monday" and "oh and add sunscreen" save their notes again, and the "Nothing was saved to your Notes" line is gone. A request for a note and a file together still gets both. When a request for a file also says "add a note saying …", the AI decides whether that note is a line in the file or a separate note. Issues #86, #87.
- Pull request: #102

### 2026-12-04  Usage ledger: rows go with a deleted account, company or chat; bounded, streamed export
- Requested by: internal
- Area: server, docs
- Needs: server update (no new app); the change to the ledger tables is made on start and is safe on a server that already has them
- Effect: Deleting an account, a company, one chat or all chats ("Wipe all data") now also deletes that person's or company's detail rows in the usage ledger; the monthly totals, which name no person, are kept. The export takes at most 13 months, refuses days that do not exist, can be limited to one company (`company=<id>`), and is written as it is read instead of being built in memory. Failed tool uses are counted in a new `failed_rows` column, not in `unpriced_rows`. The queue is written on shutdown. Detail is still kept 13 months (ADR 0050 says why; to be confirmed). Issue #92.
- Pull request: #100

### 2026-12-04  Web answers: sources shown once and never pasted; accurate off-features note; no automatic second paid search
- Requested by: internal
- Area: server, desktop
- Needs: server update | app update
- Effect: The app shows sources the answer does not place as one row of source chips under it, so the server no longer writes them into the answer text for this app, and never into an answer that is pasted. Older apps still get the links, except when pasting. In company apps the agent no longer says an admin can turn on meetings or QuickDot (they are not in the app); only switches the organization can change are called turned off. An empty web answer gets a second web search only once, only when the first search found nothing, and never on the platform key. Chart numbers written like "1e6" are read as a million. Deleting an account also clears attachment cache of new chats that were never saved. Issue #105.
- Pull request: #101

### 2026-12-04  A "$" in the agent or company name no longer changes the system prompt
- Requested by: internal (review)
- Area: server
- Needs: server update; no new app
- Effect: An agent or company name with `$'`, `$&`, `$1` or `$$` in it now appears in the assistant's instructions exactly as typed. Before, such a name could paste parts of the instructions into themselves and make them much longer and costlier. No other place in the server puts these names into a text replacement. Issue #93.
- Pull request: #97

### 2026-12-04  Admin page: its own view-only sign-in, no organization list
- Requested by: internal
- Area: server
- Needs: server update
- Effect: the admin page no longer lists the server's organizations to anyone; it asks for the admin's email when there is more than one. Its sign-in now only opens the page's read pages, is refused by every other route, ends on the server at "Sign out", and never adds a non-admin to a company or takes a seat. The on-prem guide says IT must trust the server certificate in browsers before using the page.
- Pull request: #96

### 2026-12-04  A data source tool's schema can no longer grow without limit
- Requested by: internal (review)
- Area: server
- Needs: server update; no new app
- Effect: When a data source tool's input schema points to the same definition many times, each definition is now written out once and later uses are a plain object, and a cleaned schema is capped (1000 parts, about 32 KB). The cleaned schema is kept per tool and reused until the tool's schema changes, instead of being rebuilt on every command. A badly made or hostile tool can no longer stall the server. Issue #80.
- Pull request: #95

### 2026-12-04  Usage ledger for costing: every model call and tool use, priced at list price
- Requested by: EWP
- Area: server, infra
- Needs: server update (no new app); the new tables are created on start
- Effect: The server records one row per model call (request, chat, company, person, feature, step, provider, key used, model asked and used, input, output and cache tokens, web searches, time, cost at the provider's list price from a dated price table) and one row per tool use (data source tool, built-in tool, web search, sandbox run, file made: names, time, size, success). No question or answer text, file contents, tool arguments or results are stored. Writing never waits on or breaks a request. Detail is kept 13 months, then folded into monthly totals. `qm-onprem usage-export` writes CSV files on the server with people as anonymous codes; nothing is sent anywhere. Issue #75.
- Pull request: #76

### 2026-12-04  Admin web page for the client admin (view only)
- Requested by: GOFSCO
- Area: server, infra
- Needs: server update and the new stack bundle (for qm-onprem); no new app
- Effect: The client's admins can open `https://<server>/admin` on the company network and sign in with the emailed code. The page only shows, never changes: People and seats, Usage and activity, Data sources and policies, Server health and features. Each section is off until the provider turns it on with `qm-onprem admin-page <section> on`, and the server refuses a section that is off. Keys, tokens and data source addresses are never shown. The page's own files are not compiled to bytecode in the protected image. Issue #72.
- Pull request: #73

### 2026-12-04  Agent name per company
- Requested by: GOFSCO
- Area: server, infra
- Needs: server update and the new stack bundle (for qm-onprem); no new app
- Effect: A company can have an agent name separate from its company name, set by EWP with `qm-onprem agent-name "<name>"` (or the staff API). The agent introduces and names itself with it; the company name stays for the account menu, emails and "turned off by your organization". Empty means the company name, so other clients see no change. The client admin cannot change it. Issue #70.
- Pull request: #71

### 2026-12-04  "Add a note" inside a file request goes in the file, not in Notes
- Requested by: GOFSCO
- Area: server
- Needs: server update (no new app)
- Effect: A request for a spreadsheet, Word document, PDF or PowerPoint that says "add a note saying ..." is no longer read as a request to save a note in the Notes page, so no note is created or rewritten for it. Naming the Notes page ("save it as a note", "put it in my notes") still saves one. Issue #64.
- Pull request: #74

### 2026-12-04  GOFSCO's app is named "GOFSCO AI Agent"
- Requested by: GOFSCO
- Area: clients
- Needs: the next GOFSCO app build (the company name on the GOFSCO server is already changed)
- Effect: The app, installer, Start menu entry and window title say "GOFSCO AI Agent". The app's data folder follows the name, so after that update people sign in again and local settings start fresh. Issue #68.
- Pull request: #69

### 2026-12-04  Files, charts and named data sources stay off the web search path; notes only when asked
- Requested by: GOFSCO
- Area: server
- Needs: server update (no new app: works with app 1.1.0)
- Effect: A request with a file attached, or one that names a connected data source or says "only the X tools", is no longer moved to web search by the word checks, so the file, data analysis and data source tools stay available; "search the web" still searches. "bar chart" and "bar graph" are no longer read as a question about a bar. The agent writes a note only when the user asked for one; if its reply says it saved a note nobody asked for, it now says nothing was saved. The server log names the real route (Anthropic or OpenAI on the company key, or OpenRouter). Data source tools are still not offered on web search turns. Issue #64.
- Pull request: #65

### 2026-12-04  Web answers with clickable sources, switched-off features, charts with data, data source tools
- Requested by: GOFSCO
- Area: server
- Needs: server update (no new app: works with app 1.1.0)
- Effect: Web answers on the company's own Claude key carry [1], [2] marks where they cite, numbered as their sources, so the app shows source chips; an answer with no marks gets its sources as links the app turns into chips. Live figures come with their date, and a figure older than a day is called old. The agent knows which features the organization turned off (voice, daily brief, data analysis, and meetings, QuickDot and assistant actions in company apps): it says an admin can ask for them and never offers them. PowerPoint: no chart is drawn without real numbers, numbers written as text ("1,200", "1.2 billion") are read, a chart with no numbers given gets example figures marked illustrative, and an N-slide deck counts the title slide. Data source tools whose inputs use $ref, $defs or anyOf (Python MCP servers) keep their arrays and objects, so their calls are no longer rejected.
- Pull request: #58

### 2026-12-04  Installing again keeps Docker's settings; the installer sets up the sandbox
- Requested by: GOFSCO
- Area: infra
- Needs: the new stack bundle
- Effect: `qm-onprem install` merges `/etc/docker/daemon.json` instead of replacing it, so the gVisor runtime stays (#46). `install` and `update` install gVisor when it is missing, and still finish if that fails; `qm-onprem status` shows the analysis sandbox. An offline bundle can carry the API and sandbox images.
- Pull request: #41 (fixes #46)

### 2026-12-04  Data analysis sandbox: stronger isolation (part 1 fixes)
- Requested by: GOFSCO
- Area: server, infra
- Needs: server update with the new stack bundle (the sandbox image is now 1.2.1)
- Effect: each calculation runs as a new user in its own space; the runner itself kills everything that user started before it reads any result, and fails closed when it cannot; jobs are held to 8 processes and 1.5 GB; the sandbox has no network and is reached only through a socket the API owns; the daily limit is counted before each run and given back when the sandbox never ran it; a web search after a calculation keeps its results.
- Pull request: part of #23

### 2026-12-04  Web search with the company's own Claude key, and images kept in new chats
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: with the company's own Claude key, "search the web" questions now
  search and answer with source links instead of an answer from memory. If a
  search still brings nothing, the agent says first that the web search did
  not work and to try again, and does not give old items as today's news. An
  image attached in the first message of a new chat is now kept, so a later
  "make the PDF again" still has it.
- Pull request: #42 (fixes the third step of #4)

### 2026-12-04  Data analysis and charts in a sandbox (part 1)
- Requested by: GOFSCO
- Area: server, infra
- Needs: server update, gVisor on the server, a setting (`qm-onprem feature dataAnalysis on`)
- Effect: the agent can calculate over attached spreadsheets and files it made earlier in the chat, and draw charts, which come back as files or inside a PDF, Word or PowerPoint file. Code runs in a locked sandbox container on the company's server. Off until turned on.
- Pull request: part of #23

## v1.1.1, 2026-12-04

### 2026-12-04  Voice off: the keys start nothing and the pill says why
- Requested by: GOFSCO
- Area: desktop
- Needs: app update
- Effect: when an organization has voice turned off, a voice hotkey never
  opens the mic; the first three presses show "Voice is off for <company> ·
  Type in the strip instead", then the key does nothing. The app learns the
  switch from the server's first refusal instead of waiting for its next
  check. The pill is one button, the logo and "Ask <company>", that opens
  the strip, and Settings › Shortcuts shows one card in place of the voice
  shortcuts

### 2026-12-04  The strip stays open when the person opened it
- Requested by: GOFSCO
- Area: desktop
- Needs: app update
- Effect: the strip's minimize timer applies only when the strip opened
  itself to show an answer; opened by the person (pill, strip hotkey, tray),
  it stays open until they minimize it, even after answering

### 2026-12-04  A link that cannot be read no longer gives an empty answer
- Requested by: GOFSCO
- Area: server, desktop
- Needs: server update; app update for the desktop part
- Effect: when a linked page cannot be read (a sign-in wall, a refusal, a
  timeout, an address the server may not reach), the AI is told why and
  still answers, saying the page could not be opened. An answer that comes
  back with no text is asked for once more; if it is still empty, the user
  gets a short sentence instead of an empty bubble, and the strip shows one
  for any empty answer from an older server

### 2026-12-04  Strip: a picked image is attached and sent
- Requested by: GOFSCO
- Area: desktop
- Needs: app update
- Effect: in the strip, a photo or scanned PDF chosen with + › Upload File
  now shows as a chip and goes with the message (every page of a scan),
  even with nothing typed; it used to be dropped without a word. Up to 5
  attachments, photos and documents together. A file that cannot be picked
  or read says why.

## v1.1.0, 2026-12-03

### 2026-12-03  Releases are versions; clients run the version they name
- Requested by: internal
- Area: infra, docs
- Needs: nothing yet; the first release (`v1.1.0`) and the four environments
  are set up after this merges
- Effect: a release is a version tag on `dev` (Release builds the images and
  the GitHub release); each client runs the version in its `client.json`, in
  a test stage and a live stage (GitHub Environments `gofsco-test`, `gofsco`,
  `modhs-test`, `modhs`). Changing it deploys a cloud server and builds the
  app (published only for live, only after test). `prod`, the client
  dropdowns and the `latest` image are gone; `qm-onprem update` installs only
  a named version. Steps: docs/runbooks/release-workflow.md

### 2026-12-03  Claude 5.5: thinking level, paused web search, refusals
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: on a company Anthropic key, chat answers on Claude Sonnet 5.5 and
  Opus 5.5 think at a medium level and background work at a low level, so
  fewer output tokens are billed (settable per model with
  `ANTHROPIC_SONNET_CHAT_EFFORT` and similar). Background work on these
  models has room to think and still answer. A long think no longer trips
  the 90 s stall check. A web answer whose search was paused is continued
  instead of stopping half way, and Sonnet 5.5 and Opus 5.5 use the newer
  web search that filters results. When Claude declines a request, the user
  is told so in one plain sentence. Haiku and OpenRouter are unchanged
- Issue: #21
- Pull request: #22

### 2026-12-03  The agent makes PowerPoint decks
- Requested by: GOFSCO
- Area: server, desktop, infra
- Needs: server update (`qm-onprem update` also adds the theme folder
  mount); app update so a deck downloaded again from history is rebuilt on
  the PC (next desktop build)
- Effect: "make a PowerPoint", "a 6-slide deck", "turn this into slides"
  give a .pptx file, with any model: a title slide, one slide per point,
  speaker notes, tables, attached images, and native charts PowerPoint can
  edit, drawn from numbers the user gave. Editing a slide open on screen is
  still not a file. Decks use a neutral look until a company theme (colours,
  fonts, logo, footer) is placed on the server as data
  (`/data/quickmind/onprem/pptx-themes`, see infra/onprem/README.md). Uses
  the `pptxgenjs` 4.0.1 library (MIT)
- Issue: #25
- Pull request: #28

### 2026-12-03  The agent reads a web page from a link the user gives
- Requested by: GOFSCO
- Area: server, desktop, infra
- Needs: server update; app update for the desktop part (next desktop build)
- Effect: when a request needs a page the user linked (in the message, an
  attached file or the screen) and its text is not already there, the agent
  reads it on the server, with any model. Only links the user supplied are
  opened. Public pages only, unless the server lists internal sites in the
  new setting `QM_WEB_PAGE_HOSTS`. The desktop app's own link reader now also
  refuses internal addresses in every form (IPv6, decimal and hex forms,
  names that resolve inside the network, redirects there)
- Issue: #24
- Pull request: #27

### 2026-12-03  Company Claude models: Opus 5.5, Sonnet 5.5, Haiku 5.5
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: a company admin chooses Claude Opus 5.5, Claude Sonnet 5.5 or
  Claude Haiku 5.5 per task (Sonnet 4.6 is no longer offered). A saved
  choice of "Claude Sonnet" now runs on Sonnet 5.5. On a company Anthropic
  key, background work runs on Haiku 5.5 instead of Haiku 4.5, and any call
  routed to Sonnet 4.6 runs on Sonnet 5.5. Sonnet 5.5 is metered at its own
  price ($2 / $10 per million tokens)
- Issue: #11
- Pull request: #19

### 2026-12-03  Company feature switches: voice and the daily brief (desktop)
- Requested by: GOFSCO
- Area: desktop
- Needs: app update (needs the server change from #15 first)
- Effect: when the provider turns voice off for a company, its app shows no
  microphone, dictation, read aloud or AI Voice control anywhere, the
  dictation hotkey does nothing, and the command hotkey opens the strip for
  typing; Dictations, Dictionary and Snippets pages are hidden. With the daily
  brief off, the Home card, its settings row and the morning notification are
  gone. Admins see both switches read-only on the Policies page. Nothing
  stored is deleted
- Issue: #12
- Pull request: #18

### 2026-12-03  One model table
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: no change people notice. Every model the server can route to is
  one row in `server/modelTable.js` (OpenRouter name, Claude API ID, label,
  output room, window), and a test checks the names against a dated copy of
  OpenRouter's list and the Claude API IDs against the current ones
- Issue: #11
- Pull request: #16

### 2026-12-03  Main window chat: up to 5 attachments, errors shown, no repeated pastes
- Requested by: GOFSCO
- Area: desktop
- Needs: app update
- Effect: the main window chat takes up to 5 files and images (several at
  once from the file dialog), each with its own removable chip; a file that
  cannot be attached says why; a pasted image is sent once, not again with
  every later paste; each attach step is written to the app's log
- Issue: #4
- Pull request: #17

### 2026-12-03  Company feature switches: voice and the daily brief (server)
- Requested by: GOFSCO
- Area: server | infra
- Needs: server update; then the switch set per company by the provider
  (`qm-onprem feature voice off` on an on-prem server, or the staff API)
- Effect: the provider can turn voice (dictation, spoken commands, read
  aloud, AI Voice) and the daily brief off for one company; the server then
  refuses the speech routes and answers the brief with nothing. Every other
  company is unchanged. Stored dictations and briefs are kept.
- Issue: #12
- Pull request: #15

### 2026-12-03  OpenRouter model names that OpenRouter lists
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: background work, the daily brief headline and long-context answers
  no longer ask OpenRouter for names it does not list. Haiku 4.5 and Sonnet
  4.6 keep the same models under OpenRouter's spelling; the daily brief
  headline and other quick chores move from the withdrawn Gemini 2.5 Flash to
  Gemini 3.8 Flash; long-context answers from Gemini 2.5 Pro to Gemini 3.1 Pro
- Issue: #11
- Pull request: #14

### 2026-12-03  Anthropic SDK 1.16.0 (API version 2026-10-21)
- Requested by: GOFSCO
- Area: server
- Needs: server update
- Effect: no change people notice. Claude calls on a company Anthropic key go
  through the current SDK and API version; the key is sent as
  `Authorization: Bearer` instead of `X-Api-Key` (the API accepts both). The
  SDK's licence is now Apache 2.0
- Issue: #11
- Pull request: #13

### 2026-12-03  Server no longer stops while sending a large file; no empty files; Redis on on-prem servers
- Requested by: GOFSCO
- Area: server | infra
- Needs: server update; on an on-prem server also the stack files laid again
  (the on-prem layer gains a Redis service)
- Effect: a large generated file no longer stops the server; a file with
  nothing in it is not produced (the answer says what is missing); images and
  documents attached in one message are available to later messages on an
  on-prem server
- Issue: #4
- Pull request: #8

### 2026-12-03  Daily work folder: workflow and actions log
- Requested by: GOFSCO
- Area: docs
- Needs: nothing
- Effect: `daily-work/` holds the agreed steps from a problem to production
  and a dated log of installs and releases; READMEs carry a Last updated line
- Pull request: #5

### 2026-12-02  The last comments removed
- Requested by: internal
- Area: server | desktop | admin | infra | clients
- Needs: nothing (same programs; only shebang lines remain)
- Effect: no comments left anywhere in the code; tool settings moved to
  config (test environments, lint globals, shellcheck rules)

### 2026-12-02  Code comments removed
- Requested by: internal
- Area: server | desktop | admin | infra | clients
- Needs: nothing (every file was checked to be the same program afterwards)
- Effect: no change for clients; the code carries no comments, and the
  background lives in docs/ (product-notes.md, the ADRs, the runbooks)

### 2026-12-02  A changelog for the repository
- Requested by: internal
- Area: docs
- Needs: nothing
- Effect: every change from here on is listed in this file

## Baseline

### 2026-12-01  Forked from QuickMind
- The server, the desktop app and the License Manager live here from this
  date (see README.md). Changes before it are in QuickMind's history.
