/**
 * transport gateway configuration (docs/21 §1.1).
 *
 * The gateway listens on its own WS port (separate from DSH's HTTP server) and
 * always uses the secure mTLS v2 assembly. The v1 token/plaintext mode was
 * retired (WP14a, oracle-design §8.4).
 *
 * @module @starhive/control/transport/config
 */
import Schema from '@deepseek-ai/schemastery'

export const DEFAULT_TRANSPORT_HOST = '127.0.0.1'
export const DEFAULT_TRANSPORT_PORT = 8787
export const DEFAULT_TRANSPORT_PATH = '/node'
export const DEFAULT_ACK_TIMEOUT_MS = 10_000
export const DEFAULT_DRAIN_INTERVAL_MS = 250
export const DEFAULT_DRAIN_BATCH_SIZE = 100
export const DEFAULT_RECONCILE_MAX_EVENTS = 500
export const DEFAULT_TTY_BUFFER_FRAMES = 2_048
export const DEFAULT_TTY_SUBSCRIBER_BACKLOG = 512
export const DEFAULT_TTY_DEDUPE_SIZE = 1_024

/** Public bootstrap listener defaults (gateway-plan §1/§2). */
export const DEFAULT_BOOTSTRAP_ENABLED = true
export const DEFAULT_BOOTSTRAP_HOST = '127.0.0.1'
export const DEFAULT_BOOTSTRAP_PORT = 8_792
export const DEFAULT_BOOTSTRAP_ROUTE_ID = 'route_main'

/** Public enrollment listener configuration (server-only TLS). */
export interface BootstrapConfig {
  /** Start the sibling bootstrap listener (tests can disable it). */
  enabled?: boolean
  /** Bind address; defaults to loopback. Port 0 requests an ephemeral port. */
  host?: string
  port?: number
  /** Route selector embedded in tickets/descriptors; not an authorization. */
  routeId?: string
  /** Public URL written into descriptors; defaults to the bind address. */
  publicBootstrapUrl?: string
  /** Public mTLS URL written into the issued device config. */
  publicMtlsUrl?: string
  /** Release digest bound to the initial install operation/grant (WP05). */
  initialReleaseDigest?: string
  /** Digest of the install script referenced by the generated command (WP05). */
  installScriptSha256?: string
  /** Digest of the portable bootstrap artifact (WP05). */
  bootstrapArtifactSha256?: string
  /** Static install script served at `/bootstrap/v1/install.sh` (WP05). */
  installScriptPath?: string
  /** Static bootstrap artifact served at `/bootstrap/v1/bootstrap.tar.gz` (WP05). */
  bootstrapArtifactPath?: string
  /** Architecture of the packed bootstrap artifact (defaults to this host). */
  platformArch?: 'x64' | 'arm64'
  /** glibc lower bound of the packed artifact (defaults to the WP00 candidate). */
  minimumGlibc?: string
}

/** Fully resolved bootstrap configuration. */
export interface ResolvedBootstrapConfig {
  enabled: boolean
  host: string
  port: number
  routeId: string
  publicBootstrapUrl?: string
  publicMtlsUrl?: string
  initialReleaseDigest?: string
  installScriptSha256?: string
  bootstrapArtifactSha256?: string
  installScriptPath?: string
  bootstrapArtifactPath?: string
  platformArch?: 'x64' | 'arm64'
  minimumGlibc?: string
}

/** plugin config surface (`Config` in the Cordis plugin). */
export interface Config {
  /** Control data home used for PKI material; defaults to `store.home`. */
  home?: string
  /** Host covered by the server certificate SAN; defaults to `host`. */
  serverHost?: string
  /** Listen address; defaults to loopback. */
  host?: string
  /** Listen port; `0` requests an ephemeral port (tests). */
  port?: number
  /**
   * Exact WS path accepted by the secure listener. Empty is rejected by
   * `ControlTransportServer` (an empty path would match everything).
   */
  path?: string
  /** How long a delivery waits for the node's `transport.ack`. */
  ackTimeoutMs?: number
  /** Outbox retry cadence; `0` disables the timer (tests drive `drain()` manually). */
  drainIntervalMs?: number
  /** Maximum outbox rows examined per drain pass. */
  drainBatchSize?: number
  /** Enable reconcile requests when a device (re)registers. */
  reconcileEnabled?: boolean
  /** Upper bound of events requested per `sync.reconcile` call. */
  reconcileMaxEvents?: number
  /** Retained `tty.stream` frames per stream (oldest dropped with a gap). */
  ttyBufferFrames?: number
  /** Per-subscriber tty backlog before frames are dropped with a gap. */
  ttySubscriberBacklog?: number
  /** In-memory duplicate window for inbound `tty.stream` messageIds. */
  ttyDedupeSize?: number
  /** Public bootstrap listener; enabled by default on loopback:8792. */
  bootstrap?: BootstrapConfig
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  home: Schema.string().required(false).description('STARHIVE_HOME override for PKI'),
  serverHost: Schema.string().required(false).description('server certificate SAN host'),
  host: Schema.string().default(DEFAULT_TRANSPORT_HOST),
  port: Schema.natural().max(65_535).default(DEFAULT_TRANSPORT_PORT),
  path: Schema.string().default(DEFAULT_TRANSPORT_PATH),
  ackTimeoutMs: Schema.natural().min(1).default(DEFAULT_ACK_TIMEOUT_MS),
  drainIntervalMs: Schema.natural().default(DEFAULT_DRAIN_INTERVAL_MS),
  drainBatchSize: Schema.natural().min(1).default(DEFAULT_DRAIN_BATCH_SIZE),
  reconcileEnabled: Schema.boolean().default(true),
  reconcileMaxEvents: Schema.natural().min(1).default(DEFAULT_RECONCILE_MAX_EVENTS),
  ttyBufferFrames: Schema.natural().min(1).default(DEFAULT_TTY_BUFFER_FRAMES),
  ttySubscriberBacklog: Schema.natural().min(1).default(DEFAULT_TTY_SUBSCRIBER_BACKLOG),
  ttyDedupeSize: Schema.natural().min(1).default(DEFAULT_TTY_DEDUPE_SIZE),
  bootstrap: Schema.object({
    enabled: Schema.boolean().default(DEFAULT_BOOTSTRAP_ENABLED),
    host: Schema.string().default(DEFAULT_BOOTSTRAP_HOST),
    port: Schema.natural().max(65_535).default(DEFAULT_BOOTSTRAP_PORT),
    routeId: Schema.string().default(DEFAULT_BOOTSTRAP_ROUTE_ID),
    publicBootstrapUrl: Schema.string(),
    publicMtlsUrl: Schema.string(),
    initialReleaseDigest: Schema.string(),
    installScriptSha256: Schema.string(),
    bootstrapArtifactSha256: Schema.string(),
    installScriptPath: Schema.string(),
    bootstrapArtifactPath: Schema.string(),
    platformArch: Schema.union(['x64', 'arm64'] as const),
    minimumGlibc: Schema.string(),
  }),
})

/** Fully resolved runtime config (defaults + normalized path). */
export interface ResolvedTransportConfig {
  host: string
  port: number
  path: string
  ackTimeoutMs: number
  drainIntervalMs: number
  drainBatchSize: number
  reconcileEnabled: boolean
  reconcileMaxEvents: number
  ttyBufferFrames: number
  ttySubscriberBacklog: number
  ttyDedupeSize: number
  bootstrap: ResolvedBootstrapConfig
}

/** Fill defaults and normalize the path to either `''` or a leading slash. */
export function resolveTransportConfig(options: Config = {}): ResolvedTransportConfig {
  const path = options.path ?? DEFAULT_TRANSPORT_PATH
  return {
    host: options.host ?? DEFAULT_TRANSPORT_HOST,
    port: options.port ?? DEFAULT_TRANSPORT_PORT,
    path: path.length === 0 || path === '/' ? '' : path.startsWith('/') ? path : `/${path}`,
    ackTimeoutMs: options.ackTimeoutMs ?? DEFAULT_ACK_TIMEOUT_MS,
    drainIntervalMs: options.drainIntervalMs ?? DEFAULT_DRAIN_INTERVAL_MS,
    drainBatchSize: options.drainBatchSize ?? DEFAULT_DRAIN_BATCH_SIZE,
    reconcileEnabled: options.reconcileEnabled ?? true,
    reconcileMaxEvents: options.reconcileMaxEvents ?? DEFAULT_RECONCILE_MAX_EVENTS,
    ttyBufferFrames: options.ttyBufferFrames ?? DEFAULT_TTY_BUFFER_FRAMES,
    ttySubscriberBacklog:
      options.ttySubscriberBacklog ?? DEFAULT_TTY_SUBSCRIBER_BACKLOG,
    ttyDedupeSize: options.ttyDedupeSize ?? DEFAULT_TTY_DEDUPE_SIZE,
    bootstrap: {
      enabled: options.bootstrap?.enabled ?? DEFAULT_BOOTSTRAP_ENABLED,
      host: options.bootstrap?.host ?? DEFAULT_BOOTSTRAP_HOST,
      port: options.bootstrap?.port ?? DEFAULT_BOOTSTRAP_PORT,
      routeId: options.bootstrap?.routeId ?? DEFAULT_BOOTSTRAP_ROUTE_ID,
      ...(options.bootstrap?.publicBootstrapUrl === undefined
        ? {}
        : { publicBootstrapUrl: options.bootstrap.publicBootstrapUrl }),
      ...(options.bootstrap?.publicMtlsUrl === undefined
        ? {}
        : { publicMtlsUrl: options.bootstrap.publicMtlsUrl }),
      ...(options.bootstrap?.initialReleaseDigest === undefined
        ? {}
        : { initialReleaseDigest: options.bootstrap.initialReleaseDigest }),
      ...(options.bootstrap?.installScriptSha256 === undefined
        ? {}
        : { installScriptSha256: options.bootstrap.installScriptSha256 }),
      ...(options.bootstrap?.bootstrapArtifactSha256 === undefined
        ? {}
        : { bootstrapArtifactSha256: options.bootstrap.bootstrapArtifactSha256 }),
      ...(options.bootstrap?.installScriptPath === undefined
        ? {}
        : { installScriptPath: options.bootstrap.installScriptPath }),
      ...(options.bootstrap?.bootstrapArtifactPath === undefined
        ? {}
        : { bootstrapArtifactPath: options.bootstrap.bootstrapArtifactPath }),
      ...(options.bootstrap?.platformArch === undefined
        ? {}
        : { platformArch: options.bootstrap.platformArch }),
      ...(options.bootstrap?.minimumGlibc === undefined
        ? {}
        : { minimumGlibc: options.bootstrap.minimumGlibc }),
    },
  }
}
