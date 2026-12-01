#!/bin/bash
# Bring the host to the current stack + the given API image, and prove it.
#
#   deploy.sh [image-tag]     (no tag = keep whatever tag is live)
#
# Called by CI over SSM (scripts/deploy-host.sh) and by user_data at first
# boot. Safe to re-run. Exits non-zero unless /health answers with the
# requested build, so "the command succeeded" means "that build is serving".
. /opt/quickmind/stack/bin/common.sh
take_lock

TAG="${1:-}"

# The sync replaces this file, but bash goes on reading the copy it started
# with, so a change here used to run one deploy late: the deploy that shipped
# the apple-secret.sh call synced it and never made it. Start over in the
# synced copy, once. The lock (fd 9, QM_LOCK_HELD) carries across exec.
if [ "${QM_STACK_SYNCED:-}" != 1 ]; then
  log "sync stack from s3://${BUCKET}/stack/"
  aws s3 sync "s3://${BUCKET}/stack/" "$STACK/" --delete --only-show-errors
  chmod +x "$STACK"/bin/*.sh
  export QM_STACK_SYNCED=1
  exec "$STACK/bin/deploy.sh" "$@"
fi
"$STACK/bin/install.sh"
"$STACK/bin/render-env.sh"

log "ecr login"
aws ecr get-login-password | docker login --username AWS --password-stdin "$ECR_REGISTRY" >/dev/null

# Pull the requested image BEFORE recording it as live, so a tag that does not
# exist fails here and leaves the running build untouched.
if [ -n "$TAG" ]; then
  log "pull ${ECR_REPO}:${TAG}"
  docker pull --quiet "${ECR_REGISTRY}/${ECR_REPO}:${TAG}" >/dev/null
  printf 'API_TAG=%s\n' "$TAG" > "$DATA/image.env"
fi
write_compose_env
# Sign in with Apple's client secret, minted fresh into gotrue.env by the image
# just pulled (it expires, so it is never stored; ADR 0027).
"$STACK/bin/apple-secret.sh"
# Postgres, GoTrue and Caddy are pinned to exact versions in compose.yaml, so
# `up` pulls them only when that pin changes — an ordinary API deploy never
# touches the database container.

dc up -d postgres
if [ ! -f "$DATA/db-restored" ]; then
  log "no data restored yet — Postgres is up, the API and GoTrue wait for scripts/migrate-db.sh"
  exit 0
fi

# Keep quickmind_app's password equal to APP_DB_PASSWORD in SSM, so changing
# the parameter and redeploying rotates it instead of locking the app out, and
# keep its row-level-security bypass (restore-db.sh explains why it needs one).
wait_pg
# shellcheck disable=SC1091
. "$DATA/env/db.env"
dc exec -T postgres psql -U qm_admin -d postgres -v ON_ERROR_STOP=1 -q \
  <<< "ALTER ROLE quickmind_app WITH BYPASSRLS PASSWORD '${APP_DB_PASSWORD}';" >/dev/null

log "start gotrue + api"
dc up -d --quiet-pull gotrue api
if [ -f "$DATA/edge-enabled" ]; then
  dc --profile edge up -d --quiet-pull caddy
fi

# Migrations run before the API listens, so allow a few minutes.
want="${TAG:-}"
for _ in $(seq 1 90); do
  body="$(curl -fsS --max-time 5 http://127.0.0.1:5000/health 2>/dev/null || true)"
  got="$(printf '%s' "$body" | jq -r '.commit // empty' 2>/dev/null || true)"
  if [ -n "$got" ] && { [ -z "$want" ] || [ "$want" = latest ] || [ "$got" = "$want" ]; }; then
    log "serving ${got}: $(printf '%s' "$body" | jq -c '{status, db, redis}')"
    # Every deployed build is a TAGGED image, which a plain prune keeps: on a
    # 16 GB root disk that fills up within weeks. -a removes every image no
    # container is using; ECR still holds the last 10 for a rollback.
    docker image prune -af >/dev/null
    exit 0
  fi
  sleep 2
done

echo "!! /health never reported ${want:-a build} — last 80 API log lines:" >&2
dc logs --no-color --tail 80 api >&2 || true
exit 1
