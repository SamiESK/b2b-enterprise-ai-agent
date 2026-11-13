#!/bin/bash
# Idempotent setup of a company's own server (ADR 0046): the packages,
# directories and timers the stack needs. Every deploy runs it, so a new
# machine needs nothing but SSH and this repository's deploy: Docker is
# installed here on the first one.
. "$(dirname "$0")/common.sh"

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  log "installing Docker, Compose and jq (first deploy)"
  export DEBIAN_FRONTEND=noninteractive
  for _ in $(seq 1 5); do apt-get update -q && break; sleep 10; done
  apt-get install -y -q docker.io jq curl openssl ca-certificates
  # Ubuntu's own package name, then Docker's, whichever this release has.
  apt-get install -y -q docker-compose-v2 || apt-get install -y -q docker-compose-plugin
  systemctl enable --now docker
fi
docker compose version >/dev/null

mkdir -p "$DATA/env" "$DATA/pg" "$DATA/tei" "$DATA/netdata/lib" "$DATA/netdata/cache" "$DATA/backups" "$DATA/caddy/data" "$DATA/caddy/config"
chmod 700 "$DATA/env" "$DATA/backups"

# live-restore: when the system updates docker.io and restarts the daemon, the
# containers keep running instead of all restarting (as on QuickMind's host).
daemon_json='{"live-restore": true}'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$daemon_json" ]; then
  mkdir -p /etc/docker
  printf '%s\n' "$daemon_json" > /etc/docker/daemon.json
  systemctl reload docker 2>/dev/null || systemctl restart docker
fi

# The host's timers, the scripts behind them this folder's: backups (to R2
# when it is set up, else kept on this disk), the container watchdog, and the
# heartbeat. Not Sign in with Apple's secret: a company's app has no Apple.
changed=0
for name in qm-backup qm-watchdog qm-heartbeat; do
  for unit in "$STACK/systemd/$name.service" "$STACK/systemd/$name.timer"; do
    dest="/etc/systemd/system/$(basename "$unit")"
    if ! cmp -s "$unit" "$dest"; then
      install -m 644 "$unit" "$dest"
      changed=1
    fi
  done
done
if [ "$changed" = 1 ]; then systemctl daemon-reload; fi
systemctl enable --now qm-backup.timer qm-watchdog.timer qm-heartbeat.timer >/dev/null
