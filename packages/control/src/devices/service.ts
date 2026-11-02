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
import {
  deviceDtoSchema,
  newDeviceId,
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
  type EnvelopeV2,
  type MetricsPayload,
  type ToolStatus,
  type WorkspaceDto,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, SqlValue, StoreService } from '../core/store/index.js'
import { ClockUnsafeError, type ClockGuardPort } from '../core/store/index.js'
import type {
  AdmissionDecision,
  AdmissionProvider,
  AuthenticatedMessageContext,
  DeviceEvent,
  DeviceSeenEvent,
  DeviceSupersededEvent,
} from '../transport/index.js'
import { resolveDevicesConfig, type Config, type ResolvedDevicesConfig } from './config.js'
import { DeviceIdentityService } from './identity.js'
import { openGatewaysRepository } from '../gateways/instance.js'
import { DeploymentService, newOperationId, unavailableOtaLifecyclePort, type OtaLifecyclePort, type OtaReleaseCatalogPort } from './deployment.js'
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
  /** Admitted maintenance epoch; absent means the transport cannot report it. */
  getMaintenanceEpoch?(deviceId: string, enrollmentId: string): string | undefined
  /** Digest of the device's currently active `/node` broker, when connected. */
  getDeviceReleaseDigest?(deviceId: string): string | undefined
}

/** Secure-gateway admission control, declared structurally (transport owns it). */
export interface DeviceAdmissionSink {
  setAdmissionProvider(provider: AdmissionProvider | undefined): void
  notifyApproved(deviceId: string): boolean
  notifyRevoked(deviceId: string, reasonCode?: string): boolean
  /** Result-only/business-closed: close `/node`, narrow `/maintenance`. */
  notifyRestricted?(deviceId: string): boolean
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
  /** GW-P2 §1 non-retreating clock guard; production passes `store.clock`. */
  readonly clock?: ClockGuardPort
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
  readonly #clock: ClockGuardPort | undefined
  readonly #recoverPendingOnStart: boolean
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
    this.#clock = options.clock
    this.#recoverPendingOnStart = options.recoverPendingOnStart === true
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
            ...(options.clock === undefined ? {} : { clock: options.clock }),
          })
    this.deployments = new DeploymentService({
      store: options.store,
      repo: this.#repo,
      ota: this.#ota,
      ...(options.releaseCatalog === undefined
        ? {}
        : { releaseCatalog: options.releaseCatalog }),
      ...(options.transport.getDeviceReleaseDigest === undefined
        ? {}
        : {
            activeReleaseDigest: (deviceId: string) =>
              options.transport.getDeviceReleaseDigest?.(deviceId),
          }),
      ...(options.identityGeneration === undefined && this.identity === undefined
        ? {}
        : {
            identityGeneration:
              options.identityGeneration ??
              ((deviceId: string) => this.identity?.currentGeneration(deviceId)),
          }),
      now: this.#now,
      ...(options.clock === undefined ? {} : { clock: options.clock }),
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
      // Result-only commits are durable before transport is notified; the
      // gateway then closes `/node` and narrows `/maintenance` immediately.
      onBusinessRestricted: (deviceId: string) => {
        this.#admission?.notifyRestricted?.(deviceId)
      },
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

  approve(input: ApprovalInput): DeviceDtoV2 {
    this.#assertClock('devices.approve')
    try {
      this.store.withTx(() => {
        this.#assertClockStill('devices.approve')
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
    } finally {
      this.#settleClock('devices.approve')
    }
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
    // Metrics are only accepted from an `active` peer, so the first sample is
    // the earliest authenticated proof that a bootstrap install actually ran.
    const at = new Date(this.#now()).toISOString()
    this.store.withTx(() => {
      this.#settleBootstrapInstall(envelope.payload.deviceId, at)
    })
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
      // The register frame is the broker's own schema report. It is a durable
      // device fact used by OTA acceptance, so it must survive reconnects.
      if (
        event.stateVersion !== undefined &&
        Number.isSafeInteger(event.stateVersion) &&
        event.stateVersion >= 0
      ) {
        this.#repo.run('set_device_state_version', event.stateVersion, at, event.deviceId)
      }
      // Observed v1 devices become pending enrollments; never auto-approved.
      this.#ensureEnrollment(event.deviceId, 'observed', at)
      // Bootstrap installs create their `install` operation at claim time.
      // Settle it only once an approved device's `/node` broker is active;
      // otherwise the queued row would hold the mutation slot forever.
      this.#settleBootstrapInstall(event.deviceId, at)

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

  #settleBootstrapInstall(deviceId: string, at: string): void {
    const activeDigest = this.#transport.getDeviceReleaseDigest?.(deviceId)
    if (activeDigest === undefined) return
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    if (readString(enrollment?.state) !== 'approved') return
    const operation = this.#repo.get('latest_install_operation_for_device', deviceId)
    if (operation === undefined) return
    const operationId = readString(operation.id)
    if (operationId === undefined) return
    const state = readString(operation.state)
    if (state === 'succeeded' || state === 'failed' || state === 'awaiting_final_receipt') {
      return
    }
    this.#repo.run(
      'update_operation',
      'succeeded',
      'succeeded',
      activeDigest,
      null,
      '[]',
      null,
      at,
      operationId,
    )
    this.store.audit(
      `device:${deviceId}`,
      'deployment.succeeded',
      `operation:${operationId}`,
      {
        kind: 'bootstrap-install',
        state: 'succeeded',
        targetDigest: activeDigest,
        source: 'active-broker',
      },
    )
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
    const generation = this.identity?.currentGeneration(id)
    const identityGeneration =
      generation === undefined || generation <= 0 ? {} : { identityGeneration: generation }
    const maintenanceEpoch =
      typeof this.#transport.getMaintenanceEpoch === 'function'
        ? this.#transport.getMaintenanceEpoch(id, enrollmentId)
        : undefined
    const maintenanceReady =
      typeof this.#transport.getMaintenanceEpoch === 'function'
        ? { maintenanceReady: maintenanceEpoch !== undefined }
        : {}
    const deployment: DeviceDeployment =
      operation === undefined
        ? { state: 'queued' }
        : {
            operationId: operation.id,
            state: operation.state,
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
        ...identityGeneration,
        ...maintenanceReady,
      },
      this.metrics.view(id, { online }),
    )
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

  /** Persist the high-water mark and refuse new authorization while unsafe. */
  #assertClock(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new DeviceError('CLOCK_UNSAFE', error.message, {
          reason: error.reason,
          retryable: false,
        })
      }
      throw error
    }
  }

  /** Read-only re-check immediately before the approval transaction commits. */
  #assertClockStill(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertStillSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new DeviceError('CLOCK_UNSAFE', error.message, {
          reason: error.reason,
          retryable: false,
        })
      }
      throw error
    }
  }

  /** Close the approval authorization window after the transaction settled. */
  #settleClock(context: string): void {
    this.#clock?.settle(context)
  }
}

/** Admission state names used by the transport gate (kept in sync). */
export function isTerminalApprovalState(state: DeviceApprovalState): boolean {
  return TERMINAL_APPROVAL_STATES.includes(state)
}

/** Operation id helper re-exported for the API adapter. */
export { newOperationId }

export type { DevicesStatementName }
