#!/bin/bash
. /opt/quickmind/stack/bin/common.sh

[ -f "$DATA/db-restored" ] || exit 0
exec 9>/run/qm-deploy.lock
flock -n 9 || exit 0

uptime_s() {
  local started
  started="$(docker inspect -f '{{.State.StartedAt}}' "quickmind-$1-1" 2>/dev/null || true)"
  [ -n "$started" ] || { echo 999999; return; }
  echo $(( $(date +%s) - $(date -d "$started" +%s 2>/dev/null || echo 0) ))
}

check() {
  local name="$1" url="$2" state="/run/qm-watchdog.$1"
  if [ "$(uptime_s "$name")" -lt 300 ]; then rm -f "$state"; return; fi
  if curl -fsS --max-time 10 "$url" >/dev/null 2>&1; then
    rm -f "$state"
    return
  fi
  local n=$(( $(cat "$state" 2>/dev/null || echo 0) + 1 ))
  echo "$n" > "$state"
  if [ "$n" -ge 3 ]; then
    log "${name} failed ${n} health checks in a row — restarting it"
    dc restart "$name" >/dev/null
    rm -f "$state"
  fi
}

check api http://127.0.0.1:5000/health
check gotrue http://127.0.0.1:9998/health
