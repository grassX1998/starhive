#!/usr/bin/env bash
# M0 web R1 evidence runner: boot profiles/default, run the CDP assertion,
# write JSON/DOM/screenshots/logs into this directory, then stop the server.
#
# Usage: bash docs/evidence/m0-web-r1/run.sh [port]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
PORT="${1:-3081}"
BOOT_LOG="$HERE/logs/boot.log"
mkdir -p "$HERE/logs" "$HERE/dom" "$HERE/shots"

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

: > "$BOOT_LOG"
dsh --profile default --port "$PORT" --host 127.0.0.1 --no-open > "$BOOT_LOG" 2>&1 &
SERVER_PID=$!

TOKEN=""
for _ in $(seq 1 120); do
  TOKEN="$(grep -oE 'token=[A-Za-z0-9_-]+' "$BOOT_LOG" | head -1 | cut -d= -f2 || true)"
  [ -n "$TOKEN" ] && break
  sleep 0.25
done
if [ -z "$TOKEN" ]; then
  echo "dsh did not print a launch token; see $BOOT_LOG" >&2
  tail -20 "$BOOT_LOG" >&2 || true
  exit 1
fi

node "$ROOT/scripts/rv2-dom-assert.mjs" "http://127.0.0.1:$PORT/?token=$TOKEN" \
  --json "$HERE/logs/assert.json" \
  --dom-dir "$HERE/dom" \
  --shot-dir "$HERE/shots" \
  --out "$HERE/dom/starhive-final.html" \
  --shot "$HERE/shots/starhive-final.png" \
  > "$HERE/logs/assert-stdout.json" \
  2> "$HERE/logs/assert-stderr.log"
