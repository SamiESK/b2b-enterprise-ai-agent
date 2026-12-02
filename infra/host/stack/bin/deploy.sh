#!/bin/bash
. /opt/quickmind/stack/bin/common.sh
take_lock

TAG="${1:-}"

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

if [ -n "$TAG" ]; then
  log "pull ${ECR_REPO}:${TAG}"
  docker pull --quiet "${ECR_REGISTRY}/${ECR_REPO}:${TAG}" >/dev/null
  printf 'API_TAG=%s\n' "$TAG" > "$DATA/image.env"
fi
write_compose_env
"$STACK/bin/apple-secret.sh"

dc up -d postgres
if [ ! -f "$DATA/db-restored" ]; then
  log "no data restored yet — Postgres is up, the API and GoTrue wait for scripts/migrate-db.sh"
  exit 0
fi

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

want="${TAG:-}"
for _ in $(seq 1 90); do
  body="$(curl -fsS --max-time 5 http://127.0.0.1:5000/health 2>/dev/null || true)"
  got="$(printf '%s' "$body" | jq -r '.commit // empty' 2>/dev/null || true)"
  if [ -n "$got" ] && { [ -z "$want" ] || [ "$want" = latest ] || [ "$got" = "$want" ]; }; then
    log "serving ${got}: $(printf '%s' "$body" | jq -c '{status, db, redis}')"
    docker image prune -af >/dev/null
    exit 0
  fi
  sleep 2
done

echo "!! /health never reported ${want:-a build} — last 80 API log lines:" >&2
dc logs --no-color --tail 80 api >&2 || true
exit 1
