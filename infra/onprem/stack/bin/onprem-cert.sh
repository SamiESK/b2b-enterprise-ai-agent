#!/bin/bash
. "$(dirname "$0")/common.sh"

CERT_DIR="$DATA/onprem"
CERT="$CERT_DIR/cert.pem"
KEY="$CERT_DIR/key.pem"
DAYS=3650
RENEW_WITHIN=$((30 * 24 * 3600))

umask 077
mkdir -p "$CERT_DIR"

fingerprint() {
  openssl x509 -in "$CERT" -noout -fingerprint -sha256 2>/dev/null | sed 's/^.*=//; s/://g' | tr 'A-F' 'a-f'
}

if [ "${1:-}" = "--fingerprint" ]; then
  [ -f "$CERT" ] || { echo "no certificate yet; run onprem-cert.sh first" >&2; exit 1; }
  fingerprint
  exit 0
fi

addrs="${ADDRESSES:-}"
[ -n "$addrs" ] || { echo "ADDRESSES is empty in host.conf: set it to the server's IP (and hostname)" >&2; exit 1; }

fresh_enough() {
  [ -f "$CERT" ] && [ -f "$KEY" ] || return 1
  openssl x509 -in "$CERT" -noout -checkend "$RENEW_WITHIN" >/dev/null 2>&1 || return 1
  local want have a
  want="$(for a in $addrs; do echo "$a"; done | sort -u)"
  have="$(openssl x509 -in "$CERT" -noout -ext subjectAltName 2>/dev/null \
    | tr ',' '\n' | sed 's/.*://; s/ //g' | grep -v '^$' | sort -u)"
  [ "$want" = "$have" ]
}

if [ "${1:-}" != "--force" ] && fresh_enough; then
  log "certificate is current ($(fingerprint))"
  fingerprint
  exit 0
fi

san=""
cn=""
for a in $addrs; do
  [ -n "$cn" ] || cn="$a"
  if printf '%s' "$a" | grep -qE '^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$'; then
    san="${san}${san:+,}IP:$a"
  else
    san="${san}${san:+,}DNS:$a"
  fi
done

tmpc="$(mktemp "$CERT_DIR/.cert.XXXXXX")"
tmpk="$(mktemp "$CERT_DIR/.key.XXXXXX")"
trap 'rm -f "$tmpc" "$tmpk"' EXIT
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -keyout "$tmpk" -out "$tmpc" -days "$DAYS" -sha256 \
  -subj "/CN=$cn/O=QuickMind on-prem" \
  -addext "subjectAltName=$san" \
  -addext "keyUsage=digitalSignature,keyEncipherment" \
  -addext "extendedKeyUsage=serverAuth" >/dev/null 2>&1

mv "$tmpc" "$CERT"; mv "$tmpk" "$KEY"
chmod 644 "$CERT"; chmod 600 "$KEY"
trap - EXIT
log "made a self-signed certificate for: $addrs"
log "the company app must be built to trust this fingerprint:"
fingerprint
