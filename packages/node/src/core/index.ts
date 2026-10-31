/**
 * `starhive-node-core` — the node runtime's base communication plugin
 * (docs/21-插件与模块机制.md §1.2, §2).
 *
 * Outbound WS only; never imports `@starhive/control` (D-2). Cross-process
 * traffic is envelopes from `@starhive/contracts`; this plugin owns durability,
 * dedupe, ack and reconnect, not scheduling semantics.
 *
 * @module @starhive/node/core
 */
import type { Context } from '@deepseek-ai/cordis'
import { NodeCore } from './client.js'
import { Config, type Config as ConfigShape, type NodeCoreLogger } from './config.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-node-core'

/** No injected services yet; node-core only depends on contracts + DSH runtime. */
export const inject: string[] = []

/** Service exposed to sibling node plugins (node-exec/node-agentd/node-tty). */
export const provide = 'nodeCore'

export { Config }

function cordisLogger(ctx: Context): NodeCoreLogger {
  return {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
}

/**
 * Plugin entry: open the local store, expose it as `nodeCore`, then connect.
 *
 * The store opens synchronously so inbound ack semantics never race startup;
 * the effect disposer closes both socket and database on plugin unload.
 */
export function apply(ctx: Context, config: ConfigShape): void {
  const core = new NodeCore({ ...config, logger: cordisLogger(ctx) })
  ctx.provide(provide, core)
  ctx.effect(() => {
    core.start()
    return () => core.close()
  })
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

export * from './client.js'
export * from './backoff.js'
export * from './config.js'
export * from './durable.js'
export * from './errors.js'
export * from './protocol.js'
export * from './reconcile.js'
export * from './secure-client.js'
export * from './store.js'
