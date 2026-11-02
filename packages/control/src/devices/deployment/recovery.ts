/**
 * Startup and maintenance-ready recovery: metadata-only reconciliation and
 * dispatch of operations that were never handed to a supervisor.
 *
 * @module @starhive/control/devices/deployment/recovery
 */
import type {
  DeploymentKind,
  MaintenanceOperationKind,
  MaintenanceReconcileOperation,
  MaintenanceReconcilePayload,
} from '@starhive/contracts'
import type { Row } from '../../core/store/index.js'
import {
  isMaintenanceKind,
  optionalInt,
  optionalStr,
  stateOf,
  str,
} from './guards.js'
import type {
  DeploymentRecoveryReport,
  DevicesRepository,
  OtaLifecyclePort,
  OtaMaintenanceReady,
} from './types.js'

export interface DeploymentRecoveryDeps {
  readonly repo: DevicesRepository
  readonly ota: OtaLifecyclePort
  readonly identityGeneration: ((deviceId: string) => number | undefined) | undefined
  readonly now: () => number
  readonly dispatchQueued: (row: Row, maintenanceEpoch: string) => boolean
}

export class DeploymentRecovery {
  readonly #deps: DeploymentRecoveryDeps

  constructor(deps: DeploymentRecoveryDeps) {
    this.#deps = deps
  }

  /**
   * Startup recovery: send metadata-only reconciliation for active operations
   * and for settled upgrade/rollback rows whose device never acknowledged the
   * terminal fact. No command is resent; an unknown epoch defers until the
   * supervisor ready handshake supplies one.
   */
  async recoverPending(limit = 100): Promise<DeploymentRecoveryReport> {
    const deps = this.#deps
    const active = deps.repo.all('list_unsettled_operations', limit)
    const settled = deps.repo.all('list_pending_settlement_operations', limit)
    const operationIds = new Set<string>()
    const deviceIds = new Set<string>()
    for (const row of [...active, ...settled]) {
      if (!isMaintenanceKind(str(row, 'kind') as DeploymentKind)) continue
      const operationId = str(row, 'id')
      if (operationIds.has(operationId)) continue
      operationIds.add(operationId)
      deviceIds.add(str(row, 'device_id'))
    }
    let reconciled = 0
    let deferred = 0
    for (const deviceId of deviceIds) {
      const deviceRows = this.#reconcileRows(deviceId)
      const enrollmentId = optionalStr(deviceRows[0] ?? {}, 'enrollment_id')
      if (enrollmentId === undefined) {
        deferred += 1
        continue
      }
      const epoch = deps.ota.maintenanceEpoch?.(deviceId, enrollmentId)
      if (epoch === undefined) {
        deferred += 1
        continue
      }
      if (this.#reconcileDevice(deviceId, enrollmentId, epoch, deviceRows)) reconciled += 1
      else deferred += 1
    }
    return { examined: operationIds.size, reconciled, deferred }
  }

  handleReady(message: OtaMaintenanceReady): void {
    const deps = this.#deps
    const maintenanceRows = this.#reconcileRows(message.deviceId)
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
      deps.dispatchQueued(row, message.maintenanceEpoch)
    }
  }

  /**
   * Push the current reconcile facts for one device after a live settlement or
   * a retry. Returns `false` when the supervisor is offline; the settled row
   * stays unacknowledged and the next ready/startup pass resends it.
   */
  reconcileDevice(deviceId: string, enrollmentId: string): boolean {
    const deps = this.#deps
    const rows = this.#reconcileRows(deviceId)
    if (rows.length === 0) return false
    const epoch = deps.ota.maintenanceEpoch?.(deviceId, enrollmentId)
    if (epoch === undefined) return false
    return this.#reconcileDevice(deviceId, enrollmentId, epoch, rows)
  }

  /** Active operations plus settled upgrade/rollback rows not yet finalized. */
  #reconcileRows(deviceId: string): readonly Row[] {
    return this.#deps.repo
      .all('list_reconcile_operations_for_device', deviceId)
      .filter((row) => isMaintenanceKind(str(row, 'kind') as DeploymentKind))
  }

  #reconcileDevice(
    deviceId: string,
    enrollmentId: string,
    maintenanceEpoch: string,
    rows: readonly Row[],
  ): boolean {
    const deps = this.#deps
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
    const enrollment = deps.repo.get('find_latest_enrollment', deviceId)
    const approvalRevision =
      enrollment === undefined ? Number(latest?.approval_revision ?? 0) : Number(enrollment.revision)
    const identityGeneration =
      deps.identityGeneration?.(deviceId) ??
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
      generatedAt: new Date(deps.now()).toISOString(),
    }
    try {
      return deps.ota.reconcile(payload)
    } catch {
      return false
    }
  }
}
