#!/bin/bash
# Every minute (qm-watchdog.timer): restart a container whose health endpoint
# has failed three checks in a row. Docker restarts a container that EXITS; this
# covers the one that is running but no longer answering.
. /opt/quickmind/stack/bin/common.sh

[ -f "$DATA/db-restored" ] || exit 0
# A deploy or restore is in progress: those stop and start things on purpose.
exec 9>/run/qm-deploy.lock
flock -n 9 || exit 0

# Seconds since the container last started; a large number if it is unknown.
uptime_s() {
  local started
  started="$(docker inspect -f '{{.State.StartedAt}}' "quickmind-$1-1" 2>/dev/null || true)"
  [ -n "$started" ] || { echo 999999; return; }
  echo $(( $(date +%s) - $(date -d "$started" +%s 2>/dev/null || echo 0) ))
}

check() {
  local name="$1" url="$2" state="/run/qm-watchdog.$1"
  # Give a fresh start 5 minutes (migrations, a CPU-starved boot) before
  # judging it, or a slow start becomes a restart loop.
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
