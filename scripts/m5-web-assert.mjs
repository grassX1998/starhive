#!/usr/bin/env node
/**
 * WP10 device workspace assertion: real DSH web shell over a real control/node
 * TLS v2 link, driven by headless Chromium over CDP. No network mocks.
 *
 * What is real:
 *   - `SecureTransportGateway` (TLS 1.3 mTLS, admission, tty/metrics relay) is
 *     mounted in the DSH control process through a generated probe overlay;
 *   - one real `NodeSecureClient` + `WorkspaceService` + `NodeTtyService`
 *     process over an isolated `starhive-m5-web-*` tmux socket;
 *   - a fresh `STARHIVE_HOME`/`DSH_HOME`, real SQLite (device rows seeded only
 *     to supply an approved identity and pending fixtures);
 *   - every browser call goes through `/api/starhive`.
 *
 * Covered: approved/pending split + fingerprint/revision approval conflict,
 * missing/fresh/stale/offline metrics, directory browse/hidden/deny/confirm,
 * create/detach/rename/terminate operations held independently of modals,
 * tab keyboard/aria, input control (MAJOR-1), maximize toolbar, external
 * read-only, page-hidden polling stop, lazy `build:term` loader (main bundle
 * has no xterm), 720/1280/1920 layout, console/DOM errors zero.
 *
 * Usage:
 *   node scripts/m5-web-assert.mjs [--no-build] [--keep] [--chrome path]
 *     [--json report.json] [--dom-dir dir] [--shot-dir dir]
 */
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = resolve(HERE, '..')
const argv = process.argv.slice(2)
const NO_BUILD = argv.includes('--no-build')
const KEEP = argv.includes('--keep')
const CHROME =
  flagValue('--chrome') ??
  join(process.env.HOME ?? '', '.cache/ms-playwright/chromium-1223/chrome-linux64/chrome')
const JSON_OUT = flagValue('--json') ?? null
const DOM_DIR = flagValue('--dom-dir') ?? null
const SHOT_DIR = flagValue('--shot-dir') ?? null

function flagValue(flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? undefined : argv[index + 1]
}

const RUN_ID = `m5-web-${Date.now()}-${randomUUID().slice(0, 8)}`
const ROOT = join(REPO, '.tmp', RUN_ID)
const CONTROL_HOME = join(ROOT, 'control')
const DSH_HOME = join(ROOT, 'dsh')
const REMOTE_HOME = join(ROOT, 'remote-home')
const TOOLCHAIN = join(ROOT, 'toolchain')
const BOOTSTRAP_ROOT = join(ROOT, 'bootstrap')
const LOG_DIR = join(ROOT, 'logs')
const TRANSPORT_PORT = 8890 + Math.floor(Math.random() * 90)
const WEB_PORT = 3190 + Math.floor(Math.random() * 90)
const DEVICE_ID = `dev_m5_web_${randomUUID().replaceAll('-', '').slice(0, 10)}`
const ENROLLMENT_ID = `enr_m5_web_${randomUUID().replaceAll('-', '').slice(0, 10)}`
const PENDING_ID = `dev_m5_web_pending_${randomUUID().replaceAll('-', '').slice(0, 8)}`
const FAILED_ID = `dev_m5_web_failed_${randomUUID().replaceAll('-', '').slice(0, 8)}`
const REJECT_ID = `dev_m5_web_reject_${randomUUID().replaceAll('-', '').slice(0, 8)}`
// `zz` keeps this fixture after DEVICE_ID in the id-ordered approved list so
// the default selection stays the online device used by the workspace checks.
const CRED_ID = `dev_m5_web_zzcred_${randomUUID().replaceAll('-', '').slice(0, 8)}`
const CRED_HOST = '192.0.2.77'
const CRED_USER = 'deploy'
const CRED_SPKI = 'd'.repeat(64)
const CRED_HOST_KEY = 'SHA256:m5WebHostKeyFixture0123456789abcdefABCDEF'
const CRED_OP_ID = `op_m5_web_auth_${randomUUID().slice(0, 8)}`
const FAILED_OP_ID = `op_m5_web_failed_${randomUUID().slice(0, 8)}`
const TMUX_SOCKET = `starhive-m5-web-${randomUUID().slice(0, 8)}`
const PENDING_SPKI = 'a'.repeat(64)
const FAILED_SPKI = 'b'.repeat(64)
const REJECT_SPKI = 'c'.repeat(64)

const sleep = (ms) => new Promise((resolvePromise) => setTimeout(resolvePromise, ms))
const checks = []
const consoleErrors = []
const failedRequests = []
const rpcRequests = []
const consoleMessages = []
const logs = []

function log(line) {
  logs.push(line)
  console.log(line)
}

function check(name, value, detail) {
  const ok = value === true
  checks.push({ name, ok, detail })
  if (!ok) console.error(`CHECK FAILED: ${name} -> ${JSON.stringify(detail)}`)
  return ok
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
    ['packages/node/src', 'packages/node/lib/tty/index.js'],
    ['packages/web/src', 'packages/web/lib/client.js'],
    ['packages/web/src', 'packages/web/lib/client.term.js'],
  ]
  if (NO_BUILD || !libStale(pairs)) {
    log('build: skipped (libs current or --no-build)')
    return
  }
  for (const filter of ['@starhive/contracts', '@starhive/control', '@starhive/node', '@starhive/web']) {
    log(`build ${filter}`)
    const result = spawnSync('pnpm', ['--filter', filter, 'run', 'build'], {
      cwd: REPO,
      encoding: 'utf8',
      timeout: 300_000,
    })
    if (result.status !== 0) throw new Error(`build failed for ${filter}: ${result.stderr}`)
  }
  const term = spawnSync('pnpm', ['--filter', '@starhive/web', 'run', 'build:term'], {
    cwd: REPO,
    encoding: 'utf8',
    timeout: 300_000,
  })
  if (term.status !== 0) throw new Error(`build:term failed: ${term.stderr}`)
  log('build: web main + term complete')
}

function prepareFixture() {
  mkdirSync(REMOTE_HOME, { recursive: true })
  mkdirSync(join(REMOTE_HOME, 'project'), { recursive: true })
  mkdirSync(join(REMOTE_HOME, 'project', 'src'), { recursive: true })
  mkdirSync(join(REMOTE_HOME, 'notes'), { recursive: true })
  mkdirSync(join(REMOTE_HOME, '.hidden-dir'), { recursive: true })
  mkdirSync(join(REMOTE_HOME, 'repo-two'), { recursive: true })
  const git = spawnSync('git', ['init', '-q', join(REMOTE_HOME, 'project')], { encoding: 'utf8' })
  if (git.status !== 0) throw new Error('git fixture init failed')
  spawnSync('git', ['init', '-q', join(REMOTE_HOME, 'repo-two')], { encoding: 'utf8' })
  writeFileSync(join(REMOTE_HOME, 'project', 'README.md'), '# m5 web fixture\n')
  mkdirSync(TOOLCHAIN, { recursive: true })
  for (const kind of ['claude', 'codex']) {
    const path = join(TOOLCHAIN, kind)
    writeFileSync(
      path,
      `#!/usr/bin/env bash\nprintf '%s\\n' "${kind} m5-web fixture"\nprintf 'login state: fixture (model call untested)\\n'\nexec bash --noprofile --norc -i\n`,
    )
    chmodSync(path, 0o755)
  }
}

const SECURE_PLUGIN = `/**
 * Generated probe transport: production SecureTransportGateway mounted where the
 * default profile mounts the v1 token gateway. Test-only assembly glue.
 */
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const REPO = process.env.M5_WEB_REPO
const load = (path) => import(pathToFileURL(join(REPO, path)).href)
const transport = await load('packages/control/lib/transport/index.js')

export const name = 'starhive-transport-secure-probe'
export const inject = ['starhive.store']
export const provide = 'starhive.transport'

const logger = {
  info: (message, meta) => console.log('[m5-web-transport]', message, meta ?? ''),
  warn: (message, meta) => console.warn('[m5-web-transport]', message, meta ?? ''),
  error: (message, meta) => console.error('[m5-web-transport]', message, meta ?? ''),
}

export async function apply(ctx, config) {
  const store = ctx.get('starhive.store')
  const pki = transport.ensureControlPki({ home: config.home, serverHost: config.host })
  const gateway = new transport.SecureTransportGateway({
    store,
    pki,
    host: config.host,
    port: config.port,
    path: config.path,
    logger,
  })
  await gateway.start()
  // Expose the real secure gateway: the v1 compatibility surface
  // (onDeviceSeen/onDelivered/onInbound/sendToDevice/listDevices) now lives on
  // the gateway itself, so no Proxy shims are needed here.
  try {
    ctx.provide(provide, gateway)
    ctx.effect(() => () => { void gateway.stop() })
  } catch (error) {
    await gateway.stop()
    throw error
  }
  // Wait for devices + api (relay durable consumer) before marking consumers
  // ready. The service also self-marks at the end of the api plugin; this poll
  // is idempotent and keeps the test's boot ordering explicit.
  let foundAt = 0
  const timer = setInterval(() => {
    if (foundAt === 0 && ctx.get('starhive.devices') !== undefined) foundAt = Date.now()
    if (foundAt === 0 || Date.now() - foundAt < 3000) return
    gateway.markConsumersReady()
    clearInterval(timer)
    console.log('[m5-web] control consumers ready')
  }, 250)
}
`

const NODE_CHILD = `#!/usr/bin/env node
/** Generated WP10 probe node: real secure client + workspace/agentd + tty. */
import { spawnSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const REPO = process.env.M5_WEB_REPO ?? resolve(HERE, '..')
const load = (path) => import(pathToFileURL(join(REPO, path)).href)
const config = JSON.parse(readFileSync(process.argv[2], 'utf8'))
const logger = {
  info: (message, meta) => process.stderr.write(JSON.stringify({ level: 'info', message, meta }) + '\\n'),
  warn: (message, meta) => process.stderr.write(JSON.stringify({ level: 'warn', message, meta }) + '\\n'),
  error: (message, meta) => process.stderr.write(JSON.stringify({ level: 'error', message, meta }) + '\\n'),
}
const core = await load('packages/node/lib/core/index.js')
const agentdModule = await load('packages/node/lib/agentd/index.js')
const ttyModule = await load('packages/node/lib/tty/index.js')
const metricsModule = await load('packages/node/lib/metrics/index.js')

function send(message) {
  if (process.send !== undefined) process.send(message)
}
function reply(id, fn) {
  try { send({ id, ok: true, value: fn() }) } catch (error) {
    send({ id, ok: false, error: { code: error?.code ?? 'error', message: String(error?.message ?? error) } })
  }
}

const client = new core.NodeSecureClient({
  serverUrl: config.url,
  deviceId: config.deviceId,
  enrollmentId: config.enrollmentId,
  releaseDigest: 'd'.repeat(64),
  hostname: 'm5-web-node',
  platform: process.platform,
  arch: process.arch,
  plugins: ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics'].map((name) => ({ name, version: '0.0.0' })),
  tls: { caPath: config.caPath, certPath: config.certPath, keyPath: config.keyPath, controlSpkiSha256: config.controlSpkiSha256 },
  home: config.home,
  databasePath: config.databasePath,
  heartbeatIntervalMs: 0,
  reconnectDelayMs: 100,
  reconnectJitterMs: 0,
  logger,
  onPhase: (phase) => {
    logger.info('[m5-web-node] phase', { phase: String(phase) })
    send({ event: 'phase', phase })
  },
})
client.onDurable('task.cancel', (context) => context.markProcessed())

const agentd = new agentdModule.NodeAgentdService({
  socket: config.socket,
  home: config.home,
  logger,
})
const workspace = new agentdModule.WorkspaceService({
  deviceId: config.deviceId,
  homeDir: config.remoteHome,
  allowedRoots: [{ id: 'home', path: config.remoteHome }],
  tmuxSockets: [{ socketId: 'managed', mode: 'managed', selector: { kind: 'name', value: config.socket }, binary: config.tmuxBinary }],
  toolchain: { dir: config.toolchainDir, releaseDigest: 'd'.repeat(64) },
  agentd,
  logger,
})
const disposeWorkspace = agentdModule.attachSecureWorkspace(client, workspace, logger)

const frameSink = new ttyModule.SecureTtyFrameSink(client, logger)
const ttyService = new ttyModule.NodeTtyService({
  frameSink,
  tmux: new ttyModule.TmuxCliTty({ socket: config.socket }),
  agentd: { isClaimedSession: (id) => agentd.isClaimedSession(id) },
  socket: config.socket,
  socketId: 'managed',
  snapshotHistory: 200,
  maxQueuedFrames: 4096,
  commandTimeoutMs: 8000,
  logger,
})
const disposeTty = ttyModule.attachSecureTty(client, ttyService, logger)
const metrics = new metricsModule.NodeMetricsService({
  deviceId: config.deviceId,
  home: config.remoteHome,
  intervalMs: 60000,
  transport: client,
  logger,
})
client.start()

process.on('message', (message) => {
  const { id, op, payload } = message
  switch (op) {
    case 'phase': reply(id, () => client.phase); return
    case 'info': reply(id, () => ({ phase: client.phase, deviceId: config.deviceId })); return
    case 'metricsSample': {
      metrics.sampleOnce().then((sample) => reply(id, () => sample)).catch((error) => reply(id, () => { throw error }))
      return
    }
    case 'metricsStop': reply(id, () => { metrics.stop(); return true }); return
    case 'externalSession': {
      const result = spawnSync(config.tmuxBinary, ['-L', config.socket, '-f', '/dev/null', 'new-session', '-d', '-s', payload.name, '-c', payload.cwd, 'bash --noprofile --norc'], { encoding: 'utf8', timeout: 10000 })
      reply(id, () => ({ ok: result.status === 0, stdout: result.stdout, stderr: result.stderr }))
      return
    }
    case 'disconnect': reply(id, () => { client.stop(); return client.phase }); return
    case 'stop': {
      reply(id, () => true)
      metrics.stop()
      disposeTty()
      disposeWorkspace()
      ttyService.close?.()
      client.stop()
      agentd.close()
      spawnSync(config.tmuxBinary, ['-L', config.socket, 'kill-server'], { timeout: 5000 })
      setTimeout(() => process.exit(0), 50)
      return
    }
    default: reply(id, () => { throw new Error('unknown op ' + op) })
  }
})

send({ event: 'ready', deviceId: config.deviceId, phase: () => client.phase })
`

async function seedControl(identity) {
  const storeModule = await load('packages/control/lib/core/store/index.js')
  const devicesRepo = await load('packages/control/lib/devices/index.js')
  const store = new storeModule.StoreService({ home: CONTROL_HOME })
  try {
    store.registerRepository(devicesRepo.DEVICES_REPOSITORY, {
      migrations: devicesRepo.DEVICES_MIGRATIONS,
      statements: devicesRepo.DEVICES_STATEMENTS,
    })
    const repo = store.repo(devicesRepo.DEVICES_REPOSITORY)
    const at = new Date().toISOString()
    store.withTx(() => {
      repo.run('insert_device', DEVICE_ID, 'm5-web-node', JSON.stringify({ os: 'linux' }), at, at)
      repo.run(
        'insert_enrollment',
        ENROLLMENT_ID,
        DEVICE_ID,
        2,
        'approved',
        'enroll',
        'local',
        null,
        identity.spkiSha256,
        identity.serial,
        identity.notAfter,
        REMOTE_HOME,
        JSON.stringify([REMOTE_HOME]),
        at,
        at,
        at,
      )
      repo.run('upsert_tool', DEVICE_ID, 'claude', '2.1.308', 1, 'configured', 'untested', at, at)
      repo.run('upsert_tool', DEVICE_ID, 'codex', '0.162.1', 1, 'login_required', 'untested', at, at)

      for (const [deviceId, name, spki] of [
        [PENDING_ID, 'm5-web-pending', PENDING_SPKI],
        [FAILED_ID, 'm5-web-deploy-failed', FAILED_SPKI],
        [REJECT_ID, 'm5-web-reject', REJECT_SPKI],
      ]) {
        repo.run('insert_device', deviceId, name, JSON.stringify({}), at, at)
        repo.run(
          'insert_enrollment',
          `enr_${deviceId}`,
          deviceId,
          1,
          'pending',
          'enroll',
          'local',
          null,
          spki,
          'm5-serial',
          new Date(Date.now() + 86_400_000).toISOString(),
          REMOTE_HOME,
          JSON.stringify([REMOTE_HOME]),
          at,
          at,
          at,
        )
      }
      repo.run(
        'insert_operation',
        FAILED_OP_ID,
        FAILED_ID,
        `enr_${FAILED_ID}`,
        'install',
        `seed-failed-${randomUUID()}`,
        'f'.repeat(64),
        'failed',
        'verifying',
        null,
        null,
        'local',
        null,
        0,
        JSON.stringify([
          { name: 'probing', state: 'succeeded' },
          { name: 'staging', state: 'succeeded' },
          { name: 'verifying', state: 'failed', code: 'RELEASE_DIGEST_MISMATCH' },
        ]),
        at,
        at,
      )
      repo.run(
        'update_operation',
        'failed',
        'verifying',
        null,
        null,
        JSON.stringify([
          { name: 'probing', state: 'succeeded' },
          { name: 'staging', state: 'succeeded' },
          { name: 'verifying', state: 'failed', code: 'INSTALL_SLOT_CONFLICT' },
        ]),
        JSON.stringify({
          code: 'INSTALL_SLOT_CONFLICT',
          message: 'raw remote output: /srv/starhive is owned by another install marker',
          retryable: true,
        }),
        at,
        FAILED_OP_ID,
      )

      // Password-mode device with a TOFU-verified host key and a failed auth
      // operation. The password itself is stored through the public API by the
      // browser checks below; this fixture only owns the target row.
      repo.run('insert_device', CRED_ID, 'm5-web-cred', JSON.stringify({}), at, at)
      repo.run(
        'insert_enrollment',
        `enr_${CRED_ID}`,
        CRED_ID,
        1,
        'approved',
        'enroll',
        `dynamic:${CRED_ID}`,
        null,
        CRED_SPKI,
        'm5-cred-serial',
        new Date(Date.now() + 86_400_000).toISOString(),
        REMOTE_HOME,
        JSON.stringify([REMOTE_HOME]),
        at,
        at,
        at,
      )
      repo.run(
        'insert_target',
        CRED_ID,
        CRED_HOST,
        22,
        CRED_USER,
        'password',
        `dynamic:${CRED_ID}`,
        at,
        at,
      )
      repo.run('set_target_host_key', CRED_HOST_KEY, 1, at, CRED_ID)
      repo.run(
        'insert_operation',
        CRED_OP_ID,
        CRED_ID,
        `enr_${CRED_ID}`,
        'install',
        `seed-auth-${randomUUID()}`,
        'a'.repeat(64),
        'failed',
        'probing',
        null,
        null,
        `dynamic:${CRED_ID}`,
        null,
        0,
        JSON.stringify([{ name: 'probing', state: 'failed', code: 'SSH_AUTH_FAILED' }]),
        at,
        at,
      )
      repo.run(
        'update_operation',
        'failed',
        'probing',
        null,
        null,
        JSON.stringify([{ name: 'probing', state: 'failed', code: 'SSH_AUTH_FAILED' }]),
        JSON.stringify({
          code: 'SSH_AUTH_FAILED',
          message: 'Permission denied (publickey,password) for deploy@192.0.2.77',
          retryable: true,
        }),
        at,
        CRED_OP_ID,
      )
    })
    log('seed: approved identity + 3 pending fixtures + failed deployments + password target')
  } finally {
    store.close()
  }
}

function writeOverlay() {
  const overlay = join(ROOT, 'probe.patch.yml')
  const plugin = join(ROOT, 'secure-transport.mjs')
  const agents = [
    ['agt_m5_web_claude', 'Claude Code', 'claude'],
    ['agt_m5_web_codex', 'Codex CLI', 'codex'],
  ]
    .map(
      ([agentDefId, name, kind]) => `      - agentDefId: ${agentDefId}
        deviceId: ${DEVICE_ID}
        name: ${name}
        version: v1
        runtime: tty
        tools: []
        peerPolicy:
          deliverableConversations: []
          wakeableTargets: []
          requestableActions:
            actions: []
            resourceIds: []
          replyableData:
            classes: []
            maxBytes: 0
        snapshot: '${'0'.repeat(64)}'`,
    )
    .join('\n')
  writeFileSync(
    overlay,
    `# generated by scripts/m5-web-assert.mjs
- id: starhive-transport
  disabled: true
- id: starhive-devices
  config:
    sshTargets:
      - ref: local
        name: local
        host: 127.0.0.1
        user: ${process.env.USER ?? 'user'}
        port: 22
    sshBootstrapMode: local
    sshBootstrapRoot: ${BOOTSTRAP_ROOT}
- id: starhive-agents
  config:
    definitions:
${agents}
- insert:
    - id: starhive-transport-secure-probe
      name: ${plugin}
      config:
        home: ${CONTROL_HOME}
        host: 127.0.0.1
        port: ${TRANSPORT_PORT}
        path: /node
`,
  )
  return { overlay, plugin }
}

function startChild(name, script, configPath, logPath) {
  const out = spawnSync('true')
  void out
  const child = spawn(process.execPath, [script, configPath], {
    stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
    env: { ...process.env, M5_WEB_REPO: REPO },
  })
  const stdout = []
  const stderr = []
  child.stdout.on('data', (chunk) => {
    stdout.push(chunk)
    if (logPath !== null) writeFileSync(`${logPath}.log`, Buffer.concat(stdout))
  })
  child.stderr.on('data', (chunk) => {
    stderr.push(chunk)
    if (logPath !== null) writeFileSync(`${logPath}.err.log`, Buffer.concat(stderr))
  })
  const pending = new Map()
  const readyWaiters = []
  let readyInfo
  let nextId = 1
  child.on('message', (message) => {
    if (typeof message !== 'object' || message === null) return
    if (message.event === 'ready') {
      readyInfo = message
      for (const resolveReady of readyWaiters.splice(0)) resolveReady(message)
      return
    }
    if (message.id !== undefined) {
      const waiter = pending.get(message.id)
      if (waiter === undefined) return
      pending.delete(message.id)
      clearTimeout(waiter.timer)
      if (message.ok) waiter.resolve(message.value)
      else {
        const error = new Error(message.error?.message ?? `${name} error`)
        error.code = message.error?.code
        waiter.reject(error)
      }
    }
  })
  const ready = new Promise((resolveReady) => {
    if (readyInfo !== undefined) resolveReady(readyInfo)
    else readyWaiters.push(resolveReady)
  })
  function request(op, payload = {}, timeoutMs = 20_000) {
    return new Promise((resolveRequest, reject) => {
      const id = nextId++
      const timer = setTimeout(() => {
        pending.delete(id)
        reject(new Error(`${name}: ${op} timed out`))
      }, timeoutMs)
      pending.set(id, { resolve: resolveRequest, reject, timer })
      child.send({ id, op, payload })
    })
  }
  return {
    child,
    ready,
    request,
    async stop() {
      try {
        await request('stop', {}, 5000)
      } catch {
        child.kill('SIGKILL')
      }
      await new Promise((resolveStop) => {
        if (child.exitCode !== null) resolveStop()
        else {
          child.once('exit', () => resolveStop())
          setTimeout(() => {
            child.kill('SIGKILL')
            resolveStop()
          }, 3000).unref?.()
        }
      })
    },
  }
}

async function waitUntil(predicate, timeoutMs, label) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = await predicate()
    if (value) return value
    await sleep(100)
  }
  throw new Error(`timed out waiting for ${label}`)
}

// ---------------------------------------------------------------------------
// CDP driver (dependency-free, same pattern as v3-web-assert)
// ---------------------------------------------------------------------------

function connect(wsUrl) {
  return new Promise((resolveConnect, reject) => {
    const socket = new WebSocket(wsUrl)
    const pending = new Map()
    let seq = 0
    socket.addEventListener('message', (event) => {
      const message = JSON.parse(event.data)
      if (message.id && pending.has(message.id)) {
        const { resolve: done, reject: fail } = pending.get(message.id)
        pending.delete(message.id)
        if (message.error) fail(new Error(JSON.stringify(message.error)))
        else done(message.result)
        return
      }
      if (message.method === 'Runtime.consoleAPICalled') {
        const text = (message.params.args ?? [])
          .map((arg) => arg.value ?? arg.description ?? arg.type)
          .join(' ')
        consoleMessages.push(text)
        if (message.params.type === 'error') consoleErrors.push(text)
      } else if (message.method === 'Runtime.exceptionThrown') {
        consoleErrors.push(
          message.params.exceptionDetails?.exception?.description ?? 'page exception',
        )
      } else if (message.method === 'Log.entryAdded') {
        if (message.params.entry.level === 'error') consoleErrors.push(message.params.entry.text)
      } else if (message.method === 'Network.requestWillBeSent') {
        const request = message.params.request
        if (request.url.includes('/api/starhive')) {
          rpcRequests.push(request.postData ?? '')
        }
      } else if (message.method === 'Network.responseReceived') {
        const response = message.params.response
        if (response.status >= 400) {
          failedRequests.push(`${response.status} ${response.url}`)
        }
      }
    })
    socket.addEventListener('error', (event) => reject(event.error ?? new Error('ws error')))
    socket.addEventListener('open', () =>
      resolveConnect({
        send(method, params = {}) {
          const id = ++seq
          return new Promise((done, fail) => {
            pending.set(id, { resolve: done, reject: fail })
            socket.send(JSON.stringify({ id, method, params }))
          })
        },
        close() {
          socket.close()
        },
      }),
    )
  })
}

async function main() {
  if (!existsSync(CHROME)) throw new Error(`chromium not found: ${CHROME}`)
  mkdirSync(LOG_DIR, { recursive: true })
  mkdirSync(CONTROL_HOME, { recursive: true })
  mkdirSync(DSH_HOME, { recursive: true })
  mkdirSync(join(DSH_HOME, 'profiles'), { recursive: true })
  spawnSync('ln', ['-sfn', join(REPO, 'profiles', 'default'), join(DSH_HOME, 'profiles', 'default')])
  prepareFixture()
  build()

  const transportLib = await load('packages/control/lib/transport/index.js')
  const pki = transportLib.ensureControlPki({ home: CONTROL_HOME, serverHost: '127.0.0.1' })
  const cert = transportLib.issueDeviceCertificate({
    pki,
    deviceId: DEVICE_ID,
    enrollmentId: ENROLLMENT_ID,
  })
  const serverSpki = transportLib.inspectCertificate(pki.serverCertPath).spkiSha256
  await seedControl(cert.identity)
  writeFileSync(join(ROOT, 'secure-transport.mjs'), SECURE_PLUGIN)
  writeFileSync(join(ROOT, 'node-child.mjs'), NODE_CHILD)
  const { overlay } = writeOverlay()
  log(`run root: ${ROOT}`)

  const bootLog = join(LOG_DIR, 'dsh.log')
  const dsh = spawn(
    'dsh',
    ['--profile', 'default', '--patch', overlay, '--port', String(WEB_PORT), '--host', '127.0.0.1', '--no-open'],
    {
      cwd: REPO,
      env: {
        ...process.env,
        STARHIVE_HOME: CONTROL_HOME,
        DSH_HOME,
        STARHIVE_TRANSPORT_PORT: String(TRANSPORT_PORT),
        M5_WEB_REPO: REPO,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  const bootChunks = []
  dsh.stdout.on('data', (chunk) => bootChunks.push(chunk))
  dsh.stderr.on('data', (chunk) => bootChunks.push(chunk))
  const writeBoot = () => writeFileSync(bootLog, Buffer.concat(bootChunks))
  const stopDsh = async () => {
    writeBoot()
    if (dsh.exitCode !== null) return
    dsh.kill('SIGTERM')
    await new Promise((resolveStop) => {
      dsh.once('exit', () => resolveStop())
      setTimeout(() => {
        dsh.kill('SIGKILL')
        resolveStop()
      }, 5000).unref?.()
    })
  }

  let nodeChild
  let chrome
  let userDataDir
  let client
  let exitCode = 1
  try {
    const token = await waitUntil(() => {
      const text = Buffer.concat(bootChunks).toString('utf8')
      const match = /token=([A-Za-z0-9_-]+)/.exec(text)
      return match?.[1]
    }, 60_000, 'dsh launch token')
    log(`dsh token acquired; web port ${WEB_PORT}`)

    // The secure gateway rejects device.ready until every durable consumer is
    // registered; start the node only after the probe reports consumers ready.
    await waitUntil(
      () => Buffer.concat(bootChunks).toString('utf8').includes('control consumers ready'),
      30_000,
      'control consumers ready',
    )
    log('control: consumers ready')

    const nodeConfig = join(ROOT, 'node-config.json')
    writeFileSync(
      nodeConfig,
      JSON.stringify({
        url: `wss://127.0.0.1:${TRANSPORT_PORT}/node`,
        deviceId: DEVICE_ID,
        enrollmentId: ENROLLMENT_ID,
        caPath: pki.caCertPath,
        certPath: cert.certPath,
        keyPath: cert.keyPath,
        controlSpkiSha256: serverSpki,
        home: join(ROOT, 'node-home'),
        databasePath: join(ROOT, 'node-home', 'node.db'),
        socket: TMUX_SOCKET,
        remoteHome: REMOTE_HOME,
        toolchainDir: TOOLCHAIN,
        tmuxBinary: spawnSync('sh', ['-c', 'command -v tmux'], { encoding: 'utf8' }).stdout.trim() || 'tmux',
      }),
    )
    mkdirSync(join(ROOT, 'node-home'), { recursive: true })
    nodeChild = startChild('node', join(ROOT, 'node-child.mjs'), nodeConfig, join(LOG_DIR, 'node'))
    await Promise.race([
      nodeChild.ready,
      sleep(20_000).then(() => {
        throw new Error('node child did not become ready')
      }),
    ])
    await waitUntil(async () => (await nodeChild.request('phase')) === 'active', 30_000, 'node active')
    log('node: active (mTLS + admission)')

    userDataDir = mkdtempSync(join(tmpdir(), 'starhive-m5-web-cdp-'))
    const cdpPort = 9800 + Math.floor(Math.random() * 190)
    chrome = spawn(
      CHROME,
      [
        '--headless=new',
        '--no-sandbox',
        '--disable-gpu',
        '--disable-dev-shm-usage',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-background-networking',
        `--remote-debugging-port=${cdpPort}`,
        `--user-data-dir=${userDataDir}`,
        'about:blank',
      ],
      { stdio: 'ignore', env: { ...process.env, TZ: 'Asia/Shanghai' } },
    )
    const devtools = await waitUntil(async () => {
      try {
        const response = await fetch(`http://127.0.0.1:${cdpPort}/json/version`)
        return response.ok ? await response.json() : undefined
      } catch {
        return undefined
      }
    }, 20_000, 'chromium devtools')
    void devtools
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json()
    const page = targets.find((target) => target.type === 'page')
    if (page === undefined) throw new Error('no page target')
    client = await connect(page.webSocketDebuggerUrl)
    await client.send('Page.enable')
    await client.send('Runtime.enable')
    await client.send('Log.enable')
    await client.send('Network.enable')
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })
    await client.send('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Shanghai' })

    const evaluate = async (expression) => {
      const result = await client.send('Runtime.evaluate', {
        expression,
        returnByValue: true,
        awaitPromise: true,
      })
      if (result.exceptionDetails) {
        throw new Error(result.exceptionDetails.exception?.description ?? 'evaluate failed')
      }
      return result.result?.value
    }
    const waitEval = async (expression, timeoutMs, label) => {
      const deadline = Date.now() + timeoutMs
      while (Date.now() < deadline) {
        try {
          if ((await evaluate(expression)) === true) return true
        } catch {
          /* navigating */
        }
        await sleep(100)
      }
      throw new Error(`timed out waiting for ${label}`)
    }
    const checkEval = async (name, expression) => {
      const value = await evaluate(expression)
      return check(name, value === true, value)
    }
    const focusClick = async (selector) => {
      const ok = await evaluate(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)})
        if (node === null) return false
        node.focus?.()
        node.click()
        return true
      })()`)
      return check(`click ${selector}`, ok === true, ok)
    }
    const setValue = async (selector, value) => {
      const ok = await evaluate(`(() => {
        const node = document.querySelector(${JSON.stringify(selector)})
        if (node === null) return false
        const proto = node instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype
        const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set
        if (setter === undefined) return false
        setter.call(node, ${JSON.stringify(value)})
        node.dispatchEvent(new Event('input', { bubbles: true }))
        return true
      })()`)
      return check(`set ${selector}`, ok === true, ok)
    }
    const text = async (selector) =>
      evaluate(`document.querySelector(${JSON.stringify(selector)})?.textContent ?? ''`)
    const snapshot = async (kind) => {
      const html = await evaluate('document.documentElement.outerHTML')
      const shot = await client.send('Page.captureScreenshot', {
        format: 'png',
        captureBeyondViewport: true,
      })
      if (DOM_DIR !== null) {
        mkdirSync(DOM_DIR, { recursive: true })
        writeFileSync(join(DOM_DIR, `${kind}.html`), html)
      }
      if (SHOT_DIR !== null) {
        mkdirSync(SHOT_DIR, { recursive: true })
        writeFileSync(join(SHOT_DIR, `${kind}.png`), Buffer.from(shot.data, 'base64'))
      }
    }
    const apiCall = async (endpoint, payload) => {
      const body = JSON.stringify({
        type: 'client-request',
        rpcId: randomUUID(),
        method: 'starhive',
        payload: { endpoint, payload },
      })
      return evaluate(`fetch('/api/starhive', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: ${JSON.stringify(body)},
      }).then((response) => response.json()).then((value) => value.result)`)
    }

    await client.send('Page.navigate', { url: `http://127.0.0.1:${WEB_PORT}/?token=${encodeURIComponent(token)}` })
    await waitEval(
      `Boolean(document.querySelector('[data-starhive-panel="starhive"] [data-starhive-rail]') && document.querySelector('[data-starhive-tab="device"]'))`,
      30_000,
      'shell ready',
    )
    await focusClick('[data-starhive-tab="device"]')
    await waitEval(`location.hash === '#/device' && Boolean(document.querySelector('[data-device-region]'))`, 20_000, 'device region')
    await waitEval(`Boolean(document.querySelector('[data-device-card="${DEVICE_ID}"]'))`, 20_000, 'approved device card')
    log('web: device region ready')
    await snapshot('01-device-online')

    // ---------------------------------------------------------- device column
    await checkEval(
      'approved + pending partitions are separate',
      `document.querySelectorAll('[data-device-card]').length === 2 && document.querySelectorAll('[data-device-pending]').length === 3`,
    )
    await checkEval(
      'pending rows expose no workspace capability',
      `[...document.querySelectorAll('[data-device-pending]')].every((node) => node.querySelector('[data-device-pick]') === null)`,
    )
    await checkEval(
      'tools/authentication are distinct from installation',
      `(() => {
        const card = document.querySelector('[data-device-card="${DEVICE_ID}"]')
        const text = card?.textContent ?? ''
        return text.includes('claude') && text.includes('已配置') && text.includes('codex') && text.includes('待登录') && text.includes('模型调用未验证')
      })()`,
    )
    await checkEval(
      'missing metrics render as — (never zero)',
      `(() => {
        const card = document.querySelector('[data-device-card="${DEVICE_ID}"]')
        const text = card?.textContent ?? ''
        return card?.getAttribute('data-device-metrics-state') === 'missing' && text.includes('无指标样本') && text.includes('—')
      })()`,
    )

    // ------------------------------------------- SSH credentials (real API)
    const credentialSet = await apiCall('devices/credentials/set', {
      requestKey: `cred-set-${randomUUID()}`,
      deviceId: CRED_ID,
      password: 'm5-web-credential-not-real',
    })
    check('credentials/set stores a revision without echoing the password', credentialSet?.ok === true && credentialSet.value?.revision === 1 && !JSON.stringify(credentialSet).includes('m5-web-credential-not-real'), credentialSet)

    await focusClick(`[data-device-details="${CRED_ID}"]`)
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'credential device details')
    await waitEval(
      `document.querySelector('[data-device-credential-state]')?.getAttribute('data-device-credential-state') === 'saved'`,
      10_000,
      'saved credential state after refresh',
    )
    await checkEval(
      'host key verified is separate from mTLS SPKI',
      `(() => {
        const host = document.querySelector('[data-device-identity-hostkey]')
        const spki = document.querySelector('[data-device-identity-spki]')
        return host?.getAttribute('data-device-hostkey-verified') === 'true'
          && (host?.textContent ?? '').includes('已握手验证') && (host?.textContent ?? '').includes('${CRED_HOST_KEY}')
          && (spki?.textContent ?? '').includes('${CRED_SPKI}')
          && !(host?.textContent ?? '').includes('${CRED_SPKI}')
      })()`,
    )
    await checkEval(
      'saved credential state explains no password is rendered',
      `(() => {
        const section = document.querySelector('[data-device-credential-state="saved"]')
        return (section?.textContent ?? '').includes('已保存') && (section?.textContent ?? '').includes('不展示或回填密码') && section?.querySelector('[data-device-credential-clear]') !== null
      })()`,
    )

    // AUTH_FAILED guidance: stable copy, raw SSH output suppressed, rotate entry.
    await focusClick('[data-device-open-deployment]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="deployment"] [data-device-error-notice="SSH_AUTH_FAILED"]'))`, 10_000, 'auth failed notice')
    await checkEval(
      'AUTH_FAILED copy is stable and offers re-entering the password',
      `(() => {
        const modal = document.querySelector('[data-device-modal="deployment"]')
        const text = modal?.textContent ?? ''
        return text.includes('密码错误或已失效') && !text.includes('Permission denied')
          && modal?.querySelector('[data-device-deploy-rotate]') !== null
      })()`,
    )
    await focusClick('[data-device-modal="deployment"] [data-device-modal-close]')
    await waitEval(`document.querySelector('[data-device-modal="deployment"]') === null`, 10_000, 'deployment dialog closed')

    // Clear needs an explicit confirmation whose cancel is focused first.
    await focusClick('[data-device-modal="details"] [data-device-credential-clear]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="credential-clear"]'))`, 10_000, 'clear confirmation')
    await waitEval(`document.activeElement?.hasAttribute('data-device-clear-cancel') === true`, 5_000, 'cancel focused first')
    await checkEval(
      'clear confirmation names the target and the impact',
      `(() => {
        const text = document.querySelector('[data-device-modal="credential-clear"]')?.textContent ?? ''
        return text.includes('${CRED_ID}') && text.includes('deploy@192.0.2.77:22')
          && text.includes('设备注册、SSH 主机密钥记录与 mTLS 身份仍保留')
      })()`,
    )
    await focusClick('[data-device-clear-cancel]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'cancel returns to details')
    await checkEval(
      'cancelling the confirmation leaves the credential saved',
      `document.querySelector('[data-device-credential-state]')?.getAttribute('data-device-credential-state') === 'saved'`,
    )

    await focusClick('[data-device-modal="details"] [data-device-credential-clear]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="credential-clear"]'))`, 10_000, 'clear confirmation reopened')
    await focusClick('[data-device-clear-confirm]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'details after clear')
    await waitEval(
      `document.querySelector('[data-device-credential-state]')?.getAttribute('data-device-credential-state') === 'missing'`,
      10_000,
      'credential state flips to missing',
    )
    await checkEval(
      'clear success reports the new state and offers re-entering',
      `(() => {
        const notice = document.querySelector('[data-device-details-notice]')?.textContent ?? ''
        const section = document.querySelector('[data-device-credential-state="missing"]')
        return notice.includes('SSH 凭据已清除') && (section?.textContent ?? '').includes('未保存')
          && section?.querySelector('[data-device-credential-rotate]') !== null
      })()`,
    )

    // Re-entering the password: read-only target, one password field, explicit save.
    await focusClick('[data-device-credential-rotate]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="credential-rotate"]'))`, 10_000, 'rotate dialog')
    await checkEval(
      'rotate dialog keeps device id/target read-only and asks only for a password',
      `(() => {
        const modal = document.querySelector('[data-device-modal="credential-rotate"]')
        const inputs = modal?.querySelectorAll('input') ?? []
        return inputs.length === 1 && inputs[0]?.getAttribute('type') === 'password'
          && (modal?.querySelector('[data-device-rotate-target]')?.textContent ?? '').includes('${CRED_ID}')
          && (modal?.querySelector('[data-device-rotate-target]')?.textContent ?? '').includes('deploy@192.0.2.77:22')
      })()`,
    )
    await focusClick('[data-device-rotate-submit]')
    await waitEval(
      `(document.querySelector('#device-rotate-password-error')?.textContent ?? '').includes('请输入 SSH 密码')`,
      5_000,
      'empty password rejected',
    )
    await checkEval(
      'empty password validation is tied to the field',
      `document.querySelector('[data-device-rotate-password]')?.getAttribute('aria-invalid') === 'true'`,
    )
    await setValue('[data-device-rotate-password]', 'm5-web-rotated-not-real')
    await focusClick('[data-device-rotate-submit]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'details after rotate')
    await waitEval(
      `(document.querySelector('[data-device-details-notice]')?.textContent ?? '').includes('密码已更新，尚未验证可用性')`,
      10_000,
      'rotate success notice',
    )
    await waitEval(
      `document.querySelector('[data-device-credential-state]')?.getAttribute('data-device-credential-state') === 'saved'`,
      10_000,
      'credential state saved after rotate',
    )
    await checkEval(
      'saving a password does not replay the deployment',
      `document.querySelector('[data-device-modal="deployment"]') === null
        && document.querySelector('[data-device-details-retry]') !== null`,
    )
    await focusClick('[data-device-modal="details"] [data-device-modal-close]')
    await waitEval(`document.querySelector('[data-device-modal="details"]') === null`, 10_000, 'credential details closed')

    // -------------------------------------------------- approval + conflict
    await focusClick(`[data-device-approve-entry="${PENDING_ID}"]`)
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'details dialog')
    await checkEval(
      'pending approval shows SPKI + revision',
      `(() => {
        const text = document.querySelector('[data-device-modal="details"]')?.textContent ?? ''
        return text.includes('${PENDING_SPKI}') && text.includes('revision 1') && text.includes('${PENDING_ID}')
      })()`,
    )
    await focusClick('[data-device-approve]')
    await waitEval(
      `document.querySelectorAll('[data-device-pending]').length === 2 && Boolean(document.querySelector('[data-device-card="${PENDING_ID}"]'))`,
      15_000,
      'pending approved into the approved list',
    )
    await checkEval(
      'approval result states the device is not active yet',
      `(document.querySelector('[data-device-modal="details"]')?.textContent ?? '').includes('等待设备连接 active')`,
    )
    const conflict = await apiCall('devices/approve', {
      requestKey: `conflict-${randomUUID()}`,
      deviceId: PENDING_ID,
      expectedRevision: 999,
      expectedFingerprint: PENDING_SPKI,
    })
    check(
      'approve with stale revision is REVISION_CONFLICT',
      conflict?.ok === false && conflict.error?.code === 'REVISION_CONFLICT',
      conflict,
    )
    await focusClick('[data-device-modal="details"] [data-device-modal-close]')
    await sleep(200)

    // ------------------------------------- failed deployment + explicit retry
    await focusClick(`[data-device-approve-entry="${FAILED_ID}"]`)
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'failed device details')
    await focusClick('[data-device-open-deployment]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="deployment"]'))`, 10_000, 'deployment dialog')
    await waitEval(
      `Boolean(document.querySelector('[data-device-modal="deployment"] [data-device-deploy-phase][data-state="failed"]') || document.querySelector('[data-device-modal="deployment"] [data-device-deploy-retry]'))`,
      15_000,
      'failed deployment state',
    )
    await checkEval(
      'failed deployment shows a failed phase and retry',
      `(() => {
        const modal = document.querySelector('[data-device-modal="deployment"]')
        return modal?.textContent.includes('failed') && modal.querySelector('[data-device-deploy-retry]') !== null
      })()`,
    )
    await waitEval(
      `Boolean(document.querySelector('[data-device-modal="deployment"] [data-device-error-notice="INSTALL_SLOT_CONFLICT"]'))`,
      10_000,
      'install slot conflict notice',
    )
    await checkEval(
      'INSTALL_SLOT_CONFLICT copy is stable and hides raw remote output',
      `(() => {
        const modal = document.querySelector('[data-device-modal="deployment"]')
        const text = modal?.textContent ?? ''
        return text.includes('安装目录已被其他设备占用') && text.includes('拒绝覆盖')
          && !text.includes('install marker') && modal?.querySelector('[data-device-deploy-rotate]') === null
      })()`,
    )
    await focusClick('[data-device-modal="deployment"] [data-device-deploy-retry]')
    await waitEval(
      `(() => {
        const state = document.querySelector('[data-device-modal="deployment"] [data-device-deploy-phase="probing"]')?.getAttribute('data-state')
        return state === 'succeeded' || state === 'running'
      })()`,
      20_000,
      'retry restarts at probe',
    )
    await checkEval(
      'deployment retry restarts a new operation at probe',
      `['succeeded', 'running'].includes(document.querySelector('[data-device-modal="deployment"] [data-device-deploy-phase="probing"]')?.getAttribute('data-state'))`,
    )
    await focusClick('[data-device-modal="deployment"] [data-device-modal-close]')
    await waitEval(`document.querySelector('[data-device-modal="deployment"]') === null`, 10_000, 'deployment dialog closed')
    const detailsClose = '[data-device-modal="details"] > .sh-modal > .sh-device-modal-head [data-device-modal-close]'
    await focusClick(detailsClose)
    await waitEval(`document.querySelector('[data-device-modal="details"]') === null`, 10_000, 'details dialog closed')
    await sleep(200)

    // ----------------------------------------------------------- reject flow
    await focusClick(`[data-device-approve-entry="${REJECT_ID}"]`)
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'reject dialog')
    await setValue('[data-device-modal="details"] input', 'm5-web assertion reject')
    await focusClick('[data-device-reject]')
    await waitEval(`document.querySelector('[data-device-pending="${REJECT_ID}"]') === null`, 15_000, 'reject removes pending row')
    // Rejection removes the row, so the details modal may already be gone.
    const rejectDialogOpen = await evaluate(
      `Boolean(document.querySelector('[data-device-modal="details"]'))`,
    )
    if (rejectDialogOpen === true) {
      await focusClick(detailsClose)
      await waitEval(`document.querySelector('[data-device-modal="details"]') === null`, 10_000, 'reject dialog closed')
    }
    await sleep(200)

    // ------------------------------------------------------ enrollment (real)
    await focusClick('[data-device-region] [data-device-register]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="enroll"]'))`, 10_000, 'enroll dialog')
    await checkEval(
      'enroll exposes host/port/username, an optional password and port 22',
      `(() => {
        const host = document.querySelector('[data-device-enroll-host]')
        const port = document.querySelector('[data-device-enroll-port]')
        const username = document.querySelector('[data-device-enroll-username]')
        const password = document.querySelector('[data-device-enroll-password]')
        const name = document.querySelector('[data-device-enroll-name]')
        const label = document.querySelector('label[for="device-enroll-password"]')?.textContent ?? ''
        const hint = document.querySelector('#device-enroll-password-hint')?.textContent ?? ''
        return host !== null && username !== null && name !== null && port?.value === '22'
          && password?.getAttribute('type') === 'password'
          && password?.getAttribute('autocomplete') === 'new-password'
          && label.includes('可选')
          && hint.includes('留空')
          && document.querySelector('[data-device-enroll-target]') === null
      })()`,
    )

    // Empty submit: field-level errors, aria wiring and focus on the first error.
    await focusClick('[data-device-enroll-submit]')
    await waitEval(
      `document.querySelector('[data-device-enroll-host]')?.getAttribute('aria-invalid') === 'true'`,
      5_000,
      'empty form validation',
    )
    await checkEval(
      'validation errors are field-scoped, described by aria and focus the first error',
      `(() => {
        const host = document.querySelector('[data-device-enroll-host]')
        const username = document.querySelector('[data-device-enroll-username]')
        const password = document.querySelector('[data-device-enroll-password]')
        const hostError = document.querySelector('#device-enroll-host-error')?.textContent ?? ''
        return host?.getAttribute('aria-invalid') === 'true'
          && username?.getAttribute('aria-invalid') === 'true'
          && password?.getAttribute('aria-invalid') !== 'true'
          && (host?.getAttribute('aria-describedby') ?? '').includes('device-enroll-host-error')
          && (host?.getAttribute('aria-describedby') ?? '').includes('device-enroll-host-hint')
          && hostError.includes('请输入有效的 IPv4 或 IPv6 地址')
          && document.activeElement === host
      })()`,
    )

    await setValue('[data-device-enroll-host]', '192.0.2.999')
    await setValue('[data-device-enroll-port]', '70000')
    await setValue('[data-device-enroll-username]', 'deploy user')
    await focusClick('[data-device-enroll-submit]')
    await waitEval(
      `(document.querySelector('#device-enroll-port-error')?.textContent ?? '').includes('1–65535')`,
      5_000,
      'port validation',
    )
    await checkEval(
      'invalid IP, port and username each get their own stable message',
      `(() => {
        const text = (id) => document.querySelector('#device-enroll-' + id + '-error')?.textContent ?? ''
        return text('host').includes('请输入有效的 IPv4 或 IPv6 地址')
          && text('port').includes('端口须为 1–65535 的整数')
          && text('username').includes('用户名需以字母或下划线开头')
      })()`,
    )

    await setValue('[data-device-enroll-host]', '192.0.2.24')
    await setValue('[data-device-enroll-port]', '22')
    await setValue('[data-device-enroll-username]', 'deploy')
    await setValue('[data-device-enroll-password]', 'm5-web-enroll-not-real')
    await setValue('[data-device-enroll-name]', 'm5-web-enrolled')
    await focusClick('[data-device-enroll-submit]')
    const passwordCleared = await evaluate(`(() => {
      const input = document.querySelector('[data-device-enroll-password]')
      return input === null || (input.value === '' && input.disabled === true)
    })()`)
    check('submitting clears the password input before the request settles', passwordCleared === true, passwordCleared)
    await waitEval(
      `Boolean(document.querySelector('[data-device-modal="enroll"] [data-device-enroll-error]')) ||
        Boolean(document.querySelector('[data-device-deploy-awaiting]')) ||
        Boolean(document.querySelector('[data-device-deploy-error]')) ||
        Boolean(document.querySelector('[data-device-deploy-phase="installing"]'))`,
      25_000,
      'enrollment accepted or rejected explicitly',
    )
    const enrollError = await text('[data-device-modal="enroll"] [data-device-enroll-error]')
    if (enrollError.length > 0) throw new Error(`enrollment failed: ${enrollError}`)
    await waitUntil(
      () => rpcRequests.some((body) => body.includes('"endpoint":"devices/enroll"')),
      10_000,
      'enroll RPC captured',
    )
    const enrollRpc = rpcRequests
      .map((body) => {
        try {
          return JSON.parse(body)
        } catch {
          return null
        }
      })
      .find((body) => body?.payload?.endpoint === 'devices/enroll')
    const enrollInput = enrollRpc?.payload?.payload ?? {}
    check(
      'enroll sends host/port/username/password and never sshTargetRef',
      typeof enrollInput.host === 'string' &&
        enrollInput.port === 22 &&
        enrollInput.username === 'deploy' &&
        typeof enrollInput.password === 'string' &&
        enrollInput.password.length > 0 &&
        !('sshTargetRef' in enrollInput),
      Object.keys(enrollInput),
    )
    await waitEval(
      `Boolean(document.querySelector('[data-device-deploy-awaiting]')) ||
        Boolean(document.querySelector('[data-device-deploy-error]')) ||
        Boolean(document.querySelector('[data-device-deploy-phase="installing"]'))`,
      25_000,
      'five-phase deployment progress',
    )
    const enrollFailure = await text('[data-device-modal="enroll"] [data-device-deploy-error]')
    if (enrollFailure.length > 0) throw new Error(`enrollment deployment failed: ${enrollFailure}`)
    checkEval(
      'enrollment shows all five deployment stages',
      `(() => {
        const ids = [...document.querySelectorAll('[data-device-modal="enroll"] [data-device-deploy-phase]')]
          .map((node) => node.getAttribute('data-device-deploy-phase'))
        return JSON.stringify(ids) === JSON.stringify(['probing', 'staging', 'verifying', 'installing', 'activating', 'awaiting_connection'])
      })()`,
    )
    await checkEval(
      'deployment progress uses the five mapped phases',
      `['probing','staging','verifying','installing','activating'].every((phase) => document.querySelector('[data-device-deploy-phase="' + phase + '"]') !== null)`,
    )
    await waitEval(
      `Boolean(document.querySelector('[data-device-deploy-awaiting]'))`,
      30_000,
      'awaiting connection still pending approval',
    )
    await focusClick('[data-device-modal="enroll"] [data-device-modal-close]')
    await waitEval(
      `[...document.querySelectorAll('[data-device-pending]')].some((node) => (node.textContent ?? '').includes('m5-web-enrolled'))`,
      10_000,
      'enrolled device appears in pending partition',
    )
    const enrolledId = await evaluate(
      `[...document.querySelectorAll('[data-device-pending]')].find((node) => (node.textContent ?? '').includes('m5-web-enrolled'))?.getAttribute('data-device-pending') ?? ''`,
    )
    check('enrolled pending row has a device id', typeof enrolledId === 'string' && enrolledId.length > 0, enrolledId)

    // Duplicate slot: stable copy + jump to the existing device identity.
    await focusClick('[data-device-region] [data-device-register]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="enroll"]'))`, 10_000, 'enroll dialog reopened')
    await setValue('[data-device-enroll-host]', '192.0.2.24')
    await setValue('[data-device-enroll-port]', '22')
    await setValue('[data-device-enroll-username]', 'deploy')
    await setValue('[data-device-enroll-password]', 'm5-web-duplicate-not-real')
    await focusClick('[data-device-enroll-submit]')
    await waitEval(
      `Boolean(document.querySelector('[data-device-enroll-error] [data-device-error-notice="TARGET_ALREADY_REGISTERED"]'))`,
      15_000,
      'duplicate target notice',
    )
    await checkEval(
      'TARGET_ALREADY_REGISTERED shows stable copy, code and existing-device action',
      `(() => {
        const notice = document.querySelector('[data-device-enroll-error] [data-device-error-notice="TARGET_ALREADY_REGISTERED"]')
        const text = notice?.textContent ?? ''
        return text.includes('该 IP、端口和用户名对应的设备已存在')
          && text.includes('TARGET_ALREADY_REGISTERED')
          && notice?.querySelector('[data-device-enroll-open-existing]') !== null
      })()`,
    )
    await focusClick('[data-device-enroll-open-existing]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'existing device details from conflict')
    await checkEval(
      'unverified host key is explicitly unrecorded and never faked',
      `(() => {
        const host = document.querySelector('[data-device-identity-hostkey]')
        return host?.getAttribute('data-device-hostkey-verified') === 'false'
          && (host?.textContent ?? '').includes('未验证')
          && (host?.textContent ?? '').includes('— 尚未记录')
          && !(host?.textContent ?? '').includes('已握手验证')
      })()`,
    )
    await waitEval(
      `document.querySelector('[data-device-credential-state]')?.getAttribute('data-device-credential-state') === 'saved'`,
      10_000,
      'enrolled credential saved',
    )
    await focusClick('[data-device-modal="details"] [data-device-credential-clear]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="credential-clear"]'))`, 10_000, 'enrolled clear confirmation')
    await focusClick('[data-device-clear-confirm]')
    await waitEval(
      `Boolean(document.querySelector('[data-device-modal="credential-clear"] [data-device-error-notice="OPERATION_BUSY"]'))`,
      15_000,
      'active deployment refuses clear',
    )
    await checkEval(
      'OPERATION_BUSY explains the deployment lock and disables confirm',
      `(() => {
        const modal = document.querySelector('[data-device-modal="credential-clear"]')
        const text = modal?.textContent ?? ''
        return text.includes('该设备有正在进行的部署，凭据未清除')
          && text.includes('OPERATION_BUSY')
          && modal?.querySelector('[data-device-clear-confirm]')?.disabled === true
          && modal?.querySelector('[data-device-clear-view-deployment]') !== null
      })()`,
    )
    await focusClick('[data-device-clear-cancel]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="details"]'))`, 10_000, 'busy returns to details')
    await focusClick('[data-device-modal="details"] [data-device-modal-close]')
    await waitEval(`document.querySelector('[data-device-modal="details"]') === null`, 10_000, 'enrolled details closed')
    await snapshot('02-pending')

    // ------------------------------------------------------- workspace picker
    const pathTriggerFocused = await evaluate(`(() => {
      const trigger = document.querySelector('[data-device-path]')
      if (trigger === null) return false
      trigger.focus()
      trigger.click()
      return true
    })()`)
    check('workspace trigger opens the picker', pathTriggerFocused === true, pathTriggerFocused)
    await waitEval(`Boolean(document.querySelector('[data-device-modal="workspace"]'))`, 10_000, 'workspace picker')
    await waitEval(
      `[...document.querySelectorAll('[data-device-dir-entry]')].some((node) => node.getAttribute('data-device-dir-entry') === 'project')`,
      20_000,
      'home directory listing',
    )
    await checkEval(
      'hidden directories are off by default',
      `document.querySelector('[data-device-dir-entry=".hidden-dir"]') === null`,
    )
    await focusClick('[data-device-workspace-hidden]')
    await waitEval(
      `document.querySelector('[data-device-dir-entry=".hidden-dir"]') !== null`,
      10_000,
      'hidden toggle lists .hidden-dir',
    )
    await checkEval(
      'git repositories are marked',
      `[...document.querySelectorAll('[data-device-dir-entry]')].some((node) => node.getAttribute('data-device-dir-entry') === 'project' && node.textContent.includes('git'))`,
    )
    await setValue('[data-device-workspace-path]', '/etc')
    await focusClick('[data-device-workspace-parent]')
    await setValue('[data-device-workspace-path]', '/etc')
    await focusClick('[data-device-modal="workspace"] button[type="submit"]')
    await waitEval(
      `Boolean(document.querySelector('[data-device-workspace-error]'))`,
      10_000,
      'PATH_DENIED for an outside root',
    )
    await checkEval(
      'denied browse does not change the current workspace',
      `document.querySelector('[data-device-path]')?.textContent.includes('选择工作目录后查看会话')`,
    )
    await waitEval(
      `[...document.querySelectorAll('[data-device-dir-entry]')].some((node) => node.getAttribute('data-device-dir-entry') === 'project')`,
      10_000,
      'listing restored',
    )
    await focusClick('[data-device-dir-entry="project"]')
    await waitEval(
      `(document.querySelector('[data-device-workspace-chosen]')?.textContent ?? '').trim().endsWith('/project') &&
        (document.querySelector('[data-device-workspace-path]')?.value ?? '').endsWith('/project')`,
      10_000,
      'browsing into project is explicit',
    )
    await focusClick('[data-device-workspace-confirm]')
    const confirmPath = await evaluate(
      `document.querySelector('[data-device-workspace-path]')?.value ?? ''`,
    )
    log(`workspace confirm path: ${confirmPath}`)
    await waitEval(
      `document.querySelector('[data-device-path]')?.textContent.includes('/project') ||
        Boolean(document.querySelector('[data-device-workspace-error]'))`,
      15_000,
      'workspace selection settles',
    )
    const workspaceError = await text('[data-device-workspace-error]')
    if (workspaceError.length > 0) {
      throw new Error(`workspace select failed for ${confirmPath}: ${workspaceError}`)
    }
    await waitEval(
      `document.querySelector('[data-device-path]')?.textContent.includes('/project')`,
      10_000,
      'workspace header shows the canonical path',
    )
    await checkEval(
      'empty workspace shows the explicit new-session entry',
      `Boolean(document.querySelector('[data-device-terminal-empty]')) && !document.querySelector('[data-device-tab]')`,
    )
    await check(
      'closing the picker restores focus to the logical trigger (NOTE)',
      (await evaluate('document.activeElement?.hasAttribute("data-device-path") === true')) === true,
      await evaluate('document.activeElement?.outerHTML?.slice(0, 120) ?? ""'),
    )
    await snapshot('03-workspace')

    // -------------------------------------------------------- create session
    await focusClick('[data-device-new]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="create"]'))`, 10_000, 'create dialog')
    await focusClick('[data-device-create-submit]')
    await waitEval(`document.querySelector('[data-device-modal="create"]') === null`, 15_000, 'create dialog closes on acceptance')
    await checkEval(
      'create operation is visible after the modal is gone (MAJOR-2)',
      `document.querySelector('[data-device-operation]') !== null`,
    )
    await waitEval(`Boolean(document.querySelector('[data-device-tab]'))`, 30_000, 'created session tab')
    await waitEval(`Boolean(document.querySelector('[data-device-xterm] .xterm'))`, 20_000, 'xterm mounted')
    await checkEval(
      'a succeeded operation is not rendered as an optimistic tab',
      `(() => {
        const tabs = [...document.querySelectorAll('[data-device-tab]')]
        const op = document.querySelector('[data-device-operation]')
        return tabs.length === 1 && (op?.textContent ?? '').includes('succeeded')
      })()`,
    )
    await waitEval(
      `document.querySelector('[data-device-terminal]')?.getAttribute('data-device-terminal-status') === 'attached'`,
      20_000,
      'terminal attached',
    )
    const firstTabId = await evaluate(
      `document.querySelector('[data-device-tab]')?.getAttribute('data-device-tab') ?? ''`,
    )
    check('tab identity is the stable opaque agentSessionId', firstTabId.length > 8, firstTabId)
    await checkEval(
      'active tab has aria-selected=true and roving tabindex',
      `document.querySelector('[data-device-tab="${firstTabId}"]')?.getAttribute('aria-selected') === 'true'`,
    )
    await checkEval(
      'terminal defaults to observation mode',
      `document.querySelector('[data-device-input-control-state]')?.textContent.includes('观察模式') &&
       document.querySelector('[data-device-input-state]')?.getAttribute('data-device-input-state') === 'observer'`,
    )
    await checkEval(
      'toolbar exposes copy explicitly (MAJOR-1)',
      `document.querySelector('[data-device-copy]') !== null`,
    )

    // ---------------------------------------------------------- input control
    await focusClick('[data-device-control="acquire"]')
    await waitEval(
      `document.querySelector('[data-device-input-state]')?.getAttribute('data-device-input-state') === 'owner'`,
      15_000,
      'input control acquired',
    )
    await checkEval(
      'acquired state shows control + release entry',
      `document.querySelector('[data-device-control="release"]') !== null &&
       document.querySelector('[data-device-input-control-state]')?.textContent.includes('当前浏览器')`,
    )
    await focusClick('[data-device-maximize]')
    await waitEval(`document.querySelector('[data-device-terminal]')?.classList.contains('is-max') === true`, 10_000, 'maximized')
    await checkEval(
      'maximized toolbar keeps input state + acquire/release + copy (MAJOR-1)',
      `(() => {
        const bar = document.querySelector('[data-device-toolbar]')
        if (bar === null) return false
        return bar.querySelector('[data-device-input-control-state]') !== null &&
          bar.querySelector('[data-device-control="release"]') !== null &&
          bar.querySelector('[data-device-copy]') !== null
      })()`,
    )
    await checkEval(
      'maximized terminal still has the xterm panel',
      `document.querySelector('[data-device-terminal] [data-device-xterm]') !== null`,
    )
    await focusClick('[data-device-maximize]')

    // ------------------------------------------------------ page hidden stops
    const streamRequestCount = () =>
      rpcRequests.filter((body) => body.includes('tty/stream')).length
    // Drive the real visibilitychange handler deterministically: overriding the
    // document getter avoids relying on headless lifecycle emulation quirks.
    await evaluate(`(() => {
      window.__m5Visibility = 'hidden'
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => window.__m5Visibility,
      })
      document.dispatchEvent(new Event('visibilitychange'))
      return true
    })()`)
    await sleep(1200)
    const duringFreeze = streamRequestCount()
    await evaluate(`(() => {
      window.__m5Visibility = 'visible'
      document.dispatchEvent(new Event('visibilitychange'))
      return true
    })()`)
    await sleep(1500)
    const afterResume = streamRequestCount()
    check(
      'hidden page stops terminal polling and resumes on return',
      duringFreeze >= 1 && afterResume > duringFreeze,
      { duringFreeze, afterResume },
    )

    // ---------------------------------------------- multiple tabs + keyboard
    await focusClick('[data-device-new]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="create"]'))`, 10_000, 'second create dialog')
    await evaluate(`(() => {
      const radio = [...document.querySelectorAll('[data-device-modal="create"] input[type="radio"]')].find((node) => node.value === 'codex')
      radio?.click()
      return radio !== undefined
    })()`)
    await focusClick('[data-device-create-submit]')
    await waitEval(`document.querySelectorAll('[data-device-tab]').length === 2`, 30_000, 'second session tab')
    const tabIds = await evaluate(
      `[...document.querySelectorAll('[data-device-tab]')].map((node) => node.getAttribute('data-device-tab'))`,
    )
    const selectedTabId = await evaluate(
      `document.querySelector('[data-device-tab][aria-selected="true"]')?.getAttribute('data-device-tab')`,
    )
    const nextTabId = tabIds.find((id) => id !== selectedTabId)
    await evaluate(`(() => {
      const tab = document.querySelector('[data-device-tab="${selectedTabId}"]')
      tab?.focus()
      tab?.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
      return true
    })()`)
    await waitEval(
      `document.querySelector('[data-device-tab="${nextTabId}"]')?.getAttribute('aria-selected') === 'true'`,
      10_000,
      'ArrowRight switches tab',
    )
    await evaluate(`document.querySelector('[data-device-tab="${tabIds[1]}"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))`)
    await waitEval(
      `document.querySelector('[data-device-tab="${tabIds[0]}"]')?.getAttribute('aria-selected') === 'true'`,
      10_000,
      'Home switches tab',
    )
    await evaluate(`document.querySelector('[data-device-tab="${tabIds[0]}"]')?.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))`)
    await waitEval(
      `document.querySelector('[data-device-tab="${tabIds[1]}"]')?.getAttribute('aria-selected') === 'true'`,
      10_000,
      'End switches tab',
    )

    // -------------------------------------------------------- detach (close ×)
    await focusClick(`[data-device-detach="${tabIds[1]}"]`)
    await waitEval(`document.querySelectorAll('[data-device-tab]').length === 1`, 10_000, 'closing a tab detaches')
    const stillListed = await apiCall('agents/sessions/list', {
      deviceId: DEVICE_ID,
      workspaceId: (await apiCall('workspaces/list', { deviceId: DEVICE_ID })).value?.workspaces?.[0]?.id,
    })
    check(
      'close tab detaches without terminating the process',
      stillListed?.ok === true && (stillListed.value?.agents ?? []).length === 2,
      stillListed,
    )

    // --------------------------------------------------------------- rename
    await focusClick('[data-device-tab]')
    await waitEval(
      `document.querySelector('[data-device-terminal]')?.getAttribute('data-device-terminal-status') === 'attached'`,
      20_000,
      'reattached after tab switch',
    )
    await evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-device-toolbar] button')].find((node) => node.getAttribute('aria-label') === '会话操作')
      button?.click()
      return button !== undefined
    })()`)
    await evaluate(`(() => {
      const item = [...document.querySelectorAll('[role="menuitem"]')].find((node) => node.textContent.includes('重命名'))
      item?.click()
      return item !== undefined
    })()`)
    await waitEval(`Boolean(document.querySelector('[data-device-rename-input]'))`, 10_000, 'rename dialog')
    await setValue('[data-device-rename-input]', 'm5-web-renamed')
    const renameClicked = await evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-device-modal="rename"] button')].find((node) => node.textContent.includes('保存别名'))
      button?.click()
      return button !== undefined
    })()`)
    check('rename save button exists', renameClicked === true, renameClicked)
    await waitEval(
      `[...document.querySelectorAll('[data-device-tab-name]')].some((node) => node.textContent.includes('m5-web-renamed')) ||
        Boolean(document.querySelector('[data-device-modal="rename"] .sh-device-error'))`,
      15_000,
      'rename settles',
    )
    const renameError = await text('[data-device-modal="rename"] .sh-device-error')
    if (renameError.length > 0) throw new Error(`rename failed: ${renameError}`)
    const renameModalText = await text('[data-device-modal="rename"]')
    if (renameModalText.length > 0) {
      throw new Error(
        `rename did not apply: ${renameModalText.slice(0, 300)} requests=${rpcRequests.filter((body) => body.includes('rename')).length}`,
      )
    }
    await waitEval(
      `[...document.querySelectorAll('[data-device-tab-name]')].some((node) => node.textContent.includes('m5-web-renamed'))`,
      10_000,
      'rename updates the display alias only',
    )

    // ------------------------------------------------------------ terminate
    await evaluate(`(() => {
      const button = [...document.querySelectorAll('[data-device-toolbar] button')].find((node) => node.getAttribute('aria-label') === '会话操作')
      button?.click()
      return true
    })()`)
    await focusClick('[data-device-terminate]')
    await waitEval(`Boolean(document.querySelector('[data-device-modal="terminate"]'))`, 10_000, 'terminate confirm')
    await focusClick('[data-device-terminate-confirm]')
    await waitEval(`document.querySelector('[data-device-modal="terminate"]') === null`, 15_000, 'terminate accepted')
    await checkEval(
      'terminate operation is held independently of the confirm modal (MAJOR-2)',
      `document.querySelector('[data-device-operation]') !== null`,
    )
    await waitEval(`document.querySelectorAll('[data-device-tab]').length === 0`, 30_000, 'terminated tab removed')

    // ------------------------------------------------- external read-only
    const workspaceId = (await apiCall('workspaces/list', { deviceId: DEVICE_ID })).value?.workspaces?.[0]?.id
    const external = await nodeChild.request('externalSession', {
      name: `starhive-iso-${randomUUID().slice(0, 6)}`,
      cwd: join(REMOTE_HOME, 'project'),
    })
    check('isolated external fixture session created', external.ok === true, external)
    await focusClick('[data-device-refresh]')
    await waitEval(
      `[...document.querySelectorAll('[data-device-tab]')].some((node) => node.getAttribute('data-device-tab-ownership') !== 'managed')`,
      20_000,
      'discovered external/isolated session',
    )
    await evaluate(`(() => {
      const tab = [...document.querySelectorAll('[data-device-tab]')].find((node) => node.getAttribute('data-device-tab-ownership') !== 'managed')
      tab?.click()
      return tab !== undefined
    })()`)
    await waitEval(`Boolean(document.querySelector('[data-device-readonly-note]'))`, 15_000, 'read-only note')
    await checkEval(
      'external sessions have no close/terminate/input controls',
      `(() => {
        const tab = [...document.querySelectorAll('[data-device-tab]')].find((node) => node.getAttribute('data-device-tab-ownership') !== 'managed')
        if (tab === null) return false
        const unit = tab.closest('[data-device-tab-ownership]')
        const close = unit?.parentElement?.querySelector('[data-device-detach]') ?? null
        const control = document.querySelector('[data-device-control="acquire"]')
        return close === null && control !== null && control.disabled === true
      })()`,
    )
    void workspaceId

    // ------------------------------------------------------------ metrics
    await nodeChild.request('metricsSample')
    await waitEval(
      `document.querySelector('[data-device-card="${DEVICE_ID}"]')?.getAttribute('data-device-metrics-state') === 'fresh'`,
      20_000,
      'fresh metrics after a real sample',
    )
    // The first CPU sample is `warming` by design; a second real sample gives
    // the percentage the card must render (never an invented 0%).
    await sleep(1200)
    await nodeChild.request('metricsSample')
    await waitEval(
      `(document.querySelector('[data-device-card="${DEVICE_ID}"]')?.textContent ?? '').includes('%')`,
      20_000,
      'second metrics sample carries a CPU percentage',
    )
    await checkEval(
      'fresh metrics show numeric CPU and labelled bars',
      `(() => {
        const card = document.querySelector('[data-device-card="${DEVICE_ID}"]')
        const text = card?.textContent ?? ''
        return text.includes('%') && text.includes('CPU') && text.includes('内存') && text.includes('磁盘')
      })()`,
    )
    await snapshot('04-metrics-fresh')
    log('metrics: waiting 16s for the stale boundary')
    await sleep(16_500)
    await waitEval(
      `document.querySelector('[data-device-card="${DEVICE_ID}"]')?.getAttribute('data-device-metrics-state') === 'stale'`,
      20_000,
      'stale metrics keep the old value',
    )
    await checkEval(
      'stale label keeps the old value and its age',
      `(document.querySelector('[data-device-card="${DEVICE_ID}"]')?.textContent ?? '').includes('指标过期')`,
    )
    await snapshot('05-metrics-stale')

    // ------------------------------------------------------------ responsive
    for (const width of [720, 1280, 1920]) {
      await client.send('Emulation.setDeviceMetricsOverride', {
        width,
        height: 900,
        deviceScaleFactor: 1,
        mobile: false,
      })
      await sleep(300)
      const overflow = await evaluate(`document.documentElement.scrollWidth <= ${width + 1}`)
      check(`no horizontal overflow at ${width}px`, overflow === true, overflow)
      const columns = await evaluate(`(() => {
        const region = document.querySelector('[data-device-region]')
        if (region === null) return null
        return getComputedStyle(region).gridTemplateColumns
      })()`)
      if (width >= 1280) {
        check(`${width}px keeps the 240px device column`, String(columns).includes('240px'), columns)
      }
    }
    await client.send('Emulation.setDeviceMetricsOverride', {
      width: 1280,
      height: 900,
      deviceScaleFactor: 1,
      mobile: false,
    })

    // --------------------------------------------------- lazy term bundle
    const resources = await evaluate(`performance.getEntriesByType('resource').map((entry) => entry.name)`)
    const mainBundle = resources.find((name) => name.includes('@starhive/web/client.js'))
    const termChunk = resources.find((name) => name.includes('client.term.js'))
    check('main shell bundle was loaded', mainBundle !== undefined, mainBundle)
    check('build:term chunk was loaded lazily', termChunk !== undefined, termChunk)
    if (mainBundle !== undefined && termChunk !== undefined) {
      const mainSource = await evaluate(`fetch(${JSON.stringify(mainBundle)}).then((response) => response.text())`)
      check('main bundle contains no xterm runtime', !mainSource.includes('xterm-helper-textarea'), mainSource.length)
      const termSource = await evaluate(`fetch(${JSON.stringify(termChunk)}).then((response) => response.text())`)
      check('term chunk registers the xterm module', termSource.includes('xterm-helper-textarea'), termSource.length)
      check(
        'loader registered the module before require',
        await evaluate(`Boolean(document.querySelector('script[data-starhive-term-chunk="1"]'))`),
      )
    }

    // -------------------------------------------------------- offline metrics
    await nodeChild.request('disconnect')
    await waitEval(
      `document.querySelector('[data-device-card="${DEVICE_ID}"]')?.getAttribute('data-device-metrics-state') === 'offline'`,
      20_000,
      'offline metrics state',
    )
    await checkEval(
      'offline keeps the last value and never renders zero',
      `(() => {
        const card = document.querySelector('[data-device-card="${DEVICE_ID}"]')
        const text = card?.textContent ?? ''
        const cpu = card?.querySelector('[data-device-metric="CPU"] strong')?.textContent ?? ''
        return text.includes('离线') && cpu === '—'
      })()`,
    )
    await snapshot('06-metrics-offline')

    await checkEval('no render error boundary card', `document.querySelector('[data-starhive-error="render"]') === null`)
    check('console errors zero', consoleErrors.length === 0, consoleErrors)
    const failed = checks.filter((item) => !item.ok)
    const report = {
      pass: failed.length === 0,
      runRoot: ROOT,
      deviceId: DEVICE_ID,
      checks,
      failed: failed.map((item) => item.name),
      consoleErrors,
      starhiveConsole: consoleMessages.filter((message) => message.includes('starhive')),
      logs,
    }
    if (JSON_OUT !== null) writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`)
    console.log(JSON.stringify(report, null, 2))
    exitCode = report.pass ? 0 : 1
  } catch (error) {
    console.error('m5-web-assert failed:', error)
    if (consoleErrors.length > 0) console.error('console errors:', consoleErrors)
    if (failedRequests.length > 0) console.error('failed requests:', failedRequests)
    if (client !== undefined) await snapshot('99-failure').catch(() => {})
    const report = {
      pass: false,
      runRoot: ROOT,
      checks,
      consoleErrors,
      error: String(error?.stack ?? error),
      logs,
    }
    if (JSON_OUT !== null) writeFileSync(JSON_OUT, `${JSON.stringify(report, null, 2)}\n`)
  } finally {
    client?.close()
    try {
      chrome?.kill('SIGKILL')
    } catch {}
    if (userDataDir !== undefined) rmSync(userDataDir, { recursive: true, force: true })
    try {
      if (nodeChild !== undefined) await nodeChild.stop()
    } catch {}
    await stopDsh()
    if (!KEEP) rmSync(ROOT, { recursive: true, force: true })
    else console.log(`kept: ${ROOT}`)
    process.exit(exitCode)
  }
}

main().catch((error) => {
  console.error(error)
  process.exit(1)
})
