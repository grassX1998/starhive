/**
 * Single Config of the `@starhive/dsh` plugin and its derivation into the
 * per-module configs of the composed control sub-modules (docs/21 §1.4).
 *
 * Design rules:
 * - Distributable defaults carry no machine address, path, identity or secret.
 *   The profile overrides the `starhive` row with a **complete** config
 *   (id-targeted overrides replace the whole config) and supplies secrets via
 *   `!!js process.env.*`.
 * - Values shared by several modules have one source here (`webUser`, `self`,
 *   `endpoints`); {@link deriveModuleConfigs} fans them out.
 *
 * @module @starhive/dsh/config
 */
import Schema from '@deepseek-ai/schemastery'

/** Shared network endpoints of control and its gateway. */
export interface EndpointsConfig {
  /** Public (ZT) host of the gateway entry; also the control server cert SAN. */
  publicHost?: string
  /** control mTLS listener (loopback, behind the gateway). */
  transportPort: number
  /** control bootstrap listener (loopback, behind the gateway). */
  bootstrapPort: number
  /** Public gateway bootstrap port. */
  gatewayBootstrapPort: number
  /** Public gateway mTLS port. */
  gatewayMtlsPort: number
}

export interface StarhiveConfig {
  home: { home?: string; dbPath?: string; orphanPolicy?: 'discard' | 'adopt' }
  webUser: { id: string; token?: string; requireToken: boolean }
  self: { deviceId?: string; name?: string; capabilities?: Record<string, unknown> }
  endpoints: EndpointsConfig
  transport: {
    host: string
    path: string
    bootstrap: {
      enabled: boolean
      host: string
      routeId: string
      publicBootstrapUrl?: string
      publicMtlsUrl?: string
      initialReleaseDigest?: string
      installScriptPath?: string
      bootstrapArtifactPath?: string
    }
  }
  artifacts: { releaseDirectories: string[] }
  gateways: {
    enabled: boolean
    defaultDeploymentMode: 'local-managed' | 'ssh-managed' | 'attached'
    bindHost?: string
    releaseDirectories: string[]
    /** Pass-through for the remaining gateways fields (ssh*, timeouts, ...). */
    advanced: Record<string, unknown>
  }
  agents: { definitions: Record<string, unknown>[] }
  scenarios: { seeds?: unknown[] }
  sessions: { tickIntervalMs: number }
  review: { tickIntervalMs: number }
  memory: { maintenanceAgentDefId?: string; maintenanceDeviceId?: string; maintenanceSchedule?: unknown }
  vault: { lockPolicy: 'wait' | 'fail'; readProbeIntervalMs: number }
  tty: { allowDevices: string[] }
  dsh: { promptTimeoutMs?: number; pageSize?: number }
  mainagent: Record<string, unknown>
  api: { trustedOrigins: string[] }
}

const optString = (description: string) => Schema.string().required(false).description(description)

/** Schemastery validator for {@link StarhiveConfig}. */
export const Config: Schema<StarhiveConfig> = Schema.object({
  home: Schema.object({
    home: optString('STARHIVE_HOME override; omitted → env STARHIVE_HOME → ~/.local/share/starhive'),
    dbPath: optString('SQLite path (relative paths resolve against home)'),
    orphanPolicy: Schema.union(['discard', 'adopt'] as const).required(false),
  }).default({}),
  webUser: Schema.object({
    id: Schema.string().default('web').description('single web user id (policy/api/flow)'),
    token: optString('web user static token — supply via !!js process.env.STARHIVE_WEB_TOKEN only'),
    requireToken: Schema.boolean()
      .default(true)
      .description('fail closed when token is missing (dev/test may set false)'),
  }).default({ id: 'web', requireToken: true }),
  self: Schema.object({
    deviceId: optString('control self device id (dev_*); omitted → no self registration'),
    name: optString('self device display name'),
    capabilities: Schema.dict(Schema.any()).required(false),
  }).default({}),
  endpoints: Schema.object({
    publicHost: optString('public gateway host (ZT address); also the control server cert SAN'),
    transportPort: Schema.natural().default(8791),
    bootstrapPort: Schema.natural().default(8792),
    gatewayBootstrapPort: Schema.natural().default(8843),
    gatewayMtlsPort: Schema.natural().default(8844),
  }).default({ transportPort: 8791, bootstrapPort: 8792, gatewayBootstrapPort: 8843, gatewayMtlsPort: 8844 }),
  transport: Schema.object({
    host: Schema.string().default('127.0.0.1'),
    path: Schema.string().default('/node'),
    bootstrap: Schema.object({
      enabled: Schema.boolean().default(true),
      host: Schema.string().default('127.0.0.1'),
      routeId: Schema.string().default('route_main'),
      publicBootstrapUrl: optString('defaults to https://<publicHost>:<gatewayBootstrapPort>/bootstrap/v1'),
      publicMtlsUrl: optString('defaults to wss://<publicHost>:<gatewayMtlsPort>/node'),
      initialReleaseDigest: optString('device release bound into first-install grants'),
      installScriptPath: optString('install.sh served by the bootstrap listener'),
      bootstrapArtifactPath: optString('bootstrap.tar.gz served by the bootstrap listener'),
    }).default({ enabled: true, host: '127.0.0.1', routeId: 'route_main' }),
  }).default({
    host: '127.0.0.1',
    path: '/node',
    bootstrap: { enabled: true, host: '127.0.0.1', routeId: 'route_main' },
  }),
  artifacts: Schema.object({
    releaseDirectories: Schema.array(Schema.string()).default([]),
  }).default({ releaseDirectories: [] }),
  gateways: Schema.object({
    enabled: Schema.boolean().default(true),
    defaultDeploymentMode: Schema.union(['local-managed', 'ssh-managed', 'attached'] as const).default(
      'local-managed',
    ),
    bindHost: optString('gateway public bind host; defaults to endpoints.publicHost, else 127.0.0.1'),
    releaseDirectories: Schema.array(Schema.string()).default([]),
    advanced: Schema.dict(Schema.any()).default({}),
  }).default({ enabled: true, defaultDeploymentMode: 'local-managed', releaseDirectories: [], advanced: {} }),
  agents: Schema.object({
    definitions: Schema.array(Schema.dict(Schema.any()))
      .default([])
      .description('AgentDefinition seeds; deviceId defaults to self.deviceId'),
  }).default({ definitions: [] }),
  scenarios: Schema.object({
    seeds: Schema.array(Schema.any()).required(false).description('omitted → built-in seeds'),
  }).default({}),
  sessions: Schema.object({
    tickIntervalMs: Schema.natural().default(30_000).description('auto-archive scan; 0 disables'),
  }).default({ tickIntervalMs: 30_000 }),
  review: Schema.object({
    tickIntervalMs: Schema.natural().default(0).description('review result scan; 0 disables'),
  }).default({ tickIntervalMs: 0 }),
  memory: Schema.object({
    maintenanceAgentDefId: optString('omitted → no maintenance definition is published'),
    maintenanceDeviceId: optString('defaults to self.deviceId'),
    maintenanceSchedule: Schema.any(),
  }).default({}),
  vault: Schema.object({
    lockPolicy: Schema.union(['wait', 'fail'] as const).default('wait'),
    readProbeIntervalMs: Schema.natural().default(5000),
  }).default({ lockPolicy: 'wait', readProbeIntervalMs: 5000 }),
  tty: Schema.object({
    allowDevices: Schema.array(Schema.string()).default([]).description('empty = every device'),
  }).default({ allowDevices: [] }),
  dsh: Schema.object({
    promptTimeoutMs: Schema.natural().required(false),
    pageSize: Schema.natural().required(false),
  }).default({}),
  mainagent: Schema.dict(Schema.any()).default({}).description('maxHop/rateLimitMax/rateLimitWindowMs/transcriptPageSize'),
  api: Schema.object({
    trustedOrigins: Schema.array(Schema.string())
      .default([])
      .description('origins trusted for enrollment reveal behind a URL-rewriting carrier'),
  }).default({ trustedOrigins: [] }),
})

/** Composed sub-module keys, in mount order. */
export const MODULE_KEYS = [
  'store',
  'policy',
  'dshkit',
  'sessionsMgmt',
  'transport',
  'artifacts',
  'devices',
  'gateways',
  'tasks',
  'agents',
  'scenarios',
  'todo',
  'flow',
  'review',
  'memory',
  'vaultsvc',
  'mainagent',
  'api',
] as const

export type ModuleKey = (typeof MODULE_KEYS)[number]

/** Drop `undefined` values so sub-module schemas apply their own defaults. */
function compact<T extends Record<string, unknown>>(value: T): Partial<T> {
  const out: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) out[key] = item
  }
  return out as Partial<T>
}

/**
 * Fan the single Config out into each sub-module's own config shape (the
 * shapes the former 20 profile rows carried).
 */
export function deriveModuleConfigs(config: StarhiveConfig): Record<ModuleKey, Record<string, unknown>> {
  const { endpoints, webUser, self } = config
  const publicHost = endpoints.publicHost
  const bootstrap = config.transport.bootstrap
  const publicBootstrapUrl =
    bootstrap.publicBootstrapUrl ??
    (publicHost === undefined ? undefined : `https://${publicHost}:${endpoints.gatewayBootstrapPort}/bootstrap/v1`)
  const publicMtlsUrl =
    bootstrap.publicMtlsUrl ??
    (publicHost === undefined ? undefined : `wss://${publicHost}:${endpoints.gatewayMtlsPort}/node`)

  return {
    store: compact({ ...config.home }),
    policy: {
      tokens: webUser.token === undefined ? [] : [{ token: webUser.token, userId: webUser.id }],
      ttyDevices: [...config.tty.allowDevices],
    },
    dshkit: compact({ ...config.dsh }),
    sessionsMgmt: { tickIntervalMs: config.sessions.tickIntervalMs },
    transport: compact({
      // transport derives its PKI home from `home ?? store.home`; pass it
      // through so an isolated parent home keeps the PKI out of the real one.
      home: config.home.home,
      host: config.transport.host,
      port: endpoints.transportPort,
      path: config.transport.path,
      serverHost: publicHost,
      bootstrap: compact({
        enabled: bootstrap.enabled,
        host: bootstrap.host,
        port: endpoints.bootstrapPort,
        routeId: bootstrap.routeId,
        publicBootstrapUrl,
        publicMtlsUrl,
        initialReleaseDigest: bootstrap.initialReleaseDigest,
        installScriptPath: bootstrap.installScriptPath,
        bootstrapArtifactPath: bootstrap.bootstrapArtifactPath,
      }),
    }),
    artifacts: { releaseDirectories: [...config.artifacts.releaseDirectories] },
    devices: compact({ selfDeviceId: self.deviceId, selfName: self.name, capabilities: self.capabilities }),
    gateways: compact({
      ...config.gateways.advanced,
      enabled: config.gateways.enabled,
      defaultDeploymentMode: config.gateways.defaultDeploymentMode,
      bindHost: config.gateways.bindHost ?? publicHost ?? '127.0.0.1',
      bootstrapPort: endpoints.gatewayBootstrapPort,
      mtlsPort: endpoints.gatewayMtlsPort,
      controlBootstrapPort: endpoints.bootstrapPort,
      controlMtlsPort: endpoints.transportPort,
      releaseDirectories: [...config.gateways.releaseDirectories],
    }),
    tasks: {},
    agents: {
      definitions: config.agents.definitions.map((definition) =>
        definition.deviceId === undefined && self.deviceId !== undefined
          ? { ...definition, deviceId: self.deviceId }
          : definition,
      ),
    },
    scenarios: config.scenarios.seeds === undefined ? {} : { scenarios: config.scenarios.seeds },
    todo: {},
    flow: { webUserId: webUser.id },
    review: { tickIntervalMs: config.review.tickIntervalMs },
    memory:
      config.memory.maintenanceAgentDefId === undefined
        ? {}
        : compact({
            maintenanceAgentDefId: config.memory.maintenanceAgentDefId,
            maintenanceDeviceId: config.memory.maintenanceDeviceId ?? self.deviceId,
            maintenanceSchedule: config.memory.maintenanceSchedule,
          }),
    vaultsvc: { lockPolicy: config.vault.lockPolicy, readProbeIntervalMs: config.vault.readProbeIntervalMs },
    mainagent: { ...config.mainagent },
    api: compact({
      webUserId: webUser.id,
      webUserToken: webUser.token,
      enrollment: { trustedOrigins: [...config.api.trustedOrigins] },
    }),
  }
}
