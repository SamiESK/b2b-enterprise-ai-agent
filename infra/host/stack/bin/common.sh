#!/bin/bash
set -euo pipefail

# shellcheck disable=SC1091
. /etc/quickmind/host.conf
export AWS_REGION AWS_DEFAULT_REGION="$AWS_REGION"
export PATH="$PATH:/snap/bin"

STACK=/opt/quickmind/stack
DATA=/data/quickmind

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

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
