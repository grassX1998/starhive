/**
 * Durable supervisor event/result projection onto the operation row.
 *
 * A device-reported success never settles upgrade/rollback; those wait for the
 * target broker to connect. Uninstall narrows the identity to result-only in
 * the same transaction.
 *
 * @module @starhive/control/devices/deployment/projection
 */
import type {
  CleanupState,
  EnvelopeError,
  MaintenanceEventPayload,
  MaintenanceOperationKind,
  MaintenanceResultPayload,
  OtaOperationState,
} from '@starhive/contracts'
import type { Row, StoreService } from '../../core/store/index.js'
import { DeviceError } from '../errors.js'
import {
  cleanupOf,
  errorOf,
  optionalStr,
  stateOf,
  str,
} from './guards.js'
import type { DevicesRepository, PhaseSequenceResult } from './types.js'

export interface DeploymentProjectionDeps {
  readonly store: StoreService
  readonly repo: DevicesRepository
  readonly now: () => number
  readonly certificateNotAfter: ((deviceId: string) => string | undefined) | undefined
  readonly uninstallResultWindowMs: number
  readonly onBusinessRestricted: ((deviceId: string) => void) | undefined
  readonly maybeComplete: (operationId: string) => boolean
}

export class DeploymentProjection {
  readonly #deps: DeploymentProjectionDeps

  constructor(deps: DeploymentProjectionDeps) {
    this.#deps = deps
  }

  applyEvent(deviceId: string, payload: MaintenanceEventPayload): void {
    const row = this.#deps.repo.get('get_operation', payload.operationId)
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
    if (state === 'succeeded' && payload.phase === 'succeeded') {
      // The supervisor finalizes a settled upgrade/rollback on reconcile and
      // reports it as a terminal event. Record the acknowledgement so startup
      // and reconnect recovery stop resending; the projection itself is final.
      if (row.device_finalized_at === null || row.device_finalized_at === undefined) {
        this.#markDeviceFinalized(deviceId, payload.operationId, payload.phaseSeq, at)
      }
      return
    }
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
    this.#deps.store.withTx(() => {
      this.#deps.repo.run(
        'update_operation_projection',
        next,
        next,
        payload.phaseSeq,
        payload.cleanupState ?? cleanupOf(row),
        error === undefined ? null : JSON.stringify(error),
        at,
        payload.operationId,
      )
      this.#refreshDeviceStateVersion(deviceId, payload.stateVersion, at)
      let projected = next
      if (payload.kind === 'uninstall' && next === 'awaiting_final_receipt') {
        const entered = this.#enterResultOnly(row, at)
        if (entered === 'blocked') projected = 'recovery_required'
        restricted = entered === 'entered'
      }
      this.#deps.store.audit(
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
    if (restricted) this.#deps.onBusinessRestricted?.(deviceId)
    this.#deps.maybeComplete(payload.operationId)
  }

  applyResult(deviceId: string, payload: MaintenanceResultPayload): void {
    const row = this.#deps.repo.get('get_operation', payload.operationId)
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
    this.#deps.store.withTx(() => {
      this.#deps.repo.run(
        'update_operation_projection',
        next,
        next,
        payload.phaseSeq,
        cleanup,
        error === undefined ? null : JSON.stringify(error),
        at,
        payload.operationId,
      )
      this.#refreshDeviceStateVersion(deviceId, payload.stateVersion, at)
      if (payload.kind === 'uninstall' && payload.status === 'succeeded') {
        const enrollmentId = optionalStr(row, 'enrollment_id')
        if (enrollmentId !== undefined) {
          this.#deps.repo.run('close_enrollment_business', at, at, enrollmentId)
          restricted = true
        }
      }
      this.#deps.store.audit(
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
    if (restricted) this.#deps.onBusinessRestricted?.(deviceId)
    if (next === 'awaiting_connection') this.#deps.maybeComplete(payload.operationId)
  }

  /**
   * Narrow the identity to the uninstall result-only scope. The window never
   * exceeds 24h and never outlives the certificate; if the remaining validity
   * is too short the operation is held in `recovery_required` instead of
   * pretending the last receipt is reachable.
   */
  #enterResultOnly(row: Row, at: string): 'entered' | 'blocked' | 'skipped' {
    const deps = this.#deps
    const operationId = str(row, 'id')
    const deviceId = str(row, 'device_id')
    const enrollmentId = optionalStr(row, 'enrollment_id')
    if (enrollmentId === undefined) return 'skipped'
    const enrollment = deps.repo.get('get_enrollment', enrollmentId)
    const notAfter =
      deps.certificateNotAfter?.(deviceId) ??
      (enrollment === undefined ? undefined : optionalStr(enrollment, 'not_after'))
    const now = deps.now()
    const expiry =
      notAfter === undefined
        ? now
        : Math.min(now + deps.uninstallResultWindowMs, Date.parse(notAfter) - 60_000)
    if (!Number.isFinite(expiry) || expiry <= now) {
      const error = errorOf(
        'RECOVERY_REQUIRED',
        'the certificate cannot cover the uninstall result-only window; renew the identity',
      )
      deps.repo.run(
        'update_operation_projection',
        'recovery_required',
        'recovery_required',
        Number(row.phase_seq ?? 0),
        cleanupOf(row),
        JSON.stringify(error),
        at,
        operationId,
      )
      deps.store.audit(`device:${deviceId}`, 'deployment.recovery_required', `operation:${operationId}`, {
        kind: 'uninstall',
        reason: 'CERTIFICATE_WINDOW_TOO_SHORT',
      })
      return 'blocked'
    }
    deps.repo.run(
      'set_enrollment_result_only',
      operationId,
      new Date(expiry).toISOString(),
      at,
      enrollmentId,
    )
    deps.store.audit(`device:${deviceId}`, 'deployment.result_only', `operation:${operationId}`, {
      kind: 'uninstall',
      expiresAt: new Date(expiry).toISOString(),
    })
    return 'entered'
  }

  /**
   * Device-reported events/results carry the schema the broker actually runs.
   * Refresh the durable device fact so an upgrade accepted after the report
   * uses the same value (drift correction after a marker change).
   */
  #refreshDeviceStateVersion(deviceId: string, stateVersion: number, at: string): void {
    if (!Number.isSafeInteger(stateVersion) || stateVersion < 0) return
    this.#deps.repo.run('set_device_state_version', stateVersion, at, deviceId)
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

  #markDeviceFinalized(
    deviceId: string,
    operationId: string,
    phaseSeq: number,
    at: string,
  ): void {
    const deps = this.#deps
    deps.store.withTx(() => {
      deps.repo.run('mark_operation_device_finalized', at, operationId)
      deps.store.audit(
        `device:${deviceId}`,
        'deployment.device_finalized',
        `operation:${operationId}`,
        { phaseSeq },
      )
    })
  }

  #at(): string {
    return new Date(this.#deps.now()).toISOString()
  }
}
