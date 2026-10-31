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
import {
  ControlInstanceRepository,
  openGatewaysRepository,
} from '../gateways/instance.js'
import { BootstrapEnrollmentService } from './bootstrap/enrollment.js'
import { loadBootstrapAssets } from './bootstrap/assets.js'
import { BootstrapServer } from './bootstrap/server.js'
import { Config, resolveTransportConfig, type Config as ConfigShape } from './config.js'
import { LegacyTransportServer, type TransportLogger } from './gateway.js'
import { ensureControlPki } from './pki.js'
import { assertPlaintextLoopbackAllowed, ControlTransportServer } from './secure-gateway.js'
import type { TransportService } from './service.js'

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

function hostArch(): 'x64' | 'arm64' {
  return process.arch === 'arm64' ? 'arm64' : 'x64'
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
    const gateways = openGatewaysRepository(store)
    const pki = ensureControlPki({
      home: config.home ?? store.home,
      serverHost: config.serverHost ?? resolved.host,
      instances: new ControlInstanceRepository(gateways),
    })
    if (pki.controlInstanceId === undefined || pki.caFingerprintSha256 === undefined) {
      throw new Error('secure transport requires a persisted control instance')
    }
    const gateway = new ControlTransportServer({
      store,
      pki,
      host: resolved.host,
      port: resolved.port,
      path: resolved.path,
      drainIntervalMs: resolved.drainIntervalMs,
      logger,
    })

    let bootstrap: BootstrapServer | undefined
    if (resolved.bootstrap.enabled) {
      const assets = loadBootstrapAssets({
        ...(resolved.bootstrap.installScriptPath === undefined
          ? {}
          : { installScriptPath: resolved.bootstrap.installScriptPath }),
        ...(resolved.bootstrap.bootstrapArtifactPath === undefined
          ? {}
          : { bootstrapArtifactPath: resolved.bootstrap.bootstrapArtifactPath }),
      })
      // A configured digest must describe the bytes we actually serve.
      if (
        resolved.bootstrap.installScriptSha256 !== undefined &&
        assets.installScript !== undefined &&
        resolved.bootstrap.installScriptSha256 !== assets.installScript.sha256
      ) {
        throw new Error('configured installScriptSha256 does not match the served asset')
      }
      if (
        resolved.bootstrap.bootstrapArtifactSha256 !== undefined &&
        assets.bootstrapArtifact !== undefined &&
        resolved.bootstrap.bootstrapArtifactSha256 !== assets.bootstrapArtifact.sha256
      ) {
        throw new Error(
          'configured bootstrapArtifactSha256 does not match the served asset',
        )
      }
      const installScriptSha256 =
        resolved.bootstrap.installScriptSha256 ?? assets.installScript?.sha256
      const bootstrapArtifactSha256 =
        resolved.bootstrap.bootstrapArtifactSha256 ?? assets.bootstrapArtifact?.sha256
      const bootstrapArtifactSize = assets.bootstrapArtifact?.size
      const enrollment = new BootstrapEnrollmentService({
        store,
        repo: gateways,
        pki: {
          ...pki,
          controlInstanceId: pki.controlInstanceId,
          caFingerprintSha256: pki.caFingerprintSha256,
        },
        routeId: resolved.bootstrap.routeId,
        bootstrapHost: resolved.bootstrap.host,
        bootstrapPort: resolved.bootstrap.port,
        mtlsUrl:
          resolved.bootstrap.publicMtlsUrl ??
          `wss://${config.serverHost ?? resolved.host}:${resolved.port}${resolved.path}`,
        ...(resolved.bootstrap.publicBootstrapUrl === undefined
          ? {}
          : { publicBootstrapUrl: resolved.bootstrap.publicBootstrapUrl }),
        ...(resolved.bootstrap.initialReleaseDigest === undefined
          ? {}
          : { initialReleaseDigest: resolved.bootstrap.initialReleaseDigest }),
        ...(installScriptSha256 === undefined ? {} : { installScriptSha256 }),
        ...(bootstrapArtifactSha256 === undefined ? {} : { bootstrapArtifactSha256 }),
        ...(bootstrapArtifactSize === undefined ? {} : { bootstrapArtifactSize }),
        ...(resolved.bootstrap.platformArch === undefined &&
        resolved.bootstrap.minimumGlibc === undefined
          ? {}
          : {
              platform: {
                arch: resolved.bootstrap.platformArch ?? hostArch(),
                minimumGlibc: resolved.bootstrap.minimumGlibc ?? '2.28',
              },
            }),
        logger,
      })
      gateway.attachEnrollmentService(enrollment)
      bootstrap = new BootstrapServer({
        pki,
        host: resolved.bootstrap.host,
        port: resolved.bootstrap.port,
        service: enrollment,
        logger,
        ...(assets.installScript === undefined && assets.bootstrapArtifact === undefined
          ? {}
          : { assets }),
      })
      await bootstrap.start()
    }

    try {
      await gateway.start()
    } catch (error) {
      await bootstrap?.stop()
      throw error
    }
    try {
      ctx.provide(provide, gateway)
      ctx.effect(() => async () => {
        await bootstrap?.stop()
        await gateway.stop()
      })
    } catch (error) {
      await bootstrap?.stop()
      await gateway.stop()
      throw error
    }
    return
  }

  assertPlaintextLoopbackAllowed({
    allowPlaintextLoopback: config.allowPlaintextLoopback === true,
    host: resolved.host,
  })
  const gateway = new LegacyTransportServer({ ...config, store, logger })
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
    'starhive.transport': TransportService
  }
}

export * from './config.js'
export { buildMaintenanceFrame } from './control/maintenance.js'
export type { MaintenanceEnvelopeV2 } from './control/channels.js'
export * from './bootstrap/index.js'
export * from './device-relay.js'
export * from './drain.js'
export * from './gateway.js'
export * from './inbox.js'
export * from './known-hosts.js'
export * from './pki.js'
export * from './protocol.js'
export * from './reconcile.js'
export * from './secure-gateway.js'
export * from './service.js'
export * from './ssh-adapter.js'
export * from './ssh-bootstrap.js'
export * from './tty-relay.js'
