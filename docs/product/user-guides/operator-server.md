# Running the on-prem server

Last updated: 2026-12-10 06:23 UTC
Maintained by: EWP
Status: draft
For: operator
Applies to: app 1.1.0 / server 2026-12-04 and later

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
- Prepare gVisor and the analysis sandbox for data analysis.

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

Healthy means: status ok, database ok, licence active, and all containers up.

The licence is checked every hour. If the provider pauses the licence, the server stops
within the hour. If the server cannot check in for 7 days, it stops by itself.

### 2. Turn features on and off

```bash
sudo qm-onprem feature                   # list: each feature, on or off, since when
sudo qm-onprem feature voice off
sudo qm-onprem feature dailyBrief off
sudo qm-onprem feature dataAnalysis off
```

| Feature | What it controls | GOFSCO now |
|---|---|---|
| `voice` | Dictation, spoken commands, read aloud, AI Voice; also hides Dictionary and Snippets | off |
| `dailyBrief` | The Home card and the morning notification | off |
| `dataAnalysis` | Calculations and charts in a sandbox | off (being built) |
| `canvas` | A document beside the chat that the person and the agent change in place (app update needed) | off (being built) |
| `codeTasks` | Pictures and files made by a short program in the same sandbox. Needs sandbox image 1.3.0 or later, published with the next sandbox release | off |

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

Desktop app logs stay on each PC (there is no central logging yet).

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

### 7. gVisor and the analysis sandbox (coming with data analysis)

Data analysis lets the agent run Python on data to calculate and draw charts.
The code runs in a locked-down `sandbox` container under gVisor (`runsc`): no
internet, a read-only file system, no keys, limits on memory and time. It is
off for GOFSCO until the security review is finished. Do not turn it on before
EWP says so.

gVisor was installed on the GOFSCO server on 2026-12-04. The sandbox is not
running yet.

Commands:

```bash
sudo qm-onprem gvisor                     # install gVisor (runsc) from its pinned, signed release; add it to Docker
sudo docker info --format '{{json .Runtimes}}'   # check: the list includes "runsc"
sudo qm-onprem sandbox                    # pull the sandbox image and start it
sudo qm-onprem logs sandbox               # if it does not pass its health check
sudo qm-onprem feature dataAnalysis on    # only when EWP says so
```

Notes:

- `install` and `update` start the sandbox, and install gVisor first when
  Docker has no `runsc` runtime. If gVisor cannot be installed, the rest of
  the install still finishes and says data analysis is unavailable.
- `sudo qm-onprem status` shows the sandbox (image, runtime, running and
  healthy) and warns when it is on and gVisor is missing.
- Settings live in `/etc/quickmind/onprem.conf`: `SANDBOX_TAG` (pinned image
  version), `SANDBOX_RUNTIME` (keep `runsc`; `runc` is weaker), `SANDBOX=off`
  to never start it, `GVISOR_RELEASE` (the dated gVisor release).
- Each person can run 60 calculations a day (`ANALYSIS_RUNS_PER_DAY` in
  `/etc/quickmind/settings.env`).
- The sandbox runs two jobs at once. A company can use both while no other
  company waits. When another company has a job waiting, the next free
  slot goes to that company, so one company holds at most
  `SANDBOX_COMPANY_RUNS` (1 by default) while others wait. One company
  holds at most `SANDBOX_COMPANY_WAITING` (5 by default) of the 10 waiting
  places. Past that, a run gets the "busy" message. Both are set in
  `/etc/quickmind/settings.env`.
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

1. Get from the data source's owner the certificate of the CA that signed its certificate (the file may hold the whole chain), or its own self-signed certificate, with the SHA-256 fingerprint.
2. `sudo qm-onprem trust add <file.pem> <short-name>`. The command accepts a CA or the data source's own self-signed certificate, refuses one that has expired or is signed by someone else without being a CA, shows the subject and SHA-256 fingerprint of each certificate, and asks before adding. Answer `y` only if the fingerprints match. It then restarts the API (about 15 seconds). The CA is used only for hosts in `QM_PRIVATE_HOSTS`, never for the AI providers or other services.
3. Add the host to `QM_PRIVATE_HOSTS` in `/etc/quickmind/settings.env`, then run `sudo qm-onprem update <current version>` so the setting is applied.
4. The admin adds the source in Admin > Data sources, with each person signing in.

`sudo qm-onprem trust list` shows what is trusted; `trust remove <short-name>` removes one.
