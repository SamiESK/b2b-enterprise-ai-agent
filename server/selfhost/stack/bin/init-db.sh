#!/bin/bash
# Prepare an EMPTY database for its first boot (ADR 0046). QuickMind's own
# host never needed this: its database was restored from a copy
# (../../host/stack/bin/restore-db.sh), which brought the roles, the schema
# GoTrue keeps its users in, and the extensions with it. A company's own
# server starts from nothing, and both programs that build the rest refuse to
# start on a bare database:
#
#   · GoTrue migrates into the `auth` schema and cannot create it ("no schema
#     has been selected to create in"); given the schema, its 70 migrations run
#     as quickmind_app, not a superuser (tried on GoTrue v2.196.0);
#   · pgvector needs a superuser to install, and the API's migrations run as
#     quickmind_app.
#
# So, as the container's superuser and only on an empty database: the app's
# role (owner of the data, NOT a superuser, past row-level security as on the
# host), the extensions, and the auth schema. Then the API's own migrations
# (server/migrations.js) and GoTrue's build everything else at boot.
. "$(dirname "$0")/common.sh"

[ -f "$DATA/db-restored" ] && exit 0   # set up before, or restored from a backup

# shellcheck disable=SC1091
. "$DATA/env/db.env"   # POSTGRES_PASSWORD, APP_DB_PASSWORD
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
