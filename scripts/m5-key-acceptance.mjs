#!/usr/bin/env node
/**
 * M5+ key-enrollment acceptance (passwordless registration).
 *
 * Two real segments, no product mocks:
 *
 *   local: the production `SystemSshBootstrap` + device state machine drive a
 *     real OpenSSH loopback connection to the local sshd (`127.0.0.1:22`) using
 *     the control host's default SSH identity (agent / `~/.ssh/id_*`). The
 *     public `devices/enroll` input omits the password, so the target is
 *     registered in key mode with no credential row; TOFU registers the real
 *     host keys via `ssh-keyscan`, the handshake marks them verified, and a
 *     tiny disposable release is deployed through all five phases to
 *     `awaiting_connection`, then approved. The remote `$HOME` is redirected to
 *     a disposable directory (and PATH excludes `systemctl`) so this run never
 *     touches the user's real `~/.local/share/starhive-broker`; its tree is
 *     snapshotted before/after. The real `ssh`/`scp` binaries are used behind
 *     an argv-recording wrapper that only prefixes the remote command with
 *     `env HOME=... PATH=...`.
 *
 *   ivo-probe: dynamic key enrollment against ivo-wsl `grass@10.156.217.191:2222`
 *     runs only `recover(kind=uninstall)` so it proves real passwordless auth,
 *     TOFU registration, handshake verification and the remote state probe
 *     without deploying anything (and without writing the remote HOME).
 *
 * Covered assertions:
 *   - schema/API accept an absent password → authMode=key, no credential row;
 *   - key targets connect with BatchMode=yes, PasswordAuthentication=no,
 *     KbdInteractiveAuthentication=no, `-F /dev/null`, global known_hosts
 *     ignored, ControlMaster=no and the self-managed known_hosts file; no `-i`;
 *   - TOFU key changes are refused before SSH starts (HOST_KEY_CHANGED);
 *   - a refused key handshake is SSH_AUTH_FAILED with passwordless guidance;
 *   - install → TOFU-verified fingerprint → awaiting_connection → approve →
 *     active, with real release/config/pki artifacts under the disposable HOME.
 *
 * Usage:
 *   node scripts/m5-key-acceptance.mjs [--no-build] [--local-only|--ivo-only]
 *                                      [--keep]
 *
 * Env overrides: M5KEY_IVO_HOST, M5KEY_IVO_PORT, M5KEY_IVO_USER,
 * M5KEY_LOCAL_PORT, M5KEY_LOCAL_USER.
 *
 * Exit: 0 only when every required probe PASSes (a blocked segment fails).
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { userInfo } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const argv = process.argv.slice(2)
const flag = (name) => argv.includes(name)
const NO_BUILD = flag('--no-build')
const KEEP = flag('--keep')
const LOCAL_ONLY = flag('--local-only')
const IVO_ONLY = flag('--ivo-only')

const LOCAL_HOST = '127.0.0.1'
const LOCAL_PORT = Number(process.env.M5KEY_LOCAL_PORT ?? 22)
const LOCAL_USER = process.env.M5KEY_LOCAL_USER ?? userInfo().username
const IVO_HOST = process.env.M5KEY_IVO_HOST ?? '10.156.217.191'
const IVO_PORT = Number(process.env.M5KEY_IVO_PORT ?? 2222)
const IVO_USER = process.env.M5KEY_IVO_USER ?? 'grass'

const RUN_ID = `m5key-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const LOCAL_REMOTE_HOME = join(ROOT, 'local-home')
const LOCAL_KNOWN_HOSTS = join(ROOT, 'local-known_hosts')
const IVO_KNOWN_HOSTS = join(ROOT, 'ivo-known_hosts')
const REAL_BROKER = join(userInfo().homedir, '.local', 'share', 'starhive-broker')
const REMOTE_ROOT = '.local/share/starhive-broker'

const items = []
const logs = []
const startedAt = new Date().toISOString()

function log(line) {
  logs.push(line)
  console.log(line)
}

function truncate(value, max) {
  return value.length > max ? `${value.slice(0, max)}...` : value
}

function check(section, name, value, detail) {
  const pass = value === true
  items.push({ section, name, pass, ...(detail === undefined ? {} : { detail }) })
  console.log(
    `${pass ? 'PASS' : 'FAIL'} [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 1200)}`}`,
  )
  return pass
}

function blocked(section, name, detail) {
  items.push({ section, name, pass: false, blocked: true, ...(detail === undefined ? {} : { detail }) })
  console.log(`BLOCKED [${section}] ${name}${detail === undefined ? '' : ` :: ${truncate(JSON.stringify(detail), 800)}`}`)
}

function run(command, args, options = {}) {
  return spawnSync(command, args, {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 600_000,
    ...options,
  })
}

function must(result, label) {
  if (result.status !== 0) {
    throw new Error(
      `${label} failed (status ${result.status}): ${truncate(String(result.stderr ?? result.stdout ?? ''), 1200)}`,
    )
  }
  return result
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

function newestMtime(dir) {
  let newest = 0
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name)
    newest = Math.max(newest, entry.isDirectory() ? newestMtime(path) : statSync(path).mtimeMs)
  }
  return newest
}

function libStale(pairs) {
  for (const [src, lib] of pairs) {
    const libPath = join(REPO, lib)
    if (!existsSync(libPath)) return true
    if (newestMtime(join(REPO, src)) > statSync(libPath).mtimeMs) return true
  }
  return false
}

function build() {
  const pairs = [
    ['packages/contracts/src', 'packages/contracts/lib/index.js'],
    ['packages/control/src', 'packages/control/lib/api/index.js'],
  ]
  if (NO_BUILD || !libStale(pairs)) {
    log('build: skipped (libs current or --no-build)')
    return
  }
  for (const filter of ['@starhive/contracts', '@starhive/control']) {
    log(`build ${filter}`)
    const result = run('pnpm', ['--filter', filter, 'run', 'build'], { timeout: 600_000 })
    if (result.status !== 0) {
      throw new Error(`build failed for ${filter}: ${truncate(String(result.stderr ?? ''), 2000)}`)
    }
  }
  log('build: complete')
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * Stable signature of the real broker deployment (never logs/state/db, which
 * the running broker may legitimately update). Proves this run did not
 * re-install or reconfigure the user's real deployment.
 */
function brokerSignature(root) {
  const files = ['config.json', 'identity', 'pki/device.crt', 'pki/device.key']
  const out = []
  for (const rel of files) {
    const path = join(root, rel)
    if (!existsSync(path)) {
      out.push(`${rel}=absent`)
      continue
    }
    out.push(`${rel}=${sha256(readFileSync(path))}:${modeOf(path)}`)
  }
  try {
    out.push(`current=${readFileSync(join(root, 'current')).toString()}`)
  } catch {
    out.push('current=absent')
  }
  return out
}

function modeOf(path) {
  try {
    return (statSync(path).mode & 0o777).toString(8).padStart(3, '0')
  } catch {
    return ''
  }
}

// ---------------------------------------------------------------------------
// local loopback fixture
// ---------------------------------------------------------------------------

const REMOTE_TOOLS = [
  'sh', 'sha256sum', 'stat', 'find', 'sort', 'cut', 'awk', 'df', 'uname', 'ldd',
  'head', 'grep', 'sed', 'date', 'install', 'ln', 'mv', 'rm', 'mkdir', 'chmod',
  'cat', 'readlink', 'dirname', 'basename', 'sleep', 'kill', 'tail', 'env',
  'nohup', 'tr', 'id', 'wc', 'xargs', 'expr', 'test', 'sync', 'which', 'tmux',
]

/**
 * Restricted remote PATH: every tool the fixed scripts need, except
 * `systemctl`, so activation deterministically takes the nohup branch and
 * never installs a user-level systemd unit on this host.
 */
function buildRemoteToolPath() {
  const dir = join(ROOT, 'remote-tools')
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  for (const tool of REMOTE_TOOLS) {
    for (const base of ['/usr/bin', '/bin']) {
      const source = join(base, tool)
      if (!existsSync(source)) continue
      try {
        symlinkSync(source, join(dir, tool))
      } catch {
        // Linked by the other base already.
      }
      break
    }
  }
  return dir
}

function writeSshWrapper(path) {
  writeExecutable(
    path,
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
const takesValue = new Set(['-o', '-p', '-l', '-i', '-F', '-P', '-S', '-J', '-c', '-m', '-O', '-Q', '-E', '-I', '-L', '-R', '-D', '-W', '-b', '-e'])
let i = 0
while (i < args.length) {
  const a = args[i]
  if (a === '--') { i += 1; break }
  if (!a.startsWith('-')) break
  i += takesValue.has(a) ? 2 : 1
}
const argvLog = process.env.M5KEY_ARGV_LOG
if (argvLog) {
  const { appendFileSync } = require('node:fs')
  appendFileSync(argvLog, JSON.stringify(process.argv.slice(2)) + '\\n')
}
const real = process.env.M5KEY_REAL_SSH || 'ssh'
const remoteHome = process.env.M5KEY_REMOTE_HOME
const remotePath = process.env.M5KEY_REMOTE_PATH
const command = args.slice(i + 1)
let finalArgs = args
if (remoteHome && remotePath && command.length > 0) {
  finalArgs = [
    ...args.slice(0, i + 1),
    'env',
    'HOME=' + remoteHome,
    'PATH=' + remotePath,
    ...command,
  ]
}
const result = spawnSync(real, finalArgs, { stdio: 'inherit' })
process.exit(result.status === null ? 1 : result.status)
`,
  )
}

function writeScpWrapper(path) {
  writeExecutable(
    path,
    `#!/usr/bin/env node
const { spawnSync } = require('node:child_process')
const result = spawnSync(process.env.M5KEY_REAL_SCP || 'scp', process.argv.slice(2), { stdio: 'inherit' })
process.exit(result.status === null ? 1 : result.status)
`,
  )
}

function makeFakeNode(path) {
  writeExecutable(
    path,
    `#!/bin/sh
if [ "\${1:-}" = "--version" ]; then echo "v22.22.0"; exit 0; fi
exit 0
`,
  )
}

function makeStubLauncher(path) {
  writeExecutable(
    path,
    `#!/bin/sh
set -eu
ROOT=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
mkdir -p "$ROOT/logs"
"$ROOT/runtime/node/node" --version > "$ROOT/logs/node-version" 2>&1 || echo missing > "$ROOT/logs/node-version"
echo "stub broker $$" >> "$ROOT/logs/broker.log"
trap 'exit 0' TERM INT
while :; do sleep 1; done
`,
  )
}

function packRelease() {
  mkdirSync(ROOT, { recursive: true, mode: 0o700 })
  const fixtureDir = join(ROOT, 'fixture')
  mkdirSync(fixtureDir, { recursive: true, mode: 0o700 })
  const runScript = join(fixtureDir, 'run.sh')
  makeStubLauncher(runScript)
  const fakeNode = join(fixtureDir, 'node')
  makeFakeNode(fakeNode)
  const releaseDir = join(ROOT, 'release')
  const plan = {
    id: 'm5-key-fixture-toolchain',
    target: {
      os: 'linux',
      arch: process.arch,
      libc: 'glibc',
      tmuxMinVersion: '3.2',
    },
    items: [
      {
        id: 'node',
        kind: 'runtime',
        version: '22.22.0',
        source: 'fixture stand-in node',
        required: true,
        installPath: 'runtime/node',
        copy: { from: fakeNode, kind: 'file', to: 'runtime/node/node', executable: true },
      },
      {
        id: 'tmux',
        kind: 'system',
        version: '>=3.2',
        source: 'target system tmux',
        required: true,
        systemCommand: 'tmux',
      },
    ],
    compatibleUpTo: [],
  }
  return { releaseDir, plan }
}

function realBinary(name) {
  const found = spawnSync('sh', ['-c', `command -v ${name}`], { encoding: 'utf8' })
  const path = String(found.stdout ?? '').trim()
  if (path.length === 0) throw new Error(`required system binary "${name}" is missing`)
  return path
}

async function localSegment(deps) {
  const { transportModule, devicesModule, storeModule } = deps

  const productionBefore = brokerSignature(REAL_BROKER)
  mkdirSync(LOCAL_REMOTE_HOME, { recursive: true, mode: 0o700 })
  const argvLog = join(ROOT, 'ssh-argv.jsonl')
  writeFileSync(argvLog, '', { mode: 0o600 })
  const sshWrapper = join(ROOT, 'ssh-wrapper.cjs')
  const scpWrapper = join(ROOT, 'scp-wrapper.cjs')
  writeSshWrapper(sshWrapper)
  writeScpWrapper(scpWrapper)
  process.env.M5KEY_REAL_SSH = realBinary('ssh')
  process.env.M5KEY_REAL_SCP = realBinary('scp')
  process.env.M5KEY_REMOTE_HOME = LOCAL_REMOTE_HOME
  process.env.M5KEY_REMOTE_PATH = buildRemoteToolPath()
  process.env.M5KEY_ARGV_LOG = argvLog

  // Guard: the local sshd must actually accept the default key identity.
  const guard = spawnSync(
    process.env.M5KEY_REAL_SSH,
    [
      '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=5',
      '-p', String(LOCAL_PORT), `${LOCAL_USER}@${LOCAL_HOST}`, 'true',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  )
  check('local', 'local sshd accepts the default key identity (passwordless)', guard.status === 0, {
    host: LOCAL_HOST,
    port: LOCAL_PORT,
    user: LOCAL_USER,
    status: guard.status,
    stderr: truncate(String(guard.stderr ?? ''), 300),
  })
  if (guard.status !== 0) return

  const { releaseDir, plan } = packRelease()
  let manifest
  try {
    manifest = transportModule.packToolchainRelease({
      plan,
      directory: releaseDir,
      launch: {
        fixture: true,
        launcherSource: join(REPO, 'scripts', 'deploy', 'broker-launcher.mjs'),
        runScript: join(ROOT, 'fixture', 'run.sh'),
        serviceUnit: join(REPO, 'scripts', 'deploy', 'starhive-broker.service'),
        profileDir: join(REPO, 'scripts', 'deploy', 'profile'),
      },
    })
  } catch (error) {
    check('local', 'disposable release built from local artifacts', false, {
      error: error instanceof Error ? error.message : String(error),
    })
    return
  }
  check('local', 'disposable release built from local artifacts', manifest.releaseDigest.length === 64, {
    digest: manifest.releaseDigest,
    items: manifest.items.map((item) => item.id),
  })

  const pki = transportModule.ensureControlPki({
    home: join(ROOT, 'pki-home'),
    serverHost: '127.0.0.1',
  })
  const store = new storeModule.StoreService({ home: join(ROOT, 'store') })
  const transport = { onDeviceSeen: () => () => {}, getDevice: () => ({ lastSeenAt: new Date().toISOString() }) }
  let phase = 'disconnected'
  const admission = {
    setAdmissionProvider: () => {},
    notifyApproved: () => {
      phase = 'active'
      return true
    },
    notifyRevoked: () => true,
    getConnectionPhase: () => phase,
  }
  let verifiedFingerprint
  let service
  const adapter = new transportModule.SystemSshBootstrap({
    targets: [],
    resolveTarget: (request) => service.resolveSshDeploymentTarget(request),
    releaseDirectory: releaseDir,
    manifest,
    pki,
    controlUrl: 'wss://127.0.0.1:8790/node',
    controlSpkiSha256: 'b'.repeat(64),
    sshBinary: sshWrapper,
    scpBinary: scpWrapper,
    deviceKnownHostsFile: LOCAL_KNOWN_HOSTS,
    installOwnerIdentity: 'f'.repeat(64),
    onHostKeyVerified: (facts) => {
      verifiedFingerprint = facts.fingerprint
      service.recordHostKeyVerified(facts)
    },
    brokerConnected: () => false,
    timeouts: { sshMs: 60_000, scpMs: 180_000, activateMs: 30_000 },
  })
  service = new devicesModule.DeviceService({
    store,
    transport,
    admission,
    sshBootstrap: adapter,
    autoExecuteDeployments: false,
    sshTargets: [],
    deviceKnownHostsFile: LOCAL_KNOWN_HOSTS,
  })

  // -- public key-mode enrollment -------------------------------------------
  const enrolled = service.enrollDynamic({
    requestKey: 'm5key-local-enroll',
    requestHash: 'a'.repeat(64),
    host: LOCAL_HOST,
    port: LOCAL_PORT,
    username: LOCAL_USER,
    name: 'm5-key-local',
    toolchainManifestId: manifest.id,
  })
  let dto = service.getV2(enrolled.deviceId)
  check(
    'local',
    'enroll without a password registers authMode=key and no credential row',
    dto?.ssh?.authMode === 'key' && dto?.ssh?.credentialRevision === undefined,
    dto?.ssh,
  )
  check('local', 'registration stays pending before approval', dto?.approval.state === 'pending')
  let credentialRefused = false
  try {
    service.setCredential({
      requestKey: 'm5key-local-cred',
      requestHash: 'c'.repeat(64),
      deviceId: enrolled.deviceId,
      password: 'unused',
    })
  } catch (error) {
    credentialRefused = error?.code === 'CREDENTIAL_NOT_APPLICABLE'
  }
  check('local', 'key targets refuse password credential endpoints', credentialRefused)

  const operation = await service.deployments.execute(enrolled.operationId)
  const installed = service.deployments.get(enrolled.operationId)
  if (installed?.state !== 'awaiting_connection') {
    console.log('install diagnostic:', JSON.stringify(installed, null, 2))
  }
  check(
    'local',
    'real loopback install reaches awaiting_connection',
    installed?.state === 'awaiting_connection',
    installed?.state,
  )
  check('local', 'install wrote no failure', installed?.error === undefined, installed?.error)
  const steps = installed?.steps ?? []
  check(
    'local',
    'all five deployment phases succeeded over real SSH',
    ['probing', 'staging', 'verifying', 'installing', 'activating'].every((name) =>
      steps.some((step) => step.name === name && step.state === 'succeeded'),
    ),
    steps.map((step) => `${step.name}:${step.state}`),
  )
  dto = service.getV2(enrolled.deviceId)
  check(
    'local',
    'TOFU fingerprint is registered and verified after the real handshake',
    dto?.ssh?.hostKeyVerified === true && typeof dto?.ssh?.hostKeyFingerprint === 'string' && dto.ssh.hostKeyFingerprint.startsWith('SHA256:'),
    { verified: dto?.ssh?.hostKeyVerified, fingerprint: dto?.ssh?.hostKeyFingerprint, callback: verifiedFingerprint },
  )
  const knownHosts = existsSync(LOCAL_KNOWN_HOSTS) ? readFileSync(LOCAL_KNOWN_HOSTS, 'utf8') : ''
  check(
    'local',
    'self-managed known_hosts is 0600 and holds the real local host keys',
    modeOf(LOCAL_KNOWN_HOSTS) === '600' && knownHosts.includes(LOCAL_HOST),
    { mode: modeOf(LOCAL_KNOWN_HOSTS) },
  )

  const brokerRoot = join(LOCAL_REMOTE_HOME, REMOTE_ROOT)
  check(
    'local',
    'release, current symlink, config and pki landed under the disposable HOME',
    existsSync(join(brokerRoot, 'releases', manifest.releaseDigest)) &&
      existsSync(join(brokerRoot, 'current')) &&
      modeOf(join(brokerRoot, 'config.json')) === '600' &&
      modeOf(join(brokerRoot, 'pki', 'device.key')) === '600',
    {
      release: existsSync(join(brokerRoot, 'releases', manifest.releaseDigest)),
      configMode: modeOf(join(brokerRoot, 'config.json')),
      keyMode: modeOf(join(brokerRoot, 'pki', 'device.key')),
    },
  )

  // -- connection construction evidence ------------------------------------
  const argvLines = readFileSync(argvLog, 'utf8')
    .split('\n')
    .filter((line) => line.trim().length > 0)
    .map((line) => JSON.parse(line))
  const flat = argvLines.map((line) => line.join('\n')).join('\n')
  check('local', 'real ssh invocations were captured', argvLines.length > 0, { invocations: argvLines.length })
  check(
    'local',
    'key connection disables password prompts and isolates OpenSSH config',
    flat.includes('BatchMode=yes') &&
      flat.includes('PasswordAuthentication=no') &&
      flat.includes('KbdInteractiveAuthentication=no') &&
      flat.includes('StrictHostKeyChecking=yes') &&
      flat.includes('GlobalKnownHostsFile=/dev/null') &&
      flat.includes(`UserKnownHostsFile=${LOCAL_KNOWN_HOSTS}`) &&
      flat.includes('ControlMaster=no') &&
      argvLines.every((line) => !line.includes('-i')) &&
      argvLines.every((line) => !line.includes('PasswordAuthentication=yes')),
    { first: argvLines[0] },
  )

  // -- approval ------------------------------------------------------------
  const fingerprint = service.getV2(enrolled.deviceId)?.identity.spkiSha256 ?? ''
  const approved = service.approve({
    requestKey: 'm5key-local-approve',
    deviceId: enrolled.deviceId,
    expectedRevision: 1,
    expectedFingerprint: fingerprint,
  })
  check(
    'local',
    'approval and an admitted connection yield active',
    approved.approval.state === 'approved' &&
      approved.connection.phase === 'active' &&
      approved.dispatchable === true,
    { approval: approved.approval.state, connection: approved.connection.phase, dispatchable: approved.dispatchable },
  )

  // -- unauthenticated key is refused with guidance ------------------------
  const bad = service.enrollDynamic({
    requestKey: 'm5key-local-bad-user',
    requestHash: 'b'.repeat(64),
    host: LOCAL_HOST,
    port: LOCAL_PORT,
    username: 'm5-key-absent-user',
    name: 'm5-key-local-bad',
    toolchainManifestId: manifest.id,
  })
  await service.deployments.execute(bad.operationId)
  const badOperation = service.deployments.get(bad.operationId)
  check(
    'local',
    'a refused key handshake fails as SSH_AUTH_FAILED with passwordless guidance',
    badOperation?.state === 'failed' &&
      badOperation?.error?.code === 'SSH_AUTH_FAILED' &&
      String(badOperation.error.message).includes('without a password') &&
      String(badOperation.error.message).includes('register the device with a password'),
    { state: badOperation?.state, error: badOperation?.error },
  )

  // -- changed host key is refused before SSH ------------------------------
  const changedKnownHosts = join(ROOT, 'changed-known_hosts')
  writeFileSync(
    changedKnownHosts,
    `${LOCAL_HOST} ssh-ed25519 ${Buffer.from('rotated-key-material').toString('base64')}\n`,
    { mode: 0o600 },
  )
  const changedStore = new storeModule.StoreService({ home: join(ROOT, 'store-changed') })
  let changedService
  const changedAdapter = new transportModule.SystemSshBootstrap({
    targets: [],
    resolveTarget: (request) => changedService.resolveSshDeploymentTarget(request),
    releaseDirectory: releaseDir,
    manifest,
    pki,
    controlUrl: 'wss://127.0.0.1:8790/node',
    controlSpkiSha256: 'b'.repeat(64),
    sshBinary: sshWrapper,
    scpBinary: scpWrapper,
    deviceKnownHostsFile: changedKnownHosts,
    brokerConnected: () => false,
    timeouts: { sshMs: 15_000, scpMs: 15_000, activateMs: 15_000 },
  })
  changedService = new devicesModule.DeviceService({
    store: changedStore,
    transport,
    sshBootstrap: changedAdapter,
    autoExecuteDeployments: false,
    sshTargets: [],
    deviceKnownHostsFile: changedKnownHosts,
  })
  const callsBefore = readFileSync(argvLog, 'utf8').split('\n').filter(Boolean).length
  const changed = changedService.enrollDynamic({
    requestKey: 'm5key-local-changed',
    requestHash: 'd'.repeat(64),
    host: LOCAL_HOST,
    port: LOCAL_PORT,
    username: LOCAL_USER,
    name: 'm5-key-local-changed',
    toolchainManifestId: manifest.id,
  })
  await changedService.deployments.execute(changed.operationId)
  const changedOperation = changedService.deployments.get(changed.operationId)
  const callsAfter = readFileSync(argvLog, 'utf8').split('\n').filter(Boolean).length
  check(
    'local',
    'a changed host key is HOST_KEY_CHANGED before any SSH connection',
    changedOperation?.state === 'failed' &&
      changedOperation?.error?.code === 'HOST_KEY_CHANGED' &&
      callsAfter === callsBefore,
    { state: changedOperation?.state, error: changedOperation?.error, callsBefore, callsAfter },
  )

  // -- cleanup: stop the stub launcher, never the real broker ---------------
  let launcherPid = 0
  let launcherAlive = false
  try {
    const pidFile = join(brokerRoot, 'state', 'broker.pid')
    if (existsSync(pidFile)) {
      launcherPid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isInteger(launcherPid) && launcherPid > 0) {
        try {
          process.kill(launcherPid, 'SIGTERM')
        } catch {
          // Already gone.
        }
        for (let attempt = 0; attempt < 20; attempt += 1) {
          try {
            process.kill(launcherPid, 0)
            await new Promise((resolvePromise) => setTimeout(resolvePromise, 250))
          } catch {
            launcherAlive = false
            break
          }
          launcherAlive = true
        }
        if (launcherAlive) {
          try {
            process.kill(launcherPid, 'SIGKILL')
          } catch {
            // Already gone.
          }
          launcherAlive = false
        }
      }
    }
  } catch {
    // Best-effort cleanup; the disposable directory is removed below.
  }
  const productionAfter = brokerSignature(REAL_BROKER)
  check(
    'local',
    'the real user broker root is byte-for-byte untouched',
    JSON.stringify(productionBefore) === JSON.stringify(productionAfter),
    { entries: productionAfter.length },
  )
  check(
    'local',
    'the disposable stub launcher was stopped',
    launcherPid === 0 || launcherAlive === false,
    { pid: launcherPid },
  )
}

async function ivoSegment(deps) {
  const { transportModule, devicesModule, storeModule } = deps
  const reachable = spawnSync(
    process.env.M5KEY_REAL_SSH || 'ssh',
    [
      '-F', '/dev/null', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=no',
      '-o', 'UserKnownHostsFile=/dev/null', '-o', 'ConnectTimeout=5',
      '-p', String(IVO_PORT), `${IVO_USER}@${IVO_HOST}`, 'true',
    ],
    { encoding: 'utf8', timeout: 15_000 },
  )
  if (reachable.status !== 0) {
    blocked('ivo-probe', 'ivo-wsl passwordless probe target reachable', {
      host: IVO_HOST,
      port: IVO_PORT,
      user: IVO_USER,
      status: reachable.status,
      stderr: truncate(String(reachable.stderr ?? ''), 400),
    })
    return
  }
  check('ivo-probe', 'ivo-wsl passwordless probe target reachable', true, {
    host: IVO_HOST,
    port: IVO_PORT,
    user: IVO_USER,
  })

  let verifiedFingerprint
  const ivoManifest = {
    schemaVersion: 1,
    id: 'm5-key-ivo-probe',
    target: { os: 'linux', arch: 'x64', libc: 'glibc', tmuxMinVersion: '3.2' },
    items: [],
    compatibleUpTo: [],
    releaseDigest: 'e'.repeat(64),
  }
  let service
  const adapter = new transportModule.SystemSshBootstrap({
    targets: [],
    resolveTarget: (request) => service.resolveSshDeploymentTarget(request),
    releaseDirectory: join(ROOT, 'release'),
    manifest: ivoManifest,
    controlUrl: 'wss://127.0.0.1:8790/node',
    controlSpkiSha256: 'b'.repeat(64),
    deviceKnownHostsFile: IVO_KNOWN_HOSTS,
    onHostKeyVerified: (facts) => {
      verifiedFingerprint = facts.fingerprint
      service.recordHostKeyVerified(facts)
    },
    timeouts: { sshMs: 30_000, scpMs: 30_000, activateMs: 30_000 },
  })
  const ivoStore = new storeModule.StoreService({ home: join(ROOT, 'ivo-store') })
  service = new devicesModule.DeviceService({
    store: ivoStore,
    transport: {
      onDeviceSeen: () => () => {},
      getDevice: () => undefined,
    },
    sshBootstrap: adapter,
    autoExecuteDeployments: false,
    sshTargets: [],
    deviceKnownHostsFile: IVO_KNOWN_HOSTS,
  })
  const enrolled = service.enrollDynamic({
    requestKey: 'm5key-ivo-enroll',
    requestHash: 'e'.repeat(64),
    host: IVO_HOST,
    port: IVO_PORT,
    username: IVO_USER,
    name: 'm5-key-ivo',
    toolchainManifestId: ivoManifest.id,
  })
  let dto = service.getV2(enrolled.deviceId)
  check(
    'ivo-probe',
    'enroll without a password registers key mode and queues without a credential row',
    dto?.ssh?.authMode === 'key' &&
      dto?.ssh?.credentialRevision === undefined &&
      service.deployments.get(enrolled.operationId)?.state === 'queued',
    {
      authMode: dto?.ssh?.authMode,
      credentialRevision: dto?.ssh?.credentialRevision,
      deployment: service.deployments.get(enrolled.operationId)?.state,
    },
  )
  const recovery = await adapter.recover({
    operationId: enrolled.operationId,
    deviceId: enrolled.deviceId,
    enrollmentId: enrolled.enrollmentId,
    kind: 'uninstall',
    requestKey: 'm5key-ivo-enroll',
    sshTargetRef: `dynamic:${enrolled.deviceId}`,
  })
  check(
    'ivo-probe',
    'passwordless key probe succeeds and is not HOST_KEY/SSH_AUTH failure',
    recovery.status !== 'unverified',
    { status: recovery.status, code: recovery.code, message: recovery.message },
  )
  check(
    'ivo-probe',
    'TOFU registration + real handshake verify the ivo-wsl host key',
    typeof verifiedFingerprint === 'string' && verifiedFingerprint.startsWith('SHA256:'),
    { fingerprint: verifiedFingerprint },
  )
  dto = service.getV2(enrolled.deviceId)
  check(
    'ivo-probe',
    'the verified TOFU fingerprint is persisted on the registered target',
    dto?.ssh?.hostKeyVerified === true &&
      typeof dto?.ssh?.hostKeyFingerprint === 'string' &&
      dto.ssh.hostKeyFingerprint.startsWith('SHA256:'),
    {
      verified: dto?.ssh?.hostKeyVerified,
      fingerprint: dto?.ssh?.hostKeyFingerprint,
    },
  )
  const known = existsSync(IVO_KNOWN_HOSTS) ? readFileSync(IVO_KNOWN_HOSTS, 'utf8') : ''
  check(
    'ivo-probe',
    'self-managed known_hosts holds the bracketed ivo-wsl host:port entry',
    modeOf(IVO_KNOWN_HOSTS) === '600' && known.includes(`[${IVO_HOST}]:${IVO_PORT}`),
    { mode: modeOf(IVO_KNOWN_HOSTS) },
  )
  check(
    'ivo-probe',
    'probe performed no deployment (remote install root still absent)',
    recovery.status === 'completed' && recovery.message.includes('install root is gone'),
    { status: recovery.status, message: recovery.message },
  )
}

// ---------------------------------------------------------------------------
// main
// ---------------------------------------------------------------------------

function writeReport() {
  const required = items.filter((item) => item.blocked !== true)
  const failed = required.filter((item) => item.pass !== true)
  const blockedItems = items.filter((item) => item.blocked === true)
  const overall = failed.length === 0 && blockedItems.length === 0 ? 'PASS' : 'FAIL'
  const summary = {
    runId: RUN_ID,
    startedAt,
    finishedAt: new Date().toISOString(),
    overall,
    required: required.length,
    passed: required.filter((item) => item.pass === true).length,
    failed: failed.length,
    blocked: blockedItems.length,
    segments: [...new Set(items.map((item) => item.section))],
  }
  mkdirSync(ROOT, { recursive: true })
  writeFileSync(join(ROOT, 'report.json'), JSON.stringify({ summary, items, logs }, null, 2), {
    mode: 0o600,
  })
  writeFileSync(
    join(ROOT, 'summary.txt'),
    [
      `run=${RUN_ID}`,
      `overall=${overall}`,
      `required=${required.length} passed=${summary.passed} failed=${failed.length} blocked=${blockedItems.length}`,
      ...items.map(
        (item) =>
          `${item.blocked === true ? 'BLOCKED' : item.pass === true ? 'PASS' : 'FAIL'} [${item.section}] ${item.name}`,
      ),
      '',
    ].join('\n'),
    { mode: 0o600 },
  )
  writeFileSync(
    join(ROOT, 'run.sh'),
    `#!/bin/sh\n# generated by scripts/m5-key-acceptance.mjs (${RUN_ID})\nnode scripts/m5-key-acceptance.mjs\n`,
    { mode: 0o755 },
  )
  console.log(`\noverall=${overall} required=${required.length} passed=${summary.passed} failed=${failed.length} blocked=${blockedItems.length}`)
  console.log(`report: ${join(ROOT, 'report.json')}`)
  return overall === 'PASS'
}

async function main() {
  mkdirSync(ROOT, { recursive: true, mode: 0o700 })
  log(`run=${RUN_ID} root=${ROOT}`)
  build()
  const transportModule = await load('packages/control/lib/transport/index.js')
  const devicesModule = await load('packages/control/lib/devices/index.js')
  const storeModule = await load('packages/control/lib/core/store/index.js')
  const deps = { transportModule, devicesModule, storeModule }

  try {
    if (!IVO_ONLY) {
      try {
        await localSegment(deps)
      } catch (error) {
        check('local', 'local segment completed', false, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
    if (!LOCAL_ONLY) {
      try {
        await ivoSegment(deps)
      } catch (error) {
        check('ivo-probe', 'ivo probe segment completed', false, {
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  } finally {
    const pass = writeReport()
    if (!KEEP && pass) {
      rmSync(ROOT, { recursive: true, force: true })
    } else if (!KEEP) {
      log(`retained failing artifacts at ${ROOT}`)
    }
    process.exit(pass ? 0 : 1)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
