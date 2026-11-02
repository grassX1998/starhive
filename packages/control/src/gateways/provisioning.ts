/**
 * Gateway deployment provisioning: `local-managed` and key-only `ssh-managed`.
 *
 * Both modes use the same target layout (§4) and the same verified release
 * manifest. `local-managed` drives WP03's install-layout primitives directly;
 * `ssh-managed` uploads the same release with `scp` and runs one fixed POSIX
 * script over a key-only SSH connection. Neither mode invents a device row or
 * occupies the device mutation slot.
 *
 * `ready` is only ever reported after a real health check: the gateway status
 * UDS must answer with the expected gateway/listener table, and each fixed
 * loopback backend must accept a TCP connection. A process that merely started
 * is `failed`.
 *
 * `attached` is stage 2 (reverse tunnel/route lease); it only stores route
 * metadata and reports `unavailable`.
 *
 * @module @starhive/control/gateways/provisioning
 */
import { spawn, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  closeSync,
  readFileSync,
  readlinkSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { request as httpRequest } from 'node:http'
import { connect } from 'node:net'
import { join } from 'node:path'
import {
  gatewayConfigSchema,
  type GatewayConfig,
  type GatewayId,
  type GatewayLimits,
  type GatewayListener,
  type RouteId,
} from '@starhive/contracts'
import {
  ensureInstallLayout,
  readGatewayIdentity,
  readReleaseLink,
  type InstallLayout,
} from '@starhive/gateway'
import {
  activateRelease,
  digestFromReleaseLink,
  gatewayInstallLayout,
  publishReleaseToHome,
  readGatewayReleaseManifest,
  readVerifiedGatewayRelease,
  rollbackRelease,
  writeDeploymentConfig,
  writeGatewayIdentity,
  type GatewayReleaseManifest,
} from './release-installer.js'
import {
  gatewayConfigHash,
  parseGatewayTargetOperationLock,
  serializeTargetOperationLock,
  type GatewayEvidenceCheck,
  type GatewayOperationIntent,
  type GatewayReleaseEvidence,
  type GatewayTargetEvidence,
  type GatewayTargetOperationLock,
} from './intent.js'
import { GatewayKnownHostsStore } from './known-hosts.js'
import {
  GatewaySshProcess,
  GatewaySshProcessError,
  type GatewaySshTarget,
} from './ssh-process.js'

/** Normalized deployment target handed to a provisioner. */
export interface GatewayDeploymentTarget {
  readonly gatewayId: GatewayId
  readonly deploymentMode: 'local-managed' | 'ssh-managed' | 'attached'
  readonly routeId: RouteId
  readonly listeners: readonly GatewayListener[]
  readonly limits: GatewayLimits
  readonly host?: string
  readonly sshUser?: string
  readonly sshPort?: number
  readonly hostKeyFingerprint?: string
  readonly identityFile?: string
}

export interface ProvisionCheck {
  readonly name: string
  readonly ok: boolean
  readonly detail: string
}

export interface ProvisionResult {
  readonly state: 'ready' | 'failed' | 'unavailable'
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly rebootPersistent: boolean
  readonly checks: readonly ProvisionCheck[]
  /** Internal stable code (mapped to the closed DTO set by the service). */
  readonly errorCode?: string
  readonly errorMessage?: string
}

export interface ProvisionInput {
  readonly target: GatewayDeploymentTarget
  /** Validated config, written verbatim (no derived defaults). */
  readonly config: GatewayConfig
  /** Packed release directory (required for deploy/upgrade). */
  readonly releaseDirectory?: string
  readonly operationId: string
  readonly ownerControlInstanceId: string
}

export interface StatusResult {
  readonly state: 'ready' | 'failed' | 'unavailable'
  readonly releaseDigest?: string
  readonly rebootPersistent: boolean
  readonly checks: readonly ProvisionCheck[]
  readonly errorCode?: string
  readonly errorMessage?: string
}

/** Deployment backend selected by the gateway's deployment mode. */
export interface GatewayProvisioner {
  deploy(input: ProvisionInput): Promise<ProvisionResult>
  upgrade(input: ProvisionInput): Promise<ProvisionResult>
  rollback(input: ProvisionInput): Promise<ProvisionResult>
  applyConfig(input: ProvisionInput): Promise<ProvisionResult>
  status(target: GatewayDeploymentTarget, currentReleaseDigest?: string): Promise<StatusResult>
  /**
   * Step-2 recovery hooks. `beginIntent` writes the target-side mutex before
   * any mutation; `inspect` reads identity/owner/links/manifests/config and
   * real process health; `restore` is a directed activation of an explicit
   * frozen digest (never a free current/previous swap).
   */
  beginIntent?(input: ProvisionInput, intent: GatewayOperationIntent): Promise<void>
  endIntent?(input: ProvisionInput): Promise<void>
  inspect?(target: GatewayDeploymentTarget): Promise<GatewayTargetEvidence>
  restore?(input: ProvisionInput, targetDigest: string): Promise<ProvisionResult>
}

/** Upper bound of a target-side operation lease (liveness fallback only). */
export const GATEWAY_TARGET_LOCK_LEASE_MS = 10 * 60_000

/** Build the target-side lock mirrored from the frozen intent. */
export function buildTargetLock(
  input: ProvisionInput,
  intent: GatewayOperationIntent,
  toReleaseDigest: string | null,
): GatewayTargetOperationLock {
  const now = Date.now()
  return {
    schemaVersion: 1,
    operationId: intent.operationId,
    gatewayId: intent.gatewayId,
    ownerControlInstanceId: input.ownerControlInstanceId,
    kind: intent.kind,
    fromReleaseDigest: intent.fromReleaseDigest,
    toReleaseDigest,
    configSha256: intent.configSha256,
    stage: intent.stage,
    controlPid: process.pid,
    controlStartTime: processStartTime(process.pid),
    createdAt: new Date(now).toISOString(),
    deadline: now + GATEWAY_TARGET_LOCK_LEASE_MS,
  }
}

/**
 * Lock liveness for a lock whose pid lives on this machine. Kernel start time
 * wins whenever it is recorded; only a lock without owner evidence falls back
 * to the deadline. A live pid is never pre-empted because the lease expired.
 */
export function targetLockIsLive(
  lock: GatewayTargetOperationLock,
  now: number = Date.now(),
): boolean {
  if (lock.controlStartTime.length > 0) {
    return processStartTime(lock.controlPid) === lock.controlStartTime
  }
  return lock.deadline > now
}

/** Stable provisioning failure. */
export class GatewayProvisioningError extends Error {
  readonly code: string

  constructor(code: string, message: string) {
    super(message)
    this.name = 'GatewayProvisioningError'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Shared health verification
// ---------------------------------------------------------------------------

interface GatewayStatusReportLike {
  readonly schemaVersion: number
  readonly gatewayId: string
  readonly pid?: number
  readonly listeners: readonly {
    readonly routeId: string
    readonly service: string
    readonly bind: string
    readonly port: number
    readonly target: { readonly host: string; readonly port: number }
  }[]
}

function backendProbe(listener: GatewayListener, timeoutMs = 2_000): Promise<ProvisionCheck> {
  return new Promise((resolvePromise) => {
    const socket = connect({ host: listener.target.host, port: listener.target.port })
    let settled = false
    const finish = (ok: boolean, detail: string): void => {
      if (settled) return
      settled = true
      socket.destroy()
      resolvePromise({ name: `backend:${listener.service}`, ok, detail })
    }
    socket.setTimeout(timeoutMs)
    socket.once('connect', () =>
      finish(true, `${listener.target.host}:${listener.target.port} accepts TCP`),
    )
    socket.once('timeout', () => finish(false, 'backend TCP probe timed out'))
    socket.once('error', (error) =>
      finish(false, `backend TCP probe failed: ${error.message}`),
    )
  })
}

function statusChecks(
  config: GatewayConfig,
  report: GatewayStatusReportLike,
): ProvisionCheck[] {
  const checks: ProvisionCheck[] = [
    {
      name: 'status-schema',
      ok: report.schemaVersion === 1,
      detail: `gateway status schemaVersion=${String(report.schemaVersion)}`,
    },
    {
      name: 'status-gateway',
      ok: report.gatewayId === config.gatewayId,
      detail: `status gatewayId=${String(report.gatewayId)}`,
    },
  ]
  for (const expected of config.listeners) {
    const actual = report.listeners.find(
      (listener) =>
        listener.routeId === expected.routeId && listener.service === expected.service,
    )
    const ok =
      actual !== undefined &&
      actual.bind === expected.bind &&
      actual.port === expected.port &&
      actual.target.host === expected.target.host &&
      actual.target.port === expected.target.port
    checks.push({
      name: `listener:${expected.service}`,
      ok,
      detail: ok
        ? `${expected.bind}:${expected.port} → ${expected.target.host}:${expected.target.port}`
        : 'the running gateway listener table does not match the deployed config',
    })
  }
  return checks
}

function parseStatus(raw: string): GatewayStatusReportLike {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new GatewayProvisioningError('STATUS_INVALID', 'gateway status is not JSON')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw new GatewayProvisioningError('STATUS_INVALID', 'gateway status is not an object')
  }
  const record = parsed as Record<string, unknown>
  if (
    record.schemaVersion !== 1 ||
    typeof record.gatewayId !== 'string' ||
    !Array.isArray(record.listeners)
  ) {
    throw new GatewayProvisioningError('STATUS_INVALID', 'gateway status has an unexpected shape')
  }
  const listeners: GatewayStatusReportLike['listeners'][number][] = []
  for (const entry of record.listeners as unknown[]) {
    if (typeof entry !== 'object' || entry === null) {
      throw new GatewayProvisioningError('STATUS_INVALID', 'gateway listener entry is invalid')
    }
    const listener = entry as Record<string, unknown>
    const target = listener.target as Record<string, unknown> | undefined
    if (
      typeof listener.routeId !== 'string' ||
      typeof listener.service !== 'string' ||
      typeof listener.bind !== 'string' ||
      typeof listener.port !== 'number' ||
      target === undefined ||
      typeof target.host !== 'string' ||
      typeof target.port !== 'number'
    ) {
      throw new GatewayProvisioningError('STATUS_INVALID', 'gateway listener entry is invalid')
    }
    listeners.push({
      routeId: listener.routeId,
      service: listener.service,
      bind: listener.bind,
      port: listener.port,
      target: { host: target.host, port: target.port },
    })
  }
  return {
    schemaVersion: 1,
    gatewayId: record.gatewayId,
    ...(typeof record.pid === 'number' ? { pid: record.pid } : {}),
    listeners,
  }
}

function readLocalStatus(socketPath: string, timeoutMs = 2_000): Promise<GatewayStatusReportLike> {
  return new Promise((resolvePromise, reject) => {
    const request = httpRequest({ socketPath, path: '/status', method: 'GET', timeout: timeoutMs }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk: string) => {
        body += chunk
      })
      response.on('end', () => {
        if ((response.statusCode ?? 0) !== 200) {
          reject(new GatewayProvisioningError('STATUS_UNAVAILABLE', `status returned ${String(response.statusCode)}`))
          return
        }
        try {
          resolvePromise(parseStatus(body))
        } catch (error) {
          reject(error)
        }
      })
    })
    request.on('timeout', () => {
      request.destroy(new GatewayProvisioningError('STATUS_UNAVAILABLE', 'status request timed out'))
    })
    request.on('error', (error) => {
      reject(
        new GatewayProvisioningError(
          'STATUS_UNAVAILABLE',
          `gateway status socket is unavailable: ${error.message}`,
        ),
      )
    })
    request.end()
  })
}

function sleep(ms: number): Promise<void> {
  // Deliberately ref'd: health polling must keep a CLI process alive until the
  // deadline (an unref'd timer lets Node exit with an unsettled await).
  return new Promise((resolvePromise) => {
    setTimeout(resolvePromise, ms)
  })
}

async function waitForLocalHealth(
  config: GatewayConfig,
  socketPath: string,
  timeoutMs: number,
): Promise<ProvisionResult> {
  const deadline = Date.now() + timeoutMs
  let lastError = 'the gateway did not answer on its status socket'
  while (Date.now() < deadline) {
    try {
      const report = await readLocalStatus(socketPath)
      const checks = statusChecks(config, report)
      for (const listener of config.listeners) checks.push(await backendProbe(listener))
      const ok = checks.every((check) => check.ok)
      return {
        state: ok ? 'ready' : 'failed',
        rebootPersistent: false,
        checks,
        ...(ok ? {} : { errorCode: 'HEALTH_CHECK_FAILED', errorMessage: 'one or more health checks failed' }),
      }
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
      await sleep(100)
    }
  }
  return {
    state: 'failed',
    rebootPersistent: false,
    checks: [{ name: 'status-socket', ok: false, detail: lastError }],
    errorCode: 'STATUS_UNAVAILABLE',
    errorMessage: lastError,
  }
}

// ---------------------------------------------------------------------------
// local-managed
// ---------------------------------------------------------------------------

export interface LocalGatewayProvisionerOptions {
  /** Target HOME; tests inject a disposable directory. */
  readonly home: string
  readonly systemctlBinary?: string
  readonly serviceManager?: 'auto' | 'systemd' | 'nohup'
  readonly healthTimeoutMs?: number
  readonly now?: () => number
}

interface PidRecord {
  readonly pid: number
  readonly startTime: string
}

/** Local HOME provisioning with a checked nohup/systemd launcher. */
export class LocalGatewayProvisioner implements GatewayProvisioner {
  readonly #home: string
  readonly #systemctl: string
  readonly #serviceManager: 'auto' | 'systemd' | 'nohup'
  readonly #healthTimeoutMs: number

  constructor(options: LocalGatewayProvisionerOptions) {
    this.#home = options.home
    this.#systemctl = options.systemctlBinary ?? 'systemctl'
    this.#serviceManager = options.serviceManager ?? 'auto'
    this.#healthTimeoutMs = options.healthTimeoutMs ?? 15_000
  }

  async deploy(input: ProvisionInput): Promise<ProvisionResult> {
    if (input.releaseDirectory === undefined) {
      return this.#failed('RELEASE_MISSING', 'a packed gateway release is required')
    }
    const published = await publishReleaseToHome({
      home: this.#home,
      releaseDirectory: input.releaseDirectory,
    })
    const layout = published.layout
    await writeDeploymentConfig(layout, input.config)
    await writeGatewayIdentity(layout, {
      gatewayId: input.target.gatewayId,
      deploymentMode: 'local-managed',
      ownerControlInstanceId: input.ownerControlInstanceId,
    })
    const activated = await activateRelease(layout, published.manifest.releaseDigest)
    return this.#restartAndCheck(layout, input.config, {
      releaseDigest: published.manifest.releaseDigest,
      ...(activated.previous === null
        ? {}
        : { previousReleaseDigest: activated.previous.slice('releases/'.length) }),
    })
  }

  async upgrade(input: ProvisionInput): Promise<ProvisionResult> {
    if (input.releaseDirectory === undefined) {
      return this.#failed('RELEASE_MISSING', 'a packed gateway release is required')
    }
    const published = await publishReleaseToHome({
      home: this.#home,
      releaseDirectory: input.releaseDirectory,
    })
    const layout = published.layout
    await writeDeploymentConfig(layout, input.config)
    const activated = await activateRelease(layout, published.manifest.releaseDigest)
    const targetDigest = published.manifest.releaseDigest
    const previousDigest =
      activated.previous === null ? undefined : activated.previous.slice('releases/'.length)
    const checked = await this.#restartAndCheck(layout, input.config, {
      releaseDigest: targetDigest,
      ...(previousDigest === undefined ? {} : { previousReleaseDigest: previousDigest }),
    })
    if (checked.state === 'ready') return checked
    // Health failed after the switch: restore the verified previous release.
    if (previousDigest === undefined) return checked
    try {
      const restored = await rollbackRelease(layout)
      const restoredDigest = restored.current.slice('releases/'.length)
      const health = await this.#restartAndCheck(layout, input.config, {
        releaseDigest: restoredDigest,
        previousReleaseDigest: targetDigest,
      })
      return {
        ...health,
        // The gateway is healthy again on the previous release; the operation
        // still reports failure through errorCode.
        state: health.state === 'ready' ? 'ready' : 'failed',
        errorCode: 'UPGRADE_ROLLED_BACK',
        errorMessage: `upgrade to ${targetDigest} failed; restored ${restoredDigest}`,
        checks: [...checked.checks, ...health.checks],
      }
    } catch (error) {
      return this.#failed(
        'ROLLBACK_FAILED',
        `upgrade failed and the previous release could not be restored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  async rollback(input: ProvisionInput): Promise<ProvisionResult> {
    const layout = gatewayInstallLayout(this.#home)
    const restored = await rollbackRelease(layout)
    const digest = restored.current.slice('releases/'.length)
    return this.#restartAndCheck(layout, input.config, {
      releaseDigest: digest,
      ...(restored.previous === null
        ? {}
        : { previousReleaseDigest: restored.previous.slice('releases/'.length) }),
    })
  }

  async applyConfig(input: ProvisionInput): Promise<ProvisionResult> {
    const layout = gatewayInstallLayout(this.#home)
    await writeDeploymentConfig(layout, input.config)
    const current = await this.#currentDigest(layout)
    if (current === undefined) {
      return this.#failed('GATEWAY_NOT_DEPLOYED', 'no gateway release is activated')
    }
    return this.#restartAndCheck(layout, input.config, { releaseDigest: current })
  }

  async status(target: GatewayDeploymentTarget): Promise<StatusResult> {
    const layout = gatewayInstallLayout(this.#home)
    const digest = await this.#currentDigest(layout)
    if (digest === undefined) {
      return {
        state: 'unavailable',
        rebootPersistent: false,
        checks: [{ name: 'release', ok: false, detail: 'no gateway release is activated' }],
        errorCode: 'GATEWAY_NOT_DEPLOYED',
        errorMessage: 'no gateway release is activated',
      }
    }
    const config = this.#configFor(target)
    try {
      const report = await readLocalStatus(join(layout.stateDir, 'gateway.sock'))
      const checks = statusChecks(config, report)
      for (const listener of config.listeners) checks.push(await backendProbe(listener))
      const ok = checks.every((check) => check.ok)
      return {
        state: ok ? 'ready' : 'failed',
        releaseDigest: digest,
        rebootPersistent: this.#systemdActive(),
        checks,
        ...(ok ? {} : { errorCode: 'HEALTH_CHECK_FAILED', errorMessage: 'one or more health checks failed' }),
      }
    } catch (error) {
      return {
        state: 'unavailable',
        releaseDigest: digest,
        rebootPersistent: this.#systemdActive(),
        checks: [
          {
            name: 'status-socket',
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          },
        ],
        errorCode: 'STATUS_UNAVAILABLE',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async inspect(target: GatewayDeploymentTarget): Promise<GatewayTargetEvidence> {
    const layout = gatewayInstallLayout(this.#home)
    const config = this.#configFor(target)
    const current = await readReleaseLink(layout.currentLink).catch(() => null)
    const previous = await readReleaseLink(layout.previousLink).catch(() => null)
    const currentDigest = digestFromReleaseLink(current)
    const previousDigest = digestFromReleaseLink(previous)

    let identity: GatewayTargetEvidence['identity']
    let identityError: string | undefined
    try {
      const record = await readGatewayIdentity(layout)
      if (record === null) {
        identityError = 'the target has no gateway identity record'
      } else {
        identity = {
          gatewayId: record.gatewayId,
          deploymentMode: record.deploymentMode,
          ...(record.ownerControlInstanceId === undefined
            ? {}
            : { ownerControlInstanceId: record.ownerControlInstanceId }),
        }
      }
    } catch (error) {
      identityError = error instanceof Error ? error.message : String(error)
    }

    let configSha256: string | undefined
    let configError: string | undefined
    try {
      const parsed = gatewayConfigSchema.parse(JSON.parse(readFileSync(layout.configPath, 'utf8')))
      configSha256 = gatewayConfigHash(parsed)
    } catch (error) {
      configError = error instanceof Error ? error.message : String(error)
    }

    const lock = this.#readLock(layout)
    const lockError =
      lock === undefined && existsSync(join(layout.stateDir, 'operation.lock'))
        ? 'the target operation lock is unreadable'
        : undefined

    let processInfo: GatewayTargetEvidence['process']
    try {
      const record = JSON.parse(readFileSync(join(layout.stateDir, 'gateway.pid'), 'utf8')) as {
        pid?: unknown
        startTime?: unknown
      }
      if (
        typeof record.pid === 'number' &&
        Number.isInteger(record.pid) &&
        record.pid > 1 &&
        typeof record.startTime === 'string'
      ) {
        const actual = processStartTime(record.pid)
        const alive = actual.length > 0 && actual === record.startTime
        const releaseDigest = alive ? processReleaseDigest(record.pid) : undefined
        processInfo = {
          pid: record.pid,
          startTime: record.startTime,
          alive,
          ...(releaseDigest === undefined ? {} : { releaseDigest }),
        }
      }
    } catch {
      // No pid record; fall back to the systemd unit's main process.
    }
    if (processInfo === undefined) {
      const mainPid = this.#systemdMainPid()
      if (mainPid !== undefined) {
        const startTime = processStartTime(mainPid)
        if (startTime.length > 0) {
          const releaseDigest = processReleaseDigest(mainPid)
          processInfo = {
            pid: mainPid,
            startTime,
            alive: true,
            ...(releaseDigest === undefined ? {} : { releaseDigest }),
          }
        }
      }
    }
    const lockStartTime = lock === undefined ? '' : processStartTime(lock.controlPid)
    const lockWorkerAlive =
      lock === undefined
        ? undefined
        : lockStartTime.length > 0 && lockStartTime === lock.controlStartTime

    const releases: GatewayReleaseEvidence[] = []
    for (const digest of [...new Set([currentDigest, previousDigest])]) {
      if (digest === undefined) continue
      try {
        const manifest = readVerifiedGatewayRelease(layout, digest)
        releases.push({
          digest,
          verified: true,
          compatibleUpTo: manifest.compatibleUpTo,
          manifestDigest: manifest.releaseDigest,
        })
      } catch {
        releases.push({ digest, verified: false, compatibleUpTo: [] })
      }
    }
    const linkValid = [currentDigest, previousDigest]
      .filter((digest): digest is string => digest !== undefined)
      .every((digest) => releases.find((release) => release.digest === digest)?.verified === true)

    const health = await this.#health(config, Math.min(this.#healthTimeoutMs, 3_000))
    return {
      reachable: true,
      ...(currentDigest === undefined ? {} : { currentDigest }),
      ...(previousDigest === undefined ? {} : { previousDigest }),
      linkValid,
      ...(identity === undefined ? {} : { identity }),
      ...(identityError === undefined ? {} : { identityError }),
      ...(configSha256 === undefined ? {} : { configSha256 }),
      ...(configError === undefined ? {} : { configError }),
      ...(lock === undefined ? {} : { lock }),
      ...(lockError === undefined ? {} : { lockError }),
      ...(lockWorkerAlive === undefined ? {} : { lockWorkerAlive }),
      ...(processInfo === undefined ? {} : { process: processInfo }),
      ...(processInfo === undefined ? { systemdActive: this.#systemdUnitActive() } : {}),
      releases,
      health: {
        state: health.state,
        rebootPersistent: health.rebootPersistent,
        checks: health.checks,
        ...(health.errorCode === undefined ? {} : { errorCode: health.errorCode }),
        ...(health.errorMessage === undefined ? {} : { errorMessage: health.errorMessage }),
      },
    }
  }

  async beginIntent(input: ProvisionInput, intent: GatewayOperationIntent): Promise<void> {
    const layout = gatewayInstallLayout(this.#home)
    await ensureInstallLayout(layout)
    const existing = this.#readLock(layout)
    if (existing === undefined && existsSync(join(layout.stateDir, 'operation.lock'))) {
      throw new GatewayProvisioningError(
        'TARGET_LOCKED',
        'the target operation lock is unreadable; refusing to overwrite it',
      )
    }
    if (
      existing !== undefined &&
      existing.operationId !== intent.operationId &&
      targetLockIsLive(existing)
    ) {
      throw new GatewayProvisioningError(
        'TARGET_LOCKED',
        `another gateway operation (${existing.operationId}) still owns the target`,
      )
    }
    this.#writeLock(
      layout,
      buildTargetLock(input, intent, intent.recoveryTargetDigest ?? intent.toReleaseDigest),
    )
  }

  async endIntent(input: ProvisionInput): Promise<void> {
    const layout = gatewayInstallLayout(this.#home)
    const existing = this.#readLock(layout)
    if (existing !== undefined && existing.operationId === input.operationId) {
      rmSync(join(layout.stateDir, 'operation.lock'), { force: true })
    }
  }

  async restore(input: ProvisionInput, targetDigest: string): Promise<ProvisionResult> {
    const layout = gatewayInstallLayout(this.#home)
    try {
      // Directed restore verifies the frozen release tree, then activates that
      // exact digest. It never swaps current/previous blindly and is
      // idempotent when the digest is already current.
      readVerifiedGatewayRelease(layout, targetDigest)
      await writeDeploymentConfig(layout, input.config)
      await writeGatewayIdentity(layout, {
        gatewayId: input.target.gatewayId,
        deploymentMode: 'local-managed',
        ownerControlInstanceId: input.ownerControlInstanceId,
      })
      const activated = await activateRelease(layout, targetDigest)
      const previousDigest =
        activated.previous === null ? undefined : activated.previous.slice('releases/'.length)
      return await this.#restartAndCheck(layout, input.config, {
        releaseDigest: targetDigest,
        ...(previousDigest === undefined ? {} : { previousReleaseDigest: previousDigest }),
      })
    } catch (error) {
      return this.#failed(
        'RECOVERY_REQUIRED',
        `the frozen release could not be restored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  #readLock(layout: InstallLayout): GatewayTargetOperationLock | undefined {
    try {
      return parseGatewayTargetOperationLock(
        readFileSync(join(layout.stateDir, 'operation.lock'), 'utf8'),
      )
    } catch {
      return undefined
    }
  }

  #writeLock(layout: InstallLayout, lock: GatewayTargetOperationLock): void {
    const path = join(layout.stateDir, 'operation.lock')
    const tmp = `${path}.tmp.${String(process.pid)}`
    writeFileSync(tmp, serializeTargetOperationLock(lock), { mode: 0o600 })
    chmodSync(tmp, 0o600)
    renameSync(tmp, path)
  }

  #systemdUnitActive(): boolean {
    if (this.#serviceManager === 'nohup') return false
    const result = spawnSync(
      this.#systemctl,
      ['--user', 'is-active', 'starhive-gateway.service'],
      { encoding: 'utf8', timeout: 5_000 },
    )
    return result.status === 0 && result.stdout.trim() === 'active'
  }

  async #health(config: GatewayConfig, timeoutMs: number): Promise<ProvisionResult> {
    const layout = gatewayInstallLayout(this.#home)
    return waitForLocalHealth(config, join(layout.stateDir, 'gateway.sock'), timeoutMs)
  }

  /** Stop the deployed local gateway (test/CLI cleanup; not an API operation). */
  async stop(): Promise<void> {
    const layout = gatewayInstallLayout(this.#home)
    if (this.#systemdActive()) {
      spawnSync(this.#systemctl, ['--user', 'stop', 'starhive-gateway.service'], {
        encoding: 'utf8',
        timeout: 15_000,
      })
      return
    }
    await this.#stopNohup(layout)
  }

  #configFor(target: GatewayDeploymentTarget): GatewayConfig {
    return {
      schemaVersion: 1,
      gatewayId: target.gatewayId,
      listeners: [...target.listeners],
      limits: target.limits,
    }
  }

  async #currentDigest(layout: InstallLayout): Promise<string | undefined> {
    const target = await readReleaseLink(layout.currentLink)
    return target === null ? undefined : target.slice('releases/'.length)
  }

  async #restartAndCheck(
    layout: InstallLayout,
    config: GatewayConfig,
    facts: { releaseDigest: string; previousReleaseDigest?: string },
  ): Promise<ProvisionResult> {
    try {
      await this.#installUnit(layout, facts.releaseDigest)
      await this.#restart(layout)
    } catch (error) {
      return {
        state: 'failed',
        ...facts,
        rebootPersistent: false,
        checks: [],
        errorCode: 'START_FAILED',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }
    const health = await waitForLocalHealth(
      config,
      join(layout.stateDir, 'gateway.sock'),
      this.#healthTimeoutMs,
    )
    const persistent = this.#systemdActive()
    // A ready status socket is not proof that the new release is running: the
    // old process may still be serving while `current` already moved. Bind the
    // live executable to the frozen digest before reporting success.
    const running = this.#processEvidence()
    const runningBound =
      running?.alive === true && running.releaseDigest === facts.releaseDigest
    const checks = [
      ...health.checks,
      {
        name: 'running-release',
        ok: runningBound,
        detail:
          running?.alive === true
            ? `pid ${String(running.pid)} runs ${running.releaseDigest ?? 'an unreadable release'}`
            : 'no live gateway process could be proven',
      },
      {
        name: 'reboot-persistent',
        ok: persistent,
        detail: persistent
          ? 'the user systemd unit is enabled'
          : 'no user systemd unit; restart persistence is not guaranteed',
      },
    ]
    if (health.state === 'ready' && !runningBound) {
      return {
        ...health,
        ...facts,
        state: 'failed',
        rebootPersistent: persistent,
        checks,
        errorCode: 'RUNNING_RELEASE_UNVERIFIED',
        errorMessage:
          'the gateway answered but the running process is not bound to the activated release',
      }
    }
    return {
      ...health,
      ...facts,
      rebootPersistent: persistent,
      checks,
    }
  }

  /** Live process evidence: pid file first, then the systemd unit's MainPID. */
  #processEvidence(): GatewayTargetEvidence['process'] {
    const layout = gatewayInstallLayout(this.#home)
    try {
      const record = JSON.parse(readFileSync(join(layout.stateDir, 'gateway.pid'), 'utf8')) as {
        pid?: unknown
        startTime?: unknown
      }
      if (
        typeof record.pid === 'number' &&
        Number.isInteger(record.pid) &&
        record.pid > 1 &&
        typeof record.startTime === 'string'
      ) {
        const actual = processStartTime(record.pid)
        const alive = actual.length > 0 && actual === record.startTime
        const releaseDigest = alive ? processReleaseDigest(record.pid) : undefined
        return {
          pid: record.pid,
          startTime: record.startTime,
          alive,
          ...(releaseDigest === undefined ? {} : { releaseDigest }),
        }
      }
    } catch {
      // No pid record; try systemd below.
    }
    const mainPid = this.#systemdMainPid()
    if (mainPid === undefined) return undefined
    const startTime = processStartTime(mainPid)
    if (startTime.length === 0) return undefined
    const releaseDigest = processReleaseDigest(mainPid)
    return {
      pid: mainPid,
      startTime,
      alive: true,
      ...(releaseDigest === undefined ? {} : { releaseDigest }),
    }
  }

  #systemdMainPid(): number | undefined {
    if (!this.#systemdActive()) return undefined
    const result = spawnSync(
      this.#systemctl,
      ['--user', 'show', '-p', 'MainPID', '--value', 'starhive-gateway.service'],
      { encoding: 'utf8', timeout: 5_000 },
    )
    const pid = Number(result.stdout.trim())
    return Number.isInteger(pid) && pid > 1 ? pid : undefined
  }

  #systemdActive(): boolean {
    if (this.#serviceManager === 'nohup') return false
    if (this.#serviceManager === 'auto' && this.#home !== process.env.HOME) return false
    const result = spawnSync(this.#systemctl, ['--user', 'show-environment'], {
      encoding: 'utf8',
      timeout: 5_000,
    })
    return result.status === 0
  }

  async #installUnit(layout: InstallLayout, digest: string): Promise<void> {
    const source = join(
      layout.releasesDir,
      digest,
      'assets',
      'starhive-gateway.service',
    )
    if (!existsSync(source)) {
      throw new GatewayProvisioningError('UNIT_MISSING', 'the release has no gateway service unit')
    }
    const unitDir = join(this.#home, '.config', 'systemd', 'user')
    mkdirSync(unitDir, { recursive: true, mode: 0o700 })
    const target = join(unitDir, 'starhive-gateway.service')
    copyFileSync(source, target)
    chmodSync(target, 0o644)
  }

  async #restart(layout: InstallLayout): Promise<void> {
    if (this.#systemdActive()) {
      const reload = spawnSync(this.#systemctl, ['--user', 'daemon-reload'], {
        encoding: 'utf8',
        timeout: 10_000,
      })
      if (reload.status !== 0) {
        throw new GatewayProvisioningError(
          'SYSTEMD_FAILED',
          `systemctl --user daemon-reload failed: ${reload.stderr.trim()}`,
        )
      }
      const start = spawnSync(
        this.#systemctl,
        ['--user', 'enable', '--now', 'starhive-gateway.service'],
        { encoding: 'utf8', timeout: 15_000 },
      )
      if (start.status !== 0) {
        throw new GatewayProvisioningError(
          'SYSTEMD_FAILED',
          `systemctl --user enable --now failed: ${start.stderr.trim()}`,
        )
      }
      return
    }
    await this.#stopNohup(layout)
    const socketPath = join(layout.stateDir, 'gateway.sock')
    // A stale socket after an unclean exit would make startup fail closed.
    rmSync(socketPath, { force: true })
    const logPath = join(layout.logsDir, 'gateway.log')
    const logFd = openSync(logPath, 'a', 0o600)
    try {
      const child = spawn(
        join(layout.currentLink, 'runtime', 'node', 'bin', 'node'),
        [join(layout.currentLink, 'app', 'gateway.mjs'), '--config', layout.configPath],
        {
          cwd: layout.root,
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: { ...process.env, HOME: this.#home },
        },
      )
      if (child.pid === undefined) {
        throw new GatewayProvisioningError('START_FAILED', 'the gateway process did not start')
      }
      child.unref()
      const startTime = processStartTime(child.pid)
      writeFileSync(
        join(layout.stateDir, 'gateway.pid'),
        `${JSON.stringify({ pid: child.pid, startTime }, null, 2)}\n`,
        { mode: 0o600 },
      )
      chmodSync(join(layout.stateDir, 'gateway.pid'), 0o600)
    } finally {
      closeSync(logFd)
    }
  }

  async #stopNohup(layout: InstallLayout): Promise<void> {
    const pidPath = join(layout.stateDir, 'gateway.pid')
    if (!existsSync(pidPath)) return
    let record: PidRecord
    try {
      record = JSON.parse(readFileSync(pidPath, 'utf8')) as PidRecord
    } catch {
      throw new GatewayProvisioningError('PID_FILE_INVALID', 'gateway pid file is corrupt')
    }
    if (
      typeof record.pid !== 'number' ||
      !Number.isInteger(record.pid) ||
      record.pid <= 1 ||
      typeof record.startTime !== 'string' ||
      record.startTime.length === 0
    ) {
      throw new GatewayProvisioningError('PID_FILE_INVALID', 'gateway pid file is malformed')
    }
    // Only kill a process whose kernel start time matches: a reused pid must
    // never make control stop an unrelated process.
    if (processStartTime(record.pid) === record.startTime) {
      try {
        process.kill(record.pid, 'SIGTERM')
        for (let attempt = 0; attempt < 50; attempt += 1) {
          if (processStartTime(record.pid) !== record.startTime) break
          await sleep(100)
        }
        if (processStartTime(record.pid) === record.startTime) {
          process.kill(record.pid, 'SIGKILL')
        }
      } catch {
        // Already gone.
      }
    }
  }

  #failed(code: string, message: string): ProvisionResult {
    return {
      state: 'failed',
      rebootPersistent: false,
      checks: [],
      errorCode: code,
      errorMessage: message,
    }
  }
}

/** Linux `/proc/<pid>/stat` field 22 (starttime); empty when unavailable. */
export function processStartTime(pid: number): string {
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close === -1) return ''
    const fields = stat.slice(close + 2).split(' ')
    return fields[19] ?? ''
  } catch {
    return ''
  }
}

/**
 * Release a live process is actually executing, read from `/proc/<pid>/exe`.
 * Symlinks resolve into `releases/<digest>/...`; the `current` link is never
 * consulted, so a pointer switch cannot masquerade as a running upgrade.
 */
export function processReleaseDigest(pid: number): string | undefined {
  try {
    const exe = readlinkSync(`/proc/${String(pid)}/exe`)
    return /\/releases\/([a-f0-9]{64})\//.exec(exe)?.[1]
  } catch {
    return undefined
  }
}

// ---------------------------------------------------------------------------
// ssh-managed
// ---------------------------------------------------------------------------

export interface SshGatewayProvisionerOptions {
  readonly knownHostsPath: string
  readonly identityFile?: string
  readonly sshBinary?: string
  readonly scpBinary?: string
  readonly sshKeyscanBinary?: string
  readonly sshTimeoutMs?: number
  readonly transferTimeoutMs?: number
  readonly healthTimeoutMs?: number
  readonly logger?: { info(message: string, meta?: unknown): void }
}

/** One fixed remote script; invoked with positional arguments only. */
const REMOTE_SCRIPT = `#!/bin/sh
set -eu
action=$1
root=$2
op=$3
digest=$4
config_b64=$5
identity_b64=$6
helper_b64=\${7:-}
release_name=\${8:-}
unit_name=starhive-gateway.service
# SSH joins command words into one remote shell string; empty argv slots are
# lost. Optional values therefore travel as a single "-" sentinel.
if [ "$root" = "-" ]; then root=; fi
if [ "$op" = "-" ]; then op=; fi
if [ "$digest" = "-" ]; then digest=; fi
if [ "$config_b64" = "-" ]; then config_b64=; fi
if [ "$identity_b64" = "-" ]; then identity_b64=; fi
if [ "$helper_b64" = "-" ]; then helper_b64=; fi
if [ "$release_name" = "-" ]; then release_name=; fi
umask 077
lock_file="$root/state/operation.lock"
lock_string() {
  [ -f "$lock_file" ] || return 0
  sed -n 's/.*"'"$1"'":"\\([^"]*\\)".*/\\1/p;q' "$lock_file" 2>/dev/null || true
}
lock_number() {
  [ -f "$lock_file" ] || return 0
  sed -n 's/.*"'"$1"'":\\([0-9][0-9]*\\).*/\\1/p;q' "$lock_file" 2>/dev/null || true
}
proc_start() {
  awk '{print $22}' "/proc/$1/stat" 2>/dev/null || true
}
# Rewrite the lock owner to this target-side worker. The control records only
# the frozen intent; liveness is proved by the pid/starttime living here, so a
# restarted control never trusts a local control pid for an SSH target.
# This is a barrier, not a best-effort stamp: a missing/unreadable lock or a
# lock owned by another operation aborts the mutation at the call site (exit 62)
# before any target state is written.
stamp_worker() {
  [ -n "$root" ] || return 1
  [ -f "$lock_file" ] || return 1
  lock_op=$(lock_string operationId)
  if [ -z "$lock_op" ] || [ "$lock_op" != "$op" ]; then return 1; fi
  worker_pid=$$
  worker_start=$(proc_start "$$")
  [ -n "$worker_start" ] || return 1
  tmp="$lock_file.tmp.$$"
  sed -e 's/"controlPid":[0-9][0-9]*/"controlPid":'"$worker_pid"'/' \
      -e 's/"controlStartTime":"[^"]*"/"controlStartTime":"'"$worker_start"'"/' \
      "$lock_file" > "$tmp" || { rm -f "$tmp"; return 1; }
  chmod 600 "$tmp" || { rm -f "$tmp"; return 1; }
  mv -f "$tmp" "$lock_file" || { rm -f "$tmp"; return 1; }
}
start_gateway() {
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user daemon-reload >/dev/null 2>&1 || exit 41
    systemctl --user enable --now "$unit_name" >/dev/null 2>&1 || exit 42
    return 0
  fi
  stop_gateway || true
  nohup "$root/current/runtime/node/bin/node" "$root/current/app/gateway.mjs" --config "$root/config.json" >>"$root/logs/gateway.log" 2>&1 &
  pid=$!
  start=$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null || true)
  printf '{"pid":%s,"startTime":"%s"}\\n' "$pid" "$start" > "$root/state/gateway.pid"
}
stop_gateway() {
  if [ -f "$root/state/gateway.pid" ]; then
    pid=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p' "$root/state/gateway.pid")
    start=$(sed -n 's/.*"startTime":"\\([^"]*\\)".*/\\1/p' "$root/state/gateway.pid")
    current=$(awk '{print $22}' "/proc/$pid/stat" 2>/dev/null || true)
    if [ -n "$pid" ] && [ "$current" = "$start" ]; then
      kill -TERM "$pid" 2>/dev/null || true
    fi
  fi
  if command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
    systemctl --user stop "$unit_name" >/dev/null 2>&1 || true
  fi
}
write_file() {
  target=$1
  b64=$2
  tmp="$target.tmp.$$"
  printf '%s' "$b64" | base64 -d > "$tmp"
  chmod 600 "$tmp"
  mv -f "$tmp" "$target"
}
swap_current() {
  new=$1
  cur=$(readlink "$root/current" 2>/dev/null || true)
  if [ -n "$cur" ] && [ "$cur" != "$new" ]; then
    ln -sfn "$cur" "$root/.previous.next.$$"
    mv -Tf "$root/.previous.next.$$" "$root/previous"
  fi
  ln -sfn "$new" "$root/.current.next.$$"
  mv -Tf "$root/.current.next.$$" "$root/current"
}
case "$action" in
  prepare)
    mkdir -p "$root/releases" "$root/state" "$root/logs" "$root/tmp"
    chmod 700 "$root" "$root/releases" "$root/state" "$root/logs" "$root/tmp"
    rm -rf "$root/tmp/$op"
    mkdir -p "$root/tmp/$op"
    chmod 700 "$root/tmp/$op"
    ;;
  install)
    stamp_worker || exit 62
    [ -n "$release_name" ] || exit 10
    [ -d "$root/tmp/$op/$release_name" ] || exit 11
    ( cd "$root/tmp/$op/$release_name" && sha256sum -c ../checksums.sha256 >/dev/null ) || exit 12
    while read -r mode path; do
      actual=$(stat -c %a "$root/tmp/$op/$release_name/$path") || exit 13
      [ "$actual" = "$mode" ] || exit 13
    done < "$root/tmp/$op/modes.txt"
    if [ -d "$root/releases/$digest" ]; then
      ( cd "$root/releases/$digest" && sha256sum -c "$root/tmp/$op/checksums.sha256" >/dev/null ) || exit 14
      rm -rf "$root/tmp/$op/$release_name"
    else
      mv "$root/tmp/$op/$release_name" "$root/releases/$digest" || exit 15
    fi
    write_file "$root/config.json" "$config_b64"
    write_file "$root/identity" "$identity_b64"
    mkdir -p "$HOME/.config/systemd/user"
    cp "$root/releases/$digest/assets/$unit_name" "$HOME/.config/systemd/user/$unit_name"
    chmod 644 "$HOME/.config/systemd/user/$unit_name"
    swap_current "releases/$digest"
    start_gateway
    ;;
  activate)
    stamp_worker || exit 62
    [ -d "$root/releases/$digest" ] || exit 21
    [ -f "$root/releases/$digest/manifest.json" ] || exit 21
    write_file "$root/config.json" "$config_b64"
    write_file "$root/identity" "$identity_b64"
    mkdir -p "$HOME/.config/systemd/user"
    cp "$root/releases/$digest/assets/$unit_name" "$HOME/.config/systemd/user/$unit_name"
    chmod 644 "$HOME/.config/systemd/user/$unit_name"
    swap_current "releases/$digest"
    start_gateway
    ;;
  lock)
    # The lock payload travels base64-encoded in the digest slot. Ownership is
    # a target-side fact: the file names the worker pid/starttime on this
    # target. A live worker is never pre-empted, even after its lease deadline.
    # Only provable death may replace a lock: explicit pid/starttime evidence
    # or (with no owner evidence at all) an expired deadline. An unreadable
    # lock, or a live pid whose identity cannot be read, is UNKNOWN and is
    # never overwritten (exit 63, mapped to RECOVERY_REQUIRED upstream).
    [ -n "$digest" ] || exit 61
    mkdir -p "$root/state"
    chmod 700 "$root/state" 2>/dev/null || true
    if [ -f "$lock_file" ]; then
      [ -r "$lock_file" ] && [ -s "$lock_file" ] || exit 63
      exop=$(lock_string operationId)
      [ -n "$exop" ] || exit 63
      if [ "$exop" != "$op" ]; then
        expid=$(lock_number controlPid)
        exstart=$(lock_string controlStartTime)
        if [ -n "$expid" ] && [ -n "$exstart" ]; then
          if [ -d "/proc/$expid" ]; then
            now_start=$(proc_start "$expid")
            # /proc exists but the identity is unreadable: unknown, not dead.
            [ -n "$now_start" ] || exit 63
            [ "$now_start" = "$exstart" ] && exit 60
            # A readable starttime that differs proves pid reuse: the recorded
            # worker is dead and the lock may be replaced.
          fi
          # /proc/<pid> is absent: the recorded worker is provably dead.
        else
          # No comparable owner evidence: the lease deadline is the only
          # fallback, and an unreadable/absent deadline is unknown.
          exdl=$(lock_number deadline)
          now=$(date +%s)
          [ -n "$exdl" ] || exit 63
          [ $((exdl / 1000)) -gt "$now" ] && exit 60
        fi
      fi
    fi
    write_file "$lock_file" "$digest" || exit 63
    stamp_worker || exit 62
    ;;
  unlock)
    if [ -f "$lock_file" ]; then
      exop=$(lock_string operationId)
      if [ -n "$exop" ] && [ "$exop" = "$op" ]; then rm -f "$lock_file"; fi
    fi
    ;;
  restore)
    stamp_worker || exit 62
    # Directed restore of one frozen digest. Unlike the retired rollback path
    # this never follows the previous pointer; repeating it is idempotent.
    [ -n "$digest" ] || exit 71
    case "$digest" in *[!a-f0-9]*) exit 71 ;; esac
    [ \${#digest} -eq 64 ] || exit 71
    [ -d "$root/releases/$digest" ] || exit 72
    [ -f "$root/releases/$digest/manifest.json" ] || exit 72
    declared=$(sed -n 's/.*"releaseDigest":"\\([a-f0-9]*\\)".*/\\1/p;q' "$root/releases/$digest/manifest.json" 2>/dev/null || true)
    [ "$declared" = "$digest" ] || exit 73
    [ -n "$config_b64" ] || exit 74
    [ -n "$identity_b64" ] || exit 74
    write_file "$root/config.json" "$config_b64"
    write_file "$root/identity" "$identity_b64"
    mkdir -p "$HOME/.config/systemd/user"
    cp "$root/releases/$digest/assets/$unit_name" "$HOME/.config/systemd/user/$unit_name"
    chmod 644 "$HOME/.config/systemd/user/$unit_name"
    cur=$(readlink "$root/current" 2>/dev/null || true)
    if [ "$cur" != "releases/$digest" ]; then
      case "$cur" in
        releases/*)
          ln -sfn "$cur" "$root/.previous.next.$$"
          mv -Tf "$root/.previous.next.$$" "$root/previous"
          ;;
      esac
      ln -sfn "releases/$digest" "$root/.current.next.$$"
      mv -Tf "$root/.current.next.$$" "$root/current"
    fi
    start_gateway
    ;;
  inspect)
    [ -n "$helper_b64" ] || exit 81
    helper="$root/tmp/inspect-helper.$$.cjs"
    printf '%s' "$helper_b64" | base64 -d > "$helper"
    chmod 600 "$helper"
    runtime="$root/current/runtime/node/bin/node"
    if [ ! -x "$runtime" ]; then runtime=$(command -v node 2>/dev/null || true); fi
    if [ -z "$runtime" ]; then rm -f "$helper"; exit 82; fi
    "$runtime" "$helper" "$root"
    status=$?
    rm -f "$helper"
    exit $status
    ;;
  config)
    stamp_worker || exit 62
    write_file "$root/config.json" "$config_b64"
    start_gateway
    ;;
  running)
    # Read-only: which release does the live gateway process execute? The pid
    # file is used only as a pointer to the process; the binding comes from
    # /proc/<pid>/exe, never from the current symlink.
    run_pid=
    run_start=
    if [ -f "$root/state/gateway.pid" ]; then
      run_pid=$(sed -n 's/.*"pid":\\([0-9][0-9]*\\).*/\\1/p;q' "$root/state/gateway.pid" 2>/dev/null || true)
      run_start=$(sed -n 's/.*"startTime":"\\([^"]*\\)".*/\\1/p;q' "$root/state/gateway.pid" 2>/dev/null || true)
      now_start=$(proc_start "$run_pid")
      if [ -z "$run_pid" ] || [ "$now_start" != "$run_start" ]; then run_pid=; run_start=; fi
    fi
    if [ -z "$run_pid" ] && command -v systemctl >/dev/null 2>&1 && systemctl --user show-environment >/dev/null 2>&1; then
      run_pid=$(systemctl --user show -p MainPID --value "$unit_name" 2>/dev/null || true)
      run_start=$(proc_start "$run_pid")
      if [ -z "$run_pid" ] || [ "$run_pid" = "0" ] || [ -z "$run_start" ]; then run_pid=; run_start=; fi
    fi
    if [ -z "$run_pid" ]; then printf '{"alive":false}\\n'; exit 0; fi
    run_exe=$(readlink "/proc/$run_pid/exe" 2>/dev/null || true)
    run_digest=$(printf '%s' "$run_exe" | sed -n 's|.*/releases/\\([a-f0-9]\\{64\\}\\)/.*|\\1|p')
    printf '{"alive":true,"pid":%s,"startTime":"%s","releaseDigest":"%s"}\\n' "$run_pid" "$run_start" "$run_digest"
    ;;
  status)
    [ -n "$helper_b64" ] || exit 51
    helper="$root/tmp/status-helper.$$.cjs"
    printf '%s' "$helper_b64" | base64 -d > "$helper"
    chmod 600 "$helper"
    "$root/current/runtime/node/bin/node" "$helper" "$root/state/gateway.sock" "$root/config.json"
    status=$?
    rm -f "$helper"
    exit $status
    ;;
  root)
    printf '%s\\n' "$HOME/.local/share/starhive-gateway"
    ;;
  stop)
    stop_gateway
    ;;
  *)
    exit 2
    ;;
esac
`

/** Remote status helper: read the UDS report, then TCP-probe each backend. */
const STATUS_HELPER = `
const http = require('node:http')
const net = require('node:net')
const fs = require('node:fs')
const [socketPath, configPath] = process.argv.slice(2)
function getStatus() {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: '/status', method: 'GET', timeout: 2000 }, (res) => {
      let body = ''
      res.setEncoding('utf8')
      res.on('data', (chunk) => { body += chunk })
      res.on('end', () => {
        if (res.statusCode !== 200) return reject(new Error('status returned ' + res.statusCode))
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    req.on('timeout', () => req.destroy(new Error('status request timed out')))
    req.on('error', reject)
    req.end()
  })
}
function probe(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port })
    let done = false
    const finish = (ok) => {
      if (done) return
      done = true
      socket.destroy()
      resolve(ok)
    }
    socket.setTimeout(2000)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}
;(async () => {
  const status = await getStatus()
  const config = JSON.parse(fs.readFileSync(configPath, 'utf8'))
  const probes = []
  for (const listener of config.listeners) {
    probes.push({ service: listener.service, ok: await probe(listener.target.host, listener.target.port) })
  }
  process.stdout.write(JSON.stringify({ status, probes }))
})().catch((error) => {
  process.stderr.write(String(error && error.message ? error.message : error))
  process.exit(1)
})
`
/**
 * Remote inspection helper. It is deliberately read-only and mirrors the local
 * release verification (manifest body digest, per-file sha/size/mode and full
 * sorted tree) so recovery never trusts a bare `readlink current`.
 */
const INSPECT_HELPER = `
const http = require('node:http')
const net = require('node:net')
const fs = require('node:fs')
const path = require('node:path')
const crypto = require('node:crypto')
const child = require('node:child_process')
const root = process.argv[2]
const NUL = String.fromCharCode(0)
const LF = String.fromCharCode(10)
function readJson(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')) } catch (error) { return null }
}
function sha256File(file) {
  const hash = crypto.createHash('sha256')
  hash.update(fs.readFileSync(file))
  return hash.digest('hex')
}
function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical)
  if (value !== null && typeof value === 'object') {
    const out = {}
    for (const key of Object.keys(value).sort()) out[key] = canonical(value[key])
    return out
  }
  return value
}
function sorted(files) {
  return files.slice().sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0))
}
function treeDigest(files) {
  const hash = crypto.createHash('sha256')
  for (const file of sorted(files)) hash.update(file.path + NUL + file.sha256 + NUL + file.mode + LF)
  return hash.digest('hex')
}
function walk(dir, prefix, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const relative = prefix === '' ? entry.name : prefix + '/' + entry.name
    const absolute = path.join(dir, entry.name)
    if (entry.isSymbolicLink()) throw new Error('release contains a symlink: ' + relative)
    if (entry.isDirectory()) { walk(absolute, relative, out); continue }
    if (!entry.isFile()) throw new Error('release contains a non-regular file: ' + relative)
    const stat = fs.statSync(absolute)
    out.push({
      path: relative,
      sha256: sha256File(absolute),
      size: stat.size,
      mode: (stat.mode & 0o777).toString(8).padStart(3, '0'),
    })
  }
}
function verifyRelease(digest) {
  try {
    if (!/^[a-f0-9]{64}$/.test(digest)) throw new Error('digest format')
    const dir = path.join(root, 'releases', digest)
    const manifest = readJson(path.join(dir, 'manifest.json'))
    if (manifest === null || manifest.releaseDigest !== digest) throw new Error('manifest digest')
    const declared = []
    for (const file of manifest.files) {
      if (file.path === 'manifest.json') throw new Error('manifest lists itself')
      const absolute = path.join(dir, file.path)
      const stat = fs.lstatSync(absolute)
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a regular file')
      const mode = (stat.mode & 0o777).toString(8).padStart(3, '0')
      if (stat.size !== file.size || mode !== file.mode || sha256File(absolute) !== file.sha256) {
        throw new Error('file mismatch')
      }
      declared.push({ path: file.path, sha256: file.sha256, size: file.size, mode: file.mode })
    }
    const walked = []
    walk(dir, '', walked)
    const actual = walked.filter((entry) => entry.path !== 'manifest.json')
    const left = sorted(actual)
    const right = sorted(declared)
    if (left.length !== right.length) throw new Error('file count')
    for (let index = 0; index < left.length; index += 1) {
      if (left[index].path !== right[index].path) throw new Error('file set')
    }
    if (treeDigest(actual) !== manifest.treeDigest) throw new Error('tree digest')
    const body = Object.assign({}, manifest)
    delete body.releaseDigest
    if (crypto.createHash('sha256').update(JSON.stringify(canonical(body)), 'utf8').digest('hex') !== manifest.releaseDigest) {
      throw new Error('body digest')
    }
    return {
      digest: digest,
      verified: true,
      compatibleUpTo: Array.isArray(manifest.compatibleUpTo) ? manifest.compatibleUpTo : [],
      manifestDigest: manifest.releaseDigest,
    }
  } catch (error) {
    return { digest: digest, verified: false, compatibleUpTo: [] }
  }
}
function readLink(name) {
  try { return fs.readlinkSync(path.join(root, name)) } catch (error) { return null }
}
function procStart(pid) {
  try {
    const stat = fs.readFileSync('/proc/' + pid + '/stat', 'utf8')
    const close = stat.lastIndexOf(')')
    if (close === -1) return ''
    return stat.slice(close + 2).split(' ')[19] || ''
  } catch (error) {
    return ''
  }
}
function procRelease(pid) {
  try {
    const exe = fs.readlinkSync('/proc/' + pid + '/exe')
    const match = /\\/releases\\/([a-f0-9]{64})\\//.exec(exe)
    return match === null ? null : match[1]
  } catch (error) {
    return null
  }
}
function pidEvidence() {
  const record = readJson(path.join(root, 'state', 'gateway.pid'))
  if (record !== null && typeof record.pid === 'number' && typeof record.startTime === 'string') {
    const actual = procStart(record.pid)
    const alive = actual.length > 0 && actual === record.startTime
    return {
      pid: record.pid,
      startTime: record.startTime,
      alive: alive,
      releaseDigest: alive ? procRelease(record.pid) : null,
    }
  }
  try {
    const result = child.spawnSync('systemctl', ['--user', 'show', '-p', 'MainPID', '--value', 'starhive-gateway.service'], { encoding: 'utf8' })
    const pid = Number(String(result.stdout).trim())
    if (Number.isInteger(pid) && pid > 1) {
      const startTime = procStart(pid)
      if (startTime.length > 0) {
        return { pid: pid, startTime: startTime, alive: true, releaseDigest: procRelease(pid) }
      }
    }
  } catch (error) {
    return null
  }
  return null
}
function lockWorkerAlive(lock) {
  if (lock === null || typeof lock !== 'object') return null
  if (typeof lock.controlPid !== 'number' || typeof lock.controlStartTime !== 'string') return null
  try {
    const stat = fs.readFileSync('/proc/' + lock.controlPid + '/stat', 'utf8')
    const close = stat.lastIndexOf(')')
    if (close === -1) return false
    const actual = stat.slice(close + 2).split(' ')[19] || ''
    return actual.length > 0 && actual === lock.controlStartTime
  } catch (error) {
    // A vanished pid is definitely dead; an unreadable one is unknown.
    return error && error.code === 'ENOENT' ? false : null
  }
}
function systemdActive() {
  try {
    const result = child.spawnSync('systemctl', ['--user', 'is-active', 'starhive-gateway.service'], { encoding: 'utf8' })
    return result.status === 0 && String(result.stdout).trim() === 'active'
  } catch (error) {
    return false
  }
}
function getStatus(socketPath) {
  return new Promise((resolve, reject) => {
    const request = http.request({ socketPath: socketPath, path: '/status', method: 'GET', timeout: 2000 }, (response) => {
      let body = ''
      response.setEncoding('utf8')
      response.on('data', (chunk) => { body += chunk })
      response.on('end', () => {
        if (response.statusCode !== 200) return reject(new Error('status returned ' + response.statusCode))
        try { resolve(JSON.parse(body)) } catch (error) { reject(error) }
      })
    })
    request.on('timeout', () => request.destroy(new Error('status request timed out')))
    request.on('error', reject)
    request.end()
  })
}
function probe(host, port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: host, port: port })
    let done = false
    function finish(ok) { if (done) return; done = true; socket.destroy(); resolve(ok) }
    socket.setTimeout(2000)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}
;(async () => {
  const current = readLink('current')
  const previous = readLink('previous')
  const identity = readJson(path.join(root, 'identity'))
  let configSha256 = null
  try {
    const config = readJson(path.join(root, 'config.json'))
    configSha256 = crypto.createHash('sha256').update(JSON.stringify(canonical(config)), 'utf8').digest('hex')
  } catch (error) {
    configSha256 = null
  }
  const lockPath = path.join(root, 'state', 'operation.lock')
  const lock = readJson(lockPath)
  const lockPresent = fs.existsSync(lockPath)
  const releases = {}
  for (const link of [current, previous]) {
    const match = typeof link === 'string' ? /^releases\\/([a-f0-9]{64})$/.exec(link) : null
    if (match !== null && releases[match[1]] === undefined) releases[match[1]] = verifyRelease(match[1])
  }
  let status = null
  let statusError = null
  try {
    status = await getStatus(path.join(root, 'state', 'gateway.sock'))
  } catch (error) {
    statusError = String(error && error.message ? error.message : error)
  }
  const probes = []
  const config = readJson(path.join(root, 'config.json'))
  if (config && Array.isArray(config.listeners)) {
    for (const listener of config.listeners) {
      probes.push({ service: listener.service, ok: await probe(listener.target.host, listener.target.port) })
    }
  }
  process.stdout.write(JSON.stringify({
    current: current,
    previous: previous,
    identity: identity,
    configSha256: configSha256,
    lock: lock,
    lockPresent: lockPresent,
    lockWorkerAlive: lockWorkerAlive(lock),
    process: pidEvidence(),
    systemdActive: systemdActive(),
    releases: releases,
    status: status,
    statusError: statusError,
    probes: probes,
  }))
})().catch((error) => {
  process.stderr.write(String(error && error.message ? error.message : error))
  process.exit(1)
})
`

const SAFE_ARG = /^[A-Za-z0-9._:@/+=,-]*$/

function base64(value: string): string {
  return Buffer.from(value, 'utf8').toString('base64')
}

function checksumLine(file: { path: string; sha256: string }): string {
  return `${file.sha256}  ${file.path}`
}

/** Key-only SSH provisioning against the standard remote layout. */
export class SshGatewayProvisioner implements GatewayProvisioner {
  readonly #options: SshGatewayProvisionerOptions
  readonly #knownHosts: GatewayKnownHostsStore
  readonly #process: GatewaySshProcess
  readonly #roots = new Map<string, string>()

  constructor(options: SshGatewayProvisionerOptions) {
    this.#options = options
    this.#knownHosts = new GatewayKnownHostsStore({
      file: options.knownHostsPath,
      ...(options.sshKeyscanBinary === undefined
        ? {}
        : { sshKeyscanBinary: options.sshKeyscanBinary }),
    })
    this.#process = new GatewaySshProcess({
      ...(options.sshBinary === undefined ? {} : { sshBinary: options.sshBinary }),
      ...(options.scpBinary === undefined ? {} : { scpBinary: options.scpBinary }),
      ...(options.sshTimeoutMs === undefined ? {} : { timeoutMs: options.sshTimeoutMs }),
      ...(options.transferTimeoutMs === undefined
        ? {}
        : { transferTimeoutMs: options.transferTimeoutMs }),
    })
  }

  async deploy(input: ProvisionInput): Promise<ProvisionResult> {
    return this.#apply(input, 'install')
  }

  async upgrade(input: ProvisionInput): Promise<ProvisionResult> {
    const before = await this.#remoteDigest(input.target)
    let attempted: string | undefined
    try {
      attempted =
        input.releaseDirectory === undefined
          ? undefined
          : readGatewayReleaseManifest(input.releaseDirectory).releaseDigest
    } catch {
      attempted = undefined
    }
    const result = await this.#apply(input, 'activate')
    if (result.state === 'ready') return result
    const current = await this.#remoteDigest(input.target)
    // The failure may have happened before the atomic `current` swap (bad
    // manifest/tree): there is then nothing to roll back.
    if (before !== undefined && current === before) return result
    if (before === undefined) return result
    try {
      // Directed restore of the exact release that was current before this
      // upgrade; the remote `previous` pointer is never followed.
      await this.#run(input, 'restore', { digest: before, config: input.config })
      const health = await this.#health(input)
      return {
        ...health,
        state: 'failed',
        errorCode: 'UPGRADE_ROLLED_BACK',
        errorMessage: result.errorMessage ?? 'upgrade failed and was rolled back',
        ...(attempted === undefined ? {} : { previousReleaseDigest: attempted }),
        checks: [...result.checks, ...health.checks],
      }
    } catch (error) {
      return this.#failed(
        'ROLLBACK_FAILED',
        `upgrade failed and rollback did not succeed: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
  }

  async rollback(input: ProvisionInput): Promise<ProvisionResult> {
    // A rollback without an explicit frozen target can only follow the remote
    // `previous` pointer, which an attacker or a concurrent writer may have
    // moved. The service performs a directed `restore(targetDigest)` instead.
    return this.#failed(
      'ROLLBACK_INCOMPATIBLE',
      `ssh-managed rollback requires a directed target digest (operation ${input.operationId})`,
    )
  }

  async applyConfig(input: ProvisionInput): Promise<ProvisionResult> {
    try {
      await this.#run(input, 'config', {
        digest: (await this.#remoteDigest(input.target)) ?? '',
        config: input.config,
      })
    } catch (error) {
      return this.#failed(
        'CONFIG_APPLY_FAILED',
        error instanceof Error ? error.message : String(error),
      )
    }
    return this.#health(input)
  }

  async status(target: GatewayDeploymentTarget): Promise<StatusResult> {
    try {
      const result = await this.#health({
        target,
        config: {
          schemaVersion: 1,
          gatewayId: target.gatewayId,
          listeners: [...target.listeners],
          limits: target.limits,
        },
        operationId: 'status',
        ownerControlInstanceId: 'ci_'.concat('0'.repeat(16)),
      })
      return {
        state: result.state,
        rebootPersistent: result.rebootPersistent,
        checks: result.checks,
        ...(result.releaseDigest === undefined ? {} : { releaseDigest: result.releaseDigest }),
        ...(result.errorCode === undefined ? {} : { errorCode: result.errorCode }),
        ...(result.errorMessage === undefined ? {} : { errorMessage: result.errorMessage }),
      }
    } catch (error) {
      return {
        state: 'unavailable',
        rebootPersistent: false,
        checks: [
          {
            name: 'ssh',
            ok: false,
            detail: error instanceof Error ? error.message : String(error),
          },
        ],
        errorCode: 'SSH_UNAVAILABLE',
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async inspect(target: GatewayDeploymentTarget): Promise<GatewayTargetEvidence> {
    const config = this.#configFor(target)
    try {
      const root = await this.#remoteRoot(target)
      const outcome = await this.#process.run(
        await this.#target(target),
        [
          'sh',
          '-s',
          '--',
          'inspect',
          root,
          'inspect',
          '-',
          '-',
          '-',
          base64(INSPECT_HELPER),
          '-',
        ],
        REMOTE_SCRIPT,
      )
      if (outcome.code !== 0) {
        throw new GatewayProvisioningError(
          'REMOTE_COMMAND_FAILED',
          `the remote gateway inspect script failed with code ${String(outcome.code)}`,
        )
      }
      const parsed = JSON.parse(outcome.stdout) as Record<string, unknown>
      return this.#evidenceFromInspection(config, parsed)
    } catch (error) {
      const code = this.#codeOf(error)
      return {
        reachable: false,
        linkValid: false,
        releases: [],
        health: {
          state: 'unavailable',
          rebootPersistent: false,
          checks: [
            {
              name: 'ssh',
              ok: false,
              detail: error instanceof Error ? error.message : String(error),
            },
          ],
          errorCode: code,
        },
        errorCode: code,
        errorMessage: error instanceof Error ? error.message : String(error),
      }
    }
  }

  async beginIntent(input: ProvisionInput, intent: GatewayOperationIntent): Promise<void> {
    const lock = buildTargetLock(input, intent, intent.recoveryTargetDigest ?? intent.toReleaseDigest)
    await this.#run(input, 'lock', {
      digest: base64(serializeTargetOperationLock(lock)),
    })
  }

  async endIntent(input: ProvisionInput): Promise<void> {
    await this.#run(input, 'unlock', { digest: '' })
  }

  async restore(input: ProvisionInput, targetDigest: string): Promise<ProvisionResult> {
    try {
      await this.#run(input, 'restore', { digest: targetDigest, config: input.config })
    } catch (error) {
      return this.#failed(
        this.#codeOf(error),
        `the frozen release could not be restored: ${
          error instanceof Error ? error.message : String(error)
        }`,
      )
    }
    const health = await this.#health(input)
    const restored = await this.#remoteDigest(input.target)
    return {
      ...health,
      ...(restored === undefined ? { releaseDigest: targetDigest } : { releaseDigest: restored }),
    }
  }

  #configFor(target: GatewayDeploymentTarget): GatewayConfig {
    return {
      schemaVersion: 1,
      gatewayId: target.gatewayId,
      listeners: [...target.listeners],
      limits: target.limits,
    }
  }

  #evidenceFromInspection(
    config: GatewayConfig,
    parsed: Record<string, unknown>,
  ): GatewayTargetEvidence {
    const current = typeof parsed.current === 'string' ? parsed.current : null
    const previous = typeof parsed.previous === 'string' ? parsed.previous : null
    const currentDigest = digestFromReleaseLink(current)
    const previousDigest = digestFromReleaseLink(previous)

    const rawIdentity = parsed.identity
    let identity: GatewayTargetEvidence['identity']
    let identityError: string | undefined
    if (rawIdentity !== null && typeof rawIdentity === 'object') {
      const record = rawIdentity as Record<string, unknown>
      if (typeof record.gatewayId === 'string' && typeof record.deploymentMode === 'string') {
        identity = {
          gatewayId: record.gatewayId,
          deploymentMode: record.deploymentMode,
          ...(typeof record.ownerControlInstanceId === 'string'
            ? { ownerControlInstanceId: record.ownerControlInstanceId }
            : {}),
        }
      } else {
        identityError = 'the remote identity record is invalid'
      }
    } else {
      identityError = 'the target has no gateway identity record'
    }

    const configSha256 =
      typeof parsed.configSha256 === 'string' ? parsed.configSha256 : undefined
    const configError =
      configSha256 === undefined ? 'the target config could not be read' : undefined

    let lock: GatewayTargetOperationLock | undefined
    let lockError: string | undefined
    if (parsed.lock !== null && parsed.lock !== undefined) {
      lock = parseGatewayTargetOperationLock(JSON.stringify(parsed.lock))
      if (lock === undefined) lockError = 'the target operation lock is invalid'
    } else if (parsed.lockPresent === true) {
      // A lock file that cannot be parsed is never overwritten or ignored.
      lockError = 'the target operation lock is unreadable'
    }
    const lockWorkerAlive =
      lock === undefined
        ? undefined
        : parsed.lockWorkerAlive === true
          ? true
          : parsed.lockWorkerAlive === false
            ? false
            : undefined

    let processInfo: GatewayTargetEvidence['process']
    if (parsed.process !== null && typeof parsed.process === 'object') {
      const record = parsed.process as Record<string, unknown>
      if (
        typeof record.pid === 'number' &&
        typeof record.startTime === 'string' &&
        typeof record.alive === 'boolean'
      ) {
        processInfo = {
          pid: record.pid,
          startTime: record.startTime,
          alive: record.alive,
          ...(typeof record.releaseDigest === 'string'
            ? { releaseDigest: record.releaseDigest }
            : {}),
        }
      }
    }
    const systemdActive = parsed.systemdActive === true

    const releases: GatewayReleaseEvidence[] = []
    if (parsed.releases !== null && typeof parsed.releases === 'object') {
      for (const [digest, value] of Object.entries(parsed.releases as Record<string, unknown>)) {
        if (value === null || typeof value !== 'object') continue
        const record = value as Record<string, unknown>
        releases.push({
          digest,
          verified: record.verified === true && digestFromReleaseLink(`releases/${digest}`) !== undefined,
          compatibleUpTo: Array.isArray(record.compatibleUpTo)
            ? record.compatibleUpTo.filter((entry): entry is string => typeof entry === 'string')
            : [],
          ...(typeof record.manifestDigest === 'string'
            ? { manifestDigest: record.manifestDigest }
            : {}),
        })
      }
    }
    const linkValid = [currentDigest, previousDigest]
      .filter((digest): digest is string => digest !== undefined)
      .every((digest) => releases.find((release) => release.digest === digest)?.verified === true)

    const checks: GatewayEvidenceCheck[] = []
    let healthState: GatewayTargetEvidence['health']['state'] = 'unavailable'
    let healthCode: string | undefined = 'STATUS_UNAVAILABLE'
    if (parsed.status !== null && parsed.status !== undefined) {
      try {
        const report = parseStatus(JSON.stringify(parsed.status))
        checks.push(...statusChecks(config, report))
        for (const probe of Array.isArray(parsed.probes) ? parsed.probes : []) {
          if (probe === null || typeof probe !== 'object') continue
          const entry = probe as Record<string, unknown>
          if (typeof entry.service !== 'string' || typeof entry.ok !== 'boolean') continue
          const listener = config.listeners.find((item) => item.service === entry.service)
          checks.push({
            name: `backend:${entry.service}`,
            ok: entry.ok,
            detail:
              listener === undefined
                ? 'unknown service probe'
                : `${listener.target.host}:${listener.target.port} ${
                    entry.ok ? 'accepts TCP' : 'refused'
                  }`,
          })
        }
        const ok = checks.every((check) => check.ok)
        healthState = ok ? 'ready' : 'failed'
        healthCode = ok ? undefined : 'HEALTH_CHECK_FAILED'
      } catch (error) {
        healthState = 'failed'
        healthCode = 'STATUS_INVALID'
        checks.push({
          name: 'status-schema',
          ok: false,
          detail: error instanceof Error ? error.message : String(error),
        })
      }
    } else {
      checks.push({
        name: 'status',
        ok: false,
        detail:
          typeof parsed.statusError === 'string'
            ? parsed.statusError
            : 'the remote gateway status is unavailable',
      })
    }

    return {
      reachable: true,
      ...(currentDigest === undefined ? {} : { currentDigest }),
      ...(previousDigest === undefined ? {} : { previousDigest }),
      linkValid,
      ...(identity === undefined ? {} : { identity }),
      ...(identityError === undefined ? {} : { identityError }),
      ...(configSha256 === undefined ? {} : { configSha256 }),
      ...(configError === undefined ? {} : { configError }),
      ...(lock === undefined ? {} : { lock }),
      ...(lockError === undefined ? {} : { lockError }),
      ...(lockWorkerAlive === undefined ? {} : { lockWorkerAlive }),
      ...(processInfo === undefined ? {} : { process: processInfo }),
      systemdActive,
      releases,
      health: {
        state: healthState,
        rebootPersistent: systemdActive,
        checks,
        ...(healthCode === undefined ? {} : { errorCode: healthCode }),
      },
    }
  }

  /** Stop the remote gateway process (test/operator cleanup). */
  async stop(target: GatewayDeploymentTarget): Promise<void> {
    await this.#process.run(
      await this.#target(target),
      [
        'sh',
        '-s',
        '--',
        'stop',
        await this.#remoteRoot(target),
        'stop',
        '-',
        '-',
        '-',
        '-',
        '-',
      ],
      REMOTE_SCRIPT,
    )
  }

  async #apply(input: ProvisionInput, action: 'install' | 'activate'): Promise<ProvisionResult> {
    if (input.releaseDirectory === undefined) {
      return this.#failed('RELEASE_MISSING', 'a packed gateway release is required')
    }
    let manifest: GatewayReleaseManifest
    try {
      manifest = readGatewayReleaseManifest(input.releaseDirectory)
    } catch (error) {
      return this.#failed(
        'RELEASE_INVALID',
        error instanceof Error ? error.message : String(error),
      )
    }
    const digest = manifest.releaseDigest
    try {
      await this.#prepare(input, manifest)
      const previous = await this.#remoteDigest(input.target)
      // Both first deploy and upgrade install the staged tree, swap `current`
      // atomically and restart; the remote `install` action is idempotent for
      // an already-published identical digest.
      await this.#run(input, 'install', { digest, config: input.config })
      const health = await this.#health(input)
      return { ...health, releaseDigest: digest, ...(previous === undefined ? {} : { previousReleaseDigest: previous }) }
    } catch (error) {
      return this.#failed(this.#codeOf(error), error instanceof Error ? error.message : String(error))
    }
  }

  async #prepare(input: ProvisionInput, manifest: GatewayReleaseManifest): Promise<void> {
    const target = await this.#target(input.target)
    const root = await this.#remoteRoot(input.target)
    await this.#run(input, 'prepare', { digest: manifest.releaseDigest })
    const staging = `${root}/tmp/${input.operationId}`
    await this.#process.copy(target, input.releaseDirectory ?? '', `${staging}/`)
    // Checksums/mode files live next to (not inside) the release tree.
    const local = this.#localStaging(input.operationId)
    const checksumPath = join(local, 'checksums.sha256')
    writeFileSync(checksumPath, manifest.files.map(checksumLine).join('\n') + '\n', {
      mode: 0o600,
    })
    const modePath = join(local, 'modes.txt')
    writeFileSync(modePath, manifest.files.map((file) => `${file.mode} ${file.path}`).join('\n') + '\n', {
      mode: 0o600,
    })
    await this.#process.copy(target, checksumPath, `${staging}/checksums.sha256`)
    await this.#process.copy(target, modePath, `${staging}/modes.txt`)
  }

  #localStaging(operationId: string): string {
    const directory = mkdtempSync(join(tmpdir(), 'starhive-gateway-ssh-'))
    chmodSync(directory, 0o700)
    const target = join(directory, operationId.replace(/[^A-Za-z0-9_-]/g, '_'))
    mkdirSync(target, { recursive: true, mode: 0o700 })
    return target
  }

  async #remoteDigest(target: GatewayDeploymentTarget): Promise<string | undefined> {
    try {
      const root = await this.#remoteRoot(target)
      const outcome = await this.#process.run(
        await this.#target(target),
        ['readlink', `${root}/current`],
      )
      const link = outcome.stdout.trim()
      const match = /^releases\/([a-f0-9]{64})$/.exec(link)
      return match?.[1]
    } catch {
      return undefined
    }
  }

  async #health(input: ProvisionInput): Promise<ProvisionResult> {
    const timeoutMs = this.#options.healthTimeoutMs ?? 15_000
    const deadline = Date.now() + timeoutMs
    let lastError = 'the remote gateway did not answer'
    const digest = await this.#remoteDigest(input.target)
    const root = await this.#remoteRoot(input.target)
    const target = await this.#target(input.target)
    while (Date.now() < deadline) {
      try {
        const outcome = await this.#process.run(
          target,
          [
            'sh',
            '-s',
            '--',
            'status',
            root,
            'status',
            '-',
            '-',
            '-',
            base64(STATUS_HELPER),
            '-',
          ],
          REMOTE_SCRIPT,
        )
        const parsed = JSON.parse(outcome.stdout) as {
          status?: unknown
          probes?: Array<{ service: string; ok: boolean }>
        }
        const report = parseStatus(JSON.stringify(parsed.status))
        const checks = statusChecks(input.config, report)
        for (const probe of parsed.probes ?? []) {
          const listener = input.config.listeners.find((entry) => entry.service === probe.service)
          checks.push({
            name: `backend:${probe.service}`,
            ok: probe.ok,
            detail:
              listener === undefined
                ? 'unknown service probe'
                : `${listener.target.host}:${listener.target.port} ${probe.ok ? 'accepts TCP' : 'refused'}`,
          })
        }
        const statusOk = checks.every((check) => check.ok)
        // A healthy status socket may still be the old process answering
        // while `current` already points at the new release. Success requires
        // the target-side executable to run the release the link names.
        const running = await this.#remoteRunning(input.target).catch(() => undefined)
        const runningBound =
          running?.alive === true && digest !== undefined && running.releaseDigest === digest
        checks.push({
          name: 'running-release',
          ok: runningBound,
          detail:
            running?.alive === true
              ? `pid ${String(running.pid)} runs ${running.releaseDigest ?? 'an unreadable release'}; current is ${digest ?? 'none'}`
              : 'no live gateway process could be proven on the target',
        })
        if (statusOk && !runningBound) {
          lastError =
            running?.alive === true
              ? `the live process runs ${running.releaseDigest ?? 'an unknown release'} but current is ${digest ?? 'none'}`
              : 'no live gateway process could be proven on the target'
          await sleep(100)
          continue
        }
        const ok = statusOk && runningBound
        return {
          state: ok ? 'ready' : 'failed',
          ...(digest === undefined ? {} : { releaseDigest: digest }),
          rebootPersistent: await this.#remoteRebootPersistent(input.target),
          checks,
          ...(ok
            ? {}
            : { errorCode: 'HEALTH_CHECK_FAILED', errorMessage: 'one or more health checks failed' }),
        }
      } catch (error) {
        lastError = error instanceof Error ? error.message : String(error)
        await sleep(100)
      }
    }
    return {
      state: 'unavailable',
      ...(digest === undefined ? {} : { releaseDigest: digest }),
      rebootPersistent: false,
      checks: [{ name: 'status', ok: false, detail: lastError }],
      errorCode: 'STATUS_UNAVAILABLE',
      errorMessage: lastError,
    }
  }

  async #remoteRunning(target: GatewayDeploymentTarget): Promise<{
    readonly alive: boolean
    readonly pid?: number
    readonly releaseDigest?: string
  }> {
    const root = await this.#remoteRoot(target)
    const outcome = await this.#process.run(
      await this.#target(target),
      ['sh', '-s', '--', 'running', root, 'running', '-', '-', '-', '-', '-'],
      REMOTE_SCRIPT,
    )
    if (outcome.code !== 0) return { alive: false }
    try {
      const parsed = JSON.parse(outcome.stdout) as Record<string, unknown>
      return {
        alive: parsed.alive === true,
        ...(typeof parsed.pid === 'number' ? { pid: parsed.pid } : {}),
        ...(typeof parsed.releaseDigest === 'string' && parsed.releaseDigest.length > 0
          ? { releaseDigest: parsed.releaseDigest }
          : {}),
      }
    } catch {
      return { alive: false }
    }
  }

  async #remoteRebootPersistent(target: GatewayDeploymentTarget): Promise<boolean> {
    try {
      const outcome = await this.#process.run(
        await this.#target(target),
        ['systemctl', '--user', 'is-enabled', 'starhive-gateway.service'],
      )
      return outcome.stdout.trim() === 'enabled'
    } catch {
      return false
    }
  }

  async #run(
    input: ProvisionInput,
    action: string,
    options: { digest: string; config?: GatewayConfig },
  ): Promise<void> {
    const identity = {
      schemaVersion: 1,
      gatewayId: input.target.gatewayId,
      deploymentMode: 'ssh-managed',
      ownerControlInstanceId: input.ownerControlInstanceId,
      createdAt: new Date().toISOString(),
    }
    const root = await this.#remoteRoot(input.target)
    const args = [
      action,
      root === '' ? '-' : root,
      input.operationId.replace(/[^A-Za-z0-9_-]/g, '_'),
      options.digest === '' ? '-' : options.digest,
      options.config === undefined ? '-' : base64(JSON.stringify(options.config)),
      options.config === undefined ? '-' : base64(JSON.stringify(identity)),
      '-',
      action === 'install' || action === 'activate'
        ? (input.releaseDirectory ?? '').split('/').filter(Boolean).at(-1) ?? '-'
        : '-',
    ]
    for (const arg of args) {
      if (!SAFE_ARG.test(arg) || arg.length > 256 * 1024) {
        throw new GatewayProvisioningError(
          'UNSAFE_REMOTE_ARGUMENT',
          'a remote gateway argument contains unsupported characters',
        )
      }
    }
    const outcome = await this.#process.run(
      await this.#target(input.target),
      ['sh', '-s', '--', ...args],
      REMOTE_SCRIPT,
    )
    if (outcome.code !== 0) {
      throw new GatewayProvisioningError(
        'REMOTE_COMMAND_FAILED',
        `the remote gateway ${action} script failed with code ${String(outcome.code)}`,
      )
    }
  }

  /**
   * Resolve the remote absolute HOME once per host. The path is printed by the
   * fixed script (never supplied by a caller), so scp destinations and later
   * commands agree without guessing tilde expansion semantics.
   */
  async #remoteRoot(target: GatewayDeploymentTarget): Promise<string> {
    const cached = this.#roots.get(this.#hostKey(target))
    if (cached !== undefined) return cached
    const outcome = await this.#process.run(
      await this.#target(target),
      ['sh', '-s', '--', 'root', '-', 'root', '-', '-', '-', '-', '-'],
      REMOTE_SCRIPT,
    )
    const root = outcome.stdout.trim()
    if (!/^\/(?:[A-Za-z0-9._@+-]+\/)*[A-Za-z0-9._@+-]+$/.test(root)) {
      throw new GatewayProvisioningError(
        'REMOTE_COMMAND_FAILED',
        'the remote gateway HOME did not resolve to a safe absolute path',
      )
    }
    this.#roots.set(this.#hostKey(target), root)
    return root
  }

  #hostKey(target: GatewayDeploymentTarget): string {
    return `${target.host ?? ''}:${String(target.sshPort ?? 22)}:${target.sshUser ?? ''}`
  }

  async #target(target: GatewayDeploymentTarget): Promise<GatewaySshTarget> {
    if (target.host === undefined || target.sshUser === undefined) {
      throw new GatewayProvisioningError('SSH_TARGET_MISSING', 'the gateway has no SSH target')
    }
    const port = target.sshPort ?? 22
    const registration = await this.#knownHosts.verify(
      target.host,
      port,
      target.hostKeyFingerprint,
    )
    this.#options.logger?.info('[starhive-gateways] SSH host key verified', {
      host: target.host,
      port,
      fingerprint: registration.fingerprint ?? null,
    })
    const identityFile = target.identityFile ?? this.#options.identityFile
    return {
      host: target.host,
      user: target.sshUser,
      port,
      knownHostsFile: this.#options.knownHostsPath,
      ...(identityFile === undefined ? {} : { identityFile }),
    }
  }

  #codeOf(error: unknown): string {
    if (error instanceof GatewaySshProcessError) {
      return error.code === 'SSH_TIMEOUT' ? 'SSH_TIMEOUT' : error.code
    }
    if (error instanceof GatewayProvisioningError) return error.code
    if (typeof error === 'object' && error !== null && typeof (error as { code?: unknown }).code === 'string') {
      return String((error as { code: string }).code)
    }
    return 'SSH_UNAVAILABLE'
  }

  #failed(code: string, message: string): ProvisionResult {
    return {
      state: 'failed',
      rebootPersistent: false,
      checks: [],
      errorCode: code,
      errorMessage: message,
    }
  }
}

// ---------------------------------------------------------------------------
// attached (stage 2 placeholder)
// ---------------------------------------------------------------------------

/** Stage 2 only: route metadata is stored, no tunnel is attempted. */
export class AttachedGatewayProvisioner implements GatewayProvisioner {
  async deploy(): Promise<ProvisionResult> {
    return this.#unavailable()
  }

  async upgrade(): Promise<ProvisionResult> {
    return this.#unavailable()
  }

  async rollback(): Promise<ProvisionResult> {
    return this.#unavailable()
  }

  async applyConfig(): Promise<ProvisionResult> {
    return this.#unavailable()
  }

  async status(): Promise<StatusResult> {
    return {
      state: 'unavailable',
      rebootPersistent: false,
      checks: [{ name: 'attached', ok: false, detail: 'remote attach is a stage-2 feature' }],
      errorCode: 'ATTACHED_NOT_SUPPORTED',
      errorMessage: 'remote gateway attach is not implemented in stage 1',
    }
  }

  #unavailable(): ProvisionResult {
    return {
      state: 'unavailable',
      rebootPersistent: false,
      checks: [{ name: 'attached', ok: false, detail: 'remote attach is a stage-2 feature' }],
      errorCode: 'ATTACHED_NOT_SUPPORTED',
      errorMessage: 'remote gateway attach is not implemented in stage 1',
    }
  }
}
