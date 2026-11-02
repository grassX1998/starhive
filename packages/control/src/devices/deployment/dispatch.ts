/**
 * Queued-command dispatch and success completion.
 *
 * `succeeded` is derived only from the target digest's broker becoming active;
 * a supervisor event never substitutes for that fact.
 *
 * @module @starhive/control/devices/deployment/dispatch
 */
import {
  maintenanceCommandPayloadSchema,
  type DeploymentKind,
  type MaintenanceCommandPayload,
} from '@starhive/contracts'
import type { ClockGuardPort, Row, StoreService } from '../../core/store/index.js'
import { DeviceError } from '../errors.js'
import {
  bool,
  cleanupOf,
  isMaintenanceKind,
  nowMs,
  optionalInt,
  optionalStr,
  stateOf,
  str,
} from './guards.js'
import type { DevicesRepository, OtaLifecyclePort } from './types.js'
import { requiredOperation } from './view.js'

export interface DeploymentDispatchDeps {
  readonly store: StoreService
  readonly repo: DevicesRepository
  readonly ota: OtaLifecyclePort
  readonly brokerActive: (deviceId: string, targetDigest: string) => boolean
  readonly clock: ClockGuardPort | undefined
  readonly now: () => number
  readonly identityGeneration: ((deviceId: string) => number | undefined) | undefined
  /** Push the settled row so the supervisor can retire the intent and unlock. */
  readonly reconcileDevice?: (deviceId: string, enrollmentId: string) => boolean
  readonly warn: (message: string, detail?: Record<string, unknown>) => void
}

export class DeploymentDispatch {
  readonly #deps: DeploymentDispatchDeps

  constructor(deps: DeploymentDispatchDeps) {
    this.#deps = deps
  }

  // -------------------------------------------------------------------------
  // execution
  // -------------------------------------------------------------------------

  /** Dispatch one queued maintenance command; never a blind replay. */
  async execute(operationId: string): Promise<void> {
    try {
      const row = this.#deps.repo.get('get_operation', operationId)
      if (row === undefined) return
      const state = stateOf(row)
      if (state === 'awaiting_connection') {
        this.maybeComplete(operationId)
        return
      }
      if (state !== 'queued') return
      if (!isMaintenanceKind(str(row, 'kind') as DeploymentKind)) return
      const epoch = this.#epochForRow(row)
      if (epoch === undefined) return
      this.dispatchQueued(row, epoch)
    } catch (error) {
      this.#deps.warn(
        '[starhive-devices] OTA dispatch failed before the port settled',
        {
          operationId,
          code: error instanceof DeviceError ? error.code : 'OTA_DISPATCH_FAILED',
        },
      )
    }
  }

  /**
   * Complete operations waiting for the target broker's mTLS connection.
   * Only `brokerActive(deviceId, targetDigest)` advances the record.
   */
  async settleAwaitingConnections(limit = 100): Promise<number> {
    const rows = this.#deps.repo.all('list_unsettled_operations', limit)
    let settled = 0
    for (const row of rows) {
      if (stateOf(row) !== 'awaiting_connection') continue
      if (this.maybeComplete(str(row, 'id'))) settled += 1
    }
    return settled
  }

  // -------------------------------------------------------------------------
  // dispatch / completion
  // -------------------------------------------------------------------------

  #epochForRow(row: Row): string | undefined {
    const recorded = optionalStr(row, 'maintenance_epoch')
    if (recorded !== undefined) return recorded
    const enrollmentId = optionalStr(row, 'enrollment_id')
    if (enrollmentId === undefined) return undefined
    return this.#deps.ota.maintenanceEpoch?.(str(row, 'device_id'), enrollmentId)
  }

  dispatchQueued(row: Row, maintenanceEpoch: string): boolean {
    const deps = this.#deps
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    const kind = str(row, 'kind') as DeploymentKind
    if (enrollmentId === undefined || !isMaintenanceKind(kind)) return false
    const enrollment = deps.repo.get('find_latest_enrollment', deviceId)
    const approvalRevision =
      enrollment === undefined ? Number(row.approval_revision ?? 0) : Number(enrollment.revision)
    const identityGeneration =
      deps.identityGeneration?.(deviceId) ??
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
      if (deps.clock !== undefined) deps.clock.assertSafe('deployment.dispatch')
      const deadline = optionalStr(row, 'deadline')
      if (deadline !== undefined) {
        const expiresAt = Date.parse(deadline)
        if (Number.isFinite(expiresAt) && expiresAt <= nowMs(deps.clock, deps.now)) return false
      }
      sent = deps.ota.sendMaintenanceCommand(command)
    } catch {
      sent = false
    } finally {
      // The authorization window opened by assertSafe() has no following clock
      // check in this path; close it on success and failure alike.
      deps.clock?.settle('deployment.dispatch')
    }
    if (!sent) return false
    deps.store.withTx(() => {
      deps.repo.run('set_operation_maintenance_epoch', maintenanceEpoch, this.#at(), command.operationId)
      deps.store.audit(
        `device:${deviceId}`,
        'deployment.dispatched',
        `operation:${command.operationId}`,
        { kind, maintenanceEpoch },
      )
    })
    return true
  }

  maybeComplete(operationId: string): boolean {
    const row = this.#deps.repo.get('get_operation', operationId)
    if (row === undefined || stateOf(row) !== 'awaiting_connection') return false
    const deviceId = str(row, 'device_id')
    const target = optionalStr(row, 'target_digest') ?? optionalStr(row, 'release_digest')
    if (target === undefined) return false
    if (!this.#deps.brokerActive(deviceId, target)) return false
    this.#finishSuccess(row, target)
    return true
  }

  #finishSuccess(row: Row, targetDigest: string): void {
    const deps = this.#deps
    const operationId = str(row, 'id')
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    const kind = str(row, 'kind') as DeploymentKind
    const previous = optionalStr(row, 'expected_current_digest') ?? optionalStr(row, 'previous_release_digest')
    const cleanup = kind === 'uninstall' ? cleanupOf(row) : 'unverified'
    const at = this.#at()
    deps.store.withTx(() => {
      const current = requiredOperation(deps.repo, operationId)
      if (stateOf(current) === 'succeeded') return
      deps.repo.run(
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
      deps.repo.run(
        'update_operation_projection',
        'succeeded',
        'succeeded',
        Number(current.phase_seq ?? 0),
        cleanup,
        null,
        at,
        operationId,
      )
      deps.store.audit(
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
    // Control settled from the target broker becoming active, but the
    // supervisor only retires its intent on a reconcile. Push the settled row
    // now; the frame is durable and clock-exempt, and an offline device keeps
    // the row unacknowledged so the next ready/startup pass resends it.
    if ((kind === 'upgrade' || kind === 'rollback') && enrollmentId !== undefined) {
      try {
        deps.reconcileDevice?.(deviceId, enrollmentId)
      } catch {
        deps.warn('[starhive-devices] post-settle reconcile failed', {
          operationId,
          kind,
        })
      }
    }
  }

  #at(): string {
    return new Date(this.#deps.now()).toISOString()
  }
}
