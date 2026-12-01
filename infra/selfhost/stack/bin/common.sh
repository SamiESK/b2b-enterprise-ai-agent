#!/bin/bash
# Shared by every script on a company's own server (ADR 0046). Sourced, never
# run. It replaces ../../host/stack/bin/common.sh on that server: the stack
# there is QuickMind's host stack with this folder laid over it, so the host
# scripts it keeps (watchdog.sh, restore-db.sh, enable-edge.sh) run unchanged
# on the functions below.
set -euo pipefail

# The QM_* overrides exist for the tests (server/__tests__/selfhost-stack.test.js),
# which run these scripts in a scratch folder. On a server they are unset.
ETC="${QM_ETC:-/etc/quickmind}"
STACK="${QM_STACK:-/opt/quickmind/stack}"
DATA="${QM_DATA:-/data/quickmind}"

# Written by every deploy from the server's GitHub environment (not secret):
#   DOMAIN          the server's address, e.g. modhs-staging.tryquickmind.com
#   API_IMAGE_REPO  ghcr.io/samiesk/quickmind-api
#   TEI_MODEL       the embedding model TEI runs, e.g. Qwen/Qwen3-Embedding-0.6B
#   EMBEDDINGS_DIMS how many numbers it gives a text (1024 for that one)
#   BUCKET          the R2 bucket backups go to (blank: kept on this disk only)
#   R2_ENDPOINT     https://<account id>.r2.cloudflarestorage.com
# shellcheck disable=SC1091
. "$ETC/host.conf"
# The secrets the deploy brought (settings.env) and the ones this server made
# for itself (generated.env): both mode 600, root only.
SETTINGS="$ETC/settings.env"
# shellcheck disable=SC2034 # read by the scripts that source this
GENERATED="$ETC/generated.env"

log() { echo "[$(date -u +%H:%M:%S)] $*"; }

# One value from a KEY='value' or KEY=value file, without sourcing it.
setting() { # file key
  local line
  line="$(grep -m1 "^$2=" "$1" 2>/dev/null || true)"
  line="${line#*=}"
  line="${line%\'}"; line="${line#\'}"
  printf '%s' "$line"
}

write_compose_env() {
  local tag=latest
  if [ -f "$DATA/image.env" ]; then
    # shellcheck disable=SC1091
    . "$DATA/image.env"
    tag="${API_TAG:-latest}"
  fi
  umask 077
  cat > "$DATA/compose.env" <<ENV
API_IMAGE=${API_IMAGE_REPO}:${tag}
DOMAIN=${DOMAIN}
TEI_MODEL=${TEI_MODEL}
EMBEDDINGS_DIMS=${EMBEDDINGS_DIMS}
AWS_REGION=auto
ENVIRONMENT=selfhost
ENV
}

# Production's compose.yaml with this server's differences laid over it.
dc() {
  [ -f "$DATA/compose.env" ] || write_compose_env
  docker compose -p quickmind -f "$STACK/compose.yaml" -f "$STACK/compose.selfhost.yaml" \
    --env-file "$DATA/compose.env" "$@"
}

# One deploy/restore at a time; the watchdog stands back while one runs.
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

# The AWS CLI, pointed at Cloudflare R2, in a container: the host scripts'
# `aws s3 cp` (restore-db.sh) work here unchanged, and nothing is installed.
# R2 takes the CLI's checksums only when asked (Cloudflare's own advice). The
# keys go in a root-only file, never on a command line `ps` can read.
r2_ready() {
  [ -n "${R2_ENDPOINT:-}" ] && [ -n "${BUCKET:-}" ] \
    && [ -n "$(setting "$SETTINGS" R2_ACCESS_KEY_ID)" ] && [ -n "$(setting "$SETTINGS" R2_SECRET_ACCESS_KEY)" ]
}
aws() {
  r2_ready || { echo "R2 is not set up for this server (R2_ENDPOINT and BUCKET, R2_ACCESS_KEY_ID and R2_SECRET_ACCESS_KEY)" >&2; return 1; }
  local envf rc=0
  envf="$(mktemp /run/qm-r2.XXXXXX)"
  chmod 600 "$envf"
  printf 'AWS_ACCESS_KEY_ID=%s\nAWS_SECRET_ACCESS_KEY=%s\nAWS_DEFAULT_REGION=auto\nAWS_REQUEST_CHECKSUM_CALCULATION=WHEN_REQUIRED\nAWS_RESPONSE_CHECKSUM_VALIDATION=WHEN_REQUIRED\n' \
    "$(setting "$SETTINGS" R2_ACCESS_KEY_ID)" "$(setting "$SETTINGS" R2_SECRET_ACCESS_KEY)" > "$envf"
  docker run --rm -i -v "$DATA:$DATA" --env-file "$envf" amazon/aws-cli:2.39.7 \
    --endpoint-url "$R2_ENDPOINT" "$@" || rc=$?
  rm -f "$envf"
  return "$rc"
}
