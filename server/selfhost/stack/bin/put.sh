#!/bin/bash
# Writes what arrives on stdin to a file, whole, with the given mode (ADR 0046):
#
#   ... | ssh server 'bash /opt/quickmind/stack/bin/put.sh 600 /etc/quickmind/settings.env'
#
# Not `install -m 600 /dev/stdin <file>`: Ubuntu's Rust coreutils (uutils, the
# default since 25.10) looks up the source's real path whenever the file is
# already there, and /dev/stdin is a pipe with none (/proc/self/fd/0 ->
# pipe:[N]). The first deploy wrote the files; every deploy after it stopped at
# "install: No such file or directory" (2026-11-12). Here the text goes to a
# temporary file beside the destination, root-only from the start, takes its
# mode, and is renamed over the old one: a reader never sees half a file, and a
# write that fails leaves the last one in place.
#
# Sources nothing: it writes host.conf, which common.sh reads.
set -euo pipefail

mode="${1:-}"
dest="${2:-}"
if ! [[ "$mode" =~ ^[0-7]{3,4}$ ]] || [ -z "$dest" ]; then
  echo "usage: put.sh MODE FILE < text (got '${mode}' '${dest}')" >&2
  exit 2
fi

dir="$(dirname "$dest")"
mkdir -p "$dir"
tmp="$(mktemp "$dir/.$(basename "$dest").XXXXXX")"
trap 'rm -f "$tmp"' EXIT
cat > "$tmp"
chmod "$mode" "$tmp"
mv -f "$tmp" "$dest"
