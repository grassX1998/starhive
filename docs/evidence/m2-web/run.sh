#!/usr/bin/env bash
# M2 web evidence runner: boot profiles/default (control + web), run the CDP +
# mock-node assertion for #/todo and #/scn, write JSON/DOM/screenshots/logs,
# then stop the server. Output defaults to .tmp/evidence/m2-web/;
# PUBLISH_EVIDENCE=1 writes docs/evidence/m2-web/.
#
# Prereq: `pnpm build` (packages/control and packages/web emit lib/ artifacts).
# Usage: bash docs/evidence/m2-web/run.sh [web-port] [transport-port]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SCOPE="m2-web"
if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  HERE="$ROOT/docs/evidence/$SCOPE"
else
  HERE="$ROOT/.tmp/evidence/$SCOPE"
fi
WEB_PORT="${1:-3092}"
TRANSPORT_PORT="${2:-8792}"
BOOT_LOG="$HERE/logs/boot.log"
rm -rf "$HERE/logs" "$HERE/dom" "$HERE/shots"
mkdir -p "$HERE/logs" "$HERE/dom" "$HERE/shots"

# Isolated control state so the assertion is repeatable.
export STARHIVE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/starhive-m1-web-XXXXXX")"
export STARHIVE_TRANSPORT_PORT="$TRANSPORT_PORT"
export STARHIVE_TRANSPORT_MODE=legacy

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -rf "$STARHIVE_HOME"
}
trap cleanup EXIT

: > "$BOOT_LOG"
dsh --profile default --port "$WEB_PORT" --host 127.0.0.1 --no-open > "$BOOT_LOG" 2>&1 &
SERVER_PID=$!

TOKEN=""
for _ in $(seq 1 160); do
  TOKEN="$(grep -oE 'token=[A-Za-z0-9_-]+' "$BOOT_LOG" | head -1 | cut -d= -f2 || true)"
  [ -n "$TOKEN" ] && break
  sleep 0.25
done
if [ -z "$TOKEN" ]; then
  echo "dsh did not print a launch token; see $BOOT_LOG" >&2
  tail -30 "$BOOT_LOG" >&2 || true
  exit 1
fi

node "$ROOT/scripts/m2-web-assert.mjs" "http://127.0.0.1:$WEB_PORT/?token=$TOKEN" \
  --transport "ws://127.0.0.1:$TRANSPORT_PORT/node" \
  --node-token 'starhive-m1-node' \
  --json "$HERE/logs/assert.json" \
  --dom-dir "$HERE/dom" \
  --shot-dir "$HERE/shots" \
  > "$HERE/logs/assert-stdout.json" \
  2> "$HERE/logs/assert-stderr.log"

if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  echo "published: docs/evidence/$SCOPE"
  (cd "$HERE" && find . -type f | sort | sed "s#^\./#  docs/evidence/$SCOPE/#")
else
  echo "evidence: .tmp/evidence/$SCOPE（未发布，PUBLISH_EVIDENCE=1 可发布）"
fi
