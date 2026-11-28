#!/bin/bash
# The containers' environment on a company's own server (ADR 0046), written to
# /data/quickmind/env/{db,gotrue,api}.env (mode 600) from two files:
#
#   /etc/quickmind/generated.env  what the server made for itself (secrets.sh)
#   /etc/quickmind/settings.env   what the deploy brought: the SERVER_SETTINGS
#                                 secret of the server's GitHub environment,
#                                 one KEY=value a line (OPENROUTER_API_KEY,
#                                 DEEPGRAM_API_KEY, RESEND_API_KEY,
#                                 GOTRUE_SMTP_PASS, R2_..., ...)
#
# The same job as ../../host/stack/bin/render-env.sh does from SSM. Values are
# written SINGLE-QUOTED: Compose interpolates `$` in env files. A setting the
# API cannot boot without stops the deploy here, before anything restarts,
# and a file is replaced only once all of it is written.
. "$(dirname "$0")/common.sh"
umask 077
mkdir -p "$DATA/env"
[ -f "$SETTINGS" ] || { echo "no $SETTINGS: the deploy writes it from the SERVER_SETTINGS secret" >&2; exit 1; }

TMPS=()
cleanup() { local t; for t in "${TMPS[@]}"; do rm -f "$t"; done; }
trap cleanup EXIT

gen() { setting "$GENERATED" "$1"; }
q() { # key value
  case "$2" in
    *"'"*|*$'\n'*) echo "!! $1 contains a single quote or a newline; env files cannot hold it safely" >&2; exit 1 ;;
  esac
  printf "%s='%s'\n" "$1" "$2"
}
render() { # group producer
  local out="$DATA/env/$1.env" tmp
  tmp="$(mktemp "$DATA/env/.$1.XXXXXX")"
  TMPS+=("$tmp")
  "$2" > "$tmp"
  mv "$tmp" "$out"
  log "rendered $1.env ($(wc -l < "$out") keys)"
}

# The settings, one KEY=value a line; quotes around a value are dropped.
settings_lines() {
  local line key v
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%$'\r'}"
    case "$line" in ''|\#*) continue ;; esac
    key="${line%%=*}"
    v="${line#*=}"
    [[ "$key" =~ ^[A-Z][A-Z0-9_]*$ ]] || { echo "[render-env] skip a settings line that is not KEY=value" >&2; continue; }
    if [[ "$v" =~ ^\'(.*)\'$ || "$v" =~ ^\"(.*)\"$ ]]; then v="${BASH_REMATCH[1]}"; fi
    printf '%s\t%s\n' "$key" "$v"
  done < "$SETTINGS"
}

if [ -z "$(setting "$SETTINGS" OPENROUTER_API_KEY)" ]; then
  echo "!! OPENROUTER_API_KEY is not in SERVER_SETTINGS: the API does not start without it" >&2
  exit 1
fi
for want in "DEEPGRAM_API_KEY:dictation" "RESEND_API_KEY:invitation emails" "GOTRUE_SMTP_PASS:sign-in codes by email"; do
  [ -n "$(setting "$SETTINGS" "${want%%:*}")" ] || log "!! ${want%%:*} is not in SERVER_SETTINGS: ${want#*:} will not work"
done

APP_PW="$(gen APP_DB_PASSWORD)"

db_lines() {
  q POSTGRES_PASSWORD "$(gen POSTGRES_PASSWORD)"
  q APP_DB_PASSWORD "$APP_PW"
}

gotrue_lines() {
  local smtp
  q GOTRUE_JWT_SECRET "$(gen GOTRUE_JWT_SECRET)"
  q GOTRUE_DB_DATABASE_URL "postgres://quickmind_app:${APP_PW}@postgres:5432/quickmind?search_path=auth"
  smtp="$(setting "$SETTINGS" GOTRUE_SMTP_PASS)"
  if [ -n "$smtp" ]; then q GOTRUE_SMTP_PASS "$smtp"; fi
}

# What the server decides about itself; a setting of the same name is ignored
# (a pasted block must never replace the key that decrypts stored keys).
RESERVED=" DATABASE_URL AUTH_URL AUTH_ANON_KEY AUTH_SERVICE_KEY INTEGRATION_ENCRYPTION_KEY DB_SSL API_BASE_URL PUBLIC_BASE_URL EMBEDDINGS_PROVIDER EMBEDDINGS_URL "
api_lines() {
  local admin key v k
  q DATABASE_URL "postgres://quickmind_app:${APP_PW}@postgres:5432/quickmind"
  q AUTH_URL "https://${DOMAIN}"
  for k in AUTH_ANON_KEY AUTH_SERVICE_KEY INTEGRATION_ENCRYPTION_KEY; do q "$k" "$(gen "$k")"; done
  # The License Manager's key: the settings' own when they bring one.
  admin="$(setting "$SETTINGS" ADMIN_API_TOKEN)"
  q ADMIN_API_TOKEN "${admin:-$(gen ADMIN_API_TOKEN)}"
  while IFS=$'\t' read -r key v; do
    case "$key" in
      GOTRUE_*|R2_*|BACKUP_PING_URL|HEALTH_PING_URL|ADMIN_API_TOKEN) continue ;;   # not the API's, or written above
    esac
    case "$RESERVED" in *" $key "*) echo "[render-env] ignoring ${key} from SERVER_SETTINGS: this server sets it itself" >&2; continue ;; esac
    q "$key" "$v"
  done < <(settings_lines)
}

render db db_lines
render gotrue gotrue_lines
render api api_lines
