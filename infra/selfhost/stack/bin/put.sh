#!/bin/bash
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
