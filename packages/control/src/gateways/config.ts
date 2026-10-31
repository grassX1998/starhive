/**
 * Gateways domain configuration (gateway-plan §4, §8.3, §9.1).
 *
 * The control-side gateway target has its own schema: it must not reuse the
 * device-SSH `sshDeviceKnownHostsFile` / `sshCredentialKeyPath` fields, which
 * belong to the retiring device provisioning path. `gatewayKnownHostsPath` is
 * resolved exactly once here and injected into the SSH provisioner, so there
 * is a single source for the file the adapter actually passes to OpenSSH.
 *
 * Defaults follow the approved §4 profile: ZT bind address, public ports
 * 8843/8844, fixed loopback backends 8792 (bootstrap) and 8791 (mTLS). Nothing
 * binds until an explicit deploy operation runs.
 *
 * @module @starhive/control/gateways/config
 */
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import {
  GATEWAY_CONFIG_SCHEMA_VERSION,
  gatewayBindHostSchema,
  gatewayConfigSchema,
  gatewayLimitsSchema,
  gatewayListenerPortSchema,
  type GatewayConfig,
  type GatewayId,
  type GatewayListener,
  type GatewayLimits,
  type RouteId,
} from '@starhive/contracts'

/** Approved public bind address (§4). Always configurable. */
export const DEFAULT_GATEWAY_BIND_HOST = '10.156.217.13'
export const DEFAULT_GATEWAY_BOOTSTRAP_PORT = 8_843
export const DEFAULT_GATEWAY_MTLS_PORT = 8_844
/** Control loopback backends the gateway forwards to. */
export const DEFAULT_CONTROL_BOOTSTRAP_PORT = 8_792
export const DEFAULT_CONTROL_MTLS_PORT = 8_791
export const DEFAULT_GATEWAY_ROUTE_ID = 'route_main'
export const DEFAULT_GATEWAY_LIMITS: GatewayLimits = {
  maxConnections: 256,
  perConnectionBufferBytes: 262_144,
  totalBufferBytes: 67_108_864,
}
export const DEFAULT_SSH_TIMEOUT_MS = 15_000
export const DEFAULT_TRANSFER_TIMEOUT_MS = 180_000
export const DEFAULT_HEALTH_TIMEOUT_MS = 15_000

/** Plugin config surface. */
export interface Config {
  /** Registers the domain/API; deployment still requires an explicit call. */
  enabled?: boolean
  /** Mode used when a create request omits one. */
  defaultDeploymentMode?: 'local-managed' | 'ssh-managed' | 'attached'
  /** Target HOME for `local-managed` installs; defaults to this process' HOME. */
  gatewayHome?: string
  /** Packed gateway release directories (output of `scripts/gateway-pack.mjs`). */
  releaseDirectories?: string[]
  /** Public bind address; tests use an explicit loopback address. */
  bindHost?: string
  /** Public bootstrap listener port (must be ≥1024). */
  bootstrapPort?: number
  /** Public mTLS listener port (must be ≥1024 and distinct). */
  mtlsPort?: number
  /** Control's loopback bootstrap listener. */
  controlBootstrapPort?: number
  /** Control's loopback mTLS listener. */
  controlMtlsPort?: number
  routeId?: string
  maxConnections?: number
  perConnectionBufferBytes?: number
  totalBufferBytes?: number
  /**
   * Gateway-only known_hosts file. Defaults to
   * `<STARHIVE_HOME>/gateways/known_hosts` (0600) and is never shared with the
   * device `device-hostkeys` store.
   */
  knownHostsPath?: string
  /** SSH client identity path (path only; key material never enters argv). */
  identityFile?: string
  sshBinary?: string
  scpBinary?: string
  sshKeyscanBinary?: string
  systemctlBinary?: string
  sshTimeoutMs?: number
  transferTimeoutMs?: number
  healthTimeoutMs?: number
  /** `auto` uses systemd only for the real HOME, otherwise a checked nohup. */
  serviceManager?: 'auto' | 'systemd' | 'nohup'
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  enabled: Schema.boolean().default(true),
  defaultDeploymentMode: Schema.union([
    'local-managed',
    'ssh-managed',
    'attached',
  ] as const).default('local-managed'),
  gatewayHome: Schema.string().description('target HOME for local-managed installs'),
  releaseDirectories: Schema.array(Schema.string()).default([]),
  bindHost: Schema.string().default(DEFAULT_GATEWAY_BIND_HOST),
  bootstrapPort: Schema.number().min(1024).max(65_535).default(DEFAULT_GATEWAY_BOOTSTRAP_PORT),
  mtlsPort: Schema.number().min(1024).max(65_535).default(DEFAULT_GATEWAY_MTLS_PORT),
  controlBootstrapPort: Schema.number()
    .min(1)
    .max(65_535)
    .default(DEFAULT_CONTROL_BOOTSTRAP_PORT),
  controlMtlsPort: Schema.number().min(1).max(65_535).default(DEFAULT_CONTROL_MTLS_PORT),
  routeId: Schema.string().default(DEFAULT_GATEWAY_ROUTE_ID),
  maxConnections: Schema.number().min(1).default(DEFAULT_GATEWAY_LIMITS.maxConnections),
  perConnectionBufferBytes: Schema.number()
    .min(1)
    .default(DEFAULT_GATEWAY_LIMITS.perConnectionBufferBytes),
  totalBufferBytes: Schema.number()
    .min(1)
    .default(DEFAULT_GATEWAY_LIMITS.totalBufferBytes),
  knownHostsPath: Schema.string().description('gateway-only known_hosts (0600)'),
  identityFile: Schema.string().description('SSH client identity path'),
  sshBinary: Schema.string().default('ssh'),
  scpBinary: Schema.string().default('scp'),
  sshKeyscanBinary: Schema.string().default('ssh-keyscan'),
  systemctlBinary: Schema.string().default('systemctl'),
  sshTimeoutMs: Schema.number().min(1).default(DEFAULT_SSH_TIMEOUT_MS),
  transferTimeoutMs: Schema.number().min(1).default(DEFAULT_TRANSFER_TIMEOUT_MS),
  healthTimeoutMs: Schema.number().min(1).default(DEFAULT_HEALTH_TIMEOUT_MS),
  serviceManager: Schema.union(['auto', 'systemd', 'nohup'] as const).default('auto'),
})

/** Fully resolved runtime config (one source for the SSH provisioner). */
export interface ResolvedGatewaysConfig {
  readonly enabled: boolean
  readonly defaultDeploymentMode: 'local-managed' | 'ssh-managed' | 'attached'
  readonly gatewayHome: string | undefined
  readonly releaseDirectories: readonly string[]
  readonly bindHost: string
  readonly bootstrapPort: number
  readonly mtlsPort: number
  readonly controlBootstrapPort: number
  readonly controlMtlsPort: number
  readonly routeId: RouteId
  readonly limits: GatewayLimits
  /** The single resolved gateway known_hosts path. */
  readonly gatewayKnownHostsPath: string
  readonly identityFile: string | undefined
  readonly sshBinary: string
  readonly scpBinary: string
  readonly sshKeyscanBinary: string
  readonly systemctlBinary: string
  readonly sshTimeoutMs: number
  readonly transferTimeoutMs: number
  readonly healthTimeoutMs: number
  readonly serviceManager: 'auto' | 'systemd' | 'nohup'
}

/** Resolve and validate a plugin config against the control store home. */
export function resolveGatewaysConfig(
  config: Config = {},
  options: { readonly storeHome: string; readonly envHome?: string | undefined },
): ResolvedGatewaysConfig {
  const bindHost = gatewayBindHostSchema.parse(config.bindHost ?? DEFAULT_GATEWAY_BIND_HOST)
  const bootstrapPort = gatewayListenerPortSchema.parse(
    config.bootstrapPort ?? DEFAULT_GATEWAY_BOOTSTRAP_PORT,
  )
  const mtlsPort = gatewayListenerPortSchema.parse(config.mtlsPort ?? DEFAULT_GATEWAY_MTLS_PORT)
  if (bootstrapPort === mtlsPort) {
    throw new Error('gateways config: bootstrapPort and mtlsPort must differ')
  }
  const controlBootstrapPort =
    config.controlBootstrapPort ?? DEFAULT_CONTROL_BOOTSTRAP_PORT
  const controlMtlsPort = config.controlMtlsPort ?? DEFAULT_CONTROL_MTLS_PORT
  if (
    !Number.isInteger(controlBootstrapPort) ||
    controlBootstrapPort < 1 ||
    controlBootstrapPort > 65_535 ||
    !Number.isInteger(controlMtlsPort) ||
    controlMtlsPort < 1 ||
    controlMtlsPort > 65_535
  ) {
    throw new Error('gateways config: control listener ports must be 1..65535')
  }
  if (controlBootstrapPort === controlMtlsPort) {
    throw new Error('gateways config: control listener ports must differ')
  }
  const limits = gatewayLimitsSchema.parse({
    maxConnections: config.maxConnections ?? DEFAULT_GATEWAY_LIMITS.maxConnections,
    perConnectionBufferBytes:
      config.perConnectionBufferBytes ?? DEFAULT_GATEWAY_LIMITS.perConnectionBufferBytes,
    totalBufferBytes: config.totalBufferBytes ?? DEFAULT_GATEWAY_LIMITS.totalBufferBytes,
  })
  const routeId = config.routeId ?? DEFAULT_GATEWAY_ROUTE_ID
  if (!/^[a-z0-9][a-z0-9_-]{2,63}$/.test(routeId)) {
    throw new Error(`gateways config: invalid routeId "${routeId}"`)
  }
  return {
    enabled: config.enabled ?? true,
    defaultDeploymentMode: config.defaultDeploymentMode ?? 'local-managed',
    gatewayHome: config.gatewayHome ?? options.envHome,
    releaseDirectories: [...(config.releaseDirectories ?? [])],
    bindHost,
    bootstrapPort,
    mtlsPort,
    controlBootstrapPort,
    controlMtlsPort,
    routeId: routeId as RouteId,
    limits,
    gatewayKnownHostsPath:
      config.knownHostsPath ?? join(options.storeHome, 'gateways', 'known_hosts'),
    identityFile: config.identityFile,
    sshBinary: config.sshBinary ?? 'ssh',
    scpBinary: config.scpBinary ?? 'scp',
    sshKeyscanBinary: config.sshKeyscanBinary ?? 'ssh-keyscan',
    systemctlBinary: config.systemctlBinary ?? 'systemctl',
    sshTimeoutMs: config.sshTimeoutMs ?? DEFAULT_SSH_TIMEOUT_MS,
    transferTimeoutMs: config.transferTimeoutMs ?? DEFAULT_TRANSFER_TIMEOUT_MS,
    healthTimeoutMs: config.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS,
    serviceManager: config.serviceManager ?? 'auto',
  }
}

/** Fixed stage-1 listener table for one route (bootstrap + mTLS). */
export function buildGatewayListeners(
  resolved: ResolvedGatewaysConfig,
  routeId: RouteId = resolved.routeId,
): GatewayListener[] {
  return [
    {
      bind: resolved.bindHost,
      port: resolved.bootstrapPort,
      routeId,
      service: 'bootstrap',
      target: { host: '127.0.0.1', port: resolved.controlBootstrapPort },
    },
    {
      bind: resolved.bindHost,
      port: resolved.mtlsPort,
      routeId,
      service: 'mtls',
      target: { host: '127.0.0.1', port: resolved.controlMtlsPort },
    },
  ]
}

/**
 * Validate the final gateway config exactly once before it is written to disk.
 * SOCKS-style fields, client-supplied targets, wildcard binds and open proxies
 * are unrepresentable in the strict contracts schema.
 */
export function buildGatewayConfig(
  gatewayId: GatewayId,
  listeners: readonly GatewayListener[],
  limits: GatewayLimits,
): GatewayConfig {
  return gatewayConfigSchema.parse({
    schemaVersion: GATEWAY_CONFIG_SCHEMA_VERSION,
    gatewayId,
    listeners: [...listeners],
    limits,
  })
}
