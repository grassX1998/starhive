/**
 * `starhive-gateways` — gateway entities, deployment state and
 * local/key-only-SSH provisioning (gateway-plan §4, §9.1, WP11).
 *
 * The plugin is enabled by default in the default profile, but applying it
 * binds nothing and starts no process: deployment is an explicit API/CLI
 * operation. Defaults point at the approved ZT public address and the control
 * loopback backends (8792 bootstrap / 8791 mTLS).
 *
 * It injects only the store. It never reuses the device SSH configuration or
 * the device `mutation slot`; gateway operations live in their own table.
 *
 * @module @starhive/control/gateways
 */
import type { Context } from '@deepseek-ai/cordis'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { openGatewaysRepository } from './instance.js'
import {
  Config,
  resolveGatewaysConfig,
  type Config as GatewaysConfig,
  type ResolvedGatewaysConfig,
} from './config.js'
import { GatewayService } from './service.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-gateways'

/** Gateways persist through the single-writer store only. */
export const inject = [STORE_SERVICE]

/** Service exposed to the API bridge and scripts. */
export const provide = 'starhive.gateways'

export { Config }

/** Plugin entry: register the repository and expose the domain service. */
export function apply(ctx: Context, config: GatewaysConfig = {}): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-gateways requires the "${STORE_SERVICE}" service`)
  }
  const repo = openGatewaysRepository(store)
  const resolved = resolveGatewaysConfig(config, {
    storeHome: store.home,
    envHome: process.env.HOME,
  })
  const principal = { kind: 'web_user' as const, userId: 'web' }
  const service = new GatewayService({
    store,
    repo,
    config: resolved,
    principal,
  })
  ctx.provide(provide, service)
  // The startup scan is bounded and one-shot; it runs after this plugin is
  // assembled so recovery decisions do not block registration. A failure is
  // logged and never replayed blindly.
  queueMicrotask(() => {
    void service.recoverInterrupted().catch((error: unknown) => {
      ctx.logger.warn('[starhive-gateways] startup recovery failed', {
        error: error instanceof Error ? error.message : String(error),
      })
    })
  })
  ctx.logger.info('[starhive-gateways] gateway domain registered', {
    enabled: resolved.enabled,
    bindHost: resolved.bindHost,
    listeners: [resolved.bootstrapPort, resolved.mtlsPort],
    knownHostsPath: resolved.gatewayKnownHostsPath,
    releases: resolved.releaseDirectories.length,
  })
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.gateways': GatewayService
  }
}

export {
  DEFAULT_CONTROL_BOOTSTRAP_PORT,
  DEFAULT_CONTROL_MTLS_PORT,
  DEFAULT_GATEWAY_BIND_HOST,
  DEFAULT_GATEWAY_BOOTSTRAP_PORT,
  DEFAULT_GATEWAY_LIMITS,
  DEFAULT_GATEWAY_MTLS_PORT,
  DEFAULT_GATEWAY_ROUTE_ID,
  buildGatewayConfig,
  buildGatewayListeners,
  resolveGatewaysConfig,
} from './config.js'
export type { Config as GatewaysConfig, ResolvedGatewaysConfig }
export { GatewayService, GatewayServiceError, closedGatewayErrorCode } from './service.js'
export type {
  GatewayAdminPort,
  GatewayAdminView,
  GatewayOperationView,
  GatewayRecoveryEntry,
  GatewayRecoveryReport,
  GatewayServiceOptions,
  GatewayStatusView,
} from './service.js'
export {
  GATEWAY_OPERATION_STAGES,
  gatewayConfigHash,
  gatewayOperationIntentSchema,
  gatewayTargetOperationLockSchema,
  parseGatewayOperationIntent,
  parseGatewayTargetOperationLock,
  serializeIntent,
  serializeTargetOperationLock,
} from './intent.js'
export type {
  GatewayEvidenceCheck,
  GatewayOperationIntent,
  GatewayOperationStage,
  GatewayReleaseEvidence,
  GatewayTargetEvidence,
  GatewayTargetIdentityEvidence,
  GatewayTargetOperationLock,
} from './intent.js'
export {
  AttachedGatewayProvisioner,
  LocalGatewayProvisioner,
  SshGatewayProvisioner,
  GATEWAY_TARGET_LOCK_LEASE_MS,
  GatewayProvisioningError,
  buildTargetLock,
  processStartTime,
  targetLockIsLive,
} from './provisioning.js'
export type {
  GatewayDeploymentTarget,
  GatewayProvisioner,
  ProvisionCheck,
  ProvisionInput,
  ProvisionResult,
  StatusResult,
} from './provisioning.js'
export {
  activateRelease,
  assertGatewayCompatibleEdge,
  digestFromReleaseLink,
  gatewayInstallLayout,
  gatewayManifestDigest,
  gatewayReleaseFromToolchainManifest,
  gatewayReleaseManifestSchema,
  gatewayTreeDigest,
  packGatewayRelease,
  publishReleaseToHome,
  readGatewayReleaseManifest,
  readHomeRollbackEvidence,
  readVerifiedGatewayRelease,
  rollbackRelease,
  writeDeploymentConfig,
  GatewayReleaseError,
} from './release-installer.js'
export type {
  GatewayReleaseManifest,
  PackGatewayReleaseOptions,
  PublishedGatewayRelease,
} from './release-installer.js'
export { openGatewaysRepository } from './instance.js'
export { GatewayKnownHostsStore, GatewayHostKeyError } from './known-hosts.js'
export {
  buildGatewayScpArgs,
  buildGatewaySshArgs,
  gatewaySshConnectionArgs,
  GatewaySshProcess,
  GatewaySshProcessError,
} from './ssh-process.js'
export type { GatewaySshProcessOptions, GatewaySshTarget } from './ssh-process.js'
