#!/bin/bash
# Secrets: SSM Parameter Store -> /data/quickmind/env/*.env (mode 600).
#
#   /quickmind/<env>/api/*     -> api.env     (DATABASE_URL, OPENROUTER_API_KEY, ...)
#   /quickmind/<env>/gotrue/*  -> gotrue.env  (GOTRUE_JWT_SECRET, ...)
#   /quickmind/<env>/db/*      -> db.env      (POSTGRES_PASSWORD, APP_DB_PASSWORD)
#
#   render-env.sh       render all groups (the normal deployment behavior)
#   render-env.sh api   refresh only the API environment for a configuration change
#
# Values are written SINGLE-QUOTED: Compose interpolates `$` in env files, and a
# secret containing one would otherwise reach the container altered.
#
# Filled from Secrets Manager by scripts/copy-secrets.sh. A REQUIRED key that is
# missing stops the deploy here: a GoTrue that boots without its JWT secret
# signs tokens with something else and logs every user out (gotrue.tf).
. /opt/quickmind/stack/bin/common.sh
umask 077

render() {
  local group="$1" out="$DATA/env/$1.env"; shift
  local tmp; tmp="$(mktemp "$DATA/env/.${group}.XXXXXX")"
  aws ssm get-parameters-by-path --path "/quickmind/${ENVIRONMENT}/${group}/" \
      --recursive --with-decryption --output json \
    | jq -r '.Parameters[]
        | if (.Value | test("[\n\u0027]")) then error("\(.Name) contains a newline or a single quote; env files cannot hold it safely")
          else "\(.Name | split("/") | last)=\u0027\(.Value)\u0027" end' > "$tmp"
  for key in "$@"; do
    if ! grep -q "^${key}='.\+'$" "$tmp"; then
      rm -f "$tmp"
      echo "missing required parameter /quickmind/${ENVIRONMENT}/${group}/${key} (run scripts/copy-secrets.sh)" >&2
      exit 1
    fi
  done
  mv "$tmp" "$out"
  log "rendered ${group}.env ($(wc -l < "$out") keys)"
}

case "${1:-all}" in
  all)
    render db POSTGRES_PASSWORD APP_DB_PASSWORD
    render gotrue GOTRUE_JWT_SECRET GOTRUE_DB_DATABASE_URL
    render api DATABASE_URL AUTH_URL INTEGRATION_ENCRYPTION_KEY
    ;;
  api)
    render api DATABASE_URL AUTH_URL INTEGRATION_ENCRYPTION_KEY
    ;;
  *)
    echo "usage: render-env.sh [all|api]" >&2
    exit 2
    ;;
esac
