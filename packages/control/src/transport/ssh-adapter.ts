/**
 * Production SSH bootstrap adapter (oracle-plan §2.4/§8, WP05).
 *
 * `devices` never opens SSH: it hands a {@link SshBootstrapPort} request to this
 * adapter, which drives the remote release lifecycle with the system
 * `ssh`/`scp` binaries:
 *
 *   probing → staging → verifying → installing → activating
 *
 * Guarantees:
 *   - the target must match a configured allow-list entry; unknown refs fail;
 *   - `BatchMode=yes` + `StrictHostKeyChecking=yes`: an unknown host key or a
 *     password prompt fails closed, never falls back to `accept-new`;
 *   - remote commands are fixed scripts fed on stdin with validated positional
 *     arguments; user input is never interpolated into a shell string;
 *   - the release is uploaded to a private temp directory, every packed item
 *     tree digest is recomputed remotely, and only then atomically renamed into
 *     `releases/<digest>` with `current` switched via `mv -T`;
 *   - device key/cert/config use 0600 temp files and 0700 directories; private
 *     key material never appears in a result, step, log or DTO;
 *   - tmux is system-first (>= 3.2) per the WP05 decision; no `latest` install.
 *
 * The adapter is the only remote executor. It also exposes `recover()`, which
 * lets control verify remote markers/current/process identity after a restart
 * instead of blindly replaying side effects.
 *
 * @module @starhive/control/transport/ssh-adapter
 */
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type {
  DeploymentState,
  DeploymentStep,
  EnvelopeError,
  ToolStatus,
} from '@starhive/contracts'
import { inspectCertificate, issueDeviceCertificate, type PkiPaths } from './pki.js'
import { DeviceHostKeyStore } from './known-hosts.js'
import type {
  SshBootstrapHooks,
  SshBootstrapPort,
  SshBootstrapRecovery,
  SshBootstrapRequest,
  SshBootstrapResult,
} from './ssh-bootstrap.js'
import {
  readToolchainManifest,
  toolchainItem,
  verifyReleaseDirectory,
  type ToolchainManifest,
} from '../artifacts/index.js'

/** One allow-listed deployment target (mirrors devices config, no secrets). */
export interface SshDeployTarget {
  readonly ref: string
  readonly name: string
  readonly host: string
  readonly user: string
  readonly port: number
  /** Persisted auth mode; absent means the legacy key target. */
  readonly authMode?: 'password' | 'key'
  /**
   * Plaintext password for password mode. It exists only for the lifetime of
   * one adapter call and is handed to sshpass through a pipe, never argv/env.
   */
  readonly password?: string
  /** Optional pinned host key fingerprint (`SHA256:...`). */
  readonly hostKeyFingerprint?: string
  readonly identityFile?: string
  readonly knownHostsFile?: string
  /**
   * Dynamic targets resolved from the device registry own their host-key trust
   * (self-managed known_hosts + TOFU). For key mode this also forbids falling
   * back to the interactive user's SSH config or a password prompt.
   */
  readonly managedKnownHosts?: boolean
}

/** Resolution outcome for one operation (the devices resolver is async). */
export type SshTargetResolution =
  | { readonly target: SshDeployTarget }
  | { readonly error: EnvelopeError }

/** Resolve an operation to a target (static allowlist or persisted registry). */
export type SshTargetResolver = (
  request: SshBootstrapRequest,
) => SshTargetResolution | Promise<SshTargetResolution>

export interface SshAdapterLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

export interface SshBootstrapAdapterOptions {
  readonly targets: readonly SshDeployTarget[]
  /** Persisted target resolver; takes precedence over the static allow-list. */
  readonly resolveTarget?: SshTargetResolver
  /** Packed release directory containing `manifest.json`. */
  readonly releaseDirectory: string
  /** Override the manifest read from `releaseDirectory` (tests). */
  readonly manifest?: ToolchainManifest
  /** Control PKI; required for install/rotate-identity. */
  readonly pki?: PkiPaths
  readonly controlUrl: string
  readonly controlSpkiSha256: string
  /** Detection seam: true once control sees the broker's mTLS connection. */
  readonly brokerConnected?: (deviceId: string) => boolean
  readonly sshBinary?: string
  readonly scpBinary?: string
  readonly sshKeygenBinary?: string
  readonly sshKeyscanBinary?: string
  /** sshpass binary for password targets (system package, not npm). */
  readonly sshPassBinary?: string
  readonly knownHostsFile?: string
  readonly identityFile?: string
  /**
   * Self-managed known_hosts for password targets
   * (`<STARHIVE_HOME>/pki/device-hostkeys`).
   */
  readonly deviceKnownHostsFile?: string
  /** Test seam: pre-built TOFU store (defaults to `deviceKnownHostsFile`). */
  readonly hostKeyStore?: DeviceHostKeyStore
  /**
   * Digest written to the remote `identity` marker. A different control
   * registering the same HOME is rejected with INSTALL_SLOT_CONFLICT.
   */
  readonly installOwnerIdentity?: string
  /** Called once a real password-mode handshake verifies the TOFU key. */
  readonly onHostKeyVerified?: (facts: {
    readonly ref: string
    readonly host: string
    readonly port: number
    readonly fingerprint: string
  }) => void
  readonly timeouts?: {
    readonly sshMs?: number
    readonly scpMs?: number
    readonly activateMs?: number
  }
  readonly now?: () => number
  readonly logger?: SshAdapterLogger
}

/** Phases the adapter executes in order (oracle-plan §2.4). */
const PHASE_ORDER = [
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
] as const
type RunPhase = (typeof PHASE_ORDER)[number]

const REMOTE_ROOT_RELATIVE = '.local/share/starhive-broker'
const SAFE_ARG = /^[A-Za-z0-9._/:@+-]+$/
const SAFE_HOME = /^[A-Za-z0-9._/@:+-]+$/
const MAX_OUTPUT = 64 * 1024
// A real locked release is ~1.8 GiB (portable Node + DSH host + CLIs); tree
// verification and the initial scp need more than the fixture-sized bounds.
const DEFAULT_SSH_TIMEOUT_MS = 300_000
const DEFAULT_SCP_TIMEOUT_MS = 1_800_000
const DEFAULT_ACTIVATE_TIMEOUT_MS = 180_000

/** Local failure with a bounded, secret-free result code. */
class AdapterFailure extends Error {
  readonly code: string
  readonly retryable: boolean

  constructor(code: string, message: string, retryable: boolean) {
    super(message)
    this.name = 'AdapterFailure'
    this.code = code
    this.retryable = retryable
  }
}

const PROBE_SCRIPT = `set -eu
umask 077
home=\${HOME:-}
if [ -z "$home" ]; then echo 'error=no_home'; exit 0; fi
os=$(uname -s 2>/dev/null || echo unknown)
arch=$(uname -m 2>/dev/null || echo unknown)
libc=unknown
if command -v ldd >/dev/null 2>&1; then
  if ldd --version 2>&1 | head -n 1 | grep -qi musl; then libc=musl
  elif ldd --version >/dev/null 2>&1; then libc=glibc; fi
fi
avail_kb=$(df -Pk "$home" 2>/dev/null | awk 'NR==2 {print $4}' || true)
node_path=$(command -v node 2>/dev/null || true)
node_version=''
if [ -n "$node_path" ]; then node_version=$("$node_path" --version 2>/dev/null || true); fi
tmux_path=$(command -v tmux 2>/dev/null || true)
tmux_version=''
if [ -n "$tmux_path" ]; then tmux_version=$("$tmux_path" -V 2>/dev/null | cut -d' ' -f2 || true); fi
printf 'os=%s\\n' "$os"
printf 'arch=%s\\n' "$arch"
printf 'libc=%s\\n' "$libc"
printf 'home=%s\\n' "$home"
printf 'avail_kb=%s\\n' "$avail_kb"
printf 'node_path=%s\\n' "$node_path"
printf 'node_version=%s\\n' "$node_version"
printf 'tmux_path=%s\\n' "$tmux_path"
printf 'tmux_version=%s\\n' "$tmux_version"
`

const ENSURE_SCRIPT = `set -eu
umask 077
op=$1
root="$HOME/${REMOTE_ROOT_RELATIVE}"
mkdir -p "$root" "$root/tmp" "$root/releases" "$root/pki" \
  "$root/state" "$root/state/operations" "$root/logs"
chmod 700 "$root" "$root/tmp" "$root/pki" "$root/state" "$root/state/operations"
rm -rf "$root/tmp/$op.release" "$root/tmp/$op.pki"
rm -f "$root/tmp/$op.config.json"
`

const TREE_HASH_SCRIPT = `set -eu
op=$1
install_path=$2
root="$HOME/${REMOTE_ROOT_RELATIVE}"
dir="$root/tmp/$op.release/$install_path"
if [ ! -d "$dir" ]; then echo 'missing=1'; exit 1; fi
cd "$dir"
find . -type f -print | LC_ALL=C sort | while IFS= read -r f; do
  h=$(sha256sum "$f" | cut -d' ' -f1)
  m=$(stat -c '%a' "$f")
  printf '%s\\000%s\\000%s\\n' "$f" "$h" "$m"
done | sha256sum | cut -d' ' -f1
`

const ROLLBACK_VERIFY_SCRIPT = `set -eu
digest=$1
root="$HOME/${REMOTE_ROOT_RELATIVE}"
dir="$root/releases/$digest"
if [ ! -f "$dir/manifest.json" ]; then echo 'manifest_missing=1'; exit 1; fi
if ! grep -q "\\"releaseDigest\\": \\"$digest\\"" "$dir/manifest.json"; then
  echo 'digest_mismatch=1'
  exit 1
fi
echo 'rollback_target=verified'
`

const CHECK_STAGED_MODES_SCRIPT = `set -eu
op=$1
root="$HOME/${REMOTE_ROOT_RELATIVE}"
tmp="$root/tmp/$op"
bad=0
if [ -f "$tmp.pki/device.key" ]; then
  [ "$(stat -c '%a' "$tmp.pki/device.key")" = 600 ] || { echo 'pki_key_mode=bad'; bad=1; }
  [ "$(stat -c '%a' "$tmp.pki/device.crt")" = 644 ] || { echo 'pki_cert_mode=bad'; bad=1; }
fi
if [ -f "$tmp.config.json" ]; then
  [ "$(stat -c '%a' "$tmp.config.json")" = 600 ] || { echo 'config_mode=bad'; bad=1; }
fi
[ "$bad" = 0 ] && echo 'modes=ok'
`

const INSTALL_SCRIPT = `set -eu
umask 077
op=$1
digest=$2
kind=$3
purge=$4
root="$HOME/${REMOTE_ROOT_RELATIVE}"
tmp="$root/tmp/$op.release"
target="$root/releases/$digest"

if [ "$kind" = uninstall ]; then
  if [ "$purge" = 1 ] && [ -f "$root/state/broker.pid" ]; then
    pid=$(cat "$root/state/broker.pid")
    if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
  fi
  if [ -f "$root/state/broker.pid" ]; then
    pid=$(cat "$root/state/broker.pid")
    if kill -0 "$pid" 2>/dev/null; then kill -TERM "$pid" 2>/dev/null || true; fi
    for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
      kill -0 "$pid" 2>/dev/null || break
      sleep 0.25
    done
    kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
  fi
  rm -f "$root/state/broker.pid"
  if command -v systemctl >/dev/null 2>&1; then
    systemctl --user stop starhive-broker.service >/dev/null 2>&1 || true
  fi
  if [ "$purge" = 1 ]; then
    rm -rf "$root"
    echo 'installed=0'
    echo 'purged=1'
    exit 0
  fi
  printf '{"installed":false,"operationId":"%s"}\\n' "$op" > "$root/state/installed.json"
  chmod 600 "$root/state/installed.json"
  echo 'installed=0'
  exit 0
fi

if [ -d "$tmp" ]; then
  if [ -e "$target" ]; then rm -rf "$tmp"; else mv "$tmp" "$target"; fi
fi
if [ ! -d "$target" ]; then echo 'release_missing=1'; exit 4; fi

if [ -f "$root/tmp/$op.config.json" ]; then
  cfg_tmp="$root/.config.json.tmp.$$"
  install -m 600 "$root/tmp/$op.config.json" "$cfg_tmp"
  sync
  mv -f "$cfg_tmp" "$root/config.json"
fi
if [ -d "$root/tmp/$op.pki" ]; then
  key_tmp="$root/pki/.device.key.tmp.$$"
  cert_tmp="$root/pki/.device.crt.tmp.$$"
  ca_tmp="$root/pki/.ca.crt.tmp.$$"
  install -m 644 "$root/tmp/$op.pki/ca.crt" "$ca_tmp"
  install -m 644 "$root/tmp/$op.pki/device.crt" "$cert_tmp"
  install -m 600 "$root/tmp/$op.pki/device.key" "$key_tmp"
  sync
  mv -f "$ca_tmp" "$root/pki/ca.crt"
  mv -f "$cert_tmp" "$root/pki/device.crt"
  mv -f "$key_tmp" "$root/pki/device.key"
  rm -rf "$root/tmp/$op.pki"
  chmod 700 "$root/pki"
fi

if [ -L "$root/current" ]; then
  current=$(readlink "$root/current" || true)
  if [ "$current" != "releases/$digest" ]; then
    printf '%s\\n' "$current" > "$root/state/previous-release"
    chmod 600 "$root/state/previous-release"
  fi
fi
ln -sfn "releases/$digest" "$root/current.next"
mv -Tf "$root/current.next" "$root/current"
printf '{"operationId":"%s","releaseDigest":"%s","phase":"installed"}\\n' "$op" "$digest" \
  > "$root/state/operations/$op.json"
chmod 600 "$root/state/operations/$op.json"
echo 'installed=1'
`

const ACTIVATE_SCRIPT = `set -eu
umask 077
op=$1
kind=$2
root="$HOME/${REMOTE_ROOT_RELATIVE}"
current="$root/current"
if [ "$kind" = uninstall ]; then echo 'launcher=none'; exit 0; fi
if [ ! -x "$current/runtime/launcher/run.sh" ]; then echo 'launcher_missing=1'; exit 5; fi

stop_pid() {
  if [ -f "$root/state/broker.pid" ]; then
    pid=$(cat "$root/state/broker.pid")
    if kill -0 "$pid" 2>/dev/null; then
      kill -TERM "$pid" 2>/dev/null || true
      for i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
        kill -0 "$pid" 2>/dev/null || break
        sleep 0.25
      done
      kill -0 "$pid" 2>/dev/null && kill -KILL "$pid" 2>/dev/null || true
    fi
  fi
  rm -f "$root/state/broker.pid"
}

if command -v systemctl >/dev/null 2>&1 && \
   systemctl --user show-environment >/dev/null 2>&1; then
  mkdir -p "$HOME/.config/systemd/user"
  install -m 644 "$current/runtime/launcher/starhive-broker.service" \
    "$HOME/.config/systemd/user/starhive-broker.service"
  if systemctl --user daemon-reload >/dev/null 2>&1 && \
     systemctl --user enable starhive-broker.service >/dev/null 2>&1 && \
     systemctl --user restart starhive-broker.service >/dev/null 2>&1; then
    persistent=0
    if command -v loginctl >/dev/null 2>&1; then
      linger=$(loginctl show-user "$USER" -p Linger 2>/dev/null | cut -d= -f2 || true)
      [ "$linger" = yes ] && persistent=1
    fi
    printf '{"operationId":"%s","launcher":"systemd-user","rebootPersistent":%s}\\n' \
      "$op" "$([ "$persistent" = 1 ] && echo true || echo false)" \
      > "$root/state/installed.json"
    chmod 600 "$root/state/installed.json"
    echo 'launcher=systemd'
    echo "reboot_persistent=$persistent"
    exit 0
  fi
fi

stop_pid
if command -v systemctl >/dev/null 2>&1; then
  systemctl --user disable starhive-broker.service >/dev/null 2>&1 || true
fi
nohup "$current/runtime/launcher/run.sh" >> "$root/logs/broker.log" 2>&1 &
pid=$!
printf '%s\\n' "$pid" > "$root/state/broker.pid"
chmod 600 "$root/state/broker.pid"
i=0
while [ "$i" -lt 40 ]; do
  if ! kill -0 "$pid" 2>/dev/null; then
    echo 'launcher_exited=1'
    exit 6
  fi
  sleep 0.125
  i=$((i + 1))
done
printf '{"operationId":"%s","launcher":"nohup","rebootPersistent":false}\\n' "$op" \
  > "$root/state/installed.json"
chmod 600 "$root/state/installed.json"
echo 'launcher=nohup'
echo 'reboot_persistent=0'
echo "pid=$pid"
`

const STATE_SCRIPT = `set -eu
op=$1
digest=$2
root="$HOME/${REMOTE_ROOT_RELATIVE}"
root_exists=0
if [ -d "$root" ]; then root_exists=1; fi
current=''
if [ -L "$root/current" ]; then current=$(readlink "$root/current" || true); fi
previous=''
if [ -f "$root/state/previous-release" ]; then previous=$(cat "$root/state/previous-release" || true); fi
pid=''
pid_alive=0
if [ -f "$root/state/broker.pid" ]; then
  pid=$(cat "$root/state/broker.pid" || true)
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then pid_alive=1; fi
fi
marker=''
if [ -f "$root/state/operations/$op.json" ]; then marker=$(cat "$root/state/operations/$op.json" || true); fi
installed=''
if [ -f "$root/state/installed.json" ]; then installed=$(cat "$root/state/installed.json" || true); fi
release_exists=0
if [ -n "$digest" ] && [ -d "$root/releases/$digest" ]; then release_exists=1; fi
tmp_exists=0
if [ -d "$root/tmp/$op.release" ]; then tmp_exists=1; fi
printf 'root_exists=%s\\n' "$root_exists"
printf 'current=%s\\n' "$current"
printf 'previous=%s\\n' "$previous"
printf 'pid=%s\\n' "$pid"
printf 'pid_alive=%s\\n' "$pid_alive"
printf 'release_exists=%s\\n' "$release_exists"
printf 'tmp_exists=%s\\n' "$tmp_exists"
printf 'marker=%s\\n' "$marker"
printf 'installed=%s\\n' "$installed"
`

const IDENTITY_SCRIPT = `set -eu
umask 077
expected=$1
claim=$2
root="$HOME/${REMOTE_ROOT_RELATIVE}"
identity="$root/identity"
if [ -f "$identity" ]; then
  actual=$(cat "$identity" 2>/dev/null || true)
  if [ "$actual" != "$expected" ]; then echo 'slot=mismatch'; exit 0; fi
  echo 'slot=owned'
  exit 0
fi
if [ ! -d "$root" ] && [ "$claim" != 1 ]; then echo 'slot=absent'; exit 0; fi
mkdir -p "$root"
tmp="$identity.tmp.$$"
printf '%s\\n' "$expected" > "$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$identity"
echo 'slot=claimed'
`

const TOOLS_SCRIPT = `set -eu
root="$1"
cd "$root"
if [ -x runtime/claude/claude ]; then
  v=$(runtime/claude/claude --version 2>/dev/null | head -n 1 || true)
  v=$(printf '%s' "$v" | sed -n 's/.*\\([0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p')
  out=$(runtime/claude/claude auth status --json 2>/dev/null || true)
  a=unknown
  if printf '%s' "$out" | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*true'; then a=configured
  elif printf '%s' "$out" | grep -q '"loggedIn"[[:space:]]*:[[:space:]]*false'; then a=login_required; fi
  printf 'tool=claude version=%s auth=%s\\n' "\${v:-unknown}" "$a"
fi
if [ -f runtime/codex/bin/codex.js ] && [ -x runtime/node/node ]; then
  v=$(runtime/node/node runtime/codex/bin/codex.js --version 2>/dev/null | head -n 1 || true)
  v=$(printf '%s' "$v" | sed -n 's/.*\\([0-9][0-9]*\\.[0-9][0-9]*\\.[0-9][0-9]*\\).*/\\1/p')
  out=$(runtime/node/node runtime/codex/bin/codex.js login status 2>/dev/null | head -n 1 || true)
  a=unknown
  case "$out" in
    *"Logged in"*) a=configured ;;
    *"not logged in"*|*"Not logged in"*) a=login_required ;;
  esac
  printf 'tool=codex version=%s auth=%s\\n' "\${v:-unknown}" "$a"
fi
`

interface CommandOutcome {
  readonly code: number
  readonly stdout: string
  readonly stderr: string
}

interface ProbeFacts {
  readonly os: string
  readonly arch: string
  readonly libc: string
  readonly home: string
  readonly availableKb?: number
  readonly nodePath?: string
  readonly nodeVersion?: string
  readonly tmuxPath?: string
  readonly tmuxVersion?: string
}

function parseLines(output: string): Record<string, string> {
  const values: Record<string, string> = {}
  for (const line of output.split('\n')) {
    const at = line.indexOf('=')
    if (at <= 0) continue
    values[line.slice(0, at)] = line.slice(at + 1)
  }
  return values
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function normalizeArch(value: string): string {
  switch (value) {
    case 'x86_64':
    case 'amd64':
      return 'x64'
    case 'aarch64':
    case 'arm64':
      return 'arm64'
    case 'armv7l':
    case 'armv6l':
      return 'arm'
    default:
      return value
  }
}

function versionAtLeast(actual: string, minimum: string): boolean {  const a = actual.split('.').map((part) => Number.parseInt(part, 10))
  const b = minimum.split('.').map((part) => Number.parseInt(part, 10))
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const left = a[index] ?? 0
    const right = b[index] ?? 0
    if (!Number.isFinite(left) || !Number.isFinite(right)) return false
    if (left !== right) return left > right
  }
  return true
}

function errorOf(code: string, message: string, retryable: boolean): EnvelopeError {
  return { code, message, retryable }
}

/**
 * SSH/SCP executor for one allow-listed target.
 *
 * Tests replace the binaries with a disposable shim; production uses the
 * system OpenSSH client. No shell is ever spawned locally with a command
 * string: `spawn(binary, args)` is used throughout.
 */
export class SystemSshBootstrap implements SshBootstrapPort {
  readonly #options: SshBootstrapAdapterOptions
  readonly #targets = new Map<string, SshDeployTarget>()
  readonly #hostKeyFingerprints = new Map<string, string>()
  readonly #verifiedRefs = new Set<string>()
  readonly #manifest: ToolchainManifest
  readonly #now: () => number
  #hostKeys: DeviceHostKeyStore | undefined

  constructor(options: SshBootstrapAdapterOptions) {
    this.#options = options
    for (const target of options.targets) this.#targets.set(target.ref, target)
    this.#manifest =
      options.manifest ?? readToolchainManifest(options.releaseDirectory)
    this.#now = options.now ?? Date.now
  }

  get manifest(): ToolchainManifest {
    return this.#manifest
  }

  // -------------------------------------------------------------------------
  // run
  // -------------------------------------------------------------------------

  async run(
    request: SshBootstrapRequest,
    hooks: SshBootstrapHooks,
  ): Promise<SshBootstrapResult> {
    const steps: DeploymentStep[] = []
    let releaseDigest = request.releaseDigest
    try {
      const target = await this.#target(request)
      const requestedIndex =
        request.resumeFrom === undefined
          ? 0
          : PHASE_ORDER.indexOf(request.resumeFrom as RunPhase)
      const from = requestedIndex < 0 ? 0 : requestedIndex
      // A resumed operation re-probes for facts but must not drive the durable
      // state machine backwards (e.g. installing → probing).
      const facts =
        from > 0
          ? await this.#probe(target, request)
          : await this.#executePhase('probing', hooks, steps, async () => {
              return this.#probe(target, request)
            })
      await this.#verifyInstallSlot(target, facts, request.kind)
      this.#markHostKeyVerified(target, facts)
      if (releaseDigest === undefined && request.kind !== 'uninstall') {
        releaseDigest = this.#manifest.releaseDigest
      }

      const remoteRoot = join(facts.home, REMOTE_ROOT_RELATIVE)

      let launcher: { launcher: string; rebootPersistent: boolean } | undefined
      let identity:
        | { spkiSha256?: string; serial?: string; notAfter?: string }
        | undefined

      if (from <= 1) {
        identity = await this.#executePhase('staging', hooks, steps, async () => {
          return this.#stage(target, facts, request, releaseDigest)
        })
      }
      if (from <= 2) {
        await this.#executePhase('verifying', hooks, steps, async () => {
          await this.#verify(target, request, releaseDigest)
        })
      }
      if (from <= 3) {
        await this.#executePhase('installing', hooks, steps, async () => {
          await this.#install(target, request, releaseDigest)
        })
      }
      if (from <= 4) {
        launcher = await this.#executePhase('activating', hooks, steps, async () => {
          return this.#activate(target, request, releaseDigest)
        })
      }
      void remoteRoot

      // A resumed install skipped staging, so read the public certificate that
      // the previous attempt already installed (never the private key).
      if (
        identity === undefined &&
        (request.kind === 'install' || request.kind === 'rotate-identity')
      ) {
        identity = await this.#remoteIdentity(target, facts)
      }

      const tools =
        request.kind === 'uninstall'
          ? undefined
          : await this.#probeTools(target, facts)
      const connected =
        request.kind !== 'uninstall' &&
        (this.#options.brokerConnected?.(request.deviceId) === true)

      return {
        state:
          request.kind === 'uninstall'
            ? 'succeeded'
            : connected
              ? 'succeeded'
              : 'awaiting_connection',
        ...(releaseDigest === undefined ? {} : { releaseDigest }),
        ...(identity?.spkiSha256 === undefined
          ? {}
          : {
              spkiSha256: identity.spkiSha256,
              ...(identity.serial === undefined ? {} : { serial: identity.serial }),
              ...(identity.notAfter === undefined ? {} : { notAfter: identity.notAfter }),
            }),
        remoteHome: facts.home,
        allowedRoots: [facts.home],
        steps,
        ...(tools === undefined ? {} : { tools }),
        ...(launcher === undefined
          ? {}
          : { rebootPersistent: launcher.rebootPersistent }),
      }
    } catch (error) {
      if (error instanceof AdapterFailure) {
        return {
          state: 'failed',
          ...(releaseDigest === undefined ? {} : { releaseDigest }),
          steps,
          error: errorOf(error.code, error.message, error.retryable),
        }
      }
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // recovery
  // -------------------------------------------------------------------------

  async recover(request: SshBootstrapRequest): Promise<SshBootstrapRecovery> {
    let target: SshDeployTarget
    let facts: ProbeFacts
    try {
      target = await this.#target(request)
      facts = await this.#probe(target, request)
      await this.#verifyInstallSlot(target, facts, request.kind)
      this.#markHostKeyVerified(target, facts)
    } catch (error) {
      return {
        status: 'unverified',
        ...(error instanceof AdapterFailure ? { code: error.code } : {}),
        message: 'SSH could not verify the remote state; the operation stays active',
      }
    }

    const digest =
      request.kind === 'uninstall'
        ? // OpenSSH joins argv with spaces, so an empty digest argument would
          // disappear and `digest=$2` would trip `set -u`. Uninstall never reads
          // release_exists, so a non-empty sentinel is safe.
          '-'
        : (request.releaseDigest ?? this.#manifest.releaseDigest)
    try {
      const outcome = await this.#remote(
        target,
        ['sh', '-s', '--', request.operationId, digest],
        STATE_SCRIPT,
        this.#timeouts().sshMs,
      )
      if (outcome.code !== 0) {
        return {
          status: 'unverified',
          code: 'REMOTE_STATE_UNREADABLE',
          message: 'remote state probe failed; the operation stays active',
        }
      }
      const state = parseLines(outcome.stdout)
      const marker = state.marker ?? ''
      if (marker.length > 0) {
        let parsed: Record<string, unknown>
        try {
          parsed = JSON.parse(marker) as Record<string, unknown>
        } catch {
          return {
            status: 'inconsistent',
            code: 'INCONSISTENT_REMOTE_STATE',
            message: 'the remote operation marker is unreadable',
          }
        }
        if (
          typeof parsed.releaseDigest === 'string' &&
          request.releaseDigest !== undefined &&
          request.releaseDigest !== '' &&
          parsed.releaseDigest !== request.releaseDigest
        ) {
          return {
            status: 'inconsistent',
            code: 'INCONSISTENT_REMOTE_STATE',
            message: 'the remote marker names a different release digest',
          }
        }
        if (
          typeof parsed.releaseDigest === 'string' &&
          request.releaseDigest === undefined &&
          parsed.releaseDigest !== this.#manifest.releaseDigest &&
          request.kind !== 'uninstall'
        ) {
          return {
            status: 'inconsistent',
            code: 'INCONSISTENT_REMOTE_STATE',
            message: 'the remote marker names a different release digest',
          }
        }
      }

      if (request.kind === 'uninstall') {
        if (state.root_exists === '0') {
          return { status: 'completed', message: 'the remote install root is gone (purged)' }
        }
        const installed = state.installed ?? ''
        if (installed.includes('"installed":false')) {
          return { status: 'completed', message: 'remote uninstall marker verified' }
        }
        return {
          status: 'resumable',
          phase: 'activating',
          message: 'remote uninstall did not finish; finishing without purge',
        }
      }

      const expectedLink = `releases/${digest}`
      const releaseExists = state.release_exists === '1'
      const currentIsTarget = state.current === expectedLink
      const identity = await this.#remoteIdentity(target, facts)
      if (currentIsTarget && state.pid_alive === '1') {
        return {
          status: 'completed',
          releaseDigest: digest,
          ...identity,
          message: 'current release and broker process verified',
        }
      }
      if (currentIsTarget) {
        return {
          status: 'resumable',
          phase: 'activating',
          releaseDigest: digest,
          message: 'current is switched but the broker process is not running',
        }
      }
      if (releaseExists) {
        return {
          status: 'resumable',
          phase: 'installing',
          releaseDigest: digest,
          message: 'release is present but current was not switched',
        }
      }
      if (state.tmp_exists === '1') {
        return {
          status: 'resumable',
          phase: 'verifying',
          releaseDigest: digest,
          message: 'staged release found; verifying and installing it',
        }
      }
      return {
        status: 'resumable',
        message: marker.length > 0 ? 'staging found; re-uploading the release' : 'no side effect found; restarting from the recorded phase',
      }
    } catch (error) {
      return {
        status: 'unverified',
        ...(error instanceof AdapterFailure ? { code: error.code } : {}),
        message: 'remote state could not be verified; the operation stays active',
      }
    }
  }

  // -------------------------------------------------------------------------
  // phases
  // -------------------------------------------------------------------------

  async #executePhase<T>(
    phase: RunPhase,
    hooks: SshBootstrapHooks,
    steps: DeploymentStep[],
    fn: () => Promise<T>,
  ): Promise<T> {
    hooks.phase(phase)
    const startedAt = new Date(this.#now()).toISOString()
    try {
      const value = await fn()
      steps.push({
        name: phase,
        state: 'succeeded',
        startedAt,
        finishedAt: new Date(this.#now()).toISOString(),
      })
      return value
    } catch (error) {
      if (error instanceof AdapterFailure) {
        steps.push({
          name: phase,
          state: 'failed',
          startedAt,
          finishedAt: new Date(this.#now()).toISOString(),
          code: error.code,
        })
      }
      throw error
    }
  }

  async #probe(target: SshDeployTarget, request: SshBootstrapRequest): Promise<ProbeFacts> {
    await this.#verifyPinnedHostKey(target)
    const outcome = await this.#remote(
      target,
      ['sh', '-s', '--'],
      PROBE_SCRIPT,
      this.#timeouts().sshMs,
    )
    if (outcome.code !== 0) throw this.#sshFailure(outcome, this.#isPassword(target), this.#isManagedKey(target))
    const values = parseLines(outcome.stdout)
    const home = values.home ?? ''
    if (home.length === 0) {
      throw new AdapterFailure('SSH_UNREACHABLE', 'the target did not report a home directory', true)
    }
    if (!SAFE_HOME.test(home)) {
      throw new AdapterFailure(
        'UNSAFE_REMOTE_HOME',
        'the remote home contains characters the fixed installer does not accept',
        false,
      )
    }
    if (values.os !== 'Linux') {
      throw new AdapterFailure(
        'TOOLCHAIN_UNAVAILABLE',
        'only Linux deployment targets are supported',
        false,
      )
    }
    if (normalizeArch(values.arch ?? '') !== this.#manifest.target.arch) {
      throw new AdapterFailure(
        'TOOLCHAIN_UNAVAILABLE',
        'the target architecture does not match the packed release',
        false,
      )
    }
    if (values.libc === 'musl') {
      throw new AdapterFailure(
        'TOOLCHAIN_UNAVAILABLE',
        'the portable Node build requires glibc',
        false,
      )
    }
    if (
      request.kind !== 'uninstall' &&
      (values.tmux_path === undefined || values.tmux_path.length === 0)
    ) {
      throw new AdapterFailure(
        'TOOLCHAIN_UNAVAILABLE',
        'the target has no system tmux (isolated tmux is not part of this release)',
        false,
      )
    }
    if (
      request.kind !== 'uninstall' &&
      !versionAtLeast(values.tmux_version ?? '0', this.#manifest.target.tmuxMinVersion)
    ) {
      throw new AdapterFailure(
        'TOOLCHAIN_UNAVAILABLE',
        `the target tmux is older than ${this.#manifest.target.tmuxMinVersion}`,
        false,
      )
    }
    const requiredBytes = this.#manifest.items.reduce(
      (sum, item) => sum + (item.size ?? 0),
      0,
    )
    const availableKb =
      values.avail_kb === undefined || values.avail_kb === ''
        ? undefined
        : Number.parseInt(values.avail_kb, 10)
    if (
      availableKb !== undefined &&
      Number.isFinite(availableKb) &&
      availableKb < Math.ceil(requiredBytes / 1024) + 65_536
    ) {
      throw new AdapterFailure(
        'INSUFFICIENT_SPACE',
        'the target does not have enough free space for the release',
        false,
      )
    }
    return {
      os: values.os ?? 'unknown',
      arch: normalizeArch(values.arch ?? 'unknown'),
      libc: values.libc ?? 'unknown',
      home,
      ...(availableKb === undefined || !Number.isFinite(availableKb)
        ? {}
        : { availableKb }),
      ...(values.node_path === undefined || values.node_path.length === 0
        ? {}
        : { nodePath: values.node_path }),
      ...(values.node_version === undefined || values.node_version.length === 0
        ? {}
        : { nodeVersion: values.node_version }),
      ...(values.tmux_path === undefined || values.tmux_path.length === 0
        ? {}
        : { tmuxPath: values.tmux_path }),
      ...(values.tmux_version === undefined || values.tmux_version.length === 0
        ? {}
        : { tmuxVersion: values.tmux_version }),
    }
  }

  async #stage(
    target: SshDeployTarget,
    facts: ProbeFacts,
    request: SshBootstrapRequest,
    releaseDigest: string | undefined,
  ): Promise<{ spkiSha256?: string; serial?: string; notAfter?: string } | undefined> {
    const remoteRoot = join(facts.home, REMOTE_ROOT_RELATIVE)
    await this.#runRemoteScript(
      target,
      ENSURE_SCRIPT,
      [request.operationId],
      this.#timeouts().sshMs,
    )

    let identity: { spkiSha256: string; serial: string; notAfter: string } | undefined
    const temp = this.#localTemp()
    try {
      if (request.kind !== 'uninstall' && request.kind !== 'rollback') {
        // Identity: issue into a private temp dir, chmod 600, upload over the
        // verified SSH channel, then remove the local copy.
        if (request.kind === 'install' || request.kind === 'rotate-identity') {
          if (this.#options.pki === undefined) {
            throw new AdapterFailure(
              'IDENTITY_ISSUE_FAILED',
              'control PKI is not configured for device identity issuance',
              false,
            )
          }
          if (request.enrollmentId === undefined) {
            throw new AdapterFailure(
              'IDENTITY_ISSUE_FAILED',
              'the enrollment has no identity record to sign',
              false,
            )
          }
          const pkiDir = join(temp, 'pki')
          mkdirSync(pkiDir, { recursive: true, mode: 0o700 })
          let issued
          try {
            issued = issueDeviceCertificate({
              pki: this.#options.pki,
              deviceId: request.deviceId,
              enrollmentId: request.enrollmentId,
              directory: pkiDir,
              name: 'device',
            })
          } catch (error) {
            throw new AdapterFailure(
              'IDENTITY_ISSUE_FAILED',
              error instanceof Error ? error.message : 'device certificate issuance failed',
              false,
            )
          }
          chmodSync(issued.keyPath, 0o600)
          chmodSync(issued.certPath, 0o644)
          identity = {
            spkiSha256: issued.identity.spkiSha256,
            serial: issued.identity.serial,
            notAfter: issued.identity.notAfter,
          }
          copyFileSync(this.#options.pki.caCertPath, join(pkiDir, 'ca.crt'))
          chmodSync(join(pkiDir, 'ca.crt'), 0o644)
          await this.#scp(target, pkiDir, `${remoteRoot}/tmp/${request.operationId}.pki`)
        }

        await this.#scp(
          target,
          this.#options.releaseDirectory,
          `${remoteRoot}/tmp/${request.operationId}.release`,
        )

        const config = {
          deviceId: request.deviceId,
          enrollmentId: request.enrollmentId ?? null,
          releaseDigest: releaseDigest ?? this.#manifest.releaseDigest,
          controlUrl: this.#options.controlUrl,
          controlSpkiSha256: this.#options.controlSpkiSha256,
          releaseRoot: remoteRoot,
          // Workspace roots and managed CLI HOME bind to the remote login home,
          // never to the broker state directory (oracle-plan §2.7).
          userHome: facts.home,
          stateHome: join(remoteRoot, 'state'),
          databasePath: join(remoteRoot, 'state', 'node.db'),
          tmuxSocket: 'starhive',
        }
        const configTmp = join(temp, 'config.json')
        writeFileSync(configTmp, JSON.stringify(config, null, 2), { mode: 0o600 })
        chmodSync(configTmp, 0o600)
        await this.#scp(target, configTmp, `${remoteRoot}/tmp/${request.operationId}.config.json`)
      }

      if (request.kind === 'rollback') {
        if (releaseDigest === undefined) {
          throw new AdapterFailure(
            'ROLLBACK_INCOMPATIBLE',
            'the rollback target release digest is missing',
            false,
          )
        }
        if (!this.#manifest.compatibleUpTo.includes(releaseDigest)) {
          throw new AdapterFailure(
            'ROLLBACK_INCOMPATIBLE',
            'the requested release is not declared compatible with the current release',
            false,
          )
        }
      }

      const marker = {
        operationId: request.operationId,
        deviceId: request.deviceId,
        kind: request.kind,
        requestKey: request.requestKey,
        releaseDigest: releaseDigest ?? null,
        phase: 'staged',
        at: new Date(this.#now()).toISOString(),
      }
      const markerTmp = join(temp, 'operation.json')
      writeFileSync(markerTmp, JSON.stringify(marker), { mode: 0o600 })
      await this.#scp(
        target,
        markerTmp,
        `${remoteRoot}/state/operations/${request.operationId}.json`,
      )
      return identity
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  async #verify(
    target: SshDeployTarget,
    request: SshBootstrapRequest,
    releaseDigest: string | undefined,
  ): Promise<void> {
    if (request.kind === 'uninstall') return
    if (request.kind === 'rollback') {
      if (releaseDigest === undefined) {
        throw new AdapterFailure('ROLLBACK_INCOMPATIBLE', 'rollback digest missing', false)
      }
      if (!this.#manifest.compatibleUpTo.includes(releaseDigest)) {
        throw new AdapterFailure(
          'ROLLBACK_INCOMPATIBLE',
          'the requested release is not declared compatible with the current release',
          false,
        )
      }
      const probe = await this.#remote(
        target,
        ['sh', '-s', '--', releaseDigest],
        ROLLBACK_VERIFY_SCRIPT,
        this.#timeouts().sshMs,
      )
      if (probe.code !== 0 || !probe.stdout.includes('rollback_target=verified')) {
        throw new AdapterFailure(
          'ROLLBACK_INCOMPATIBLE',
          'the retained release manifest is missing or names a different digest',
          false,
        )
      }
      return
    }

    // Local integrity first: never upload a release that disagrees with its
    // manifest. This catches a truncated/mutated build before any remote act.
    const localMismatch = verifyReleaseDirectory(
      this.#options.releaseDirectory,
      this.#manifest,
    )
    if (localMismatch.length > 0) {
      throw new AdapterFailure(
        'RELEASE_DIGEST_MISMATCH',
        'the local release does not match its manifest',
        false,
      )
    }

    for (const item of this.#manifest.items) {
      if (item.kind === 'system' || item.installPath === undefined) continue
      if (!SAFE_ARG.test(item.installPath)) {
        throw new AdapterFailure(
          'RELEASE_DIGEST_MISMATCH',
          'the release manifest contains an unsafe install path',
          false,
        )
      }
      const outcome = await this.#remote(
        target,
        ['sh', '-s', '--', request.operationId, item.installPath],
        TREE_HASH_SCRIPT,
        this.#timeouts().sshMs,
      )
      if (outcome.code !== 0) {
        throw new AdapterFailure(
          'RELEASE_VERIFY_FAILED',
          'the staged release could not be verified remotely',
          false,
        )
      }
      const remoteDigest = outcome.stdout.trim().split('\n').pop() ?? ''
      if (remoteDigest !== item.sha256) {
        throw new AdapterFailure(
          'RELEASE_DIGEST_MISMATCH',
          'a staged release item does not match its manifest digest',
          false,
        )
      }
    }

    if (request.kind === 'install' || request.kind === 'rotate-identity') {
      const modes = await this.#remote(
        target,
        ['sh', '-s', '--', request.operationId],
        CHECK_STAGED_MODES_SCRIPT,
        this.#timeouts().sshMs,
      )
      if (modes.code !== 0 || !modes.stdout.includes('modes=ok')) {
        throw new AdapterFailure(
          'RELEASE_VERIFY_FAILED',
          `staged key or config permissions are not 0600/0644 (remote code ${modes.code})`,
          false,
        )
      }
    }
  }

  async #install(
    target: SshDeployTarget,
    request: SshBootstrapRequest,
    releaseDigest: string | undefined,
  ): Promise<void> {
    const digest = releaseDigest ?? this.#manifest.releaseDigest
    const outcome = await this.#remote(
      target,
      [
        'sh',
        '-s',
        '--',
        request.operationId,
        digest,
        request.kind,
        request.purge === true ? '1' : '0',
      ],
      INSTALL_SCRIPT,
      this.#timeouts().sshMs,
    )
    if (outcome.code !== 0) {
      const code =
        outcome.stdout.includes('release_missing=1') || request.kind === 'rollback'
          ? 'ROLLBACK_INCOMPATIBLE'
          : 'RELEASE_INSTALL_FAILED'
      throw new AdapterFailure(code, 'the remote installer rejected the release', false)
    }
  }

  async #activate(
    target: SshDeployTarget,
    request: SshBootstrapRequest,
    releaseDigest: string | undefined,
  ): Promise<{ launcher: string; rebootPersistent: boolean }> {
    void releaseDigest
    const outcome = await this.#remote(
      target,
      ['sh', '-s', '--', request.operationId, request.kind],
      ACTIVATE_SCRIPT,
      this.#timeouts().activateMs,
    )
    if (outcome.code !== 0) {
      const code =
        outcome.stdout.includes('launcher_missing=1')
          ? 'RELEASE_INSTALL_FAILED'
          : 'BROKER_ACTIVATION_FAILED'
      throw new AdapterFailure(code, 'the broker launcher did not stay running', true)
    }
    const values = parseLines(outcome.stdout)
    if (request.kind === 'uninstall') {
      return { launcher: 'none', rebootPersistent: false }
    }
    if (values.launcher !== 'systemd' && values.launcher !== 'nohup') {
      throw new AdapterFailure(
        'BROKER_ACTIVATION_FAILED',
        'the launcher reported no activation mode',
        true,
      )
    }
    return {
      launcher: values.launcher,
      rebootPersistent: values.reboot_persistent === '1',
    }
  }

  async #probeTools(target: SshDeployTarget, facts: ProbeFacts): Promise<ToolStatus[]> {
    const checkedAt = new Date(this.#now()).toISOString()
    const fallback: ToolStatus[] = [
      { kind: 'claude', installed: false, authState: 'unknown', modelConnectivity: 'untested', checkedAt },
      { kind: 'codex', installed: false, authState: 'unknown', modelConnectivity: 'untested', checkedAt },
    ]
    try {
      const outcome = await this.#remote(
        target,
        ['sh', '-s', '--', join(facts.home, REMOTE_ROOT_RELATIVE, 'current')],
        TOOLS_SCRIPT,
        this.#timeouts().sshMs,
      )
      if (outcome.code !== 0) return fallback
      const tools: ToolStatus[] = []
      for (const line of outcome.stdout.split('\n')) {
        const match = /^tool=(claude|codex) version=(\S+) auth=(\S+)$/.exec(line.trim())
        if (match === null) continue
        tools.push({
          kind: match[1] as 'claude' | 'codex',
          version: match[2] === 'unknown' ? undefined : match[2],
          installed: true,
          authState:
            match[3] === 'configured' || match[3] === 'login_required'
              ? match[3]
              : 'unknown',
          modelConnectivity: 'untested',
          checkedAt,
        })
      }
      if (tools.length === 0) return fallback
      return tools
    } catch {
      return fallback
    }
  }

  // -------------------------------------------------------------------------
  // remote execution
  // -------------------------------------------------------------------------

  #target(request: SshBootstrapRequest): Promise<SshDeployTarget> {
    return this.#resolveTarget(request)
  }

  async #resolveTarget(request: SshBootstrapRequest): Promise<SshDeployTarget> {
    const resolver = this.#options.resolveTarget
    if (resolver !== undefined) {
      let resolution: SshTargetResolution
      try {
        resolution = await resolver(request)
      } catch {
        throw new AdapterFailure(
          'SSH_TARGET_UNKNOWN',
          'the persisted SSH target could not be resolved',
          false,
        )
      }
      if ('error' in resolution) {
        throw new AdapterFailure(
          resolution.error.code,
          resolution.error.message,
          resolution.error.retryable,
        )
      }
      return this.#prepareTarget(resolution.target)
    }
    if (request.sshTargetRef === undefined) {
      throw new AdapterFailure(
        'SSH_TARGET_UNKNOWN',
        'the operation has no SSH target reference',
        false,
      )
    }
    const target = this.#targets.get(request.sshTargetRef)
    if (target === undefined) {
      throw new AdapterFailure(
        'SSH_TARGET_UNKNOWN',
        'the SSH target is not in the deployment allow-list',
        false,
      )
    }
    return this.#prepareTarget(target)
  }

  /**
   * TOFU before any credential is used: compare the scanned key set with the
   * self-managed known_hosts file. A changed key fails with HOST_KEY_CHANGED
   * here, i.e. before sshpass (password mode) or the key handshake starts.
   *
   * Dynamic key targets use the same TOFU store: `ssh-keyscan` needs no
   * authentication, so first contact can be registered before the key
   * handshake proves it.
   */
  async #prepareTarget(target: SshDeployTarget): Promise<SshDeployTarget> {
    if (this.#isPassword(target)) {
      if (target.password === undefined) {
        throw new AdapterFailure(
          'CREDENTIAL_REQUIRED',
          'no SSH password is stored for this device; call devices/credentials/set',
          false,
        )
      }
    } else if (target.managedKnownHosts !== true) {
      return target
    }
    const store = this.#hostKeyStore()
    if (store === undefined) {
      throw new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'managed SSH targets require a self-managed known_hosts file',
        false,
      )
    }
    let registration
    try {
      registration = await store.register(target.host, target.port)
    } catch {
      throw new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'the target host key could not be scanned',
        true,
      )
    }
    if (registration.status === 'changed') {
      throw new AdapterFailure(
        'HOST_KEY_CHANGED',
        this.#isPassword(target)
          ? 'the target host key changed since it was first registered; refusing to send the password'
          : 'the target host key changed since it was first registered; refusing to connect',
        false,
      )
    }
    if (registration.fingerprint !== undefined) {
      this.#hostKeyFingerprints.set(target.ref, registration.fingerprint)
    }
    return target
  }

  #hostKeyStore(): DeviceHostKeyStore | undefined {
    if (this.#hostKeys !== undefined) return this.#hostKeys
    const file = this.#options.deviceKnownHostsFile
    if (file === undefined) return undefined
    this.#hostKeys = new DeviceHostKeyStore({
      file,
      ...(this.#options.sshKeyscanBinary === undefined
        ? {}
        : { sshKeyscanBinary: this.#options.sshKeyscanBinary }),
    })
    return this.#hostKeys
  }

  /** A real handshake succeeded; make the TOFU fingerprint displayable. */
  #markHostKeyVerified(target: SshDeployTarget, _facts: ProbeFacts): void {
    if (!this.#isPassword(target) && target.managedKnownHosts !== true) return
    if (this.#options.onHostKeyVerified === undefined) return
    const fingerprint = this.#hostKeyFingerprints.get(target.ref)
    if (fingerprint === undefined) return
    if (this.#verifiedRefs.has(target.ref)) return
    this.#verifiedRefs.add(target.ref)
    this.#options.onHostKeyVerified({
      ref: target.ref,
      host: target.host,
      port: target.port,
      fingerprint,
    })
  }

  /** Refuse to install over a HOME that another control already claimed. */
  async #verifyInstallSlot(
    target: SshDeployTarget,
    facts: ProbeFacts,
    kind: SshBootstrapRequest['kind'],
  ): Promise<void> {
    const expected = this.#options.installOwnerIdentity
    if (expected === undefined) return
    const claim = kind === 'uninstall' ? '0' : '1'
    const outcome = await this.#remote(
      target,
      ['sh', '-s', '--', expected, claim],
      IDENTITY_SCRIPT,
      this.#timeouts().sshMs,
    )
    if (outcome.code !== 0) {
      throw new AdapterFailure(
        'SSH_UNREACHABLE',
        'the remote install-slot marker could not be checked',
        true,
      )
    }
    const slot = parseLines(outcome.stdout).slot
    if (slot === 'mismatch') {
      throw new AdapterFailure(
        'INSTALL_SLOT_CONFLICT',
        'this remote HOME is already registered to a different control instance',
        false,
      )
    }
    void facts
  }

  #isPassword(target: SshDeployTarget): boolean {
    return (target.authMode ?? 'key') === 'password'
  }

  /** Dynamic key targets: no user config, no password prompt, own trust. */
  #isManagedKey(target: SshDeployTarget): boolean {
    return !this.#isPassword(target) && target.managedKnownHosts === true
  }

  /**
   * Key-mode options for a dynamic target.
   *
   * `-F /dev/null` ignores the interactive user's `~/.ssh/config`, so the
   * identity is exactly the SSH default (agent + `~/.ssh/id_*`). Password and
   * keyboard-interactive auth are disabled: an unconfigured target fails fast
   * with SSH_AUTH_FAILED instead of hanging on a prompt. Host-key trust lives
   * only in control's self-managed known_hosts file (TOFU).
   */
  #managedKeyConnectionArgs(target: SshDeployTarget): string[] {
    const knownHosts = target.knownHostsFile ?? this.#hostKeyStore()?.file
    const args = [
      '-F',
      '/dev/null',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'BatchMode=yes',
      '-o',
      'PasswordAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
    ]
    if (knownHosts !== undefined) args.push('-o', `UserKnownHostsFile=${knownHosts}`)
    return args
  }

  /** Options shared by password `ssh` and `scp`; isolates global trust. */
  #passwordConnectionArgs(target: SshDeployTarget): string[] {
    const store = this.#hostKeyStore()
    const knownHosts = target.knownHostsFile ?? store?.file
    const args = [
      '-F',
      '/dev/null',
      '-o',
      'StrictHostKeyChecking=yes',
      '-o',
      'GlobalKnownHostsFile=/dev/null',
      '-o',
      'ControlMaster=no',
      '-o',
      'ControlPath=none',
      '-o',
      'ConnectTimeout=10',
      '-o',
      'BatchMode=no',
      '-o',
      'PubkeyAuthentication=no',
      '-o',
      'KbdInteractiveAuthentication=no',
      '-o',
      'PasswordAuthentication=yes',
    ]
    if (knownHosts !== undefined) args.push('-o', `UserKnownHostsFile=${knownHosts}`)
    return args
  }

  #addressHost(host: string): string {
    return host.includes(':') ? `[${host}]` : host
  }

  async #runRemoteScript(
    target: SshDeployTarget,
    script: string,
    args: readonly string[],
    timeoutMs: number,
  ): Promise<CommandOutcome> {
    for (const arg of args) {
      if (!SAFE_ARG.test(arg)) {
        throw new AdapterFailure(
          'UNSAFE_REMOTE_ARGUMENT',
          'a remote installer argument contains unsupported characters',
          false,
        )
      }
    }
    const outcome = await this.#remote(
      target,
      ['sh', '-s', '--', ...args],
      script,
      timeoutMs,
    )
    if (outcome.code !== 0) throw this.#sshFailure(outcome, this.#isPassword(target), this.#isManagedKey(target))
    return outcome
  }

  async #remote(
    target: SshDeployTarget,
    commandWords: readonly string[],
    input: string,
    timeoutMs: number,
  ): Promise<CommandOutcome> {
    const args = this.#sshArgs(target, commandWords)
    if (this.#isPassword(target)) {
      return this.#spawnWithPassword(
        this.#options.sshBinary ?? 'ssh',
        args,
        input,
        timeoutMs,
        target.password ?? '',
      )
    }
    return this.#spawn(this.#options.sshBinary ?? 'ssh', args, input, timeoutMs)
  }

  async #scp(
    target: SshDeployTarget,
    source: string,
    destination: string,
  ): Promise<void> {
    if (!SAFE_ARG.test(destination)) {
      throw new AdapterFailure(
        'UNSAFE_REMOTE_ARGUMENT',
        'the remote destination contains unsupported characters',
        false,
      )
    }
    const args = this.#scpArgs(target, source, destination)
    const outcome = this.#isPassword(target)
      ? await this.#spawnWithPassword(
          this.#options.scpBinary ?? 'scp',
          args,
          '',
          this.#timeouts().scpMs,
          target.password ?? '',
        )
      : await this.#spawn(
          this.#options.scpBinary ?? 'scp',
          args,
          '',
          this.#timeouts().scpMs,
        )
    if (outcome.code !== 0) throw this.#sshFailure(outcome, this.#isPassword(target), this.#isManagedKey(target))
  }

  #scpArgs(target: SshDeployTarget, source: string, destination: string): string[] {
    const args = ['-q', '-r', '-p']
    if (this.#isPassword(target)) {
      args.push(...this.#passwordConnectionArgs(target))
    } else if (this.#isManagedKey(target)) {
      args.push(...this.#managedKeyConnectionArgs(target))
    } else {
      args.push(
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ConnectTimeout=10',
      )
      const knownHosts = target.knownHostsFile ?? this.#options.knownHostsFile
      if (knownHosts !== undefined) args.push('-o', `UserKnownHostsFile=${knownHosts}`)
      const identity = target.identityFile ?? this.#options.identityFile
      if (identity !== undefined) args.push('-i', identity)
    }
    args.push(
      '-P',
      String(target.port),
      source,
      `${target.user}@${this.#addressHost(target.host)}:${destination}`,
    )
    return args
  }

  #sshArgs(target: SshDeployTarget, commandWords: readonly string[]): string[] {
    const args: string[] = []
    if (this.#isPassword(target)) {
      args.push(...this.#passwordConnectionArgs(target))
    } else if (this.#isManagedKey(target)) {
      args.push(...this.#managedKeyConnectionArgs(target))
    } else {
      args.push(
        '-o',
        'BatchMode=yes',
        '-o',
        'StrictHostKeyChecking=yes',
        '-o',
        'ConnectTimeout=10',
      )
      const knownHosts = target.knownHostsFile ?? this.#options.knownHostsFile
      if (knownHosts !== undefined) args.push('-o', `UserKnownHostsFile=${knownHosts}`)
      const identity = target.identityFile ?? this.#options.identityFile
      if (identity !== undefined) args.push('-i', identity)
    }
    // The username is always a separate argv slot (`-l`), never glued into an
    // `user@host` token that OpenSSH could parse as an option.
    args.push('-p', String(target.port), '-l', target.user)
    args.push(this.#addressHost(target.host), ...commandWords)
    return args
  }

  /**
   * Password mode: sshpass reads the secret from fd 3. The password is never
   * placed in argv or the environment of any process.
   */
  #spawnWithPassword(
    clientBinary: string,
    clientArgs: readonly string[],
    input: string,
    timeoutMs: number,
    password: string,
  ): Promise<CommandOutcome> {
    return this.#spawn(
      this.#options.sshPassBinary ?? 'sshpass',
      ['-d', '3', clientBinary, ...clientArgs],
      input,
      timeoutMs,
      { password, passwordMode: true },
    )
  }

  #spawn(
    binary: string,
    args: readonly string[],
    input: string,
    timeoutMs: number,
    options: { password?: string; passwordMode?: boolean } = {},
  ): Promise<CommandOutcome> {
    return new Promise((resolvePromise, reject) => {
      const passwordMode = options.password !== undefined
      const env = { ...process.env }
      // Never inherit a caller-set SSHPASS: the secret travels on fd 3 only.
      delete env.SSHPASS
      const child = spawn(binary, args, {
        stdio: passwordMode
          ? ['pipe', 'pipe', 'pipe', 'pipe']
          : ['pipe', 'pipe', 'pipe'],
        env,
        // A dedicated process group lets a timeout kill sshpass *and* the ssh
        // client it started, not just the direct child.
        detached: true,
      })
      let stdout = ''
      let stderr = ''
      let settled = false
      const killTree = (): void => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, 'SIGKILL')
          else child.kill('SIGKILL')
        } catch {
          try {
            child.kill('SIGKILL')
          } catch {
            // The process already exited.
          }
        }
      }
      const timer = setTimeout(() => {
        if (settled) return
        settled = true
        killTree()
        reject(new AdapterFailure('SSH_TIMEOUT', 'the SSH command timed out', true))
      }, timeoutMs)
      timer.unref?.()
      const append = (current: string, chunk: Buffer): string =>
        current.length >= MAX_OUTPUT ? current : current + chunk.toString('utf8').slice(0, MAX_OUTPUT - current.length)
      child.stdout.on('data', (chunk: Buffer) => {
        stdout = append(stdout, chunk)
      })
      child.stderr.on('data', (chunk: Buffer) => {
        stderr = append(stderr, chunk)
      })
      child.on('error', (error) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        const missing =
          options.passwordMode === true &&
          (error as NodeJS.ErrnoException).code === 'ENOENT'
        reject(
          new AdapterFailure(
            missing ? 'SSH_PASS_UNAVAILABLE' : 'SSH_UNREACHABLE',
            missing
              ? 'the sshpass binary is not installed on the control host'
              : `the SSH client could not run: ${error.name}`,
            true,
          ),
        )
      })
      child.on('close', (code) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        resolvePromise({ code: code ?? 1, stdout, stderr })
      })
      child.stdin.on('error', () => {})
      child.stdin.end(input)
      if (passwordMode) {
        const secretFd = (child.stdio as unknown[])[3] as
          | { end(chunk: string): void; on(event: string, listener: () => void): void }
          | undefined
        if (secretFd !== undefined) {
          secretFd.on('error', () => {})
          // sshpass -d reads one line; the schema guarantees no CR/LF inside.
          secretFd.end(`${options.password ?? ''}\n`)
        }
      }
    })
  }

  #sshFailure(
    outcome: CommandOutcome,
    passwordMode = false,
    managedKey = false,
  ): AdapterFailure {
    const stderr = outcome.stderr
    // sshpass 1.09 semantics: 5 = invalid/incorrect password, 6 = host public
    // key unknown, 7 = host public key changed. The WP-P3 real ivo-wsl
    // acceptance disproved the earlier plan assumption "6 = wrong password";
    // these mappings follow the tool and are covered by stable tests.
    if (passwordMode && outcome.code === 5) {
      return new AdapterFailure(
        'SSH_AUTH_FAILED',
        'password authentication was refused by the target',
        false,
      )
    }
    if (passwordMode && outcome.code === 6) {
      return new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'sshpass reported an unknown host public key',
        false,
      )
    }
    if (passwordMode && outcome.code === 7) {
      return new AdapterFailure(
        'HOST_KEY_CHANGED',
        'sshpass reported that the target host key changed',
        false,
      )
    }
    if (
      stderr.includes('Host key verification failed') ||
      stderr.includes('REMOTE HOST IDENTIFICATION HAS CHANGED')
    ) {
      return new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'the target host key is not verified in known_hosts',
        false,
      )
    }
    if (stderr.includes('Permission denied')) {
      return new AdapterFailure(
        'SSH_AUTH_FAILED',
        passwordMode
          ? 'password authentication was refused by the target'
          : managedKey
            ? 'SSH key authentication was refused: check that this control host can log in to the target without a password (agent or ~/.ssh/id_*), or register the device with a password instead'
            : 'SSH key authentication was refused (BatchMode, no prompt)',
        false,
      )
    }
    if (stderr.includes('No such file or directory') || outcome.code === 127) {
      return new AdapterFailure(
        'REMOTE_COMMAND_FAILED',
        'the fixed remote script is not available on the target',
        false,
      )
    }
    return new AdapterFailure(
      'SSH_UNREACHABLE',
      'the SSH command could not reach or complete on the target',
      true,
    )
  }

  async #verifyPinnedHostKey(target: SshDeployTarget): Promise<void> {
    if (this.#isPassword(target)) return
    const expected = target.hostKeyFingerprint
    if (expected === undefined) return
    const knownHosts = target.knownHostsFile ?? this.#options.knownHostsFile
    if (knownHosts === undefined) {
      throw new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'a pinned host key fingerprint requires a known_hosts file',
        false,
      )
    }
    const entry = target.port === 22 ? target.host : `[${target.host}]:${target.port}`
    const outcome = await this.#spawn(
      this.#options.sshKeygenBinary ?? 'ssh-keygen',
      ['-F', entry, '-f', knownHosts],
      '',
      this.#timeouts().sshMs,
    )
    if (outcome.code !== 0 || outcome.stdout.trim().length === 0) {
      throw new AdapterFailure(
        'HOST_KEY_UNVERIFIED',
        'the target host key is not present in known_hosts',
        false,
      )
    }
    const temp = this.#localTemp()
    try {
      const path = join(temp, 'known_hosts')
      writeFileSync(path, outcome.stdout, { mode: 0o600 })
      const listed = await this.#spawn(
        this.#options.sshKeygenBinary ?? 'ssh-keygen',
        ['-lf', path],
        '',
        this.#timeouts().sshMs,
      )
      if (!listed.stdout.includes(expected)) {
        throw new AdapterFailure(
          'HOST_KEY_UNVERIFIED',
          'the target host key does not match the pinned fingerprint',
          false,
        )
      }
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
  }

  async #remoteIdentity(
    target: SshDeployTarget,
    facts: ProbeFacts,
  ): Promise<Pick<SshBootstrapRecovery, 'spkiSha256' | 'serial' | 'notAfter'>> {
    const path = join(facts.home, REMOTE_ROOT_RELATIVE, 'pki', 'device.crt')
    const outcome = await this.#remote(
      target,
      ['cat', path],
      '',
      this.#timeouts().sshMs,
    )
    if (outcome.code !== 0 || !outcome.stdout.includes('BEGIN CERTIFICATE')) return {}
    try {
      const identity = inspectCertificate(outcome.stdout)
      return {
        spkiSha256: identity.spkiSha256,
        serial: identity.serial,
        notAfter: identity.notAfter,
      }
    } catch {
      return {}
    }
  }

  #localTemp(): string {
    const directory = mkdtempSync(join(tmpdir(), 'starhive-deploy-'))
    chmodSync(directory, 0o700)
    return directory
  }

  #timeouts(): { sshMs: number; scpMs: number; activateMs: number } {
    return {
      sshMs: this.#options.timeouts?.sshMs ?? DEFAULT_SSH_TIMEOUT_MS,
      scpMs: this.#options.timeouts?.scpMs ?? DEFAULT_SCP_TIMEOUT_MS,
      activateMs: this.#options.timeouts?.activateMs ?? DEFAULT_ACTIVATE_TIMEOUT_MS,
    }
  }
}

/** Content digest used in adapter tests and markers. */
export function releaseMarkerDigest(value: unknown): string {
  return sha256(JSON.stringify(value))
}

/** True when a target ref exists in the allow-list (config validation aid). */
export function isKnownSshTarget(
  targets: readonly SshDeployTarget[],
  ref: string,
): boolean {
  return targets.some((target) => target.ref === ref)
}
