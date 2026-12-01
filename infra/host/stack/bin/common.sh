#!/bin/bash
# Shared by every host script. Sourced, never run.
set -euo pipefail

# shellcheck disable=SC1091
. /etc/quickmind/host.conf # AWS_REGION ENVIRONMENT BUCKET ACCOUNT DOMAIN ECR_REGISTRY ECR_REPO (user_data)
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"
export PATH="$PATH:/snap/bin"

STACK=/opt/quickmind/stack
DATA=/data/quickmind

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

# Compose's interpolation file. Written from image.env (which tag is live) and
# host.conf, so `dc` works from any script, including before the first deploy.
write_compose_env() {
  local tag=latest
  if [ -f "$DATA/image.env" ]; then
    # shellcheck disable=SC1091
    . "$DATA/image.env"
    tag="${API_TAG:-latest}"
  fi
  umask 077
  cat > "$DATA/compose.env" <<ENV
API_IMAGE=${ECR_REGISTRY}/${ECR_REPO}:${tag}
AWS_REGION=${AWS_REGION}
ENVIRONMENT=${ENVIRONMENT}
DOMAIN=${DOMAIN}
ENV
}

dc() {
  [ -f "$DATA/compose.env" ] || write_compose_env
  docker compose -p quickmind -f "$STACK/compose.yaml" --env-file "$DATA/compose.env" "$@"
}

# One deploy/restore at a time, and the watchdog stands back while one runs
# (it would otherwise "rescue" an API a restore stopped on purpose).
take_lock() {
  if [ "${QM_LOCK_HELD:-}" != 1 ]; then
    exec 9>/run/qm-deploy.lock
    flock -w 900 9 || { echo "another deploy or restore is still running" >&2; exit 1; }
    export QM_LOCK_HELD=1
  fi
}

wait_pg() {
  for _ in $(seq 1 60); do
    if dc exec -T postgres pg_isready -U qm_admin -d postgres >/dev/null 2>&1; then return 0; fi
    sleep 2
  done
  echo "postgres did not become ready" >&2
  return 1
}
