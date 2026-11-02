#!/usr/bin/env node
/**
 * Broker launcher shipped inside a starhive release (oracle-plan §2.1/§2.4,
 * WP05).
 *
 * One process hosts the real DSH host and the five node plugins:
 *   node-core (NodeSecureClient, mTLS + admission)
 *   node-agentd (session lifecycle + workspace queries)
 *   node-tty (tmux bridge)
 *   node-metrics (5 s sampler)
 *   node-exec (task executor)
 *
 * The release is self-contained: the portable Node runtime, DSH host and the
 * plugin packages all live under the release root, and the launcher resolves
 * bare imports through `release/node_modules`. It never runs `npm install`,
 * never reads the user's DSH profile, and never changes the system tmux
 * server: the managed socket is `starhive`.
 *
 * Honesty rule: `checksPassed` is true only when every plugin is actually
 * assembled. A missing secure exec bridge keeps the broker admitted but not
 * ready (`failureCode=EXEC_SECURE_BRIDGE_UNAVAILABLE`) instead of claiming a
 * complete five-plugin runtime.
 *
 * Config: `<release>/config.json` (mode 0600), written by the control adapter.
 *
 * @module scripts/deploy/broker-launcher
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'

const HERE = import.meta.dirname
/** Immutable release directory (`.../releases/<digest>`). */
const RELEASE_DIR = resolve(HERE, '..', '..')
const configPath = process.argv[2] ?? join(RELEASE_DIR, '..', '..', 'config.json')
const RELEASE_DIGEST_PATTERN = /^[0-9a-f]{64}$/

function log(level, message, meta) {
  // Operation metadata only: no certificate material, tokens or terminal bytes.
  process.stdout.write(
    `${JSON.stringify({ at: new Date().toISOString(), scope: 'starhive-broker', level, message, meta })}\n`,
  )
}

const config = JSON.parse(readFileSync(configPath, 'utf8'))
/**
 * The running bundle knows its own release directory, so derive the digest
 * from the path first (same rule as `supervisor/main.ts`). `config.json` is the
 * fallback for layouts whose directory is not content-named; OTA also rewrites
 * that value on switch, so either source reports the target digest.
 */
const releaseDigest = (() => {
  const derived = basename(RELEASE_DIR)
  if (RELEASE_DIGEST_PATTERN.test(derived)) return derived
  return String(config.releaseDigest)
})()
const deviceId = String(config.deviceId)
const enrollmentId = String(config.enrollmentId ?? '')
/** Mutable broker data root (`current` lives here), distinct from the release. */
const dataRoot = String(config.releaseRoot ?? resolve(RELEASE_DIR, '..', '..'))
const stateHome = String(config.stateHome ?? join(dataRoot, 'state'))
const databasePath = String(config.databasePath ?? join(stateHome, 'node.db'))
const tmuxSocket = String(config.tmuxSocket ?? 'starhive')
/**
 * Remote login home. Workspace browsing and managed CLIs bind here; the broker
 * state directory must never become the workspace root (oracle-plan §2.7).
 */
const userHome = String(config.userHome ?? process.env.HOME ?? dataRoot)
const hostDir = join(RELEASE_DIR, 'runtime', 'broker', 'host')
const profileDir = join(RELEASE_DIR, 'runtime', 'launcher', 'profile')
const modulesDir = join(RELEASE_DIR, 'node_modules')

const logger = {
  info: (message, meta) => log('info', message, meta),
  warn: (message, meta) => log('warn', message, meta),
  error: (message, meta) => log('error', message, meta),
}

function packageVersion(dir) {
  try {
    return String(JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')).version ?? '0.0.0')
  } catch {
    return '0.0.0'
  }
}

/**
 * Publish the local ready marker the supervisor and OTA verify.
 *
 * Lines: pid, /proc starttime, the nonce this spawn was given, and — when the
 * store has applied migrations — the schema version (max applied migration) of
 * the broker's own `node.db`. That fourth line is the only channel for the
 * rollback compatibility baseline: the supervisor never opens `node.db`
 * itself (single-writer rule). A bare three-line marker keeps the gate closed.
 */
function writeReadyMarker(client) {
  const nonce = process.env.STARHIVE_BROKER_NONCE
  if (typeof nonce !== 'string' || !/^[0-9a-f]{32}$/.test(nonce)) {
    logger.warn('broker ready marker skipped: STARHIVE_BROKER_NONCE missing')
    return false
  }
  const supervisorRootValue = String(
    config.supervisorRoot ?? config.supervisor?.root ?? 'supervisor',
  )
  const supervisorRoot = isAbsolute(supervisorRootValue)
    ? supervisorRootValue
    : join(dataRoot, supervisorRootValue)
  const readyPath = String(config.brokerReadyPath ?? join(supervisorRoot, 'run', 'broker-ready'))
  const stat = readFileSync('/proc/self/stat', 'utf8')
  const close = stat.lastIndexOf(')')
  const startTime = Number(stat.slice(close + 1).trim().split(/\s+/)[19])
  if (!Number.isSafeInteger(startTime) || startTime < 0) {
    logger.warn('broker ready marker skipped: /proc starttime unreadable')
    return false
  }
  const versions = client.store
    .appliedMigrations()
    .map((migration) => Number(migration.version))
    .filter((version) => Number.isSafeInteger(version) && version >= 0)
  const lines = [String(process.pid), String(startTime), nonce]
  if (versions.length > 0) lines.push(String(Math.max(...versions)))
  mkdirSync(dirname(readyPath), { recursive: true, mode: 0o700 })
  writeFileSync(readyPath, `${lines.join('\n')}\n`, { mode: 0o600 })
  return true
}

async function loadPluginEntry(name) {
  return import(pathToFileURL(join(modulesDir, '@starhive', 'node', 'lib', name, 'index.js')).href)
}

async function loadContracts() {
  return import(
    pathToFileURL(join(modulesDir, '@starhive', 'contracts', 'lib', 'index.js')).href
  )
}

/** Boot the packaged DSH host (dsh-base) for the real exec driver. */
async function bootDshHost() {
  if (!existsSync(join(hostDir, 'package.json'))) {
    throw new Error('packaged DSH host is missing')
  }
  const requireFromInstall = createRequire(join(hostDir, 'package.json'))
  const loadModule = async (specifier) => {
    const resolved = requireFromInstall.resolve(specifier)
    return import(pathToFileURL(resolved).href)
  }
  const { runProfile, INSTALL_ANCHOR } = await import(
    pathToFileURL(join(hostDir, 'lib', 'profile-boot.js')).href
  )
  const { loadProfileDirectory } = await loadModule('@deepseek-ai/dsh-app-boot')
  const { createLaunchEnvironmentSnapshot } = await loadModule(
    '@deepseek-ai/dsh-launch-environment',
  )
  const profile = loadProfileDirectory('starhive-broker', profileDir, INSTALL_ANCHOR)
  if (profile.skippedBundles.length > 0) {
    throw new Error(
      `broker profile bundles were skipped: ${profile.skippedBundles
        .map((item) => `${item.packageName}: ${item.reason}`)
        .join('; ')}`,
    )
  }
  process.env.DSH_TELEMETRY_DISABLED ??= '1'
  const environment = createLaunchEnvironmentSnapshot([
    {
      source: 'process',
      values: Object.fromEntries(
        Object.entries(process.env).filter(([, value]) => typeof value === 'string'),
      ),
    },
  ])
  return runProfile({
    environment,
    profile: 'starhive-broker',
    patchFiles: [],
    args: [],
    resolvedProfile: { profile, installAnchor: INSTALL_ANCHOR },
  })
}

async function main() {
  if (typeof config.controlUrl !== 'string' || !config.controlUrl.startsWith('wss://')) {
    throw new Error('broker config requires a wss:// control URL')
  }
  if (typeof config.controlSpkiSha256 !== 'string' || config.controlSpkiSha256.length !== 64) {
    throw new Error('broker config requires the pinned control SPKI')
  }

  await loadContracts()
  const coreModule = await loadPluginEntry('core')
  const agentdModule = await loadPluginEntry('agentd')
  const ttyModule = await loadPluginEntry('tty')
  const metricsModule = await loadPluginEntry('metrics')
  const execModule = await loadPluginEntry('exec')

  const pluginNames = ['node-core', 'node-exec', 'node-agentd', 'node-tty', 'node-metrics']
  const versions = {
    'node-core': packageVersion(join(modulesDir, '@starhive', 'node')),
    'node-exec': packageVersion(join(modulesDir, '@starhive', 'node')),
    'node-agentd': packageVersion(join(modulesDir, '@starhive', 'node')),
    'node-tty': packageVersion(join(modulesDir, '@starhive', 'node')),
    'node-metrics': packageVersion(join(modulesDir, '@starhive', 'node')),
  }

  // The ready check must not claim a complete assembly. WP07 owns the secure
  // exec bridge; without it the broker stays admitted and reports not-ready.
  const hasSecureExec = typeof execModule.attachSecureExec === 'function'
  const checksPassed = hasSecureExec
  const failureCode = hasSecureExec ? undefined : 'EXEC_SECURE_BRIDGE_UNAVAILABLE'
  if (!hasSecureExec) {
    logger.warn('node-exec secure bridge is not available in this release')
  }

  const client = new coreModule.NodeSecureClient({
    serverUrl: config.controlUrl,
    deviceId,
    enrollmentId,
    releaseDigest,
    hostname: process.env.HOSTNAME ?? 'broker',
    platform: process.platform,
    arch: process.arch,
    capabilities: {
      os: process.platform,
      arch: process.arch,
      role: 'broker',
      runtime: 'dsh',
      tmux: process.env.STARHIVE_TMUX_VERSION ?? 'system',
      // The supervisor opens `/maintenance` through the same gateway; control
      // only allows that channel when the device declared this capability on
      // `/node` (WP02 gate).
      maintenance: true,
    },
    tls: {
      caPath: join(dataRoot, 'pki', 'ca.crt'),
      certPath: join(dataRoot, 'pki', 'device.crt'),
      keyPath: join(dataRoot, 'pki', 'device.key'),
      controlSpkiSha256: config.controlSpkiSha256,
    },
    home: stateHome,
    databasePath,
    heartbeatIntervalMs: 30_000,
    reconnectDelayMs: 1_000,
    reconnectJitterMs: 250,
    plugins: pluginNames.map((name) => ({ name, version: versions[name] })),
    checksPassed,
    logger,
    onPhase: (phase) => log('connection phase', { phase }),
  })

  const agentd = new agentdModule.NodeAgentdService({
    core: { config: { deviceId, databasePath }, send: () => undefined },
    home: stateHome,
    databasePath: join(stateHome, 'agentd.db'),
    socket: tmuxSocket,
    instances: [],
    logger,
  })
  const workspace = new agentdModule.WorkspaceService({
    deviceId,
    homeDir: userHome,
    allowedRoots: [{ id: 'home', path: userHome }],
    excludedPaths: [dataRoot, stateHome, RELEASE_DIR],
    agentd,
    toolchain: {
      dir: RELEASE_DIR,
      claude: join(RELEASE_DIR, 'runtime', 'claude', 'claude'),
      codex: join(RELEASE_DIR, 'runtime', 'codex', 'bin', 'codex.js'),
      tmux: 'tmux',
      releaseDigest,
    },
    logger,
  })

  const tmux = new ttyModule.TmuxCliTty({ socket: tmuxSocket })
  const tty = new ttyModule.NodeTtyService({
    frameSink: new ttyModule.SecureTtyFrameSink(client, logger),
    tmux,
    agentd,
    socket: tmuxSocket,
    socketId: 'managed',
    snapshotHistory: 200,
    maxQueuedFrames: 4_096,
    commandTimeoutMs: 10_000,
    logger,
  })
  const detachTty = ttyModule.attachSecureTty(client, tty, logger)
  const detachWorkspace = agentdModule.attachSecureWorkspace(client, workspace, logger)

  const metrics = new metricsModule.NodeMetricsService({
    deviceId,
    home: userHome,
    transport: client,
    intervalMs: 5_000,
    logger,
  })
  metrics.start()

  let detachExec
  if (hasSecureExec) {
    const { ctx } = await bootDshHost()
    const exec = new execModule.NodeExecService({
      core: { config: { deviceId, databasePath }, send: () => undefined },
      driver: execModule.createDshDriver?.(ctx),
      home: stateHome,
      databasePath: join(stateHome, 'exec.db'),
      workRoot: join(stateHome, 'work'),
      logger,
    })
    detachExec = execModule.attachSecureExec(client, exec, logger)
  }

  client.start()
  log('broker assembled', { deviceId, releaseDigest, checksPassed, failureCode })
  // A marker written by an incomplete assembly would claim readiness the
  // launcher explicitly denies (`checksPassed=false`). Only a complete
  // five-plugin broker publishes the runtime schema fact.
  if (checksPassed) {
    if (writeReadyMarker(client)) {
      log('broker ready marker written', { releaseDigest })
    }
  } else {
    logger.warn('broker ready marker withheld: assembly is not complete')
  }

  const stop = () => {
    try {
      metrics.stop()
    } catch {}
    try {
      detachExec?.()
    } catch {}
    try {
      detachWorkspace()
    } catch {}
    try {
      detachTty()
    } catch {}
    try {
      tty.close()
    } catch {}
    try {
      client.stop()
      client.close()
    } catch {}
    process.exit(0)
  }
  process.on('SIGTERM', stop)
  process.on('SIGINT', stop)
}

main().catch((error) => {
  log('error', 'broker failed to start', {
    error: error instanceof Error ? error.message : 'unknown',
  })
  process.exit(1)
})
