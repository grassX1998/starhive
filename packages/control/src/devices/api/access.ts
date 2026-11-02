/**
 * Access checks shared by the device governance handlers: policy decisions
 * plus the narrow lookup helpers the endpoint families reuse.
 *
 * These helpers take only the dependency they need; no handler receives a
 * catch-all service context.
 *
 * @module @starhive/control/devices/api/access
 */
import type { Principal, WorkspaceDto } from '@starhive/contracts'
import type { PolicyService } from '../../core/policy/index.js'
import type { DeviceService } from '../service.js'
import { DeviceApiError, type DeviceRelayPort } from './types.js'

/** Bound policy check; throws `DeviceApiError` with the stable denial code. */
export type Authorize = (action: string, scope?: Record<string, unknown>) => void

export function createAuthorize(policy: PolicyService, principal: Principal): Authorize {
  return (action, scope = {}) => {
    const decision = policy.authorize(principal, action, scope)
    if (!decision.allowed) {
      throw new DeviceApiError(decision.code ?? 'POLICY_DENIED', decision.reason, {
        action,
      })
    }
  }
}

export function requireV2(
  devices: DeviceService,
  deviceId: string,
): NonNullable<ReturnType<DeviceService['getV2']>> {
  const device = devices.getV2(deviceId)
  if (device === undefined) {
    throw new DeviceApiError('DEVICE_NOT_FOUND', 'device does not exist', { deviceId })
  }
  return device
}

export function requireRelay(relay: DeviceRelayPort | undefined): DeviceRelayPort {
  if (relay === undefined) {
    throw new DeviceApiError(
      'TRANSPORT_UNSUPPORTED',
      'device query relay is not mounted; this surface requires the v2 transport',
      {},
    )
  }
  return relay
}

export function findWorkspace(
  devices: DeviceService,
  deviceId: string,
  workspaceId: string,
): WorkspaceDto {
  const workspace = devices
    .listWorkspaces(deviceId)
    .find((candidate) => candidate.id === workspaceId)
  if (workspace === undefined) {
    throw new DeviceApiError('WORKSPACE_NOT_FOUND', 'workspace is not registered on the device', {
      deviceId,
      workspaceId,
    })
  }
  return workspace
}
