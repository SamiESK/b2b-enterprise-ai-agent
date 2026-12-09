# Server logs

Last updated: 2026-12-09 21:40 UTC
Maintained by: EWP
Status: draft

## What it does
Keeps every log from the company's server in one place on that server for 30
days, so a problem can be looked up by time and by service after it happened.
Includes the proxy's access log: every request the apps made to the server.

## Who uses it and when
The server operator, when a problem is investigated or after an update is
installed. Company admins and app users do not see it (a screen for company
admins may come later).

## How it works (in plain words)
- Three services run on the server: a log store (Loki), a collector (Grafana
  Alloy) that reads every container's log, and a search screen (Grafana).
- The operator turns them on with `qm-onprem central-logs on`. The search
  screen is reachable from the server only, through an SSH tunnel, with a
  password kept in the server's settings.
- The proxy's access log keeps the method, path, status and time of each
  request, without headers, cookies or the query string.
- The log store, the collector and the search screen have their own network.
  The other services on the server cannot reach the store.
- Turning it off keeps the stored logs; `qm-onprem central-logs purge --yes`
  deletes them.

## What is and is not collected
- Collected: which service wrote the line, the time, request paths, status,
  sizes, durations, ids of accounts, conversations, notes and meetings, and
  errors.
- Not collected: what people ask, dictate or write, the answers, file names,
  note, meeting and conversation titles, search words, or email addresses. The
  API prints sizes and ids instead of these.
- Before a line is stored, text between double quotes in the API's and the
  database's lines is replaced with `"<removed>"`, and every email address with
  `<email>`. This also covers text that a library puts in an error message.
- Lines are kept 30 days, and the store has a disk ceiling (10 GB unless set
  otherwise). Nothing leaves the server.
- Operator steps and queries: `infra/onprem/README.md`, "Central logs".

## Status per client
| Client | On or off | Since | Notes |
|---|---|---|---|
| GOFSCO | Off | | Phase 1 (#6) released in v1.2.0-rc.3 and on the server since 2026-12-09; off until turned on with `qm-onprem central-logs on` |
| MODHS | On hold | | |

## Limits and known issues
- Server logs only. Each API line does not yet carry a request number to follow
  one user action across services (#6, phase 2).
- Desktop app logs stay on each PC until phase 3 (#6).
- On-prem servers only; other company servers do not have it.
- A server that cannot reach Docker Hub must load the three images by hand.

## Related
- Issue #6, ADR 0052
