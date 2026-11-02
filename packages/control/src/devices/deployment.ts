/**
 * OTA deployment operation orchestration (gateway-plan §7.1, §7.3, §7.7).
 *
 * The devices domain owns the durable operation record and the projection of
 * device-reported maintenance facts. The end-to-end `/maintenance` channel is
 * reached only through {@link OtaLifecyclePort}: this module never opens SSH,
 * never carries a download URL and never invents a phase from transport
 * liveness.
 *
 * Key rules implemented here:
 *
 *   - acceptance is idempotent by `requestKey` + public `requestHash`;
 *   - only an approved device may start an upgrade/rollback/rotation/uninstall;
 *   - a per-device mutation slot is held by `OTA_ACTIVE_OPERATION_STATES`,
 *     including `recovery_required` and `awaiting_final_receipt`;
 *   - an offline device stays `queued`; nothing is reported as `probing` until
 *     the supervisor's durable event says so;
 *   - `phaseSeq` is monotonic and same-phase duplicates are ignored, while a
 *     conflicting sequence is refused;
 *   - `succeeded` for upgrade/rollback is derived only from the **target
 *     digest's broker becoming active over `/node`**, never from a supervisor
 *     event or result;
 *   - reconnect/recovery sends metadata-only reconciliation first and never
 *     replays an operation whose side effects are already in flight.
 *
 * @module @starhive/control/devices/deployment
 */
import { randomUUID } from 'node:crypto'
import {
  maintenanceCommandPayloadSchema,
  maintenanceEventPayloadSchema,
  maintenanceResultPayloadSchema,
  otaOperationStateSchema,
  type CleanupState,
  type DeploymentKind,
  type EnvelopeError,
  type MaintenanceCommandPayload,
  type MaintenanceEventPayload,
  type MaintenanceOperationKind,
  type MaintenanceReconcileOperation,
  type MaintenanceReconcilePayload,
  type MaintenanceResultPayload,
  type OtaOperationState,
  type ToolStatus,
  type DeploymentStep,
} from '@starhive/contracts'
import type { RepositoryHandle, Row, StoreService } from '../core/store/index.js'
import { DeviceError } from './errors.js'
import type { ClockGuardPort } from '../core/store/index.js'
import type { DEVICES_STATEMENTS } from './repository.js'

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

/** States that keep the per-device mutation slot (contracts `OTA_ACTIVE...`). */
const ACTIVE_STATES: readonly OtaOperationState[] = [
  'queued',
  'probing',
  'staging',
  'verifying',
  'installing',
  'activating',
  'awaiting_connection',
  'rolling_back',
  'recovery_required',
  'awaiting_final_receipt',
]

/** States that stop `waitFor`; `awaiting_connection` is settled for polling. */
const SETTLED_STATES: readonly OtaOperationState[] = [
  'succeeded',
  'awaiting_connection',
  'failed',
  'rolled_back',
  'rollback_failed',
]

/** Confirmation order for one durable phase sequence. */
export type PhaseSequenceResult = 'applied' | 'duplicate' | 'rejected'

/** One maintenance command queued to a device supervisor. */
export interface OtaLifecyclePort {
  /** Current admitted maintenance epoch; `undefined` while the device is offline. */
  maintenanceEpoch?(deviceId: string, enrollmentId: string): string | undefined
  /** Queue one durable command. `false` means the device is not maintenance-ready. */
  sendMaintenanceCommand(command: MaintenanceCommandPayload): boolean
  /** Observe durable device events/results plus maintenance-ready transitions. */
  observeEvents(listener: (message: OtaLifecycleMessage) => void): () => void
  /** Send metadata-only reconciliation facts; never a command replay. */
  reconcile(payload: MaintenanceReconcilePayload): boolean
}

/** Facts emitted when a supervisor completes its maintenance handshake. */
export interface OtaMaintenanceReady {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly maintenanceEpoch: string
  readonly approvalRevision: number
}

export type OtaLifecycleMessage =
  | ({ readonly type: 'ready' } & OtaMaintenanceReady)
  | {
      readonly type: 'event'
      readonly deviceId: string
      readonly enrollmentId: string
      readonly payload: MaintenanceEventPayload
    }
  | {
      readonly type: 'result'
      readonly deviceId: string
      readonly enrollmentId: string
      readonly payload: MaintenanceResultPayload
    }

/** Port used when no `/maintenance` channel is assembled (fails closed). */
export function unavailableOtaLifecyclePort(): OtaLifecyclePort {
  return {
    sendMaintenanceCommand: () => false,
    observeEvents: () => () => {},
    reconcile: () => false,
  }
}

/** Read-only release capability facts needed before accepting an operation. */
export interface OtaReleaseView {
  readonly releaseDigest: string
  /** Release digests this release may roll back to (real schema matrix). */
  readonly compatibleUpTo: readonly string[]
}

/**
 * Live device-side reference facts for an explicit purge (§7.6). Control must
 * not trust a cached count: a provider that cannot enumerate returns
 * `undefined` and the purge is refused.
 */
export interface PurgeReferenceFacts {
  readonly managedSessions: number
  readonly managedSockets: number
  readonly managedProcesses: number
  /** Processes whose ownership cannot be proven; any value > 0 blocks. */
  readonly unknownProcesses: number
}

export interface OtaReleaseCatalogPort {
  byManifestId(manifestId: string): OtaReleaseView | undefined
  byReleaseDigest(releaseDigest: string): OtaReleaseView | undefined
}

export interface DeploymentAcceptInput {
  readonly deviceId: string
  readonly kind: DeploymentKind
  readonly requestKey: string
  readonly requestHash: string
  readonly toolchainManifestId?: string
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly targetDigest?: string
  readonly manifestDigest?: string
  readonly expectedCurrentDigest?: string
  readonly identityGeneration?: number
  readonly approvalRevision?: number
  readonly deadline?: string
  readonly purge?: boolean
  readonly force?: boolean
  readonly cleanupState?: CleanupState
  /** `rotate-identity` only; absent means `new-key`. */
  readonly rotationPolicy?: 'keep-key' | 'new-key'
}

export interface DeploymentAccepted {
  /** True when this call inserted the operation; false for an idempotent replay. */
  readonly created: boolean
  readonly operation: DeploymentOperationView
}

/** Public OTA projection returned by the deployment API (§7.7, WP13). */
export interface DeploymentOperationView {
  readonly id: string
  readonly deviceId: string
  readonly kind: DeploymentKind
  readonly requestKey: string
  readonly requestHash: string
  readonly state: OtaOperationState
  readonly phase: string
  readonly phaseSeq: number
  readonly cleanupState: CleanupState
  readonly releaseDigest?: string
  readonly previousReleaseDigest?: string
  readonly targetDigest?: string
  readonly manifestDigest?: string
  readonly expectedCurrentDigest?: string
  readonly expectedStateVersion: number
  readonly identityGeneration?: number
  readonly approvalRevision?: number
  readonly maintenanceEpoch?: string
  readonly deadline?: string
  readonly force: boolean
  readonly purge: boolean
  readonly rotationPolicy?: 'keep-key' | 'new-key'
  readonly rebootPersistent?: boolean
  readonly createdAt: string
  readonly updatedAt: string
  readonly steps: readonly DeploymentStep[]
  readonly error?: EnvelopeError
}

/** Outcome of startup reconciliation (no work is blindly replayed). */
export interface DeploymentRecoveryReport {
  readonly examined: number
  /** Devices for which metadata-only reconcile was queued. */
  readonly reconciled: number
  /** Devices whose maintenance epoch is not known yet. */
  readonly deferred: number
}

export interface DeploymentServiceOptions {
  readonly store: StoreService
  readonly repo: DevicesRepository
  readonly ota: OtaLifecyclePort
  readonly releaseCatalog?: OtaReleaseCatalogPort
  /**
   * Digest the device's active `/node` broker currently runs. Bootstrap
   * installs write no deployment operation, so this verified live fact is the
   * only upgrade origin for a freshly installed device.
   */
  readonly activeReleaseDigest?: (deviceId: string) => string | undefined
  /** Current identity generation for one device (WP10 rotation source). */
  readonly identityGeneration?: (deviceId: string) => number | undefined
  readonly now?: () => number
  /** GW-P2 §1 non-retreating clock guard; production passes `store.clock`. */
  readonly clock?: ClockGuardPort
  /** Managed tmux block `uninstall` with `purge` (WP10 wires the real query). */
  readonly managedSessionCount?: (deviceId: string) => number
  /**
   * Real-time device reference snapshot for a purge. When provided, `undefined`
   * (unverifiable) refuses the purge; the old count callback is not trusted as
   * a substitute for an explicit live check.
   */
  readonly managedReferences?: (deviceId: string) => PurgeReferenceFacts | undefined
  /** Device certificate expiry source; defaults to the latest enrollment row. */
  readonly certificateNotAfter?: (deviceId: string) => string | undefined
  /** Certificate must outlive this capsule wrap-up window (§7.6/§13). */
  readonly certificateWrapWindowMs?: number
  /** Result-only idempotent re-delivery window (≤24h per §7.6). */
  readonly uninstallResultWindowMs?: number
  /**
   * True only when the `/node` broker of `targetDigest` is active. A supervisor
   * event can never substitute for this fact (§7.7 succeeded definition).
   */
  readonly brokerActive?: (deviceId: string, targetDigest: string) => boolean
  /** Tests may disable the background kick and call `execute()` explicitly. */
  readonly autoExecute?: boolean
  /**
   * Trusted admission fact changed: result-only was entered, or business was
   * permanently closed by an authenticated uninstall result. Called only after
   * the durable enrollment update commits; the gateway refreshes admission and
   * closes `/node` immediately.
   */
  readonly onBusinessRestricted?: (deviceId: string) => void
  /** Controlled warning sink for background execution failures. */
  readonly warn?: (message: string, detail?: Record<string, unknown>) => void
}

const MAINTENANCE_DEFAULT_DEADLINE_MS = 24 * 60 * 60 * 1000
/** The capsule must be able to finish while the current certificate is valid. */
export const DEFAULT_CERTIFICATE_WRAP_WINDOW_MS = 60 * 60 * 1000
/** §7.6 caps idempotent result-only re-delivery at 24 hours. */
export const DEFAULT_UNINSTALL_RESULT_WINDOW_MS = 24 * 60 * 60 * 1000

function str(row: Row, key: string): string {
  const value = row[key]
  if (typeof value !== 'string') throw new Error(`deployment row has a non-string "${key}"`)
  return value
}

function optionalStr(row: Row, key: string): string | undefined {
  const value = row[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function optionalInt(row: Row, key: string): number | undefined {
  const value = row[key]
  return typeof value === 'number' && Number.isInteger(value) ? value : undefined
}

function bool(row: Row, key: string): boolean {
  return Number(row[key] ?? 0) === 1
}

function parseSteps(raw: unknown): DeploymentStep[] {
  if (typeof raw !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(raw)
    return Array.isArray(parsed) ? (parsed as DeploymentStep[]) : []
  } catch {
    return []
  }
}

function parseError(raw: unknown): EnvelopeError | undefined {
  if (typeof raw !== 'string' || raw.length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return undefined
    const record = parsed as Record<string, unknown>
    if (typeof record.code !== 'string' || typeof record.message !== 'string') return undefined
    return { code: record.code, message: record.message, retryable: record.retryable === true }
  } catch {
    return undefined
  }
}

function stateOf(row: Row): OtaOperationState {
  const parsed = otaOperationStateSchema.safeParse(row.state)
  return parsed.success ? parsed.data : 'failed'
}

function cleanupOf(row: Row): CleanupState {
  const value = row.cleanup_state
  return value === 'confirmed' || value === 'pending' || value === 'unverified'
    ? value
    : 'unverified'
}

function isMaintenanceKind(kind: DeploymentKind): kind is Exclude<DeploymentKind, 'install'> {
  return kind !== 'install'
}

function errorOf(
  code: string,
  message: string,
  retryable = false,
): EnvelopeError {
  return { code, message, retryable }
}

export class DeploymentService {
  readonly store: StoreService

  readonly #repo: DevicesRepository
  readonly #ota: OtaLifecyclePort
  readonly #releaseCatalog: OtaReleaseCatalogPort | undefined
  readonly #activeReleaseDigest: ((deviceId: string) => string | undefined) | undefined
  readonly #identityGeneration: ((deviceId: string) => number | undefined) | undefined
  readonly #now: () => number
  readonly #clock: ClockGuardPort | undefined
  readonly #autoExecute: boolean
  readonly #managedReferences: ((deviceId: string) => PurgeReferenceFacts | undefined) | undefined
  readonly #certificateNotAfter: ((deviceId: string) => string | undefined) | undefined
  readonly #certificateWrapWindowMs: number
  readonly #uninstallResultWindowMs: number
  readonly #brokerActive: (deviceId: string, targetDigest: string) => boolean
  readonly #onBusinessRestricted: ((deviceId: string) => void) | undefined
  readonly #warn: (message: string, detail?: Record<string, unknown>) => void

  constructor(options: DeploymentServiceOptions) {
    this.store = options.store
    this.#repo = options.repo
    this.#ota = options.ota
    this.#releaseCatalog = options.releaseCatalog
    this.#activeReleaseDigest = options.activeReleaseDigest
    this.#identityGeneration = options.identityGeneration
    this.#now = options.now ?? Date.now
    this.#clock = options.clock
    this.#autoExecute = options.autoExecute !== false
    this.#managedReferences = options.managedReferences
    this.#certificateNotAfter = options.certificateNotAfter
    this.#certificateWrapWindowMs =
      options.certificateWrapWindowMs ?? DEFAULT_CERTIFICATE_WRAP_WINDOW_MS
    this.#uninstallResultWindowMs =
      options.uninstallResultWindowMs ?? DEFAULT_UNINSTALL_RESULT_WINDOW_MS
    this.#brokerActive = options.brokerActive ?? (() => false)
    this.#onBusinessRestricted = options.onBusinessRestricted
    this.#warn = options.warn ?? (() => {})
  }

  // -------------------------------------------------------------------------
  // acceptance
  // -------------------------------------------------------------------------

  /** Idempotent acceptance; a replay with the same hash returns the same row. */
  accept(input: DeploymentAcceptInput): DeploymentAccepted {
    this.#assertClock('deployment.accept')
    const at = this.#at()
    const outcome = this.store.withTx(() => {
      this.#assertClockStill('deployment.accept')
      const existing = this.#repo.get('get_operation_by_key', input.requestKey)
      if (existing !== undefined) {
        const requestHash = str(existing, 'request_hash')
        if (requestHash !== input.requestHash) {
          throw new DeviceError(
            'OPERATION_CONFLICT',
            'requestKey was already used with a different request hash',
            { requestKey: input.requestKey, operationId: str(existing, 'id') },
          )
        }
        return { created: false as const, operation: this.#toView(existing) }
      }

      const device = this.#repo.get('get_device', input.deviceId)
      if (device === undefined) {
        throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      const enrollment = this.#repo.get('find_latest_enrollment', input.deviceId)
      if (enrollment === undefined) {
        throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', {
          deviceId: input.deviceId,
        })
      }
      if (isMaintenanceKind(input.kind)) {
        if (optionalStr(enrollment, 'business_closed_at') !== undefined) {
          throw new DeviceError(
            'OPERATION_BLOCKED',
            'the device was uninstalled; ordinary maintenance is permanently closed',
            { deviceId: input.deviceId, reason: 'BUSINESS_CLOSED' },
          )
        }
        const approval = String(enrollment.state)
        if (approval !== 'approved') {
          throw new DeviceError(
            approval === 'pending' ? 'DEVICE_PENDING' : 'OPERATION_BLOCKED',
            approval === 'pending'
              ? 'the device is pending approval'
              : `the device is ${approval}; maintenance is not allowed`,
            { deviceId: input.deviceId, approvalState: approval },
          )
        }
      }

      const active = this.#repo.get('find_active_operation', input.deviceId)
      if (active !== undefined) {
        throw new DeviceError(
          'OPERATION_BUSY',
          'another deployment operation is still running for this device',
          { deviceId: input.deviceId, operationId: str(active, 'id'), state: str(active, 'state') },
        )
      }

      const operationId = newOperationId()
      const enrollmentId = str(enrollment, 'enrollment_id')
      const previousOperation = this.#repo.get('latest_operation_for_device', input.deviceId)
      const identityGeneration =
        input.identityGeneration ??
        this.#identityGeneration?.(input.deviceId) ??
        (previousOperation === undefined
          ? undefined
          : optionalInt(previousOperation, 'identity_generation')) ??
        1
      const approvalRevision =
        input.approvalRevision ?? Number(enrollment.revision)
      const targetDigest = input.targetDigest ?? input.releaseDigest
      const expectedCurrentDigest =
        input.expectedCurrentDigest ??
        (input.kind === 'upgrade' || input.kind === 'rollback'
          ? this.#latestReleaseDigest(input.deviceId)
          : undefined)
      const deadline =
        input.deadline ??
        new Date(this.#nowMs() + MAINTENANCE_DEFAULT_DEADLINE_MS).toISOString()
      const cleanupState =
        input.cleanupState ?? (input.kind === 'uninstall' ? 'pending' : 'unverified')

      this.#repo.run(
        'insert_operation',
        operationId,
        input.deviceId,
        enrollmentId,
        input.kind,
        input.requestKey,
        input.requestHash,
        'queued',
        'queued',
        targetDigest ?? null,
        expectedCurrentDigest ?? input.previousReleaseDigest ?? null,
        // Historical column only: no device SSH target is ever written.
        null,
        input.toolchainManifestId ?? optionalStr(enrollment, 'toolchain_manifest_id') ?? null,
        input.purge === true ? 1 : 0,
        JSON.stringify([]),
        at,
        at,
      )
      this.#repo.run(
        'update_operation_ota',
        identityGeneration,
        approvalRevision,
        null,
        expectedCurrentDigest ?? null,
        targetDigest ?? null,
        input.manifestDigest ?? null,
        0,
        0,
        cleanupState,
        deadline,
        input.force === true ? 1 : 0,
        at,
        operationId,
      )
      if (input.rotationPolicy !== undefined) {
        this.#repo.run(
          'set_operation_rotation_policy',
          input.rotationPolicy,
          at,
          operationId,
        )
      }
      this.store.audit(
        `device:${input.deviceId}`,
        'deployment.accept',
        `operation:${operationId}`,
        {
          kind: input.kind,
          requestKey: input.requestKey,
          requestHash: input.requestHash,
        },
      )
      const row = this.#repo.get('get_operation', operationId)
      if (row === undefined) throw new Error('deployment operation insert did not persist')
      return { created: true as const, operation: this.#toView(row) }
    })

    if (outcome.created && this.#autoExecute && isMaintenanceKind(outcome.operation.kind)) {
      queueMicrotask(() => {
        void this.execute(outcome.operation.id)
      })
    }
    return outcome
  }

  /**
   * Retry a settled failure as a new operation sharing the target facts. A new
   * requestKey is required: the old one stays an immutable acceptance record.
   */
  retry(operationId: string, requestKey: string, requestHash: string): DeploymentAccepted {
    const previous = this.#required(operationId)
    const state = stateOf(previous)
    if (state !== 'failed' && state !== 'rolled_back' && state !== 'rollback_failed') {
      throw new DeviceError(
        'INVALID_DEPLOYMENT_TRANSITION',
        'only a settled failure can be retried',
        { operationId, state },
      )
    }
    return this.accept({
      deviceId: str(previous, 'device_id'),
      kind: str(previous, 'kind') as DeploymentKind,
      requestKey,
      requestHash,
      ...(optionalStr(previous, 'toolchain_manifest_id') === undefined
        ? {}
        : { toolchainManifestId: optionalStr(previous, 'toolchain_manifest_id') }),
      ...(optionalStr(previous, 'target_digest') === undefined
        ? {}
        : { targetDigest: optionalStr(previous, 'target_digest') }),
      ...(optionalStr(previous, 'manifest_digest') === undefined
        ? {}
        : { manifestDigest: optionalStr(previous, 'manifest_digest') }),
      ...(optionalStr(previous, 'expected_current_digest') === undefined
        ? {}
        : { expectedCurrentDigest: optionalStr(previous, 'expected_current_digest') }),
      ...(optionalInt(previous, 'identity_generation') === undefined
        ? {}
        : { identityGeneration: optionalInt(previous, 'identity_generation') }),
      ...(optionalInt(previous, 'approval_revision') === undefined
        ? {}
        : { approvalRevision: optionalInt(previous, 'approval_revision') }),
      purge: bool(previous, 'purge'),
      force: bool(previous, 'force'),
      ...(optionalStr(previous, 'rotation_policy') === undefined
        ? {}
        : {
            rotationPolicy: optionalStr(previous, 'rotation_policy') as
              | 'keep-key'
              | 'new-key',
          }),
    })
  }

  upgrade(
    deviceId: string,
    toolchainManifestId: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    const replay = this.#replayOrConflict(requestKey, requestHash)
    if (replay !== undefined) return replay
    this.#assertApproved(deviceId)
    const target = this.#releaseCatalog?.byManifestId(toolchainManifestId)
    if (target === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested release is not published',
        { deviceId, toolchainManifestId },
      )
    }
    const current = this.#latestReleaseDigest(deviceId)
    if (current === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the device has no verified current release to upgrade from',
        { deviceId },
      )
    }
    if (current === target.releaseDigest) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested release is already current',
        { deviceId, releaseDigest: target.releaseDigest },
      )
    }
    return this.accept({
      deviceId,
      kind: 'upgrade',
      requestKey,
      requestHash,
      toolchainManifestId,
      releaseDigest: target.releaseDigest,
      targetDigest: target.releaseDigest,
      manifestDigest: target.releaseDigest,
      expectedCurrentDigest: current,
      previousReleaseDigest: current,
    })
  }

  /**
   * Roll back to an explicitly retained release. `compatibleUpTo` of the
   * **current** release is the real schema-compatibility gate; a missing
   * manifest is never treated as proof of compatibility.
   */
  rollback(
    deviceId: string,
    releaseDigest: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    const replay = this.#replayOrConflict(requestKey, requestHash)
    if (replay !== undefined) return replay
    this.#assertApproved(deviceId)
    const current = this.#latestReleaseDigest(deviceId)
    if (current === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'no recorded release is available to roll back from',
        { deviceId },
      )
    }
    if (current === releaseDigest) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested release is already current',
        { deviceId, releaseDigest },
      )
    }
    const target = this.#releaseCatalog?.byReleaseDigest(releaseDigest)
    if (target === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the rollback target release is not published',
        { deviceId, releaseDigest },
      )
    }
    const currentRelease = this.#releaseCatalog?.byReleaseDigest(current)
    if (currentRelease === undefined || !currentRelease.compatibleUpTo.includes(releaseDigest)) {
      throw new DeviceError(
        'ROLLBACK_INCOMPATIBLE',
        'the requested release is not declared compatible with the current release',
        { deviceId, currentDigest: current, releaseDigest },
      )
    }
    return this.accept({
      deviceId,
      kind: 'rollback',
      requestKey,
      requestHash,
      releaseDigest,
      targetDigest: releaseDigest,
      manifestDigest: undefined,
      expectedCurrentDigest: current,
      previousReleaseDigest: current,
    })
  }

  uninstall(
    deviceId: string,
    purge: boolean,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    const replay = this.#replayOrConflict(requestKey, requestHash)
    if (replay !== undefined) return replay
    this.#assertApproved(deviceId)
    if (purge) this.#assertPurgeReferences(deviceId)
    // §13: the certificate must cover the capsule wrap-up window before the
    // identity is narrowed to result-only; otherwise renew (WP09) or refuse.
    this.#assertCertificateCoversWrap(deviceId)
    const deadline = new Date(this.#nowMs() + MAINTENANCE_DEFAULT_DEADLINE_MS).toISOString()
    return this.accept({
      deviceId,
      kind: 'uninstall',
      requestKey,
      requestHash,
      purge,
      deadline,
      expectedCurrentDigest: this.#latestReleaseDigest(deviceId),
    })
  }

  /**
   * Live purge reference gate. Any managed session/socket/process blocks, and
   * an unverifiable snapshot (unknown process or missing provider) also blocks:
   * a cached count is never proof of a clean device.
   */
  #assertPurgeReferences(deviceId: string): void {
    if (this.#managedReferences === undefined) {
      throw new DeviceError(
        'OPERATION_BUSY',
        'purge requires a verifiable live reference snapshot',
        { deviceId, reason: 'REFERENCES_UNVERIFIABLE' },
      )
    }
    const facts = this.#managedReferences(deviceId)
    if (facts === undefined) {
      throw new DeviceError(
        'OPERATION_BUSY',
        'purge requires a verifiable live reference snapshot',
        { deviceId, reason: 'REFERENCES_UNKNOWN' },
      )
    }
    const counts = [
      facts.managedSessions,
      facts.managedSockets,
      facts.managedProcesses,
      facts.unknownProcesses,
    ]
    if (counts.some((count) => !Number.isSafeInteger(count) || count < 0)) {
      throw new DeviceError('OPERATION_BUSY', 'purge reference snapshot is invalid', {
        deviceId,
        reason: 'REFERENCES_INVALID',
      })
    }
    if (facts.unknownProcesses > 0) {
      throw new DeviceError(
        'OPERATION_BUSY',
        'purge is blocked while an unknown process may reference the install',
        { deviceId, unknownProcesses: facts.unknownProcesses },
      )
    }
    if (facts.managedSessions + facts.managedSockets + facts.managedProcesses > 0) {
      throw new DeviceError(
        'OPERATION_BLOCKED',
        'managed tmux sessions or sockets still run on this device; purge is blocked',
        {
          deviceId,
          managedSessions: facts.managedSessions,
          managedSockets: facts.managedSockets,
          managedProcesses: facts.managedProcesses,
        },
      )
    }
  }

  /** Refuse an uninstall whose certificate cannot outlive the capsule window. */
  #assertCertificateCoversWrap(deviceId: string): void {
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    const notAfter =
      this.#certificateNotAfter?.(deviceId) ??
      (enrollment === undefined ? undefined : optionalStr(enrollment, 'not_after'))
    const requiredUntil = this.#now() + this.#certificateWrapWindowMs
    if (notAfter === undefined || !Number.isFinite(Date.parse(notAfter))) {
      throw new DeviceError(
        'OPERATION_BLOCKED',
        'the device certificate expiry is unknown; renew the identity before uninstalling',
        { deviceId, reason: 'CERTIFICATE_WINDOW_UNKNOWN' },
      )
    }
    if (Date.parse(notAfter) <= requiredUntil) {
      throw new DeviceError(
        'OPERATION_BLOCKED',
        'the device certificate does not cover the uninstall wrap-up window; renew it first',
        {
          deviceId,
          notAfter,
          requiredUntil: new Date(requiredUntil).toISOString(),
          reason: 'CERTIFICATE_WINDOW_TOO_SHORT',
        },
      )
    }
  }

  rotateIdentity(
    deviceId: string,
    expectedRevision: number,
    expectedFingerprint: string,
    requestKey: string,
    requestHash: string,
    policy: 'keep-key' | 'new-key' = 'new-key',
  ): DeploymentAccepted {
    const replay = this.#replayOrConflict(requestKey, requestHash)
    if (replay !== undefined) return replay
    this.#assertApproved(deviceId)
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    if (enrollment === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId })
    }
    if (Number(enrollment.revision) !== expectedRevision) {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'expectedRevision does not match the registration being rotated',
        { deviceId, revision: Number(enrollment.revision) },
      )
    }
    const current = optionalStr(enrollment, 'spki_sha256')
    if (current === undefined || current !== expectedFingerprint.toLowerCase()) {
      throw new DeviceError(
        'IDENTITY_MISMATCH',
        'expectedFingerprint does not match the registered device identity',
        { deviceId },
      )
    }
    return this.accept({
      deviceId,
      kind: 'rotate-identity',
      requestKey,
      requestHash,
      expectedCurrentDigest: this.#latestReleaseDigest(deviceId),
      rotationPolicy: policy,
    })
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  #replayOrConflict(requestKey: string, requestHash: string): DeploymentAccepted | undefined {
    const existing = this.#repo.get('get_operation_by_key', requestKey)
    if (existing === undefined) return undefined
    if (str(existing, 'request_hash') !== requestHash) {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'requestKey was already used with a different request hash',
        { requestKey, operationId: str(existing, 'id') },
      )
    }
    return { created: false, operation: this.#toView(existing) }
  }

  #assertApproved(deviceId: string): void {
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    if (enrollment === undefined) {
      throw new DeviceError('DEVICE_NOT_FOUND', 'device has no enrollment', { deviceId })
    }
    if (optionalStr(enrollment, 'business_closed_at') !== undefined) {
      throw new DeviceError(
        'OPERATION_BLOCKED',
        'the device was uninstalled; ordinary maintenance is permanently closed',
        { deviceId, reason: 'BUSINESS_CLOSED' },
      )
    }
    const approval = String(enrollment.state)
    if (approval !== 'approved') {
      throw new DeviceError(
        approval === 'pending' ? 'DEVICE_PENDING' : 'OPERATION_BLOCKED',
        approval === 'pending'
          ? 'the device is pending approval'
          : `the device is ${approval}; maintenance is not allowed`,
        { deviceId, approvalState: approval },
      )
    }
  }

  get(operationId: string): DeploymentOperationView | undefined {
    const row = this.#repo.get('get_operation', operationId)
    return row === undefined ? undefined : this.#toView(row)
  }

  latestForDevice(deviceId: string): DeploymentOperationView | undefined {
    const row = this.#repo.get('latest_operation_for_device', deviceId)
    return row === undefined ? undefined : this.#toView(row)
  }

  /** Await a settled state; used by tests and by API-adjacent callers. */
  async waitFor(operationId: string, timeoutMs = 2_000): Promise<DeploymentOperationView> {
    // Local waits use monotonic elapsed time: a wall-clock step must not end
    // or extend the wait.
    const startedAt = process.hrtime.bigint()
    for (;;) {
      const operation = this.get(operationId)
      if (operation === undefined) {
        throw new DeviceError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
          operationId,
        })
      }
      if (SETTLED_STATES.includes(operation.state)) return operation
      if (Number(process.hrtime.bigint() - startedAt) / 1_000_000 > timeoutMs) {
        return operation
      }
      await new Promise<void>((resolve) => setTimeout(resolve, 10))
    }
  }

  // -------------------------------------------------------------------------
  // execution
  // -------------------------------------------------------------------------

  /** Dispatch one queued maintenance command; never a blind replay. */
  async execute(operationId: string): Promise<void> {
    try {
      const row = this.#repo.get('get_operation', operationId)
      if (row === undefined) return
      const state = stateOf(row)
      if (state === 'awaiting_connection') {
        this.#maybeComplete(operationId)
        return
      }
      if (state !== 'queued') return
      if (!isMaintenanceKind(str(row, 'kind') as DeploymentKind)) return
      const epoch = this.#epochForRow(row)
      if (epoch === undefined) return
      this.#dispatchQueued(row, epoch)
    } catch (error) {
      this.#warn('[starhive-devices] OTA dispatch failed before the port settled', {
        operationId,
        code: error instanceof DeviceError ? error.code : 'OTA_DISPATCH_FAILED',
      })
    }
  }

  /**
   * Complete operations waiting for the target broker's mTLS connection.
   * Only `brokerActive(deviceId, targetDigest)` advances the record.
   */
  async settleAwaitingConnections(limit = 100): Promise<number> {
    const rows = this.#repo.all('list_unsettled_operations', limit)
    let settled = 0
    for (const row of rows) {
      if (stateOf(row) !== 'awaiting_connection') continue
      if (this.#maybeComplete(str(row, 'id'))) settled += 1
    }
    return settled
  }

  /**
   * Startup recovery: send metadata-only reconciliation for active operations.
   * No command is resent; an unknown epoch defers until the supervisor ready
   * handshake supplies one.
   */
  async recoverPending(limit = 100): Promise<DeploymentRecoveryReport> {
    const rows = this.#repo.all('list_unsettled_operations', limit)
    const byDevice = new Map<string, Row[]>()
    for (const row of rows) {
      if (!isMaintenanceKind(str(row, 'kind') as DeploymentKind)) continue
      const deviceId = str(row, 'device_id')
      const list = byDevice.get(deviceId) ?? []
      list.push(row)
      byDevice.set(deviceId, list)
    }
    let reconciled = 0
    let deferred = 0
    for (const [deviceId, deviceRows] of byDevice) {
      const enrollmentId = optionalStr(deviceRows[0] ?? {}, 'enrollment_id')
      if (enrollmentId === undefined) {
        deferred += 1
        continue
      }
      const epoch = this.#ota.maintenanceEpoch?.(deviceId, enrollmentId)
      if (epoch === undefined) {
        deferred += 1
        continue
      }
      if (this.#reconcileDevice(deviceId, enrollmentId, epoch, deviceRows)) reconciled += 1
      else deferred += 1
    }
    return { examined: rows.length, reconciled, deferred }
  }

  /**
   * Cancel a not-yet-activated operation. The operation record is preserved;
   * cached downloads and the last-good release are never deleted here.
   *
   * Activation/installation/rollback run to their defined safe point instead:
   * those states answer `OPERATION_BUSY` and keep the slot.
   */
  cancel(operationId: string, requestKey: string, requestHash: string): DeploymentOperationView {
    this.store.withTx(() => {
      const row = this.#required(operationId)
      const state = stateOf(row)
      const unsafe: readonly OtaOperationState[] = [
        'installing',
        'activating',
        'rolling_back',
        'recovery_required',
        'awaiting_final_receipt',
      ]
      if (unsafe.includes(state)) {
        throw new DeviceError(
          'OPERATION_BUSY',
          'the operation has passed a safe cancellation point',
          { operationId, state },
        )
      }
      if (state === 'succeeded' || state === 'rolled_back' || state === 'rollback_failed' || state === 'failed') {
        throw new DeviceError(
          'INVALID_DEPLOYMENT_TRANSITION',
          'a settled operation cannot be cancelled',
          { operationId, state },
        )
      }
      const at = this.#at()
      const error = errorOf(
        'OPERATION_CANCELLED',
        'operation cancelled before activation; cached and last-good data are retained',
      )
      this.#repo.run(
        'update_operation_projection',
        'failed',
        'failed',
        Number(row.phase_seq ?? 0),
        cleanupOf(row),
        JSON.stringify(error),
        at,
        operationId,
      )
      this.store.audit(
        `device:${str(row, 'device_id')}`,
        'deployment.cancel',
        `operation:${operationId}`,
        { kind: str(row, 'kind'), requestKey, requestHash, previousState: state },
      )
    })
    return this.#toView(this.#required(operationId))
  }

  // -------------------------------------------------------------------------
  // maintenance observation
  // -------------------------------------------------------------------------

  /** Entry point for the real port's durable/volatile message stream. */
  handleOtaMessage(message: OtaLifecycleMessage): void {
    if (message.type === 'ready') {
      this.#handleReady(message)
      return
    }
    if (message.type === 'event') {
      this.#applyEvent(message.deviceId, message.payload)
      return
    }
    this.#applyResult(message.deviceId, message.payload)
  }

  #handleReady(message: OtaMaintenanceReady): void {
    const rows = this.#repo.all('list_active_operations_for_device', message.deviceId)
    const maintenanceRows = rows.filter((row) =>
      isMaintenanceKind(str(row, 'kind') as DeploymentKind),
    )
    if (maintenanceRows.length > 0) {
      this.#reconcileDevice(
        message.deviceId,
        message.enrollmentId,
        message.maintenanceEpoch,
        maintenanceRows,
      )
    }
    // Only operations that were never handed to a supervisor are dispatched.
    // An operation with a recorded epoch may have started side effects: the
    // reconcile above is the only safe recovery step.
    for (const row of maintenanceRows) {
      if (stateOf(row) !== 'queued') continue
      if (optionalStr(row, 'maintenance_epoch') !== undefined) continue
      if (optionalStr(row, 'enrollment_id') !== message.enrollmentId) continue
      this.#dispatchQueued(row, message.maintenanceEpoch)
    }
  }

  #reconcileDevice(
    deviceId: string,
    enrollmentId: string,
    maintenanceEpoch: string,
    rows: readonly Row[],
  ): boolean {
    const operations: MaintenanceReconcileOperation[] = rows.map((row) => ({
      operationId: str(row, 'id'),
      requestHash: str(row, 'request_hash'),
      kind: str(row, 'kind') as MaintenanceOperationKind,
      state: stateOf(row),
      phaseSeq: Number(row.phase_seq ?? 0),
      currentDigest:
        optionalStr(row, 'expected_current_digest') ?? optionalStr(row, 'release_digest') ?? null,
      targetDigest: optionalStr(row, 'target_digest') ?? null,
      stateVersion: Number(row.expected_state_version ?? 0),
      identityGeneration: optionalInt(row, 'identity_generation') ?? 1,
    }))
    const latest = rows[rows.length - 1]
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    const approvalRevision =
      enrollment === undefined ? Number(latest?.approval_revision ?? 0) : Number(enrollment.revision)
    const identityGeneration =
      this.#identityGeneration?.(deviceId) ??
      optionalInt(latest ?? {}, 'identity_generation') ??
      1
    const payload: MaintenanceReconcilePayload = {
      deviceId: deviceId as MaintenanceReconcilePayload['deviceId'],
      enrollmentId,
      approvalRevision,
      identityGeneration,
      maintenanceEpoch,
      currentDigest:
        latest === undefined
          ? null
          : (optionalStr(latest, 'expected_current_digest') ??
            optionalStr(latest, 'release_digest') ??
            null),
      stateVersion: Number(latest?.expected_state_version ?? 0),
      operations,
      generatedAt: this.#at(),
    }
    try {
      return this.#ota.reconcile(payload)
    } catch {
      return false
    }
  }

  #applyEvent(deviceId: string, payload: MaintenanceEventPayload): void {
    const row = this.#repo.get('get_operation', payload.operationId)
    if (row === undefined) return
    this.#assertEventBinding(row, deviceId, payload.requestHash, payload.kind)
    const sequence = this.#phaseSequence(row, payload.phase, payload.phaseSeq)
    if (sequence === 'duplicate') return
    if (sequence === 'rejected') {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'maintenance event phaseSeq conflicts with the recorded phase',
        {
          operationId: payload.operationId,
          recordedSeq: Number(row.phase_seq ?? 0),
          receivedSeq: payload.phaseSeq,
        },
      )
    }

    const at = this.#at()
    const state = stateOf(row)
    if (state === 'succeeded' || state === 'failed' || state === 'rolled_back' || state === 'rollback_failed') {
      return
    }
    // A device-reported `succeeded` is never authoritative for upgrade/rollback.
    // Other kinds settle through their kind-specific durable result.
    if (payload.phase === 'succeeded' && payload.kind !== 'upgrade' && payload.kind !== 'rollback') {
      return
    }
    const next: OtaOperationState =
      payload.phase === 'succeeded' ? 'awaiting_connection' : payload.phase
    const error =
      next === 'failed' || next === 'rollback_failed'
        ? errorOf(payload.errorCode ?? 'RECOVERY_REQUIRED', payload.detail ?? 'operation failed')
        : undefined
    let restricted = false
    this.store.withTx(() => {
      this.#repo.run(
        'update_operation_projection',
        next,
        next,
        payload.phaseSeq,
        payload.cleanupState ?? cleanupOf(row),
        error === undefined ? null : JSON.stringify(error),
        at,
        payload.operationId,
      )
      let projected = next
      if (payload.kind === 'uninstall' && next === 'awaiting_final_receipt') {
        const entered = this.#enterResultOnly(row, at)
        if (entered === 'blocked') projected = 'recovery_required'
        restricted = entered === 'entered'
      }
      this.store.audit(
        `device:${deviceId}`,
        'deployment.event',
        `operation:${payload.operationId}`,
        {
          kind: payload.kind,
          phase: payload.phase,
          phaseSeq: payload.phaseSeq,
          projected,
        },
      )
    })
    if (restricted) this.#onBusinessRestricted?.(deviceId)
    this.#maybeComplete(payload.operationId)
  }

  #applyResult(deviceId: string, payload: MaintenanceResultPayload): void {
    const row = this.#repo.get('get_operation', payload.operationId)
    if (row === undefined) return
    this.#assertEventBinding(row, deviceId, payload.requestHash, payload.kind)
    const sequence = this.#phaseSequence(row, payload.phase, payload.phaseSeq)
    if (sequence === 'duplicate') return
    if (sequence === 'rejected') {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'maintenance result phaseSeq conflicts with the recorded phase',
        {
          operationId: payload.operationId,
          recordedSeq: Number(row.phase_seq ?? 0),
          receivedSeq: payload.phaseSeq,
        },
      )
    }

    const at = this.#at()
    const currentState = stateOf(row)
    if (
      currentState === 'succeeded' ||
      currentState === 'failed' ||
      currentState === 'rolled_back' ||
      currentState === 'rollback_failed'
    ) {
      return
    }
    let next: OtaOperationState
    let error: EnvelopeError | undefined
    switch (payload.status) {
      case 'succeeded':
        // Upgrade/rollback still require the target broker to become active.
        // Uninstall and identity rotation have their own durable postconditions.
        next =
          payload.kind === 'upgrade' || payload.kind === 'rollback'
            ? 'awaiting_connection'
            : 'succeeded'
        break
      case 'failed':
        next = 'failed'
        error = errorOf(
          payload.errorCode ?? 'RECOVERY_REQUIRED',
          payload.detail ?? 'operation failed',
        )
        break
      case 'uncertain':
        next = 'recovery_required'
        error = errorOf(
          payload.errorCode ?? 'RECOVERY_REQUIRED',
          payload.detail ?? 'device side effect is uncertain',
        )
        break
      case 'rolled_back':
        next = 'rolled_back'
        break
      case 'rollback_failed':
        next = 'rollback_failed'
        error = errorOf(
          payload.errorCode ?? 'RECOVERY_REQUIRED',
          payload.detail ?? 'rollback failed',
        )
        break
      case 'recovery_required':
        next = 'recovery_required'
        error = errorOf(
          payload.errorCode ?? 'RECOVERY_REQUIRED',
          payload.detail ?? 'manual recovery is required',
        )
        break
    }
    // §7.6: an authenticated uninstall receipt confirms the planned broker
    // removal. The capsule's final self-delete is not remotely provable, so
    // `cleanupState` is the separate, explicitly confirmed fact.
    const cleanup: CleanupState =
      payload.kind === 'uninstall' && payload.status === 'succeeded'
        ? 'confirmed'
        : payload.cleanupState
    let restricted = false
    this.store.withTx(() => {
      this.#repo.run(
        'update_operation_projection',
        next,
        next,
        payload.phaseSeq,
        cleanup,
        error === undefined ? null : JSON.stringify(error),
        at,
        payload.operationId,
      )
      if (payload.kind === 'uninstall' && payload.status === 'succeeded') {
        const enrollmentId = optionalStr(row, 'enrollment_id')
        if (enrollmentId !== undefined) {
          this.#repo.run('close_enrollment_business', at, at, enrollmentId)
          restricted = true
        }
      }
      this.store.audit(
        `device:${deviceId}`,
        'deployment.result',
        `operation:${payload.operationId}`,
        {
          kind: payload.kind,
          status: payload.status,
          phase: payload.phase,
          phaseSeq: payload.phaseSeq,
          cleanupState: cleanup,
        },
      )
    })
    if (restricted) this.#onBusinessRestricted?.(deviceId)
    if (next === 'awaiting_connection') this.#maybeComplete(payload.operationId)
  }

  /**
   * Narrow the identity to the uninstall result-only scope. The window never
   * exceeds 24h and never outlives the certificate; if the remaining validity
   * is too short the operation is held in `recovery_required` instead of
   * pretending the last receipt is reachable.
   */
  #enterResultOnly(row: Row, at: string): 'entered' | 'blocked' | 'skipped' {
    const operationId = str(row, 'id')
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    if (enrollmentId === undefined) return 'skipped'
    const enrollment = this.#repo.get('get_enrollment', enrollmentId)
    const notAfter =
      this.#certificateNotAfter?.(deviceId) ??
      (enrollment === undefined ? undefined : optionalStr(enrollment, 'not_after'))
    const now = this.#now()
    const expiry =
      notAfter === undefined
        ? now
        : Math.min(now + this.#uninstallResultWindowMs, Date.parse(notAfter) - 60_000)
    if (!Number.isFinite(expiry) || expiry <= now) {
      const error = errorOf(
        'RECOVERY_REQUIRED',
        'the certificate cannot cover the uninstall result-only window; renew the identity',
      )
      this.#repo.run(
        'update_operation_projection',
        'recovery_required',
        'recovery_required',
        Number(row.phase_seq ?? 0),
        cleanupOf(row),
        JSON.stringify(error),
        at,
        operationId,
      )
      this.store.audit(`device:${deviceId}`, 'deployment.recovery_required', `operation:${operationId}`, {
        kind: 'uninstall',
        reason: 'CERTIFICATE_WINDOW_TOO_SHORT',
      })
      return 'blocked'
    }
    this.#repo.run(
      'set_enrollment_result_only',
      operationId,
      new Date(expiry).toISOString(),
      at,
      enrollmentId,
    )
    this.store.audit(`device:${deviceId}`, 'deployment.result_only', `operation:${operationId}`, {
      kind: 'uninstall',
      expiresAt: new Date(expiry).toISOString(),
    })
    return 'entered'
  }

  #assertEventBinding(
    row: Row,
    deviceId: string,
    requestHash: string,
    kind: MaintenanceOperationKind,
  ): void {
    if (str(row, 'device_id') !== deviceId || str(row, 'request_hash') !== requestHash) {
      throw new DeviceError(
        'IDENTITY_MISMATCH',
        'maintenance message does not match the authenticated device operation',
        { operationId: str(row, 'id'), deviceId },
      )
    }
    if (str(row, 'kind') !== kind) {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'maintenance message kind does not match the operation',
        { operationId: str(row, 'id') },
      )
    }
  }

  #phaseSequence(row: Row, phase: string, phaseSeq: number): PhaseSequenceResult {
    const current = Number(row.phase_seq ?? 0)
    if (phaseSeq < current) return 'duplicate'
    if (phaseSeq === current) {
      return phase === String(row.phase) ? 'duplicate' : 'rejected'
    }
    return 'applied'
  }

  // -------------------------------------------------------------------------
  // dispatch / completion
  // -------------------------------------------------------------------------

  #epochForRow(row: Row): string | undefined {
    const recorded = optionalStr(row, 'maintenance_epoch')
    if (recorded !== undefined) return recorded
    const enrollmentId = optionalStr(row, 'enrollment_id')
    if (enrollmentId === undefined) return undefined
    return this.#ota.maintenanceEpoch?.(str(row, 'device_id'), enrollmentId)
  }

  #dispatchQueued(row: Row, maintenanceEpoch: string): boolean {
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    const kind = str(row, 'kind') as DeploymentKind
    if (enrollmentId === undefined || !isMaintenanceKind(kind)) return false
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    const approvalRevision =
      enrollment === undefined ? Number(row.approval_revision ?? 0) : Number(enrollment.revision)
    const identityGeneration =
      this.#identityGeneration?.(deviceId) ??
      optionalInt(row, 'identity_generation') ??
      1
    const command: MaintenanceCommandPayload = maintenanceCommandPayloadSchema.parse({
      operationId: str(row, 'id'),
      requestKey: str(row, 'request_key'),
      requestHash: str(row, 'request_hash'),
      deviceId,
      enrollmentId,
      approvalRevision,
      identityGeneration,
      maintenanceEpoch,
      kind,
      expectedCurrentDigest: optionalStr(row, 'expected_current_digest') ?? null,
      targetDigest: optionalStr(row, 'target_digest') ?? null,
      manifestDigest: optionalStr(row, 'manifest_digest') ?? null,
      expectedStateVersion: Number(row.expected_state_version ?? 0),
      deadline: optionalStr(row, 'deadline') ?? this.#at(),
      purge: bool(row, 'purge'),
      force: bool(row, 'force'),
      ...(optionalStr(row, 'rotation_policy') === undefined
        ? {}
        : {
            rotationPolicy: optionalStr(row, 'rotation_policy') as
              | 'keep-key'
              | 'new-key',
          }),
    })
    let sent: boolean
    try {
      // GW-P2 §1: an unsafe clock must not start a new command. The command
      // stays queued (or is never replayed); started operations keep running
      // to their defined safe point.
      if (this.#clock !== undefined) this.#clock.assertSafe('deployment.dispatch')
      const deadline = optionalStr(row, 'deadline')
      if (deadline !== undefined) {
        const expiresAt = Date.parse(deadline)
        if (Number.isFinite(expiresAt) && expiresAt <= this.#nowMs()) return false
      }
      sent = this.#ota.sendMaintenanceCommand(command)
    } catch {
      sent = false
    }
    if (!sent) return false
    this.store.withTx(() => {
      this.#repo.run('set_operation_maintenance_epoch', maintenanceEpoch, this.#at(), command.operationId)
      this.store.audit(
        `device:${deviceId}`,
        'deployment.dispatched',
        `operation:${command.operationId}`,
        { kind, maintenanceEpoch },
      )
    })
    return true
  }

  #maybeComplete(operationId: string): boolean {
    const row = this.#repo.get('get_operation', operationId)
    if (row === undefined || stateOf(row) !== 'awaiting_connection') return false
    const deviceId = str(row, 'device_id')
    const target = optionalStr(row, 'target_digest') ?? optionalStr(row, 'release_digest')
    if (target === undefined) return false
    if (!this.#brokerActive(deviceId, target)) return false
    this.#finishSuccess(row, target)
    return true
  }

  #finishSuccess(row: Row, targetDigest: string): void {
    const operationId = str(row, 'id')
    const deviceId = str(row, 'device_id')
    const kind = str(row, 'kind') as DeploymentKind
    const previous = optionalStr(row, 'expected_current_digest') ?? optionalStr(row, 'previous_release_digest')
    const cleanup = kind === 'uninstall' ? cleanupOf(row) : 'unverified'
    const at = this.#at()
    this.store.withTx(() => {
      const current = this.#required(operationId)
      if (stateOf(current) === 'succeeded') return
      this.#repo.run(
        'update_operation',
        'succeeded',
        'succeeded',
        targetDigest,
        previous ?? null,
        str(current, 'steps_json'),
        null,
        at,
        operationId,
      )
      this.#repo.run(
        'update_operation_projection',
        'succeeded',
        'succeeded',
        Number(current.phase_seq ?? 0),
        cleanup,
        null,
        at,
        operationId,
      )
      this.store.audit(
        `device:${deviceId}`,
        'deployment.succeeded',
        `operation:${operationId}`,
        {
          kind,
          state: 'succeeded',
          targetDigest,
          previousDigest: previous ?? null,
          cleanupState: cleanup,
        },
      )
    })
  }

  #latestReleaseDigest(deviceId: string): string | undefined {
    const row = this.#repo.get('latest_settled_operation_for_device', deviceId)
    const recorded =
      row === undefined
        ? undefined
        : optionalStr(row, 'target_digest') ?? optionalStr(row, 'release_digest')
    return recorded ?? this.#activeReleaseDigest?.(deviceId)
  }

  #required(operationId: string): Row {
    const row = this.#repo.get('get_operation', operationId)
    if (row === undefined) {
      throw new DeviceError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
        operationId,
      })
    }
    return row
  }

  #toView(row: Row): DeploymentOperationView {
    const state = stateOf(row)
    return {
      id: str(row, 'id'),
      deviceId: str(row, 'device_id'),
      kind: str(row, 'kind') as DeploymentKind,
      requestKey: str(row, 'request_key'),
      requestHash: str(row, 'request_hash'),
      state,
      phase: str(row, 'phase'),
      phaseSeq: Number(row.phase_seq ?? 0),
      cleanupState: cleanupOf(row),
      ...(optionalStr(row, 'release_digest') === undefined
        ? {}
        : { releaseDigest: optionalStr(row, 'release_digest') }),
      ...(optionalStr(row, 'previous_release_digest') === undefined
        ? {}
        : { previousReleaseDigest: optionalStr(row, 'previous_release_digest') }),
      ...(optionalStr(row, 'target_digest') === undefined
        ? {}
        : { targetDigest: optionalStr(row, 'target_digest') }),
      ...(optionalStr(row, 'manifest_digest') === undefined
        ? {}
        : { manifestDigest: optionalStr(row, 'manifest_digest') }),
      ...(optionalStr(row, 'expected_current_digest') === undefined
        ? {}
        : { expectedCurrentDigest: optionalStr(row, 'expected_current_digest') }),
      expectedStateVersion: Number(row.expected_state_version ?? 0),
      ...(optionalInt(row, 'identity_generation') === undefined
        ? {}
        : { identityGeneration: optionalInt(row, 'identity_generation') }),
      ...(optionalInt(row, 'approval_revision') === undefined
        ? {}
        : { approvalRevision: optionalInt(row, 'approval_revision') }),
      ...(optionalStr(row, 'maintenance_epoch') === undefined
        ? {}
        : { maintenanceEpoch: optionalStr(row, 'maintenance_epoch') }),
      ...(optionalStr(row, 'deadline') === undefined
        ? {}
        : { deadline: optionalStr(row, 'deadline') }),
      force: bool(row, 'force'),
      purge: bool(row, 'purge'),
      ...(optionalStr(row, 'rotation_policy') === undefined
        ? {}
        : {
            rotationPolicy: optionalStr(row, 'rotation_policy') as
              | 'keep-key'
              | 'new-key',
          }),
      ...(row.reboot_persistent === null || row.reboot_persistent === undefined
        ? {}
        : { rebootPersistent: Number(row.reboot_persistent) === 1 }),
      createdAt: str(row, 'created_at'),
      updatedAt: str(row, 'updated_at'),
      steps: parseSteps(row.steps_json),
      ...(parseError(row.error_json) === undefined ? {} : { error: parseError(row.error_json) }),
    }
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }

  /** Security time for deadline generation/comparison (never rewinds). */
  #nowMs(): number {
    return this.#clock?.now() ?? this.#now()
  }

  /** Persist the high-water mark before a new maintenance authorization. */
  #assertClock(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertSafe(context)
    } catch (error) {
      throw this.#clockError(error)
    }
  }

  /** Read-only re-check inside the acceptance transaction. */
  #assertClockStill(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertStillSafe(context)
    } catch (error) {
      throw this.#clockError(error)
    }
  }

  #clockError(error: unknown): unknown {
    const guard = error as { code?: string; message?: string; reason?: string }
    if (guard.code === 'CLOCK_UNSAFE') {
      return new DeviceError('CLOCK_UNSAFE', guard.message ?? 'control clock is unsafe', {
        ...(guard.reason === undefined ? {} : { reason: guard.reason }),
        retryable: false,
      })
    }
    return error
  }
}

/** Opaque operation identity (contracts caps ids at 128 chars). */
export function newOperationId(): string {
  return `op_${randomUUID().replaceAll('-', '')}`
}

/** Re-export for callers that only need the active-state predicate. */
export function isActiveDeploymentState(state: OtaOperationState): boolean {
  return ACTIVE_STATES.includes(state)
}

/** Validation helper shared with tests: event/result schemas stay strict. */
export function parseMaintenanceEvent(value: unknown): MaintenanceEventPayload | undefined {
  const parsed = maintenanceEventPayloadSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

export function parseMaintenanceResult(value: unknown): MaintenanceResultPayload | undefined {
  const parsed = maintenanceResultPayloadSchema.safeParse(value)
  return parsed.success ? parsed.data : undefined
}

/** Kept for the metrics/API layer; unused by the OTA state machine. */
export type DeploymentToolStatus = ToolStatus
