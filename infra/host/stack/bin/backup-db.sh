#!/bin/bash
. /opt/quickmind/stack/bin/common.sh

[ -f "$DATA/db-restored" ] || { log "no database restored yet — nothing to back up"; exit 0; }

file="$DATA/backup.dump"
trap 'rm -f "$file"' EXIT
key="db/$(date -u +%Y-%m-%dT%H%MZ).dump"

dc exec -T postgres pg_dump -U qm_admin -d quickmind -Fc > "$file"
dc exec -T postgres pg_restore -l < "$file" > /dev/null
aws s3 cp --only-show-errors "$file" "s3://${BUCKET}/${key}"
log "backed up $(du -h "$file" | cut -f1) to s3://${BUCKET}/${key}"

ping_url="$(aws ssm get-parameter --name "/quickmind/${ENVIRONMENT}/host/BACKUP_PING_URL" \
  --query Parameter.Value --output text 2>/dev/null || true)"
if [ -n "$ping_url" ] && [ "$ping_url" != "None" ]; then
  curl -fsS --max-time 10 -o /dev/null "$ping_url" || log "backup ping failed (the backup itself succeeded)"
fi
