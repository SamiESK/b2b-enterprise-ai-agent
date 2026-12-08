# ADR 0052: Central logs on the on-prem server (Loki, Alloy, Grafana)

Date: 2026-12-05 · Status: Proposed

Last updated: 2026-12-08 12:00 UTC

## Context

When a problem is investigated, the evidence is scattered and partly lost
(issue #6). Each container's log is kept by Docker by size only (5 files of
20 MB), so a busy day pushes out the lines from the morning. Dozzle shows
container logs live but keeps no history and cannot search across services.
The proxy (Caddy) keeps no access log at all, so a request that never reached
the API leaves no trace. Issue #4 showed all three gaps at once.

GOFSCO needs every server log in one place on its own server, searchable by
time and by service, kept for 30 days, with nothing leaving its network. The
search screen is for the server's operator, reached from the server only.

Phase 1 of #6 is the server side: a log store, a collector and a search
screen. Phase 2 (a request number on every line) and phase 3 (desktop logs per
user) build on it and are decided separately.

## Decision

1. **An optional layer of the on-prem stack.**
   `infra/onprem/stack/compose.logs.yaml` adds `loki` (the store), `alloy`
   (the collector) and `grafana` (the search screen), all in the compose
   profile `logs`. `qm-onprem` always includes the file, so the project has no
   orphans, but starts the three only when `CENTRAL_LOGS=on` in
   `onprem.conf`. `qm-onprem central-logs on|off|status` switches it and saves
   the choice; `install` and `update` start the layer again when it is on and
   never fail because of it. It is off by default. `off` keeps the stored
   logs; `qm-onprem central-logs purge --yes`, only while off, deletes the
   store, the collector's state and Grafana's settings.

2. **On-prem only for now.** The layer lives in `infra/onprem`, not in
   `infra/selfhost`, so other self-hosted servers do not change. Moving it to
   `selfhost` later is a file move plus a deploy step in `deploy.sh`; the
   layer has no on-prem-specific parts besides the switch in `qm-onprem`.

3. **Alloy as the collector.** Promtail is deprecated in favour of Alloy. The
   stack uses Docker's `local` log driver, whose files cannot be tailed, so
   the collector reads through the Docker API (`loki.source.docker`), as
   Dozzle does. Each stream is labelled `service` (the compose service),
   `container`, `project` and `stream`. Alloy runs as its own user (473) with
   the Docker socket's group added, the socket mounted read-only.

4. **The proxy's access log, without secrets.** The on-prem Caddyfile logs
   the `:443` site to `{$CADDY_ACCESS_LOG:discard}`: `qm-onprem` sets it to
   `stdout` only while the layer is on. The log drops all request and
   response headers (Authorization, cookies) and replaces the query string
   with `?redacted`, since tokens can travel there. Alloy labels these lines
   `kind="access"` and keeps status and method as structured metadata.

5. **Retention and a disk ceiling.** Loki keeps 30 days (`retention_period:
   720h`, compactor retention on). Loki has no size limit of its own, so an
   hourly timer (`qm-logs-guard.timer`, installed only while the layer is on)
   runs `qm-onprem central-logs guard`: above `LOGS_MAX_GB` (10 by default) it
   asks Loki's delete API to remove the oldest lines, keeping the share of the
   stored days that fits in 80% of the ceiling and at least one day. Ingestion
   rate limits stop one noisy container from filling the disk between checks.

6. **Pinned images and limits.** Each image is pinned by version and digest
   in the compose file, and CI validates the store and collector settings
   with those exact images. Limits: Loki 1 GB and 1 CPU, Alloy 512 MB and 0.5
   CPU, Grafana 768 MB and 0.5 CPU, each with a process limit, a read-only
   file system, no capabilities and `no-new-privileges`.

7. **The search screen.** Grafana is published on `127.0.0.1:3000` only, like
   Dozzle (`127.0.0.1:8080`), and reached through an SSH tunnel. Anonymous
   access, basic auth, sign-up, snapshots, Gravatar, plugin downloads, update
   checks and usage reports are off. The admin password is generated once
   into `/etc/quickmind/generated.env` and handed to Grafana in
   `/data/quickmind/env/grafana.env` (mode 600); it is never printed. The Loki
   data source is provisioned and not editable.

8. **Its own networks.** Loki has no authentication of its own, so it is not
   on the stack's shared network. Loki and Alloy are only on `central-logs`,
   an internal network with no route out. Grafana is on `central-logs` and on
   `central-logs-screen`, a plain network that only carries its published
   port. No other container can reach Loki to read logs or call its delete
   API.

9. **No user text in the store.** The store keeps what happened, not what
   anyone asked. The API's log lines print sizes and ids instead of request
   text, answers, transcripts, file names, titles, search words and email
   addresses; a server test fails if a log line prints one of these or a
   quoted value. As a second layer, Alloy replaces text between double quotes
   in `api` and `postgres` lines with `"<removed>"` (this catches text that a
   library puts in an error message, such as part of a body that was not
   valid JSON, or a value in a database error), and every email address with
   `<email>`. CI runs the collector's settings on sample lines to check both.

## Consequences

- **Memory and disk.** About 300 to 750 MB of memory in normal use, at most
  2.3 GB by the limits. Disk is bounded by the ceiling; a quiet
  single-company server stores well under it in 30 days.
- **The collector can call the Docker API.** A read-only mount does not limit
  the API. This is the same exposure Dozzle and Netdata already have. Alloy
  publishes no port and its settings are read-only.
- **Quoted values are gone from API and database lines in the store.** A
  quoted model name or table name in an error is replaced too, so the full
  line has to be read in the container's own Docker log (Dozzle, `qm-onprem
  logs`) while Docker still keeps it. The access log has no headers or query
  strings.
- **Turning the layer off stops retention.** Stored lines stay until `purge`
  is run; the `off` message says so.
- **The ceiling is checked hourly, not enforced on every write.** Between
  checks the store can pass the ceiling by at most the ingestion rate allows,
  and deleted space comes back after the compactor runs (about 2 hours).
- **Switching on or off recreates the proxy** for its access log setting: a
  second or two of refused connections, which the apps retry.
- **Grafana's password is set on its first start.** If it later differs from
  `GRAFANA_ADMIN_PASSWORD`, `qm-onprem central-logs on` resets it from the
  settings file through Grafana's own CLI.
- **An offline bundle does not carry these images yet.** A server that cannot
  reach Docker Hub cannot switch the layer on until they are loaded by hand.
