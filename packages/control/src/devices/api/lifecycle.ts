/**
 * Deployment operation command handlers (`deployments/*` and identity rotation).
 *
 * @module @starhive/control/devices/api/lifecycle
 */
import type { DeviceService } from '../service.js'
import type { Authorize } from './access.js'
import {
  operationSchema,
  parse,
  requestHash,
  retrySchema,
  rollbackSchema,
  rotateSchema,
  uninstallSchema,
  upgradeSchema,
} from './schemas.js'
import { DeviceApiError } from './types.js'

export interface LifecycleDeps {
  readonly devices: DeviceService
  readonly authorize: Authorize
}

export function deploymentGet(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(operationSchema, payload, 'deployments/get')
  deps.authorize('device.view')
  const operation = deps.devices.deployments.get(input.operationId)
  if (operation === undefined) {
    throw new DeviceApiError('OPERATION_NOT_FOUND', 'deployment operation does not exist', {
      operationId: input.operationId,
    })
  }
  return operation
}

export function deploymentRetry(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(retrySchema, payload, 'deployments/retry')
  deps.authorize('device.deploy')
  return deps.devices.deployments
    .retry(
      input.operationId,
      input.requestKey,
      requestHash({ endpoint: 'deployments/retry', operationId: input.operationId }),
    )
    .operation
}

export function deploymentUpgrade(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(upgradeSchema, payload, 'deployments/upgrade')
  deps.authorize('device.deploy')
  return deps.devices.deployments
    .upgrade(
      input.deviceId,
      input.toolchainManifestId,
      input.requestKey,
      requestHash({
        endpoint: 'deployments/upgrade',
        deviceId: input.deviceId,
        toolchainManifestId: input.toolchainManifestId,
      }),
    )
    .operation
}

export function deploymentRollback(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(rollbackSchema, payload, 'deployments/rollback')
  deps.authorize('device.deploy')
  return deps.devices.deployments
    .rollback(
      input.deviceId,
      input.releaseDigest,
      input.requestKey,
      requestHash({
        endpoint: 'deployments/rollback',
        deviceId: input.deviceId,
        releaseDigest: input.releaseDigest,
      }),
    )
    .operation
}

export function deploymentUninstall(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(uninstallSchema, payload, 'deployments/uninstall')
  deps.authorize('device.deploy')
  return deps.devices.deployments
    .uninstall(
      input.deviceId,
      input.purge,
      input.requestKey,
      requestHash({
        endpoint: 'deployments/uninstall',
        deviceId: input.deviceId,
        purge: input.purge,
      }),
    )
    .operation
}

export function rotateIdentity(deps: LifecycleDeps, payload: unknown): unknown {
  const input = parse(rotateSchema, payload, 'devices/rotate-identity')
  deps.authorize('device.deploy')
  return deps.devices.deployments
    .rotateIdentity(
      input.deviceId,
      input.expectedRevision,
      input.expectedFingerprint,
      input.requestKey,
      requestHash({
        endpoint: 'devices/rotate-identity',
        deviceId: input.deviceId,
        expectedRevision: input.expectedRevision,
        expectedFingerprint: input.expectedFingerprint.toLowerCase(),
        policy: input.policy ?? 'new-key',
      }),
      input.policy ?? 'new-key',
    )
    .operation
}
