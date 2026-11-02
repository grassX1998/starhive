/**
 * Deployment operation contracts: ports, option shapes, projections and the
 * state constants the command/observation handlers share.
 *
 * @module @starhive/control/devices/deployment/types
 */
import type {
  CleanupState,
  DeploymentKind,
  DeploymentStep,
  EnvelopeError,
  MaintenanceCommandPayload,
  MaintenanceEventPayload,
  MaintenanceOperationKind,
  MaintenanceReconcileOperation,
  MaintenanceReconcilePayload,
  MaintenanceResultPayload,
  OtaOperationState,
  ToolStatus,
} from '@starhive/contracts'
import type { ClockGuardPort, RepositoryHandle, StoreService } from '../../core/store/index.js'
import type { DEVICES_STATEMENTS } from '../repository.js'

export type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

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

export const MAINTENANCE_DEFAULT_DEADLINE_MS = 24 * 60 * 60 * 1000
/** The capsule must be able to finish while the current certificate is valid. */
export const DEFAULT_CERTIFICATE_WRAP_WINDOW_MS = 60 * 60 * 1000
/** §7.6 caps idempotent result-only re-delivery at 24 hours. */
export const DEFAULT_UNINSTALL_RESULT_WINDOW_MS = 24 * 60 * 60 * 1000

/** Kept for the metrics/API layer; unused by the OTA state machine. */
export type DeploymentToolStatus = ToolStatus
