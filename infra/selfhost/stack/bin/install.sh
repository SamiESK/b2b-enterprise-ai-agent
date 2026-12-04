#!/bin/bash
. "$(dirname "$0")/common.sh"

if ! command -v docker >/dev/null 2>&1 || ! docker compose version >/dev/null 2>&1 || ! command -v jq >/dev/null 2>&1; then
  log "installing Docker, Compose and jq (first deploy)"
  export DEBIAN_FRONTEND=noninteractive
  for _ in $(seq 1 5); do apt-get update -q && break; sleep 10; done
  apt-get install -y -q docker.io jq curl openssl ca-certificates
  apt-get install -y -q docker-compose-v2 || apt-get install -y -q docker-compose-plugin
  systemctl enable --now docker
fi
docker compose version >/dev/null

mkdir -p "$DATA/env" "$DATA/pg" "$DATA/tei" "$DATA/netdata/lib" "$DATA/netdata/cache" "$DATA/backups" "$DATA/caddy/data" "$DATA/caddy/config"
chmod 700 "$DATA/env" "$DATA/backups"

daemon_rc=0
"$STACK/bin/daemon-json.sh" /etc/docker/daemon.json || daemon_rc=$?
case "$daemon_rc" in
  0) ;;
  10) systemctl reload docker 2>/dev/null || systemctl restart docker ;;
  *) echo "!! /etc/docker/daemon.json is not valid JSON: it was left as it is, and Docker's live-restore is not set" >&2 ;;
esac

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
