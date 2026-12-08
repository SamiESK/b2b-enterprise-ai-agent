#!/usr/bin/env bash
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
conf="$root/infra/onprem/stack/central-logs/config.alloy"
image="$(sed -n 's|^ *image: \(grafana/alloy:.*\)$|\1|p' "$root/infra/onprem/stack/compose.logs.yaml")"
docker="${DOCKER:-docker}"
work="$(mktemp -d)"
name="qm-logs-redaction-$$"
trap '$docker rm -f "$name" >/dev/null 2>&1 || true; rm -rf "$work"' EXIT

awk '/^loki\.process "containers" \{/,/^\}/' "$conf" | sed 's/loki\.write\.store\.receiver/loki.echo.out.receiver/' > "$work/config.alloy"
grep -q 'loki.echo.out.receiver' "$work/config.alloy" || { echo "no loki.process block in $conf" >&2; exit 1; }
cat >> "$work/config.alloy" <<'EOF'

loki.source.api "in" {
	http {
		listen_address = "0.0.0.0"
		listen_port    = 3500
	}
	forward_to = [loki.process.containers.receiver]
}

loki.echo "out" { }
EOF
chmod 644 "$work/config.alloy"
chmod 755 "$work"

$docker run -d --name "$name" -p 127.0.0.1::3500 -v "$work/config.alloy:/etc/alloy/config.alloy:ro" "$image" \
  run /etc/alloy/config.alloy --storage.path=/tmp/alloy --disable-reporting >/dev/null
port="$($docker port "$name" 3500/tcp | head -1 | sed 's/.*://')"

now="$(date +%s)000000000"
push() {
  local body
  body="$(jq -nc --arg s "$1" --arg l "$2" --arg t "$now" '{streams: [{stream: {service: $s}, values: [[$t, $l]]}]}')"
  for _ in $(seq 1 30); do
    curl -fsS -o /dev/null -H 'Content-Type: application/json' --data "$body" "http://127.0.0.1:$port/loki/api/v1/push" 2>/dev/null && return 0
    sleep 1
  done
  echo "the collector did not take a line" >&2
  $docker logs "$name" >&2
  exit 1
}

push api '[2026-01-01T00:00:00.000Z] [INFO ] [process] Command: "plan the quarterly offsite agenda", screen context: 0 chars'
push api '[2026-01-01T00:00:00.000Z] [WARN ] [mail] send to someone.person@example.com failed'
push postgres 'ERROR:  invalid input syntax for type uuid: "my secret project"'
push gotrue '{"level":"info","msg":"Login","actor_username":"someone.person@example.org"}'
push caddy '{"level":"info","logger":"http.log.access","status":200,"request":{"method":"GET","uri":"/health"}}'
push dozzle 'level=info msg="kept as it is"'

for _ in $(seq 1 30); do
  [ "$($docker logs "$name" 2>&1 | grep -c 'loki.echo.out' || true)" -ge 6 ] && break
  sleep 1
done
out="$($docker logs "$name" 2>&1 | grep 'loki.echo.out' || true)"

fail=0
check() { if ! printf '%s\n' "$out" | grep -qF -- "$2"; then echo "FAIL: $1" >&2; fail=1; fi; }
absent() { if printf '%s\n' "$out" | grep -qF -- "$2"; then echo "FAIL: $1" >&2; fail=1; fi; }

absent "a request's words reach the store" 'quarterly offsite'
absent "a value quoted in a database error reaches the store" 'my secret project'
absent "an email address reaches the store" '@example.'
check "the API line is kept with a marker where the words were" 'Command: \"<removed>\", screen context: 0 chars'
check "the database line is kept with a marker" 'type uuid: \"<removed>\"'
check "an address is replaced by a marker" 'send to <email> failed'
check "a JSON line keeps its shape" '\"actor_username\":\"<email>\"'
check "the access line is kept as it is" '\"uri\":\"/health\"'
check "other services keep their quoted text" 'msg=\"kept as it is\"'

if [ "$fail" -ne 0 ]; then
  printf '%s\n' "$out" >&2
  exit 1
fi
echo "collector redaction: ok"
