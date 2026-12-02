#!/bin/bash
. /opt/quickmind/stack/bin/common.sh
set +e

DISK_MAX_PCT=85

url="$(aws ssm get-parameter --name "/quickmind/${ENVIRONMENT}/host/HEALTH_PING_URL" \
  --query Parameter.Value --output text 2>/dev/null)"
[ -n "$url" ] && [ "$url" != "None" ] || exit 0

problems=()
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:5000/health || problems+=("api not answering")
curl -fsS --max-time 10 -o /dev/null http://127.0.0.1:9998/health || problems+=("gotrue not answering")
if [ -f "$DATA/edge-enabled" ] && [ -n "${DOMAIN:-}" ]; then
  curl -fsS --max-time 15 -o /dev/null "https://${DOMAIN}/health" || problems+=("https://${DOMAIN} not answering (DNS, Caddy or certificate)")
fi
for mount in / /data; do
  pct="$(df --output=pcent "$mount" 2>/dev/null | tail -1 | tr -dc '0-9')"
  [ -n "$pct" ] && [ "$pct" -ge "$DISK_MAX_PCT" ] && problems+=("disk ${mount} at ${pct}%")
done

if [ ${#problems[@]} -eq 0 ]; then
  curl -fsS --max-time 10 -o /dev/null "$url"
else
  msg="$(IFS='; '; echo "${problems[*]}")"
  log "unhealthy: ${msg}"
  curl -fsS --max-time 10 -o /dev/null --data-raw "$msg" "${url%/}/fail"
fi
exit 0
