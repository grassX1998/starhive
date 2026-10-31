/**
 * `starhive-transport` — control's node-facing WS gateway (docs/21 §1.1).
 *
 * Every control plugin talks to nodes through this service; nobody else opens
 * a WS connection. M1 scope: handshake auth, envelope validation, device
 * registry plus `onDeviceSeen` events, node-visible outbox delivery filtered by
 * topic, inbox-first persistence of inbound business envelopes with
 * `onInbound` dispatch, and duplicate acking. Provisioning, reconcile cursors
 * and the tty relay channel (M3) land in this plugin later.
 *
 * @module @starhive/control/transport
 */
import type { Context } from '@deepseek-ai/cordis'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { Config, resolveTransportConfig, type Config as ConfigShape } from './config.js'
import { TransportGateway, type TransportLogger } from './gateway.js'
import { ensureControlPki } from './pki.js'
import { assertPlaintextLoopbackAllowed, SecureTransportGateway } from './secure-gateway.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-transport'

/** Transport is a pure consumer of the single-writer store. */
export const inject = [STORE_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.transport'

export { Config }

function cordisLogger(ctx: Context): TransportLogger {
  return {
    info: (message, meta) => ctx.logger.info(message, meta),
    warn: (message, meta) => ctx.logger.warn(message, meta),
    error: (message, meta) => ctx.logger.error(message, meta),
  }
}

/**
 * Plugin entry: bind the configured listener, expose it as
 * `starhive.transport`, and stop the gateway when the owning fiber unloads.
 *
 * The default assembly is the secure v2 gateway (TLS 1.3 mTLS + admission).
 * `mode: 'legacy'` keeps the v1 token gateway for acceptance harnesses and is
 * the only path that needs an explicit plaintext-loopback opt-in. Pending
 * outbox rows survive a stop and are retried on the next start.
 */
export async function apply(ctx: Context, config: ConfigShape): Promise<void> {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-transport requires the "${STORE_SERVICE}" service`)
  }
  const resolved = resolveTransportConfig(config)
  const logger = cordisLogger(ctx)

  if (resolved.mode === 'secure') {
    const pki = ensureControlPki({
      home: config.home ?? store.home,
      serverHost: config.serverHost ?? resolved.host,
    })
    const gateway = new SecureTransportGateway({
      store,
      pki,
      host: resolved.host,
      port: resolved.port,
      path: resolved.path,
      drainIntervalMs: resolved.drainIntervalMs,
      logger,
    })
    await gateway.start()
    try {
      // Consumers are typed against the v1 surface (the secure gateway also
      // implements it); the runtime object is the v2 gateway.
      ctx.provide(provide, gateway as unknown as TransportGateway)
      ctx.effect(() => () => gateway.stop())
    } catch (error) {
      await gateway.stop()
      throw error
    }
    return
  }

  assertPlaintextLoopbackAllowed({
    allowPlaintextLoopback: config.allowPlaintextLoopback === true,
    host: resolved.host,
  })
  const gateway = new TransportGateway({ ...config, store, logger })
  await gateway.start()
  try {
    ctx.provide(provide, gateway)
    ctx.effect(() => () => gateway.stop())
  } catch (error) {
    await gateway.stop()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests (named exports remain the loader surface). */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.transport': TransportGateway
  }
}

export * from './config.js'
export * from './device-relay.js'
export * from './drain.js'
export * from './gateway.js'
export * from './inbox.js'
export * from './known-hosts.js'
export * from './pki.js'
export * from './protocol.js'
export * from './reconcile.js'
export * from './secure-gateway.js'
export * from './ssh-adapter.js'
export * from './ssh-bootstrap.js'
export * from './toolchain.js'
export * from './tty-relay.js'
