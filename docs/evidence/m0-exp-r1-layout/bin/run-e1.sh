#!/usr/bin/env bash
# M0 E1 experiment runner (one-off).
#
# Creates a temporary DSH profile pointing at bin/profile, boots the stock web
# bundles + @starhive/m0-exp-r1, runs the CDP DOM probe, and removes the
# temporary ~/.dsh/profile link afterwards.
#
# Usage: bash docs/evidence/m0-exp-r1-layout/bin/run-e1.sh [port]
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../../.." && pwd)"
PORT="${1:-3082}"
PROFILE_NAME="m0-exp"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$HERE/profile"
LINK="$DSH_HOME/profiles/$PROFILE_NAME"
LOG_DIR="$ROOT/docs/evidence/m0-exp-r1-layout/logs"
DOM_DIR="$ROOT/docs/evidence/m0-exp-r1-layout/dom"
SHOT_DIR="$ROOT/docs/evidence/m0-exp-r1-layout/shots"
BOOT_LOG="$LOG_DIR/e1-boot.log"
mkdir -p "$LOG_DIR" "$DOM_DIR" "$SHOT_DIR" "$PROFILE_DIR/node_modules/@starhive"

# Local module resolution for the one-off plugin (no pnpm install needed).
ln -sfn "$HERE/exp-r1" "$PROFILE_DIR/node_modules/@starhive/m0-exp-r1"
ln -sfn "$PROFILE_DIR" "$LINK"

SERVER_PID=""
cleanup() {
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  # Leave no temporary profile behind (the repo copy stays as evidence).
  rm -f "$LINK"
}
trap cleanup EXIT

: > "$BOOT_LOG"
dsh --profile "$PROFILE_NAME" --port "$PORT" --host 127.0.0.1 --no-open > "$BOOT_LOG" 2>&1 &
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

node "$HERE/m0-dom-probe.mjs" \
  --base "http://127.0.0.1:$PORT" \
  --token "$TOKEN" \
  --out-dir "$DOM_DIR" \
  --shot-dir "$SHOT_DIR" \
  --log-dir "$LOG_DIR" \
  --json "$LOG_DIR/e1-assert.json" \
  > "$LOG_DIR/e1-probe-stdout.json" \
  2> "$LOG_DIR/e1-probe-stderr.log"
