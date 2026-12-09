# Running the on-prem server

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft
For: operator
Applies to: app 1.2.0-rc.2 / server v1.2.0-rc.2 and later

This guide is for the person who runs the company's own server for the agent
(GOFSCO today). You work on the server over SSH, as a user with sudo, through
the company's VPN. Every command is `qm-onprem`, run with `sudo`.

The full install steps are in `infra/onprem/README.md`. This guide covers the
everyday work. It holds no server addresses, keys or company ids, and neither
should your notes in the repo.

## What you will do

- Check the server's health.
- Turn company features on and off.
- Update the server safely, and roll back.
- Read the logs.
- Check the certificate fingerprint.
- Look after gVisor and the analysis sandbox for data analysis.
- Turn sections of the admin web page on and off.
- Add company documents to the company library.
- Publish starter prompts in the prompt library.

## Steps

### 1. Check health

```bash
sudo qm-onprem status
sudo qm-onprem version
```

`status` shows:

- `/health`: the server code version (`commit`), `status`, the database,
  Redis (`shared` when the API uses it) and the licence.
- The certificate fingerprint.
- Every container and whether it is running.

`version` prints the version installed now. Write it down before any change.
On a tagged release, `/health` shows the version cut to 7 characters (for
example `v1.2.0-`, #157); `version` shows it in full.

Healthy means: status ok, database ok, licence active, and all containers up.

The licence is checked every hour. If the provider pauses the licence, the server stops
within the hour. If the server cannot check in for 7 days, it stops by itself.

### 2. Turn features on and off

```bash
sudo qm-onprem feature                   # list: each feature, on or off, since when
sudo qm-onprem feature voice off
sudo qm-onprem feature dailyBrief off
sudo qm-onprem feature dataAnalysis on
```

| Feature | What it controls | Default | GOFSCO now |
|---|---|---|---|
| `voice` | Dictation, spoken commands, read aloud, AI Voice; also hides Dictionary and Snippets | on | off |
| `dailyBrief` | The Home card and the morning notification | on | off |
| `dataAnalysis` | Calculations and charts in the sandbox (step 7) | off | on |
| `promptLibrary` | Starter prompts the company publishes (step 11) | off | on |
| `library` | Company documents searched and cited in answers (step 10) | off | on |

New in v1.2.0-rc.3 (all off unless set; on at GOFSCO since 2026-12-09): `longTasks`,
`canvas` (needs an app update), `webFiles`, `toolChaining`.

- The server applies a change within 30 seconds. Apps follow within about 10
  minutes.
- Nothing stored is deleted. Turning a feature back on shows it again.
- The command reads the admin token from the server's settings and never prints
  it.
- Change a feature only when it is agreed and the company asks, and record it
  in the actions log.

Meetings, QuickDot and actions in other apps are always off in company apps.
They are not server switches.

### 3. Update the server (backup first)

`qm-onprem update` deletes every Docker image that no container is using when
it finishes. That includes the old version you would roll back to. So save a
copy of the old image before you update.

1. Note the version installed now:

   ```bash
   OLD=$(sudo qm-onprem version); echo "$OLD"
   ```

2. Back up the database. A backup also runs by itself every 6 hours (01:30,
   07:30, 13:30 and 19:30 UTC); the server keeps the last 8. Check the timer
   with `systemctl list-timers qm-backup.timer`. Run one now:

   ```bash
   sudo /opt/quickmind/stack/bin/backup-db.sh
   ```

   It prints where it saved the file (under `/data/quickmind/backups/`). It
   also warns that the backup exists on this server only. Copy it somewhere
   safe inside the company if you can.

3. Save the old image to a file:

   ```bash
   sudo docker save ghcr.io/samiesk/quickmind-onprem:"$OLD" | gzip | sudo tee /root/qm-api-"$OLD".tar.gz > /dev/null
   ```

4. Update to the new version (the version named in the release notes from
   EWP):

   ```bash
   sudo qm-onprem update <new version>
   ```

   It pulls the image (or uses one you loaded with `docker load` if the
   registry cannot be reached), restarts the API and the HTTPS edge, waits for
   `/health`, starts the sandbox if it can, and deletes unused images.

5. Check: `sudo qm-onprem status`. Then sign in from a PC and ask one question.

6. Record the update (old version, new version, time) in the actions log.

`update` only changes the API image. A change to the stack files (a new
service or compose setting) needs the new bundle laid first with
`bootstrap.sh`, then `update`. EWP will say when.

### 4. Roll back

If the new version is not healthy:

1. Load the saved image:

   ```bash
   gunzip -c /root/qm-api-<old version>.tar.gz | sudo docker load
   ```

2. Install it again:

   ```bash
   sudo qm-onprem update <old version>
   ```

3. Check with `sudo qm-onprem status`.
4. If the new version changed the database and the old one does not work with
   it, stop and call EWP. Restoring a database backup is not a `qm-onprem`
   command yet, and the restore script in the repo expects cloud storage that
   this server does not have.

### 5. Read the logs

```bash
sudo qm-onprem logs api        # the API, live; Ctrl+C to stop
sudo qm-onprem logs            # all services
```

Services: `api`, `postgres`, `redis`, `tei` (embeddings), `gotrue` (sign-in),
`caddy` (HTTPS), `netdata`, `dozzle`, `sandbox`.

Netdata (charts) and Dozzle (logs in a browser) listen on the server only. Reach
them with an SSH tunnel:

```bash
ssh -L 19999:127.0.0.1:19999 -L 8080:127.0.0.1:8080 <user>@<server>
```

Then open `http://127.0.0.1:19999` (Netdata) or `http://127.0.0.1:8080`
(Dozzle) on your own PC.

Logs can hold names and request details. Do not paste them into GitHub issues
as they are; remove personal data first.

From v1.2.0-rc.3 the server can also keep every container's log in one
searchable store on the server (`sudo qm-onprem central-logs on`, saved as
`CENTRAL_LOGS` in `onprem.conf`). It is off unless turned on. See
[Server logs](../features/server-logs.md).

Desktop app logs stay on each PC (there is no central logging for them yet).

### 6. Certificate fingerprint

```bash
sudo qm-onprem fingerprint
```

The server uses a self-signed certificate. The company app is built to trust
exactly this certificate. So:

- Compare the fingerprint with the one recorded for the app build. They
  must match.
- Do not delete or replace the certificate under `/data/quickmind/onprem/`. If
  it changes, every app stops connecting until a new app build is made.
- If the server's address changes, the certificate must be remade and the app
  rebuilt. Plan this with the provider first.

### 7. gVisor and the analysis sandbox (data analysis)

Data analysis lets the agent run Python on data to calculate and draw charts.
The code runs in a locked-down `sandbox` container under gVisor (`runsc`): no
internet, a read-only file system, no keys, limits on memory and time. The
release pins sandbox 1.2.4 by digest in the stack's `sandbox.pin`
(v1.2.0-rc.3). It carries the fixes from the third security review of the
sandbox (ADR 0048, #166). The new pin comes with the stack bundle: lay the
bundle with `bootstrap.sh`, then run `update` (step 3).

On the GOFSCO server the sandbox 1.2.4 runs under `runsc` since 2026-12-09,
and the `dataAnalysis` switch is on.

Commands:

```bash
sudo qm-onprem gvisor                     # install gVisor (runsc) from its pinned, signed release; add it to Docker
sudo docker info --format '{{json .Runtimes}}'   # check: the list includes "runsc"
sudo qm-onprem sandbox                    # pull the sandbox image and start it
sudo qm-onprem logs sandbox               # if it does not pass its health check
sudo qm-onprem feature dataAnalysis on    # turn data analysis on for the company
```

Notes:

- `install` and `update` start the sandbox, and install gVisor first when
  Docker has no `runsc` runtime. If gVisor cannot be installed, the rest of
  the install still finishes and says data analysis is unavailable.
- `sudo qm-onprem status` shows the sandbox (image, runtime, running and
  healthy) and warns when it is on and gVisor is missing.
- Settings live in `/etc/quickmind/onprem.conf`: `SANDBOX_TAG` (pinned image
  version; `install`, `update` and `sandbox` take the version and digest from
  the bundle's `sandbox.pin` unless both are pinned here, as
  `infra/onprem/README.md` explains), `SANDBOX_RUNTIME`
  (keep `runsc`; `qm-onprem` does not start the sandbox under `runc` unless
  `SANDBOX_ALLOW_RUNC=1` is also set), `SANDBOX=off` to never start it,
  `SANDBOX_MEM_MB` (the sandbox's memory; by default a quarter of the
  server's memory, at least 5.5 GB and at most 8 GB), `GVISOR_RELEASE` (the
  dated gVisor release).
- Each job may use 1 GB per process and 2 processes or threads, held by the
  kernel; 2 jobs run at a time.
- Each person can run 60 calculations a day (`ANALYSIS_RUNS_PER_DAY` in
  `/etc/quickmind/settings.env`).
- Without the registry, EWP can put the image files in the bundle; they are
  kept in `/opt/quickmind/images` and loaded automatically. Or load the
  sandbox image file by hand:
  `gunzip -c quickmind-onprem-sandbox-<version>.tar.gz | sudo docker load`.
- Re-running `sudo qm-onprem install` keeps Docker's settings, including the
  `runsc` runtime: `/etc/docker/daemon.json` is merged, not replaced (#46).

### 8. Other settings you may be asked to change

- Internal web sites the agent may read from links: `QM_WEB_PAGE_HOSTS` in
  `/etc/quickmind/settings.env`. Apply with
  `sudo qm-onprem update $(sudo qm-onprem version)`.
- Internal hosts for company data sources (MCP): set when the settings were
  made (`<private-hosts>` in `infra/onprem/README.md`). Ask EWP to change it.
- PowerPoint theme: a folder with `theme.json` under
  `/data/quickmind/onprem/pptx-themes/`. No restart needed. See
  `infra/onprem/README.md`.

### 9. Admin web page

The company's admins can open `https://<server>/admin` on the company network
and sign in with the emailed code. The page is view only and has four
sections, each off until you turn it on:

```bash
sudo qm-onprem admin-page                 # list: each section, on or off, since when
sudo qm-onprem admin-page people on       # sections: people, usage, sources, server
```

| Section | Shows | GOFSCO now |
|---|---|---|
| `people` | People and seats | on |
| `usage` | Usage and activity | on |
| `sources` | Data sources and policies | on |
| `server` | Server health and features | on |

Before admins use the page, the company's IT must make their browsers trust
the server's certificate (see `infra/onprem/README.md`, "Admin web page for
the client admin"). Until then keep every section off.

### 10. Company library

With the `library` switch on, you add the company's documents on the server.
The agent searches them and cites the document and page in answers.

```bash
sudo qm-onprem library                            # list: documents, status, pages
sudo qm-onprem library add <file> --title "<title>"   # one file; the title is optional
sudo qm-onprem library retry                      # queue failed documents again
sudo qm-onprem library remove <document id>       # ids are in the list
```

- Files read: PDF (page by page), Word (.docx), PowerPoint (.pptx), Excel
  (.xlsx), Markdown and text. A scanned PDF has no text and is marked so.
- A file is read and indexed in the background; `library` shows when it is
  ready. Adding the same file again queues it again if it failed.
- Files are kept in the database, so backups hold them: plan disk for about
  9 times the library's size.
- The GOFSCO library has no documents yet.

### 11. Prompt library

With the `promptLibrary` switch on, you can publish starter prompts for the
company's people (company admins can do the same through the API).

```bash
sudo qm-onprem prompt                                 # list: id, on or off, uses in 30 days, title
sudo qm-onprem prompt add "<title>" "<prompt text>"
sudo qm-onprem prompt add "<title>" --file <path>     # prompt text from a file
sudo qm-onprem prompt off <prompt id>                 # or on
sudo qm-onprem prompt remove <prompt id>
```

The app screens for prompts come in a later desktop build.

## If something goes wrong

| Problem | What to do |
|---|---|
| `status` says "the API did not answer" | `sudo qm-onprem logs api`. Look at the last lines. Call EWP with the time and the error. |
| `/health` never answers after `update` | The command prints the last 80 API log lines. Roll back (step 4). |
| "could not pull ... and it is not loaded here" | The registry cannot be reached. Load the image file with `docker load`, then run the command again. |
| Licence not active | Call EWP. Do not try to work around it. |
| Apps cannot connect, server healthy | Check the fingerprint (step 6) and the firewall between the PCs and the server. |
| Sandbox: "needs the runsc runtime" | `sudo qm-onprem gvisor`, then `sudo qm-onprem sandbox`. |
| Disk filling up | Check `/data/quickmind/backups/` and saved image files in `/root/`. Delete old saved images you no longer need. |

## Related features

- [Company settings for admins](admin-company-settings.md)
- `infra/onprem/README.md`: full install and setup

## Trust an internal data source

When a data source on your network (for example a company MCP server) uses
its own certificate:

1. Get from the data source's administrator the certificate of the CA that signed its certificate (the file may hold the whole chain), or its own self-signed certificate, with the SHA-256 fingerprint.
2. `sudo qm-onprem trust add <file.pem> <short-name>`. The command accepts a CA or the data source's own self-signed certificate, refuses one that has expired or is signed by someone else without being a CA, shows the subject and SHA-256 fingerprint of each certificate, and asks before adding. Answer `y` only if the fingerprints match. It then restarts the API (about 15 seconds). The CA is used only for hosts in `QM_PRIVATE_HOSTS`, never for the AI providers or other services.
3. Add the host to `QM_PRIVATE_HOSTS` in `/etc/quickmind/settings.env`, then run `sudo qm-onprem update <current version>` so the setting is applied.
4. The admin adds the source in Admin > Data sources, with each person signing in.

`sudo qm-onprem trust list` shows what is trusted; `trust remove <short-name>` removes one.
