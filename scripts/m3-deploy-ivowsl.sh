#!/usr/bin/env bash
# M3 remote node deployment for ivo-wsl (docs/08-机器与SSH连接.md).
#
# Scope: only writes under ~/starhive on the remote host. No system user, no
# systemd unit, no global package. The node runs via nohup with a pid file.
#
# Usage:
#   scripts/m3-deploy-ivowsl.sh deploy   build + rsync + remote npm install
#   scripts/m3-deploy-ivowsl.sh start    start the node process
#   scripts/m3-deploy-ivowsl.sh stop     stop the node process
#   scripts/m3-deploy-ivowsl.sh status   report pid/process state
#   scripts/m3-deploy-ivowsl.sh logs [n] tail the remote node log
#   scripts/m3-deploy-ivowsl.sh bounce   stop then start
#   scripts/m3-deploy-ivowsl.sh print-cursors
#
# Env overrides: M3_IVOWSL_HOST (10.156.217.191), M3_IVOWSL_PORT (2222),
# M3_IVOWSL_USER (grass), M3_CONTROL_URL, M3_TOKEN, M3_DEVICE_ID (dev_ivowsl).
# Every SSH call uses BatchMode=yes and retries at most 3 times.
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ARTIFACTS="$REPO/docs/evidence/m3-crossmachine"
LOGS="$ARTIFACTS/logs"
SSH_HOST="${M3_IVOWSL_HOST:-10.156.217.191}"
SSH_PORT="${M3_IVOWSL_PORT:-2222}"
SSH_USER="${M3_IVOWSL_USER:-grass}"
REMOTE_HOME="${M3_REMOTE_HOME:-/home/$SSH_USER/starhive}"
CONTROL_URL="${M3_CONTROL_URL:-ws://10.156.217.13:8790/node}"
TOKEN="${M3_TOKEN:-m3-loopback-token}"
DEVICE_ID="${M3_DEVICE_ID:-dev_ivowsl}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new -p "$SSH_PORT")
NPM_REGISTRY="${M3_NPM_REGISTRY:-https://registry.npmjs.org}"

mkdir -p "$LOGS"
exec > >(tee -a "$LOGS/deploy.log") 2>&1

ssh_run() {
  local attempt
  for attempt in 1 2 3; do
    if ssh "${SSH_OPTS[@]}" "$SSH_USER@$SSH_HOST" "$@"; then return 0; fi
    echo "[deploy] ssh attempt $attempt failed" >&2
    sleep 2
  done
  return 1
}

rsync_to() {
  local src="$1" dest="$2" attempt
  for attempt in 1 2 3; do
    if rsync -az --delete -e "ssh ${SSH_OPTS[*]}" "$src" "$SSH_USER@$SSH_HOST:$dest"; then return 0; fi
    echo "[deploy] rsync attempt $attempt failed for $src" >&2
    sleep 2
  done
  return 1
}

build_local() {
  echo "[deploy] building contracts + node"
  pnpm --filter @starhive/contracts run build
  pnpm --filter @starhive/node run build
}

write_remote_config() {
  local tmp
  tmp="$(mktemp)"
  cat >"$tmp" <<EOF
STARHIVE_CONTROL_URL=$CONTROL_URL
STARHIVE_TOKEN=$TOKEN
STARHIVE_DEVICE_ID=$DEVICE_ID
STARHIVE_NODE_HOME=$REMOTE_HOME/node/data
STARHIVE_DSH_DRIVER=mock
EOF
  ssh_run "umask 077; cat > '$REMOTE_HOME/node.env'" <"$tmp"
  rm -f "$tmp"
}

write_remote_manifest() {
  ssh_run "cat > '$REMOTE_HOME/package.json'" <<EOF
{
  "name": "starhive-m3-node",
  "private": true,
  "type": "module",
  "dependencies": {
    "@deepseek-ai/cordis": "4.0.6-alpha.1",
    "@deepseek-ai/schemastery": "3.18.6-alpha.1",
    "zod": "3.25.76"
  }
}
EOF
}

deploy() {
  build_local
  ssh_run "mkdir -p '$REMOTE_HOME/node/lib' '$REMOTE_HOME/node/node_modules/@starhive/contracts' '$REMOTE_HOME/node/data' '$REMOTE_HOME/node/work' '$REMOTE_HOME/scripts' '$REMOTE_HOME/logs'"
  rsync_to "$REPO/packages/contracts/lib/" "$REMOTE_HOME/node/node_modules/@starhive/contracts/lib/"
  rsync_to "$REPO/packages/contracts/package.json" "$REMOTE_HOME/node/node_modules/@starhive/contracts/package.json"
  rsync_to "$REPO/packages/node/lib/" "$REMOTE_HOME/node/lib/"
  rsync_to "$REPO/packages/node/package.json" "$REMOTE_HOME/node/package.json"
  rsync_to "$REPO/scripts/m3-node-bootstrap.mjs" "$REMOTE_HOME/scripts/m3-node-bootstrap.mjs"
  write_remote_manifest
  write_remote_config
  ssh_run "cd '$REMOTE_HOME' && npm install --omit=dev --no-audit --no-fund --registry='$NPM_REGISTRY'"
  echo "[deploy] deployed to $SSH_USER@$SSH_HOST:$REMOTE_HOME"
  ssh_run "cd '$REMOTE_HOME' && ls -la node/lib | head -5 && du -sh node_modules 2>/dev/null || true"
}

start() {
  # Rewrite the env file from the current invocation so a --skip-deploy run
  # cannot keep a stale control URL or token.
  write_remote_config
  ssh_run "cd '$REMOTE_HOME' && \
    if [ -f node.pid ] && kill -0 \"\$(cat node.pid)\" 2>/dev/null; then \
      echo '[start] already running pid '\"\$(cat node.pid)\"; exit 0; \
    fi; \
    set -a; . ./node.env; set +a; \
    nohup node scripts/m3-node-bootstrap.mjs run >> logs/node.log 2>&1 & \
    echo \$! > node.pid; sleep 1; \
    if kill -0 \"\$(cat node.pid)\" 2>/dev/null; then echo '[start] pid '\"\$(cat node.pid)\"; else echo '[start] process exited'; tail -20 logs/node.log; exit 1; fi"
}

stop() {
  ssh_run "cd '$REMOTE_HOME' && \
    if [ ! -f node.pid ]; then echo '[stop] no pid file'; exit 0; fi; \
    pid=\$(cat node.pid); \
    if kill -0 \"\$pid\" 2>/dev/null; then \
      kill -TERM \"\$pid\"; \
      for i in \$(seq 1 20); do kill -0 \"\$pid\" 2>/dev/null || break; sleep 0.25; done; \
      if kill -0 \"\$pid\" 2>/dev/null; then kill -KILL \"\$pid\"; echo '[stop] SIGKILL ' \$pid; else echo '[stop] SIGTERM ' \$pid; fi; \
    else echo '[stop] pid not running: ' \$pid; fi; \
    rm -f node.pid"
}

status() {
  ssh_run "cd '$REMOTE_HOME' && \
    if [ -f node.pid ] && kill -0 \"\$(cat node.pid)\" 2>/dev/null; then \
      echo '[status] running pid '\"\$(cat node.pid)\"; \
    else echo '[status] not running'; fi; \
    STARHIVE_NODE_HOME='$REMOTE_HOME/node/data' node scripts/m3-node-bootstrap.mjs print-cursors 2>/dev/null | tail -1 || true"
}

logs() {
  local lines="${1:-80}"
  ssh_run "tail -n '$lines' '$REMOTE_HOME/logs/node.log'"
}

seed_events() {
  local stream="$1" from="$2" count="$3"
  ssh_run "cd '$REMOTE_HOME' && starhive_node_home='$REMOTE_HOME/node/data' \
    STARHIVE_NODE_HOME=\"\$starhive_node_home\" node scripts/m3-node-bootstrap.mjs seed-events --stream '$stream' --from '$from' --count '$count'"
}

wipe_events() {
  local stream="$1"
  ssh_run "cd '$REMOTE_HOME' && STARHIVE_NODE_HOME='$REMOTE_HOME/node/data' \
    node scripts/m3-node-bootstrap.mjs wipe-events --stream '$stream'"
}

print_cursors() {
  ssh_run "cd '$REMOTE_HOME' && STARHIVE_NODE_HOME='$REMOTE_HOME/node/data' \
    node scripts/m3-node-bootstrap.mjs print-cursors"
}

COMMAND="${1:-deploy}"
case "$COMMAND" in
  deploy) deploy ;;
  start) start ;;
  stop) stop ;;
  status) status ;;
  logs) logs "${2:-80}" ;;
  bounce) stop; start ;;
  seed-events) seed_events "${2:?stream}" "${3:?from}" "${4:?count}" ;;
  wipe-events) wipe_events "${2:?stream}" ;;
  print-cursors) print_cursors ;;
  *)
    echo "unknown command: $COMMAND" >&2
    exit 2
    ;;
esac
