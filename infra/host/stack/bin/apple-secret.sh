#!/bin/bash
# Sign in with Apple (ADR 0027): put GoTrue's Apple client secret in gotrue.env.
#
#   apple-secret.sh             add it (deploy.sh, after render-env.sh)
#   apple-secret.sh --restart   renew it and restart GoTrue (qm-apple-secret.timer)
#
# Apple's client secret is a JWT that may live at most six months, and GoTrue
# cannot renew it, so it is never stored: this mints a fresh one from the Sign
# in with Apple key in SSM, inside the API image (server/appleClientSecret.js).
# With no key in SSM, Apple sign-in stays off.
#
#   /quickmind/<env>/apple/SIGNIN_KEY     the .p8 (SecureString)
#   /quickmind/<env>/apple/SIGNIN_KEY_ID  its 10-character Key ID
#
# A failed mint leaves Apple off and the deploy going: one sign-in button is
# not worth blocking every API fix behind.
. /opt/quickmind/stack/bin/common.sh
[ "${1:-}" = --restart ] && take_lock

TEAM_ID=3WATNNLJXB
SERVICES_ID=com.tryquickmind.signin   # first in GOTRUE_EXTERNAL_APPLE_CLIENT_ID (compose.yaml)
OUT="$DATA/env/gotrue.env"

param() {
  aws ssm get-parameter --name "/quickmind/${ENVIRONMENT}/apple/$1" --with-decryption \
    --query Parameter.Value --output text 2>/dev/null || true
}

# Apple's lines always go, so a key removed from SSM turns Apple off.
keep_others() {
  local tmp; tmp="$(mktemp "$DATA/env/.gotrue.XXXXXX")"
  grep -v '^GOTRUE_EXTERNAL_APPLE_\(ENABLED\|SECRET\)=' "$OUT" > "$tmp" || true
  printf '%s' "$tmp"
}

[ -f "$OUT" ] || { echo "no $OUT yet (render-env.sh writes it)" >&2; exit 1; }
tmp="$(keep_others)"

APPLE_SIGNIN_KEY="$(param SIGNIN_KEY)"
kid="$(param SIGNIN_KEY_ID)"
if [ -z "$APPLE_SIGNIN_KEY" ] || [ -z "$kid" ]; then
  mv "$tmp" "$OUT"
  log "no Sign in with Apple key in SSM: Apple sign-in stays off"
  exit 0
fi
export APPLE_SIGNIN_KEY

[ -f "$DATA/compose.env" ] || write_compose_env
API_IMAGE="$(sed -n 's/^API_IMAGE=//p' "$DATA/compose.env")"

# The key reaches the container through the environment, never the command
# line (`-e NAME` with no value copies it from this shell). The image is the
# one just pulled (deploy) or running (timer), so nothing is fetched here.
err="$(mktemp)"
secret="$(docker run --rm --pull=never -e APPLE_SIGNIN_KEY -e APPLE_SIGNIN_KEY_ID="$kid" \
  -e APPLE_TEAM_ID="$TEAM_ID" -e APPLE_SERVICES_ID="$SERVICES_ID" \
  "$API_IMAGE" node server/appleClientSecret.js 2>"$err")" || secret=""
unset APPLE_SIGNIN_KEY
if ! [[ "$secret" =~ ^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$ ]]; then
  mv "$tmp" "$OUT"
  log "!! Sign in with Apple: minting the client secret failed, Apple sign-in is OFF: $(head -c 300 "$err")"
  rm -f "$err"
  exit 0
fi
rm -f "$err"

printf "GOTRUE_EXTERNAL_APPLE_ENABLED='true'\nGOTRUE_EXTERNAL_APPLE_SECRET='%s'\n" "$secret" >> "$tmp"
mv "$tmp" "$OUT"
log "Sign in with Apple: client secret minted (key ${kid})"

if [ "${1:-}" = --restart ]; then
  dc up -d gotrue
  log "gotrue restarted with the renewed Apple client secret"
fi
