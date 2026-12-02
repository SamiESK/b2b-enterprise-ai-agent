#!/bin/bash
. "$(dirname "$0")/common.sh"
umask 077
touch "$GENERATED"
chmod 600 "$GENERATED"

have() { grep -q "^$1=." "$GENERATED"; }
add() { printf "%s='%s'\n" "$1" "$2" >> "$GENERATED"; log "generated ${1}"; }

for key in POSTGRES_PASSWORD APP_DB_PASSWORD GOTRUE_JWT_SECRET INTEGRATION_ENCRYPTION_KEY ADMIN_API_TOKEN; do
  have "$key" || add "$key" "$(openssl rand -hex 32)"
done

b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
jwt() {
  local secret now header payload sig
  secret="$(setting "$GENERATED" GOTRUE_JWT_SECRET)"
  now="$(date +%s)"
  header="$(printf '{"alg":"HS256","typ":"JWT"}' | b64url)"
  payload="$(printf '{"role":"%s","iss":"quickmind-selfhost","iat":%s,"exp":%s}' "$1" "$now" "$((now + 20 * 365 * 24 * 3600))" | b64url)"
  sig="$(printf '%s.%s' "$header" "$payload" | openssl dgst -sha256 -hmac "$secret" -binary | b64url)"
  printf '%s.%s.%s' "$header" "$payload" "$sig"
}
have AUTH_ANON_KEY || add AUTH_ANON_KEY "$(jwt anon)"
have AUTH_SERVICE_KEY || add AUTH_SERVICE_KEY "$(jwt service_role)"
