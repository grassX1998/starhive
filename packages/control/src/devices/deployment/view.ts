/**
 * Durable row → public projection reads for deployment operations.
 *
 * @module @starhive/control/devices/deployment/view
 */
import type { DeploymentKind } from '@starhive/contracts'
import type { Row } from '../../core/store/index.js'
import { DeviceError } from '../errors.js'
import {
  SETTLED_STATES,
  bool,
  cleanupOf,
  optionalInt,
  optionalStr,
  parseError,
  parseSteps,
  stateOf,
  str,
} from './guards.js'
import type { DeploymentOperationView, DevicesRepository } from './types.js'

export function toView(row: Row): DeploymentOperationView {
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

export function getOperation(
  repo: DevicesRepository,
  operationId: string,
): DeploymentOperationView | undefined {
  const row = repo.get('get_operation', operationId)
  return row === undefined ? undefined : toView(row)
}

export function latestOperation(
  repo: DevicesRepository,
  deviceId: string,
): DeploymentOperationView | undefined {
  const row = repo.get('latest_operation_for_device', deviceId)
  return row === undefined ? undefined : toView(row)
}

/** Await a settled state; used by tests and by API-adjacent callers. */
export async function waitForOperation(
  repo: DevicesRepository,
  operationId: string,
  timeoutMs = 2_000,
): Promise<DeploymentOperationView> {
  // Local waits use monotonic elapsed time: a wall-clock step must not end
  // or extend the wait.
  const startedAt = process.hrtime.bigint()
  for (;;) {
    const operation = getOperation(repo, operationId)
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

export function latestReleaseDigest(
  repo: DevicesRepository,
  activeReleaseDigest: ((deviceId: string) => string | undefined) | undefined,
  deviceId: string,
): string | undefined {
  const row = repo.get('latest_settled_operation_for_device', deviceId)
  const recorded =
    row === undefined
      ? undefined
      : optionalStr(row, 'target_digest') ?? optionalStr(row, 'release_digest')
  return recorded ?? activeReleaseDigest?.(deviceId)
}

export function requiredOperation(repo: DevicesRepository, operationId: string): Row {
  const row = repo.get('get_operation', operationId)
  if (row === undefined) {
    throw new DeviceError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
      operationId,
    })
  }
  return row
}
