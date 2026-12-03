#!/usr/bin/env bash
set -euo pipefail

KEY="${1:-}"
[ -n "$KEY" ] || { echo "usage: onprem-settings.sh <license-key> [private-hosts]" >&2; exit 1; }
PRIVATE_HOSTS="${2:-}"
SRC="/quickmind/${QM_ENV:-production}"
OUT="./onprem.settings.env"
export AWS_PAGER=""

param() { aws ssm get-parameter --name "$1" --with-decryption --query Parameter.Value --output text 2>/dev/null || true; }

umask 077
: > "$OUT"; chmod 600 "$OUT"
echo "# on-prem settings.env, made $(date -u +%Y-%m-%d) (infra/onprem/scripts/onprem-settings.sh)" >> "$OUT"

copy() {
  local v; v="$(param "${SRC}/$1/$2")"
  if [ -z "$v" ] || [ "$v" = None ]; then
    [ "${3:-}" = required ] && { echo "!! ${SRC}/$1/$2 is missing; the server cannot start without it" >&2; exit 1; }
    echo "    - ${2} (not in production: left out)"; return
  fi
  printf '%s=%s\n' "$2" "$v" >> "$OUT"; echo "    + ${2}"
}

echo "==> reading production's shared keys (names only)"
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
printf 'QM_ONPREM_LICENSE_KEY=%s\n' "$KEY" >> "$OUT"
echo "    + QM_ONPREM_LICENSE_KEY (the server checks in with QuickMind using it)"
if [ -n "$PRIVATE_HOSTS" ]; then
  printf 'QM_PRIVATE_HOSTS=%s\n' "$PRIVATE_HOSTS" >> "$OUT"
  echo "    + QM_PRIVATE_HOSTS (${PRIVATE_HOSTS})"
else
  echo "# QM_PRIVATE_HOSTS=compass.example.local,10.20.0.0/16   # the customer's data sources" >> "$OUT"
  echo "    · QM_PRIVATE_HOSTS left blank (add the data sources later)"
fi

echo "# QM_WEB_PAGE_HOSTS=intranet.example.local,10.30.0.0/16   # internal sites the agent may read from links (blank: public pages only)" >> "$OUT"
echo "    · QM_WEB_PAGE_HOSTS left blank (public web pages only)"

echo "==> written to ${OUT} (only you can read it)"
echo "    Copy it to the server:"
echo "      scp ${OUT} <user>@<server>:/tmp/settings.env"
echo "      ssh <user>@<server> 'sudo install -m600 -o root -g root /tmp/settings.env /etc/quickmind/settings.env && rm /tmp/settings.env'"
echo "    Keep its ADMIN_API_TOKEN line in your password manager, then delete ${OUT}."
