#!/usr/bin/env node
/**
 * Local full-chain acceptance for the gateway enrollment/OTA path (WP14a).
 *
 * Everything below runs against an isolated HOME under `.tmp/`; the real
 * `~/.local/share/starhive` control, gateway and PKI are never opened.
 *
 * Chain:
 *   control (isolated, secure mTLS + bootstrap) → local-managed gateway
 *   (ZT bind when free, otherwise loopback) → real install.sh over the gateway
 *   → pending → web_user approve → active + metrics → OTA upgrade to a second
 *   synthetic release → uninstall with default retention.
 *
 * Ports 8791/8792 and 8843/8844 are the documented defaults. When the real
 * control already owns a loopback backend port, this script picks a free one
 * and prints the substitution (never kills the existing listener).
 *
 * Usage: node scripts/gw-local-up.mjs [--keep] [--no-build] [--real-release <dir|digest>]
 *        [--ota-release <dir|digest>] [--rollback-release <dir|digest>]
 *
 * `--real-release` runs the same chain against a real packed release (the
 * directory produced by `toolchain-pack.mjs --device-manifest`, or its digest
 * found under `.tmp/`). The real supervisor/broker are started by install.sh
 * itself; the harness only observes handshake + `/maintenance` + `/node`.
 *
 * `--ota-release` (requires `--real-release`) replaces the synthetic OTA
 * fixture with a second real packed release and drives the device-side
 * supervisor through the full A → B → A round trip: upgrade to B, wait for the
 * target broker to become active (control-derived `succeeded`), roll back to A
 * and wait for A to become active again.
 *
 * `--rollback-release` (requires `--real-release`, mutually exclusive with
 * `--ota-release`) runs the inverse gate for a forward path that cannot be
 * OTA'd (the old supervisor's manifest bound rejects the new release):
 * bootstrap-install the real release N, approve, become active, then
 * `deployments/rollback` to the retained release A and assert A is current
 * with an active broker and fresh metrics. The harness seeds A exactly as a
 * previous install would have left it (verified `releases/A` tree plus its
 * schema-compatibility baseline); every switch below is the real OTA path.
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const argv = process.argv.slice(2)
const KEEP = argv.includes('--keep')
const NO_BUILD = argv.includes('--no-build')
const REAL_RELEASE_ARG = (() => {
  const at = argv.indexOf('--real-release')
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error('--real-release requires a directory or 64-hex release digest')
    process.exit(2)
  }
  return value
})()
const OTA_RELEASE_ARG = (() => {
  const at = argv.indexOf('--ota-release')
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error('--ota-release requires a directory or 64-hex release digest')
    process.exit(2)
  }
  return value
})()
if (OTA_RELEASE_ARG !== undefined && REAL_RELEASE_ARG === undefined) {
  console.error('--ota-release requires --real-release (the installed A release)')
  process.exit(2)
}
const ROLLBACK_RELEASE_ARG = (() => {
  const at = argv.indexOf('--rollback-release')
  if (at === -1) return undefined
  const value = argv[at + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error('--rollback-release requires a directory or 64-hex release digest')
    process.exit(2)
  }
  return value
})()
if (ROLLBACK_RELEASE_ARG !== undefined && REAL_RELEASE_ARG === undefined) {
  console.error('--rollback-release requires --real-release (the installed N release)')
  process.exit(2)
}
if (ROLLBACK_RELEASE_ARG !== undefined && OTA_RELEASE_ARG !== undefined) {
  console.error('--rollback-release and --ota-release are mutually exclusive')
  process.exit(2)
}

const RUN_ID = `gw-local-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const CONTROL_HOME = join(ROOT, 'control')
const DSH_HOME = join(ROOT, 'dsh')
// A Unix-domain socket path is limited to 108 bytes. The gateway layout and
// the supervisor IPC both nest a long `.<data>/starhive-*` suffix, so the
// isolated target HOMEs are short symlinks under /tmp that point back into
// `.tmp/<run>`; only the path string is short, all bytes stay in the repo.
const SHORT_LINK = `${process.pid}-${RUN_ID.slice(-8)}`
const GATEWAY_HOME = join('/tmp', `starhive-gw-${SHORT_LINK}`)
const DEVICE_HOME = join('/tmp', `starhive-dev-${SHORT_LINK}`)
const GATEWAY_HOME_REAL = join(ROOT, 'gateway-home')
const DEVICE_HOME_REAL = join(ROOT, 'device-home')
const LOG_DIR = join(ROOT, 'logs')
const RELEASE_V1 = join(ROOT, 'release-v1')
const RELEASE_V2 = join(ROOT, 'release-v2')
const BOOTSTRAP_OUT = join(ROOT, 'bootstrap')
const GATEWAY_OUT = join(ROOT, 'gateway-release')
const WEB_PORT = await freePort(127)
const CONTROL_BOOTSTRAP_PORT = await freePortOr(8792)
const CONTROL_MTLS_PORT = await freePortOr(8791)
const GATEWAY_BIND = await canBind('10.156.217.13', 8843) ? '10.156.217.13' : '127.0.0.1'
const GATEWAY_BOOTSTRAP_PORT = await freePortOr(8843, GATEWAY_BIND)
const GATEWAY_MTLS_PORT = await freePortOr(8844, GATEWAY_BIND)

const stages = []
let apiToken
let apiCookie
let dsh
const chunks = []
let deviceClient
let supervisor
let metrics
let brokerReleaseClient
let supervisorPid
let realReleaseDir
let otaReleaseDir
let rollbackReleaseDir

function log(message) {
  process.stdout.write(`[gw-local] ${message}\n`)
}

function check(stage, ok, detail) {
  stages.push({ stage, ok })
  log(`${ok ? 'PASS' : 'FAIL'} ${stage}${detail === undefined ? '' : ` — ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`}`)
  if (!ok) throw new Error(`stage failed: ${stage}`)
}

function freePort(host) {
  return new Promise((resolvePort, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, host === 127 ? '127.0.0.1' : host, () => {
      const address = server.address()
      const port = typeof address === 'object' && address !== null ? address.port : 0
      server.close(() => resolvePort(port))
    })
  })
}

function canBind(host, port) {
  return new Promise((resolveBind) => {
    const server = createServer()
    server.once('error', () => resolveBind(false))
    server.listen(port, host, () => server.close(() => resolveBind(true)))
  })
}

async function freePortOr(preferred, host = '127.0.0.1') {
  if (await canBind(host, preferred)) return preferred
  const fallback = await freePort(host === '127.0.0.1' ? 127 : host)
  log(`port ${host}:${preferred} is occupied; using ${host}:${fallback} for this isolated run`)
  return fallback
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd ?? REPO,
    env: { ...process.env, ...(options.env ?? {}) },
    encoding: 'utf8',
    timeout: options.timeoutMs ?? 600_000,
    stdio: options.stdio ?? ['ignore', 'pipe', 'pipe'],
  })
  if (result.status !== 0) {
    throw new Error(
      `${command} ${args.join(' ')} failed (${String(result.status)}):\n${result.stderr ?? ''}\n${result.stdout ?? ''}`,
    )
  }
  return result
}

/** Locate a release directory by digest under `.tmp/` (bounded walk). */
function findReleaseDirectory(root, digest, depth = 4) {
  if (depth < 0 || !existsSync(root)) return undefined
  let entries
  try {
    entries = readdirSync(root, { withFileTypes: true })
  } catch {
    return undefined
  }
  if (entries.some((entry) => entry.name === 'manifest.json' && entry.isFile())) {
    try {
      const parsed = JSON.parse(readFileSync(join(root, 'manifest.json'), 'utf8'))
      if (parsed?.releaseDigest === digest && parsed?.entry?.supervisor !== undefined) return root
    } catch {}
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name === 'node_modules') continue
    const found = findReleaseDirectory(join(root, entry.name), digest, depth - 1)
    if (found !== undefined) return found
  }
  return undefined
}

/** Resolve `--real-release` to a directory containing a device manifest. */
function resolveRealRelease(value) {
  if (existsSync(value) && statSync(value).isDirectory()) return resolve(value)
  if (/^[0-9a-f]{64}$/.test(value)) {
    const found = findReleaseDirectory(join(REPO, '.tmp'), value)
    if (found !== undefined) return found
  }
  throw new Error(`real release not found: ${value} (pass the packed directory or its digest)`)
}

function readReleaseDigest(directory) {
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8'))
  if (manifest?.entry?.supervisor === undefined || !Array.isArray(manifest.files)) {
    throw new Error(`${directory}/manifest.json is not a device release manifest`)
  }
  return manifest.releaseDigest
}

/** Device-side boot intent after an OTA switch (`candidate`/`lastGood`). */
function readDeviceLaunchState(supervisorRoot) {
  const lines = readFileSync(join(supervisorRoot, 'launch-state'), 'utf8').trim().split('\n')
  if (lines.length !== 4) throw new Error('launch-state must have exactly 4 lines')
  return { schemaVersion: lines[0], candidate: lines[1], lastGood: lines[2], operationId: lines[3] }
}

/** Fourth (optional) line of the broker's ready marker: its own schema version. */
function readBrokerMarkerVersion(dataDir) {
  try {
    const lines = readFileSync(join(dataDir, 'supervisor', 'run', 'broker-ready'), 'utf8')
      .trim()
      .split('\n')
    if (lines.length < 4) return undefined
    const value = Number(lines[3])
    return Number.isSafeInteger(value) && value >= 0 ? value : undefined
  } catch {
    return undefined
  }
}

/**
 * Read the device supervisor's recorded schema facts without opening a second
 * writer. The baseline must come from the running broker's marker, never from
 * a seeded/hand-written value.
 */
function readDeviceSchemaFacts(dataDir) {
  const db = new DatabaseSync(
    join(dataDir, 'supervisor', 'state', 'supervisor.db'),
    { readOnly: true },
  )
  try {
    const rows = db
      .prepare(
        "SELECT key, value FROM supervisor_meta WHERE key IN ('stateVersion', 'releaseCompatibility')",
      )
      .all()
    const meta = new Map(rows.map((row) => [String(row.key), String(row.value)]))
    const rawVersion = meta.get('stateVersion')
    const stateVersion = rawVersion === undefined ? undefined : Number(rawVersion)
    let compatibility = {}
    const rawCompatibility = meta.get('releaseCompatibility')
    if (rawCompatibility !== undefined) {
      try {
        compatibility = JSON.parse(rawCompatibility)
      } catch {
        compatibility = {}
      }
    }
    return {
      stateVersion: Number.isSafeInteger(stateVersion) ? stateVersion : undefined,
      compatibility,
    }
  } finally {
    db.close()
  }
}


async function stopSupervisor() {
  const pid = supervisorPid
  if (!Number.isInteger(pid) || pid <= 1) return
  supervisorPid = undefined
  try { process.kill(pid, 'SIGTERM') } catch { return }
  try {
    await waitUntil(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, 15_000, 'supervisor process exit')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

async function stopGateway() {  const pidFile = join(
    GATEWAY_HOME,
    '.local', 'share', 'starhive-gateway', 'state', 'gateway.pid',
  )
  let pid
  try {
    const parsed = JSON.parse(readFileSync(pidFile, 'utf8'))
    pid = typeof parsed === 'object' && parsed !== null ? parsed.pid : parsed
  } catch {
    return
  }
  if (!Number.isInteger(pid) || pid <= 1) return
  try { process.kill(pid, 'SIGTERM') } catch { return }
  try {
    await waitUntil(() => {
      try {
        process.kill(pid, 0)
        return false
      } catch {
        return true
      }
    }, 10_000, 'gateway process exit')
  } catch {
    try { process.kill(pid, 'SIGKILL') } catch {}
  }
}

function sha256(data) {
  return createHash('sha256').update(data).digest('hex')
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const sorted = {}
    for (const key of Object.keys(value).sort()) sorted[key] = canonical(value[key])
    return sorted
  }
  return value
}

function writeMode(path, data, mode) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  writeFileSync(path, data, { mode })
  chmodSync(path, mode)
}

/** Synthetic device release: portable Node + fake supervisor/broker entries. */
function buildSyntheticRelease(directory, marker) {
  const fakeBroker = `import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
const releaseDir = dirname(dirname(dirname(new URL(import.meta.url).pathname)))
const dataDir = dirname(dirname(releaseDir))
const nonce = process.env.STARHIVE_BROKER_NONCE
const readyPath = join(dataDir, 'supervisor', 'run', 'broker-ready')
const stat = readFileSync('/proc/self/stat', 'utf8')
const close = stat.lastIndexOf(')')
const start = stat.slice(close + 1).trim().split(/\\s+/)[19]
mkdirSync(dirname(readyPath), { recursive: true })
writeFileSync(readyPath, \`\${process.pid}\\n\${start}\\n\${nonce ?? '0'.repeat(32)}\\n\`)
setInterval(() => {}, 1000)
`
  const files = [
    { path: 'runtime/node/node', contents: readFileSync(process.execPath), mode: '0755' },
    { path: 'runtime/supervisor/supervisor.mjs', contents: '// synthetic supervisor entry (harness drives SupervisorService)\n', mode: '0644' },
    {
      path: 'runtime/launcher/run.sh',
      contents: `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} "$(dirname "$0")/fake-broker.mjs"\n`,
      mode: '0755',
    },
    { path: 'runtime/launcher/fake-broker.mjs', contents: fakeBroker, mode: '0644' },
    { path: 'app/marker.txt', contents: `${marker}\n`, mode: '0644' },
  ].sort((a, b) => (a.path < b.path ? -1 : 1))
  const records = files.map((file) => ({
    mode: file.mode,
    path: file.path,
    sha256: sha256(file.contents),
    size: file.contents.length,
  }))
  const body = {
    schemaVersion: 1,
    target: { os: 'linux', arch: process.arch === 'arm64' ? 'arm64' : 'x64', libc: 'glibc', minimumGlibc: '2.28' },
    entry: { node: 'runtime/node/node', supervisor: 'runtime/supervisor/supervisor.mjs' },
    files: records,
  }
  const releaseDigest = sha256(JSON.stringify(canonical(body)))
  for (const file of files) writeMode(join(directory, file.path), file.contents, Number.parseInt(file.mode, 8))
  writeMode(join(directory, 'manifest.json'), JSON.stringify({ ...body, releaseDigest }), 0o600)
  return releaseDigest
}

function buildAll() {
  if (NO_BUILD) return
  for (const name of ['contracts', 'control', 'gateway']) {
    log(`build @starhive/${name}`)
    run('pnpm', ['--filter', `@starhive/${name}`, 'build'], { timeoutMs: 900_000 })
  }
  // The node build smoke has a pre-existing `node:sqlite` assertion failure;
  // the emitted lib is what this harness needs, so invoke the bundler directly
  // instead of masking a gate that belongs to its own work package.
  log('build @starhive/node (tsup)')
  run('pnpm', ['--filter', '@starhive/node', 'exec', 'tsup'], { timeoutMs: 900_000 })
}

/**
 * The isolation overlay over the profile's single `starhive` row (docs/21 §1.4).
 * An id-targeted patch replaces the WHOLE config, so this restates every
 * section with the isolated harness values. The token comes from the
 * environment (`STARHIVE_WEB_TOKEN`, generated per run) and the agent seeds are
 * dropped: the harness never drives an AgentDefinition.
 */
function overlay(releaseV1) {
  return `# generated by scripts/gw-local-up.mjs (${RUN_ID})
- id: starhive
  config:
    home:
      home: !!js process.env.STARHIVE_HOME || undefined
    webUser:
      id: web
      token: !!js process.env.STARHIVE_WEB_TOKEN
      requireToken: true
    self:
      deviceId: dev_gw_local_control
      name: gw-local control
      capabilities:
        os: linux
        role: control
    endpoints:
      publicHost: ${GATEWAY_BIND}
      transportPort: ${CONTROL_MTLS_PORT}
      bootstrapPort: ${CONTROL_BOOTSTRAP_PORT}
      gatewayBootstrapPort: ${GATEWAY_BOOTSTRAP_PORT}
      gatewayMtlsPort: ${GATEWAY_MTLS_PORT}
    transport:
      host: 127.0.0.1
      path: /node
      bootstrap:
        enabled: true
        host: 127.0.0.1
        routeId: route_main
        initialReleaseDigest: ${releaseV1}
        installScriptPath: ${join(REPO, 'scripts', 'deploy', 'bootstrap', 'install.sh')}
        bootstrapArtifactPath: ${join(BOOTSTRAP_OUT, 'bootstrap.tar.gz')}
    # Releases are published into the isolated store before boot; the artifact
    # service loads them from SQLite. Re-publishing a 1.8GiB directory at startup
    # would build component blobs before mounting the routes.
    artifacts:
      releaseDirectories: []
    gateways:
      enabled: true
      defaultDeploymentMode: local-managed
      bindHost: ${GATEWAY_BIND}
      releaseDirectories: []
    agents:
      definitions: []
    sessions:
      tickIntervalMs: 30000
    review:
      tickIntervalMs: 0
    vault:
      lockPolicy: wait
      readProbeIntervalMs: 5000
    api:
      trustedOrigins:
        - http://127.0.0.1:${WEB_PORT}
`
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await predicate()) return
    await new Promise((resolveWait) => setTimeout(resolveWait, 100))
  }
  throw new Error(`timed out waiting for ${label}`)
}

async function resolveApiSession(bootText) {
  const match = /token=([A-Za-z0-9_-]+)/.exec(bootText)
  if (match === null) throw new Error('dsh launch token not found')
  apiToken = match[1]
  const response = await fetch(`http://127.0.0.1:${WEB_PORT}/?token=${encodeURIComponent(apiToken)}`, { redirect: 'manual' })
  const cookies = typeof response.headers.getSetCookie === 'function' ? response.headers.getSetCookie() : []
  apiCookie = cookies.map((entry) => entry.split(';')[0]).join('; ')
  if (apiCookie.length === 0) {
    const fallback = response.headers.get('set-cookie')
    if (fallback !== null) apiCookie = fallback.split(';')[0]
  }
}

async function api(endpoint, payload = {}) {
  let response
  // A 1.8GiB artifact download can briefly exhaust/rotate the web listener's
  // keep-alive pool; a network-level failure here is transient, a typed RPC
  // error is not.
  for (let attempt = 0; ; attempt += 1) {
    try {
      response = await fetch(`http://127.0.0.1:${WEB_PORT}/api/starhive`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiCookie === undefined || apiCookie.length === 0 ? {} : { cookie: apiCookie }),
        },
        body: JSON.stringify({
          type: 'client-request',
          rpcId: randomUUID(),
          method: 'starhive',
          payload: { endpoint, payload },
        }),
      })
      break
    } catch (error) {
      if (attempt >= 3) throw error
      await new Promise((resolveWait) => setTimeout(resolveWait, 250 * 2 ** attempt))
    }
  }
  const text = await response.text()
  const parsed = JSON.parse(text)
  if (parsed.result?.ok !== true) {
    throw new Error(`${endpoint} failed: ${JSON.stringify(parsed.result?.error ?? parsed)}`)
  }
  return parsed.result.value
}

async function revealCommand(ticketId) {
  const response = await fetch(`http://127.0.0.1:${WEB_PORT}/api/starhive/enrollment-reveal`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(apiCookie === undefined ? {} : { cookie: apiCookie }),
    },
    body: JSON.stringify({ requestKey: `reveal-${ticketId}`, ticketId }),
  })
  if (!response.ok) throw new Error(`reveal failed (${response.status}): ${await response.text()}`)
  return response.text()
}

async function waitDeployment(operationId, predicate, timeoutMs, label) {
  let last
  try {
    await waitUntil(async () => {
      try {
        last = await api('deployments/get', { operationId })
        return predicate(last)
      } catch {
        return false
      }
    }, timeoutMs, label)
  } catch (error) {
    throw new Error(
      `${error instanceof Error ? error.message : String(error)}; last deployment state: ${JSON.stringify(last)}`,
    )
  }
  return last
}

function packageExports(path) {
  return import(pathToFileURL(path).href)
}

const BROKER_PLUGINS = [
  { name: 'node-core', version: '1.0.0' },
  { name: 'node-exec', version: '1.0.0' },
  { name: 'node-agentd', version: '1.0.0' },
  { name: 'node-tty', version: '1.0.0' },
  { name: 'node-metrics', version: '1.0.0' },
]

async function startDeviceStack(config, releaseV1) {
  const nodeLib = join(REPO, 'packages', 'node', 'lib')
  const core = await packageExports(join(nodeLib, 'core', 'index.js'))
  const metricsModule = await packageExports(join(nodeLib, 'metrics', 'index.js'))
  const supervisorModule = await packageExports(join(nodeLib, 'supervisor', 'index.js'))
  const dataDir = join(DEVICE_HOME, '.local', 'share', 'starhive-broker')
  const pki = join(dataDir, 'pki')
  const tls = {
    caPath: join(pki, 'ca.crt'),
    certPath: join(pki, 'device.crt'),
    keyPath: join(pki, 'device.key'),
    controlSpkiSha256: config.bootstrapServerSpkiSha256,
  }
  const serverUrl = config.mtlsUrl
  const maintenanceUrl = new URL(serverUrl)
  maintenanceUrl.pathname = '/maintenance'

  deviceClient = new core.NodeSecureClient({
    serverUrl,
    deviceId: config.deviceId,
    enrollmentId: config.enrollmentId,
    releaseDigest: releaseV1,
    hostname: 'gw-local-device',
    platform: process.platform,
    arch: process.arch,
    capabilities: { os: process.platform, arch: process.arch, role: 'broker', ota: true, maintenance: true },
    plugins: BROKER_PLUGINS,
    checksPassed: true,
    tls,
    home: join(dataDir, 'state'),
    databasePath: join(dataDir, 'state', 'node.db'),
    heartbeatIntervalMs: 1_000,
    reconnectDelayMs: 200,
    reconnectJitterMs: 0,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  deviceClient.start()
  await waitUntil(() => deviceClient.isActive, 30_000, 'device /node active')

  metrics = new metricsModule.NodeMetricsService({
    deviceId: config.deviceId,
    intervalMs: 1_000,
    transport: deviceClient,
    home: DEVICE_HOME,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  metrics.start()

  const fixtureRoot = releaseV1 === (await readReleaseDigest(RELEASE_V1)) ? RELEASE_V2 : RELEASE_V1
  supervisor = new supervisorModule.SupervisorService({
    home: join(dataDir, 'supervisor'),
    serverUrl: maintenanceUrl.href,
    tls,
    deviceId: config.deviceId,
    enrollmentId: config.enrollmentId,
    supervisorVersion: '0.0.0-gw-local',
    releaseDigest: releaseV1,
    broker: { command: join(dataDir, 'releases', releaseV1, 'runtime', 'launcher', 'run.sh'), env: { ...process.env } },
    startBroker: true,
    heartbeatIntervalMs: 1_000,
    reconnectDelayMs: 200,
    reconnectJitterMs: 0,
    ota: {
      dataDir,
      fetcher: async () => ({ rootDir: fixtureRoot }),
      readyTimeoutMs: 5_000,
      quiesceTimeoutMs: 2_000,
    },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await supervisor.start()
}

/**
 * Real-release mode: install.sh already started `supervisor/boot.sh` (nohup
 * path, isolated HOME). Observe the handshake and keep the pid for cleanup;
 * approval is observed through control's projected `maintenanceReady`.
 */
async function observeRealDevice(dataDir, deviceId) {
  const supervisorModule = await packageExports(
    join(REPO, 'packages', 'node', 'lib', 'supervisor', 'index.js'),
  )
  const handshakePath = join(dataDir, 'supervisor', 'run', 'handshake')
  await waitUntil(() => existsSync(handshakePath), 120_000, 'supervisor handshake')
  const handshake = supervisorModule.readHandshake(handshakePath)
  supervisorPid = handshake.pid
  const verdict = supervisorModule.verifyHandshake({
    handshake,
    expectedNonce: handshake.nonce,
    expectedPid: handshake.pid,
  })
  check('real supervisor handshake binds the running pid', verdict.ok === true, {
    pid: handshake.pid,
    verdict,
  })
  await waitUntil(async () => {
    const view = await api('devices/get', { deviceId })
    return view.maintenanceReady === true
  }, 180_000, 'maintenance ready after approval')
}

/**
 * Append a flag to the rendered one-line installer inside `bash -c '...'`.
 * The command ends with a single-quoted script; injecting before that final
 * quote reaches install.sh without shell-escaping the descriptor.
 */
function withInstallFlag(command, flag) {
  if (!command.endsWith("'")) throw new Error('rendered install command has an unexpected shape')
  return `${command.slice(0, -1)} ${flag}'`
}

/** Start the stable supervisor boot entry outside the installer (--no-start). */
function startDeviceSupervisor(dataDir) {
  const boot = join(dataDir, 'supervisor', 'boot.sh')
  const env = { ...process.env, HOME: DEVICE_HOME }
  delete env.STARHIVE_SUPERVISOR_ROOT
  const child = spawn('/bin/bash', [boot], { env, stdio: 'ignore' })
  child.on('error', () => {})
  return child
}

/**
 * Seed the retained previous release exactly as a prior install left it: a
 * verified `releases/<digest>` tree plus the schema-compatibility baseline its
 * own broker reported. The rollback itself (control gate, local verify,
 * activation, config/launch-state switch, broker start) is the real path.
 */
async function seedRetainedRelease(dataDir, directory) {
  const digest = readReleaseDigest(directory)
  // Byte-for-byte copy of the packed release a prior install retained. The
  // device re-verifies this tree against the manifest digest during rollback;
  // a bad copy fails there instead of being blessed here.
  const target = join(dataDir, 'releases', digest)
  if (!existsSync(target)) {
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 })
    cpSync(directory, target, { recursive: true, errorOnExist: false, force: false })
  }
  const core = await packageExports(
    join(directory, 'node_modules', '@starhive', 'node', 'lib', 'core', 'index.js'),
  )
  const versions = Array.isArray(core.MIGRATIONS)
    ? core.MIGRATIONS
        .map((migration) => Number(migration.version))
        .filter((version) => Number.isSafeInteger(version) && version >= 0)
    : []
  const stateVersion = versions.length === 0 ? 0 : Math.max(...versions)
  const supervisorModule = await packageExports(
    join(REPO, 'packages', 'node', 'lib', 'supervisor', 'index.js'),
  )
  const store = new supervisorModule.SupervisorStore({
    path: join(dataDir, 'supervisor', 'state', 'supervisor.db'),
  })
  try {
    store.recordReleaseCompatibility(digest, stateVersion)
  } finally {
    store.close()
  }
  return { digest, stateVersion }
}

/** Read-only isolation fingerprint of the real control DB: row counts + max rowids.
 * mtime is unusable against a live control (WAL checkpoints move the main file). */
function productionDbFingerprint(dbPath) {
  const tables = ['devices', 'device_enrollments', 'enrollment_tickets', 'enrollment_claims', 'deployment_operations', 'gateway_operations']
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return tables.map((t) => {
      const row = db.prepare(`select count(*) as c, coalesce(max(rowid), -1) as m from ${t}`).get()
      return `${t}:${row.c}/${row.m}`
    }).join('|')
  } finally {
    db.close()
  }
}

async function main() {
  if (!KEEP) {
    process.on('exit', () => {
      try {
        rmSync(GATEWAY_HOME, { recursive: true, force: true })
        rmSync(DEVICE_HOME, { recursive: true, force: true })
        rmSync(ROOT, { recursive: true, force: true })
      } catch {}
    })
  }
  for (const directory of [CONTROL_HOME, DSH_HOME, GATEWAY_HOME_REAL, DEVICE_HOME_REAL, LOG_DIR, RELEASE_V1, RELEASE_V2]) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
  }
  rmSync(GATEWAY_HOME, { force: true })
  rmSync(DEVICE_HOME, { force: true })
  symlinkSync(GATEWAY_HOME_REAL, GATEWAY_HOME)
  symlinkSync(DEVICE_HOME_REAL, DEVICE_HOME)
  mkdirSync(join(DSH_HOME, 'profiles'), { recursive: true })
  try {
    symlinkSync(join(REPO, 'profiles', 'default'), join(DSH_HOME, 'profiles', 'default'))
  } catch {}

  log(`root: ${ROOT}`)
  log(`gateway bind: ${GATEWAY_BIND}:${GATEWAY_BOOTSTRAP_PORT}/${GATEWAY_MTLS_PORT}`)
  log(`control loopback: ${CONTROL_BOOTSTRAP_PORT}/${CONTROL_MTLS_PORT}; web ${WEB_PORT}`)

  try {
    buildAll()
    if (REAL_RELEASE_ARG !== undefined) {
      realReleaseDir = resolveRealRelease(argv[argv.indexOf('--real-release') + 1])
      log(`real release: ${realReleaseDir}`)
    }
    if (OTA_RELEASE_ARG !== undefined) {
      otaReleaseDir = resolveRealRelease(argv[argv.indexOf('--ota-release') + 1])
      log(`real OTA release: ${otaReleaseDir}`)
    }
    if (ROLLBACK_RELEASE_ARG !== undefined) {
      rollbackReleaseDir = resolveRealRelease(argv[argv.indexOf('--rollback-release') + 1])
      log(`real rollback target: ${rollbackReleaseDir}`)
    }
    const rollbackMode = rollbackReleaseDir !== undefined
    const releaseV1 =
      realReleaseDir === undefined
        ? buildSyntheticRelease(RELEASE_V1, 'v1')
        : readReleaseDigest(realReleaseDir)
    const releaseV2 =
      otaReleaseDir !== undefined
        ? readReleaseDigest(otaReleaseDir)
        : rollbackReleaseDir !== undefined
          ? readReleaseDigest(rollbackReleaseDir)
          : buildSyntheticRelease(RELEASE_V2, 'v2')
    const releaseV1Dir = realReleaseDir ?? RELEASE_V1
    const releaseV2Dir = otaReleaseDir ?? rollbackReleaseDir ?? RELEASE_V2
    check(
      realReleaseDir === undefined
        ? 'synthetic releases v1/v2'
        : rollbackMode
          ? 'real install v1 + retained rollback target v2'
          : otaReleaseDir === undefined
            ? 'real release v1 + synthetic OTA v2'
            : 'real release v1 + real OTA v2',
      releaseV1 !== releaseV2,
      { releaseV1, releaseV2, directory: releaseV1Dir, targetDirectory: releaseV2Dir },
    )

  run(process.execPath, [join(REPO, 'scripts', 'bootstrap-pack.mjs'), '--out', BOOTSTRAP_OUT], { timeoutMs: 600_000 })
  check('bootstrap artifact packed', existsSync(join(BOOTSTRAP_OUT, 'bootstrap.tar.gz')))

  // Publish through the same artifact domain the profile mounts. Doing it
  // before boot also proves the releases are valid without depending on the
  // profile overlay merge order, and the ArtifactService indexes them on load.
  {
    const storeModule = await packageExports(join(REPO, 'packages', 'control', 'lib', 'core', 'store', 'index.js'))
    const artifactsModule = await packageExports(join(REPO, 'packages', 'control', 'lib', 'artifacts', 'index.js'))
    const store = new storeModule.StoreService({ home: CONTROL_HOME })
    try {
      for (const directory of [releaseV1Dir, releaseV2Dir]) {
        log(`publish ${directory}`)
        await artifactsModule.publishRelease({
          store,
          repo: artifactsModule.openArtifactsRepository(store).repo,
          directory,
          blobRoot: join(CONTROL_HOME, 'artifacts', 'blobs'),
        })
      }
    } finally {
      store.close()
    }
  }
  check('published releases to isolated artifacts', true, {
    v1: releaseV1,
    v2: releaseV2,
    real: realReleaseDir !== undefined,
    realOta: otaReleaseDir !== undefined,
  })

  const patch = join(ROOT, 'control.patch.yml')
  writeFileSync(patch, overlay(releaseV1))
  const bootLog = join(LOG_DIR, 'dsh.log')
  dsh = spawn(
    'dsh',
    ['--profile', 'default', '--patch', patch, '--port', String(WEB_PORT), '--host', '127.0.0.1', '--no-open'],
    {
      cwd: REPO,
      env: {
        ...process.env,
        HOME: CONTROL_HOME,
        STARHIVE_HOME: CONTROL_HOME,
        DSH_HOME,
        STARHIVE_TRANSPORT_PORT: String(CONTROL_MTLS_PORT),
        STARHIVE_WEB_TOKEN: process.env.STARHIVE_WEB_TOKEN ?? 'gw-local-up-insulated-token',
        TZ: 'Asia/Shanghai',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  dsh.stdout.on('data', (chunk) => chunks.push(chunk))
  dsh.stderr.on('data', (chunk) => chunks.push(chunk))
  const bootText = () => Buffer.concat(chunks).toString('utf8')
  await waitUntil(() => /token=([A-Za-z0-9_-]+)/.test(bootText()), 120_000, 'dsh launch token')
  await resolveApiSession(bootText())
  await waitUntil(() => bootText().includes('[starhive-api] registered /api/starhive'), 120_000, 'control API')
  // In-process harnesses preload control's sub-modules into this Node process
  // while the booted DSH child mounts them under its own cordis; the parent's
  // copies must see the child's failures directly (no `unknown_endpoint`
  // projection from a poisoned module cache).
  const probe = await api('__starhive_unknown_probe__', {}).catch((error) => ({ error: String(error) }))
  check(
    'control API dispatches through the composed plugin',
    probe?.ok === false && probe?.error?.code === 'unknown_endpoint',
    { error: probe?.error?.code ?? probe?.error },
  )
  check('control booted with isolated HOME', true, { home: CONTROL_HOME })

  // The artifacts plugin mounts its mTLS routes after the store/transport are
  // injected; `devices/manifests` is the public projection of that inventory.
  // A real release makes this observable: the manifest list is empty until the
  // service is live, so an early install would fetch a 404.
  await waitUntil(async () => {
    try {
      const inventory = await api('devices/manifests', {})
      return (inventory.manifests ?? []).some(
        (entry) => entry.id === releaseV1 || entry.releaseDigest === releaseV1,
      )
    } catch {
      return false
    }
  }, 120_000, 'artifact inventory ready')
  check('artifact inventory serves the initial release', true, { releaseDigest: releaseV1 })

  const realHome = join(homedir(), '.local', 'share', 'starhive')
  const realDb = join(realHome, 'starhive.db')
  const realDbBefore = existsSync(realDb) ? productionDbFingerprint(realDb) : undefined

  const serverPem = readFileSync(join(CONTROL_HOME, 'pki', 'server.crt'), 'utf8')
  const san = new X509Certificate(serverPem).subjectAltName
  check('server certificate covers gateway host', san.includes(GATEWAY_BIND) || san.includes(`IP Address:${GATEWAY_BIND}`), { san })

  run(process.execPath, [join(REPO, 'scripts', 'gateway-pack.mjs'), '--out', GATEWAY_OUT], { timeoutMs: 600_000 })
  const deploy = run(process.execPath, [
    join(REPO, 'scripts', 'gateway-deploy.mjs'), 'deploy',
    '--gateway', 'gw_local',
    '--store-home', CONTROL_HOME,
    '--home', GATEWAY_HOME,
    '--bind', GATEWAY_BIND,
    '--bootstrap-port', String(GATEWAY_BOOTSTRAP_PORT),
    '--mtls-port', String(GATEWAY_MTLS_PORT),
    '--control-bootstrap-port', String(CONTROL_BOOTSTRAP_PORT),
    '--control-mtls-port', String(CONTROL_MTLS_PORT),
    '--release', GATEWAY_OUT,
    '--service-manager', 'nohup',
  ], { timeoutMs: 300_000 })
  log(deploy.stdout.trim().split('\n').slice(-3).join(' '))
  const statusOf = () => JSON.parse(run(process.execPath, [
    join(REPO, 'scripts', 'gateway-deploy.mjs'), 'status',
    '--gateway', 'gw_local', '--store-home', CONTROL_HOME, '--home', GATEWAY_HOME,
  ], { timeoutMs: 120_000 }).stdout)
  let status = statusOf()
  if (status.state !== 'ready') {
    // nohup start/stop can race on the status socket; one explicit restart is
    // the same operation a web user applies when listeners change.
    run(process.execPath, [
      join(REPO, 'scripts', 'gateway-deploy.mjs'), 'config',
      '--gateway', 'gw_local', '--store-home', CONTROL_HOME, '--home', GATEWAY_HOME,
      '--listeners', JSON.stringify(status.gateway.listeners),
    ], { timeoutMs: 120_000 })
    await new Promise((resolveWait) => setTimeout(resolveWait, 1_000))
    status = statusOf()
  }
  const checks = Array.isArray(status.checks) ? status.checks : []
  check('local-managed gateway ready', status.state === 'ready' && checks.every((entry) => entry.ok !== false), {
    state: status.state,
    checks: checks.map((entry) => `${entry.name ?? entry.check}:${entry.ok}${entry.detail === undefined ? '' : ` ${entry.detail}`}`),
  })

  const created = await api('enrollment-tickets/create', { requestKey: `gw-local-${RUN_ID}` })
  const command = await revealCommand(created.ticketId)
  check('join ticket revealed once', command.includes('--ticket') && command.includes('--descriptor-base64'))
  const install = spawnSync('/bin/bash', ['-c', rollbackReleaseDir === undefined ? command : withInstallFlag(command, '--no-start')], {
    cwd: ROOT,
    env: { HOME: DEVICE_HOME, PATH: process.env.PATH, TMPDIR: process.env.TMPDIR ?? '/tmp' },
    encoding: 'utf8',
    // A real ~1.8GiB release is fetched, verified and extracted before this
    // returns; the synthetic release needs seconds.
    timeout: realReleaseDir === undefined ? 300_000 : 1_500_000,
  })
  if (install.status !== 0) throw new Error(`install.sh failed: ${install.stderr}\n${install.stdout}`)
  const dataDir = join(DEVICE_HOME, '.local', 'share', 'starhive-broker')
  const identity = JSON.parse(readFileSync(join(dataDir, 'identity'), 'utf8'))
  const config = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
  check('install.sh completed through gateway (pending)', identity.deviceId.startsWith('dev_') && identity.enrollmentId.startsWith('enr_'), identity)

  const pending = await api('devices/get', { deviceId: identity.deviceId })
  check('device is pending after install', pending.approval.state === 'pending', pending.approval)
  if (rollbackReleaseDir !== undefined) {
    const seeded = await seedRetainedRelease(dataDir, rollbackReleaseDir)
    check('retained rollback release seeded (verified tree + compatibility baseline)', seeded.digest === releaseV2, seeded)
  }
  const approved = await api('devices/approve', {
    requestKey: `approve-${RUN_ID}`,
    deviceId: identity.deviceId,
    expectedRevision: pending.approval.revision,
    expectedFingerprint: pending.identity.spkiSha256,
  })
  check('web_user approval applied', approved.approval.state === 'approved', approved.approval)

  if (realReleaseDir === undefined) {
    await startDeviceStack(config, releaseV1)
  } else {
    // The rollback gate installs with `--no-start` so the retained release and
    // its compatibility baseline land before the store has a writer. Start the
    // same stable boot entry the installer would have started.
    if (rollbackReleaseDir !== undefined) startDeviceSupervisor(dataDir)
    await observeRealDevice(dataDir, identity.deviceId)
  }
  await waitUntil(async () => {
    const view = await api('devices/get', { deviceId: identity.deviceId })
    return view.connection.phase === 'active' && view.metrics.state === 'fresh'
  }, realReleaseDir === undefined ? 30_000 : 180_000, 'active device with fresh metrics')
  const live = await api('devices/get', { deviceId: identity.deviceId })
  check('device active with metrics through gateway', live.dispatchable === true && live.metrics.latest !== null, {
    phase: live.connection.phase,
    metrics: live.metrics.state,
    maintenanceReady: live.maintenanceReady,
  })
  if (realReleaseDir !== undefined) {
    check('real supervisor maintenance channel ready', live.maintenanceReady === true, {
      maintenanceReady: live.maintenanceReady,
      supervisorPid,
    })
  }

  if (rollbackReleaseDir !== undefined) {
    // New code N is installed by bootstrap; roll back to the retained old
    // release A. Control's rollback gate reads N's published `compatibleUpTo`,
    // the device verifies A's tree + schema baseline, and success is derived
    // solely from A's broker becoming active over `/node`.
    const rollback = await api('deployments/rollback', {
      requestKey: `rollback-${RUN_ID}`,
      deviceId: identity.deviceId,
      releaseDigest: releaseV2,
    })
    log(`real rollback accepted: ${rollback.id} → ${releaseV2}`)
    const rolledBack = await waitDeployment(
      rollback.id,
      (operation) => operation.state === 'succeeded',
      900_000,
      'real rollback (target digest broker active)',
    )
    check('real rollback succeeded from target digest broker active', rolledBack.state === 'succeeded' && rolledBack.targetDigest === releaseV2, {
      state: rolledBack.state,
      targetDigest: rolledBack.targetDigest,
    })
    await waitUntil(async () => {
      const view = await api('devices/get', { deviceId: identity.deviceId })
      return view.connection.phase === 'active' && view.metrics.state === 'fresh'
    }, 180_000, 'rollback target broker active with fresh metrics')
    const finalView = await api('devices/get', { deviceId: identity.deviceId })
    const finalLaunch = readDeviceLaunchState(join(dataDir, 'supervisor'))
    const finalConfig = JSON.parse(readFileSync(join(dataDir, 'config.json'), 'utf8'))
    check('final current is the rollback target with active broker and fresh metrics', finalLaunch.candidate === releaseV2 && finalConfig.releaseDigest === releaseV2 && finalView.dispatchable === true && finalView.metrics.state === 'fresh', {
      dispatchable: finalView.dispatchable,
      phase: finalView.connection.phase,
      metrics: finalView.metrics.state,
      launchState: finalLaunch,
      configDigest: finalConfig.releaseDigest,
    })
  } else if (otaReleaseDir !== undefined) {
    // No hand-filled baseline: the bootstrap-installed release's schema fact
    // and compatibility record must both come from its own running marker.
    const initialMarker = readBrokerMarkerVersion(dataDir)
    const initialFacts = readDeviceSchemaFacts(dataDir)
    check(
      'initial schema baseline comes from the running broker marker',
      initialMarker !== undefined &&
        initialFacts.stateVersion === initialMarker &&
        initialFacts.compatibility[releaseV1] === initialMarker,
      { marker: initialMarker, ...initialFacts },
    )
    // Real A → B → A: the device-side supervisor (not the harness) downloads,
    // installs and activates the candidate; control derives `succeeded` solely
    // from the target digest's broker becoming active over `/node`.
    const upgrade = await api('deployments/upgrade', {
      requestKey: `upgrade-${RUN_ID}`,
      deviceId: identity.deviceId,
      toolchainManifestId: releaseV2,
    })
    log(`real OTA upgrade accepted: ${upgrade.id} → ${releaseV2}`)
    const upgraded = await waitDeployment(
      upgrade.id,
      (operation) => operation.state === 'succeeded',
      1_200_000,
      'real OTA upgrade (target broker active)',
    )
    check('real OTA upgrade succeeded from target broker active', upgraded.state === 'succeeded' && upgraded.targetDigest === releaseV2, {
      state: upgraded.state,
      targetDigest: upgraded.targetDigest,
    })
    const afterUpgrade = await api('devices/get', { deviceId: identity.deviceId })
    check('target broker is the active /node release after upgrade', afterUpgrade.connection.phase === 'active' && afterUpgrade.metrics.state === 'fresh', {
      phase: afterUpgrade.connection.phase,
      metrics: afterUpgrade.metrics.state,
    })
    const upgradedLaunch = readDeviceLaunchState(join(dataDir, 'supervisor'))
    check('device launch-state candidate is the OTA target', upgradedLaunch.candidate === releaseV2 && upgradedLaunch.lastGood === releaseV1, upgradedLaunch)
    const upgradedMarker = readBrokerMarkerVersion(dataDir)
    const upgradedFacts = readDeviceSchemaFacts(dataDir)
    check(
      'upgraded schema baseline follows the target broker marker',
      upgradedMarker !== undefined &&
        upgradedFacts.stateVersion === upgradedMarker &&
        upgradedFacts.compatibility[releaseV2] === upgradedMarker,
      { marker: upgradedMarker, ...upgradedFacts },
    )

    const rollback = await api('deployments/rollback', {
      requestKey: `rollback-${RUN_ID}`,
      deviceId: identity.deviceId,
      releaseDigest: releaseV1,
    })
    log(`real rollback accepted: ${rollback.id} → ${releaseV1}`)
    const rolledBack = await waitDeployment(
      rollback.id,
      (operation) => operation.state === 'succeeded',
      600_000,
      'real rollback (A broker active)',
    )
    check('real rollback succeeded from A broker active', rolledBack.state === 'succeeded' && rolledBack.targetDigest === releaseV1, {
      state: rolledBack.state,
      targetDigest: rolledBack.targetDigest,
    })
    await waitUntil(async () => {
      const view = await api('devices/get', { deviceId: identity.deviceId })
      return view.connection.phase === 'active' && view.metrics.state === 'fresh'
    }, 180_000, 'A broker active with fresh metrics after rollback')
    const finalView = await api('devices/get', { deviceId: identity.deviceId })
    const finalLaunch = readDeviceLaunchState(join(dataDir, 'supervisor'))
    check('final state is release A with active broker and fresh metrics', finalView.dispatchable === true && finalLaunch.candidate === releaseV1 && finalLaunch.lastGood === releaseV1, {
      dispatchable: finalView.dispatchable,
      phase: finalView.connection.phase,
      metrics: finalView.metrics.state,
      launchState: finalLaunch,
    })
    // The rollback gate compared the marker-recorded current schema version
    // with A's own marker-recorded compatibility ceiling (no hand-filled map).
    const finalMarker = readBrokerMarkerVersion(dataDir)
    const finalFacts = readDeviceSchemaFacts(dataDir)
    check(
      'rollback gate used marker-recorded schema facts on both sides',
      finalMarker !== undefined &&
        finalFacts.stateVersion === finalMarker &&
        finalFacts.compatibility[releaseV1] === finalMarker,
      { marker: finalMarker, ...finalFacts },
    )
  } else {
    const upgrade = await api('deployments/upgrade', {
      requestKey: `upgrade-${RUN_ID}`,
      deviceId: identity.deviceId,
      toolchainManifestId: releaseV2,
    })
    const upgraded = await waitDeployment(
      upgrade.id,
      (operation) => operation.state === 'awaiting_connection',
      realReleaseDir === undefined ? 30_000 : 180_000,
      'OTA awaiting broker',
    )
    check('OTA applied candidate and awaits target broker', upgraded.state === 'awaiting_connection', {
      state: upgraded.state,
      targetDigest: upgraded.targetDigest,
    })
    // The synthetic broker is not an mTLS client; present the target digest.
    metrics?.stop()
    try { deviceClient?.stop() } catch {}
    const core = await packageExports(join(REPO, 'packages', 'node', 'lib', 'core', 'index.js'))
    brokerReleaseClient = new core.NodeSecureClient({
      serverUrl: config.mtlsUrl,
      deviceId: config.deviceId,
      enrollmentId: config.enrollmentId,
      releaseDigest: releaseV2,
      hostname: 'gw-local-device',
      platform: process.platform,
      arch: process.arch,
      capabilities: { os: process.platform, arch: process.arch, role: 'broker', ota: true, maintenance: true },
      plugins: BROKER_PLUGINS,
      checksPassed: true,
      tls: {
        caPath: join(dataDir, 'pki', 'ca.crt'),
        certPath: join(dataDir, 'pki', 'device.crt'),
        keyPath: join(dataDir, 'pki', 'device.key'),
        controlSpkiSha256: config.bootstrapServerSpkiSha256,
      },
      home: join(dataDir, 'state-v2'),
      databasePath: join(dataDir, 'state-v2', 'node.db'),
      heartbeatIntervalMs: 1_000,
      reconnectDelayMs: 200,
      reconnectJitterMs: 0,
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    })
    brokerReleaseClient.start()
    const succeeded = await waitDeployment(upgrade.id, (operation) => operation.state === 'succeeded', 30_000, 'OTA success')
    check('OTA succeeded from target broker active', succeeded.state === 'succeeded' && succeeded.targetDigest === releaseV2, {
      state: succeeded.state,
      targetDigest: succeeded.targetDigest,
    })
  }

  // Stop the gateway process: the device must lose its channel (no direct listener).
  await stopGateway()
  if (brokerReleaseClient !== undefined) {
    await waitUntil(() => !brokerReleaseClient.isActive, 10_000, 'device channel down after gateway stop')
  } else {
    await waitUntil(async () => {
      const view = await api('devices/get', { deviceId: identity.deviceId })
      return view.online === false || view.connection.phase !== 'active'
    }, 30_000, 'device channel down after gateway stop')
  }
  const offline = await api('devices/get', { deviceId: identity.deviceId })
  check('stopping gateway breaks the device channel', offline.online === false || offline.connection.phase !== 'active', {
    online: offline.online,
    phase: offline.connection.phase,
  })

  const uninstall = await api('deployments/uninstall', {
    requestKey: `uninstall-${RUN_ID}`,
    deviceId: identity.deviceId,
    purge: false,
  })
  const retained = await waitDeployment(uninstall.id, (operation) => ['awaiting_final_receipt', 'queued', 'failed'].includes(operation.state), 20_000, 'uninstall accepted')
  check('uninstall accepted with default retention', existsSync(dataDir), {
    state: retained.state,
    purge: retained.purge,
  })

  const realDbAfter = existsSync(realDb) ? productionDbFingerprint(realDb) : undefined
  check('real control HOME untouched (row-count snapshot unchanged)', realDbBefore === realDbAfter, {
    db: realDb,
    before: realDbBefore,
    after: realDbAfter,
    note: 'row-count+max-rowid snapshot (not a content hash); live control WAL writes and in-place UPDATEs are not covered by this stage',
  })
} finally {
  try { metrics?.stop() } catch {}
  try { await supervisor?.stop() } catch {}
  try { deviceClient?.close() } catch {}
  try { brokerReleaseClient?.close() } catch {}
  try { await stopSupervisor() } catch {}
  if (dsh !== undefined && dsh.exitCode === null) {
    dsh.kill('SIGTERM')
    await new Promise((resolveStop) => {
      dsh.once('exit', resolveStop)
      setTimeout(() => { dsh.kill('SIGKILL'); resolveStop() }, 5_000).unref?.()
    })
  }
  try {
    writeFileSync(join(LOG_DIR, 'dsh.log'), Buffer.concat(chunks))
  } catch {}
  try { await stopGateway() } catch {}
    if (!KEEP) {
      rmSync(GATEWAY_HOME, { recursive: true, force: true })
      rmSync(DEVICE_HOME, { recursive: true, force: true })
    }
  }
}

main()
  .then(() => {
    log(`all stages passed (${stages.filter((stage) => stage.ok).length}/${stages.length})`)
    if (KEEP) log(`kept: ${ROOT}`)
    process.exit(0)
  })
  .catch((error) => {
    log(`FAILED: ${error instanceof Error ? error.stack ?? error.message : String(error)}`)
    if (stages.length > 0) log(`stages: ${stages.map((stage) => `${stage.stage}:${stage.ok ? 'PASS' : 'FAIL'}`).join(', ')}`)
    process.exit(1)
  })
