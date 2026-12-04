#!/bin/bash
set -euo pipefail

file="${1:-/etc/docker/daemon.json}"

if [ -s "$file" ]; then
  if ! current="$(jq -e 'if type == "object" then . else error("not an object") end' "$file" 2>/dev/null)"; then
    echo "daemon-json: $file is not a JSON object; it is left as it is" >&2
    exit 1
  fi
else
  current='{}'
fi

wanted="$(printf '%s' "$current" | jq -S '. + {"live-restore": true}')"
if [ -s "$file" ] && [ "$(jq -S . "$file")" = "$wanted" ]; then
  exit 0
fi

mkdir -p "$(dirname "$file")"
if [ -s "$file" ]; then
  backup="$file.bak-$(date -u +%Y%m%d)"
  [ -e "$backup" ] || cp -p "$file" "$backup"
fi
tmp="$(mktemp "$file.XXXXXX")"
printf '%s\n' "$wanted" > "$tmp"
chmod 644 "$tmp"
mv -f "$tmp" "$file"
exit 10
