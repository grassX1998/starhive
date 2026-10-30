/**
 * `starhive-node-metrics` — node runtime metrics plugin (oracle-plan §2.6).
 *
 * It has no database and no transport mechanics of its own: it samples CPU,
 * memory and the home filesystem and sends `device.metrics` through the secure
 * client's volatile path. The plugin therefore injects `nodeCore`; when that
 * service is the v2 `NodeSecureClient` (or another service named `nodeSecure`
 * exposes it) the sender is attached automatically. Otherwise the service is
 * exposed as `nodeMetrics` and the secure runtime calls `attach()`.
 *
 * Metrics never run pre-active: the service checks `transport.isActive` before
 * every sample.
 *
 * @module @starhive/node/metrics
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { homedir } from 'node:os'
import {
  DEFAULT_METRICS_INTERVAL_MS,
  NodeMetricsService,
  type MetricsTransport,
} from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-node-metrics'

/** node-metrics reads the node-core service and its secure client when present. */
export const inject = ['nodeCore']

/** Service exposed to sibling node plugins (`nodeMetrics`). */
export const provide = 'nodeMetrics'

/** Plugin config surface (Schemastery-validated). */
export interface Config {
  deviceId: string
  bootId?: string
  home?: string
  intervalMs?: number
}

export const Config: Schema<Config> = Schema.object({
  deviceId: Schema.string().required().description('this broker device id (dev_* prefix)'),
  bootId: Schema.string().description('stable per-process boot id; defaults to the secure client'),
  home: Schema.string().description('filesystem whose mount is reported as the device disk'),
  intervalMs: Schema.number()
    .min(1)
    .default(DEFAULT_METRICS_INTERVAL_MS)
    .description('sampling cadence in milliseconds'),
})

/** Duck-typed check so the plugin stays independent of the secure-client class. */
function asMetricsTransport(value: unknown): MetricsTransport | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const candidate = value as Partial<MetricsTransport>
  return typeof candidate.sendVolatile === 'function' &&
    typeof candidate.isActive === 'boolean' &&
    'approvalRevision' in candidate
    ? (candidate as MetricsTransport)
    : undefined
}

/**
 * Plugin entry: build the sampler/service, attach the secure sender when the
 * host already exposes one, and stop the cadence with the owning fiber.
 */
export function apply(ctx: Context, config: Config): void {
  const core = ctx.get('nodeCore')
  const secure = ctx.get('nodeSecure')
  const transport = asMetricsTransport(secure) ?? asMetricsTransport(core)

  const service = new NodeMetricsService({
    deviceId: config.deviceId,
    bootId: config.bootId,
    home: config.home ?? homedir(),
    intervalMs: config.intervalMs,
    transport,
    logger: {
      info: (message, meta) => ctx.logger.info(message, meta),
      warn: (message, meta) => ctx.logger.warn(message, meta),
      error: (message, meta) => ctx.logger.error(message, meta),
    },
  })
  service.start()

  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => service.stop())
  } catch (error) {
    service.stop()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    nodeMetrics: NodeMetricsService
  }
}

export * from './sampler.js'
export * from './service.js'
