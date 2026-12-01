#!/bin/bash
# The secrets a company's own server makes for itself (ADR 0046), once, kept in
# /etc/quickmind/generated.env (root only) and never sent anywhere:
#
#   POSTGRES_PASSWORD          the database container's superuser (qm_admin)
#   APP_DB_PASSWORD            quickmind_app, which the API and GoTrue use
#   GOTRUE_JWT_SECRET          signs every sign-in token on this server
#   AUTH_ANON_KEY              GoTrue's public key, made from that secret
#   AUTH_SERVICE_KEY           GoTrue's admin key (invitations), the same way
#   INTEGRATION_ENCRYPTION_KEY encrypts stored AI keys and connections
#   ADMIN_API_TOKEN            the License Manager's key for this server,
#                              unless the deploy's settings bring one
#
# Safe to re-run: a value that exists is kept. Changing GOTRUE_JWT_SECRET signs
# everyone out; changing INTEGRATION_ENCRYPTION_KEY loses every stored key.
# So this file is the one thing on the server to keep safe besides the data.
. "$(dirname "$0")/common.sh"
umask 077
touch "$GENERATED"
chmod 600 "$GENERATED"

have() { grep -q "^$1=." "$GENERATED"; }
add() { printf "%s='%s'\n" "$1" "$2" >> "$GENERATED"; log "generated ${1}"; }

for key in POSTGRES_PASSWORD APP_DB_PASSWORD GOTRUE_JWT_SECRET INTEGRATION_ENCRYPTION_KEY ADMIN_API_TOKEN; do
  # Hex: nothing in it needs quoting or URL-encoding.
  have "$key" || add "$key" "$(openssl rand -hex 32)"
done

# GoTrue's two keys are JWTs signed with its secret, as Supabase made them:
# the role is what GoTrue reads (service_role may use its admin API).
b64url() { openssl base64 -A | tr '+/' '-_' | tr -d '='; }
jwt() { # role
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
