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
 * The implementation is split into leaf modules under `./deployment/`; this
 * class keeps the assembly and the coordination between them.
 *
 * @module @starhive/control/devices/deployment
 */
import type { StoreService } from '../core/store/index.js'
import { DeploymentCommands } from './deployment/commands.js'
import { DeploymentDispatch } from './deployment/dispatch.js'
import { DeploymentProjection } from './deployment/projection.js'
import { DeploymentRecovery } from './deployment/recovery.js'
import {
  DEFAULT_CERTIFICATE_WRAP_WINDOW_MS,
  DEFAULT_UNINSTALL_RESULT_WINDOW_MS,
} from './deployment/types.js'
import { getOperation, latestOperation, waitForOperation } from './deployment/view.js'
import type {
  DeploymentAcceptInput,
  DeploymentAccepted,
  DeploymentOperationView,
  DeploymentRecoveryReport,
  DeploymentServiceOptions,
  DevicesRepository,
  OtaLifecycleMessage,
} from './deployment/types.js'

export {
  DEFAULT_CERTIFICATE_WRAP_WINDOW_MS,
  DEFAULT_UNINSTALL_RESULT_WINDOW_MS,
} from './deployment/types.js'
export type {
  DeploymentAcceptInput,
  DeploymentAccepted,
  DeploymentOperationView,
  DeploymentRecoveryReport,
  DeploymentServiceOptions,
  DeploymentToolStatus,
  OtaLifecycleMessage,
  OtaLifecyclePort,
  OtaMaintenanceReady,
  OtaReleaseCatalogPort,
  OtaReleaseView,
  PhaseSequenceResult,
  PurgeReferenceFacts,
} from './deployment/types.js'
export {
  isActiveDeploymentState,
  newOperationId,
  parseMaintenanceEvent,
  parseMaintenanceResult,
  unavailableOtaLifecyclePort,
} from './deployment/guards.js'

export class DeploymentService {
  readonly store: StoreService

  readonly #repo: DevicesRepository
  readonly #commands: DeploymentCommands
  readonly #dispatch: DeploymentDispatch
  readonly #projection: DeploymentProjection
  readonly #recovery: DeploymentRecovery

  constructor(options: DeploymentServiceOptions) {
    this.store = options.store
    this.#repo = options.repo
    const now = options.now ?? Date.now
    this.#dispatch = new DeploymentDispatch({
      store: options.store,
      repo: options.repo,
      ota: options.ota,
      brokerActive: options.brokerActive ?? (() => false),
      clock: options.clock,
      now,
      identityGeneration: options.identityGeneration,
      reconcileDevice: (deviceId, enrollmentId) =>
        this.#recovery.reconcileDevice(deviceId, enrollmentId),
      warn: options.warn ?? (() => {}),
    })
    this.#projection = new DeploymentProjection({
      store: options.store,
      repo: options.repo,
      now,
      certificateNotAfter: options.certificateNotAfter,
      uninstallResultWindowMs:
        options.uninstallResultWindowMs ?? DEFAULT_UNINSTALL_RESULT_WINDOW_MS,
      onBusinessRestricted: options.onBusinessRestricted,
      maybeComplete: (operationId) => this.#dispatch.maybeComplete(operationId),
    })
    this.#recovery = new DeploymentRecovery({
      repo: options.repo,
      ota: options.ota,
      identityGeneration: options.identityGeneration,
      now,
      dispatchQueued: (row, maintenanceEpoch) =>
        this.#dispatch.dispatchQueued(row, maintenanceEpoch),
    })
    this.#commands = new DeploymentCommands({
      store: options.store,
      repo: options.repo,
      releaseCatalog: options.releaseCatalog,
      activeReleaseDigest: options.activeReleaseDigest,
      identityGeneration: options.identityGeneration,
      now,
      clock: options.clock,
      managedReferences: options.managedReferences,
      certificateNotAfter: options.certificateNotAfter,
      certificateWrapWindowMs:
        options.certificateWrapWindowMs ?? DEFAULT_CERTIFICATE_WRAP_WINDOW_MS,
      autoExecute: options.autoExecute !== false,
      execute: (operationId) => {
        void this.execute(operationId)
      },
    })
  }

  // -------------------------------------------------------------------------
  // acceptance
  // -------------------------------------------------------------------------

  /** Idempotent acceptance; a replay with the same hash returns the same row. */
  accept(input: DeploymentAcceptInput): DeploymentAccepted {
    return this.#commands.accept(input)
  }

  /**
   * Retry a settled failure as a new operation sharing the target facts. A new
   * requestKey is required: the old one stays an immutable acceptance record.
   */
  retry(operationId: string, requestKey: string, requestHash: string): DeploymentAccepted {
    return this.#commands.retry(operationId, requestKey, requestHash)
  }

  upgrade(
    deviceId: string,
    toolchainManifestId: string,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    return this.#commands.upgrade(deviceId, toolchainManifestId, requestKey, requestHash)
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
    return this.#commands.rollback(deviceId, releaseDigest, requestKey, requestHash)
  }

  uninstall(
    deviceId: string,
    purge: boolean,
    requestKey: string,
    requestHash: string,
  ): DeploymentAccepted {
    return this.#commands.uninstall(deviceId, purge, requestKey, requestHash)
  }

  rotateIdentity(
    deviceId: string,
    expectedRevision: number,
    expectedFingerprint: string,
    requestKey: string,
    requestHash: string,
    policy: 'keep-key' | 'new-key' = 'new-key',
  ): DeploymentAccepted {
    return this.#commands.rotateIdentity(
      deviceId,
      expectedRevision,
      expectedFingerprint,
      requestKey,
      requestHash,
      policy,
    )
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  get(operationId: string): DeploymentOperationView | undefined {
    return getOperation(this.#repo, operationId)
  }

  latestForDevice(deviceId: string): DeploymentOperationView | undefined {
    return latestOperation(this.#repo, deviceId)
  }

  /** Await a settled state; used by tests and by API-adjacent callers. */
  async waitFor(operationId: string, timeoutMs = 2_000): Promise<DeploymentOperationView> {
    return waitForOperation(this.#repo, operationId, timeoutMs)
  }

  // -------------------------------------------------------------------------
  // execution
  // -------------------------------------------------------------------------

  /** Dispatch one queued maintenance command; never a blind replay. */
  async execute(operationId: string): Promise<void> {
    return this.#dispatch.execute(operationId)
  }

  /**
   * Complete operations waiting for the target broker's mTLS connection.
   * Only `brokerActive(deviceId, targetDigest)` advances the record.
   */
  async settleAwaitingConnections(limit = 100): Promise<number> {
    return this.#dispatch.settleAwaitingConnections(limit)
  }

  /**
   * Startup recovery: send metadata-only reconciliation for active operations.
   * No command is resent; an unknown epoch defers until the supervisor ready
   * handshake supplies one.
   */
  async recoverPending(limit = 100): Promise<DeploymentRecoveryReport> {
    return this.#recovery.recoverPending(limit)
  }

  /**
   * Cancel a not-yet-activated operation. The operation record is preserved;
   * cached downloads and the last-good release are never deleted here.
   *
   * Activation/installation/rollback run to their defined safe point instead:
   * those states answer `OPERATION_BUSY` and keep the slot.
   */
  cancel(operationId: string, requestKey: string, requestHash: string): DeploymentOperationView {
    return this.#commands.cancel(operationId, requestKey, requestHash)
  }

  // -------------------------------------------------------------------------
  // maintenance observation
  // -------------------------------------------------------------------------

  /** Entry point for the real port's durable/volatile message stream. */
  handleOtaMessage(message: OtaLifecycleMessage): void {
    if (message.type === 'ready') {
      this.#recovery.handleReady(message)
      return
    }
    if (message.type === 'event') {
      this.#projection.applyEvent(message.deviceId, message.payload)
      return
    }
    this.#projection.applyResult(message.deviceId, message.payload)
  }
}
