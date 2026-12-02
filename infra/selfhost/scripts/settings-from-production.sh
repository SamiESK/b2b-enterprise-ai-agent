#!/usr/bin/env bash
set -euo pipefail

ENVIRONMENT="${1:-modhs-staging}"
REPO="${QM_REPO:-SamiESK/QuickMind}"
SRC="/quickmind/${QM_ENV:-production}"
OUT="./${ENVIRONMENT}.settings.env"
export AWS_PAGER=""

param() {
  aws ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text 2>/dev/null || true
}

umask 077
: > "$OUT"
chmod 600 "$OUT"
echo "# ${ENVIRONMENT}: SERVER_SETTINGS, made $(date -u +%Y-%m-%d) from ${SRC} (infra/selfhost/scripts/settings-from-production.sh)" >> "$OUT"

copy() {
  local v
  v="$(param "${SRC}/$1/$2")"
  if [ -z "$v" ] || [ "$v" = None ]; then
    if [ "${3:-}" = required ]; then echo "!! ${SRC}/$1/$2 is missing; the server cannot start without it" >&2; exit 1; fi
    echo "    - ${2} (not in production: left out)"
    return
  fi
  printf '%s=%s\n' "$2" "$v" >> "$OUT"
  echo "    + ${2}"
}

echo "==> reading production's keys (names only)"
copy api OPENROUTER_API_KEY required
copy api DEEPGRAM_API_KEY
copy api DEEPGRAM_PROJECT_ID
copy api DEEPGRAM_MANAGEMENT_KEY
copy api RESEND_API_KEY
copy gotrue GOTRUE_SMTP_PASS
copy api BRAVE_API_KEY
copy api PEXELS_API_KEY

printf 'ADMIN_API_TOKEN=%s\n' "$(openssl rand -hex 32)" >> "$OUT"
echo "    + ADMIN_API_TOKEN (new: this server's License Manager key)"

cat >> "$OUT" <<'TAIL'
# Backups to Cloudflare R2 (the bucket and endpoint are the environment's
# R2_BUCKET / R2_ENDPOINT variables). Fill in, or leave out to keep backups on
# the server only:
# R2_ACCESS_KEY_ID=
# R2_SECRET_ACCESS_KEY=
# Optional alerts (free healthchecks.io checks):
# HEALTH_PING_URL=
# BACKUP_PING_URL=
TAIL

echo "==> written to ${OUT} (only you can read it)"
if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
  gh secret set SERVER_SETTINGS --env "$ENVIRONMENT" --repo "$REPO" < "$OUT"
  echo "==> set as SERVER_SETTINGS in the ${ENVIRONMENT} environment of ${REPO}"
else
  echo "==> gh is not signed in: paste the file's contents into ${REPO} → Settings → Environments → ${ENVIRONMENT} → SERVER_SETTINGS"
fi
echo "    Keep the ADMIN_API_TOKEN line (the License Manager asks for it), then delete ${OUT}."
