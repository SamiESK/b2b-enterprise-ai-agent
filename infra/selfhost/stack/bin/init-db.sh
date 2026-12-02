#!/bin/bash
. "$(dirname "$0")/common.sh"

[ -f "$DATA/db-restored" ] && exit 0

# shellcheck disable=SC1091
. "$DATA/env/db.env"
psql_() { dc exec -T postgres psql -U qm_admin -v ON_ERROR_STOP=1 -q "$@"; }

tables="$(psql_ -d quickmind -Atc "SELECT count(*) FROM information_schema.tables WHERE table_schema NOT IN ('pg_catalog', 'information_schema')" </dev/null)"
if [ "$tables" != 0 ]; then
  log "the database already holds ${tables} tables: not setting it up again"
  touch "$DATA/db-restored"
  exit 0
fi

log "setting up the empty database for its first boot"
psql_ -d postgres <<SQL
DO \$\$ BEGIN CREATE ROLE quickmind_app LOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END \$\$;
ALTER ROLE quickmind_app WITH LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE BYPASSRLS PASSWORD '${APP_DB_PASSWORD}';
ALTER DATABASE quickmind OWNER TO quickmind_app;
SQL
psql_ -d quickmind <<SQL
CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;
CREATE SCHEMA IF NOT EXISTS auth AUTHORIZATION quickmind_app;
SQL

touch "$DATA/db-restored"
log "database ready: quickmind_app owns it; GoTrue and the API build the rest as they start"
