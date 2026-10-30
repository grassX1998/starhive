#!/usr/bin/env bash
# v3 web evidence runner: boot profiles/default (control + web) on an isolated
# STARHIVE_HOME, run the CDP + mock-node v3 assertion, write JSON/DOM/screenshots,
# then stop the server.
#
# Prereq: `pnpm build` (packages/contracts, control and web emit lib/ artifacts).
# Usage: bash docs/evidence/v3-web/run.sh [web-port] [transport-port]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
WEB_PORT="${1:-3095}"
TRANSPORT_PORT="${2:-8795}"
BOOT_LOG="$HERE/logs/boot.log"
mkdir -p "$HERE/logs" "$HERE/dom" "$HERE/shots"

# Isolated control state so the assertion is repeatable (fresh roadmap seed).
export STARHIVE_HOME="$(mktemp -d "${TMPDIR:-/tmp}/starhive-v3-XXXXXX")"
export STARHIVE_TRANSPORT_PORT="$TRANSPORT_PORT"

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

node "$ROOT/scripts/v3-web-assert.mjs" "http://127.0.0.1:$WEB_PORT/?token=$TOKEN" \
  --transport "ws://127.0.0.1:$TRANSPORT_PORT/node" \
  --node-token 'starhive-m1-node' \
  --json "$HERE/logs/assert.json" \
  --dom-dir "$HERE/dom" \
  --shot-dir "$HERE/shots" \
  > "$HERE/logs/assert-stdout.json" \
  2> "$HERE/logs/assert-stderr.log"

cp "$HERE/logs/assert.json" "$HERE/results.json"
node -e '
const fs = require("node:fs")
const path = process.argv[1]
const report = JSON.parse(fs.readFileSync(path, "utf8"))
const passed = report.checks.filter((item) => item.ok).length
const lines = [
  `v3 web evidence — ${report.pass ? "PASS" : "FAIL"}`,
  `url: ${report.url}`,
  `checks: ${passed}/${report.checks.length} passed`,
  `console errors: ${report.consoleErrors.length}`,
  ...(report.failed?.length ? [`failed: ${report.failed.join(" | ")}`] : []),
]
fs.writeFileSync(process.argv[2], `${lines.join("\n")}\n`)
' "$HERE/results.json" "$HERE/summary.txt"
