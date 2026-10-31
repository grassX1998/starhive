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
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { join } from 'node:path'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import type { RepositoryHandle } from '../core/store/index.js'
import {
  LocalLoopbackSshBootstrap,
  SystemSshBootstrap,
  type SshBootstrapPort,
  type SshDeployTarget,
  type SshTargetResolver,
} from '../transport/index.js'
import { readToolchainManifest } from '../artifacts/index.js'
import { Config, resolveDevicesConfig, type ResolvedDevicesConfig } from './config.js'
import { DeviceEnrollmentSlots } from './enrollment.js'
import { DEVICES_REPOSITORY, DEVICES_STATEMENTS } from './repository.js'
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

/** Digest that identifies this control instance in the remote install marker. */
export function installOwnerIdentity(selfDeviceId: string | undefined): string {
  return createHash('sha256')
    .update(`starhive-install-owner:${selfDeviceId ?? 'control'}`, 'utf8')
    .digest('hex')
}

/**
 * Product preflight (M4): a usable `ssh` bootstrap needs the system sshpass
 * binary, the packed release directory and the control URL/PKI/SPKI config.
 * Missing pieces are reported explicitly instead of failing every enrollment.
 */
export function assertSshPreflight(resolved: ResolvedDevicesConfig): string[] {
  if (resolved.sshBootstrapMode !== 'ssh') return []
  const problems: string[] = []
  const sshpass = resolved.sshPassBinary ?? 'sshpass'
  const probe = spawnSync(sshpass, ['-V'], { stdio: 'ignore' })
  if ((probe.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') {
    problems.push(`sshBootstrapMode=ssh requires the system binary "${sshpass}" (install sshpass)`)
  }
  if (resolved.sshReleaseDir === undefined || !existsSync(resolved.sshReleaseDir)) {
    problems.push('sshBootstrapMode=ssh requires an existing sshReleaseDir with manifest.json')
  }
  if (resolved.sshControlUrl === undefined) {
    problems.push('sshBootstrapMode=ssh requires sshControlUrl')
  }
  if (resolved.sshPkiDir === undefined) {
    problems.push('sshBootstrapMode=ssh requires sshPkiDir')
  }
  if (
    resolved.sshControlSpkiSha256 === undefined ||
    !/^[a-f0-9]{64}$/.test(resolved.sshControlSpkiSha256)
  ) {
    problems.push('sshBootstrapMode=ssh requires sshControlSpkiSha256 (64 lowercase hex)')
  }
  return problems
}

/** Optional adapter budgets; production defaults apply when unset. */
function sshTimeoutOptions(
  resolved: ResolvedDevicesConfig,
): { sshMs?: number; scpMs?: number; activateMs?: number } | undefined {
  const timeouts = {
    ...(resolved.sshTimeoutMs === undefined ? {} : { sshMs: resolved.sshTimeoutMs }),
    ...(resolved.sshScpTimeoutMs === undefined ? {} : { scpMs: resolved.sshScpTimeoutMs }),
    ...(resolved.sshActivateTimeoutMs === undefined
      ? {}
      : { activateMs: resolved.sshActivateTimeoutMs }),
  }
  return Object.keys(timeouts).length === 0 ? undefined : timeouts
}

/** Build the configured SSH adapter; `undefined` fails deployments closed. */
function createSshBootstrap(
  resolved: ReturnType<typeof resolveDevicesConfig>,
  resolveTarget: SshTargetResolver,
  onHostKeyVerified: (facts: {
    ref: string
    host: string
    port: number
    fingerprint: string
  }) => void,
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
    resolveTarget,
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
    // Password targets are isolated to control's own known_hosts and the
    // remote install slot is claimed by this control identity.
    deviceKnownHostsFile:
      resolved.sshDeviceKnownHostsFile ?? join(pkiRoot, 'device-hostkeys'),
    installOwnerIdentity: installOwnerIdentity(resolved.selfDeviceId),
    onHostKeyVerified,
    ...(resolved.sshPassBinary === undefined
      ? {}
      : { sshPassBinary: resolved.sshPassBinary }),
    ...(resolved.sshKeyscanBinary === undefined
      ? {}
      : { sshKeyscanBinary: resolved.sshKeyscanBinary }),
    ...(resolved.sshKnownHostsFile === undefined
      ? {}
      : { knownHostsFile: resolved.sshKnownHostsFile }),
    ...(resolved.sshIdentityFile === undefined
      ? {}
      : { identityFile: resolved.sshIdentityFile }),
    ...(sshTimeoutOptions(resolved) === undefined
      ? {}
      : { timeouts: sshTimeoutOptions(resolved) }),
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
  const preflight = assertSshPreflight(resolved)
  if (preflight.length > 0) {
    ctx.logger.warn('[starhive-devices] SSH bootstrap preflight failed', {
      problems: preflight,
    })
  }
  // The adapter is built before the service, but target/credential resolution
  // and TOFU persistence are owned by the service. This holder breaks the
  // construction cycle without snapshotting targets.
  const holder: {
    resolveTarget?: SshTargetResolver
    service?: DeviceService
  } = {}
  try {
    sshBootstrap = createSshBootstrap(
      resolved,
      (request) => {
        if (holder.service === undefined) {
          return {
            error: {
              code: 'SSH_TARGET_UNKNOWN',
              message: 'the devices service is not assembled yet',
              retryable: true,
            },
          }
        }
        return holder.service.resolveSshDeploymentTarget(request)
      },
      (facts) => holder.service?.recordHostKeyVerified(facts),
    )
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
    transport,
    ...(admission === undefined ? {} : { admission }),
    ...(metricsSource === undefined ? {} : { metricsSource }),
    ...(sshBootstrap === undefined ? {} : { sshBootstrap }),
    // A device counts as deployed only once its mTLS connection is visible;
    // install success alone never means `succeeded`.
    brokerConnected: (deviceId) => transport.getDevice(deviceId) !== undefined,
    recoverPendingOnStart: true,
    warn: (message, detail) => ctx.logger.warn(message, detail),
  })
  holder.service = service
  // The bootstrap listener writes device/enrollment/operation rows through this
  // port inside the same store transaction as the claim. Until this point a
  // claim fails closed (`ENROLLMENT_UNAVAILABLE`).
  const enrollmentSlots = new DeviceEnrollmentSlots(
    store.repo(DEVICES_REPOSITORY) as RepositoryHandle<typeof DEVICES_STATEMENTS>,
  )
  transport.setEnrollmentSlots?.(enrollmentSlots)
  // Optional artifact routes: the secure transport mounts them and asks this
  // read-only port for certificate-bound release permissions.
  const artifacts = ctx.get('starhive.artifacts') as
    | {
        setAuthorizationProvider?(provider: {
          authorizeArtifactAccess(deviceId: string): unknown
        }): void
      }
    | undefined
  artifacts?.setAuthorizationProvider?.({
    authorizeArtifactAccess: (deviceId) =>
      enrollmentSlots.readArtifactAuthorization(deviceId),
  })
  service.start()
  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => {
      transport.setEnrollmentSlots?.(undefined)
      artifacts?.setAuthorizationProvider?.({
        authorizeArtifactAccess: () => undefined,
      })
      service.stop()
    })
  } catch (error) {
    transport.setEnrollmentSlots?.(undefined)
    artifacts?.setAuthorizationProvider?.({
      authorizeArtifactAccess: () => undefined,
    })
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
export * from './repository.js'
export * from './service.js'
