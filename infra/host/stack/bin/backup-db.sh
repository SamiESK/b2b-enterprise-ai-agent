#!/bin/bash
# Logical backup every 6 hours: pg_dump -> s3://<bucket>/db/<timestamp>.dump
# (systemd qm-backup.timer, 01:30/07:30/13:30/19:30 UTC — at most 6 hours of
# data at risk, was 24; the bucket's lifecycle rule deletes them after 14 days,
# and bucket versioning keeps an overwritten or deleted dump recoverable).
# Restore with bin/restore-db.sh.
#
# Dumped to a local file and CHECKED before upload, so a failed dump can never
# land in S3 looking like a good backup. If /quickmind/<env>/host/BACKUP_PING_URL
# exists (e.g. a free healthchecks.io check), it is pinged on success, so a
# backup that silently stops running raises an alert somewhere you will see.
. /opt/quickmind/stack/bin/common.sh

[ -f "$DATA/db-restored" ] || { log "no database restored yet — nothing to back up"; exit 0; }

file="$DATA/backup.dump"
trap 'rm -f "$file"' EXIT
key="db/$(date -u +%Y-%m-%dT%H%MZ).dump"

dc exec -T postgres pg_dump -U qm_admin -d quickmind -Fc > "$file"
# A truncated or empty archive fails to list.
dc exec -T postgres pg_restore -l < "$file" > /dev/null
aws s3 cp --only-show-errors "$file" "s3://${BUCKET}/${key}"
log "backed up $(du -h "$file" | cut -f1) to s3://${BUCKET}/${key}"

ping_url="$(aws ssm get-parameter --name "/quickmind/${ENVIRONMENT}/host/BACKUP_PING_URL" \
  --query Parameter.Value --output text 2>/dev/null || true)"
if [ -n "$ping_url" ] && [ "$ping_url" != "None" ]; then
  curl -fsS --max-time 10 -o /dev/null "$ping_url" || log "backup ping failed (the backup itself succeeded)"
fi
