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
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import type { RepositoryHandle } from '../core/store/index.js'
import { join } from 'node:path'
import { Config, resolveDevicesConfig } from './config.js'
import { artifactsReleaseCatalog } from './release-catalog.js'
import { retireLegacySshMaterial } from './retire-legacy.js'
import { DeviceEnrollmentSlots } from './enrollment.js'
import { TransportOtaLifecyclePort } from './ota-port.js'
import { DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
import {
  DeviceService,
  type DeviceAdmissionSink,
  type DeviceServiceOptions,
  type MetricsVolatileSource,
} from './service.js'
import type { OtaReleaseCatalogPort } from './deployment.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-devices'

/** devices depends on the store and the transport gateway (docs/21 §1.1). */
export const inject = [STORE_SERVICE, 'starhive.transport']

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.devices'

export { Config }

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
  // Published artifacts are the only upgrade source (WP14a). The devices
  // domain no longer reads a local SSH bootstrap directory. The artifact
  // service may provide asynchronously, so every lookup goes through the
  // current source instead of snapshotting it at apply time.
  let publishedReleases:
    | import('./release-catalog.js').PublishedReleaseSource
    | undefined
  const releaseCatalog: OtaReleaseCatalogPort = {
    byManifestId: (manifestId) =>
      publishedReleases === undefined
        ? undefined
        : artifactsReleaseCatalog(publishedReleases).byManifestId(manifestId),
    byReleaseDigest: (releaseDigest) =>
      publishedReleases === undefined
        ? undefined
        : artifactsReleaseCatalog(publishedReleases).byReleaseDigest(releaseDigest),
  }
  // Remove control-held SSH material from the retired registration path.
  const pkiRoot = transport.pki?.root ?? join(store.home, 'pki')
  const retired = retireLegacySshMaterial({ store, pkiDir: pkiRoot })
  if (retired.files.length > 0 || retired.deviceKeys > 0) {
    ctx.logger.info('[starhive-devices] retired device SSH material', {
      files: retired.files,
      deviceKeys: retired.deviceKeys,
    })
  }
  const service = new DeviceService({
    ...config,
    store,
    transport,
    ...(admission === undefined ? {} : { admission }),
    ...(metricsSource === undefined ? {} : { metricsSource }),
    ota: new TransportOtaLifecyclePort(transport),
    releaseCatalog,
    // `succeeded` is derived only from the target digest's /node broker.
    brokerActive: (deviceId, targetDigest) =>
      transport.getDeviceReleaseDigest?.(deviceId) === targetDigest,
    ...(transport.pki === undefined ? {} : { identityPki: transport.pki }),
    clock: store.clock,
    recoverPendingOnStart: true,
    warn: (message, detail) => ctx.logger.warn(message, detail),
  })
  // The bootstrap listener writes device/enrollment/operation rows through this
  // port inside the same store transaction as the claim. Until this point a
  // claim fails closed (`ENROLLMENT_UNAVAILABLE`).
  const enrollmentSlots = new DeviceEnrollmentSlots(
    store.repo(DEVICES_REPOSITORY) as RepositoryHandle<typeof DEVICES_STATEMENTS>,
  )
  transport.setEnrollmentSlots?.(enrollmentSlots)
  // Optional artifact routes: the secure transport mounts them and asks this
  // read-only port for certificate-bound release permissions. The artifacts
  // plugin can provide after this plugin applies, so bind through a dynamic
  // injection rather than a one-shot lookup.
  type ArtifactPort = import('./release-catalog.js').PublishedReleaseSource & {
    setAuthorizationProvider?(provider: {
      authorizeArtifactAccess(deviceId: string): unknown
    }): void
  }
  const bindArtifacts = (artifactAuth: ArtifactPort | undefined): void => {
    publishedReleases = artifactAuth
    artifactAuth?.setAuthorizationProvider?.({
      authorizeArtifactAccess: (deviceId) =>
        enrollmentSlots.readArtifactAuthorization(deviceId),
    })
  }
  ctx.inject(['starhive.artifacts'], (injected) => {
    bindArtifacts(
      injected.get('starhive.artifacts') as ArtifactPort | undefined,
    )
    injected.effect(() => () => bindArtifacts(undefined))
  })
  // Proof-only identity routes ride the same mTLS listener; they exist only
  // when the devices domain owns a control PKI.
  service.identity?.mount(transport)
  service.start()
  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => {
      transport.setEnrollmentSlots?.(undefined)
      bindArtifacts(undefined)
      service.stop()
    })
  } catch (error) {
    transport.setEnrollmentSlots?.(undefined)
    bindArtifacts(undefined)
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
export * from './enrollment.js'
export * from './errors.js'
export * from './metrics.js'
export * from './projection.js'
export * from './release-catalog.js'
export * from './retire-legacy.js'
export * from './repository.js'
export * from './service.js'
