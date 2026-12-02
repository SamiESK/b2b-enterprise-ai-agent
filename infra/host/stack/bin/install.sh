#!/bin/bash
. /opt/quickmind/stack/bin/common.sh

mkdir -p "$DATA/env" "$DATA/pg" "$DATA/caddy/data" "$DATA/caddy/config"
chmod 700 "$DATA/env"

changed=0

mkdir -p /etc/systemd/system/docker.service.d
dropin=/etc/systemd/system/docker.service.d/quickmind.conf
want="$(printf '[Unit]\nRequiresMountsFor=/data\n')"
if [ "$(cat "$dropin" 2>/dev/null)" != "$want" ]; then
  printf '%s\n' "$want" > "$dropin"
  changed=1
fi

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
