import { mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'

import { isSystemEngine, isSystemEngineEnabled, resolveAgentConfig } from '@starhive/protocol'

import type { BrokerConfig, BrokerConfigParams } from './config.js'
import { ConfigManager, DEFAULT_CONFIG_PARAMS } from './config.js'
import { AgentConfigStore } from './agentConfigStore.js'
import { AgentConfigService } from './agentConfigService.js'
import { Auth } from './auth.js'
import { AuthorityService } from './authority.js'
import { BrokerEventBus } from './broker/events.js'
import { BrokerHub } from './brokerHub.js'
import { EngineAutoUpdater } from './engineAutoUpdater.js'
import { createEngineRegistry } from './engineRegistry.js'
import { EngineService } from './engineService.js'
import { normalizePublicUrl } from './install-script.js'
import { NetService } from './net.js'
import { ReleasesHub, readCurrentVersion, readTrustedKeys, type UpdateTimeouts } from './releases.js'
import { AutoUpdateOrchestrator } from './releases/autoUpdater.js'
import { GitHubReleaseSyncService } from './releases/githubSync.js'
import type { ReleaseHttpFetcher } from './releases/httpClient.js'
import { createHttpServer } from './server.js'
import { Store } from './store.js'
import { TailnetPolicyService } from './tailnetPolicy.js'
import { DEFAULT_CA_DIR, TlsManager, type RenewalResult, type TlsMaterial } from './tls.js'
import { consoleLogger, nowIso, type Clock, type Logger } from './types.js'
import { UiHub } from './uiHub.js'
import { UsageService } from './usageService.js'

export const DEFAULT_HOST = '127.0.0.1'
export const DEFAULT_PORT = 18080
export const DEFAULT_TMUX_SOCKET = 'starhive2'
export const DEFAULT_ADMIN_SESSION_TTL_MS = 12 * 60 * 60 * 1000
export const DEFAULT_JOIN_TOKEN_TTL_MS = 60 * 60 * 1000
export const DEFAULT_REQUEST_TIMEOUT_MS = 10_000
export const DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS = 1000

export interface GatewayTimeouts {
  adminSessionTtlMs: number
  joinTokenTtlMs: number
  requestTimeoutMs: number
  heartbeatCheckIntervalMs: number
  uiPingIntervalMs?: number
}

export interface CreateGatewayOptions {
  root: string
  /** 单个监听地址（向后兼容）；`hosts` 优先。 */
  host?: string
  /** 可重复的监听地址；非 loopback 地址要求 TLS。 */
  hosts?: readonly string[]
  port?: number
  /** 默认 `<root>/current/web`；目录不存在时返回占位页。 */
  webDir?: string
  /** 管理员令牌；省略时读取 STARHIVE_ADMIN_TOKEN，再退到 `<root>/state/admin-token`。 */
  adminToken?: string
  clock?: Clock
  logger?: Logger
  /** 所有时限可注入，测试传短值。 */
  timeouts?: Partial<GatewayTimeouts>
  /** 初始 config（state/config.json 存在时以文件为准）。 */
  config?: BrokerConfigParams
  /** 升级编排时限（测试注入短值）。 */
  updateTimeouts?: Partial<UpdateTimeouts>
  /** 对外地址（安装命令）；省略时读 state/config.json 的 publicUrl。 */
  publicUrl?: string
  /** CA 私钥目录（续签用）；默认 ~/.config/starhive-hub/ca。 */
  caDir?: string
  /** 证书有效期检查周期；0 关闭自动检查（测试用）。 */
  tlsCheckIntervalMs?: number
  tlsRenewWithinDays?: number
  /** 多地址监听 EADDRNOTAVAIL 后台重试的基数（测试注入短值）。 */
  listenRetryBaseMs?: number
  /** 保存配置/密钥时若 Provider 目录为空，后台自动从 `/v1/models` 补齐（测试默认关）。 */
  autoSyncProviderModels?: boolean
  /** 启动后自动按周期同步 GitHub Releases（生产开启，测试默认关）。 */
  autoStartReleaseSync?: boolean
  /** GitHub Releases 同步使用的 HTTP 请求器（测试注入本地 mock）。 */
  releaseSyncFetcher?: ReleaseHttpFetcher
  /** 启动后首次自动同步 GitHub Releases 的延迟（毫秒）。 */
  releaseSyncInitialDelayMs?: number
  /** tailnet 后台任务时限（测试注入短值）。 */
  netTiming?: {
    bindIntervalMs?: number
    bindTimeoutMs?: number
    expirySweepMs?: number
    netOnlyTtlMs?: number
  }
}

export interface GatewayInstance {
  url: string
  close(): Promise<void>
  /** SIGHUP / POST /api/config/reload 的进程内入口。 */
  reloadConfig(): BrokerConfig
  getConfig(): BrokerConfig
  /** SIGHUP：重新读取 TLS 证书（已启用时）。 */
  reloadTls(): boolean
  /** 手动触发证书续签检查（测试与运维用）。 */
  checkTlsRenewal(now?: number): Promise<RenewalResult | 'disabled'>
  /** launcher ready 上报之后调用；启动自升级事务对账轮询。 */
  markReady(): void
  /** 当前打开的终端 channel 数（诊断用）。 */
  terminalChannelCount(): number
  hasTerminalChannel(channel: number): boolean
  /** 从各 Provider `/v1/models` 同步模型目录到配置并下发在线设备。 */
  syncProviderModels(): Promise<{ changed: boolean; rev?: number; results: readonly { providerId: string; ok: boolean; count: number; error?: string }[] }>
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', '0:0:0:0:0:0:0:1', 'localhost'])

export function isLoopbackHost(host: string): boolean {
  return LOOPBACK_HOSTS.has(host) || host.startsWith('127.')
}

function assertListenable(host: string, tlsEnabled: boolean): void {
  if (isLoopbackHost(host) || tlsEnabled) return
  // 非 loopback 明文监听会造成凭据泄露：必须有 TLS。
  throw new Error(
    `refusing to listen on non-loopback address ${host} without TLS (run \`tls init\` first)`,
  )
}

function formatUrlHost(host: string): string {
  return host.includes(':') ? `[${host}]` : host
}

/**
 * 创建 gateway（hub）：SQLite 状态 + HTTP/REST + /ws/ui + /ws/broker。
 * 不注册进程信号；main.ts 负责 SIGTERM/SIGHUP，测试直接调用 close()。
 */
export async function createGateway(options: CreateGatewayOptions): Promise<GatewayInstance> {
  const root = resolve(options.root)
  const hosts = [...new Set(options.hosts ?? [options.host ?? DEFAULT_HOST])]
  if (hosts.length === 0) throw new Error('at least one --host is required')
  const port = options.port ?? DEFAULT_PORT
  const tlsEnabled = TlsManager.isEnabled(root)
  for (const host of hosts) assertListenable(host, tlsEnabled)

  const clock = options.clock ?? Date.now
  const logger = options.logger ?? consoleLogger()
  const startedAt = nowIso(clock)
  const getGatewayVersion = (): string => readCurrentVersion(root)
  const timeouts: GatewayTimeouts = {
    adminSessionTtlMs: DEFAULT_ADMIN_SESSION_TTL_MS,
    joinTokenTtlMs: DEFAULT_JOIN_TOKEN_TTL_MS,
    requestTimeoutMs: DEFAULT_REQUEST_TIMEOUT_MS,
    heartbeatCheckIntervalMs: DEFAULT_HEARTBEAT_CHECK_INTERVAL_MS,
    ...options.timeouts,
  }

  mkdirSync(join(root, 'state'), { recursive: true, mode: 0o700 })
  const store = new Store(join(root, 'state', 'gateway.db'))
  store.migrate()

  try {
    const configManager = new ConfigManager(
      root,
      { ...DEFAULT_CONFIG_PARAMS, ...(options.config ?? {}) },
      logger,
    )
    configManager.load()

    const tailnetConfig = configManager.getTailnet()
    const net =
      tailnetConfig === undefined
        ? undefined
        : new NetService({
            root,
            config: tailnetConfig,
            store,
            logger,
            clock,
            ...(options.netTiming?.bindIntervalMs !== undefined
              ? { bindIntervalMs: options.netTiming.bindIntervalMs }
              : {}),
            ...(options.netTiming?.bindTimeoutMs !== undefined
              ? { bindTimeoutMs: options.netTiming.bindTimeoutMs }
              : {}),
            ...(options.netTiming?.expirySweepMs !== undefined
              ? { expirySweepMs: options.netTiming.expirySweepMs }
              : {}),
            ...(options.netTiming?.netOnlyTtlMs !== undefined
              ? { netOnlyTtlMs: options.netTiming.netOnlyTtlMs }
              : {}),
          })

    const auth = new Auth(store, {
      root,
      adminToken: options.adminToken,
      clock,
      logger,
      adminSessionTtlMs: timeouts.adminSessionTtlMs,
      joinTokenTtlMs: timeouts.joinTokenTtlMs,
    })

    const tlsManager = tlsEnabled
      ? new TlsManager({
          root,
          ...(options.caDir !== undefined
            ? { caDir: options.caDir }
            : process.env.STARHIVE_HUB_CA_DIR !== undefined
              ? { caDir: process.env.STARHIVE_HUB_CA_DIR }
              : {}),
          logger,
          ...(options.tlsCheckIntervalMs !== undefined
            ? { checkIntervalMs: options.tlsCheckIntervalMs }
            : {}),
          ...(options.tlsRenewWithinDays !== undefined
            ? { renewWithinDays: options.tlsRenewWithinDays }
            : {}),
        })
      : undefined
    const configuredPublicUrl = options.publicUrl ?? configManager.getPublicUrl()
    const cliPublicUrl = normalizePublicUrl(options.publicUrl)
    if (options.publicUrl !== undefined && cliPublicUrl === undefined) {
      logger.warn(`ignoring invalid --public-url: ${options.publicUrl}`)
    }
    if (
      options.publicUrl === undefined &&
      configuredPublicUrl !== undefined &&
      normalizePublicUrl(configuredPublicUrl) === undefined
    ) {
      logger.warn(`ignoring invalid publicUrl (must be an https origin): ${configuredPublicUrl}`)
    }
    // 配置可经 SIGHUP 重载；CLI 值优先且保持静态。
    const getPublicUrl = (): string | undefined =>
      cliPublicUrl ?? normalizePublicUrl(configManager.getPublicUrl())

    // 通过类型化事件总线解耦 brokerHub 与下游服务，避免可变闭包互绑。
    const brokerEvents = new BrokerEventBus()
    const brokerHub = new BrokerHub({
      store,
      getConfig: () => configManager.get(),
      clock,
      logger,
      requestTimeoutMs: timeouts.requestTimeoutMs,
      heartbeatCheckIntervalMs: timeouts.heartbeatCheckIntervalMs,
      ...brokerEvents.toBrokerHubCallbacks(),
    })

    let listUpdates: (ids?: readonly string[]) => ReturnType<ReleasesHub['listUpdates']> = () => []
    const uiHub = new UiHub({
      brokerHub,
      getConfig: () => configManager.get(),
      listUpdates: ids => listUpdates(ids),
      ...(options.timeouts?.uiPingIntervalMs !== undefined
        ? { pingIntervalMs: options.timeouts.uiPingIntervalMs }
        : {}),
      logger,
    })
    brokerEvents.on('deviceChanged', device => uiHub.deviceStatus(device))
    brokerEvents.on('execOutput', (deviceId, body) => uiHub.execOutput(deviceId, body))
    brokerEvents.on('execExit', (deviceId, body) => uiHub.execExit(deviceId, body))
    brokerEvents.on('fsChanged', (deviceId, body) => uiHub.fsChanged(deviceId, body))
    brokerEvents.on('chatEvent', (deviceId, body) => uiHub.chatEvent(deviceId, body))
    brokerEvents.on('taskSetupProgress', (deviceId, body) =>
      uiHub.taskSetupProgress(deviceId, body),
    )
    brokerEvents.on('taskRemoteStatus', (deviceId, body) =>
      uiHub.taskRemoteStatus(deviceId, body),
    )
    brokerEvents.on('terminalData', (deviceId, channel, payload, gen) =>
      uiHub.terminalData(deviceId, channel, payload, gen),
    )
    brokerEvents.on('termClosed', (deviceId, channel, reason, gen) =>
      uiHub.termClosed(deviceId, channel, reason, gen),
    )
    brokerEvents.on('brokerDisconnected', (deviceId, gen) => uiHub.brokerDisconnected(deviceId, gen))

    let ensureAllOnline: (
      engines?: readonly ('claude' | 'codex' | 'opencode' | 'agy')[],
    ) => Array<{ deviceId: string; engine: 'claude' | 'codex' | 'opencode' | 'agy'; version: string }> = () => []
    let onAgentConfigChanged: () => void = () => {}
    let getReleaseProxyUrl: () => string | undefined = () => undefined

    const agentConfigStore = new AgentConfigStore(root, logger)
    const engineRegistry = createEngineRegistry({
      clock,
      getProxyUrl: () => getReleaseProxyUrl(),
    })
    const agentConfigService = new AgentConfigService({
      store: agentConfigStore,
      deviceStore: store,
      brokerHub,
      uiHub: () => uiHub,
      clock,
      logger,
      requestTimeoutMs: timeouts.requestTimeoutMs,
      engineRegistry,
      ...(options.autoSyncProviderModels !== undefined
        ? { autoSyncProviderModels: options.autoSyncProviderModels }
        : {}),
      onEngineVersionsUpdated: engines => ensureAllOnline(engines),
      onConfigChanged: () => onAgentConfigChanged(),
    })
    brokerEvents.on('brokerDisconnected', (deviceId, gen) =>
      agentConfigService.onBrokerDisconnected(deviceId, gen),
    )
    // 配置下发与自动安装都只在 broker 协商了对应 feature 时生效（服务内部判定）。
    brokerEvents.on('brokerHello', deviceId => agentConfigService.onBrokerHello(deviceId))
    brokerEvents.on('agentConfigApplied', (deviceId, body, gen) =>
      agentConfigService.onApplied(deviceId, body, gen),
    )
    brokerEvents.setBlobGetHandler(async (deviceId, gen, body) =>
      agentConfigService.blobGet(deviceId, gen, body),
    )

    const usageService = new UsageService({
      store,
      agentConfigStore,
      clock,
    })
    brokerEvents.setUsageReportHandler((deviceId, body) => ({
      accepted: store.insertUsageBatch(deviceId, body.records),
    }))
    brokerEvents.setClusterProjectsHandler(() => {
      const devicesById = new Map(brokerHub.listSummaries().map(device => [device.deviceId, device]))
      const projects = store.listProjects().flatMap(row => {
        const device = devicesById.get(row.deviceId)
        if (device === undefined) return []
        const name = row.path === '/' ? '/' : (row.path.split('/').pop() ?? row.path)
        return [
          {
            nodeId: row.deviceId,
            hostname: device.hostname,
            online: device.status === 'online',
            path: row.path,
            name,
          },
        ]
      })
      return { projects }
    })
    brokerEvents.setClusterNodeCallHandler(async (_fromDeviceId, body) => {
      const result = await brokerHub.request(
        body.targetNodeId,
        body.op,
        body.body as never,
      )
      if (
        body.op === 'subtask.create' ||
        body.op === 'subtask.dispatch' ||
        body.op === 'subtask.interrupt' ||
        body.op === 'subtask.archive'
      ) {
        uiHub.chatsChanged(body.targetNodeId)
      }
      return { result }
    })

    const engineService = new EngineService({
      store,
      brokerHub,
      uiHub: () => uiHub,
      logger,
      getEngineVersions: () => agentConfigStore.getConfig().engineVersions,
      isEngineEnabled: (deviceId, engine) => {
        if (!agentConfigStore.hasConfig()) return true
        const effective = resolveAgentConfig(agentConfigStore.getConfig(), deviceId)
        if (isSystemEngine(engine)) return isSystemEngineEnabled(effective, engine)
        return effective.engines[engine].enabled
      },
    })
    ensureAllOnline = engines => engineService.ensureAllOnline(engines)
    const engineAutoUpdater = new EngineAutoUpdater({
      getConfig: () => agentConfigStore.getConfig(),
      checkEngineUpdates: () => agentConfigService.checkEngineUpdates(),
      updateEngineVersions: req => agentConfigService.updateEngineVersions(req),
      updateSystemAllOnline: engine => engineService.updateSystemAllOnline(engine),
      clock,
      logger,
      ...(options.autoStartReleaseSync === false ? { autoStart: false } : {}),
    })
    onAgentConfigChanged = () => {
      engineAutoUpdater.onConfigChanged()
      engineService.autoEnsureAllOnline()
    }
    brokerEvents.on('brokerHello', deviceId => engineService.onHello(deviceId))
    brokerEvents.on('enginesUpdated', (deviceId, gen) => engineService.onEnginesUpdated(deviceId, gen))

    let autoUpdater: AutoUpdateOrchestrator | undefined
    const releasesHub = new ReleasesHub({
      root,
      store,
      brokerHub,
      clock,
      logger,
      getGatewayVersion,
      onUpdateStatus: update => {
        uiHub.updateStatus(update)
        // 升级完成（含回滚/失败）后设备版本可能变化，重算 updateAvailable 并推送；同时评估自动更新。
        if (
          update.status === 'succeeded' ||
          update.status === 'failed' ||
          update.status === 'rolled_back' ||
          update.status === 'halted'
        ) {
          brokerHub.refreshSummaries()
          autoUpdater?.scheduleEvaluate('update_finished')
        }
      },
      ...(options.updateTimeouts !== undefined ? { timeouts: options.updateTimeouts } : {}),
    })
    autoUpdater = new AutoUpdateOrchestrator({
      store,
      brokerHub,
      releases: releasesHub,
      getGatewayVersion,
      logger,
    })
    const githubSync = new GitHubReleaseSyncService({
      root,
      store,
      releases: releasesHub,
      clock,
      logger,
      getAutoUpdateState: () => autoUpdater.getPolicyState(),
      onArtifactsImported: () => {
        brokerHub.refreshSummaries()
        autoUpdater.scheduleEvaluate('github_sync')
      },
      ...(options.releaseSyncFetcher !== undefined ? { fetcher: options.releaseSyncFetcher } : {}),
      ...(options.autoStartReleaseSync !== undefined ? { autoStart: options.autoStartReleaseSync } : {}),
      ...(options.releaseSyncInitialDelayMs !== undefined
        ? { initialDelayMs: options.releaseSyncInitialDelayMs }
        : {}),
    })
    getReleaseProxyUrl = () => githubSync.getSourceConfig().proxyUrl
    listUpdates = ids => {
      if (ids === undefined || ids.length === 0) return releasesHub.listUpdates({ limit: 50 })
      return ids
        .map(id => releasesHub.getUpdate(id))
        .filter((update): update is NonNullable<typeof update> => update !== undefined)
    }
    brokerEvents.on('brokerDisconnected', deviceId => releasesHub.onBrokerDisconnected(deviceId))
    brokerEvents.on('brokerHello', (deviceId, update) => {
      releasesHub.onBrokerConnected(deviceId)
      releasesHub.reconcileBrokerReceipt(deviceId, update)
      autoUpdater.scheduleEvaluate('broker_hello')
    })
    brokerEvents.on('updateProgress', (deviceId, body) => releasesHub.onUpdateProgress(deviceId, body))
    brokerEvents.on('updateFailed', (deviceId, body) => releasesHub.onUpdateFailed(deviceId, body))
    brokerEvents.setUpdateAvailableProvider((version, platform) =>
      releasesHub.getUpdateAvailable('broker', version, platform),
    )
    brokerEvents.setMaintenanceProvider(() => releasesHub.isMaintenance())
    releasesHub.reconcileStartup()

    const resolvedCaDir =
      options.caDir ??
      process.env.STARHIVE_HUB_CA_DIR ??
      (tlsEnabled ? DEFAULT_CA_DIR : join(root, 'state', 'ca'))

    const authority = new AuthorityService({
      root,
      caDir: resolvedCaDir,
      store,
      auth,
      brokerHub,
      getPublicUrl,
      clock,
      logger,
    })
    brokerEvents.on('brokerHello', () => {
      authority.onMeshStateChanged()
    })

    const tailnetPolicy = new TailnetPolicyService({
      store,
      brokerHub,
      getTailnetConfig: () => configManager.getTailnet(),
      getHeadscaleClient: () => net?.getHeadscaleClient(),
      clock,
      logger,
    })

    const httpServer = createHttpServer({
      webDir: resolve(options.webDir ?? join(root, 'current', 'web')),
      store,
      auth,
      config: configManager,
      brokerHub,
      uiHub,
      releases: releasesHub,
      githubSync,
      autoUpdater,
      tailnetPolicy,
      agentConfig: agentConfigService,
      engines: engineService,
      engineAutoUpdater,
      usage: usageService,
      authority,
      isMaintenance: () => releasesHub?.isMaintenance() ?? false,
      getGatewayVersion,
      startedAt,
      ...(tlsManager !== undefined ? { tls: tlsManager.getMaterial() } : {}),
      getTlsInfo: () => tlsManager?.info(),
      getPublicUrl,
      getTailnet: () => configManager.getTailnet(),
      ...(net !== undefined ? { net } : {}),
      releasePublicKeys: () => readTrustedKeys(root).map(key => key.publicKeyPem),
      tmuxSocket: DEFAULT_TMUX_SOCKET,
      ...(options.listenRetryBaseMs !== undefined
        ? { listenRetryBaseMs: options.listenRetryBaseMs }
        : {}),
      logger,
      clock,
    })
    if (tlsManager !== undefined) {
      tlsManager.onReload = material => httpServer.reloadTls(material)
    }

    let listenResult
    try {
      listenResult = await httpServer.listen(hosts, port)
    } catch (error) {
      tlsManager?.close()
      net?.close()
      uiHub.close()
      brokerHub.close()
      await httpServer.close().catch(() => {})
      throw error
    }

    const primaryHost = listenResult.bound[0] ?? hosts[0] as string
    const scheme = tlsEnabled ? 'https' : 'http'
    const url = `${scheme}://${formatUrlHost(primaryHost)}:${listenResult.port}`
    if (listenResult.pending.length > 0) {
      logger.warn(`gateway listening without pending addresses: ${listenResult.pending.join(', ')}`)
    }

    // 启动即检查一次证书剩余期（§7.2）；失败只告警，不影响现有监听。
    if (tlsManager !== undefined) void tlsManager.checkRenewal()

    let closePromise: Promise<void> | undefined
    const close = (): Promise<void> => {
      closePromise ??= (async () => {
        tlsManager?.close()
        net?.close()
        githubSync.close()
        engineAutoUpdater.close()
        agentConfigService.close()
        autoUpdater?.close()
        releasesHub?.close()
        uiHub?.close()
        brokerHub.close()
        await httpServer.close()
        store.close()
      })()
      return closePromise
    }

    return {
      url,
      close,
      reloadConfig(): BrokerConfig {
        const result = configManager.reload()
        if (result.changed) brokerHub.broadcastConfig()
        return result.config
      },
      getConfig: () => configManager.get(),
      reloadTls(): boolean {
        if (tlsManager === undefined) return false
        tlsManager.reload()
        return true
      },
      checkTlsRenewal(now?: number): Promise<RenewalResult | 'disabled'> {
        if (tlsManager === undefined) return Promise.resolve('disabled')
        return now === undefined ? tlsManager.checkRenewal() : tlsManager.checkRenewal(now)
      },
      markReady: () => {
        releasesHub?.markReady()
        autoUpdater?.scheduleEvaluate('gateway_ready')
      },
      terminalChannelCount: () => uiHub?.channelCount() ?? 0,
      hasTerminalChannel: (channel: number) => uiHub?.hasChannel(channel) ?? false,
      syncProviderModels: () => agentConfigService.syncProviderModels({ persist: true }),
    }
  } catch (error) {
    store.close()
    throw error
  }
}
