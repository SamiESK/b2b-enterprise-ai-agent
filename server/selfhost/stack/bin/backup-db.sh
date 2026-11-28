#!/bin/bash
# Backup every 6 hours on a company's own server (qm-backup.timer, 01:30,
# 07:30, 13:30, 19:30 UTC; ADR 0046): pg_dump to /data/quickmind/backups,
# CHECKED before it counts, the newest 8 (two days) kept there, and each one
# copied to the server's R2 bucket (db/<time>.dump) when R2 is set up. Without
# R2 a lost disk loses the data with it: the log says so every time.
#
# Restore one with the host's restore-db.sh (s3://<bucket>/db/<time>.dump: its
# `aws` is R2 here). If BACKUP_PING_URL is in the server's settings (a free
# healthchecks.io check), it is pinged on success, so a backup that silently
# stops running raises an alert.
. "$(dirname "$0")/common.sh"

[ -f "$DATA/db-restored" ] || { log "no database set up yet: nothing to back up"; exit 0; }

stamp="$(date -u +%Y-%m-%dT%H%MZ)"
file="$DATA/backups/${stamp}.dump"
trap 'rm -f "$file.part"' EXIT

dc exec -T postgres pg_dump -U qm_admin -d quickmind -Fc > "$file.part"
# A truncated or empty archive fails to list.
dc exec -T postgres pg_restore -l < "$file.part" > /dev/null
mv "$file.part" "$file"
chmod 600 "$file"
log "backed up $(du -h "$file" | cut -f1) to ${file}"

# shellcheck disable=SC2012 # names are timestamps we wrote
ls -1t "$DATA"/backups/*.dump 2>/dev/null | tail -n +9 | xargs -r rm -f

if r2_ready; then
  aws s3 cp --only-show-errors "$file" "s3://${BUCKET}/db/${stamp}.dump"
  log "copied to R2: s3://${BUCKET}/db/${stamp}.dump"
else
  log "!! R2 is not set up for this server: this backup exists on this server only"
fi

ping_url="$(setting "$SETTINGS" BACKUP_PING_URL)"
if [ -n "$ping_url" ]; then
  curl -fsS --max-time 10 -o /dev/null "$ping_url" || log "backup ping failed (the backup itself succeeded)"
fi
