#!/usr/bin/env bash
# starhive supervisor stable boot entry (gateway-plan §7.4/§13, WP06).
#
# This file is installed once by the trusted bootstrap and is the only
# ExecStart target of the main user unit. It must keep working even when the
# newest supervisor runtime is broken, so it depends on Bash/coreutils only and
# never sources or evaluates anything.
#
# Layout (root = $HOME/.local/share/starhive-broker/supervisor):
#   launch-state                 fixed 4-line plain text (boot/handover writes)
#   releases/<digest>/runtime/node/node
#   releases/<digest>/runtime/supervisor/supervisor.mjs
#   run/handshake                supervisor startup handshake (pid/starttime/nonce)
#
# launch-state lines:
#   1 sv          fixed "1"
#   2 candidate   64 lowercase hex
#   3 lastGood    64 lowercase hex
#   4 operation   1..128 chars from [A-Za-z0-9._:-] (no path separators)
#
# The startup is healthy only after the supervisor writes a handshake whose
# nonce equals this boot's nonce and whose pid/starttime match /proc. A
# leftover handshake from a previous boot is therefore never trusted.
set -euo pipefail
umask 077

fail() {
  printf 'starhive-supervisor-boot: %s\n' "$*" >&2
  exit 1
}

ROOT="${STARHIVE_SUPERVISOR_ROOT:-${XDG_DATA_HOME:-$HOME/.local/share}/starhive-broker/supervisor}"
STATE="$ROOT/launch-state"
RELEASES="$ROOT/releases"
RUN="$ROOT/run"
HANDSHAKE="$RUN/handshake"
START_TIMEOUT="${STARHIVE_SUPERVISOR_START_TIMEOUT_SECONDS:-15}"

[[ "$START_TIMEOUT" =~ ^[0-9]+$ ]] || fail "invalid start timeout"
mkdir -p -- "$RUN"
chmod 700 -- "$RUN" 2>/dev/null || true

BOOT_NONCE="${STARHIVE_BOOT_NONCE:-}"
if [[ -z "$BOOT_NONCE" ]]; then
  BOOT_NONCE="$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n')"
fi
[[ "$BOOT_NONCE" =~ ^[0-9a-f]{32}$ ]] || fail "invalid boot nonce"

is_digest() {
  [[ "$1" =~ ^[0-9a-f]{64}$ ]]
}

is_operation() {
  [[ "$1" =~ ^[A-Za-z0-9._:-]{1,128}$ ]]
}

# Read exactly four lines with IFS= read -r (no word splitting, no globbing).
read_launch_state() {
  local lines=() line
  [[ -f "$STATE" ]] || fail "missing launch-state: $STATE"
  while IFS= read -r line || [[ -n "$line" ]]; do
    lines+=("$line")
  done < "$STATE"
  [[ ${#lines[@]} -eq 4 ]] || fail "launch-state must have exactly 4 lines"
  [[ "${lines[0]}" == "1" ]] || fail "unsupported launch-state schemaVersion"
  is_digest "${lines[1]}" || fail "invalid candidateDigest"
  is_digest "${lines[2]}" || fail "invalid lastGoodDigest"
  is_operation "${lines[3]}" || fail "invalid operationId"
  CANDIDATE="${lines[1]}"
  LAST_GOOD="${lines[2]}"
  OPERATION_ID="${lines[3]}"
}

# realpath -e resolves every component; the result must stay under releases/.
releases_real() {
  local real
  [[ -d "$RELEASES" ]] || fail "missing releases directory: $RELEASES"
  real="$(realpath -e -- "$RELEASES")" || fail "cannot resolve releases directory"
  printf '%s\n' "$real"
}

release_dir_for() {
  local digest="$1" releases_real_path="$2" dir real
  is_digest "$digest" || return 1
  dir="$RELEASES/$digest"
  [[ -d "$dir" ]] || return 1
  real="$(realpath -e -- "$dir")" || return 1
  [[ "$real" == "$releases_real_path"/* ]] || return 1
  printf '%s\n' "$real"
}

read_handshake() {
  local lines=() line
  [[ -f "$HANDSHAKE" ]] || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    lines+=("$line")
  done < "$HANDSHAKE"
  [[ ${#lines[@]} -eq 3 ]] || return 1
  [[ "${lines[0]}" =~ ^[0-9]+$ ]] || return 1
  [[ "${lines[1]}" =~ ^[0-9]+$ ]] || return 1
  [[ "${lines[2]}" =~ ^[0-9a-f]{32}$ ]] || return 1
  HS_PID="${lines[0]}"
  HS_START="${lines[1]}"
  HS_NONCE="${lines[2]}"
}

proc_start_time() {
  local pid="$1" stat close rest
  stat="$(cat -- "/proc/$pid/stat" 2>/dev/null)" || return 1
  close="${stat##*)}"
  # rest[0] is field 3; field 22 (starttime) is index 19.
  rest="$close"
  set -- $rest
  [[ ${#} -ge 20 ]] || return 1
  printf '%s\n' "${20}"
}

# Start one release and wait for a handshake bound to this child and nonce.
# Returns 0 only if the supervisor process itself exits; a missing/invalid
# handshake within the timeout is a candidate failure.
start_release() {
  local digest="$1" releases_real_path="$2"
  local dir node entry pid deadline
  dir="$(release_dir_for "$digest" "$releases_real_path")" || return 1
  node="$dir/runtime/node/node"
  entry="$dir/runtime/supervisor/supervisor.mjs"
  [[ -x "$node" ]] || return 1
  [[ -f "$entry" ]] || return 1

  rm -f -- "$HANDSHAKE"
  STARHIVE_BOOT_NONCE="$BOOT_NONCE" \
  STARHIVE_SUPERVISOR_ROOT="$ROOT" \
    "$node" "$entry" &
  pid=$!
  deadline=$((SECONDS + START_TIMEOUT))

  while (( SECONDS < deadline )); do
    if read_handshake; then
      local actual_start
      actual_start="$(proc_start_time "$pid")" || actual_start=""
      if [[ "$HS_PID" == "$pid" && "$HS_NONCE" == "$BOOT_NONCE" && "$HS_START" == "$actual_start" ]]; then
        wait "$pid"
        return $?
      fi
      # A handshake that does not bind to this boot is not health.
      kill -TERM "$pid" 2>/dev/null || true
      wait "$pid" 2>/dev/null || true
      return 1
    fi
    if ! kill -0 "$pid" 2>/dev/null; then
      wait "$pid" 2>/dev/null || true
      return 1
    fi
    sleep 0.2
  done

  kill -TERM "$pid" 2>/dev/null || true
  wait "$pid" 2>/dev/null || true
  return 1
}

read_launch_state
RELEASES_REAL="$(releases_real)"

if start_release "$CANDIDATE" "$RELEASES_REAL"; then
  exit 0
fi

FAILED_CANDIDATE="$CANDIDATE"
if [[ "$LAST_GOOD" != "$FAILED_CANDIDATE" ]]; then
  if start_release "$LAST_GOOD" "$RELEASES_REAL"; then
    exit 0
  fi
fi

fail "candidate $CANDIDATE and lastGood $LAST_GOOD failed; manual_recovery_required (operation $OPERATION_ID)"
