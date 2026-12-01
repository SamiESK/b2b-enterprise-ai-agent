#!/bin/bash
# REPLACE the host's database with a pg_dump (custom format) from S3, verify
# it, then start the app on it. Used for the move off RDS (scripts/migrate-db.sh)
# and for disaster recovery from a nightly dump:
#
#   restore-db.sh s3://<bucket>/migration/quickmind.dump
#   QM_FORCE_RESTORE=1 restore-db.sh s3://<bucket>/db/2026-10-03T0730Z.dump
#
# Next to a migration dump, the dump task leaves roles.txt (roles its RLS
# policies name) and counts.txt (exact row counts per table). With counts.txt
# present every table is compared after the restore; QM_STRICT_COUNTS=1 (the
# cutover) refuses to start the app on any difference.
#
# Guards, because this DROPS the live database:
#   · once the host is serving the public (edge-enabled), it refuses unless
#     QM_FORCE_RESTORE=1 — re-running the migration after cutover would
#     otherwise replace production with the stale RDS copy;
#   · whenever there is a database to lose, it is dumped to
#     s3://<bucket>/db/pre-restore-<time>.dump first.
. /opt/quickmind/stack/bin/common.sh
take_lock

SRC="${1:?usage: restore-db.sh s3://bucket/path/file.dump}"
DIR="${SRC%/*}"

if [ -f "$DATA/edge-enabled" ] && [ "${QM_FORCE_RESTORE:-}" != 1 ]; then
  echo "!! refusing: this host is LIVE (edge-enabled). Restoring now replaces production data." >&2
  echo "   If that is really what you want: QM_FORCE_RESTORE=1 $0 $*" >&2
  exit 1
fi

psql_() { dc exec -T postgres psql -U qm_admin -v ON_ERROR_STOP=1 "$@"; }
# `docker exec` forwards THIS script's stdin into the container, so a psql_ call
# inside a `while read … done < file` loop silently eats the rest of the file:
# the first rehearsal created one role and one extension and skipped the rest
# (vector among them, so the memory tables never restored). Every psql_ in a
# loop therefore reads from /dev/null.

"$STACK/bin/render-env.sh"
# shellcheck disable=SC1091
. "$DATA/env/db.env" # POSTGRES_PASSWORD, APP_DB_PASSWORD
write_compose_env
dc up -d postgres
wait_pg

if [ -f "$DATA/db-restored" ]; then
  safety="db/pre-restore-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
  log "safety dump of the current database -> s3://${BUCKET}/${safety}"
  dc exec -T postgres pg_dump -U qm_admin -d quickmind -Fc > "$DATA/pre-restore.dump"
  dc exec -T postgres pg_restore -l < "$DATA/pre-restore.dump" > /dev/null
  aws s3 cp --only-show-errors "$DATA/pre-restore.dump" "s3://${BUCKET}/${safety}"
  rm -f "$DATA/pre-restore.dump"
fi

log "stop api + gotrue (nothing may write during the restore)"
dc stop api gotrue >/dev/null 2>&1 || true
dc --profile edge stop caddy >/dev/null 2>&1 || true
rm -f "$DATA/db-restored"

log "download ${SRC}"
aws s3 cp --only-show-errors "$SRC" "$DATA/restore.dump"
dc exec -T postgres pg_restore -l < "$DATA/restore.dump" > "$DATA/restore.toc" \
  || { echo "!! ${SRC} is not a readable pg_dump archive" >&2; exit 1; }
: > "$DATA/roles.txt"; : > "$DATA/counts.txt"; : > "$DATA/extensions.txt"
aws s3 cp --only-show-errors "${DIR}/roles.txt" "$DATA/roles.txt" 2>/dev/null || true
aws s3 cp --only-show-errors "${DIR}/counts.txt" "$DATA/counts.txt" 2>/dev/null || true
aws s3 cp --only-show-errors "${DIR}/extensions.txt" "$DATA/extensions.txt" 2>/dev/null || true
if [ "${QM_STRICT_COUNTS:-}" = 1 ] && [ ! -s "$DATA/counts.txt" ]; then
  echo "!! strict mode needs ${DIR}/counts.txt to compare against, and it is missing or empty" >&2
  exit 1
fi

# The app and GoTrue connect as quickmind_app: it OWNS the database and every
# object in it, and is NOT a superuser. It DOES bypass row-level security: the
# app is the trusted service connection and filters by user_id itself; the RLS
# policies are a second layer for any LESS-trusted connection (migrations.js,
# "Row Level Security"). On RDS that bypass came from owning the tables; here
# the first cutover proved ownership alone is not enough ("new row violates
# row-level security policy for table users" on every request), so it is
# granted outright. (qm_admin, the container's superuser,
# could run shell commands through COPY ... FROM PROGRAM; an injection bug
# should not be able to reach that.) Hex password: no quoting hazards.
log "recreate the database, owned by quickmind_app"
psql_ -d postgres -q <<SQL
DO \$\$ BEGIN CREATE ROLE quickmind_app LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
ALTER ROLE quickmind_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${APP_DB_PASSWORD}';
DROP DATABASE IF EXISTS quickmind WITH (FORCE);
CREATE DATABASE quickmind OWNER quickmind_app;
SQL

# Roles the dump's RLS policies name (authenticated, anon, ...). NOLOGIN: they
# exist so the policies restore; nothing connects as them.
while IFS= read -r role; do
  [ -n "$role" ] || continue
  case "$role" in qm_admin|quickmind_app) continue ;; esac
  if ! [[ "$role" =~ ^[a-z_][a-z0-9_]*$ ]]; then log "skip odd role name: ${role}"; continue; fi
  psql_ -d postgres -q -c "DO \$\$ BEGIN CREATE ROLE \"${role}\" NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$" >/dev/null </dev/null
done < "$DATA/roles.txt"

# Extensions need a superuser to create; everything else is restored AS
# quickmind_app (--role), so it owns what it creates. Each goes into the SAME
# schema it lived in on the source (extensions.txt: name|schema): a
# Supabase-style `extensions` schema matters, because defaults and functions
# call extensions.<fn>. Without the file (a nightly dump of our own), they go
# in public, which is where this host created them in the first place.
if [ -s "$DATA/extensions.txt" ]; then
  ext_list="$(cat "$DATA/extensions.txt")"
else
  ext_list="$(awk '$4 == "EXTENSION" && $5 == "-" { print $6 "|public" }' "$DATA/restore.toc")"
fi
while IFS='|' read -r ext nsp; do
  [ -n "$ext" ] && [ "$ext" != plpgsql ] || continue
  if ! [[ "$ext" =~ ^[a-z0-9_-]+$ && "$nsp" =~ ^[a-z_][a-z0-9_]*$ ]]; then log "skip odd extension entry: ${ext}|${nsp}"; continue; fi
  if psql_ -d quickmind -q -c "CREATE SCHEMA IF NOT EXISTS \"${nsp}\" AUTHORIZATION quickmind_app" \
       -c "CREATE EXTENSION IF NOT EXISTS \"${ext}\" WITH SCHEMA \"${nsp}\"" >/dev/null 2>&1 </dev/null; then
    log "extension ${ext} (schema ${nsp}): ok"
  else
    log "extension ${ext}: NOT AVAILABLE here (RDS-only?) — objects using it will fail to restore"
  fi
done <<< "$ext_list"

log "pg_restore"
rc=0
dc exec -T postgres pg_restore -U qm_admin --role=quickmind_app -d quickmind --no-owner --no-privileges \
  < "$DATA/restore.dump" 2> "$DATA/restore.log" || rc=$?
if [ -s "$DATA/restore.log" ]; then
  log "pg_restore reported $(grep -c 'error:' "$DATA/restore.log" || true) error(s), each with the statement that hit it:"
  # pg_restore prints "Command was: <sql>" after each error; show the start of
  # it so an error can be tied to the object it came from.
  awk '/error:/ { sub(/^pg_restore: error: could not execute query: /, ""); err = $0; next }
       /^Command was:/ && err != "" { print "  - " err "\n      " substr($0, 14, 150); err = "" }' \
    "$DATA/restore.log" | head -80 || true
fi
if [ "$rc" -ne 0 ] && ! grep -q 'errors ignored on restore' "$DATA/restore.log"; then
  echo "!! pg_restore failed (exit ${rc}); see ${DATA}/restore.log" >&2
  exit 1
fi
psql_ -d quickmind -q -c 'ANALYZE' >/dev/null

# ── Did every row arrive? ────────────────────────────────────────────────────
# pg_restore "ignores" errors, including a failed table or a failed COPY. The
# API's own migrations would then recreate a missing table EMPTY and hide the
# loss. So compare exact counts per table with the source.
if [ -s "$DATA/counts.txt" ]; then
  log "comparing row counts with the source ($(wc -l < "$DATA/counts.txt") tables)"
  diffs="$( { printf '%s\n' \
      "CREATE TEMP TABLE src (t text, n bigint);" \
      "CREATE TEMP TABLE dst (t text, n bigint);" \
      "COPY src FROM STDIN WITH (DELIMITER '|');"
    cat "$DATA/counts.txt"
    printf '%s\n' '\.' \
      "SELECT format('INSERT INTO dst SELECT %L, count(*) FROM %s', t, t) FROM src WHERE to_regclass(t) IS NOT NULL \\gexec" \
      "SELECT s.t || ': source ' || s.n || ', here ' || coalesce(d.n::text, 'MISSING') FROM src s LEFT JOIN dst d USING (t) WHERE d.n IS DISTINCT FROM s.n ORDER BY 1;"
  } | dc exec -T postgres psql -U qm_admin -d quickmind -v ON_ERROR_STOP=1 -q -At )"
  if [ -n "$diffs" ]; then
    echo "!! row counts differ from the source:" >&2
    printf '%s\n' "$diffs" | head -40 >&2
    if [ "${QM_STRICT_COUNTS:-}" = 1 ]; then
      echo "!! not starting the app on an incomplete copy (QM_STRICT_COUNTS=1)" >&2
      exit 1
    fi
    log "(rehearsal: the source was live while it was dumped, so small differences in busy tables are expected)"
  else
    log "every table matches the source row for row"
  fi
else
  # Strict mode already refused above when counts.txt was missing.
  log "no counts.txt next to the dump — row counts not compared"
fi

log "restored: $(psql_ -d quickmind -Atc "SELECT (SELECT count(*) FROM auth.users) || ' sign-in accounts, ' || (SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public') || ' public tables'")"

touch "$DATA/db-restored"
rm -f "$DATA/restore.dump" "$DATA/restore.toc"

"$STACK/bin/deploy.sh"
