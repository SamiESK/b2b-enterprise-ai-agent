#!/bin/bash
# Every 5 minutes (qm-heartbeat.timer): tell an outside dead-man's switch that
# a company's own server is healthy (ADR 0046), as QuickMind's host does: the
# API and GoTrue answer on the machine, the public HTTPS address answers once
# the edge is on, memory search's TEI answers, and the disk is not past
# DISK_MAX_PCT. A failure pings <url>/fail with the reason.
#
# Off until HEALTH_PING_URL is in the server's settings (SERVER_SETTINGS),
# e.g. a free healthchecks.io check: period 5 min, grace 10 min.
. "$(dirname "$0")/common.sh"
set +e

DISK_MAX_PCT=85

url="$(setting "$SETTINGS" HEALTH_PING_URL)"
[ -n "$url" ] || exit 0

problems=()
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:5000/health || problems+=("api not answering")
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:9998/health || problems+=("gotrue not answering")
if [ -f "$DATA/edge-enabled" ] && [ -n "${DOMAIN:-}" ]; then
  curl -fsS --max-time 15 -o /dev/null "https://${DOMAIN}/health" || problems+=("https://${DOMAIN} not answering (DNS, Caddy or certificate)")
fi
dc exec -T api node -e "fetch('http://tei:80/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1 \
  || problems+=("TEI not answering (memory search on keywords only)")
pct="$(df --output=pcent "$DATA" 2>/dev/null | tail -1 | tr -dc '0-9')"
[ -n "$pct" ] && [ "$pct" -ge "$DISK_MAX_PCT" ] && problems+=("disk at ${pct}%")

if [ ${#problems[@]} -eq 0 ]; then
  curl -fsS --max-time 10 -o /dev/null "$url"
else
  msg="$(IFS='; '; echo "${problems[*]}")"
  log "unhealthy: ${msg}"
  curl -fsS --max-time 10 -o /dev/null --data-raw "$msg" "${url%/}/fail"
fi
exit 0
