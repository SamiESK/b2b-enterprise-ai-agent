#!/bin/bash
# Assemble the on-prem bundle to copy to a customer's server (ADR 0047
# addendum). Run on your own machine, in a checkout of this repo, with a
# QuickMind checkout beside it (or QUICKMIND_DIR naming one) for the host stack:
#
#   server/onprem/scripts/pack-stack.sh            → qm-onprem-bundle.tar.gz
#
# The bundle is the stack (host + self-hosted + on-prem, laid in that order,
# so on-prem wins), the qm-onprem command and a bootstrap. It is ONLY shell
# scripts, Compose files and a Caddyfile — no secrets, no server code (that is
# the bytecode image, pulled separately) — so it is safe to hand over.
#
# On the server:
#   scp qm-onprem-bundle.tar.gz gofsco@<ip>:/tmp/
#   ssh gofsco@<ip> 'cd /tmp && tar xzf qm-onprem-bundle.tar.gz && sudo ./bootstrap.sh'
# then fill /etc/quickmind/onprem.conf, copy settings.env (onprem-settings.sh),
# and run `sudo qm-onprem install`.
set -euo pipefail
cd "$(dirname "$0")/../../.."              # this repo's root
ROOT="$PWD"
CORE="$(cd "${QUICKMIND_DIR:-$ROOT/../QuickMind}" 2>/dev/null && pwd)" \
  || { echo "no QuickMind checkout at ${QUICKMIND_DIR:-$ROOT/../QuickMind} (set QUICKMIND_DIR)" >&2; exit 1; }
[ -d "$CORE/infra/host/stack" ] || { echo "$CORE has no infra/host/stack" >&2; exit 1; }
OUT="${1:-$ROOT/qm-onprem-bundle.tar.gz}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
stack="$work/stack"
mkdir -p "$stack"

# Host stack first, then the self-hosted overlay, then the on-prem overlay.
cp -r "$CORE/infra/host/stack/." "$stack/"
cp -r "$ROOT/server/selfhost/stack/." "$stack/"
cp -r "$ROOT/server/onprem/stack/." "$stack/"
chmod +x "$stack"/bin/*.sh

cp "$ROOT/server/onprem/qm-onprem" "$work/qm-onprem"
cp "$ROOT/server/onprem/scripts/onprem.conf.example" "$work/onprem.conf.example"
chmod +x "$work/qm-onprem"

cat > "$work/bootstrap.sh" <<'BOOT'
#!/bin/bash
# Lay the on-prem bundle onto this server (ADR 0047 addendum). Run once, as root.
set -euo pipefail
[ "$(id -u)" = 0 ] || { echo "run with sudo" >&2; exit 1; }
here="$(cd "$(dirname "$0")" && pwd)"
install -d -m 755 /opt/quickmind
rm -rf /opt/quickmind/stack
cp -r "$here/stack" /opt/quickmind/stack
chmod +x /opt/quickmind/stack/bin/*.sh
install -m 755 "$here/qm-onprem" /usr/local/bin/qm-onprem
install -d -m 700 /etc/quickmind
[ -f /etc/quickmind/onprem.conf ] || install -m 644 "$here/onprem.conf.example" /etc/quickmind/onprem.conf
echo "Installed the stack to /opt/quickmind/stack and qm-onprem to /usr/local/bin."
echo "Next:"
echo "  1. Edit /etc/quickmind/onprem.conf (set ADDRESSES to this server's IP)."
echo "  2. Copy the settings bundle to /etc/quickmind/settings.env (chmod 600)."
echo "  3. Run:  sudo qm-onprem install"
BOOT
chmod +x "$work/bootstrap.sh"

tar -C "$work" -czf "$OUT" stack qm-onprem bootstrap.sh onprem.conf.example
echo "wrote $OUT ($(du -h "$OUT" | cut -f1))"
