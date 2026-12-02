#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/../../.."
ROOT="$PWD"
OUT="${1:-$ROOT/qm-onprem-bundle.tar.gz}"

work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
stack="$work/stack"
mkdir -p "$stack"

cp -r "$ROOT/infra/host/stack/." "$stack/"
cp -r "$ROOT/infra/selfhost/stack/." "$stack/"
cp -r "$ROOT/infra/onprem/stack/." "$stack/"
chmod +x "$stack"/bin/*.sh

cp "$ROOT/infra/onprem/qm-onprem" "$work/qm-onprem"
cp "$ROOT/infra/onprem/scripts/onprem.conf.example" "$work/onprem.conf.example"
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
