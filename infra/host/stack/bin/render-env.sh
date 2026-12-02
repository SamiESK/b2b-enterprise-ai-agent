#!/bin/bash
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
