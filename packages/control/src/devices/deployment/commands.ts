/**
 * Deployment command acceptance: idempotent acceptance, retry, upgrade,
 * rollback, uninstall, identity rotation and pre-activation cancellation.
 *
 * Every mutation still runs inside the caller's store transaction; this module
 * only orchestrates the durable rows.
 *
 * @module @starhive/control/devices/deployment/commands
 */
import type { DeploymentKind, OtaOperationState } from '@starhive/contracts'
import type { ClockGuardPort, StoreService } from '../../core/store/index.js'
import { DeviceError } from '../errors.js'
import {
  assertApproved,
  assertCertificateCoversWrap,
  assertPurgeReferences,
  bool,
  cleanupOf,
  errorOf,
  isMaintenanceKind,
  newOperationId,
  nowMs,
  optionalInt,
  optionalStr,
  stateOf,
  str,
} from './guards.js'
import {
  MAINTENANCE_DEFAULT_DEADLINE_MS,
  type DeploymentAcceptInput,
  type DeploymentAccepted,
  type DeploymentOperationView,
  type DevicesRepository,
  type OtaReleaseCatalogPort,
  type PurgeReferenceFacts,
} from './types.js'
import { latestReleaseDigest, requiredOperation, toView } from './view.js'

export interface DeploymentCommandsDeps {
  readonly store: StoreService
  readonly repo: DevicesRepository
  readonly releaseCatalog: OtaReleaseCatalogPort | undefined
  readonly activeReleaseDigest: ((deviceId: string) => string | undefined) | undefined
  readonly identityGeneration: ((deviceId: string) => number | undefined) | undefined
  readonly now: () => number
  readonly clock: ClockGuardPort | undefined
  readonly managedReferences: ((deviceId: string) => PurgeReferenceFacts | undefined) | undefined
  readonly certificateNotAfter: ((deviceId: string) => string | undefined) | undefined
  readonly certificateWrapWindowMs: number
  readonly autoExecute: boolean
  /** Background dispatch hook, called after the acceptance transaction commits. */
  readonly execute: (operationId: string) => void
}

export class DeploymentCommands {
  readonly #deps: DeploymentCommandsDeps

  constructor(deps: DeploymentCommandsDeps) {
    this.#deps = deps
  }

  // -------------------------------------------------------------------------
  // acceptance
  // -------------------------------------------------------------------------

  /** Idempotent acceptance; a replay with the same hash returns the same row. */
  accept(input: DeploymentAcceptInput): DeploymentAccepted {
    this.#assertClock('deployment.accept')
    try {
      return this.#accept(input)
    } finally {
      this.#settleClock('deployment.accept')
    }
  }

  #accept(input: DeploymentAcceptInput): DeploymentAccepted {
    const at = this.#at()
    const deps = this.#deps
    const outcome = deps.store.withTx(() => {
      this.#assertClockStill('deployment.accept')
      const existing = deps.repo.get('get_operation_by_key', input.requestKey)
      if (existing !== undefined) {
        const requestHash = str(existing, 'request_hash')
        if (requestHash !== input.requestHash) {
          throw new DeviceError(
            'OPERATION_CONFLICT',
            'requestKey was already used with a different request hash',
            { requestKey: input.requestKey, operationId: str(existing, 'id') },
          )
        }
        return { created: false as const, operation: toView(existing) }
      }

      const device = deps.repo.get('get_device', input.deviceId)
      if (device === undefined) {
        throw new DeviceError('DEVICE_NOT_FOUND', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      const enrollment = deps.repo.get('find_latest_enrollment', input.deviceId)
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

      const active = deps.repo.get('find_active_operation', input.deviceId)
      if (active !== undefined) {
        throw new DeviceError(
          'OPERATION_BUSY',
          'another deployment operation is still running for this device',
          { deviceId: input.deviceId, operationId: str(active, 'id'), state: str(active, 'state') },
        )
      }

      // The broker's register/marker report is the only authoritative schema
      // fact. An upgrade carries it as the optimistic expectation; a device
      // that has never reported (older broker) cannot start a forward upgrade.
      const deviceStateVersion = optionalInt(device, 'state_version')
      const expectedStateVersion =
        deviceStateVersion !== undefined && deviceStateVersion >= 0
          ? deviceStateVersion
          : undefined
      if (input.kind === 'upgrade' && expectedStateVersion === undefined) {
        throw new DeviceError(
          'STATE_VERSION_UNKNOWN',
          'the device has not reported its schema version; upgrade it to a release that reports the broker marker (or reinstall) before retrying',
          { deviceId: input.deviceId },
        )
      }

      const operationId = newOperationId()
      const enrollmentId = str(enrollment, 'enrollment_id')
      const previousOperation = deps.repo.get('latest_operation_for_device', input.deviceId)
      const identityGeneration =
        input.identityGeneration ??
        deps.identityGeneration?.(input.deviceId) ??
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
          ? latestReleaseDigest(deps.repo, deps.activeReleaseDigest, input.deviceId)
          : undefined)
      const deadline =
        input.deadline ??
        new Date(nowMs(deps.clock, deps.now) + MAINTENANCE_DEFAULT_DEADLINE_MS).toISOString()
      const cleanupState =
        input.cleanupState ?? (input.kind === 'uninstall' ? 'pending' : 'unverified')

      deps.repo.run(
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
      deps.repo.run(
        'update_operation_ota',
        identityGeneration,
        approvalRevision,
        null,
        expectedCurrentDigest ?? null,
        targetDigest ?? null,
        input.manifestDigest ?? null,
        expectedStateVersion ?? 0,
        0,
        cleanupState,
        deadline,
        input.force === true ? 1 : 0,
        at,
        operationId,
      )
      if (input.rotationPolicy !== undefined) {
        deps.repo.run(
          'set_operation_rotation_policy',
          input.rotationPolicy,
          at,
          operationId,
        )
      }
      deps.store.audit(
        `device:${input.deviceId}`,
        'deployment.accept',
        `operation:${operationId}`,
        {
          kind: input.kind,
          requestKey: input.requestKey,
          requestHash: input.requestHash,
        },
      )
      const row = deps.repo.get('get_operation', operationId)
      if (row === undefined) throw new Error('deployment operation insert did not persist')
      return { created: true as const, operation: toView(row) }
    })

    if (outcome.created && deps.autoExecute && isMaintenanceKind(outcome.operation.kind)) {
      queueMicrotask(() => {
        deps.execute(outcome.operation.id)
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
    assertApproved(this.#deps.repo, deviceId)
    const target = this.#deps.releaseCatalog?.byManifestId(toolchainManifestId)
    if (target === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the requested release is not published',
        { deviceId, toolchainManifestId },
      )
    }
    const current = latestReleaseDigest(
      this.#deps.repo,
      this.#deps.activeReleaseDigest,
      deviceId,
    )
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
    assertApproved(this.#deps.repo, deviceId)
    const current = latestReleaseDigest(
      this.#deps.repo,
      this.#deps.activeReleaseDigest,
      deviceId,
    )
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
    const target = this.#deps.releaseCatalog?.byReleaseDigest(releaseDigest)
    if (target === undefined) {
      throw new DeviceError(
        'TOOLCHAIN_UNAVAILABLE',
        'the rollback target release is not published',
        { deviceId, releaseDigest },
      )
    }
    const currentRelease = this.#deps.releaseCatalog?.byReleaseDigest(current)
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
    assertApproved(this.#deps.repo, deviceId)
    if (purge) assertPurgeReferences(this.#deps.managedReferences, deviceId)
    // §13: the certificate must cover the capsule wrap-up window before the
    // identity is narrowed to result-only; otherwise renew (WP09) or refuse.
    assertCertificateCoversWrap(this.#deps, deviceId)
    const deadline = new Date(
      nowMs(this.#deps.clock, this.#deps.now) + MAINTENANCE_DEFAULT_DEADLINE_MS,
    ).toISOString()
    return this.accept({
      deviceId,
      kind: 'uninstall',
      requestKey,
      requestHash,
      purge,
      deadline,
      expectedCurrentDigest: latestReleaseDigest(
        this.#deps.repo,
        this.#deps.activeReleaseDigest,
        deviceId,
      ),
    })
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
    assertApproved(this.#deps.repo, deviceId)
    const enrollment = this.#deps.repo.get('find_latest_enrollment', deviceId)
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
      expectedCurrentDigest: latestReleaseDigest(
        this.#deps.repo,
        this.#deps.activeReleaseDigest,
        deviceId,
      ),
      rotationPolicy: policy,
    })
  }

  /**
   * Cancel a not-yet-activated operation. The operation record is preserved;
   * cached downloads and the last-good release are never deleted here.
   *
   * Activation/installation/rollback run to their defined safe point instead:
   * those states answer `OPERATION_BUSY` and keep the slot.
   */
  cancel(operationId: string, requestKey: string, requestHash: string): DeploymentOperationView {
    const deps = this.#deps
    deps.store.withTx(() => {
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
      deps.repo.run(
        'update_operation_projection',
        'failed',
        'failed',
        Number(row.phase_seq ?? 0),
        cleanupOf(row),
        JSON.stringify(error),
        at,
        operationId,
      )
      deps.store.audit(
        `device:${str(row, 'device_id')}`,
        'deployment.cancel',
        `operation:${operationId}`,
        { kind: str(row, 'kind'), requestKey, requestHash, previousState: state },
      )
    })
    return toView(this.#required(operationId))
  }

  #replayOrConflict(requestKey: string, requestHash: string): DeploymentAccepted | undefined {
    const existing = this.#deps.repo.get('get_operation_by_key', requestKey)
    if (existing === undefined) return undefined
    if (str(existing, 'request_hash') !== requestHash) {
      throw new DeviceError(
        'OPERATION_CONFLICT',
        'requestKey was already used with a different request hash',
        { requestKey, operationId: str(existing, 'id') },
      )
    }
    return { created: false, operation: toView(existing) }
  }

  #required(operationId: string) {
    return requiredOperation(this.#deps.repo, operationId)
  }

  #at(): string {
    return new Date(this.#deps.now()).toISOString()
  }

  /** Persist the high-water mark before a new maintenance authorization. */
  #assertClock(context: string): void {
    if (this.#deps.clock === undefined) return
    try {
      this.#deps.clock.assertSafe(context)
    } catch (error) {
      throw this.#clockError(error)
    }
  }

  /** Read-only re-check inside the acceptance transaction. */
  #assertClockStill(context: string): void {
    if (this.#deps.clock === undefined) return
    try {
      this.#deps.clock.assertStillSafe(context)
    } catch (error) {
      throw this.#clockError(error)
    }
  }

  /** Close the acceptance authorization window after the transaction settled. */
  #settleClock(context: string): void {
    this.#deps.clock?.settle(context)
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
