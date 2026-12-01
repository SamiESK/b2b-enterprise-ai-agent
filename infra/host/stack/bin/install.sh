#!/bin/bash
# Idempotent host setup: directories and the systemd timers. Run by user_data
# at first boot and by every deploy (so a changed unit file takes effect).
. /opt/quickmind/stack/bin/common.sh

mkdir -p "$DATA/env" "$DATA/pg" "$DATA/caddy/data" "$DATA/caddy/config"
chmod 700 "$DATA/env"

changed=0

# Docker must not start before the data volume is mounted. If it did, the bind
# mounts would land in an empty /data on the ROOT disk and Postgres would
# initialise a brand-new, empty database there.
mkdir -p /etc/systemd/system/docker.service.d
dropin=/etc/systemd/system/docker.service.d/quickmind.conf
want="$(printf '[Unit]\nRequiresMountsFor=/data\n')"
if [ "$(cat "$dropin" 2>/dev/null)" != "$want" ]; then
  printf '%s\n' "$want" > "$dropin"
  changed=1
fi

# live-restore: when unattended-upgrades updates docker.io or containerd and
# restarts the daemon, the containers keep running instead of all restarting.
# Do NOT add "userland-proxy": false here: the API reaches Caddy at its own
# public hostname through host-gateway (compose.yaml extra_hosts), and from the
# same Docker network that path only works through the userland proxy.
daemon_json='{"live-restore": true}'
if [ "$(cat /etc/docker/daemon.json 2>/dev/null)" != "$daemon_json" ]; then
  mkdir -p /etc/docker
  printf '%s\n' "$daemon_json" > /etc/docker/daemon.json
  systemctl reload docker 2>/dev/null || systemctl restart docker
fi

for unit in "$STACK"/systemd/*; do
  dest="/etc/systemd/system/$(basename "$unit")"
  if ! cmp -s "$unit" "$dest"; then
    install -m 644 "$unit" "$dest"
    changed=1
  fi
done
if [ "$changed" = 1 ]; then systemctl daemon-reload; fi
systemctl enable --now qm-backup.timer qm-watchdog.timer qm-heartbeat.timer qm-apple-secret.timer >/dev/null
