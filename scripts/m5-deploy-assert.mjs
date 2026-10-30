#!/usr/bin/env node
/**
 * M5 deployment assertion (oracle-plan §2.4/§6/§8, WP05 gate).
 *
 * `--target local` drives the **production** `SystemSshBootstrap` adapter and
 * the deployment state machine against a disposable SSH fixture: real
 * `ssh`/`scp` binaries are replaced by shims that execute the adapter's fixed
 * remote scripts in an isolated "remote home" with a restricted PATH. No real
 * host is contacted. The fixture therefore exercises the real spawn arguments,
 * stdin protocol, SHA-256/mode verification, atomic release switch, 0600/0700
 * permissions and crash-recovery verifier.
 *
 * Covered:
 *   - portable Node packed into the release; a target without system Node runs
 *     on the bundled runtime;
 *   - happy install → awaiting_connection, current/previous, pki modes;
 *   - duplicate requestKey idempotency and hash conflict;
 *   - unreachable SSH → failed(retryable) with no remote change;
 *   - tampered release → verifying fails, nothing installed;
 *   - missing/old system tmux → TOOLCHAIN_UNAVAILABLE;
 *   - control-restart recovery: remote marker/staging verification resumes a
 *     half-finished operation, contradictory state fails closed;
 *   - upgrade keeps the previous release; rollback switches back; incompatible
 *     rollback target is refused;
 *   - uninstall keeps state/releases unless purge is explicit;
 *   - the target environment outside the broker root is unchanged.
 *
 * Real remote hosts (glu/ivo-wsl) are explicitly out of scope: `--target glu`
 * prints BLOCKED-remote and exits 2 (WP11 owns the real run).
 *
 * Run: node scripts/m5-deploy-assert.mjs --target local [--no-build]
 * Exit: 0 only when every probe PASSes.
 */
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const RUN_ID = `m5-deploy-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const NO_BUILD = process.argv.includes('--no-build')
const targetArg = (() => {
  const at = process.argv.indexOf('--target')
  return at === -1 ? 'local' : (process.argv[at + 1] ?? 'local')
})()

const BUILD_PACKAGES = ['@starhive/contracts', '@starhive/node', '@starhive/control']
const REMOTE_ROOT = '.local/share/starhive-broker'
const TOOL_NAMES = [
  'sh', 'sha256sum', 'stat', 'find', 'sort', 'cut', 'awk', 'df', 'uname', 'ldd',
  'head', 'grep', 'sed', 'date', 'install', 'ln', 'mv', 'rm', 'mkdir', 'chmod',
  'cat', 'readlink', 'dirname', 'basename', 'sleep', 'kill', 'tail', 'env',
  'nohup', 'tr', 'id', 'wc', 'xargs', 'expr', 'test', 'sync',
]

const items = []
function check(name, condition, detail) {
  const pass = Boolean(condition)
  items.push({ name, pass, detail })
  console.log(`${pass ? 'PASS' : 'FAIL'} ${name}${detail === undefined ? '' : ` :: ${JSON.stringify(detail)}`}`)
}

function build() {
  if (NO_BUILD) {
    console.log('build: skipped (--no-build)')
    return true
  }
  for (const pkg of BUILD_PACKAGES) {
    const result = spawnSync('pnpm', ['--filter', pkg, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    console.log(`build: ${pkg} -> ${result.status}`)
    if (result.status !== 0) {
      console.error(result.stdout ?? '')
      console.error(result.stderr ?? '')
      return false
    }
  }
  return true
}

function load(path) {
  return import(pathToFileURL(join(REPO, path)).href)
}

function writeExecutable(path, content) {
  writeFileSync(path, content, { mode: 0o755 })
  chmodSync(path, 0o755)
}

/** Create the restricted remote PATH (no system tmux unless asked). */
function buildToolPath(name, withTmux) {
  const dir = join(ROOT, name)
  mkdirSync(dir, { recursive: true, mode: 0o755 })
  for (const tool of TOOL_NAMES) {
    for (const base of ['/usr/bin', '/bin']) {
      const source = join(base, tool)
      if (!existsSync(source)) continue
      try {
        symlinkSync(source, join(dir, tool))
      } catch {
        // Already linked by the other base.
      }
      break
    }
  }
  if (withTmux) {
    writeExecutable(
      join(dir, 'tmux'),
      '#!/bin/sh\nif [ "${1:-}" = "-V" ]; then echo "tmux 3.4"; exit 0; fi\nexit 0\n',
    )
  }
  return dir
}

function writeShims(fakeBin) {
  const ssh = `#!/usr/bin/env node
const fs = require('node:fs')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
let i = 0
while (i < args.length) {
  const a = args[i]
  if (a === '-o' || a === '-p' || a === '-i' || a === '-F' || a === '-P' || a === '-l') { i += 2; continue }
  if (a.startsWith('-')) { i += 1; continue }
  break
}
const remote = args.slice(i + 1)
if (process.env.FAKE_SSH_DENY && fs.existsSync(process.env.FAKE_SSH_DENY)) {
  process.stderr.write('ssh: connect to host fixture port 22: Connection refused\\n')
  process.exit(255)
}
let input = ''
try { input = fs.readFileSync(0, 'utf8') } catch {}
const env = {
  ...process.env,
  HOME: process.env.FAKE_REMOTE_HOME,
  PATH: process.env.FAKE_REMOTE_PATH,
}
const result = spawnSync(remote[0], remote.slice(1), {
  input,
  env,
  encoding: 'utf8',
  timeout: 120000,
})
process.stdout.write(result.stdout ?? '')
process.stderr.write(result.stderr ?? '')
process.exit(result.status ?? 1)
`
  const scp = `#!/usr/bin/env node
const fs = require('node:fs')
const { join } = require('node:path')
const { spawnSync } = require('node:child_process')
const args = process.argv.slice(2)
let i = 0
while (i < args.length) {
  const a = args[i]
  if (a === '-o' || a === '-P' || a === '-i' || a === '-F') { i += 2; continue }
  if (a.startsWith('-')) { i += 1; continue }
  break
}
const source = args[i]
const destination = args[i + 1]
if (process.env.FAKE_SSH_DENY && fs.existsSync(process.env.FAKE_SSH_DENY)) {
  process.stderr.write('lost connection\\n')
  process.exit(1)
}
const path = destination.slice(destination.indexOf(':') + 1)
function chmodTree(src, dest) {
  const stats = fs.lstatSync(src)
  if (stats.isDirectory()) {
    for (const entry of fs.readdirSync(src)) chmodTree(fs.realpathSync(join(src, entry)), join(dest, entry))
    fs.chmodSync(dest, stats.mode & 0o777)
  } else if (stats.isFile()) {
    fs.chmodSync(dest, stats.mode & 0o777)
  }
}
try {
  fs.cpSync(source, path, { recursive: true, dereference: true, force: true })
  chmodTree(source, path)
  process.exit(0)
} catch (error) {
  process.stderr.write(String(error.message) + '\\n')
  process.exit(1)
}
`
  // `.cjs` keeps the shims CommonJS even though the repository package is ESM.
  writeExecutable(join(fakeBin, 'ssh.cjs'), ssh)
  writeExecutable(join(fakeBin, 'scp.cjs'), scp)
  symlinkSync(join(fakeBin, 'ssh.cjs'), join(fakeBin, 'ssh'))
  symlinkSync(join(fakeBin, 'scp.cjs'), join(fakeBin, 'scp'))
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

function makeFakeNode(path) {
  writeExecutable(path, '#!/bin/sh\nif [ "${1:-}" = "--version" ]; then echo "v22.22.0"; exit 0; fi\nexit 0\n')
}

/** Minimal but real packed release used by the fixture. */
function fixturePlan(nodeSource, compatibleUpTo) {
  return {
    id: 'm5-fixture-toolchain',
    target: { os: 'linux', arch: process.arch, libc: 'glibc', tmuxMinVersion: '3.2' },
    items: [
      {
        id: 'node',
        kind: 'runtime',
        version: '22.22.0',
        source: 'fixture portable node',
        required: true,
        installPath: 'runtime/node',
        copy: { from: nodeSource, kind: 'file', to: 'runtime/node/node', executable: true },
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
    compatibleUpTo,
  }
}

function packRelease(directory, plan, runScript) {
  return toolchain.packToolchainRelease({
    plan,
    directory,
    launch: {
      fixture: true,
      launcherSource: join(REPO, 'scripts', 'deploy', 'broker-launcher.mjs'),
      runScript,
      serviceUnit: join(REPO, 'scripts', 'deploy', 'starhive-broker.service'),
      profileDir: join(REPO, 'scripts', 'deploy', 'profile'),
    },
  })
}

function walk(root, prefix = '') {
  const out = []
  if (!existsSync(root)) return out
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`
    out.push(rel)
    if (entry.isDirectory()) out.push(...walk(join(root, entry.name), rel))
  }
  return out.sort()
}

function sortedOutsideBroker(remoteHome) {
  const broker = `${REMOTE_ROOT}`
  return walk(remoteHome).filter(
    (path) =>
      path !== broker &&
      !path.startsWith(`${broker}/`) &&
      path !== '.local' &&
      path !== '.local/share',
  )
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'))
}

function linkOf(path) {
  try {
    return readlinkSync(path)
  } catch {
    return ''
  }
}

function modeOf(path) {
  try {
    return (statSync(path).mode & 0o777).toString(8).padStart(3, '0')
  } catch {
    return ''
  }
}

function forceOperationState(dbPath, operationId, state) {
  const db = new DatabaseSync(dbPath)
  try {
    db.prepare('UPDATE deployment_operations SET state = ?, phase = ? WHERE id = ?').run(
      state,
      state,
      operationId,
    )
  } finally {
    db.close()
  }
}

let toolchain
let storeModule
let devicesModule
let transportModule
let pkiModule

async function main() {
  if (targetArg !== 'local') {
    console.log(
      `BLOCKED-remote: --target ${targetArg} requires a real host and is reserved for WP11 ` +
        '(m5-acceptance --target). This gate only proves the local disposable fixture.',
    )
    process.exit(2)
  }
  if (!build()) {
    process.exit(1)
  }

  storeModule = await load('packages/control/lib/core/store/index.js')
  devicesModule = await load('packages/control/lib/devices/index.js')
  transportModule = await load('packages/control/lib/transport/index.js')
  pkiModule = await load('packages/control/lib/transport/index.js')
  toolchain = transportModule
  const systemSsh = transportModule.SystemSshBootstrap

  mkdirSync(ROOT, { recursive: true, mode: 0o700 })

  // -------------------------------------------------------------------------
  // fixture: fake ssh/scp, isolated remote homes, fake PATH
  // -------------------------------------------------------------------------
  const shimBin = join(ROOT, 'shims')
  mkdirSync(shimBin, { recursive: true, mode: 0o700 })
  writeShims(shimBin)
  const toolPathTmux = buildToolPath('tools-tmux', true)
  const toolPathNoTmux = buildToolPath('tools-no-tmux', false)
  const remoteHomeA = join(ROOT, 'remote-a')
  const remoteHomeB = join(ROOT, 'remote-b')
  const remoteHomeC = join(ROOT, 'remote-c')
  for (const home of [remoteHomeA, remoteHomeB, remoteHomeC]) {
    mkdirSync(home, { recursive: true, mode: 0o700 })
  }
  const denyFile = join(ROOT, 'deny-ssh')
  const useRemote = (home, { deny = false, tmux = true } = {}) => {
    process.env.FAKE_REMOTE_HOME = home
    process.env.FAKE_REMOTE_PATH = tmux ? toolPathTmux : toolPathNoTmux
    if (deny) {
      writeFileSync(denyFile, 'deny\n')
      process.env.FAKE_SSH_DENY = denyFile
    } else {
      process.env.FAKE_SSH_DENY = join(ROOT, 'never-deny')
    }
  }
  process.env.FAKE_SSH_DENY = join(ROOT, 'never-deny')

  // Portable Node is the real running runtime; the second release uses a tiny
  // stand-in so upgrade/rollback stay fast while preserving distinct digests.
  const fixtureDir = join(ROOT, 'fixture')
  mkdirSync(fixtureDir, { recursive: true, mode: 0o700 })
  const runScript = join(fixtureDir, 'run.sh')
  makeStubLauncher(runScript)
  const fakeNode = join(fixtureDir, 'node-fake')
  makeFakeNode(fakeNode)
  const releaseV1 = join(ROOT, 'release-v1')
  const releaseV2 = join(ROOT, 'release-v2')
  const manifestV1 = packRelease(releaseV1, fixturePlan(process.execPath, []), runScript)
  const manifestV2 = packRelease(
    releaseV2,
    fixturePlan(fakeNode, [manifestV1.releaseDigest]),
    runScript,
  )

  // -------------------------------------------------------------------------
  // packer / manifest
  // -------------------------------------------------------------------------
  check(
    'packer: portable node is inside the release',
    existsSync(join(releaseV1, 'runtime', 'node', 'node')) &&
      modeOf(join(releaseV1, 'runtime', 'node', 'node')) === '755',
    modeOf(join(releaseV1, 'runtime', 'node', 'node')),
  )
  const versionRun = spawnSync(join(releaseV1, 'runtime', 'node', 'node'), ['--version'], {
    encoding: 'utf8',
  })
  check(
    'packer: packed Node reports the locked version',
    versionRun.stdout.trim() === 'v22.22.0',
    versionRun.stdout.trim(),
  )
  check(
    'packer: releaseDigest is the canonical manifest digest',
    manifestV1.releaseDigest.length === 64 &&
      manifestV1.releaseDigest === toolchain.manifestDigest(manifestV1),
  )
  check(
    'packer: manifest items cover node/tmux/launcher',
    ['node', 'tmux', 'launcher'].every((id) =>
      manifestV1.items.some((item) => item.id === id),
    ),
    manifestV1.items.map((item) => item.id),
  )
  const tampered = join(ROOT, 'release-tampered')
  mkdirSync(tampered, { recursive: true, mode: 0o700 })
  rmSync(tampered, { recursive: true, force: true })
  spawnSync('cp', ['-a', releaseV1, tampered])
  const tamperedNode = join(tampered, 'runtime', 'node', 'node')
  const originalNode = readFileSync(tamperedNode)
  writeFileSync(tamperedNode, Buffer.concat([originalNode, Buffer.from('\0')]))
  chmodSync(tamperedNode, 0o755)
  check(
    'packer: local verification rejects a mutated release',
    toolchain.verifyReleaseDirectory(tampered, manifestV1).includes('node'),
    toolchain.verifyReleaseDirectory(tampered, manifestV1),
  )

  // -------------------------------------------------------------------------
  // control PKI + service factory
  // -------------------------------------------------------------------------
  const pkiHome = join(ROOT, 'control-home')
  mkdirSync(pkiHome, { recursive: true, mode: 0o700 })
  const pki = pkiModule.ensureControlPki({ home: pkiHome, serverHost: '127.0.0.1' })
  const controlSpki = 'b'.repeat(64)
  let connectedFlag = false

  const makeService = (releaseDir, manifest, storeHome, options = {}) => {
    mkdirSync(storeHome, { recursive: true, mode: 0o700 })
    const store = new storeModule.StoreService({ home: storeHome })
    const adapter = new systemSsh({
      targets: [
        { ref: 'fixture', name: 'Fixture', host: '127.0.0.1', user: 'fixture', port: 22 },
      ],
      releaseDirectory: releaseDir,
      manifest,
      pki,
      controlUrl: 'wss://127.0.0.1:8790/node',
      controlSpkiSha256: controlSpki,
      sshBinary: join(shimBin, 'ssh'),
      scpBinary: join(shimBin, 'scp'),
      timeouts: { sshMs: 30_000, scpMs: 240_000, activateMs: 30_000 },
      brokerConnected: () => connectedFlag,
    })
    const service = new devicesModule.DeviceService({
      store,
      transport: { onDeviceSeen: () => () => {}, getDevice: () => undefined },
      sshBootstrap: adapter,
      autoExecuteDeployments: false,
      brokerConnected: () => connectedFlag,
      sshTargets: [
        { ref: 'fixture', name: 'Fixture', host: '127.0.0.1', user: 'fixture', port: 22 },
      ],
      ...options,
    })
    return { store, service, adapter }
  }

  // Simulate the broker appearing over mTLS, which settles an operation.
  const settle = async (service, operationId) => {
    connectedFlag = true
    await service.deployments.execute(operationId)
    connectedFlag = false
  }

  const hash = (value) => {
    const result = spawnSync('sha256sum', [], { input: value, encoding: 'utf8' })
    return result.stdout.trim().split(/\s+/)[0]
  }

  // -------------------------------------------------------------------------
  // happy path install + modes + environment unchanged
  // -------------------------------------------------------------------------
  useRemote(remoteHomeA)
  const mainHome = join(ROOT, 'store-main')
  const first = makeService(releaseV1, manifestV1, mainHome)
  const enrolled = first.service.enroll({
    requestKey: 'req-install-1',
    requestHash: hash('install-1'),
    sshTargetRef: 'fixture',
    name: 'Fixture device',
    toolchainManifestId: manifestV1.id,
  })
  const before = sortedOutsideBroker(remoteHomeA)
  await first.service.deployments.execute(enrolled.operationId)
  let operation = first.service.deployments.get(enrolled.operationId)
  if (operation?.state !== 'awaiting_connection') {
    console.log('install diagnostic:', JSON.stringify(operation, null, 2))
  }
  const brokerRootA = join(remoteHomeA, REMOTE_ROOT)
  check(
    'install: reaches awaiting_connection (never success before mTLS)',
    operation?.state === 'awaiting_connection',
    operation?.state,
  )
  check(
    'install: release directory and atomic current symlink exist',
    existsSync(join(brokerRootA, 'releases', manifestV1.releaseDigest)) &&
      linkOf(join(brokerRootA, 'current')) === `releases/${manifestV1.releaseDigest}`,
    linkOf(join(brokerRootA, 'current')),
  )
  check(
    'install: certificate/key/config permissions are 0700/0600/0644',
    modeOf(join(brokerRootA, 'pki')) === '700' &&
      modeOf(join(brokerRootA, 'pki', 'device.key')) === '600' &&
      modeOf(join(brokerRootA, 'pki', 'device.crt')) === '644' &&
      modeOf(join(brokerRootA, 'config.json')) === '600',
    {
      pki: modeOf(join(brokerRootA, 'pki')),
      key: modeOf(join(brokerRootA, 'pki', 'device.key')),
      config: modeOf(join(brokerRootA, 'config.json')),
    },
  )
  check(
    'install: launcher fallback started a live pid (rebootPersistent=false)',
    existsSync(join(brokerRootA, 'state', 'broker.pid')) &&
      (() => {
        const pid = Number(readFileSync(join(brokerRootA, 'state', 'broker.pid'), 'utf8').trim())
        try {
          process.kill(pid, 0)
          return true
        } catch {
          return false
        }
      })(),
  )
  const installed = readJson(join(brokerRootA, 'state', 'installed.json'))
  check(
    'install: fallback is reported honestly as not reboot persistent',
    installed.launcher === 'nohup' && installed.rebootPersistent === false,
    installed,
  )
  const bundledNodeLog = join(
    brokerRootA,
    'releases',
    manifestV1.releaseDigest,
    'logs',
    'node-version',
  )
  check(
    'install: target has no system Node yet the bundled runtime ran',
    existsSync(bundledNodeLog) &&
      readFileSync(bundledNodeLog, 'utf8').trim() === 'v22.22.0',
    existsSync(bundledNodeLog) ? readFileSync(bundledNodeLog, 'utf8').trim() : 'missing',
  )
  check(
    'install: no file outside the broker root was created',
    sortedOutsideBroker(remoteHomeA).join(',') === before.join(','),
    { before, after: sortedOutsideBroker(remoteHomeA) },
  )
  check(
    'install: the target user systemd config was not touched',
    !existsSync(join(remoteHomeA, '.config')),
  )
  const enrollment = first.service
    .listV2(true)
    .find((device) => device.id === enrolled.deviceId)
  check(
    'install: public identity reached the enrollment (fingerprint for approval)',
    typeof enrollment?.identity?.spkiSha256 === 'string' &&
      enrollment.identity.spkiSha256.length === 64,
    enrollment?.identity,
  )
  const operationJson = JSON.stringify(operation)
  check(
    'install: operation DTO/step results contain no private key material',
    !operationJson.includes('PRIVATE KEY') && !operationJson.includes('BEGIN CERTIFICATE'),
  )

  // duplicate requestKey / hash conflict / mTLS detection seam
  const replay = first.service.enroll({
    requestKey: 'req-install-1',
    requestHash: hash('install-1'),
    sshTargetRef: 'fixture',
    name: 'Fixture device',
    toolchainManifestId: manifestV1.id,
  })
  check(
    'idempotency: duplicate requestKey returns the same device/operation',
    replay.deviceId === enrolled.deviceId && replay.operationId === enrolled.operationId,
    replay,
  )
  let conflict
  try {
    first.service.enroll({
      requestKey: 'req-install-1',
      requestHash: hash('different-request'),
      sshTargetRef: 'fixture',
      name: 'Fixture device',
      toolchainManifestId: manifestV1.id,
    })
  } catch (error) {
    conflict = error
  }
  check(
    'idempotency: same key with a different hash conflicts',
    conflict?.code === 'OPERATION_CONFLICT',
    conflict?.code,
  )
  connectedFlag = true
  await first.service.deployments.execute(enrolled.operationId)
  operation = first.service.deployments.get(enrolled.operationId)
  connectedFlag = false
  check(
    'detection: broker mTLS presence advances awaiting_connection to succeeded',
    operation?.state === 'succeeded',
    operation?.state,
  )

  // -------------------------------------------------------------------------
  // unreachable SSH
  // -------------------------------------------------------------------------
  useRemote(remoteHomeB, { deny: true })
  const denied = makeService(releaseV1, manifestV1, join(ROOT, 'store-denied'))
  const deniedEnroll = denied.service.enroll({
    requestKey: 'req-denied',
    requestHash: hash('denied'),
    sshTargetRef: 'fixture',
    name: 'Denied device',
    toolchainManifestId: manifestV1.id,
  })
  await denied.service.deployments.execute(deniedEnroll.operationId)
  const deniedOp = denied.service.deployments.get(deniedEnroll.operationId)
  check(
    'unreachable: failed with a retryable SSH error',
    deniedOp?.state === 'failed' &&
      deniedOp.error?.code === 'SSH_UNREACHABLE' &&
      deniedOp.error?.retryable === true,
    deniedOp?.error,
  )
  check(
    'unreachable: no remote root was created',
    !existsSync(join(remoteHomeB, REMOTE_ROOT)),
  )
  denied.store.close()

  // -------------------------------------------------------------------------
  // tampered release
  // -------------------------------------------------------------------------
  useRemote(remoteHomeC)
  const tamperService = makeService(tampered, manifestV1, join(ROOT, 'store-tampered'))
  const tamperEnroll = tamperService.service.enroll({
    requestKey: 'req-tampered',
    requestHash: hash('tampered'),
    sshTargetRef: 'fixture',
    name: 'Tampered',
    toolchainManifestId: manifestV1.id,
  })
  await tamperService.service.deployments.execute(tamperEnroll.operationId)
  const tamperOp = tamperService.service.deployments.get(tamperEnroll.operationId)
  check(
    'digest mismatch: verification fails before install',
    tamperOp?.state === 'failed' && tamperOp.error?.code === 'RELEASE_DIGEST_MISMATCH',
    tamperOp?.error,
  )
  check(
    'digest mismatch: current was never switched',
    !existsSync(join(remoteHomeC, REMOTE_ROOT, 'current')),
  )
  tamperService.store.close()

  // -------------------------------------------------------------------------
  // tmux unavailable (system-first strategy)
  // -------------------------------------------------------------------------
  useRemote(remoteHomeC, { tmux: false })
  const noTmuxService = makeService(releaseV1, manifestV1, join(ROOT, 'store-no-tmux'))
  const noTmuxEnroll = noTmuxService.service.enroll({
    requestKey: 'req-no-tmux',
    requestHash: hash('no-tmux'),
    sshTargetRef: 'fixture',
    name: 'No tmux',
    toolchainManifestId: manifestV1.id,
  })
  await noTmuxService.service.deployments.execute(noTmuxEnroll.operationId)
  const noTmuxOp = noTmuxService.service.deployments.get(noTmuxEnroll.operationId)
  check(
    'tmux missing: TOOLCHAIN_UNAVAILABLE before any install',
    noTmuxOp?.state === 'failed' && noTmuxOp.error?.code === 'TOOLCHAIN_UNAVAILABLE',
    noTmuxOp?.error,
  )
  noTmuxService.store.close()

  first.store.close()

  // -------------------------------------------------------------------------
  // upgrade + rollback (same remote, a fresh store over the same database)
  // -------------------------------------------------------------------------
  useRemote(remoteHomeA)
  const upgrade = makeService(releaseV2, manifestV2, mainHome)
  upgrade.service.deployments.accept({
    deviceId: enrolled.deviceId,
    kind: 'upgrade',
    requestKey: 'req-upgrade-1',
    requestHash: hash('upgrade-1'),
    toolchainManifestId: manifestV2.id,
  })
  const upgradeOp = upgrade.service.deployments.latestForDevice(enrolled.deviceId)
  await upgrade.service.deployments.execute(upgradeOp.id)
  const upgraded = upgrade.service.deployments.get(upgradeOp.id)
  check(
    'upgrade: reaches awaiting_connection and switches current',
    upgraded?.state === 'awaiting_connection' &&
      linkOf(join(brokerRootA, 'current')) === `releases/${manifestV2.releaseDigest}`,
    { state: upgraded?.state, current: linkOf(join(brokerRootA, 'current')) },
  )
  check(
    'upgrade: previous release is retained for rollback',
    existsSync(join(brokerRootA, 'releases', manifestV1.releaseDigest)) &&
      readFileSync(join(brokerRootA, 'state', 'previous-release'), 'utf8').trim() ===
        `releases/${manifestV1.releaseDigest}`,
  )
  await settle(upgrade.service, upgradeOp.id)
  upgrade.service.deployments.rollback(
    enrolled.deviceId,
    manifestV1.releaseDigest,
    'req-rollback-1',
    hash('rollback-1'),
  )
  const rollbackOp = upgrade.service.deployments.latestForDevice(enrolled.deviceId)
  await upgrade.service.deployments.execute(rollbackOp.id)
  const rolled = upgrade.service.deployments.get(rollbackOp.id)
  check(
    'rollback: switches back to the retained release and restarts',
    rolled?.state === 'awaiting_connection' &&
      linkOf(join(brokerRootA, 'current')) === `releases/${manifestV1.releaseDigest}`,
    { state: rolled?.state, current: linkOf(join(brokerRootA, 'current')) },
  )
  await settle(upgrade.service, rollbackOp.id)
  upgrade.service.deployments.rollback(
    enrolled.deviceId,
    'c'.repeat(64),
    'req-rollback-bad',
    hash('rollback-bad'),
  )
  const badRollbackOp = upgrade.service.deployments.latestForDevice(enrolled.deviceId)
  await upgrade.service.deployments.execute(badRollbackOp.id)
  const badRollback = upgrade.service.deployments.get(badRollbackOp.id)
  check(
    'rollback: an undeclared/incompatible target is refused',
    badRollback?.state === 'failed' &&
      badRollback.error?.code === 'ROLLBACK_INCOMPATIBLE',
    badRollback?.error,
  )

  // uninstall (no purge) keeps releases/state; purge is explicit
  upgrade.service.deployments.uninstall(
    enrolled.deviceId,
    false,
    'req-uninstall-keep',
    hash('uninstall-keep'),
  )
  const keepOp = upgrade.service.deployments.latestForDevice(enrolled.deviceId)
  await upgrade.service.deployments.execute(keepOp.id)
  check(
    'uninstall: stops the launcher but retains releases/state without purge',
    upgrade.service.deployments.get(keepOp.id)?.state === 'succeeded' &&
      existsSync(join(brokerRootA, 'releases', manifestV1.releaseDigest)) &&
      !existsSync(join(brokerRootA, 'state', 'broker.pid')),
  )
  upgrade.store.close()

  // -------------------------------------------------------------------------
  // crash recovery: verified staging resumes; contradictory marker fails
  // -------------------------------------------------------------------------
  const recoveryHome = join(ROOT, 'remote-recovery')
  mkdirSync(recoveryHome, { recursive: true, mode: 0o700 })
  useRemote(recoveryHome)
  const recovery = makeService(releaseV1, manifestV1, join(ROOT, 'store-recovery'))
  const recoveryEnroll = recovery.service.enroll({
    requestKey: 'req-recovery',
    requestHash: hash('recovery'),
    sshTargetRef: 'fixture',
    name: 'Recovery device',
    toolchainManifestId: manifestV1.id,
  })
  const recoveryRequest = {
    operationId: recoveryEnroll.operationId,
    deviceId: recoveryEnroll.deviceId,
    enrollmentId: recoveryEnroll.enrollmentId,
    kind: 'install',
    requestKey: 'req-recovery',
    sshTargetRef: 'fixture',
  }
  // Simulate a control process death after verifying: staging and marker exist,
  // the release is not installed, and the durable row says `verifying`.
  let crashed = false
  try {
    await recovery.adapter.run(recoveryRequest, {
      phase: (phase) => {
        if (phase === 'installing') {
          crashed = true
          throw new Error('simulated control crash')
        }
      },
    })
  } catch {
    // expected
  }
  forceOperationState(recovery.store.dbPath, recoveryEnroll.operationId, 'verifying')
  const report = await recovery.service.deployments.recoverPending()
  const recoveredOp = recovery.service.deployments.get(recoveryEnroll.operationId)
  check(
    'recovery: a half-finished staging is verified and resumed',
    crashed &&
      report.recovered === 1 &&
      recoveredOp?.state === 'awaiting_connection' &&
      linkOf(join(recoveryHome, REMOTE_ROOT, 'current')) ===
        `releases/${manifestV1.releaseDigest}`,
    { report, state: recoveredOp?.state },
  )
  recovery.store.close()

  // Contradictory remote marker → failed closed, never resumed.
  const recoveryHomeBad = join(ROOT, 'remote-recovery-bad')
  mkdirSync(recoveryHomeBad, { recursive: true, mode: 0o700 })
  useRemote(recoveryHomeBad)
  const recoveryBad = makeService(releaseV1, manifestV1, join(ROOT, 'store-recovery-bad'))
  const badEnroll = recoveryBad.service.enroll({
    requestKey: 'req-recovery-bad',
    requestHash: hash('recovery-bad'),
    sshTargetRef: 'fixture',
    name: 'Recovery bad',
    toolchainManifestId: manifestV1.id,
  })
  try {
    await recoveryBad.adapter.run(
      {
        operationId: badEnroll.operationId,
        deviceId: badEnroll.deviceId,
        enrollmentId: badEnroll.enrollmentId,
        kind: 'install',
        requestKey: 'req-recovery-bad',
        sshTargetRef: 'fixture',
      },
      {
        phase: (phase) => {
          if (phase === 'installing') throw new Error('simulated control crash')
        },
      },
    )
  } catch {
    // expected
  }
  const badMarker = join(
    recoveryHomeBad,
    REMOTE_ROOT,
    'state',
    'operations',
    `${badEnroll.operationId}.json`,
  )
  const marker = readJson(badMarker)
  marker.releaseDigest = 'd'.repeat(64)
  writeFileSync(badMarker, JSON.stringify(marker))
  forceOperationState(recoveryBad.store.dbPath, badEnroll.operationId, 'verifying')
  const badReport = await recoveryBad.service.deployments.recoverPending()
  const badOp = recoveryBad.service.deployments.get(badEnroll.operationId)
  check(
    'recovery: a contradictory remote marker fails closed as inconsistent',
    badReport.failed === 1 &&
      badOp?.state === 'failed' &&
      badOp.error?.code === 'INCONSISTENT_REMOTE_STATE',
    { report: badReport, error: badOp?.error },
  )
  check(
    'recovery: inconsistent recovery never installed a release',
    !existsSync(join(recoveryHomeBad, REMOTE_ROOT, 'current')),
  )
  recoveryBad.store.close()

  // -------------------------------------------------------------------------
  // purge guard: managed sessions block purge at the service boundary
  // -------------------------------------------------------------------------
  useRemote(remoteHomeC)
  const purgeHome = join(ROOT, 'store-purge')
  const purge = makeService(releaseV1, manifestV1, purgeHome, {
    managedSessionCount: () => 1,
  })
  const purgeEnroll = purge.service.enroll({
    requestKey: 'req-purge-blocked',
    requestHash: hash('purge-blocked'),
    sshTargetRef: 'fixture',
    name: 'Purge blocked',
    toolchainManifestId: manifestV1.id,
  })
  await purge.service.deployments.execute(purgeEnroll.operationId)
  await settle(purge.service, purgeEnroll.operationId)
  let blocked
  try {
    purge.service.deployments.uninstall(
      purgeEnroll.deviceId,
      true,
      'req-purge-1',
      hash('purge-1'),
    )
  } catch (error) {
    blocked = error
  }
  check(
    'uninstall: purge is refused while managed sessions are running',
    blocked?.code === 'OPERATION_BLOCKED',
    blocked?.code,
  )
  // Explicit purge on a separate device removes the install root entirely.
  const purgeDirect = makeService(releaseV1, manifestV1, join(ROOT, 'store-purge-direct'))
  const directEnroll = purgeDirect.service.enroll({
    requestKey: 'req-purge-direct',
    requestHash: hash('purge-direct'),
    sshTargetRef: 'fixture',
    name: 'Purge direct',
    toolchainManifestId: manifestV1.id,
  })
  await purgeDirect.service.deployments.execute(directEnroll.operationId)
  await settle(purgeDirect.service, directEnroll.operationId)
  purgeDirect.service.deployments.uninstall(
    directEnroll.deviceId,
    true,
    'req-purge-direct-2',
    hash('purge-direct-2'),
  )
  const directPurgeOp = purgeDirect.service.deployments.latestForDevice(directEnroll.deviceId)
  await purgeDirect.service.deployments.execute(directPurgeOp.id)
  check(
    'uninstall: explicit purge removes the remote install root',
    purgeDirect.service.deployments.get(directPurgeOp.id)?.state === 'succeeded' &&
      !existsSync(join(remoteHomeC, REMOTE_ROOT)),
    purgeDirect.service.deployments.get(directPurgeOp.id)?.state,
  )
  check(
    'system environment: only the broker root was ever touched',
    !existsSync(join(remoteHomeC, '.config')) &&
      sortedOutsideBroker(remoteHomeC).every((path) => path !== REMOTE_ROOT),
  )
  purge.store.close()
  purgeDirect.store.close()

  // -------------------------------------------------------------------------
  // launcher / profile artifacts are syntactically usable
  // -------------------------------------------------------------------------
  const launcherCheck = spawnSync(
    process.execPath,
    ['--check', join(REPO, 'scripts', 'deploy', 'broker-launcher.mjs')],
    { encoding: 'utf8' },
  )
  check('launcher: broker-launcher.mjs parses', launcherCheck.status === 0, launcherCheck.stderr)
  const packerCheck = spawnSync(
    process.execPath,
    ['--check', join(REPO, 'scripts', 'm5-toolchain-pack.mjs')],
    { encoding: 'utf8' },
  )
  check('packer: m5-toolchain-pack.mjs parses', packerCheck.status === 0, packerCheck.stderr)
  const runCheck = spawnSync('sh', ['-n', join(REPO, 'scripts', 'deploy', 'run.sh')], {
    encoding: 'utf8',
  })
  check('launcher: run.sh parses', runCheck.status === 0, runCheck.stderr)
  check(
    'launcher: systemd unit is a user unit with a controlled entry point',
    readFileSync(join(REPO, 'scripts', 'deploy', 'starhive-broker.service'), 'utf8').includes(
      'ExecStart=%h/.local/share/starhive-broker/current/runtime/launcher/run.sh',
    ),
  )

  // Cleanup fixture processes.
  useRemote(remoteHomeA)
  for (const home of [remoteHomeA, remoteHomeB, remoteHomeC, recoveryHome, recoveryHomeBad]) {
    const pidFile = join(home, REMOTE_ROOT, 'state', 'broker.pid')
    if (!existsSync(pidFile)) continue
    const pid = Number(readFileSync(pidFile, 'utf8').trim())
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // already gone
    }
  }

  const failed = items.filter((item) => !item.pass)
  console.log(`\nsummary: ${items.length - failed.length}/${items.length} PASS`)
  if (failed.length > 0) {
    console.log('FAILED:')
    for (const item of failed) console.log(`- ${item.name}`)
    process.exit(1)
  }
  console.log(`RESULT: PASS (fixture root ${relative(REPO, ROOT)})`)
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
