/**
 * Gateway topology and control-instance identity (gateway-plan §1, §4, §9.1).
 *
 * A gateway is a transparent TCP relay: it maps `(routeId, service)` to a fixed
 * control listener and never sees TLS plaintext. These schemas describe the
 * relay configuration file and the control-side deployment DTO; they carry no
 * TLS keys, tokens or device identities.
 *
 * The stage-1 configuration shape is the one approved in §4: an explicit
 * listener table with IP literals (no hostnames, no `0.0.0.0`), a fixed loopback
 * backend per listener and bounded connection/buffer limits. Hostnames, SNI
 * routing and client-supplied targets are deliberately not representable.
 *
 * `controlInstanceId` is the durable tenant boundary (§2.3). It is minted once
 * per control PKI and bound to the CA fingerprint: a CA restored from backup
 * keeps the same id, while a genuinely new CA must become a new instance and
 * require explicit re-pairing. Display names, `selfDeviceId` or gateway route
 * ids are mutable labels and must never substitute for it.
 *
 * @module @starhive/contracts/gateway-v2
 */
import { z } from 'zod'
import { gatewayErrorCodeSchema } from './gatewayErrors.js'

// ---------------------------------------------------------------------------
// Stable identity
// ---------------------------------------------------------------------------

/** Prefix reserved for durable control-instance ids. */
export const CONTROL_INSTANCE_ID_PREFIX = 'ci_'

/**
 * Durable control instance identity. Persisted with the CA fingerprint; never
 * derived from a display name, hostname or device id.
 */
export const controlInstanceIdSchema = z
  .string()
  .regex(/^ci_[a-z0-9]{16,64}$/, 'expected ci_ followed by 16-64 lowercase alphanumerics')
export type ControlInstanceId = z.infer<typeof controlInstanceIdSchema>

/** Mint a fresh random instance id (lowercase hex from a UUIDv4). */
export function newControlInstanceId(): ControlInstanceId {
  return controlInstanceIdSchema.parse(
    `${CONTROL_INSTANCE_ID_PREFIX}${globalThis.crypto.randomUUID().replaceAll('-', '')}`,
  )
}

/** Gateway deployment owner id (`gw_local` style). */
export const gatewayIdSchema = z
  .string()
  .regex(/^gw_[a-z0-9][a-z0-9_-]{0,62}$/, 'expected gw_ followed by 1-63 lowercase id chars')
export type GatewayId = z.infer<typeof gatewayIdSchema>

/** Public route selector assigned by the gateway administrator. */
export const routeIdSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9_-]{2,63}$/, 'expected 3-64 lowercase route id chars')
export type RouteId = z.infer<typeof routeIdSchema>

// ---------------------------------------------------------------------------
// Listener configuration (§4)
// ---------------------------------------------------------------------------

/** Two stage-1 entry services; both terminate TLS inside control. */
export const GATEWAY_SERVICES = ['bootstrap', 'mtls'] as const
export type GatewayService = (typeof GATEWAY_SERVICES)[number]

const IPV4_OCTET = '(?:25[0-5]|2[0-4][0-9]|1[0-9]{2}|[1-9]?[0-9])'
const IPV4_PATTERN = new RegExp(`^${IPV4_OCTET}(?:\\.${IPV4_OCTET}){3}$`)
const IPV6_PATTERN = /^[0-9a-fA-F:]+$/

function isIpLiteral(value: string): boolean {
  if (IPV4_PATTERN.test(value)) return true
  return value.includes(':') && IPV6_PATTERN.test(value) && value !== ':'
}

/**
 * Listener bind address: an IP literal that is not the unspecified address.
 * The ZT address (`10.156.217.13`) or an explicit loopback is required.
 */
export const gatewayBindHostSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(isIpLiteral, 'bind must be an IPv4/IPv6 literal')
  .refine(
    (value) => value !== '0.0.0.0' && value !== '::',
    'bind must not be the unspecified address',
  )
export type GatewayBindHost = z.infer<typeof gatewayBindHostSchema>

/** Public listener port; privileged ports are not granted (≥1024). */
export const gatewayListenerPortSchema = z.number().int().min(1024).max(65535)

/** Backend target: control listens on loopback only (§1). */
export const gatewayTargetSchema = z
  .object({
    host: z
      .string()
      .min(1)
      .max(64)
      .refine(
        (value) => value === '127.0.0.1' || value === '::1',
        'target host must be loopback (127.0.0.1 or ::1)',
      ),
    port: z.number().int().min(1).max(65535),
  })
  .strict()
export type GatewayTarget = z.infer<typeof gatewayTargetSchema>

/** One fixed `(bind, port) → route/service → target` mapping. */
export const gatewayListenerSchema = z
  .object({
    bind: gatewayBindHostSchema,
    port: gatewayListenerPortSchema,
    routeId: routeIdSchema,
    service: z.enum(GATEWAY_SERVICES),
    target: gatewayTargetSchema,
  })
  .strict()
export type GatewayListener = z.infer<typeof gatewayListenerSchema>

/** Relay resource limits (§4); per-service timeouts are configured separately. */
export const gatewayLimitsSchema = z
  .object({
    maxConnections: z.number().int().positive(),
    perConnectionBufferBytes: z.number().int().positive(),
    totalBufferBytes: z.number().int().positive(),
  })
  .strict()
  .refine(
    (limits) => limits.totalBufferBytes >= limits.perConnectionBufferBytes,
    'totalBufferBytes must be at least perConnectionBufferBytes',
  )
export type GatewayLimits = z.infer<typeof gatewayLimitsSchema>

/** Stage-1 gateway configuration file (`config.json`, 0600). */
export const GATEWAY_CONFIG_SCHEMA_VERSION = 1

export const gatewayConfigSchema = z
  .object({
    schemaVersion: z.literal(GATEWAY_CONFIG_SCHEMA_VERSION),
    gatewayId: gatewayIdSchema,
    listeners: z.array(gatewayListenerSchema).min(1),
    limits: gatewayLimitsSchema,
  })
  .strict()
  .superRefine((config, ctx) => {
    const bindPorts = new Set<string>()
    const routeServices = new Set<string>()
    config.listeners.forEach((listener, index) => {
      const bindPort = `${listener.bind}:${listener.port}`
      if (bindPorts.has(bindPort)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['listeners', index, 'port'],
          message: 'duplicate bind address/port',
        })
      }
      bindPorts.add(bindPort)

      const routeService = `${listener.routeId}/${listener.service}`
      if (routeServices.has(routeService)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['listeners', index],
          message: 'duplicate route/service listener',
        })
      }
      routeServices.add(routeService)
    })
  })
export type GatewayConfig = z.infer<typeof gatewayConfigSchema>

// ---------------------------------------------------------------------------
// Control-side gateway DTO (§4, §9.1)
// ---------------------------------------------------------------------------

/** How control is allowed to manage this gateway's own deployment. */
export const GATEWAY_DEPLOYMENT_MODES = [
  'local-managed',
  'ssh-managed',
  'attached',
] as const
export type GatewayDeploymentMode = (typeof GATEWAY_DEPLOYMENT_MODES)[number]

/**
 * Deployment state. `ready` requires a real configuration and connection
 * check; it is never inferred from "the process was started" alone (§4).
 */
export const GATEWAY_STATES = [
  'pending',
  'deploying',
  'ready',
  'upgrading',
  'unavailable',
  'failed',
] as const
export type GatewayState = (typeof GATEWAY_STATES)[number]

/** Public gateway projection; never carries relay keys or tokens. */
export const gatewayDtoSchema = z
  .object({
    id: gatewayIdSchema,
    deploymentMode: z.enum(GATEWAY_DEPLOYMENT_MODES),
    state: z.enum(GATEWAY_STATES),
    ownerControlInstanceId: controlInstanceIdSchema,
    listeners: z.array(gatewayListenerSchema).min(1),
    limits: gatewayLimitsSchema,
    lastCheckedAt: z.string().datetime().optional(),
    errorCode: gatewayErrorCodeSchema.optional(),
    updatedAt: z.string().datetime(),
  })
  .strict()
export type GatewayDto = z.infer<typeof gatewayDtoSchema>
