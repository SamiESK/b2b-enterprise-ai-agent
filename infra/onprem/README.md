# A fully on-prem server

Last updated: 2026-12-10 07:30 UTC

QuickMind on a customer's own machine, on their own network (ADR 0047
addendum). Built for GOFSCO: a VM in their data centre, no public IP, reached
by us over their VPN, with their data sources inside the network.

It is the self-hosted stack (`../selfhost`, ADR 0046) with the three things a
machine like that changes:

| | A self-hosted server (`../selfhost`) | A fully on-prem server (here) |
|---|---|---|
| Deploy | GitHub pushes over SSH | the operator runs `qm-onprem` on the server, over the VPN |
| Image | GitHub's registry, with a token on the box | QuickMind's public on-prem image (bytecode), pulled with no token |
| Who may serve | the company license in its own database | QuickMind's **signed** license, checked in hourly (the kill switch) |
| Certificate | Let's Encrypt (public DNS) | a self-signed one for the server's address; the app trusts exactly it |
| Reaching data sources | public hosts | the customer's internal hosts (`QM_PRIVATE_HOSTS`) |
| Reading web pages users link | public pages | public pages, plus the internal sites listed in `QM_WEB_PAGE_HOSTS` |

Nothing here reaches GitHub, and the server only ever receives the bytecode
image — never the repository.

## What you need first

- The on-prem license's key (License Manager → **On-prem servers** → New
  on-prem license). Shown once.
- SSH to the server, over the customer's VPN, as a sudo user.
- The server's address(es): its IP, and an internal hostname if their PCs
  resolve one to it.
- The on-prem image published once: run the **On-prem image** workflow, then
  make the `quickmind-onprem` package public in its GitHub settings.

## 1. Put the stack on the server

On your laptop, in a checkout of this repo:

```bash
infra/onprem/scripts/pack-stack.sh            # → qm-onprem-bundle.tar.gz
scp qm-onprem-bundle.tar.gz <user>@<server>:/tmp/
ssh <user>@<server> 'cd /tmp && tar xzf qm-onprem-bundle.tar.gz && sudo ./bootstrap.sh'
```

`bootstrap.sh` lays the stack into `/opt/quickmind/stack`, installs `qm-onprem`,
and writes a template `/etc/quickmind/onprem.conf`. The bundle is only shell
scripts and Compose files — no secrets, no server code — so it is safe to hand
over.

For a server that cannot reach the registry, add the image files to the
bundle: `pack-stack.sh <out.tar.gz> quickmind-onprem-v1.9.0.tar.gz
quickmind-onprem-sandbox-1.2.1.tar.gz` (from the release and the **Sandbox
image** workflow run). `bootstrap.sh` keeps them in `/opt/quickmind/images`,
and `install`, `update` and `sandbox` load them when the registry cannot be
reached.

## 2. The settings

On your laptop (AWS CLI signed in to QuickMind's account, as for
`infra/host/scripts`):

```bash
infra/onprem/scripts/onprem-settings.sh <license-key> "<private-hosts>"
```

`<private-hosts>` is the customer's data sources, comma-separated (names and/or
IPv4 CIDRs), e.g. `compass.gofsco.local,10.20.0.0/16`; it can be blank and
added later. The script copies production's shared keys (dictation, email;
names only), makes this server's `ADMIN_API_TOKEN`, and writes the license key
and private hosts, to `./onprem.settings.env`. Copy it to the server:

```bash
scp onprem.settings.env <user>@<server>:/tmp/settings.env
ssh <user>@<server> 'sudo install -m600 -o root -g root /tmp/settings.env /etc/quickmind/settings.env && rm /tmp/settings.env'
```

Keep its `ADMIN_API_TOKEN` line in your password manager, then delete the local
file.

### Web pages the agent may read

The agent can read a web page from a link the user gave it: in their message,
an attached file or the text on their screen. It never opens a link it made up
itself. By default it reads public `https` pages only; it refuses internal,
loopback and link-local addresses in any form (IPv6, decimal, octal or hex),
names that resolve to one, and redirects to one. Each page: 10 seconds, 5 MB,
HTML or plain text, at most 3 a request.

To let it read internal sites too, list them in `/etc/quickmind/settings.env`:

```
QM_WEB_PAGE_HOSTS=intranet.example.local,10.30.0.0/16
```

Names and/or IPv4 CIDRs, comma-separated; `http` is allowed for these hosts.
Leave it out for public pages only. It is separate from `QM_PRIVATE_HOSTS`: a
data source listed there is not readable as a web page, and the other way
round. Apply a change with `sudo qm-onprem update $(sudo qm-onprem version)`.

### Data source limits

Calls to the company's data sources (MCP) are limited so one large or slow
source cannot slow the server for everyone. The defaults suit most servers;
to change one, set it in `/etc/quickmind/settings.env`:

```
MCP_RESULT_MAX_CHARS=200000   # one result; the rest is not read
MCP_TURN_MAX_CHARS=400000     # all data source results for one question
MCP_CALL_TIMEOUT_MS=45000     # give up on a running call after this
MCP_MAX_PARALLEL_SOURCE=4     # calls at once to one data source
MCP_MAX_PARALLEL_COMPANY=6    # calls at once for one company
MCP_MAX_PARALLEL=16           # calls at once on this server (backstop)
```

A cut result or a call that gave up is told to the user and the model. Apply
a change with `sudo qm-onprem update $(sudo qm-onprem version)`.

When the tools one question could use are described in more than 12,000
characters in all (for example two data sources with many tools), the model
first gets a short catalogue and loads only the tools it needs. To change the
size where this starts:

```
STEP_TOOLS_CATALOGUE_CHARS=12000   # tool descriptions above this: catalogue first
```

### PowerPoint theme

The agent makes PowerPoint decks (`.pptx`) with a clean neutral look by
default. A company theme is data, not code: a folder with a `theme.json` and,
optionally, a logo image, placed on the server under
`/data/quickmind/onprem/pptx-themes/` (mounted read-only into the API
container as `/etc/quickmind/pptx-themes`, set by `QM_PPTX_THEME_DIR`).

```
/data/quickmind/onprem/pptx-themes/
  default/theme.json        every company on this server
  default/logo.png
  <company id>/theme.json   one company only (wins over default)
  <company id>/logo.png
```

`QM_PPTX_THEME=<folder>` in `/etc/quickmind/settings.env` picks a folder other
than `default`. Every key is optional; anything missing or invalid keeps the
neutral value:

```json
{
  "id": "example",
  "layout": "LAYOUT_WIDE",
  "fonts": { "heading": "Calibri", "body": "Calibri" },
  "colors": {
    "background": "FFFFFF", "text": "1F2937", "muted": "6B7280", "accent": "2F5D8A",
    "titleBackground": "1F2937", "titleText": "FFFFFF",
    "sectionBackground": "2F5D8A", "sectionText": "FFFFFF",
    "tableHeader": "2F5D8A", "tableHeaderText": "FFFFFF", "tableBorder": "D1D5DB", "tableStripe": "F3F4F6",
    "chart": ["2F5D8A", "E07A3F", "3C9D6B"]
  },
  "sizes": { "title": 40, "subtitle": 20, "heading": 28, "body": 18, "footer": 10 },
  "footer": { "text": "Internal", "slideNumber": true },
  "logo": { "file": "logo.png", "w": 1.4, "h": 0.6, "place": "top-right", "on": ["title", "section", "content", "closing"] }
}
```

`layout` is `LAYOUT_WIDE` (16:9, 13.33 x 7.5 in), `LAYOUT_16x9` (10 x 5.63 in)
or `LAYOUT_4x3`. Colours are 6-digit hex. Fonts must be installed on the PCs
that open the deck. The logo is a PNG or JPEG of at most 2 MB in the same
folder; `w` and `h` are inches; `place` is a corner (`top-right`, `top-left`,
`bottom-right`, `bottom-left`); `on` lists the slide kinds that show it. A
theme is read for each new deck, so no restart is needed. A deck downloaded
again from history in the desktop app is rebuilt on the PC with the neutral
look.

## 3. Fill in onprem.conf

On the server, edit `/etc/quickmind/onprem.conf`: set `ADDRESSES` to the
server's IP (add a hostname too if the PCs resolve one). The rest has good
defaults.

## 4. Install

```bash
sudo qm-onprem install v1.9.0      # the version the client's file names
```

It installs Docker (first time), makes the self-signed certificate for
`ADDRESSES`, builds the database from nothing, pulls the on-prem image, starts
everything, and waits until `/health` answers. The last line it prints is the
**certificate fingerprint** — copy it.

## 5. Build the company app for this server

The app must trust that one certificate. Get the certificate (public):

```bash
ssh <user>@<server> 'sudo cat /data/quickmind/onprem/cert.pem' | base64 -w0   # the value for the build
```

Save it (the PEM itself, not the base64) as `clients/<client>/server-cert.pem`
by pull request into `dev`, with `api` in `clients/<client>/client.json` set to
`https://<server IP>`. The app built at the client's next promotion trusts it.
For a one-off test build, the **Company app** workflow takes the base64 as
`server_cert_b64`.

The app then connects to the server, encrypted, with no warning, and trusts
nothing else for that host.

## Later

```bash
sudo qm-onprem update v1.9.0   # install that version (the one the client's file names) and restart
sudo qm-onprem version         # the version installed now
sudo qm-onprem status          # /health, the license, the certificate fingerprint
sudo qm-onprem logs api        # live logs
```

### Company features

Some features can be turned off for the company on this server. Only the
server's operator can do it, with the server's own admin token (read from its
settings, never printed); company admins see the result, read-only, in the
app's Policies page.

```bash
sudo qm-onprem feature                 # each feature: on or off, and since when
sudo qm-onprem feature voice off       # dictation, spoken commands, read aloud, AI Voice
sudo qm-onprem feature dailyBrief off  # the Home card and the morning notification
sudo qm-onprem feature longTasks on    # data source jobs that take minutes run in the background
sudo qm-onprem feature arabicText on   # right-to-left Arabic in made files, Arabic keyword search in memory and notes (off until set)
```

Long tasks are off until turned on. Their limits are environment settings of
the API (`LONG_TASKS_AT_ONCE` 4, `LONG_TASKS_PER_COMPANY` 3,
`LONG_TASKS_PER_USER` 1, `LONG_TASKS_QUEUED_PER_USER` 3,
`LONG_TASK_DATA_JOB_MINUTES` 15, `LONG_TASK_DATA_JOB_CAP_USD` 0.50,
`LONG_TASK_KEEP_DAYS` 30); `LONG_TASKS_DISABLED=1` stops the runner. Jobs are
kept in Postgres: `qm-onprem update` pauses a running job and it continues
after the restart. See docs/product/features/long-tasks.md.

The server applies a change within 30 seconds; apps follow within about 10
minutes. Turning `arabicText` on for the first company also starts building
its search indexes in the background, without stopping writes; a server where
no company has it on builds none; a build that times out is tried again in
the background every 10 minutes, up to 6 times. Nothing stored is deleted: turning a feature back on shows it again.
With more than one company on the server, set `QM_COMPANY=<company id>`.

### Prompt library

Starter prompts the company publishes for its people. People see them only
while the `promptLibrary` feature is on. Company admins manage them through
the app's admin API; the operator can do the same here:

```bash
sudo qm-onprem feature promptLibrary on
sudo qm-onprem prompt                                   # id, on or off, uses in 30 days, title
sudo qm-onprem prompt add "Board report" "Write the board report for last month."
sudo qm-onprem prompt add "Board report" --file report-prompt.txt
sudo qm-onprem prompt off <prompt id>                   # hide it; on shows it again
sudo qm-onprem prompt remove <prompt id>
```

A prompt added here is for everyone in the company. Each change is in the
company's activity log, marked as made by the provider.

### Company skills

The company's own task instructions and Word, Excel or PowerPoint templates.
The agent uses a published skill only while the `skills` feature is on.
Company admins manage them through the app's admin API; the operator can do
the same here:

```bash
sudo qm-onprem feature skills on
sudo qm-onprem skill                                    # id, status, versions, short name, name
sudo qm-onprem skill add ops-report.json                # name, description, instructions, ... (a first draft)
sudo qm-onprem skill file <skill id> board-report.docx  # add a template to the draft; shows its placeholders
sudo qm-onprem skill draft <skill id> ops-report.json   # change the draft (or start the next version)
sudo qm-onprem skill publish <skill id> [version]       # publish the draft, or an older version again
sudo qm-onprem skill archive <skill id>
```

The JSON file holds `name`, `slug`, `description` (when to use it),
`instructions`, `referenceText`, `requiredText`, `tools`
(`{"sources": ["data source name"], "web": false, "analysis": false}`) and
`output` (`{"type": "docx", "template": "board-report.docx", "filename": "Operations report"}`).
A template is refused when it has macros, external links or embedded objects.
Each upload also fills the template once as a test, in a separate thread.
Settings, in `/etc/quickmind/settings.env`: `TEMPLATE_TEST_FILL_MS` (3000, the
time a test fill may take before the template is refused as too slow) and
`TEMPLATE_TEST_FILLS_MAX` (2 test fills at once on the server; another upload
waits up to 10 seconds for a free one, then is told the server is busy).

### Skill proposals

When the agent solves a request with a calculation in the sandbox, the program
that worked can be kept as a proposal for a company skill. Nothing becomes a
skill until it is approved. Proposals are kept only while the
`skillProposals` feature is on; approved skills are used while `skills` is on.
The request, the answer, the data and the file names are never kept. The
text values written into the program (names, emails, phone numbers, ids) are
replaced by `value_1`, `value_2` and so on, numbers of four or more digits by
`number_1` and so on, and the variable names the program sets by `var_1` and
so on. A program with written-out data, or one that cannot be read safely, is
not kept at all; the list shows how many were not kept. Column headers,
attribute, keyword, function and parameter names (apart from runs of five or
more digits in them) and numbers of up to three digits stay as written, and
`show` prints a note saying so: read the program before approving it.

```bash
sudo qm-onprem feature skillProposals on
sudo qm-onprem skill-proposals                          # id, status, times seen, description
sudo qm-onprem skill-proposals show <id>                # the suggested description, inputs, columns, outputs and the program
sudo qm-onprem skill-proposals approve <id> --name "Totals by region" --description "..."
sudo qm-onprem skill-proposals approve <id> --skill <skill id> --description "..."   # a new version of a published skill with no open draft
sudo qm-onprem skill-proposals reject <id>              # keeps only a fingerprint, so it is not proposed again
sudo qm-onprem skill-proposals remove <id>
```

A proposal that is not approved or rejected is deleted when it has not been
seen for 30 days; set `SKILL_PROPOSAL_DAYS` in the server settings to change
that. At most 200 proposals wait at a time.

### Admin web page for the client admin

The client's admins can open `https://<server>/admin` on the company network
and sign in with the emailed code. Only an admin of a company that has a
section on gets a code; anyone else gets no code and nothing changes for them
(they are not added to the company and take no seat). The page is view only,
and the server holds it to that: its sign-in opens the page's own read pages
and nothing else, every other route refuses it, it lasts at most an hour, and
"Sign out" ends it on the server. The page lists no organizations: with one
company on the server it shows that company's name; with more, it asks for the
admin's email.

**Certificate first.** The app trusts the server's self-signed certificate
because it is built in, but a browser cannot check it and shows a warning. Do
not have admins click through that warning and then type a sign-in code.
Before telling admins about the page, the client's IT must make their browsers
trust the server's certificate (`/data/quickmind/onprem/cert.pem`, added as a
trusted certificate through the company's device management), or give the
server a certificate from the company's own CA. Until one of these is done,
keep every section off.

It has four sections, each off until the operator turns it on:

```bash
sudo qm-onprem admin-page                  # each section: on or off, and since when
sudo qm-onprem admin-page people on        # members, invites, seats, domain join
sudo qm-onprem admin-page usage on         # requests per day and per person, data source calls, AI cost
sudo qm-onprem admin-page sources on       # data sources (status, tools on) and policies
sudo qm-onprem admin-page server on        # server version and health, licence, sandbox, features, AI keys present
```

Keys, tokens and data source addresses are never shown. While no section is
on, the page says it is not turned on.

### Agent name

The agent name is the name the agent uses for itself in its answers and in
the company brand the server gives the app. When it is not set, the agent
uses the company name.

```bash
sudo qm-onprem agent-name                  # shows the agent name, or "not set" and the company name
sudo qm-onprem agent-name "Atlas"          # sets it (1 to 60 characters)
sudo qm-onprem agent-name --clear          # removes it; the agent uses the company name again
```

The company name stays separate: setting or clearing the agent name does not
change it. The server applies the change within 30 seconds. With more than one
company on the server, set `QM_COMPANY=<company id>`.

### Brand kit for files

A company's logo, colours, fonts and footer line, used in every Word, PDF,
PowerPoint and Excel file the agent makes for its people. Until a kit is set,
files have the plain look.

```bash
sudo qm-onprem brand                                    # shows the kit, or "not set"
sudo qm-onprem brand set --primary '#1A4F8B' --accent '#B8451F' \
  --heading-font Georgia --body-font Calibri --footer "Northfield Supplies, internal"
sudo qm-onprem brand set --logo-on-every-slide on       # the logo also small on content slides
sudo qm-onprem brand logo logo.png                      # PNG or JPEG, up to 1 MB
sudo qm-onprem brand logo --remove                      # takes the logo off, keeps the rest
sudo qm-onprem brand off                                # files have the plain look; on brings the kit back
sudo qm-onprem brand remove                             # deletes the kit
```

`set` changes only the fields it is given; an empty value (`--footer ""`)
clears one. Fonts are one of Calibri, Arial, Verdana, Tahoma, Trebuchet MS,
Cambria, Georgia, Garamond, Times New Roman, Courier New. A PDF uses the
nearest built-in font (Helvetica, Times or Courier); `qm-onprem brand` shows
which. A colour too light to read on a white page, a font not on the list, a
footer over 100 characters or a file that is not really a PNG or JPEG is
refused with the reason. The next file the agent makes uses the kit. With
more than one company on the server, set `QM_COMPANY=<company id>`. Details:
`docs/product/features/brand-kit.md`.

### Web search sites and location

Sites the agent must not search, sites it should look at first, and the place
used for local results. With none set, web search works as before.

```bash
sudo qm-onprem web-search                               # blocked sites, preferred sites, location
sudo qm-onprem web-search block example.com other.org   # never search or show these sites
sudo qm-onprem web-search unblock example.com
sudo qm-onprem web-search prefer example.com            # search and show these first
sudo qm-onprem web-search unprefer example.com
sudo qm-onprem web-search location SA Riyadh            # two-letter country code, city optional
sudo qm-onprem web-search location --clear
```

- Sites are plain names like `example.com`, with no `https://`, path or port.
  A site includes its subdomains. Up to 100 blocked and 20 preferred sites; a
  site cannot be in both lists.
- Preferred sites are not the only sites searched: other sites still appear,
  after them.
- Blocked sites and the location go to the AI provider's search tool when it
  takes them (Anthropic does). With other providers the agent is told about
  them, and links from blocked sites are left out of the answer.
- The server applies a change within 30 seconds. With more than one company on
  the server, set `QM_COMPANY=<company id>`.

### Usage ledger (costing)

The server records every AI request in detail for costing: one row per model
call (feature, step, provider, key used, model, input, output and cache tokens,
web searches, time, cost at the provider's list price) and one row per tool use
(data source tool, built-in tool, web search, sandbox run, file made: names,
time, size, success). It never stores question or answer text, file contents,
tool arguments or results. Detail is kept 13 months, then folded into monthly
totals. Nothing is sent anywhere; the operator exports it when needed:

```bash
sudo qm-onprem usage-export                                   # this month
sudo qm-onprem usage-export --month 2026-12
sudo qm-onprem usage-export --from 2026-12-01 --to 2026-12-15
```

It writes three CSV files (calls, tools, monthly) to `/data/quickmind/exports/`,
readable by root only. People appear as anonymous codes (the same person keeps
the same code across exports); company names and emails are not included. A
period can be at most 13 months. When an account or a company is deleted, its
detail rows are deleted too. When a person deletes a chat or all their chats,
their rows keep the costs and lose the chat id; "Wipe all data" also removes
the person from them. The monthly totals, which name no person or chat, are
kept. An export whose caller stops reading for a minute is stopped.

### Data analysis (calculations and charts)

The agent can calculate over data and draw charts (issue #23). The chat model
writes Python; a separate `sandbox` container runs it with pandas, numpy,
matplotlib and openpyxl, and the answer and the chart images come back to the
chat. It is off until the operator turns it on for the company.

The sandbox is locked down. It runs under gVisor (a kernel in user space
between the code and the server) with no network at all (`network_mode: none`)
and no shared memory (`ipc: none`). The API calls it over a Unix socket in a
small shared volume (`sandbox-sock`) that only the API's user can open; nothing
else reaches it. Its file system is read-only, with no keys or settings, all
Linux capabilities dropped except the five the runner needs to run each job as
its own user, and limits on memory, CPU and processes. The API never gets the
Docker socket.

Each job runs as a user of its own, never used before in this run of the
service (from a pool of 10,000; when it runs out the service restarts), in a fresh folder on its slot's own 256 MB memory disk that
the other slot cannot see. A job has 30 seconds, 1 GB per process and 2
processes or threads (a typical pandas and chart job uses one process, one
thread and about 400 MB).

**Memory.** The kernel holds every job: each process is limited to 1 GB of
address space (RLIMIT_AS) and each job to 2 processes or threads
(RLIMIT_NPROC), so two jobs can never hold more than 2 x 2 x 1 GB = 4 GB, at
any instant, without depending on the runner's polling. The runner refuses to
start if that product is larger than `SANDBOX_TOTAL_RSS_MB`. The container's
memory (`SANDBOX_MEM_LIMIT`) is that plus 1.5 GB for the two 256 MB job disks,
the runner and gVisor: `qm-onprem` sets it to a quarter of the server's memory,
at least 5.5 GB and at most 8 GB, or to `SANDBOX_MEM_MB`. On top of that the
runner stops a job whose processes use more than 1.5 GB together, and the
biggest job when all jobs together pass `SANDBOX_TOTAL_RSS_MB`. A job cannot
make System V shared memory, semaphores, message queues or memory files
(`memfd_create`): a seccomp filter refuses them, because their memory is not
counted in a process's address space. `/tmp` is a tiny folder only the runner
can use. A job that fills its slot's 256 MB disk gets "no space left"; its own
output is lost with it, and the next job starts clean.

When the API stops waiting for a job, it hangs up, the runner stops the job at
once, and the run does not count against the user's daily limit. The API's 75
seconds start when the job is sent (waiting for a free slot has its own 60
second limit), longer than the sandbox can take. A job whose result has
started to arrive is counted even if the API then gives up.

When a job ends, the runner (not the job's user) kills every process of that
user and checks none is left before it reads any result; if it cannot, the
job fails, that user is never used again, and after three such users the
service exits so Docker restarts it. Two jobs run at once and the rest wait.
Jobs can still see the process list in `/proc` (names and owners); another
job's `environ`, `maps`, `mem`, open files, folders, stack and system call are
refused, under both runtimes.

CI runs the isolation tests under gVisor (runsc) and under runc. Under gVisor
the container's `pids_limit` counts gVisor's own host threads, not the job's
processes, and reaching it stops the whole sandbox (checked in CI in a
throwaway container); the job's own process limit is what stops a fork bomb
there. gVisor also allows one task more than RLIMIT_NPROC, so the runner sets
it one lower there.

Operator steps:

```bash
sudo qm-onprem install v1.9.0            # or: sudo qm-onprem update v1.9.0
sudo qm-onprem status                    # "analysis sandbox": image, runtime, running and healthy
sudo qm-onprem feature dataAnalysis on   # for the company on this server
```

`install` and `update` start the sandbox. When Docker has no gVisor runtime
yet, they install it first (`qm-onprem gvisor`: gVisor's runsc from its dated,
signed apt release, added to Docker). If that fails, the rest of the install
still finishes and they say clearly that data analysis is unavailable; fix the
cause, then run `sudo qm-onprem gvisor` and `sudo qm-onprem sandbox` (pull the
sandbox image, start it, check its health). `qm-onprem status` warns when the
sandbox is on and gVisor is missing.

Installing again keeps Docker's settings: `/etc/docker/daemon.json` is merged
(live-restore is turned on, every other setting, including the gVisor runtime,
stays), backed up once as `daemon.json.bak-<date>` before the first change,
and left alone if it is not valid JSON.

Which sandbox image runs is pinned in one place, the stack's
`sandbox.pin`: its version (`SANDBOX_PIN_TAG`), its registry digest
(`SANDBOX_PIN_DIGEST`) and its config digest (`SANDBOX_PIN_CONFIG`). The image
is pulled and run by digest, so a re-pushed tag never reaches the server, and
`qm-onprem` refuses an image whose version label is not the pinned version.
`install`, `update` and `sandbox` copy the pin into `onprem.conf`
(`SANDBOX_PIN=bundle`, `SANDBOX_TAG`, `SANDBOX_DIGEST`, `SANDBOX_CONFIG`), so
the server follows each new bundle. To hold a version, the operator sets
`SANDBOX_PIN=operator` (or removes the line) with `SANDBOX_TAG` and
`SANDBOX_DIGEST` both set; `qm-onprem` then keeps them. An older
`onprem.conf` with only `SANDBOX_TAG` follows the bundle.

Other settings in `/etc/quickmind/onprem.conf`: `SANDBOX_RUNTIME` (`runsc`;
`runc` runs each job on the server's own kernel, so `qm-onprem` refuses to
start the sandbox with it unless `SANDBOX_ALLOW_RUNC=1` is also set),
`SANDBOX=off` to never start it, `GVISOR_RELEASE` (the dated gVisor release),
`SANDBOX_MEM_MB` (the sandbox's memory in MB; see "Memory" above). Each user
may run 60 calculations a day (`ANALYSIS_RUNS_PER_DAY` in
`/etc/quickmind/settings.env`).

Without the registry, put the image file in the bundle (see section 1):
`quickmind-onprem-sandbox-<version>.tar.gz` from the **Sandbox image**
workflow run. A loaded image has no registry digest (or another one), so
`qm-onprem` checks the file before loading it: it must hold one image whose
config digest is `SANDBOX_CONFIG`, and after loading, the image's layers must
be the ones that config names. It then runs the image by its local ID. Checked
with real `docker save` and `docker load` in both of Docker's image stores
(classic and containerd).

### Releasing a sandbox image (two steps)

1. **Publish.** A pull request raises `infra/sandbox/VERSION`. After it
   merges, push the tag `sandbox-v<version>` on that commit of `dev`. The
   **Sandbox image** workflow runs the tests, waits for approval in the
   `sandbox-publish` environment, publishes the image (never replacing a
   published version), keeps the offline file, and prints the three pin lines.
   Until step 2, `dev` carries the new `VERSION` with the old pin: a bundle
   packed in this window still installs the old, matching image.
2. **Pin.** A pull request sets `infra/onprem/stack/sandbox.pin` to the
   printed lines, all three together. CI checks that the digest is published,
   that its config and version label match the pin, and that the pin is not
   newer than `VERSION`. Servers take the new image with the next bundle and
   `qm-onprem update`.

Pausing the server in the License Manager stops it within the hour; a server
that cannot check in for 7 days stops on its own (ADR 0047).

### Company library

Company documents kept and indexed on this server (issues #121 and #114). It
is off until the operator turns it on for the company, and documents can be
added only while it is on.

```bash
sudo qm-onprem feature library on                              # for the company on this server
sudo qm-onprem library add "/path/Travel Policy.pdf"           # title from the file name
sudo qm-onprem library add handbook.docx --title "Staff handbook"
sudo qm-onprem library list                                     # total size; id, status, pages, title, and why one failed
sudo qm-onprem library retry                                    # queue every failed or too large document again
sudo qm-onprem library remove <document id>                     # the file and its passages are deleted
```

PDF, Word (.docx), PowerPoint (.pptx), Excel (.xlsx), Markdown and text files
are read. The same file added twice is kept once. Adding and removing are
written to the company's change log.

The API reads each file in a worker thread with its own memory limit and a
time limit, then embeds the passages with the stack's TEI, a few at a time
with short pauses so users' own requests are not held up. A file that cannot
be read is marked with the reason (`could not be read`, `no text found` for a
scanned PDF, `too large`); one that fails to embed is tried three times, about
a minute apart, then marked `could not be read`. After a TEI outage, run
`qm-onprem library retry`, or add the same file again: a failed or too large
document is queued again instead of being reported as already there.

When the embedding model changes but keeps its size, documents are indexed
again by themselves and the old passages stay in use until the new ones are
ready. When the size changes (`EMBEDDINGS_DIMS`), the stored vectors cannot be
used with the new model: documents are indexed again for word search only, and
search uses words only, until the API restarts with no vectors left in
`kb_chunks`; the start-up then resizes the column and the documents are
embedded again with the new size. If the server's embedder is not local (not
TEI), documents are indexed for word search only, so their text does not
leave the server.

The originals are kept in the database (`kb_files`), so every database backup
holds them. `backup-db.sh` keeps the last 8 dumps on the server, and PDFs and
Office files hardly compress, so plan disk for about 9 times the library's
size (the database plus 8 dumps): a 20 GB library needs about 180 GB. Lower
`LIBRARY_MAX_TOTAL_GB` to what the disk holds; `qm-onprem library list` shows
the total. Removing a document frees its space inside Postgres for new rows,
but the database files on disk shrink only after a `VACUUM FULL` of
`kb_files`, and the space comes back in the backups once the older dumps are
replaced. Limits, in `/etc/quickmind/settings.env`:
`LIBRARY_MAX_FILE_MB` (50), `LIBRARY_MAX_PAGES` (2000), `LIBRARY_MAX_CHARS`
(3000000), `LIBRARY_MAX_CHUNKS` (5000 passages a document),
`LIBRARY_MAX_TOTAL_GB` (20), `LIBRARY_MAX_TOTAL_PASSAGES` (1000000),
`LIBRARY_EXTRACT_MEMORY_MB` (1024), `LIBRARY_EXTRACT_TIMEOUT_MS` (300000),
`LIBRARY_EMBED_BATCH` (8), `LIBRARY_EMBED_PAUSE_MS` (200); for answers,
`LIBRARY_PASSAGES` (8), `LIBRARY_PASSAGE_CHARS` (14000), `LIBRARY_READ_CHARS`
(12000), `LIBRARY_SEARCH_TIMEOUT_MS` (3000); for linked web files,
`WEB_FILE_READS_MAX` (1 parse at a time on the server). With more than one
company on the server, set `QM_COMPANY=<company id>`.

## Redis

The on-prem stack runs its own Redis (`redis`, on the stack's network only, no
port published, nothing written to disk, 2 GB ceiling). The API uses it for
what it uses Redis for everywhere: the attachments a conversation carries
into its later messages (2 hours), rate-limit counters, one-time codes and job
locks. Without it, an image or document attached in one message is not
available to the next. `qm-onprem status` shows `redis: shared` when the API
is using it.

A change to the stack files (a new service, a setting in a compose file)
reaches a server by laying the bundle again (`bootstrap.sh` from
`scripts/pack-stack.sh`), then `sudo qm-onprem update <version>`. `update` alone only
changes the API image.

## Watching the server

Netdata (`127.0.0.1:19999`) and Dozzle (`127.0.0.1:8080`) run on the server,
bound to localhost only. Reach them over the VPN with an SSH tunnel:

```bash
ssh -L 19999:127.0.0.1:19999 -L 8080:127.0.0.1:8080 <user>@<server>
```

## Central logs (search screen)

Every container's log, and the proxy's access log, kept in one store on the
server for 30 days and searchable by time and service (issue #6, ADR 0052).
Three services: Loki (the store), Grafana Alloy (the collector) and Grafana
(the search screen). Nothing leaves the server. It is off until the operator
turns it on, and only on-prem servers have it.

```bash
sudo qm-onprem central-logs on       # pull the three images, start them, turn on the proxy's access log
sudo qm-onprem central-logs          # on or off, store size, the three containers, the ceiling check
sudo qm-onprem central-logs off      # stop and remove the three containers; the stored logs stay
sudo qm-onprem central-logs purge --yes   # after off: delete the stored logs and Grafana's settings
```

`on` and `off` are saved in `onprem.conf` (`CENTRAL_LOGS`), and `install` and
`update` start the layer again while it is on. Both recreate the proxy
container (`caddy`), so connections are refused for a second or two; the apps
retry. If the layer cannot start during `install` or `update`, the rest still
finishes with a warning.

The images are pinned by version and digest in `stack/compose.logs.yaml`:

| Service | Image | Memory | CPU |
|---|---|---|---|
| loki | `grafana/loki:3.7.11` | 1 GB | 1 |
| alloy | `grafana/alloy:v1.22.0` | 512 MB | 0.5 |
| grafana | `grafana/grafana:13.3.2` | 768 MB | 0.5 |

In normal use they take about 300 to 750 MB together. Data is kept in
`/data/quickmind/loki`, `/data/quickmind/grafana` and `/data/quickmind/alloy`.

The three run on their own networks, not on the stack's shared one. Loki and
Alloy are only on `central-logs`, an internal network with no way out; Grafana
is on it too, and on `central-logs-screen` for its port on `127.0.0.1:3000`.
No other container (the API, the database, TEI, ...) can reach Loki, so none
can read the logs or call its delete API.

### What is collected

The collector keeps what each container prints, with two removals made before
a line is stored:

- In lines from `api` and `postgres`, any text between double quotes becomes
  `"<removed>"`. The API does not print what people ask, write or get back,
  nor file names, note or meeting titles, search words or email addresses; it
  prints sizes and ids instead. The removal also covers text a library puts in
  an error message, such as part of a request that was not valid JSON, or a
  value in a database error.
- In every line, an email address becomes `<email>`.

So the store holds what happened (which service, which request path, status,
time, sizes, ids, errors), not what anyone asked. The full line is still in
the container's own short Docker log (`qm-onprem logs`, Dozzle) until Docker
rotates it.

### Opening the search screen

Grafana listens on `127.0.0.1:3000` on the server only. Over the VPN:

```bash
ssh -L 3000:127.0.0.1:3000 <user>@<server>
```

then open `http://127.0.0.1:3000` and sign in as `admin`. The password is made
when the layer is first turned on and kept in the server's settings; it is
never printed. To read it on the server:

```bash
sudo grep GRAFANA_ADMIN_PASSWORD /etc/quickmind/generated.env
```

There is no anonymous access, no sign-up, and Grafana makes no calls out
(update checks, plugin downloads and usage reports are off). The store is
already set up as the data source **Loki**. Go to **Explore**, pick Loki, and
write a query.

### Useful queries

Every line has the labels `service` (the compose service: `api`, `gotrue`,
`caddy`, `postgres`, `tei`, `redis`, `sandbox`, ...), `container`, `project`
and `stream` (`stdout` or `stderr`).

```
{service="api"}                                          the API
{service="api"} |= "error"                               API lines with "error"
{service=~"api|gotrue"} |~ "(?i)fail|denied"             sign-in and API failures
{service="caddy", kind="access"}                         every request through the proxy
{kind="access"} | status >= 500                          requests that ended in a server error
{kind="access"} | json | request_uri =~ "/auth/v1/.*"     requests to the sign-in service
sum by (status) (count_over_time({kind="access"}[5m]))   requests per status, per 5 minutes
sum by (service) (count_over_time({project="quickmind"}[1h]))   lines per service, per hour
```

The access log keeps the method, path, status, duration, size and the
client's address. It keeps no request or response headers (no Authorization,
no cookies) and replaces the query string with `?redacted`.

### Retention and disk

Lines are kept 30 days and then deleted by Loki. The store also has a ceiling,
`LOGS_MAX_GB` in `onprem.conf` (10 by default). An hourly timer
(`qm-logs-guard.timer`, installed while the layer is on) checks the store's
size; above the ceiling it asks Loki to delete the oldest lines, keeping the
share of days that fits in 80% of the ceiling and always the last day. Space
comes back within about two hours, when Loki's compactor runs. Raise the
ceiling if `central-logs` warns that the store holds one day or less.

Each container's own Docker log (5 x 20 MB) is still kept as before, so
`qm-onprem logs` and Dozzle work with the layer on or off.

### Switching off and removing

`sudo qm-onprem central-logs off` stops the three containers, sets the proxy's
access log back to discarded, and removes the timer. The stored logs and
Grafana's settings stay on disk, and while the layer is off nothing trims them
after 30 days. To delete them:

```bash
sudo qm-onprem central-logs purge --yes
```

`purge` works only while the layer is off and asks for `--yes`. It removes
`/data/quickmind/loki`, `/data/quickmind/alloy` and `/data/quickmind/grafana`;
the next `on` starts with an empty store and the same admin password.

Run `off` before laying an older bundle, which does not know these services.

## Trusting an internal data source's certificate

A data source on the client's network (for example an MCP server) often has a
certificate from an internal CA. Add that CA with `qm-onprem trust`:

```
sudo qm-onprem trust add datasource.pem datasource   # shows subject, expiry, SHA-256 of each certificate; asks before adding
sudo qm-onprem trust add datasource.pem datasource --yes   # the same, without asking (scripts)
sudo qm-onprem trust list
sudo qm-onprem trust remove datasource
```

Compare each SHA-256 fingerprint with the one the CA's owner gives you before
answering yes. A file may hold a chain (intermediate and root): every
certificate in it is kept. A data source's own self-signed certificate (also
with `CA:FALSE` or no basicConstraints) is accepted too. A certificate that has
expired, or is neither a CA nor self-signed, is refused.

An added CA is trusted only for data sources: the API uses it only when it
reaches a host listed in `QM_PRIVATE_HOSTS` (by name, by IP address, or a name
that resolves inside a listed range). Calls to the AI providers, Microsoft
Graph, email, transcription and the license check-in keep the standard trust
store, so a corporate CA (often also the TLS-inspection proxy's CA) cannot read
them. Added certificates live in `/data/quickmind/onprem/trusted-cas/` and are
joined into `/data/quickmind/onprem/data-source-cas.pem` (`QM_DATA_SOURCE_CAS`
in the API) on every install, update and restart. An install from before this
change had `/data/quickmind/onprem/ca-bundle.pem`; the next `qm-onprem update`
keeps any CA found only there as `trusted-cas/migrated-<id>.pem` and removes the
old file.
