/**
 * Enrollment, approval and release-picker handlers (`devices/*` endpoints).
 *
 * @module @starhive/control/devices/api/governance
 */
import type { PublishedManifestInventory } from '../release-catalog.js'
import type { DeviceService } from '../service.js'
import { requireV2, type Authorize } from './access.js'
import {
  approveSchema,
  deviceSchema,
  emptySchema,
  listSchema,
  parse,
  rejectSchema,
} from './schemas.js'
import { DEFAULT_TOOLCHAIN_MANIFEST_ID } from './types.js'

export interface GovernanceDeps {
  readonly devices: DeviceService
  readonly authorize: Authorize
  readonly inventory: (() => PublishedManifestInventory) | undefined
}

export function list(deps: GovernanceDeps, payload: unknown): unknown {
  const input = parse(listSchema, payload, 'devices/list')
  deps.authorize(input.includePending === true ? 'device.approve' : 'device.view')
  return deps.devices.listV2(input.includePending === true)
}

export function get(deps: GovernanceDeps, payload: unknown): unknown {
  const input = parse(deviceSchema, payload, 'devices/get')
  deps.authorize('device.view')
  return requireV2(deps.devices, input.deviceId)
}

/** Published release rows the upgrade/enrollment pickers may choose. */
export function manifests(deps: GovernanceDeps, payload: unknown): PublishedManifestInventory {
  parse(emptySchema, payload, 'devices/manifests')
  deps.authorize('device.deploy')
  return (
    deps.inventory?.() ?? {
      manifests: [],
      defaultId: DEFAULT_TOOLCHAIN_MANIFEST_ID,
    }
  )
}

export function approve(deps: GovernanceDeps, payload: unknown): unknown {
  const input = parse(approveSchema, payload, 'devices/approve')
  deps.authorize('device.approve')
  return deps.devices.approve(input)
}

export function reject(deps: GovernanceDeps, payload: unknown): unknown {
  const input = parse(rejectSchema, payload, 'devices/reject')
  deps.authorize('device.approve')
  return deps.devices.reject(input)
}

export function revoke(deps: GovernanceDeps, payload: unknown): unknown {
  const input = parse(rejectSchema, payload, 'devices/revoke')
  deps.authorize('device.revoke')
  return deps.devices.revoke(input)
}
