#!/bin/bash
. "$(dirname "$0")/common.sh"

[ -f "$DATA/db-restored" ] || { log "no database set up yet: nothing to back up"; exit 0; }

stamp="$(date -u +%Y-%m-%dT%H%MZ)"
file="$DATA/backups/${stamp}.dump"
trap 'rm -f "$file.part"' EXIT

dc exec -T postgres pg_dump -U qm_admin -d quickmind -Fc > "$file.part"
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
