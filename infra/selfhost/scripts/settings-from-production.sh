#!/usr/bin/env bash
# Make a company server's SERVER_SETTINGS (ADR 0046) from production's keys,
# and put it in the server's GitHub environment. Run on a laptop that has the
# AWS CLI signed in to QuickMind's account (as for infra/host/scripts) and,
# for the last step, the GitHub CLI (`gh auth login`).
#
#   infra/selfhost/scripts/settings-from-production.sh [environment]   (default modhs-staging)
#
# It copies, from production's SSM parameters, the keys a company server uses
# as production does (the decisions in docs/runbooks/company-server.md):
#   OPENROUTER_API_KEY   dictation cleanup and the API's own small jobs; a
#                        company's answers run on its own key, set by its admin
#   DEEPGRAM_*           dictation
#   RESEND_API_KEY       invitation emails;  GOTRUE_SMTP_PASS  sign-in codes
#   BRAVE_API_KEY, PEXELS_API_KEY   web search and pictures, when production has them
# and makes ADMIN_API_TOKEN, the License Manager's key for this server.
#
# NOTHING IS PRINTED BUT NAMES. The block is written to a file only you can
# read (./<environment>.settings.env) and, if gh is signed in, set as the
# environment's SERVER_SETTINGS secret straight from that file. Keep the
# ADMIN_API_TOKEN line in your password manager, then delete the file.
set -euo pipefail

ENVIRONMENT="${1:-modhs-staging}"
REPO="${QM_REPO:-SamiESK/QuickMind}"
SRC="/quickmind/${QM_ENV:-production}"
OUT="./${ENVIRONMENT}.settings.env"
export AWS_PAGER=""

param() { # name -> value, or nothing
  aws ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text 2>/dev/null || true
}

umask 077
: > "$OUT"
chmod 600 "$OUT"
echo "# ${ENVIRONMENT}: SERVER_SETTINGS, made $(date -u +%Y-%m-%d) from ${SRC} (infra/selfhost/scripts/settings-from-production.sh)" >> "$OUT"

copy() { # group key [required]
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
