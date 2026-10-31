/**
 * `@starhive/gateway` — standalone transparent TCP relay for starhive.
 *
 * No DSH/Cordis dependency: this package is a plain Node ≥22 application (and
 * reusable library for the WP11 deployment adapter). It owns the relay, strict
 * config loading, the read-only local status UDS and the local-managed install
 * layout. It does not implement bootstrap business logic, enrollment, tokens,
 * artifact caching or SSH provisioning.
 *
 * @module @starhive/gateway
 */
export {
  GATEWAY_ERROR_CODES,
  GATEWAY_SERVICES,
  type GatewayConfig,
  type GatewayDeploymentMode,
  type GatewayId,
  type GatewayListener,
  type GatewayLimits,
  type GatewayService,
} from '@starhive/contracts'
export {
  GatewayConfigError,
  InstallLayoutError,
  RelayStartError,
  GATEWAY_CONFIG_ERROR_CODES,
  INSTALL_LAYOUT_ERROR_CODES,
  RELAY_ERROR_CODES,
  type GatewayConfigErrorCode,
  type InstallLayoutErrorCode,
  type RelayErrorCode,
} from './errors.js'
export {
  DEFAULT_IDLE_TIMEOUT_MS,
  GatewayRelay,
  type GatewayRelayOptions,
  type RelayCounters,
  type RelayListenerStatus,
  type RelaySnapshot,
} from './relay.js'
export {
  MAX_GATEWAY_CONFIG_BYTES,
  loadGatewayConfig,
  validateGatewayConfig,
  writeGatewayConfigAtomic,
} from './config.js'
export {
  createJsonLogger,
  createMemoryLogger,
  noopLogger,
  type RelayLogEvent,
  type RelayLogEventName,
  type RelayLogger,
} from './logger.js'
export {
  GATEWAY_STATUS_SCHEMA_VERSION,
  GatewayStatusServer,
  type GatewayStatusListener,
  type GatewayStatusReport,
  type GatewayStatusServerOptions,
} from './status.js'
export {
  GATEWAY_HOME_RELATIVE,
  GATEWAY_IDENTITY_SCHEMA_VERSION,
  activateGatewayRelease,
  atomicWritePrivateFile,
  computeTreeDigest,
  ensureInstallLayout,
  inspectInstallLayout,
  installLayout,
  publishGatewayRelease,
  readGatewayIdentity,
  readReleaseLink,
  rollbackGatewayRelease,
  verifyGatewayRelease,
  writeGatewayIdentity,
  type ActivatedRelease,
  type ActivateReleaseOptions,
  type GatewayIdentityRecord,
  type InstallLayout,
  type InstallLayoutOptions,
  type LayoutCheck,
  type LayoutInspection,
  type PublishReleaseOptions,
  type PublishedRelease,
  type VerifiedRelease,
} from './installLayout.js'
export {
  main,
  parseGatewayArgs,
  startGateway,
  type GatewayCliParse,
  type RunningGateway,
  type StartGatewayOptions,
} from './app.js'
