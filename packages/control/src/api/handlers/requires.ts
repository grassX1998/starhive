/**
 * Optional-surface guards. A route factory calls these before dereferencing a
 * domain service that adapter tests may omit; production mounts every surface.
 */
import type { StarhiveApiDeps } from './types.js'
import type { EnrollmentAdminPort } from '../enrollment.js'
import type { GatewayApiPort } from '../gateways.js'
import type { DeviceApiPort } from '../../devices/index.js'
import type { TtyApiService } from '../tty.js'
import { ApiError } from './errors.js'

export function requireTty(deps: StarhiveApiDeps): TtyApiService {
  if (deps.tty === undefined) {
    throw new ApiError('not_configured', 'tty surface is not mounted')
  }
  return deps.tty
}

export function requireGateways(deps: StarhiveApiDeps): GatewayApiPort {
  if (deps.gateways === undefined) {
    throw new ApiError('not_configured', 'gateway management surface is not mounted')
  }
  return deps.gateways
}

export function requireDeviceOps(deps: StarhiveApiDeps): DeviceApiPort {
  if (deps.deviceOps === undefined) {
    throw new ApiError('not_configured', 'device governance surface is not mounted')
  }
  return deps.deviceOps
}

export function requireReview(deps: StarhiveApiDeps): NonNullable<StarhiveApiDeps['review']> {
  if (deps.review === undefined) {
    throw new ApiError('not_configured', 'review surface is not mounted')
  }
  return deps.review
}

export function requireMemory(deps: StarhiveApiDeps): NonNullable<StarhiveApiDeps['memory']> {
  if (deps.memory === undefined) {
    throw new ApiError('not_configured', 'memory surface is not mounted')
  }
  return deps.memory
}

export function requireSessionsMgmt(
  deps: StarhiveApiDeps,
): NonNullable<StarhiveApiDeps['sessionsMgmt']> {
  if (deps.sessionsMgmt === undefined) {
    throw new ApiError('not_configured', 'session-management surface is not mounted')
  }
  return deps.sessionsMgmt
}

export function requireEnrollmentAdmin(deps: StarhiveApiDeps): EnrollmentAdminPort {
  if (deps.enrollmentAdmin === undefined) {
    throw new ApiError('not_configured', 'enrollment ticket surface is not mounted')
  }
  return deps.enrollmentAdmin
}
