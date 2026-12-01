#!/usr/bin/env bash
# Make a fully on-prem server's settings.env (ADR 0047 addendum): the keys it
# needs, written to a file you then copy to the server at
# /etc/quickmind/settings.env (chmod 600). Run on a laptop with the AWS CLI
# signed in to QuickMind's account (as for infra/host/scripts).
#
#   server/onprem/scripts/onprem-settings.sh <license-key> [private-hosts]
#
#   <license-key>    the on-prem license's key from the License Manager
#                    (On-prem servers → New on-prem license). Shown once there.
#   [private-hosts]  the customer's own data sources this server may reach,
#                    comma-separated (names and/or IPv4 CIDRs), e.g.
#                    "compass.gofsco.local,10.20.0.0/16". Can be left blank and
#                    added later; the SSRF guard refuses everything else.
#
# Like server/selfhost/scripts/settings-from-production.sh, but for a machine
# with no GitHub: it also writes the LICENSE key and the private-hosts list,
# and prints only names. Copy the file to the server, keep ADMIN_API_TOKEN in
# your password manager, then delete the local file.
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
echo "# on-prem settings.env, made $(date -u +%Y-%m-%d) (server/onprem/scripts/onprem-settings.sh)" >> "$OUT"

copy() { # group key [required]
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

echo "==> written to ${OUT} (only you can read it)"
echo "    Copy it to the server:"
echo "      scp ${OUT} <user>@<server>:/tmp/settings.env"
echo "      ssh <user>@<server> 'sudo install -m600 -o root -g root /tmp/settings.env /etc/quickmind/settings.env && rm /tmp/settings.env'"
echo "    Keep its ADMIN_API_TOKEN line in your password manager, then delete ${OUT}."
