#!/usr/bin/env bash
# M1 tty experiment runner (one-off).
#
# 1. goal 1: tmux control-mode decode/alignment/snapshot/backpressure probe
# 2. goal 2+3: boot a temporary DSH profile (stock bundles + experiment plugin),
#    start the tty bridge, drive xterm over CDP, type `echo hello-tty`, assert
#    echo/output, reconnect snapshot, same-screen layout, and no console errors.
#
# Usage: bash docs/evidence/m1-exp-tty/run.sh [dsh-port] [bridge-port]
# Output defaults to .tmp/evidence/m1-exp-tty/; PUBLISH_EVIDENCE=1 writes
# docs/evidence/m1-exp-tty/. Probes, profile and vendored assets stay in this
# directory.
# Exit 0 only when both the control-mode probe and the DOM probe pass.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SCOPE="m1-exp-tty"
if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  HERE="$ROOT/docs/evidence/$SCOPE"
else
  HERE="$ROOT/.tmp/evidence/$SCOPE"
fi
PORT="${1:-3083}"
BRIDGE_PORT="${2:-3099}"
PROFILE_NAME="m1-exp"
DSH_HOME="${DSH_HOME:-$HOME/.dsh}"
PROFILE_DIR="$SCRIPT_DIR/bin/profile"
LINK="$DSH_HOME/profiles/$PROFILE_NAME"
LOG_DIR="$HERE/logs"
DOM_DIR="$HERE/dom"
SHOT_DIR="$HERE/shots"
BRIDGE_LOG="$LOG_DIR/bridge.log"
BOOT_LOG="$LOG_DIR/dsh-boot.log"

mkdir -p "$LOG_DIR" "$DOM_DIR" "$SHOT_DIR" "$PROFILE_DIR/node_modules/@starhive" "$DSH_HOME/profiles"

for asset in vendor/xterm.js vendor/xterm.css vendor/addon-fit.js; do
  if [ ! -s "$SCRIPT_DIR/$asset" ]; then
    echo "missing vendored asset: $SCRIPT_DIR/$asset (see vendor/SOURCE.json)" >&2
    exit 1
  fi
done

# Local module resolution for the one-off plugin (no pnpm install needed).
ln -sfn "$SCRIPT_DIR/bin/exp-m1" "$PROFILE_DIR/node_modules/@starhive/m1-exp-tty"
ln -sfn "$PROFILE_DIR" "$LINK"

SERVER_PID=""
BRIDGE_PID=""
cleanup() {
  if [ -n "$BRIDGE_PID" ] && kill -0 "$BRIDGE_PID" 2>/dev/null; then
    kill "$BRIDGE_PID" 2>/dev/null || true
    wait "$BRIDGE_PID" 2>/dev/null || true
  fi
  if [ -n "$SERVER_PID" ] && kill -0 "$SERVER_PID" 2>/dev/null; then
    kill "$SERVER_PID" 2>/dev/null || true
    wait "$SERVER_PID" 2>/dev/null || true
  fi
  rm -f "$LINK"
}
trap cleanup EXIT

# bridge socket name must stay stable for cleanup; keep it unique per run.
BRIDGE_SOCKET="m1exp-run-$$"

wait_health() {
  node - "$1" <<'NODE'
const url = process.argv[2]
fetch(url).then((r) => r.json()).then((j) => process.exit(j.ready ? 0 : 1)).catch(() => process.exit(1))
NODE
}

echo "[run] goal 1: tmux control-mode probe"
node "$SCRIPT_DIR/bin/tmux-control-probe.mjs" \
  --json "$LOG_DIR/g1-control.json" \
  --log "$LOG_DIR/g1-control.log"

echo "[run] starting tty bridge on :$BRIDGE_PORT"
: > "$BRIDGE_LOG"
node "$SCRIPT_DIR/bin/tty-bridge.mjs" --port "$BRIDGE_PORT" --socket "$BRIDGE_SOCKET" \
  > "$BRIDGE_LOG" 2>&1 &
BRIDGE_PID=$!

READY=0
for _ in $(seq 1 120); do
  if wait_health "http://127.0.0.1:$BRIDGE_PORT/health"; then READY=1; break; fi
  if ! kill -0 "$BRIDGE_PID" 2>/dev/null; then
    echo "bridge exited early; see $BRIDGE_LOG" >&2
    tail -40 "$BRIDGE_LOG" >&2 || true
    exit 1
  fi
  sleep 0.25
done
if [ "$READY" -ne 1 ]; then
  echo "bridge never became ready; see $BRIDGE_LOG" >&2
  tail -40 "$BRIDGE_LOG" >&2 || true
  exit 1
fi

echo "[run] booting DSH profile '$PROFILE_NAME' on :$PORT"
: > "$BOOT_LOG"
dsh --profile "$PROFILE_NAME" --port "$PORT" --host 127.0.0.1 --no-open > "$BOOT_LOG" 2>&1 &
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

echo "[run] goal 2+3: CDP terminal probe"
node "$SCRIPT_DIR/bin/m1-dom-probe.mjs" \
  --base "http://127.0.0.1:$PORT" \
  --token "$TOKEN" \
  --bridge "http://127.0.0.1:$BRIDGE_PORT" \
  --out-dir "$DOM_DIR" \
  --shot-dir "$SHOT_DIR" \
  --log-dir "$LOG_DIR" \
  --json "$LOG_DIR/m1-assert.json" \
  > "$LOG_DIR/m1-probe-stdout.json" \
  2> "$LOG_DIR/m1-probe-stderr.log"

echo "[run] PASS — evidence in $HERE"
echo "  control-mode: $LOG_DIR/g1-control.json"
echo "  terminal DOM: $LOG_DIR/m1-assert.json"
echo "  screenshots:  $SHOT_DIR/m1-before-typing.png $SHOT_DIR/m1-final.png"

if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  echo "published: docs/evidence/$SCOPE"
  (cd "$HERE" && find . -type f | sort | sed "s#^\./#  docs/evidence/$SCOPE/#")
else
  echo "evidence: .tmp/evidence/$SCOPE（未发布，PUBLISH_EVIDENCE=1 可发布）"
fi
