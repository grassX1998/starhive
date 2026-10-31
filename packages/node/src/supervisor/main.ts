/**
 * Supervisor production entry (gateway-plan §7.1/§7.4/§13, WP14c).
 *
 * This is the `runtime/supervisor/supervisor.mjs` file `boot.sh` executes with
 * the release's portable Node. It owns only process assembly:
 *
 * - read the bootstrap-installed `config.json` (control URL through the
 *   gateway, pinned control SPKI, device/enrollment ids, PKI generation);
 * - read `supervisor/launch-state` for the boot intent and refuse to start when
 *   a live handshake already proves another supervisor for this root;
 * - assemble `SupervisorService` with the `/maintenance` client, the broker
 *   child process and the WP08/WP09/WP10 executors (OTA, identity rotation,
 *   uninstall) that the service registers itself;
 * - write the startup handshake immediately (the service does this) and handle
 *   TERM/INT by stopping the broker first, then the maintenance channel.
 *
 * Approval arrives on the existing `/maintenance` socket: control pushes the
 * approved admission on approve/revoke, so no re-register loop lives here.
 *
 * Everything decision-heavy (OTA state machine, uninstall capsule, handlers)
 * stays in the library modules; this file deliberately contains no policy.
 *
 * @module @starhive/node/supervisor/main
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { NodeCoreLogger } from '../core/config.js'
import {
  isSha256Hex,
  readHandshake,
  readLaunchState,
  verifyHandshake,
  type SupervisorHandshake,
} from './launch-state.js'
import { SupervisorService, type SupervisorServiceOptions } from './service.js'
import { MANAGED_TMUX_SOCKET } from './tmux.js'

const ZERO_DIGEST = '0'.repeat(64)
const SHA256_PATTERN = /^[0-9a-f]{64}$/
const SUPERVISOR_VERSION_FALLBACK = '0.0.0'

/** Durable device config written by the bootstrap install (`config.json`). */
export interface SupervisorMainConfig {
  readonly dataDir: string
  readonly supervisorRoot: string
  readonly configPath: string
  readonly launchStatePath: string
  readonly handshakePath: string
  readonly ipcPath: string
  readonly databasePath: string
  readonly stateHome: string
  readonly tmuxSocket: string
  readonly controlInstanceId: string
  readonly installId: string
  readonly deviceId: string
  readonly enrollmentId: string
  /** `wss://.../maintenance` through the gateway. */
  readonly serverUrl: string
  readonly controlSpkiSha256: string
  readonly releaseDigest: string
  readonly caPath: string
  readonly certPath: string
  readonly keyPath: string
  readonly supervisorVersion: string
  readonly bootNonce?: string
}

/** Minimal signal surface so tests never touch the real process. */
export interface SignalSource {
  on(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
  removeListener(event: 'SIGTERM' | 'SIGINT', listener: () => void): unknown
}

/** The slice of `SupervisorService` the entry drives. */
export interface SupervisorServiceLike {
  start(): Promise<void>
  stop(): Promise<void>
}

export interface SupervisorMainOptions {
  readonly env?: NodeJS.ProcessEnv
  /** Explicit data root (tests); otherwise `STARHIVE_*`/`$HOME` layout. */
  readonly dataDir?: string
  /** Module URL used to derive the running release digest (tests override). */
  readonly moduleUrl?: string
  readonly logger?: NodeCoreLogger
  readonly signals?: SignalSource
  readonly createService?: (options: SupervisorServiceOptions) => SupervisorServiceLike
  readonly procRoot?: string
}

function readJsonObject(path: string): Record<string, unknown> {
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`${path} is not a JSON object`)
  }
  return parsed as Record<string, unknown>
}

function requiredString(
  value: Record<string, unknown>,
  key: string,
  label: string,
): string {
  const field = value[key]
  if (typeof field !== 'string' || field.length === 0) {
    throw new Error(`config.json is missing ${label} (${key})`)
  }
  return field
}

function optionalString(value: Record<string, unknown>, key: string): string | undefined {
  const field = value[key]
  return typeof field === 'string' && field.length > 0 ? field : undefined
}

/** `wss://host:port/node` → `wss://host:port/maintenance` (gateway relays both). */
export function maintenanceServerUrl(controlUrl: string): string {
  const url = new URL(controlUrl)
  if (url.protocol !== 'wss:' && url.protocol !== 'ws:') {
    throw new Error('config.json controlUrl must be ws(s)://')
  }
  url.pathname = '/maintenance'
  url.search = ''
  url.hash = ''
  return url.href
}

/**
 * The running bundle knows its own release directory; boot.sh may fall back to
 * lastGood, so this is more honest than the launch-state intent.
 */
export function releaseDigestFromModuleUrl(moduleUrl: string): string | undefined {
  if (!moduleUrl.startsWith('file:')) return undefined
  const path = fileURLToPath(moduleUrl)
  const match = /\/supervisor\/releases\/([0-9a-f]{64})\/runtime\/supervisor\/[^/]+$/.exec(path)
  return match?.[1]
}

/** Resolve `supervisor/` and the broker data root from the environment. */
export function resolveSupervisorRoots(
  env: NodeJS.ProcessEnv,
  dataDirOverride?: string,
): { dataDir: string; supervisorRoot: string } {
  const envRoot = env.STARHIVE_SUPERVISOR_ROOT
  if (envRoot !== undefined && envRoot.length > 0) {
    const supervisorRoot = resolve(envRoot)
    if (!isAbsolute(supervisorRoot)) throw new Error('STARHIVE_SUPERVISOR_ROOT must be absolute')
    return { dataDir: dirname(supervisorRoot), supervisorRoot }
  }
  const dataDir = resolve(
    dataDirOverride ??
      env.STARHIVE_BROKER_ROOT ??
      join(homedir(), '.local', 'share', 'starhive-broker'),
  )
  return { dataDir, supervisorRoot: join(dataDir, 'supervisor') }
}

/** Read and validate the installed config plus the durable boot intent. */
export function loadSupervisorConfig(
  options: {
    readonly env?: NodeJS.ProcessEnv
    readonly dataDir?: string
    readonly moduleUrl?: string
  } = {},
): SupervisorMainConfig {
  const env = options.env ?? process.env
  const { dataDir, supervisorRoot } = resolveSupervisorRoots(env, options.dataDir)
  const configPath = join(dataDir, 'config.json')
  if (!existsSync(configPath)) {
    throw new Error(`supervisor config is missing: ${configPath}`)
  }
  const raw = readJsonObject(configPath)
  if (raw.schemaVersion !== 1) {
    throw new Error('config.json schemaVersion must be 1')
  }

  const controlUrl =
    optionalString(raw, 'controlUrl') ??
    optionalString(raw, 'mtlsUrl')
  if (controlUrl === undefined) {
    throw new Error('config.json is missing controlUrl')
  }
  const controlSpkiSha256 = (
    optionalString(raw, 'controlSpkiSha256') ??
    optionalString(raw, 'bootstrapServerSpkiSha256') ??
    ''
  ).toLowerCase()
  if (!SHA256_PATTERN.test(controlSpkiSha256)) {
    throw new Error('config.json control SPKI pin must be 64 lowercase hex')
  }

  const launchStatePath = join(supervisorRoot, 'launch-state')
  if (!existsSync(launchStatePath)) {
    throw new Error(`supervisor launch-state is missing: ${launchStatePath}`)
  }
  const launch = readLaunchState(launchStatePath)
  const moduleUrl = options.moduleUrl ?? import.meta.url
  const releaseDigest =
    releaseDigestFromModuleUrl(moduleUrl) ??
    (launch.lastGoodDigest !== ZERO_DIGEST ? launch.lastGoodDigest : launch.candidateDigest)
  if (!isSha256Hex(releaseDigest)) {
    throw new Error('running release digest could not be resolved')
  }

  const pkiCurrent = optionalString(raw, 'pkiCurrent') ??
    (typeof raw.pki === 'object' && raw.pki !== null
      ? optionalString(raw.pki as Record<string, unknown>, 'current')
      : undefined) ??
    'pki/current'
  const pkiRoot = resolve(dataDir, pkiCurrent)

  const stateHome = optionalString(raw, 'stateHome') ?? join(dataDir, 'state')
  const databasePath = optionalString(raw, 'databasePath') ?? join(stateHome, 'node.db')
  const supervisorVersion =
    optionalString(raw, 'supervisorVersion') ??
    env.STARHIVE_SUPERVISOR_VERSION ??
    SUPERVISOR_VERSION_FALLBACK

  const bootNonce = env.STARHIVE_BOOT_NONCE
  if (bootNonce !== undefined && !/^[0-9a-f]{32}$/.test(bootNonce)) {
    throw new Error('STARHIVE_BOOT_NONCE must be 32 lowercase hex')
  }

  return {
    dataDir,
    supervisorRoot,
    configPath,
    launchStatePath,
    handshakePath: join(supervisorRoot, 'run', 'handshake'),
    ipcPath: join(supervisorRoot, 'run', 'supervisor.sock'),
    databasePath,
    stateHome,
    tmuxSocket: optionalString(raw, 'tmuxSocket') ?? MANAGED_TMUX_SOCKET,
    controlInstanceId: requiredString(raw, 'controlInstanceId', 'control instance id'),
    installId: requiredString(raw, 'installId', 'install id'),
    deviceId: requiredString(raw, 'deviceId', 'device id'),
    enrollmentId: requiredString(raw, 'enrollmentId', 'enrollment id'),
    serverUrl: maintenanceServerUrl(controlUrl),
    controlSpkiSha256,
    releaseDigest,
    caPath: join(pkiRoot, 'ca.crt'),
    certPath: join(pkiRoot, 'device.crt'),
    keyPath: join(pkiRoot, 'device.key'),
    supervisorVersion,
    ...(bootNonce === undefined ? {} : { bootNonce }),
  }
}

/**
 * A live, nonce-matching handshake means another supervisor owns this root.
 * A dead PID or a mismatched starttime is stale boot state and is allowed to
 * be replaced (boot.sh removes the file before spawning, so this is a guard
 * against a manual double start).
 */
export function liveSupervisor(
  handshakePath: string,
  options: { readonly procRoot?: string } = {},
): SupervisorHandshake | undefined {
  if (!existsSync(handshakePath)) return undefined
  let handshake: SupervisorHandshake
  try {
    handshake = readHandshake(handshakePath)
  } catch {
    return undefined
  }
  const verdict = verifyHandshake({
    handshake,
    expectedNonce: handshake.nonce,
    expectedPid: handshake.pid,
    ...(options.procRoot === undefined ? {} : { procRoot: options.procRoot }),
  })
  return verdict.ok ? handshake : undefined
}

/** Map the loaded config onto the service options (no IO beyond TLS files). */
export function supervisorServiceOptions(
  config: SupervisorMainConfig,
  dataDir: string,
  logger: NodeCoreLogger,
): SupervisorServiceOptions {
  for (const path of [config.caPath, config.certPath, config.keyPath]) {
    if (!existsSync(path)) throw new Error(`supervisor TLS material is missing: ${path}`)
  }
  const brokerCommand = join(
    dataDir,
    'releases',
    config.releaseDigest,
    'runtime',
    'launcher',
    'run.sh',
  )
  return {
    home: config.supervisorRoot,
    databasePath: join(config.supervisorRoot, 'state', 'supervisor.db'),
    handshakePath: config.handshakePath,
    ipcPath: config.ipcPath,
    serverUrl: config.serverUrl,
    tls: {
      caPath: config.caPath,
      certPath: config.certPath,
      keyPath: config.keyPath,
      controlSpkiSha256: config.controlSpkiSha256,
    },
    deviceId: config.deviceId,
    enrollmentId: config.enrollmentId,
    supervisorVersion: config.supervisorVersion,
    releaseDigest: config.releaseDigest,
    broker: { command: brokerCommand, env: { ...process.env } },
    startBroker: true,
    ...(config.bootNonce === undefined ? {} : { bootNonce: config.bootNonce }),
    ota: { dataDir },
    logger,
  }
}

/** JSON lines to stdout; boot.sh/systemd own the journal. */
export function createConsoleLogger(): NodeCoreLogger {
  const write = (level: string, message: string, meta?: unknown): void => {
    process.stdout.write(
      `${JSON.stringify({
        at: new Date().toISOString(),
        scope: 'starhive-supervisor',
        level,
        message,
        ...(meta === undefined ? {} : { meta }),
      })}\n`,
    )
  }
  return {
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta),
  }
}

/**
 * Run until TERM/INT. The startup handshake is written by
 * `SupervisorService.start()` before the maintenance channel dials.
 */
export async function runSupervisor(
  options: SupervisorMainOptions = {},
): Promise<number> {
  const env = options.env ?? process.env
  const logger = options.logger ?? createConsoleLogger()
  const config = loadSupervisorConfig({
    env,
    ...(options.dataDir === undefined ? {} : { dataDir: options.dataDir }),
    ...(options.moduleUrl === undefined ? {} : { moduleUrl: options.moduleUrl }),
  })
  const running = liveSupervisor(config.handshakePath, {
    ...(options.procRoot === undefined ? {} : { procRoot: options.procRoot }),
  })
  if (running !== undefined) {
    throw new Error(`supervisor already running for ${config.supervisorRoot} (pid ${running.pid})`)
  }

  const createService =
    options.createService ??
    ((serviceOptions: SupervisorServiceOptions) => new SupervisorService(serviceOptions))
  const service = createService(supervisorServiceOptions(config, config.dataDir, logger))
  const signals: SignalSource = options.signals ?? process

  let resolveSignal: (() => void) | undefined
  const signalled = new Promise<void>((resolvePromise) => {
    resolveSignal = resolvePromise
  })
  const onSignal = (): void => resolveSignal?.()
  signals.on('SIGTERM', onSignal)
  signals.on('SIGINT', onSignal)

  try {
    await service.start()
    logger.info('[starhive-supervisor] started', {
      dataDir: config.dataDir,
      releaseDigest: config.releaseDigest,
      serverUrl: config.serverUrl,
      maintenanceReady: false,
    })
    await signalled
    logger.info('[starhive-supervisor] shutdown requested')
  } finally {
    signals.removeListener('SIGTERM', onSignal)
    signals.removeListener('SIGINT', onSignal)
    await service.stop()
  }
  return 0
}

/** CLI entry; no arguments. Diagnostics never print credentials or key bytes. */
export async function main(): Promise<number> {
  try {
    return await runSupervisor()
  } catch (error) {
    process.stderr.write(
      `starhive-supervisor: ${error instanceof Error ? error.message : 'failed to start'}\n`,
    )
    return 1
  }
}

if (process.argv[1] !== undefined && process.argv[1] === fileURLToPath(import.meta.url)) {
  void main().then((code) => {
    process.exitCode = code
  })
}
