/**
 * `DeviceService` — device identity, approval state machine, deployment
 * orchestration, admission provider and derived liveness (oracle-plan
 * §2.3/§2.4/§3.3, docs/21 §1.1, §3).
 *
 * Persistence follows the transport gateway's `onDeviceSeen` stream:
 *   - `device.seen` upserts the row (capabilities merged, `lastSeenAt`
 *     refreshed) and emits one aggregated audit row per time window, plus an
 *     immediate row when the device is new or its capabilities changed;
 *   - `device.superseded` records the connection takeover as an audit row.
 *
 * Approval is a durable state machine: `pending → approved | rejected`,
 * `approved → revoked`. Rejected/revoked rows never revive; re-registration
 * creates a new enrollment with a new revision. Every transition increments the
 * revision and writes an audit row in the same transaction.
 *
 * Admission is an inverted dependency: the secure gateway owns the gate and
 * reads this domain through a read-only provider registered in `start()`.
 * Missing/failing providers fail closed (the gateway already implements that
 * semantic; this module supplies the provider and revokes it on `stop()`).
 *
 * `online` is never persisted: `list()` derives it from the transport registry
 * (live connection whose `lastSeenAt` is inside the offline threshold).
 *
 * Transaction discipline: each public mutation owns exactly one
 * `store.withTx()`; callers must not wrap these methods in their own
 * transaction.
 *
 * @module @starhive/control/devices/service
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import {
  deviceDtoSchema,
  newDeviceId,
  normalizeSshHost,
  toolStatusSchema,
  type DeviceApproval,
  type DeviceApprovalState,
  type DeviceConnection,
  type DeviceConnectionPhase,
  type DeviceDeployment,
  type DeviceDto,
  type DeviceDtoV2,
  type DeviceId,
  type DeviceIdentity,
  type DeviceMetricsView,
  type DeviceSshTargetView,
  type EnvelopeV2,
  type MetricsPayload,
  type ToolStatus,
  type WorkspaceDto,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, SqlValue, StoreService } from '../core/store/index.js'
import type {
  AdmissionDecision,
  AdmissionProvider,
  AuthenticatedMessageContext,
  DeviceEvent,
  DeviceSeenEvent,
  DeviceSupersededEvent,
  SshBootstrapRequest,
  SshDeployTarget,
  SshTargetResolution,
} from '../transport/index.js'
import { resolveDevicesConfig, type Config, type ResolvedDevicesConfig } from './config.js'
import { DeviceIdentityService } from './identity.js'
import { openGatewaysRepository } from '../gateways/instance.js'
import {
  DeviceCredentialCipher,
  DeviceCredentialError,
  defaultCredentialKeyPath,
  type EncryptedCredential,
} from './credentials.js'
import { DeploymentService, legacyDeploymentState, newOperationId, unavailableOtaLifecyclePort, type OtaLifecyclePort, type OtaReleaseCatalogPort } from './deployment.js'
import { DeviceError } from './errors.js'
import {
  MetricsRegistry,
  type MetricsRegistryOptions,
  type MetricsSampleView,
} from './metrics.js'
import { projectDeviceDtoV2 } from './projection.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
  type DevicesStatementName,
} from './repository.js'

/** Minimal liveness view the devices domain needs from the transport registry. */
export interface DeviceLiveConnection {
  readonly lastSeenAt: string
}

/**
 * The slice of `TransportService` this domain depends on.
 *
 * Declared structurally (rather than importing the class) so tests can supply a
 * fake and so the dependency stays at the documented devices←transport edge.
 */
export interface DeviceTransport {
  onDeviceSeen(listener: (event: DeviceEvent) => void): () => void
  getDevice(deviceId: string): DeviceLiveConnection | undefined
}

/** Secure-gateway admission control, declared structurally (transport owns it). */
export interface DeviceAdmissionSink {
  setAdmissionProvider(provider: AdmissionProvider | undefined): void
  notifyApproved(deviceId: string): boolean
  notifyRevoked(deviceId: string, reasonCode?: string): boolean
  getConnectionPhase?(deviceId: string): string
}

/**
 * The volatile slice of the secure gateway this domain needs for metrics.
 * Declared structurally so the devices plugin does not import transport's v2
 * gateway (the integration wires it in `apply`).
 */
export interface MetricsVolatileSource {
  onVolatile(
    type: 'device.metrics',
    handler: (envelope: EnvelopeV2, context: AuthenticatedMessageContext) => void,
  ): () => void
}

/** Read-API result: the latest sample plus a newest-last history window. */
export interface DeviceMetricsReadResult {
  readonly latest: MetricsSampleView | null
  readonly samples: MetricsSampleView[]
}

/** Authorized remote roots reported by the SSH probe (oracle-plan §2.7). */
export interface WorkspaceRoot {
  readonly rootId: string
  readonly path: string
}

export interface WorkspaceRootsView {
  readonly home: string | null
  readonly roots: WorkspaceRoot[]
}

/** Enrollment acceptance input (requestKey/hash computed by the API adapter). */
export interface EnrollInput {
  readonly requestKey: string
  readonly requestHash: string
  readonly sshTargetRef: string
  readonly name: string
  readonly toolchainManifestId: string
}

/**
 * Dynamic enrollment (public surface).
 *
 * With a password the target is registered in password mode and the secret is
 * encrypted before any durable write. Without one the target is registered in
 * key mode: control connects with its own SSH default identity (agent +
 * `~/.ssh/id_*`), so no credential row exists. The password never enters the
 * request hash, audit row or DTO.
 */
export interface EnrollDynamicInput {
  readonly requestKey: string
  readonly requestHash: string
  readonly host: string
  readonly port: number
  readonly username: string
  readonly password?: string
  readonly name: string
  readonly toolchainManifestId: string
}

export interface EnrollResult {
  readonly deviceId: DeviceId
  readonly enrollmentId: string
  readonly operationId: string
}

/** Credential rotation; the same requestKey replays the stored revision. */
export interface CredentialSetInput {
  readonly requestKey: string
  readonly requestHash: string
  readonly deviceId: string
  readonly password: string
}

export interface CredentialResult {
  readonly deviceId: DeviceId
  readonly revision: number
  readonly authMode: 'password'
}

export interface CredentialClearResult {
  readonly deviceId: DeviceId
  readonly cleared: boolean
}

export interface ApprovalInput {
  readonly requestKey: string
  readonly deviceId: string
  readonly expectedRevision: number
  readonly expectedFingerprint: string
  readonly reason?: string
}

export interface RejectInput {
  readonly requestKey: string
  readonly deviceId: string
  readonly expectedRevision: number
  readonly reason: string
}

export interface RevokeInput {
  readonly requestKey: string
  readonly deviceId: string
  readonly expectedRevision: number
  readonly reason: string
}

export interface DeviceServiceOptions extends Config {
  readonly store: StoreService
  readonly transport: DeviceTransport
  /** Volatile metrics source (`ControlTransportServer.onVolatile` in production). */
  readonly metricsSource?: MetricsVolatileSource
  /** Secure gateway admission control; absent means no v2 gate is mounted. */
  readonly admission?: DeviceAdmissionSink
  /** OTA lifecycle port (real implementation: transport `/maintenance`). */
  readonly ota?: OtaLifecyclePort
  /** Published release capability lookup for upgrade/rollback validation. */
  readonly releaseCatalog?: OtaReleaseCatalogPort
  /** Mutable device identity generation source (defaults to the last operation). */
  readonly identityGeneration?: (deviceId: string) => number | undefined
  /** Control PKI used for rotation certificates; absent disables identity ops. */
  readonly identityPki?: import('../transport/index.js').ControlPki
  /** Ring/budget/freshness overrides; tests inject a fake clock here. */
  readonly metrics?: MetricsRegistryOptions
  /** Managed-tmux count for uninstall purge; WP10 wires the real query. */
  readonly managedSessionCount?: (deviceId: string) => number
  /** Live purge reference snapshot; `undefined` means unverifiable and blocks. */
  readonly managedReferences?: (
    deviceId: string,
  ) => import('./deployment.js').PurgeReferenceFacts | undefined
  /** Device certificate expiry source (defaults to the enrollment `not_after`). */
  readonly certificateNotAfter?: (deviceId: string) => string | undefined
  /** True only when the `/node` broker of `targetDigest` is active. */
  readonly brokerActive?: (deviceId: string, targetDigest: string) => boolean
  /** Run one SSH-verified recovery pass when the plugin starts (control restart). */
  readonly recoverPendingOnStart?: boolean
  /** Tests may disable background deployment execution. */
  readonly autoExecuteDeployments?: boolean
  /** Controlled warning sink for background deployment execution failures. */
  readonly warn?: (message: string, detail?: Record<string, unknown>) => void
  /** Milliseconds clock; injectable so audit windows and online state are deterministic. */
  readonly now?: () => number
  /** AES key path override (`<pki>/device-cred.key` by default). */
  readonly credentialKeyPath?: string
  /** Test seam: pre-built cipher (temp key path). */
  readonly credentialCipher?: DeviceCredentialCipher
  /** Self-managed known_hosts for password targets. */
  readonly deviceKnownHostsFile?: string
}

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

const TERMINAL_APPROVAL_STATES: readonly DeviceApprovalState[] = ['rejected', 'revoked']

function readString(value: SqlValue | undefined): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function parseCapabilities(raw: SqlValue | undefined): Record<string, unknown> {
  if (typeof raw !== 'string') return {}
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {}
  } catch {
    return {}
  }
}

function parseStringArray(raw: unknown): string[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed)
      ? parsed.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)
      : []
  } catch {
    return []
  }
}

function approvalStateOf(value: unknown): DeviceApprovalState {
  if (value === 'pending' || value === 'approved' || value === 'rejected' || value === 'revoked') {
    return value
  }
  return 'pending'
}

function newEnrollmentId(): string {
  return `enr_${randomUUID().replaceAll('-', '')}`
}

function newWorkspaceId(): string {
  return `ws_${randomUUID().replaceAll('-', '')}`
}

/** SQLite reports slot races as a UNIQUE constraint failure. */
function isUniqueViolation(error: unknown): boolean {
  return (
    error instanceof Error &&
    error.message.includes('UNIQUE constraint failed')
  )
}

export class DeviceService {
  readonly store: StoreService
  readonly config: ResolvedDevicesConfig
  /** Volatile metrics history; never persisted (oracle-plan §2.6). */
  readonly metrics: MetricsRegistry
  /** Deployment operation orchestration (SSH adapter stays in transport). */
  readonly deployments: DeploymentService
  /** Identity generations/rotation/confirmation (§7.5); absent without PKI. */
  readonly identity: DeviceIdentityService | undefined

  readonly #transport: DeviceTransport
  readonly #ota: OtaLifecyclePort
  readonly #warn: (message: string, detail?: Record<string, unknown>) => void
  readonly #metricsSource: MetricsVolatileSource | undefined
  readonly #admission: DeviceAdmissionSink | undefined
  readonly #repo: DevicesRepository
  readonly #now: () => number
  readonly #recoverPendingOnStart: boolean
  readonly #credentialCipher: DeviceCredentialCipher
  /** Self-managed known_hosts; the adapter isolates every password target to it. */
  readonly deviceKnownHostsFile: string
  /** Last aggregated `device.seen` audit per device (monotonic milliseconds). */
  readonly #lastAuditAt = new Map<DeviceId, number>()
  #unsubscribe: (() => void) | undefined
  #deployTimer: ReturnType<typeof setInterval> | undefined
  #detachMetrics: (() => void) | undefined
  #detachOta: (() => void) | undefined

  constructor(options: DeviceServiceOptions) {
    this.store = options.store
    this.config = resolveDevicesConfig(options)
    this.#transport = options.transport
    this.#ota = options.ota ?? unavailableOtaLifecyclePort()
    this.#warn = options.warn ?? (() => {})
    this.#metricsSource = options.metricsSource
    this.#admission = options.admission
    this.#now = options.now ?? Date.now
    this.#recoverPendingOnStart = options.recoverPendingOnStart === true
    const pkiDir = options.sshPkiDir ?? join(options.store.home, 'pki')
    this.#credentialCipher =
      options.credentialCipher ??
      new DeviceCredentialCipher({
        keyPath:
          options.credentialKeyPath ?? defaultCredentialKeyPath(pkiDir),
      })
    this.deviceKnownHostsFile =
      options.deviceKnownHostsFile ?? join(pkiDir, 'device-hostkeys')
    this.metrics = new MetricsRegistry(options.metrics)
    this.#repo = options.store.registerRepository(DEVICES_REPOSITORY, {
      migrations: DEVICES_MIGRATIONS,
      statements: DEVICES_STATEMENTS,
    })
    this.identity =
      options.identityPki === undefined
        ? undefined
        : new DeviceIdentityService({
            store: options.store,
            devices: this.#repo,
            gateways: openGatewaysRepository(options.store),
            pki: options.identityPki,
            ...(options.now === undefined ? {} : { now: options.now }),
          })
    this.deployments = new DeploymentService({
      store: options.store,
      repo: this.#repo,
      ota: this.#ota,
      ...(options.releaseCatalog === undefined
        ? {}
        : { releaseCatalog: options.releaseCatalog }),
      ...(options.identityGeneration === undefined && this.identity === undefined
        ? {}
        : {
            identityGeneration:
              options.identityGeneration ??
              ((deviceId: string) => this.identity?.currentGeneration(deviceId)),
          }),
      now: this.#now,
      ...(options.managedSessionCount === undefined
        ? {}
        : { managedSessionCount: options.managedSessionCount }),
      ...(options.managedReferences === undefined
        ? {}
        : { managedReferences: options.managedReferences }),
      ...(options.certificateNotAfter === undefined
        ? {}
        : { certificateNotAfter: options.certificateNotAfter }),
      ...(options.brokerActive === undefined
        ? {}
        : { brokerActive: options.brokerActive }),
      ...(options.autoExecuteDeployments === undefined
        ? {}
        : { autoExecute: options.autoExecuteDeployments }),
      ...(options.warn === undefined ? {} : { warn: options.warn }),
    })
    this.registerSelf()
  }

  /** Subscribe to transport sightings, metrics and install the admission provider. */
  start(): void {
    this.#admission?.setAdmissionProvider({ getAdmission: (deviceId) => this.getAdmission(deviceId) })
    this.#detachOta ??= this.#ota.observeEvents((message) => {
      try {
        this.deployments.handleOtaMessage(message)
      } catch (error) {
        // A contradictory durable message is logged by identity only; the
        // operation record stays intact for reconciliation.
        this.#warn('[starhive-devices] OTA message could not be projected', {
          type: message.type,
          code: error instanceof DeviceError ? error.code : 'OTA_PROJECTION_FAILED',
        })
      }
    })
    if (this.#recoverPendingOnStart) {
      // Metadata-only reconciliation; no SSH probe and no command replay.
      void this.deployments.recoverPending().catch(() => {
        // Recovery is best effort at startup; the records stay active and a
        // later ready handshake (or the next process start) re-examines them.
      })
    }
    this.#deployTimer ??= setInterval(() => {
      void this.deployments.settleAwaitingConnections().catch(() => {
        // Connection detection is best effort; the record stays awaiting.
      })
    }, 1_000)
    this.#deployTimer.unref?.()
    if (this.#unsubscribe !== undefined) return
    this.#unsubscribe = this.#transport.onDeviceSeen((event) => this.#handleEvent(event))
    this.#detachMetrics ??= this.#metricsSource?.onVolatile('device.metrics', (envelope, context) => {
      this.#handleMetrics(envelope, context)
    })
  }

  /** Unsubscribe and revoke admission (the gateway then fails closed). */
  stop(): void {
    this.#admission?.setAdmissionProvider(undefined)
    this.#unsubscribe?.()
    this.#unsubscribe = undefined
    if (this.#deployTimer !== undefined) {
      clearInterval(this.#deployTimer)
      this.#deployTimer = undefined
    }
    this.#detachMetrics?.()
    this.#detachMetrics = undefined
    this.#detachOta?.()
    this.#detachOta = undefined
  }

  /**
   * Idempotently upsert the control host's own device row.
   *
   * Runs at construction (plugin `apply`) and may be called again; restarting
   * the process updates capabilities without duplicating the row. Self
   * registration never grants approval: a pending enrollment is all it records.
   */
  registerSelf(): void {
    const id = this.config.selfDeviceId
    if (id === undefined) return

    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    this.store.withTx(() => {
      const existing = this.#repo.get('get_device', id)
      const capabilities = {
        ...parseCapabilities(existing?.capabilities_json),
        ...this.config.capabilities,
      }
      this.#repo.run(
        'upsert_self',
        id,
        this.config.selfName,
        JSON.stringify(capabilities),
        readString(existing?.created_at) ?? at,
        at,
      )
      this.#ensureEnrollment(id, 'self', at)
      if (existing === undefined) {
        this.store.audit(`device:${id}`, 'device.self.register', `device:${id}`, {
          name: this.config.selfName,
          capabilities,
        })
      }
    })
  }

  /** All known devices, with `online` derived at read time (v1 projection). */
  list(): DeviceDto[] {
    const nowMs = this.#now()
    return this.#repo.all('list_devices').map((row) => {
      const id = readString(row.id) ?? ''
      return this.#toDto(row, this.#isOnline(id, nowMs))
    })
  }

  /** One device DTO (v1), or `undefined` when the id was never seen. */
  get(deviceId: string): DeviceDto | undefined {
    const row = this.#repo.get('get_device', deviceId)
    if (row === undefined) return undefined
    return this.#toDto(row, this.#isOnline(deviceId, this.#now()))
  }

  // -------------------------------------------------------------------------
  // v2 projection
  // -------------------------------------------------------------------------

  /** v2 list: approved devices by default; `includePending` shows the rest. */
  listV2(includePending = false): DeviceDtoV2[] {
    const nowMs = this.#now()
    return this.#repo
      .all('list_devices')
      .map((row) => this.#toDtoV2(row, nowMs))
      .filter((device) => includePending || device.approval.state === 'approved')
  }

  /** One v2 DTO, or `undefined` when the device was never seen. */
  getV2(deviceId: string): DeviceDtoV2 | undefined {
    const row = this.#repo.get('get_device', deviceId)
    if (row === undefined) return undefined
    return this.#toDtoV2(row, this.#now())
  }

  // -------------------------------------------------------------------------
  // approval state machine
  // -------------------------------------------------------------------------

  /**
   * Register a new device/enrollment and accept its `install` operation.
   *
   * Idempotent on `(requestKey, requestHash)`: a replay returns the original
   * ids; the same key with a different hash is an operation conflict.
   */
  enroll(input: EnrollInput): EnrollResult {
    const existing = this.#repo.get('get_operation_by_key', input.requestKey)
    if (existing !== undefined) {
      if (readString(existing.request_hash) !== input.requestHash) {
        throw new DeviceError(
          'OPERATION_CONFLICT',
          'requestKey was already used with a different request hash',
          { requestKey: input.requestKey, operationId: readString(existing.id) },
        )
      }
      const deviceId = readString(existing.device_id)
      const enrollmentId = readString(existing.enrollment_id)
      const operationId = readString(existing.id)
      if (deviceId !== undefined && enrollmentId !== undefined && operationId !== undefined) {
        return { deviceId: deviceId as DeviceId, enrollmentId, operationId }
      }
      throw new DeviceError('OPERATION_CONFLICT', 'enrollment replay is missing its identity', {
        requestKey: input.requestKey,
      })
    }

    const target = this.config.sshTargets.find((entry) => entry.ref === input.sshTargetRef)
    if (target === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested SSH target is not in the deployment allowlist',
        { sshTargetRef: input.sshTargetRef },
      )
    }

    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    const deviceId = newDeviceId()
    const enrollmentId = newEnrollmentId()

    this.store.withTx(() => {
      this.#repo.run('insert_device', deviceId, input.name, JSON.stringify({}), at, at)
      this.#repo.run(
        'insert_enrollment',
        enrollmentId,
        deviceId,
        1,
        'pending',
        'enroll',
        input.sshTargetRef,
        input.toolchainManifestId,
        null,
        null,
        null,
        null,
        JSON.stringify([]),
        at,
        at,
        at,
      )
      this.store.audit(`device:${deviceId}`, 'device.enroll', `enrollment:${enrollmentId}`, {
        requestKey: input.requestKey,
        requestHash: input.requestHash,
        sshTargetRef: input.sshTargetRef,
        toolchainManifestId: input.toolchainManifestId,
      })
    })

    const accepted = this.deployments.accept({
      deviceId,
      kind: 'install',
      requestKey: input.requestKey,
      requestHash: input.requestHash,
      sshTargetRef: input.sshTargetRef,
      toolchainManifestId: input.toolchainManifestId,
    })
    return { deviceId, enrollmentId, operationId: accepted.operation.id }
  }

  /**
   * Public dynamic registration (host/port/username[/password]).
   *
   * The normalized `(host, port, username)` slot is claimed atomically by a
   * UNIQUE constraint. A replay of the same requestKey returns the original
   * device/operation; a *different* key hitting an occupied slot is
   * `TARGET_ALREADY_REGISTERED`. A password is encrypted before the
   * transaction; its absence registers a key-mode target with no credential
   * row. The password never appears in audit/hash/DTO.
   */
  enrollDynamic(input: EnrollDynamicInput): EnrollResult {
    const replay = this.#replayEnrollment(input.requestKey, input.requestHash)
    if (replay !== undefined) return replay

    const host = normalizeSshHost(input.host)
    const slot = this.#repo.get('find_target_slot', host, input.port, input.username)
    if (slot !== undefined) {
      throw new DeviceError(
        'TARGET_ALREADY_REGISTERED',
        'this SSH target slot is already registered to another device',
        { deviceId: readString(slot.device_id) },
      )
    }

    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    const deviceId = newDeviceId()
    const enrollmentId = newEnrollmentId()
    const targetRef = `dynamic:${deviceId}`
    const authMode = input.password === undefined || input.password.length === 0 ? 'key' : 'password'
    const encrypted =
      authMode === 'password'
        ? this.#credentialCipher.encrypt(deviceId, input.password ?? '')
        : undefined

    this.store.withTx(() => {
      this.#repo.run('insert_device', deviceId, input.name, JSON.stringify({}), at, at)
      try {
        this.#repo.run(
          'insert_target',
          deviceId,
          host,
          input.port,
          input.username,
          authMode,
          targetRef,
          at,
          at,
        )
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new DeviceError(
            'TARGET_ALREADY_REGISTERED',
            'this SSH target slot was claimed concurrently by another registration',
            { host, port: input.port, username: input.username },
          )
        }
        throw error
      }
      this.#repo.run(
        'insert_enrollment',
        enrollmentId,
        deviceId,
        1,
        'pending',
        'enroll',
        targetRef,
        input.toolchainManifestId,
        null,
        null,
        null,
        null,
        JSON.stringify([]),
        at,
        at,
        at,
      )
      if (encrypted !== undefined) {
        this.#storeCredential(
          deviceId,
          encrypted,
          1,
          input.requestKey,
          input.requestHash,
          at,
          true,
        )
      }
      this.store.audit(`device:${deviceId}`, 'device.enroll', `enrollment:${enrollmentId}`, {
        requestKey: input.requestKey,
        requestHash: input.requestHash,
        host,
        port: input.port,
        username: input.username,
        authMode,
        toolchainManifestId: input.toolchainManifestId,
      })
    })

    const accepted = this.deployments.accept({
      deviceId,
      kind: 'install',
      requestKey: input.requestKey,
      requestHash: input.requestHash,
      sshTargetRef: targetRef,
      toolchainManifestId: input.toolchainManifestId,
    })
    return { deviceId, enrollmentId, operationId: accepted.operation.id }
  }

  /** Idempotent replay of a previously accepted enrollment request. */
  #replayEnrollment(requestKey: string, requestHash: string): EnrollResult | undefined {
    const existing = this.#repo.get('get_operation_by_key', requestKey)
    if (existing === undefined) return undefined
    if (readString(existing.request_hash) !== requestHash) {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'requestKey was already used with a different request hash',
        { requestKey, operationId: readString(existing.id) },
      )
    }
    const deviceId = readString(existing.device_id)
    const enrollmentId = readString(existing.enrollment_id)
    const operationId = readString(existing.id)
    if (deviceId !== undefined && enrollmentId !== undefined && operationId !== undefined) {
      return { deviceId: deviceId as DeviceId, enrollmentId, operationId }
    }
    throw new DeviceError('OPERATION_CONFLICT', 'enrollment replay is missing its identity', {
      requestKey,
    })
  }

  // -------------------------------------------------------------------------
  // SSH credentials / target resolution
  // -------------------------------------------------------------------------

  /**
   * Rotate or first-store a password for an existing password-mode device.
   *
   * Same requestKey + hash is an idempotent replay (no revision bump); a new
   * key increments the revision. The plaintext is encrypted before `withTx`.
   */
  setCredential(input: CredentialSetInput): CredentialResult {
    const targetRow = this.#repo.get('get_target', input.deviceId)
    if (targetRow === undefined) {
      if (this.#repo.get('get_device', input.deviceId) === undefined) {
        throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      throw new DeviceError(
        'CREDENTIAL_NOT_APPLICABLE',
        'this device uses key authentication and has no password slot',
        { deviceId: input.deviceId },
      )
    }
    if (String(targetRow.auth_mode) !== 'password') {
      throw new DeviceError(
        'CREDENTIAL_NOT_APPLICABLE',
        'this device uses key authentication and has no password slot',
        { deviceId: input.deviceId },
      )
    }

    const existing = this.#repo.get('get_credential', input.deviceId)
    if (existing !== undefined) {
      const lastKey = readString(existing.last_request_key)
      if (lastKey === input.requestKey) {
        if (readString(existing.last_request_hash) !== input.requestHash) {
          throw new DeviceError(
            'OPERATION_CONFLICT',
            'requestKey was already used with a different request hash',
            { requestKey: input.requestKey },
          )
        }
        return {
          deviceId: input.deviceId as DeviceId,
          revision: Number(existing.revision),
          authMode: 'password',
        }
      }
    }

    const revision = existing === undefined ? 1 : Number(existing.revision) + 1
    const encryption = this.#credentialCipher.encrypt(input.deviceId, input.password)
    const at = this.#at()
    this.store.withTx(() => {
      this.#storeCredential(
        input.deviceId,
        encryption,
        revision,
        input.requestKey,
        input.requestHash,
        at,
        existing === undefined,
      )
      this.store.audit(`device:${input.deviceId}`, 'device.credentials.set', `device:${input.deviceId}`, {
        revision,
        authMode: 'password',
      })
    })
    return { deviceId: input.deviceId as DeviceId, revision, authMode: 'password' }
  }

  /** Remove the stored password; active deployments refuse with OPERATION_BUSY. */
  clearCredential(deviceId: string): CredentialClearResult {
    const device = this.#repo.get('get_device', deviceId)
    if (device === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', { deviceId })
    }
    const target = this.#repo.get('get_target', deviceId)
    if (target === undefined || String(target.auth_mode) !== 'password') {
      throw new DeviceError(
        'CREDENTIAL_NOT_APPLICABLE',
        'this device uses key authentication and has no stored password',
        { deviceId },
      )
    }
    const cleared = this.store.withTx(() => {
      const active = this.#repo.get('find_active_operation', deviceId)
      if (active !== undefined) {
        throw new DeviceError(
          'OPERATION_BUSY',
          'a deployment is still running for this device; retry after it settles',
          { deviceId, operationId: readString(active.id), state: readString(active.state) },
        )
      }
      const existing = this.#repo.get('get_credential', deviceId)
      if (existing === undefined) return false
      this.#repo.run('delete_credential', deviceId)
      this.store.audit(`device:${deviceId}`, 'device.credentials.clear', `device:${deviceId}`, {
        revision: Number(existing.revision),
      })
      return true
    })
    return { deviceId: deviceId as DeviceId, cleared }
  }

  #storeCredential(
    deviceId: string,
    encrypted: EncryptedCredential,
    revision: number,
    requestKey: string,
    requestHash: string,
    at: string,
    insert: boolean,
  ): void {
    if (insert) {
      this.#repo.run(
        'insert_credential',
        deviceId,
        encrypted.nonce,
        encrypted.ciphertext,
        encrypted.tag,
        encrypted.algorithm,
        revision,
        requestKey,
        requestHash,
        at,
        at,
      )
      return
    }
    this.#repo.run(
      'update_credential',
      encrypted.nonce,
      encrypted.ciphertext,
      encrypted.tag,
      encrypted.algorithm,
      revision,
      requestKey,
      requestHash,
      at,
      deviceId,
    )
  }

  /**
   * The adapter's shared resolver for `run` and `recover`.
   *
   * A password-mode target with no stored credential returns
   * `CREDENTIAL_REQUIRED`; it never falls back to key authentication. `recover`
   * goes through the same path, so a restart cannot silently downgrade auth.
   */
  resolveSshDeploymentTarget(request: SshBootstrapRequest): SshTargetResolution {
    const ref = request.sshTargetRef
    if (ref === undefined) {
      return {
        error: {
          code: 'SSH_TARGET_UNKNOWN',
          message: 'the operation has no SSH target reference',
          retryable: false,
        },
      }
    }
    if (ref.startsWith('dynamic:')) {
      const deviceId = ref.slice('dynamic:'.length)
      const target = this.#repo.get('get_target', deviceId)
      if (target === undefined) {
        return {
          error: {
            code: 'SSH_TARGET_UNKNOWN',
            message: 'the dynamic SSH target is no longer registered',
            retryable: false,
          },
        }
      }
      const authMode = String(target.auth_mode) === 'password' ? 'password' : 'key'
      const fingerprint = readString(target.host_key_fingerprint)
      const base: SshDeployTarget = {
        ref,
        name: readString(this.#repo.get('get_device', deviceId)?.name) ?? deviceId,
        host: String(target.host),
        user: String(target.username),
        port: Number(target.port),
        authMode,
        // Dynamic targets own their known_hosts (TOFU) for both auth modes;
        // key mode must not fall back to the interactive user's SSH config.
        managedKnownHosts: true,
        knownHostsFile: this.deviceKnownHostsFile,
        ...(fingerprint === undefined ? {} : { hostKeyFingerprint: fingerprint }),
      }
      if (authMode !== 'password') return { target: base }
      const credential = this.#repo.get('get_credential', deviceId)
      if (credential === undefined) {
        return {
          error: {
            code: 'CREDENTIAL_REQUIRED',
            message: 'no SSH password is stored for this device; set it before retrying',
            retryable: false,
          },
        }
      }
      try {
        const password = this.#credentialCipher.decrypt(deviceId, {
          nonce: String(credential.nonce),
          ciphertext: String(credential.ciphertext),
          tag: String(credential.tag),
          algorithm: String(credential.algorithm),
        })
        return { target: { ...base, password } }
      } catch (error) {
        const code =
          error instanceof DeviceCredentialError && error.code === 'CREDENTIAL_KEY_UNAVAILABLE'
            ? 'CREDENTIAL_KEY_UNAVAILABLE'
            : 'CREDENTIAL_CORRUPT'
        return {
          error: {
            code,
            message:
              code === 'CREDENTIAL_KEY_UNAVAILABLE'
                ? 'the device credential key is missing or corrupt; passwords cannot be decrypted'
                : 'the stored password failed authentication',
            retryable: false,
          },
        }
      }
    }

    const configured = this.config.sshTargets.find((entry) => entry.ref === ref)
    if (configured === undefined) {
      return {
        error: {
          code: 'SSH_TARGET_UNKNOWN',
          message: 'the SSH target is not in the deployment allow-list',
          retryable: false,
        },
      }
    }
    return {
      target: {
        ref: configured.ref,
        name: configured.name,
        host: configured.host,
        user: configured.user,
        port: configured.port,
        authMode: 'key',
        ...(configured.hostKeyFingerprint === undefined
          ? {}
          : { hostKeyFingerprint: configured.hostKeyFingerprint }),
        ...(this.config.sshIdentityFile === undefined
          ? {}
          : { identityFile: this.config.sshIdentityFile }),
        ...(this.config.sshKnownHostsFile === undefined
          ? {}
          : { knownHostsFile: this.config.sshKnownHostsFile }),
      },
    }
  }

  /** Persist the TOFU fingerprint only after a real handshake verified it. */
  recordHostKeyVerified(facts: {
    readonly ref: string
    readonly fingerprint: string
  }): void {
    if (!facts.ref.startsWith('dynamic:')) return
    const deviceId = facts.ref.slice('dynamic:'.length)
    if (this.#repo.get('get_target', deviceId) === undefined) return
    this.store.withTx(() => {
      this.#repo.run(
        'set_target_host_key',
        facts.fingerprint,
        1,
        this.#at(),
        deviceId,
      )
    })
  }
  approve(input: ApprovalInput): DeviceDtoV2 {
    this.store.withTx(() => {
      const row = this.#requiredEnrollment(input.deviceId)
      this.#assertExpected(row, input.expectedRevision, input.expectedFingerprint)
      const state = approvalStateOf(row.state)
      if (state !== 'pending') {
        throw new DeviceError(
          'INVALID_APPROVAL_TRANSITION',
          `device approval is ${state}; only pending can be approved`,
          { deviceId: input.deviceId, state },
        )
      }
      const revision = Number(row.revision) + 1
      this.#repo.run(
        'update_enrollment_state',
        'approved',
        revision,
        this.#at(),
        null,
        this.#at(),
        readString(row.enrollment_id) ?? '',
      )
      this.store.audit(`device:${input.deviceId}`, 'device.approve', `enrollment:${row.enrollment_id}`, {
        requestKey: input.requestKey,
        revision,
        spkiSha256: readString(row.spki_sha256) ?? null,
      })
    })
    // The issued initial generation becomes `current` exactly when the
    // enrollment is approved; a pending device never has a current identity.
    this.identity?.promoteInitial(input.deviceId)
    this.#admission?.notifyApproved(input.deviceId)
    return this.#requireV2(input.deviceId)
  }

  /** `pending → rejected`; rejected enrollments never revive. */
  reject(input: RejectInput): DeviceDtoV2 {
    this.store.withTx(() => {
      const row = this.#requiredEnrollment(input.deviceId)
      this.#assertRevision(row, input.expectedRevision)
      const state = approvalStateOf(row.state)
      if (state !== 'pending') {
        throw new DeviceError(
          'INVALID_APPROVAL_TRANSITION',
          `device approval is ${state}; only pending can be rejected`,
          { deviceId: input.deviceId, state },
        )
      }
      this.#repo.run(
        'update_enrollment_state',
        'rejected',
        Number(row.revision) + 1,
        this.#at(),
        input.reason,
        this.#at(),
        readString(row.enrollment_id) ?? '',
      )
      this.store.audit(`device:${input.deviceId}`, 'device.reject', `enrollment:${row.enrollment_id}`, {
        requestKey: input.requestKey,
        reason: input.reason,
      })
    })
    this.#admission?.notifyRevoked(input.deviceId, 'rejected')
    this.clearMetrics(input.deviceId)
    return this.#requireV2(input.deviceId)
  }

  /** `approved → revoked`; closes the live entry and clears volatile metrics. */
  revoke(input: RevokeInput): DeviceDtoV2 {
    this.store.withTx(() => {
      const row = this.#requiredEnrollment(input.deviceId)
      this.#assertRevision(row, input.expectedRevision)
      const state = approvalStateOf(row.state)
      if (state !== 'approved') {
        throw new DeviceError(
          'INVALID_APPROVAL_TRANSITION',
          `device approval is ${state}; only approved can be revoked`,
          { deviceId: input.deviceId, state },
        )
      }
      this.#repo.run(
        'update_enrollment_state',
        'revoked',
        Number(row.revision) + 1,
        this.#at(),
        input.reason,
        this.#at(),
        readString(row.enrollment_id) ?? '',
      )
      this.store.audit(`device:${input.deviceId}`, 'device.revoke', `enrollment:${row.enrollment_id}`, {
        requestKey: input.requestKey,
        reason: input.reason,
      })
    })
    this.#admission?.notifyRevoked(input.deviceId, 'revoked')
    this.clearMetrics(input.deviceId)
    return this.#requireV2(input.deviceId)
  }

  /**
   * Read-only admission fact for the secure gateway. Never throws: a broken
   * store or an unknown device must fail closed (undefined).
   */
  getAdmission(deviceId: string): AdmissionDecision | undefined {
    try {
      const row = this.#repo.get('find_latest_enrollment', deviceId)
      if (row === undefined) return undefined
      const enrollmentId = readString(row.enrollment_id)
      if (enrollmentId === undefined) return undefined
      const spki = readString(row.spki_sha256)
      const serial = readString(row.serial)
      const alternates = this.identity?.retiredOverlaps(deviceId) ?? []
      const resultOnlyOperationId = readString(row.result_only_operation_id)
      const resultOnlyExpiresAt = readString(row.result_only_expires_at)
      const businessClosedAt = readString(row.business_closed_at)
      return {
        deviceId,
        enrollmentId,
        approvalRevision: Number(row.revision),
        approvalState: approvalStateOf(row.state),
        ...(spki === undefined ? {} : { spkiSha256: spki }),
        ...(serial === undefined ? {} : { serial }),
        ...(alternates.length === 0 ? {} : { alternateSpki: alternates }),
        ...(resultOnlyOperationId === undefined || resultOnlyExpiresAt === undefined
          ? {}
          : { resultOnly: { operationId: resultOnlyOperationId, expiresAt: resultOnlyExpiresAt } }),
        ...(businessClosedAt === undefined ? {} : { businessClosedAt }),
      }
    } catch {
      return undefined
    }
  }

  // -------------------------------------------------------------------------
  // tools / workspaces
  // -------------------------------------------------------------------------

  /** Last reported install/auth/connectivity facts (never invented). */
  listTools(deviceId: string): ToolStatus[] {
    return this.#repo.all('list_tools', deviceId).map((row) => {
      const version = readString(row.version)
      const checkedAt = readString(row.checked_at)
      return toolStatusSchema.parse({
        kind: String(row.kind),
        ...(version === undefined ? {} : { version }),
        installed: Number(row.installed) === 1,
        authState: String(row.auth_state),
        modelConnectivity: String(row.model_connectivity),
        ...(checkedAt === undefined ? {} : { checkedAt }),
      })
    })
  }

  /** Authorized remote roots from the latest enrollment (WP05 probes them). */
  getWorkspaceRoots(deviceId: string): WorkspaceRootsView {
    const row = this.#requiredEnrollment(deviceId)
    const home = readString(row.remote_home) ?? null
    const roots = parseStringArray(row.allowed_roots_json)
    return {
      home,
      roots: roots.map((path, index) => ({ rootId: `root-${index}`, path })),
    }
  }

  /** Recent registered workspaces, newest first, at most five. */
  listWorkspaces(deviceId: string): WorkspaceDto[] {
    return this.#repo.all('list_workspaces', deviceId, 5).map((row) => ({
      id: String(row.id),
      deviceId: String(row.device_id) as DeviceId,
      canonicalPath: String(row.canonical_path),
      displayPath: String(row.display_path),
      rootId: String(row.root_id),
      fsIdentity: { dev: String(row.fs_dev), ino: String(row.fs_ino) },
      lastUsedAt: String(row.last_used_at),
    }))
  }

  /**
   * Persist one workspace selection (WP07 resolves the path remotely first).
   * Exposed for the workspace integration and tests; the API keeps
   * `workspaces/select` a structured placeholder until WP07 lands.
   */
  recordWorkspace(input: {
    deviceId: string
    canonicalPath: string
    displayPath: string
    rootId: string
    fsIdentity: { dev: string; ino: string }
  }): WorkspaceDto {
    const at = this.#at()
    this.store.withTx(() => {
      const existing = this.#repo.get(
        'get_workspace_by_path',
        input.deviceId,
        input.canonicalPath,
      )
      const id = existing === undefined ? newWorkspaceId() : String(existing.id)
      this.#repo.run(
        'upsert_workspace',
        id,
        input.deviceId,
        input.canonicalPath,
        input.displayPath,
        input.rootId,
        input.fsIdentity.dev,
        input.fsIdentity.ino,
        at,
      )
      this.store.audit(
        `device:${input.deviceId}`,
        'workspace.select',
        `workspace:${id}`,
        { canonicalPath: input.canonicalPath, rootId: input.rootId },
      )
    })
    return this.listWorkspaces(input.deviceId)[0] as WorkspaceDto
  }

  // -------------------------------------------------------------------------
  // volatile metrics projection
  // -------------------------------------------------------------------------

  /** Ingest one already-validated sample (transport handler / diagnostics). */
  ingestMetrics(payload: MetricsPayload, receivedAtMs?: number): boolean {
    return this.metrics.ingest(payload, receivedAtMs)
  }

  /** Metrics view for the v2 DTO: state follows derived online + receive age. */
  getMetricsView(deviceId: string): DeviceMetricsView {
    return this.metrics.view(deviceId, {
      online: this.#isOnline(deviceId, this.#now()),
    })
  }

  /** Read API payload: `{latest, samples}` with a newest-last window. */
  getMetrics(deviceId: string, limit?: number): DeviceMetricsReadResult {
    const view = this.getMetricsView(deviceId)
    const samples = this.metrics.history(deviceId, limit)
    return { latest: view.latest, samples }
  }

  /** Revocation/removal clears the in-memory history (no SQLite rows exist). */
  clearMetrics(deviceId: string): void {
    this.metrics.remove(deviceId)
  }

  // -------------------------------------------------------------------------
  // transport events
  // -------------------------------------------------------------------------

  #handleEvent(event: DeviceEvent): void {
    if (event.type === 'device.superseded') {
      this.#recordSuperseded(event)
      return
    }
    this.#recordSeen(event)
  }

  #handleMetrics(
    envelope: EnvelopeV2,
    context: AuthenticatedMessageContext,
  ): void {
    if (envelope.type !== 'device.metrics') return
    // The authenticated peer is authoritative. A sample that claims another
    // device or another boot is dropped before it reaches the metrics ring.
    if (envelope.payload.deviceId !== context.peerDeviceId) return
    if (envelope.payload.bootId !== context.bootId) return
    this.metrics.ingest(envelope.payload)
  }

  #recordSeen(event: DeviceSeenEvent): void {
    const nowMs = this.#now()
    const at = new Date(nowMs).toISOString()
    let audited = false

    this.store.withTx(() => {
      const existing = this.#repo.get('get_device', event.deviceId)
      const previous = parseCapabilities(existing?.capabilities_json)
      const capabilities = { ...previous, ...event.capabilities }
      const firstSighting = existing === undefined
      const capabilitiesChanged = JSON.stringify(previous) !== JSON.stringify(capabilities)

      this.#repo.run(
        'upsert_seen',
        event.deviceId,
        readString(existing?.name) ?? event.deviceId,
        JSON.stringify(capabilities),
        event.lastSeenAt,
        readString(existing?.created_at) ?? at,
        at,
      )
      // Observed v1 devices become pending enrollments; never auto-approved.
      this.#ensureEnrollment(event.deviceId, 'observed', at)

      const lastAudit = this.#lastAuditAt.get(event.deviceId)
      const windowElapsed =
        lastAudit === undefined || nowMs - lastAudit >= this.config.auditIntervalMs
      if (firstSighting || capabilitiesChanged || windowElapsed) {
        this.store.audit(`device:${event.deviceId}`, 'device.seen', `device:${event.deviceId}`, {
          connectionId: event.connectionId,
          lastSeenAt: event.lastSeenAt,
          firstSighting,
          capabilitiesChanged,
        })
        audited = true
      }
    })

    if (audited) this.#lastAuditAt.set(event.deviceId, nowMs)
  }

  #recordSuperseded(event: DeviceSupersededEvent): void {
    this.store.withTx(() => {
      this.store.audit(
        `device:${event.deviceId}`,
        'device.superseded',
        `device:${event.deviceId}`,
        {
          connectionId: event.connectionId,
          previousConnectionId: event.previousConnectionId,
          lastSeenAt: event.lastSeenAt,
        },
      )
    })
  }

  // -------------------------------------------------------------------------
  // approval helpers
  // -------------------------------------------------------------------------

  #ensureEnrollment(deviceId: string, origin: 'self' | 'observed', at: string): void {
    const existing = this.#repo.get('find_latest_enrollment', deviceId)
    if (existing !== undefined) return
    this.#repo.run(
      'insert_enrollment',
      newEnrollmentId(),
      deviceId,
      1,
      'pending',
      origin,
      null,
      null,
      null,
      null,
      null,
      null,
      JSON.stringify([]),
      at,
      at,
      at,
    )
  }

  #requiredEnrollment(deviceId: string): Row {
    const device = this.#repo.get('get_device', deviceId)
    if (device === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', { deviceId })
    }
    const row = this.#repo.get('find_latest_enrollment', deviceId)
    if (row === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId })
    }
    return row
  }

  #assertRevision(row: Row, expectedRevision: number): void {
    if (Number(row.revision) !== expectedRevision) {
      throw new DeviceError('REVISION_CONFLICT', 'approval revision does not match', {
        expectedRevision,
        actualRevision: Number(row.revision),
      })
    }
  }

  #assertExpected(row: Row, expectedRevision: number, expectedFingerprint: string): void {
    this.#assertRevision(row, expectedRevision)
    const spki = readString(row.spki_sha256)
    if (spki === undefined || spki !== expectedFingerprint.toLowerCase()) {
      throw new DeviceError(
        'IDENTITY_MISMATCH',
        'expectedFingerprint does not match the registered device identity',
        { deviceId: readString(row.device_id) },
      )
    }
  }

  #requireV2(deviceId: string): DeviceDtoV2 {
    const device = this.getV2(deviceId)
    if (device === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', { deviceId })
    }
    return device
  }

  // -------------------------------------------------------------------------
  // derived liveness / projections
  // -------------------------------------------------------------------------

  /**
   * Online = the transport registry still holds a connection for the device
   * *and* that connection has been seen inside the offline threshold
   * (default 3 × heartbeat interval).
   */
  #isOnline(deviceId: string, nowMs: number): boolean {
    const connection = this.#transport.getDevice(deviceId)
    if (connection === undefined) return false
    const seenMs = Date.parse(connection.lastSeenAt)
    if (!Number.isFinite(seenMs)) return false
    return nowMs - seenMs <= this.config.offlineThresholdMs
  }

  #toDto(row: Row, online: boolean): DeviceDto {
    const lastSeenAt = readString(row.last_seen_at)
    return deviceDtoSchema.parse({
      id: readString(row.id),
      name: readString(row.name),
      capabilities: parseCapabilities(row.capabilities_json),
      ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
      online,
    })
  }

  #toDtoV2(row: Row, nowMs: number): DeviceDtoV2 {
    const id = readString(row.id) ?? ''
    const enrollment = this.#repo.get('find_latest_enrollment', id)
    if (enrollment === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId: id })
    }
    const lastSeenAt = readString(row.last_seen_at)
    const state = approvalStateOf(enrollment.state)
    const revision = Number(enrollment.revision)
    const enrollmentId = readString(enrollment.enrollment_id) ?? ''
    const requestedAt = readString(enrollment.requested_at) ?? this.#at()
    const decidedAt = readString(enrollment.decided_at)
    const reason = readString(enrollment.reason)
    const approval: DeviceApproval = {
      state,
      revision,
      enrollmentId,
      requestedAt,
      ...(decidedAt === undefined ? {} : { decidedAt }),
      ...(reason === undefined ? {} : { reason }),
    }

    const spkiSha256 = readString(enrollment.spki_sha256)
    const serial = readString(enrollment.serial)
    const notAfter = readString(enrollment.not_after)
    const identity: DeviceIdentity = {
      ...(spkiSha256 === undefined ? {} : { spkiSha256 }),
      ...(serial === undefined ? {} : { serial }),
      ...(notAfter === undefined ? {} : { notAfter }),
      ...(spkiSha256 === undefined ? {} : { tlsVersion: 'TLSv1.3' as const }),
    }

    const connection = this.#connectionView(id)
    const online = this.#isOnline(id, nowMs)
    const dispatchable = state === 'approved' && connection.phase === 'active' && online

    const operation = this.deployments.latestForDevice(id)
    const ssh = this.#sshTargetView(id, enrollment)
    const deployment: DeviceDeployment =
      operation === undefined
        ? { state: 'queued' }
        : {
            operationId: operation.id,
            state: legacyDeploymentState(operation.state),
            ...(operation.releaseDigest === undefined
              ? {}
              : { releaseDigest: operation.releaseDigest }),
            ...(operation.rebootPersistent === undefined
              ? {}
              : { rebootPersistent: operation.rebootPersistent }),
          }

    return projectDeviceDtoV2(
      {
        id: id as DeviceId,
        name: readString(row.name) ?? id,
        capabilities: parseCapabilities(row.capabilities_json),
        ...(lastSeenAt === undefined ? {} : { lastSeenAt }),
        online,
        approval,
        identity,
        connection,
        dispatchable,
        deployment,
        tools: this.listTools(id),
        ...(ssh === undefined ? {} : { ssh }),
      },
      this.metrics.view(id, { online }),
    )
  }

  /** Public SSH facts; host key fingerprint is distinct from mTLS SPKI. */
  #sshTargetView(deviceId: string, enrollment: Row): DeviceSshTargetView | undefined {
    const target = this.#repo.get('get_target', deviceId)
    if (target !== undefined) {
      const fingerprint = readString(target.host_key_fingerprint)
      const credential = this.#repo.get('get_credential', deviceId)
      return {
        host: String(target.host),
        port: Number(target.port),
        username: String(target.username),
        authMode: String(target.auth_mode) === 'password' ? 'password' : 'key',
        hostKeyVerified: Number(target.host_key_verified) === 1,
        ...(fingerprint === undefined ? {} : { hostKeyFingerprint: fingerprint }),
        ...(credential === undefined
          ? {}
          : { credentialRevision: Number(credential.revision) }),
      }
    }
    const ref = readString(enrollment.ssh_target_ref)
    if (ref === undefined || ref.startsWith('dynamic:')) return undefined
    const configured = this.config.sshTargets.find((entry) => entry.ref === ref)
    if (configured === undefined) return undefined
    return {
      host: configured.host,
      port: configured.port,
      username: configured.user,
      authMode: 'key',
      hostKeyVerified: false,
      ...(configured.hostKeyFingerprint === undefined
        ? {}
        : { hostKeyFingerprint: configured.hostKeyFingerprint }),
    }
  }

  #connectionView(deviceId: string): DeviceConnection {
    const raw = this.#admission?.getConnectionPhase?.(deviceId) ?? 'disconnected'
    const phase: DeviceConnectionPhase =
      raw === 'active'
        ? 'active'
        : raw === 'admitted' || raw === 'ready'
          ? 'ready'
          : raw === 'quarantined' || raw === 'tls'
            ? 'quarantined'
            : 'disconnected'
    return { phase }
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Admission state names used by the transport gate (kept in sync). */
export function isTerminalApprovalState(state: DeviceApprovalState): boolean {
  return TERMINAL_APPROVAL_STATES.includes(state)
}

/** Operation id helper re-exported for the API adapter. */
export { newOperationId }

export type { DevicesStatementName }
