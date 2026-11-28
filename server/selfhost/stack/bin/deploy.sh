#!/bin/bash
# Bring a company's own server (ADR 0046) to the stack in /opt/quickmind/stack
# and the given API image, and prove it.
#
#   deploy.sh [image-tag]     (no tag = keep whatever tag is live)
#
# Run over SSH by .github/workflows/deploy-selfhost.yml, which has just copied
# the stack, written /etc/quickmind/host.conf and settings.env from the
# server's GitHub environment, and signed Docker in to ghcr.io for the pull.
# The first run on a new machine installs Docker and sets up the empty
# database. Safe to re-run. Exits non-zero unless /health answers with the
# requested build, so "the command succeeded" means "that build is serving".
. "$(dirname "$0")/common.sh"
take_lock

TAG="${1:-}"
if [ -n "$TAG" ] && ! [[ "$TAG" =~ ^[A-Za-z0-9._-]+$ ]]; then
  echo "bad image tag: ${TAG}" >&2; exit 1
fi
chmod +x "$STACK"/bin/*.sh

"$STACK/bin/install.sh"
"$STACK/bin/secrets.sh"
"$STACK/bin/render-env.sh"

# Pull the requested image BEFORE recording it as live, so a tag that does not
# exist fails here and leaves the running build untouched.
if [ -n "$TAG" ]; then
  log "pull ${API_IMAGE_REPO}:${TAG}"
  docker pull --quiet "${API_IMAGE_REPO}:${TAG}" >/dev/null
  printf 'API_TAG=%s\n' "$TAG" > "$DATA/image.env"
fi
write_compose_env

dc up -d postgres
wait_pg
"$STACK/bin/init-db.sh"
# Keep quickmind_app's password equal to the server's, and its row-level
# security bypass (the host's restore-db.sh explains why it needs one).
# shellcheck disable=SC1091
. "$DATA/env/db.env"
dc exec -T postgres psql -U qm_admin -d postgres -v ON_ERROR_STOP=1 -q \
  <<< "ALTER ROLE quickmind_app WITH BYPASSRLS PASSWORD '${APP_DB_PASSWORD}';" >/dev/null
# GoTrue's migration 20240612123726 grants on its tables "to postgres", a role
# every stock and Supabase database has and this one does not (its superuser
# is qm_admin): without it GoTrue stopped there, 49 of 70, restarting every
# minute, and every sign-in got a 502 (2026-11-13). A role no one can log in as.
dc exec -T postgres psql -U qm_admin -d postgres -v ON_ERROR_STOP=1 -q \
  <<< 'DO $$ BEGIN CREATE ROLE postgres NOLOGIN; EXCEPTION WHEN duplicate_object THEN NULL; END $$;' >/dev/null

log "start tei + gotrue + api"
dc up -d --quiet-pull tei gotrue api
# What operators watch the server with (127.0.0.1 only, through SSH).
dc up -d --quiet-pull netdata dozzle

# The edge takes public traffic and gets the certificate. Caddy starts only
# once the domain points here: started earlier, its certificate requests fail
# and back off for hours (as on QuickMind's host).
dns_points_here() {
  local want mine ip
  want="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1}' | sort -u)"
  [ -n "$want" ] || return 1
  mine=" $(hostname -I 2>/dev/null) $(curl -fsS --max-time 5 https://icanhazip.com 2>/dev/null || true) "
  for ip in $want; do
    case "$mine" in *" $ip "*) return 0 ;; esac
  done
  return 1
}
if [ ! -f "$DATA/edge-enabled" ] && dns_points_here; then
  touch "$DATA/edge-enabled"
  log "${DOMAIN} points here: starting the edge (Caddy gets its certificate now)"
fi
if [ -f "$DATA/edge-enabled" ]; then
  dc --profile edge up -d --quiet-pull caddy
else
  log "!! ${DOMAIN} does not point at this server yet: the API runs, but not on the internet. Add the DNS record and deploy again."
fi

# Migrations run before the API listens, and the first boot builds the whole
# database, so allow a few minutes.
want="${TAG:-}"
for _ in $(seq 1 120); do
  body="$(curl -fsS --max-time 5 http://127.0.0.1:5000/health 2>/dev/null || true)"
  got="$(printf '%s' "$body" | jq -r '.commit // empty' 2>/dev/null || true)"
  if [ -n "$got" ] && { [ -z "$want" ] || [ "$want" = latest ] || [ "$got" = "$want" ]; }; then
    log "serving ${got}: $(printf '%s' "$body" | jq -c '{status, db}')"
    # Memory search: TEI downloads its model on its first start (minutes).
    if dc exec -T api node -e "fetch('http://tei:80/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))" >/dev/null 2>&1; then
      log "memory search: ${TEI_MODEL} is ready"
    else
      log "memory search: TEI is still loading ${TEI_MODEL} (a new server downloads it first); keywords stand in until then"
    fi
    docker image prune -af >/dev/null
    exit 0
  fi
  sleep 2
done

echo "!! /health never reported ${want:-a build} — last 80 API log lines:" >&2
dc logs --no-color --tail 80 api >&2 || true
exit 1
