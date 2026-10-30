#!/usr/bin/env bash
# M1 RV-4 acceptance runner (one-off evidence harness).
#
# Boots the real DSH composition (one-off profile under bin/profile) twice —
# phase 1 creates/prompts/flushes, phase 2 resumes/catches up/archives/cancels —
# against a local mock LLM (scripts/mock-llm.mjs). All DSH access goes through
# the built @starhive/control dshkit plugin.
#
# Layout follows docs/evidence/m0-exp-r1-layout: a profile copy in bin/profile,
# a temporary DSH_HOME under runtime/, logs in logs/.
# Output defaults to .tmp/evidence/m1-rv4/; PUBLISH_EVIDENCE=1 writes
# docs/evidence/m1-rv4/. The driver and profile assets stay in this directory.
#
# Usage: bash docs/evidence/m1-rv4/run.sh
# Exit: 0 iff every RV-4 assertion passes.
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPT_DIR/../../.." && pwd)"
SCOPE="m1-rv4"
if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  HERE="$ROOT/docs/evidence/$SCOPE"
else
  HERE="$ROOT/.tmp/evidence/$SCOPE"
fi
PROFILE_ASSET="$SCRIPT_DIR/bin/profile"
LOG_DIR="$HERE/logs"
RUNTIME="$HERE/runtime"
DSH_HOME_DIR="$RUNTIME/dsh-home"
PROFILE_LINK="$DSH_HOME_DIR/profiles/rv4"
MOCK_INFO="$RUNTIME/mock-llm.json"
DSH_INSTALL="${DSH_INSTALL:-$HOME/.local/lib/node_modules/@deepseek-ai/dsh}"

mkdir -p "$LOG_DIR" "$RUNTIME" "$DSH_HOME_DIR/profiles" \
  "$PROFILE_ASSET/node_modules/@starhive"

# Reproducible starting point for this evidence run.
rm -rf "$RUNTIME"
mkdir -p "$RUNTIME" "$DSH_HOME_DIR/profiles" "$PROFILE_ASSET/node_modules/@starhive"
printf '*\n!.gitignore\n' > "$RUNTIME/.gitignore"
ln -sfn "$PROFILE_ASSET" "$PROFILE_LINK"
ln -sfn "$ROOT/packages/control" "$PROFILE_ASSET/node_modules/@starhive/control"

MOCK_PID=""
cleanup() {
  if [ -n "$MOCK_PID" ] && kill -0 "$MOCK_PID" 2>/dev/null; then
    kill "$MOCK_PID" 2>/dev/null || true
    wait "$MOCK_PID" 2>/dev/null || true
  fi
}
trap cleanup EXIT

if [ ! -f "$DSH_INSTALL/lib/profile-boot.js" ]; then
  echo "DSH install not found at $DSH_INSTALL (set DSH_INSTALL)" >&2
  exit 1
fi

echo "[rv4] building @starhive/control (dshkit entry must exist before boot)"
if ! pnpm -F @starhive/control build > "$LOG_DIR/build.log" 2>&1; then
  # The workspace can be shared with unrelated in-flight domains. RV-4 only
  # needs the dshkit entry; accept the last successful build iff it is newer
  # than every dshkit source file, otherwise fail loudly.
  if [ ! -f "$ROOT/packages/control/lib/core/dshkit/index.js" ]; then
    cat "$LOG_DIR/build.log" >&2
    exit 1
  fi
  if [ -n "$(find "$ROOT/packages/control/src/core/dshkit" -name '*.ts' \
      -newer "$ROOT/packages/control/lib/core/dshkit/index.js" -print -quit)" ]; then
    echo "[rv4] control build failed and the dshkit artifact is stale" >&2
    cat "$LOG_DIR/build.log" >&2
    exit 1
  fi
  echo "[rv4] WARN: full control build failed (unrelated entries); reusing fresh dshkit artifact" >&2
  grep -E "error|Error|ERR_" "$LOG_DIR/build.log" | tail -5 >&2 || true
fi

echo "[rv4] starting mock LLM"
node "$ROOT/scripts/mock-llm.mjs" > "$MOCK_INFO" 2> "$LOG_DIR/mock-llm.log" &
MOCK_PID=$!

MOCK_PORT=""
for _ in $(seq 1 100); do
  if [ -s "$MOCK_INFO" ]; then
    MOCK_PORT="$(node -e '
      const fs = require("fs")
      const line = fs.readFileSync(process.argv[1], "utf8").split("\n")[0]
      try { process.stdout.write(String(JSON.parse(line).port)) } catch {}
    ' "$MOCK_INFO")"
  fi
  [ -n "$MOCK_PORT" ] && break
  sleep 0.1
done
if [ -z "$MOCK_PORT" ]; then
  echo "[rv4] mock LLM did not report a port; see $LOG_DIR/mock-llm.log" >&2
  exit 1
fi

export DSH_HOME="$DSH_HOME_DIR"
export DSH_INSTALL
export RV4_REPO="$ROOT"
export RV4_ARTIFACT_DIR="$LOG_DIR"
export RV4_MOCK_PORT="$MOCK_PORT"
export RV4_CWD="$ROOT"
export RV4_MOCK_KEY="rv4-mock-key"

echo "[rv4] phase 1 (create → prompt → transcript → flush → stop), mock port $MOCK_PORT"
timeout 240 node "$SCRIPT_DIR/bin/rv4-driver.mjs" phase1 \
  > "$LOG_DIR/phase1.stdout.log" 2> "$LOG_DIR/phase1.stderr.log"

echo "[rv4] phase 2 (restart → resume → catch-up → archive → cold read → cancel)"
timeout 240 node "$SCRIPT_DIR/bin/rv4-driver.mjs" phase2 \
  > "$LOG_DIR/phase2.stdout.log" 2> "$LOG_DIR/phase2.stderr.log"

node -e '
  const fs = require("fs")
  const report = JSON.parse(fs.readFileSync(process.argv[1], "utf8"))
  for (const check of report.checks) {
    console.log(`${check.pass ? "PASS" : "FAIL"} ${check.id}: ${check.detail}`)
  }
  const passed = report.checks.filter((check) => check.pass).length
  console.log(`RV-4 ${report.pass ? "PASS" : "FAIL"} (${passed}/${report.checks.length})`)
  console.log(`evidence: ${process.argv[2]}`)
  process.exit(report.pass ? 0 : 1)
' "$LOG_DIR/rv4-assert.json" "$HERE/logs/rv4-assert.json"

if [ "${PUBLISH_EVIDENCE:-0}" = "1" ]; then
  echo "published: docs/evidence/$SCOPE"
  (cd "$HERE" && find . -type f | sort | sed "s#^\./#  docs/evidence/$SCOPE/#")
else
  echo "evidence: .tmp/evidence/$SCOPE（未发布，PUBLISH_EVIDENCE=1 可发布）"
fi
