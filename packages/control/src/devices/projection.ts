/**
 * v2 device projection (oracle-plan §3.3 / §5.4).
 *
 * The existing v1 `deviceDtoSchema` stays untouched for the current device view.
 * The v2 DTO adds approval/identity/connection/deployment/tools and exactly one
 * metrics representation, `{state, latest}`. This module keeps the projection a
 * pure function so callers cannot accidentally persist derived metrics state.
 *
 * @module @starhive/control/devices/projection
 */
import {
  deviceDtoV2Schema,
  type DeviceDtoV2,
  type DeviceMetricsView,
} from '@starhive/contracts'

/** Everything except metrics, supplied by the device/deployment domains. */
export type DeviceV2ProjectionBase = Omit<DeviceDtoV2, 'metrics'>

/** Attach the registry-derived metrics view and validate the whole v2 DTO. */
export function projectDeviceDtoV2(
  base: DeviceV2ProjectionBase,
  metrics: DeviceMetricsView,
): DeviceDtoV2 {
  return deviceDtoV2Schema.parse({ ...base, metrics })
}
