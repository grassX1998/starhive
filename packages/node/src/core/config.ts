/**
 * node-core configuration (docs/21 §1.2): home/db path, control URL, token slot,
 * heartbeat and reconnect pacing (capped exponential with full jitter).
 *
 * @module @starhive/node/core/config
 */
import { homedir } from 'node:os'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { deviceIdSchema, type DeviceId } from '@starhive/contracts'
import { NodeCoreError } from './errors.js'

export const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000
export const DEFAULT_RECONNECT_DELAY_MS = 1_000
/** Ceiling for the capped exponential reconnect backoff (gateway-plan §7.1). */
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 30_000
/** Retained config surface; non-zero selects full jitter, zero makes tests deterministic. */
export const DEFAULT_RECONNECT_JITTER_MS = 250

/** Minimal logger surface so tests can stay silent and plugins bridge Cordis. */
export interface NodeCoreLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Options accepted directly by {@link NodeCore} (tests use `databasePath`). */
export interface NodeCoreConfigOptions {
  /** Control transport WS URL, e.g. `ws://127.0.0.1:8787/node`. */
  serverUrl: string
  /** This device's `dev_*` identity (provisioning belongs to control). */
  deviceId: string
  /** Node home directory; falls back to `$STARHIVE_NODE_HOME`, then XDG-ish default. */
  home?: string
  /** Explicit DB path; wins over `home`. Useful for `:memory:` in tests. */
  databasePath?: string
  /** Reserved provisioning token; sent as `Authorization: Bearer` during the WS handshake. */
  token?: string
  /** Public key placeholder until real provisioning lands. */
  publicKey?: string
  /** Advertised capabilities in `device.register`. */
  capabilities?: Record<string, unknown>
  /** `0` disables heartbeats (tests). */
  heartbeatIntervalMs?: number
  /** First-attempt reconnect floor (capped exponential starts here). */
  reconnectDelayMs?: number
  /** Hard cap for the exponential reconnect delay. */
  reconnectMaxDelayMs?: number
  /** Non-zero enables full jitter; zero keeps delays deterministic (tests). */
  reconnectJitterMs?: number
  logger?: NodeCoreLogger
}

/** Plugin config surface (`Config` in the Cordis plugin). */
export interface Config {
  serverUrl: string
  deviceId: string
  home?: string
  token?: string
  publicKey?: string
  capabilities?: Record<string, unknown>
  heartbeatIntervalMs?: number
  reconnectDelayMs?: number
  reconnectMaxDelayMs?: number
  reconnectJitterMs?: number
}

/** Schemastery validator for the Cordis plugin config. */
export const Config: Schema<Config> = Schema.object({
  serverUrl: Schema.string().required(),
  deviceId: Schema.string().required(),
  home: Schema.string(),
  token: Schema.string(),
  publicKey: Schema.string(),
  capabilities: Schema.dict(Schema.any()).default({}),
  heartbeatIntervalMs: Schema.number().min(0).default(DEFAULT_HEARTBEAT_INTERVAL_MS),
  reconnectDelayMs: Schema.number().min(0).default(DEFAULT_RECONNECT_DELAY_MS),
  reconnectMaxDelayMs: Schema.number().min(0).default(DEFAULT_RECONNECT_MAX_DELAY_MS),
  reconnectJitterMs: Schema.number().min(0).default(DEFAULT_RECONNECT_JITTER_MS),
})

/** Fully resolved runtime config (defaults + validated invariants). */
export interface ResolvedNodeCoreConfig {
  serverUrl: string
  deviceId: DeviceId
  databasePath: string
  token?: string
  publicKey: string
  capabilities: Record<string, unknown>
  heartbeatIntervalMs: number
  reconnectDelayMs: number
  reconnectMaxDelayMs: number
  reconnectJitterMs: number
}

/** `$STARHIVE_NODE_HOME` wins over the built-in default; explicit config wins over both. */
export function resolveNodeHome(explicitHome?: string): string {
  return (
    explicitHome ??
    process.env.STARHIVE_NODE_HOME ??
    join(homedir(), '.local', 'share', 'starhive-node')
  )
}

/** `$STARHIVE_NODE_HOME/node.db`. */
export function resolveDatabasePath(options: Pick<NodeCoreConfigOptions, 'home' | 'databasePath'>): string {
  return options.databasePath ?? join(resolveNodeHome(options.home), 'node.db')
}

function nonNegative(value: number | undefined, fallback: number, field: string): number {
  const resolved = value ?? fallback
  if (!Number.isFinite(resolved) || resolved < 0) {
    throw new NodeCoreError('invalid_config', `${field} must be a non-negative finite number`)
  }
  return resolved
}

/** Validate and fill defaults; throws {@link NodeCoreError} on invalid input. */
export function resolveNodeCoreConfig(
  options: NodeCoreConfigOptions,
): ResolvedNodeCoreConfig {
  if (typeof options.serverUrl !== 'string' || options.serverUrl.length === 0) {
    throw new NodeCoreError('invalid_config', 'serverUrl is required')
  }
  let url: URL
  try {
    url = new URL(options.serverUrl)
  } catch {
    throw new NodeCoreError('invalid_config', `serverUrl is not a valid URL: ${options.serverUrl}`)
  }
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new NodeCoreError('invalid_config', `serverUrl must use ws: or wss:, got ${url.protocol}`)
  }
  const deviceId = deviceIdSchema.safeParse(options.deviceId)
  if (!deviceId.success) {
    throw new NodeCoreError('invalid_config', `deviceId must be a dev_* identifier: ${options.deviceId}`)
  }

  return {
    serverUrl: options.serverUrl,
    deviceId: deviceId.data,
    databasePath: resolveDatabasePath(options),
    token: options.token,
    publicKey: options.publicKey ?? 'm0-unprovisioned',
    capabilities: options.capabilities ?? {},
    heartbeatIntervalMs: nonNegative(
      options.heartbeatIntervalMs,
      DEFAULT_HEARTBEAT_INTERVAL_MS,
      'heartbeatIntervalMs',
    ),
    reconnectDelayMs: nonNegative(
      options.reconnectDelayMs,
      DEFAULT_RECONNECT_DELAY_MS,
      'reconnectDelayMs',
    ),
    reconnectMaxDelayMs: nonNegative(
      options.reconnectMaxDelayMs,
      DEFAULT_RECONNECT_MAX_DELAY_MS,
      'reconnectMaxDelayMs',
    ),
    reconnectJitterMs: nonNegative(
      options.reconnectJitterMs,
      DEFAULT_RECONNECT_JITTER_MS,
      'reconnectJitterMs',
    ),
  }
}
