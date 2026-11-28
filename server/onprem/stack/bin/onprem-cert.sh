#!/bin/bash
# The TLS certificate a fully on-prem server serves (ADR 0047 addendum). A
# customer's own machine has no public IP and no certificate authority
# (GOFSCO: "They have no certificates"), so Caddy cannot get one from Let's
# Encrypt and there is none to install. This makes one ourselves, for the
# server's own address, and the company's app is built to trust exactly it
# (desktop/lib/serverTrust.js): the connection is encrypted and the app shows
# no warning, with nothing needed from the customer.
#
#   onprem-cert.sh                 make it if missing or within 30 days of expiry
#   onprem-cert.sh --force         make a new one now (the app must be rebuilt
#                                  with the new fingerprint)
#   onprem-cert.sh --fingerprint   print the current certificate's SHA-256 only
#
# The names it is valid for come from host.conf ADDRESSES (the server's IP, and
# a hostname when one is set). Kept in /data/quickmind/onprem, root only; the
# private key never leaves the server. Prints the SHA-256 fingerprint: that one
# line is what goes into the company build (npm run company:add … --cert-sha).
. "$(dirname "$0")/common.sh"

CERT_DIR="$DATA/onprem"
CERT="$CERT_DIR/cert.pem"
KEY="$CERT_DIR/key.pem"
DAYS=3650                 # ten years: a customer server is not re-certified by hand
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

# ADDRESSES is a space list from host.conf: the IP, and a hostname if set. The
# first is the common name; every one is a SAN (an IP as IP:, a name as DNS:).
addrs="${ADDRESSES:-}"
[ -n "$addrs" ] || { echo "ADDRESSES is empty in host.conf: set it to the server's IP (and hostname)" >&2; exit 1; }

fresh_enough() {
  [ -f "$CERT" ] && [ -f "$KEY" ] || return 1
  # Still valid past the renew window, AND covers exactly today's addresses.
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
# A plain self-signed leaf (no separate CA): the app pins THIS certificate by
# its hash, so there is no CA to trust and nothing else it would vouch for.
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
