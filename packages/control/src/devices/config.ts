/**
 * devices domain configuration (docs/21 §1.1).
 *
 * The control host registers itself as a device so it appears in `nodes_list`
 * and the web device view. Heartbeat pacing lives on the node side; here the
 * same interval only supplies the default offline threshold.
 *
 * Device SSH registration is retired (WP14a): there are no SSH targets,
 * credential keys or deployment release directories in this domain. Gateway
 * provisioning owns its own SSH configuration under `gateways/config.ts`.
 *
 * @module @starhive/control/devices/config
 */
import Schema from '@deepseek-ai/schemastery'
import { deviceIdSchema, type DeviceId } from '@starhive/contracts'

/** Node heartbeat cadence; kept in sync with `@starhive/node/core`'s default. */
export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
/** Minimum spacing between aggregated `device.seen` audit rows. */
export const DEFAULT_AUDIT_INTERVAL_MS = 300_000

/** Plugin config surface (`Config` in the Cordis plugin). */
export interface Config {
  /** This control host's own `dev_*` identity; omitted means no self-registration. */
  selfDeviceId?: string
  /** Display name for the self device; defaults to `control`. */
  selfName?: string
  /** Capabilities advertised by the self device. */
  capabilities?: Record<string, unknown>
  /** Node heartbeat cadence used to derive the offline threshold. */
  heartbeatIntervalMs?: number
  /** A device is offline once its live connection has not been seen this long. */
  offlineThresholdMs?: number
  /** Time window for aggregating repeated `device.seen` audits. */
  auditIntervalMs?: number
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  selfDeviceId: Schema.string().description('self device id (dev_* prefix)'),
  selfName: Schema.string().default('control'),
  capabilities: Schema.dict(Schema.any()).default({}),
  heartbeatIntervalMs: Schema.number().min(0).default(DEFAULT_HEARTBEAT_INTERVAL_MS),
  offlineThresholdMs: Schema.number().min(0).description('defaults to 3 × heartbeatIntervalMs'),
  auditIntervalMs: Schema.number().min(0).default(DEFAULT_AUDIT_INTERVAL_MS),
})

/** Fully resolved runtime config. */
export interface ResolvedDevicesConfig {
  selfDeviceId?: DeviceId
  selfName: string
  capabilities: Record<string, unknown>
  heartbeatIntervalMs: number
  offlineThresholdMs: number
  auditIntervalMs: number
}

function nonNegative(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new Error(`devices config: ${field} must be a non-negative finite number`)
  }
  return resolved
}

/** Fill defaults and validate the self device id before it reaches storage. */
export function resolveDevicesConfig(options: Config = {}): ResolvedDevicesConfig {
  let selfDeviceId: DeviceId | undefined
  if (options.selfDeviceId !== undefined) {
    const parsed = deviceIdSchema.safeParse(options.selfDeviceId)
    if (!parsed.success) {
      throw new Error(`devices config: selfDeviceId must be a dev_* identifier: ${options.selfDeviceId}`)
    }
    selfDeviceId = parsed.data
  }

  const heartbeatIntervalMs = nonNegative(
    options.heartbeatIntervalMs,
    DEFAULT_HEARTBEAT_INTERVAL_MS,
    'heartbeatIntervalMs',
  )

  return {
    selfDeviceId,
    selfName: options.selfName ?? 'control',
    capabilities: options.capabilities ?? {},
    heartbeatIntervalMs,
    offlineThresholdMs: nonNegative(
      options.offlineThresholdMs,
      heartbeatIntervalMs * 3,
      'offlineThresholdMs',
    ),
    auditIntervalMs: nonNegative(
      options.auditIntervalMs,
      DEFAULT_AUDIT_INTERVAL_MS,
      'auditIntervalMs',
    ),
  }
}
