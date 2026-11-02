/**
 * Read-only device fact handlers (`devices/metrics`, `devices/tools-status`).
 *
 * @module @starhive/control/devices/api/queries
 */
import type { ToolStatus } from '@starhive/contracts'
import type { DeviceService } from '../service.js'
import { requireV2, type Authorize } from './access.js'
import { metricsSchema, parse, toolsSchema } from './schemas.js'
import { DeviceApiError } from './types.js'

export interface QueryDeps {
  readonly devices: DeviceService
  readonly authorize: Authorize
}

export function metrics(deps: QueryDeps, payload: unknown): unknown {
  const input = parse(metricsSchema, payload, 'devices/metrics')
  deps.authorize('device.view')
  if (deps.devices.get(input.deviceId) === undefined) {
    throw new DeviceApiError('DEVICE_NOT_FOUND', 'device does not exist', {
      deviceId: input.deviceId,
    })
  }
  return deps.devices.getMetrics(input.deviceId, input.limit)
}

export function toolsStatus(
  deps: QueryDeps,
  payload: unknown,
): { tools: ToolStatus[]; refreshed: boolean } {
  const input = parse(toolsSchema, payload, 'devices/tools-status')
  deps.authorize('device.view')
  const device = requireV2(deps.devices, input.deviceId)
  if (input.refresh === true && device.connection.phase !== 'active') {
    throw new DeviceApiError('DEVICE_OFFLINE', 'tools can only be refreshed on an active device', {
      deviceId: input.deviceId,
      phase: device.connection.phase,
    })
  }
  // The node-side tools.status query lands with WP07; stored facts are
  // returned unchanged and `refreshed` never claims a remote check.
  return { tools: device.tools, refreshed: false }
}
