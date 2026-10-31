#!/usr/bin/env bash
# starhive standard installer (gateway-plan §2.1/§2.2/§5, WP05).
#
# This script is downloaded and digest-checked by the one-line command rendered
# by control. Everything it trusts is already in the out-of-band descriptor:
# the private bootstrap CA, the bootstrap-server SPKI pin, the artifact digest,
# the target platform and the control instance. The enrollment token is passed
# as an argv value by explicit user ruling (§13); it is never echoed, logged or
# written to a file by this script.
#
# Hard dependencies (no system Node/npm/OpenSSL/jq/sudo): Bash ≥4, curl with
# `--proto`, `--tlsv1.3`, `--noproxy`, `--pinnedpubkey` and `--max-filesize`,
# tar+gzip, GNU coreutils.
#
# Stable failure codes are printed as `starhive-install: <CODE>: <detail>`.
# Nothing from an untrusted archive is executed before the member and manifest
# checks complete.
set -euo pipefail
set +x
umask 077

fail() {
  printf 'starhive-install: %s: %s\n' "$1" "${2:-failed}" >&2
  exit 1
}

say() {
  printf 'starhive-install: %s\n' "$*" >&2
}

DESCRIPTOR_B64=""
TICKET=""
MIGRATE_INSTALL=0
NO_START=0

while (($# > 0)); do
  case "$1" in
    --descriptor-base64)
      (($# >= 2)) || fail USAGE "missing value for --descriptor-base64"
      DESCRIPTOR_B64="$2"
      shift 2
      ;;
    --ticket)
      (($# >= 2)) || fail USAGE "missing value for --ticket"
      TICKET="$2"
      shift 2
      ;;
    --migrate-install)
      MIGRATE_INSTALL=1
      shift
      ;;
    --no-start)
      NO_START=1
      shift
      ;;
    --help|-h)
      printf 'usage: install.sh --descriptor-base64 <base64> --ticket <token> [--migrate-install] [--no-start]\n' >&2
      exit 0
      ;;
    *)
      fail USAGE "unknown argument"
      ;;
  esac
done

[[ -n "$DESCRIPTOR_B64" ]] || fail USAGE "missing --descriptor-base64"
(( ${BASH_VERSINFO[0]} >= 4 )) || fail UNSUPPORTED_BASH "Bash 4 or newer is required"

# Never leak argv values into shell diagnostics.
export PS4=''

TMP_ROOT=""
LOCK_DIR=""
cleanup() {
  if [[ -n "$LOCK_DIR" && -d "$LOCK_DIR" ]]; then
    rm -rf -- "$LOCK_DIR"
  fi
  if [[ -n "$TMP_ROOT" && -d "$TMP_ROOT" ]]; then
    rm -rf -- "$TMP_ROOT"
  fi
}
trap cleanup EXIT INT TERM

# ---------------------------------------------------------------------------
# Descriptor (canonical JSON, base64) — parsed without jq and without eval
# ---------------------------------------------------------------------------

[[ "$DESCRIPTOR_B64" =~ ^[A-Za-z0-9+/]+={0,2}$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "descriptor is not base64"
DESC="$(printf '%s' "$DESCRIPTOR_B64" | base64 --decode 2>/dev/null)" ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "descriptor could not be decoded"
[[ "$DESC" != *\\* ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "descriptor must not contain escapes"
[[ "$DESC" != *$'\n'* ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "descriptor must be one line"

json_string() {
  local key="$1"
  local re="\"${key}\":\"([^\"\\\\]*)\""
  [[ "$DESC" =~ $re ]] || fail BOOTSTRAP_DESCRIPTOR_INVALID "missing field: $key"
  printf '%s' "${BASH_REMATCH[1]}"
}

json_optional_string() {
  local key="$1"
  local re="\"${key}\":\"([^\"\\\\]*)\""
  if [[ "$DESC" =~ $re ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

json_number() {
  local key="$1"
  local re="\"${key}\":([0-9]+)"
  [[ "$DESC" =~ $re ]] || fail BOOTSTRAP_DESCRIPTOR_INVALID "missing field: $key"
  printf '%s' "${BASH_REMATCH[1]}"
}

json_optional_number() {
  local key="$1"
  local re="\"${key}\":([0-9]+)"
  if [[ "$DESC" =~ $re ]]; then
    printf '%s' "${BASH_REMATCH[1]}"
  fi
}

DESCRIPTOR_SCHEMA="$(json_number schemaVersion)"
[[ "$DESCRIPTOR_SCHEMA" == "1" ]] || fail BOOTSTRAP_DESCRIPTOR_INVALID "unsupported schemaVersion"
INSTANCE_ID="$(json_string instanceId)"
[[ "$INSTANCE_ID" =~ ^ci_[a-z0-9]{16,64}$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid instanceId"
ROUTE_ID="$(json_string routeId)"
[[ "$ROUTE_ID" =~ ^[a-z0-9_]{1,64}$ ]] || fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid routeId"
BOOTSTRAP_URL="$(json_string bootstrapUrl)"
[[ "$BOOTSTRAP_URL" =~ ^https://[^[:space:]\"\'\`]+\/bootstrap\/v1$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid bootstrapUrl"
CA_B64="$(json_string caPemBase64)"
CA_SHA="$(json_string caPemSha256)"
[[ "$CA_SHA" =~ ^[0-9a-f]{64}$ ]] || fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid caPemSha256"
SERVER_PIN_HEX="$(json_string bootstrapServerSpkiSha256)"
[[ "$SERVER_PIN_HEX" =~ ^[0-9a-f]{64}$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid bootstrapServerSpkiSha256"
INSTALL_SCRIPT_SHA="$(json_optional_string installScriptSha256)"
ARTIFACT_SHA="$(json_optional_string bootstrapArtifactSha256)"
ARTIFACT_SIZE="$(json_optional_number bootstrapArtifactSize)"
TARGET_ARCH="$(json_string arch)"
TARGET_GLIBC="$(json_string minimumGlibc)"
ISSUED_AT="$(json_number issuedAt)"
if [[ -z "$INSTALL_SCRIPT_SHA" || -z "$ARTIFACT_SHA" ]]; then
  fail BOOTSTRAP_DESCRIPTOR_INVALID "descriptor is missing asset digests"
fi
[[ "$INSTALL_SCRIPT_SHA" =~ ^[0-9a-f]{64}$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid installScriptSha256"
[[ "$ARTIFACT_SHA" =~ ^[0-9a-f]{64}$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid bootstrapArtifactSha256"
[[ "$TARGET_ARCH" == "x64" || "$TARGET_ARCH" == "arm64" ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid target arch"
[[ "$TARGET_GLIBC" =~ ^[0-9]+\.[0-9]+$ ]] ||
  fail BOOTSTRAP_DESCRIPTOR_INVALID "invalid minimumGlibc"

# ---------------------------------------------------------------------------
# Environment (no root, no sudo, Linux+glibc, tools, disk, tmux, clock)
# ---------------------------------------------------------------------------

[[ "$(uname -s 2>/dev/null || true)" == "Linux" ]] ||
  fail UNSUPPORTED_PLATFORM "Linux is required"
if [[ "$(id -u 2>/dev/null || true)" == "0" ]]; then
  fail ROOT_NOT_SUPPORTED "run as the target user, not root"
fi
[[ -n "${HOME:-}" && -d "$HOME" && -w "$HOME" && -x "$HOME" && -O "$HOME" ]] ||
  fail HOME_NOT_WRITABLE "HOME must exist, be owned by the user and writable"

case "$(uname -m)" in
  x86_64|amd64) MACHINE_ARCH="x64" ;;
  aarch64|arm64) MACHINE_ARCH="arm64" ;;
  *) fail UNSUPPORTED_ARCH "unsupported CPU architecture" ;;
esac
[[ "$MACHINE_ARCH" == "$TARGET_ARCH" ]] ||
  fail UNSUPPORTED_ARCH "artifact is for $TARGET_ARCH, host is $MACHINE_ARCH"

libc_version() {
  local out
  out="$(ldd --version 2>&1 || true)"
  [[ "$out" == *GLIBC* || "$out" == *glibc* ]] || return 1
  [[ "$out" =~ ([0-9]+)\.([0-9]+) ]] || return 1
  printf '%s.%s\n' "${BASH_REMATCH[1]}" "${BASH_REMATCH[2]}"
}

LIBC_VERSION="$(libc_version)" || fail UNSUPPORTED_LIBC "glibc is required (musl is unsupported)"
# sort -V: the smaller of {host, required} must be the required value.
if [[ "$(printf '%s\n%s\n' "$LIBC_VERSION" "$TARGET_GLIBC" | sort -V | head -n1)" != "$TARGET_GLIBC" ]]; then
  fail UNSUPPORTED_LIBC "glibc $TARGET_GLIBC or newer is required (host: $LIBC_VERSION)"
fi

NOW_EPOCH="$(date +%s)"
if (( NOW_EPOCH < ISSUED_AT )); then
  CLOCK_SKEW=$(( ISSUED_AT - NOW_EPOCH ))
else
  CLOCK_SKEW=$(( NOW_EPOCH - ISSUED_AT ))
fi
(( CLOCK_SKEW <= 3600 )) ||
  fail CLOCK_SKEW_TOO_LARGE "system clock differs from control by more than one hour"

for tool in base64 sha256sum tar gzip stat df install mv readlink mktemp sort head \
  id uname ldd date sleep chmod mkdir rm cat tr; do
  command -v "$tool" >/dev/null 2>&1 || fail TOOL_UNAVAILABLE "missing required tool: $tool"
done
command -v curl >/dev/null 2>&1 || fail CURL_UNAVAILABLE "curl is required"
CURL_HELP="$(curl --disable --help all 2>/dev/null || curl --disable --help 2>/dev/null || true)"
for flag in --pinnedpubkey --proto --tlsv1.3 --noproxy --max-filesize; do
  [[ "$CURL_HELP" == *"$flag"* ]] || fail CURL_UNSUPPORTED "curl lacks $flag"
done

command -v tmux >/dev/null 2>&1 || fail TMUX_UNAVAILABLE "tmux is required"
TMUX_VERSION="$(tmux -V 2>/dev/null || true)"
[[ "$TMUX_VERSION" =~ ^tmux[[:space:]]+([0-9]+)\.([0-9]+) ]] ||
  fail TMUX_UNAVAILABLE "could not parse tmux version"
if (( BASH_REMATCH[1] < 3 || (BASH_REMATCH[1] == 3 && BASH_REMATCH[2] < 2) )); then
  fail TMUX_TOO_OLD "tmux 3.2 or newer is required"
fi

mapfile -t DF_LINES < <(df -Pk -- "$HOME" 2>/dev/null || true)
[[ ${#DF_LINES[@]} -ge 2 ]] || fail DISK_CHECK_FAILED "df failed"
read -r _ _ _ AVAIL_KB _ <<<"${DF_LINES[1]}"
[[ "$AVAIL_KB" =~ ^[0-9]+$ ]] || fail DISK_CHECK_FAILED "df output was not understood"
if [[ -n "$ARTIFACT_SIZE" ]]; then
  NEED_KB=$(( (ARTIFACT_SIZE * 4) / 1024 + 524288 ))
else
  NEED_KB=$(( 128 * 1024 * 4 + 524288 ))
fi
(( AVAIL_KB >= NEED_KB )) ||
  fail INSUFFICIENT_DISK "not enough free space under HOME (${AVAIL_KB}KiB < ${NEED_KB}KiB)"

# ---------------------------------------------------------------------------
# Install slot: empty → initialize; same owner → resume; otherwise conflict
# ---------------------------------------------------------------------------

ROOT="$HOME/.local/share/starhive-broker"
OWNER_MARKER="$ROOT/install-owner"

owner_lines() {
  local file="$1" lines=() line
  [[ -f "$file" ]] || return 1
  [[ -O "$file" ]] || return 1
  local mode
  mode="$(stat -c %a -- "$file" 2>/dev/null)" || return 1
  (( (8#$mode & 8#022) == 0 )) || return 1
  while IFS= read -r line || [[ -n "$line" ]]; do
    lines+=("$line")
  done <"$file"
  [[ ${#lines[@]} -eq 2 ]] || return 1
  [[ "${lines[0]}" == "1" ]] || return 1
  [[ "${lines[1]}" =~ ^ci_[a-z0-9]{16,64}$ ]] || return 1
  printf '%s\n' "${lines[1]}"
}

migrate_preflight() {
  local owner=""
  [[ -d "$ROOT" ]] || fail MIGRATION_NOT_FOUND "no existing install to migrate"
  owner="$(owner_lines "$OWNER_MARKER" 2>/dev/null || true)"
  if [[ -z "$owner" ]]; then
    fail MIGRATION_PREFLIGHT_FAILED "existing install has no valid owner marker"
  fi
  [[ -O "$ROOT" ]] || fail MIGRATION_PREFLIGHT_FAILED "install root is not owned by this user"
  local mode
  mode="$(stat -c %a -- "$ROOT")"
  (( (8#$mode & 8#077) == 0 )) ||
    fail MIGRATION_PREFLIGHT_FAILED "install root permissions are not private"
  local key_file="$ROOT/state/bootstrap/device.key"
  if [[ -e "$key_file" ]]; then
    [[ -f "$key_file" && -O "$key_file" ]] ||
      fail MIGRATION_PREFLIGHT_FAILED "existing device key is not a user-owned file"
    mode="$(stat -c %a -- "$key_file")"
    (( (8#$mode & 8#077) == 0 )) ||
      fail MIGRATION_PREFLIGHT_FAILED "existing device key permissions are not private"
  fi
  say "MIGRATION_NOT_IMPLEMENTED: verified owner/state/key; full migration lands in WP14"
  exit 4
}

if [[ -e "$ROOT" && ! -d "$ROOT" ]]; then
  fail INSTALL_SLOT_CONFLICT "$ROOT exists and is not a directory"
fi
if [[ -d "$ROOT" ]]; then
  if [[ -e "$OWNER_MARKER" ]]; then
    EXISTING_OWNER="$(owner_lines "$OWNER_MARKER")" ||
      fail INSTALL_SLOT_CONFLICT "owner marker is invalid or not owned by this user"
    if [[ "$EXISTING_OWNER" != "$INSTANCE_ID" ]]; then
      if (( MIGRATE_INSTALL == 1 )); then
        migrate_preflight
      fi
      fail INSTALL_SLOT_CONFLICT "install slot belongs to another control instance"
    fi
    [[ -O "$ROOT" ]] || fail INSTALL_SLOT_CONFLICT "install root is not owned by this user"
    ROOT_MODE="$(stat -c %a -- "$ROOT")"
    (( (8#$ROOT_MODE & 8#077) == 0 )) ||
      fail INSTALL_SLOT_CONFLICT "install root permissions are not private"
  else
    shopt -s nullglob dotglob
    ENTRIES=("$ROOT"/*)
    shopt -u nullglob dotglob
    REAL_ENTRIES=()
    for entry in "${ENTRIES[@]}"; do
      # A stale lock from a crashed first run is reclaimed below; it must not
      # make an otherwise empty slot look like foreign data.
      [[ "${entry##*/}" == ".install.lock" ]] && continue
      REAL_ENTRIES+=("$entry")
    done
    if (( ${#REAL_ENTRIES[@]} > 0 )); then
      if (( MIGRATE_INSTALL == 1 )); then
        migrate_preflight
      fi
      fail INSTALL_SLOT_CONFLICT "install directory is not empty and has no owner marker"
    fi
  fi
else
  mkdir -p -- "$ROOT" || fail INSTALL_SLOT_FAILED "could not create install root"
  chmod 700 -- "$ROOT"
fi
if (( MIGRATE_INSTALL == 1 )); then
  migrate_preflight
fi

mkdir -p -- "$ROOT" || fail INSTALL_SLOT_FAILED "could not create install root"
[[ -O "$ROOT" ]] || fail INSTALL_SLOT_CONFLICT "install root is not owned by this user"
chmod 700 -- "$ROOT" 2>/dev/null || fail INSTALL_SLOT_FAILED "could not secure install root"
LOCK_DIR="$ROOT/.install.lock"
if ! mkdir -- "$LOCK_DIR" 2>/dev/null; then
  LOCK_PID=""
  if [[ -f "$LOCK_DIR/pid" ]]; then
    LOCK_PID="$(cat -- "$LOCK_DIR/pid" 2>/dev/null || true)"
  fi
  if [[ "$LOCK_PID" =~ ^[0-9]+$ ]] && kill -0 "$LOCK_PID" 2>/dev/null; then
    fail INSTALL_LOCKED "another install is running"
  fi
  # A crashed installer leaves a stale lock; reclaim it once.
  rm -rf -- "$LOCK_DIR"
  mkdir -- "$LOCK_DIR" 2>/dev/null || fail INSTALL_LOCKED "could not acquire the install lock"
fi
printf '%s\n' "$$" >"$LOCK_DIR/pid"
chmod 600 -- "$LOCK_DIR/pid"

if [[ ! -f "$OWNER_MARKER" ]]; then
  OLD_UMASK="$(umask)"
  umask 077
  printf '1\n%s\n' "$INSTANCE_ID" >"$OWNER_MARKER.tmp.$$"
  mv -- "$OWNER_MARKER.tmp.$$" "$OWNER_MARKER"
  umask "$OLD_UMASK"
fi

# ---------------------------------------------------------------------------
# Download and verify the bootstrap artifact
# ---------------------------------------------------------------------------

TMP_ROOT="$(mktemp -d "${TMPDIR:-/tmp}/starhive-install.XXXXXXXX")" ||
  fail TMP_FAILED "could not create a private temporary directory"
CA_FILE="$TMP_ROOT/ca.crt"
ARTIFACT_FILE="$TMP_ROOT/bootstrap.tar.gz"

printf '%s' "$CA_B64" | base64 --decode >"$CA_FILE" 2>/dev/null ||
  fail BOOTSTRAP_TRUST_MISMATCH "CA bundle could not be decoded"
read -r ACTUAL_CA_SHA _ < <(sha256sum -- "$CA_FILE")
[[ "$ACTUAL_CA_SHA" == "$CA_SHA" ]] ||
  fail BOOTSTRAP_TRUST_MISMATCH "CA bundle digest does not match the descriptor"

hex_to_base64() {
  local hex="$1" i out=""
  [[ "$hex" =~ ^[0-9a-f]{64}$ ]] || return 1
  for ((i = 0; i < ${#hex}; i += 2)); do
    out+="\\x${hex:i:2}"
  done
  printf '%b' "$out" | base64 | tr -d '\n'
}

PIN_B64="$(hex_to_base64 "$SERVER_PIN_HEX")" ||
  fail BOOTSTRAP_TRUST_MISMATCH "invalid bootstrap server pin"

MAX_FILESIZE=""
if [[ -n "$ARTIFACT_SIZE" ]]; then
  # Allow only the declared size; a redirect or error page cannot be written.
  MAX_FILESIZE="$ARTIFACT_SIZE"
else
  MAX_FILESIZE=$((128 * 1024 * 1024))
fi

BASE_URL="${BOOTSTRAP_URL%/}"
ARTIFACT_URL="$BASE_URL/bootstrap.tar.gz"

say "downloading bootstrap artifact"
curl --disable --proto '=https' --tlsv1.3 --noproxy '*' --max-redirs 0 \
  --cacert "$CA_FILE" --pinnedpubkey "sha256//$PIN_B64" \
  --fail --silent --show-error --max-time 600 --max-filesize "$MAX_FILESIZE" \
  --output "$ARTIFACT_FILE" "$ARTIFACT_URL" ||
  fail BOOTSTRAP_DOWNLOAD_FAILED "artifact download failed"

[[ -s "$ARTIFACT_FILE" ]] || fail ARTIFACT_DIGEST_MISMATCH "artifact is empty"
if [[ -n "$ARTIFACT_SIZE" ]]; then
  ACTUAL_SIZE="$(stat -c %s -- "$ARTIFACT_FILE")"
  [[ "$ACTUAL_SIZE" == "$ARTIFACT_SIZE" ]] ||
    fail ARTIFACT_DIGEST_MISMATCH "artifact size does not match the descriptor"
fi
read -r ACTUAL_ARTIFACT_SHA _ < <(sha256sum -- "$ARTIFACT_FILE")
[[ "$ACTUAL_ARTIFACT_SHA" == "$ARTIFACT_SHA" ]] ||
  fail ARTIFACT_DIGEST_MISMATCH "artifact digest does not match the descriptor"

# ---------------------------------------------------------------------------
# Safe unpack: private directory, no absolute/.. names, regular files/dirs only,
# no setuid/setgid/sticky bits, no links or device nodes, bounded count/size
# ---------------------------------------------------------------------------

MAX_MEMBERS=512
MAX_MEMBER_BYTES=$((128 * 1024 * 1024))
MAX_TOTAL_BYTES=$((512 * 1024 * 1024))
UNPACK_ROOT="$TMP_ROOT/unpack"
mkdir -p -- "$UNPACK_ROOT"
chmod 700 -- "$UNPACK_ROOT"

declare -A SEEN_MEMBERS=()
MEMBER_COUNT=0
TOTAL_BYTES=0

tar -tzf "$ARTIFACT_FILE" >"$TMP_ROOT/members" 2>/dev/null ||
  fail ARTIFACT_UNSAFE "artifact is not a valid tar.gz"
while IFS= read -r name; do
  [[ -n "$name" ]] || fail ARTIFACT_UNSAFE "empty member name"
  # tar directory members carry a trailing slash; validate the path itself.
  member_path="${name%/}"
  [[ -n "$member_path" ]] || fail ARTIFACT_UNSAFE "empty member name"
  [[ "$member_path" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] ||
    fail ARTIFACT_UNSAFE "unsafe member name"
  [[ "/$member_path/" != */../* && "/$member_path/" != */./* ]] ||
    fail ARTIFACT_UNSAFE "path traversal in member name"
  [[ -z "${SEEN_MEMBERS[$member_path]:-}" ]] ||
    fail ARTIFACT_UNSAFE "duplicate member name"
  SEEN_MEMBERS["$member_path"]=1
  MEMBER_COUNT=$((MEMBER_COUNT + 1))
  (( MEMBER_COUNT <= MAX_MEMBERS )) || fail ARTIFACT_UNSAFE "too many archive members"
done <"$TMP_ROOT/members"

tar -tvzf "$ARTIFACT_FILE" >"$TMP_ROOT/members-verbose" 2>/dev/null ||
  fail ARTIFACT_UNSAFE "artifact metadata could not be read"
while IFS= read -r line; do
  PERMS="${line:0:10}"
  TYPE="${PERMS:0:1}"
  [[ "$TYPE" == "-" || "$TYPE" == "d" ]] ||
    fail ARTIFACT_UNSAFE "links and special files are not allowed"
  [[ "$PERMS" != *s* && "$PERMS" != *S* && "$PERMS" != *t* && "$PERMS" != *T* ]] ||
    fail ARTIFACT_UNSAFE "setuid/setgid/sticky bits are not allowed"
  read -r _ _ SIZE _ _ _ <<<"$line"
  [[ "$SIZE" =~ ^[0-9]+$ ]] || fail ARTIFACT_UNSAFE "invalid member size"
  (( SIZE <= MAX_MEMBER_BYTES )) || fail ARTIFACT_UNSAFE "archive member is too large"
  TOTAL_BYTES=$((TOTAL_BYTES + SIZE))
  (( TOTAL_BYTES <= MAX_TOTAL_BYTES )) || fail ARTIFACT_UNSAFE "archive expands too large"
done <"$TMP_ROOT/members-verbose"

tar -xzf "$ARTIFACT_FILE" -C "$UNPACK_ROOT" \
  --no-same-owner --no-same-permissions --no-overwrite-dir 2>/dev/null ||
  fail ARTIFACT_UNSAFE "artifact extraction failed"

MANIFEST="$UNPACK_ROOT/manifest.json"
[[ -f "$MANIFEST" && ! -L "$MANIFEST" ]] || fail ARTIFACT_MANIFEST_MISSING "manifest.json is missing"
[[ "$(stat -c %s -- "$MANIFEST")" -le 1048576 ]] ||
  fail ARTIFACT_MANIFEST_INVALID "manifest is too large"
MANIFEST_TEXT="$(cat -- "$MANIFEST")"
[[ "$MANIFEST_TEXT" != *\\* ]] || fail ARTIFACT_MANIFEST_INVALID "manifest must not contain escapes"

manifest_string() {
  local key="$1"
  local re="\"${key}\":\"([^\"\\\\]*)\""
  [[ "$MANIFEST_TEXT" =~ $re ]] || fail ARTIFACT_MANIFEST_INVALID "missing manifest field: $key"
  printf '%s' "${BASH_REMATCH[1]}"
}

if [[ "$MANIFEST_TEXT" =~ \"schemaVersion\":([0-9]+) ]]; then
  MANIFEST_SCHEMA="${BASH_REMATCH[1]}"
else
  fail ARTIFACT_MANIFEST_INVALID "manifest has no schemaVersion"
fi
[[ "$MANIFEST_SCHEMA" == "1" ]] || fail ARTIFACT_MANIFEST_INVALID "unsupported manifest schemaVersion"
MANIFEST_ARCH="$(manifest_string arch)"
MANIFEST_GLIBC="$(manifest_string minimumGlibc)"
MANIFEST_NODE="$(manifest_string node)"
MANIFEST_ENTRY="$(manifest_string entry)"
[[ "$MANIFEST_ARCH" == "$TARGET_ARCH" ]] ||
  fail UNSUPPORTED_ARCH "artifact manifest architecture does not match the descriptor"
[[ "$MANIFEST_GLIBC" == "$TARGET_GLIBC" ]] ||
  fail BOOTSTRAP_TRUST_MISMATCH "artifact manifest libc bound does not match the descriptor"
for rel in "$MANIFEST_NODE" "$MANIFEST_ENTRY"; do
  [[ "$rel" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] ||
    fail ARTIFACT_MANIFEST_INVALID "unsafe manifest path"
  [[ "/$rel/" != */../* && "/$rel/" != */./* ]] ||
    fail ARTIFACT_MANIFEST_INVALID "manifest path traversal"
done

[[ "$MANIFEST_TEXT" =~ \"files\":\[(.*)\] ]] ||
  fail ARTIFACT_MANIFEST_INVALID "manifest has no files array"
FILES_BLOB="${BASH_REMATCH[1]}"
RECORD_RE='\{"mode":"([0-7]{4})","path":"([A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*)","sha256":"([0-9a-f]{64})","size":([0-9]+)\}'
SEEN_NODE=0
SEEN_ENTRY=0
while [[ "$FILES_BLOB" =~ $RECORD_RE ]]; do
  RECORD="${BASH_REMATCH[0]}"
  MODE="${BASH_REMATCH[1]}"
  REL="${BASH_REMATCH[2]}"
  SHA="${BASH_REMATCH[4]}"
  SIZE="${BASH_REMATCH[5]}"
  [[ "/$REL/" != */../* && "/$REL/" != */./* ]] ||
    fail ARTIFACT_MANIFEST_INVALID "manifest path traversal"
  TARGET="$UNPACK_ROOT/$REL"
  [[ -f "$TARGET" && ! -L "$TARGET" ]] || fail ARTIFACT_MANIFEST_INVALID "manifest file is missing"
  [[ "$(stat -c %s -- "$TARGET")" == "$SIZE" ]] ||
    fail ARTIFACT_MANIFEST_INVALID "file size mismatch: $REL"
  read -r ACTUAL_SHA _ < <(sha256sum -- "$TARGET")
  [[ "$ACTUAL_SHA" == "$SHA" ]] || fail ARTIFACT_MANIFEST_INVALID "file digest mismatch: $REL"
  [[ "$REL" == "$MANIFEST_NODE" ]] && SEEN_NODE=1
  [[ "$REL" == "$MANIFEST_ENTRY" ]] && SEEN_ENTRY=1
  FILES_BLOB="${FILES_BLOB#*"$RECORD"}"
done
LEFTOVER="${FILES_BLOB//,/}"
LEFTOVER="${LEFTOVER//[[:space:]]/}"
[[ -z "$LEFTOVER" ]] || fail ARTIFACT_MANIFEST_INVALID "manifest files array is malformed"
(( SEEN_NODE == 1 )) || fail ARTIFACT_MANIFEST_INVALID "manifest does not list the node runtime"
(( SEEN_ENTRY == 1 )) || fail ARTIFACT_MANIFEST_INVALID "manifest does not list the bootstrap entry"

NODE_BIN="$UNPACK_ROOT/$MANIFEST_NODE"
ENTRY_FILE="$UNPACK_ROOT/$MANIFEST_ENTRY"
[[ -x "$NODE_BIN" ]] || chmod 755 -- "$NODE_BIN"
[[ -x "$NODE_BIN" && -f "$ENTRY_FILE" ]] ||
  fail ARTIFACT_MANIFEST_INVALID "bootstrap runtime is not executable"

say "starting bootstrap client"
# Hand the slot lock to the client: it reacquires the same `.install.lock`
# before touching state. Keeping the shell lock here would self-block.
rm -rf -- "$LOCK_DIR"
LOCK_DIR=""
CLIENT_ARGS=(--descriptor-base64 "$DESCRIPTOR_B64" --asset-root "$UNPACK_ROOT")
if [[ -n "$TICKET" ]]; then
  CLIENT_ARGS+=(--ticket "$TICKET")
fi
if (( NO_START == 1 )); then
  CLIENT_ARGS+=(--no-start)
fi
set +e
"$NODE_BIN" "$ENTRY_FILE" "${CLIENT_ARGS[@]}"
CLIENT_STATUS=$?
set -e
exit "$CLIENT_STATUS"
