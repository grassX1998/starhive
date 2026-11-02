/**
 * Device governance, enrollment tickets and gateway management routes.
 *
 * These endpoints forward to `DeviceApiPort`, `EnrollmentAdminPort` and
 * `GatewayApiPort`; the legacy device/metrics fallback keeps adapter tests that
 * omit the governance surface working exactly as before.
 */
import { z } from 'zod'
import { deviceIdSchema } from '@starhive/contracts'
import { isTrustedOrigin } from '../enrollment.js'
import { ApiError } from './errors.js'
import { emptySchema, parse } from './validation.js'
import {
  requireDeviceOps,
  requireEnrollmentAdmin,
  requireGateways,
} from './requires.js'
import type { HandlerScope, RouteTable } from './types.js'

const deviceMetricsSchema = z
  .object({
    deviceId: deviceIdSchema,
    /** Newest-last history window; the control ring holds at most 120. */
    limit: z.number().int().min(1).max(120).optional(),
  })
  .strict()

const auditListSchema = z
  .object({
    subject: z.string().min(1).optional(),
    action: z.string().min(1).optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

export function createDevicesEnrollmentGatewaysRoutes(scope: HandlerScope): RouteTable {
  const { deps, options } = scope

  return {
    'gateways/list': (payload, _signal, context) => ({
      ...requireGateways(deps).list(payload ?? {}),
      // Authoritative answer for the web preflight: does this real request
      // Origin pass the configured allowlist? Local loopback/HTTPS remains a
      // client-side fast path.
      enrollmentOriginTrusted: isTrustedOrigin(context.origin, options.trustedOrigins ?? []),
    }),

    'gateways/get': (payload) => requireGateways(deps).get(payload),

    'gateways/create': (payload) => requireGateways(deps).create(payload),

    'gateways/deploy': (payload) => requireGateways(deps).deploy(payload),

    'gateways/upgrade': (payload) => requireGateways(deps).upgrade(payload),

    'gateways/rollback': (payload) => requireGateways(deps).rollback(payload),

    'gateways/set-config': (payload) => requireGateways(deps).setConfig(payload),

    'gateways/status': (payload) => requireGateways(deps).status(payload),

    'devices/list': (payload) => {
      if (deps.deviceOps !== undefined) return deps.deviceOps.list(payload)
      // Legacy adapter path (tests without the governance surface).
      parse(emptySchema, payload ?? {}, 'devices/list')
      return deps.devices.list()
    },

    'devices/get': (payload) => requireDeviceOps(deps).get(payload),

    'devices/manifests': (payload) => requireDeviceOps(deps).manifests(payload),

    'devices/approve': (payload) => requireDeviceOps(deps).approve(payload),

    'devices/reject': (payload) => requireDeviceOps(deps).reject(payload),

    'devices/revoke': (payload) => requireDeviceOps(deps).revoke(payload),

    'deployments/get': (payload) => requireDeviceOps(deps).deploymentGet(payload),

    'deployments/retry': (payload) => requireDeviceOps(deps).deploymentRetry(payload),

    'deployments/upgrade': (payload) => requireDeviceOps(deps).deploymentUpgrade(payload),

    'deployments/rollback': (payload) => requireDeviceOps(deps).deploymentRollback(payload),

    'deployments/uninstall': (payload) => requireDeviceOps(deps).deploymentUninstall(payload),

    'devices/rotate-identity': (payload) => requireDeviceOps(deps).rotateIdentity(payload),

    'devices/metrics': (payload) => {
      if (deps.deviceOps !== undefined) return deps.deviceOps.metrics(payload)
      const input = parse(deviceMetricsSchema, payload ?? {}, 'devices/metrics')
      if (deps.devices.get(input.deviceId) === undefined) {
        throw new ApiError('device_not_found', 'device does not exist', {
          deviceId: input.deviceId,
        })
      }
      return deps.devices.getMetrics(input.deviceId, input.limit)
    },

    'devices/tools-status': (payload) => requireDeviceOps(deps).toolsStatus(payload),

    // Enrollment tickets (gateway-plan §3, WP04b). The rendered command is
    // never part of these DTOs; it leaves only through the reveal route.
    'enrollment-tickets/create': (payload) => requireEnrollmentAdmin(deps).create(payload),

    'enrollment-tickets/list': (payload) => requireEnrollmentAdmin(deps).list(payload),

    'enrollment-tickets/get': (payload) => requireEnrollmentAdmin(deps).get(payload),

    'enrollment-tickets/revoke': (payload) => requireEnrollmentAdmin(deps).revoke(payload),

    'workspaces/roots': (payload) => requireDeviceOps(deps).workspaceRoots(payload),

    'workspaces/list': (payload) => requireDeviceOps(deps).workspaceList(payload),

    'workspaces/select': (payload) => requireDeviceOps(deps).workspaceSelect(payload),

    'fs/list': (payload) => requireDeviceOps(deps).fsList(payload),

    'audit/list': (payload) => {
      const input = parse(auditListSchema, payload ?? {}, 'audit/list')
      return deps.store.listAudit({
        ...(input.subject === undefined ? {} : { subject: input.subject }),
        ...(input.action === undefined ? {} : { action: input.action }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
    },
  }
}
