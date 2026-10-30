/**
 * `starhive-devices` — device registration, capability aggregation and derived
 * online state (docs/21 §1.1, §3).
 *
 * The plugin owns no transport mechanics: it consumes the `starhive.transport`
 * gateway's `onDeviceSeen` stream and its connection registry, persists durable
 * device rows through `starhive.store`, and exposes `starhive.devices` for
 * `mainagent` (`nodes_list`) and the web device view.
 *
 * @module @starhive/control/devices
 */
import type { Context } from '@deepseek-ai/cordis'
import { join } from 'node:path'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import {
  LocalLoopbackSshBootstrap,
  SystemSshBootstrap,
  readToolchainManifest,
  type SshBootstrapPort,
  type SshDeployTarget,
} from '../transport/index.js'
import { Config, resolveDevicesConfig } from './config.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceServiceOptions,
  type MetricsVolatileSource,
} from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-devices'

/** devices depends on the store and the transport gateway (docs/21 §1.1). */
export const inject = [STORE_SERVICE, 'starhive.transport']

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.devices'

export { Config }

/** Build the configured SSH adapter; `undefined` fails deployments closed. */
function createSshBootstrap(
  resolved: ReturnType<typeof resolveDevicesConfig>,
): SshBootstrapPort | undefined {
  if (resolved.sshBootstrapMode === 'local' && resolved.sshBootstrapRoot !== undefined) {
    return new LocalLoopbackSshBootstrap({ root: resolved.sshBootstrapRoot })
  }
  if (
    resolved.sshBootstrapMode !== 'ssh' ||
    resolved.sshReleaseDir === undefined ||
    resolved.sshControlUrl === undefined ||
    resolved.sshPkiDir === undefined
  ) {
    return undefined
  }
  const pkiRoot = resolved.sshPkiDir
  const targets: SshDeployTarget[] = resolved.sshTargets.map((target) => ({
    ref: target.ref,
    name: target.name,
    host: target.host,
    user: target.user,
    port: target.port,
    ...(target.hostKeyFingerprint === undefined
      ? {}
      : { hostKeyFingerprint: target.hostKeyFingerprint }),
    ...(resolved.sshIdentityFile === undefined
      ? {}
      : { identityFile: resolved.sshIdentityFile }),
    ...(resolved.sshKnownHostsFile === undefined
      ? {}
      : { knownHostsFile: resolved.sshKnownHostsFile }),
  }))
  return new SystemSshBootstrap({
    targets,
    releaseDirectory: resolved.sshReleaseDir,
    manifest: readToolchainManifest(resolved.sshReleaseDir),
    pki: {
      root: pkiRoot,
      caKeyPath: join(pkiRoot, 'ca.key'),
      caCertPath: join(pkiRoot, 'ca.crt'),
      serverKeyPath: join(pkiRoot, 'server.key'),
      serverCertPath: join(pkiRoot, 'server.crt'),
    },
    controlUrl: resolved.sshControlUrl,
    controlSpkiSha256: resolved.sshControlSpkiSha256 ?? '',
    ...(resolved.sshKnownHostsFile === undefined
      ? {}
      : { knownHostsFile: resolved.sshKnownHostsFile }),
    ...(resolved.sshIdentityFile === undefined
      ? {}
      : { identityFile: resolved.sshIdentityFile }),
  })
}

/**
 * Plugin entry: self-register the control host, subscribe to device sightings
 * and expose the service. The subscription and admission provider are released
 * when the fiber unloads (the gateway then fails closed); persisted rows stay.
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-devices requires the "${STORE_SERVICE}" service`)
  }
  const transport = ctx.get('starhive.transport')
  if (transport === undefined) {
    throw new Error('starhive-devices requires the "starhive.transport" service')
  }

  const resolved = resolveDevicesConfig(config)
  const admission =
    typeof (transport as Partial<DeviceAdmissionSink>).setAdmissionProvider === 'function'
      ? (transport as unknown as DeviceAdmissionSink)
      : undefined
  // Production secure gateways expose volatile ingest; the v1 gateway does not,
  // so metrics stay unbound rather than throwing at assembly time.
  const metricsSource =
    typeof (transport as Partial<MetricsVolatileSource>).onVolatile === 'function'
      ? (transport as unknown as MetricsVolatileSource)
      : undefined
  let sshBootstrap: SshBootstrapPort | undefined
  try {
    sshBootstrap = createSshBootstrap(resolved)
  } catch (error) {
    // A missing/corrupt release must not prevent control from starting; every
    // deployment still fails closed because no adapter is mounted.
    ctx.logger.warn('[starhive-devices] SSH adapter unavailable', {
      error: error instanceof Error ? error.message : 'unknown',
    })
  }
  const service = new DeviceService({
    ...config,
    store,
    transport: transport as DeviceServiceOptions['transport'],
    ...(admission === undefined ? {} : { admission }),
    ...(metricsSource === undefined ? {} : { metricsSource }),
    ...(sshBootstrap === undefined ? {} : { sshBootstrap }),
    // A device counts as deployed only once its mTLS connection is visible;
    // install success alone never means `succeeded`.
    brokerConnected: (deviceId) =>
      (transport as DeviceServiceOptions['transport']).getDevice(deviceId) !== undefined,
    recoverPendingOnStart: true,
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

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.devices': DeviceService
  }
}

export * from './agent-metadata.js'
export * from './api.js'
export * from './config.js'
export * from './deployment.js'
export * from './errors.js'
export * from './metrics.js'
export * from './projection.js'
export * from './repository.js'
export * from './service.js'
