#!/usr/bin/env bash
# M3 remote cleanup for ivo-wsl.
#
# Default: stop the node process and keep ~/starhive (logs/data still inspectable).
# --purge: stop, then remove the entire ~/starhive directory (single rm -rf;
# nothing outside that directory is touched).
#
# Usage: scripts/m3-cleanup-ivowsl.sh [--purge]
set -euo pipefail

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
SSH_HOST="${M3_IVOWSL_HOST:-10.156.217.191}"
SSH_PORT="${M3_IVOWSL_PORT:-2222}"
SSH_USER="${M3_IVOWSL_USER:-grass}"
REMOTE_HOME="${M3_REMOTE_HOME:-/home/$SSH_USER/starhive}"
SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=8 -o StrictHostKeyChecking=accept-new -p "$SSH_PORT")
ARTIFACTS="$REPO/docs/evidence/m3-crossmachine"
mkdir -p "$ARTIFACTS/logs"
exec > >(tee -a "$ARTIFACTS/logs/cleanup.log") 2>&1

ssh_run() {
  local attempt
  for attempt in 1 2 3; do
    if ssh "${SSH_OPTS[@]}" "$SSH_USER@$SSH_HOST" "$@"; then return 0; fi
    echo "[cleanup] ssh attempt $attempt failed" >&2
    sleep 2
  done
  return 1
}

"$REPO/scripts/m3-deploy-ivowsl.sh" stop

if [ "${1:-}" = "--purge" ]; then
  case "$REMOTE_HOME" in
    /home/*/starhive) ;;
    *)
      echo "[cleanup] refusing to purge unexpected path: $REMOTE_HOME" >&2
      exit 2
      ;;
  esac
  ssh_run "rm -rf '$REMOTE_HOME' && echo '[cleanup] purged $REMOTE_HOME'"
else
  echo "[cleanup] stopped; kept $REMOTE_HOME (use --purge to remove)"
fi
