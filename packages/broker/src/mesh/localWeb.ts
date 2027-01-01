import { join } from 'node:path'

import {
  DEFAULT_WEB_PORT,
  type DeviceSummary,
  type Metrics,
  type NodeWebConfig,
  type PeerDirectoryDocument,
  type PeerDirectoryEntry,
} from '@starhive/protocol'
import {
  LocalWebAuth,
  MeshUiHub,
  createMeshWebServer,
  type MeshWebServer,
} from '@starhive/web-server'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import { WorkspaceBotRegistryService } from '../bot/registry.js'
import { silentLogger, type Logger } from '../log.js'
import {
  FcmWakeupSender,
  isHighPriorityBotEventForWakeup,
  isHighPriorityChatEventForWakeup,
  isHighPriorityTaskRemoteStatusForWakeup,
} from '../push/fcmWakeupSender.js'
import { BrokerRequestError } from '../shared/errors.js'
import { mergeProxyTargets } from '../workspace/clusterProxyTargets.js'
import { listActiveDevicePushEndpoints } from '../workspace/devicePushEndpoint.js'
import type { BrokerDirectReleaseService, PeerAutoUpdateTransport } from '../releases/index.js'
import type { DeviceTlsMaterial } from '../shared/tlsMaterial.js'
import { WORKSPACE_TAILNET_POLICY_KEY, type WorkspaceTailnetPolicyRecord } from '../tailnet/index.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { computeCertSpkiPin } from '../workspace/pairing.js'
import {
  buildPairingEndpoints,
  collectLanIpv4Hosts,
  isAddrInUseError,
  loadStoredNodeConfig,
  loadTrustedWebTlsFromDisk,
  persistStoredNodeConfig,
  resolveLocalWebListenHosts,
  tlsPublicInfoOf,
} from './localWebHelpers.js'
import type { MtlsPeerPool } from './peerPool.js'
import { createWorkspacePeerPool } from './peerPoolFactory.js'
import { MeshPeerRouter } from './peerRouter.js'
import type { DeviceRuntime, WebConfigController } from './peerSession.js'
import {
  createZeroHubEngineRuntime,
  createZeroHubWebController,
  type PairingAdvertiseInfo,
  type ZeroHubEngineRuntime,
} from './zeroHubWebController.js'

export interface LocalWebServiceOptions {
  root: string
  selfDeviceId: string
  version: string
  webDir: string
  runtime: DeviceRuntime
  /** Zero-Hub Workspace 运行时。 */
  workspace?: WorkspaceRuntime | null
  /** Zero-Hub AgentConfig NS2 同步服务。 */
  workspaceAgentConfig?: WorkspaceAgentConfigService | null
  /** Zero-Hub 直连 GitHub Releases 检查与自更新服务。 */
  directReleases?: BrokerDirectReleaseService | null
  /** 远端设备上线或刷新版本后回调（用于触发自动更新重新评估）。 */
  onPeerOnlineForAutoUpdate?: (deviceId: string) => void
  /** 收到本机或远端节点有效指标更新时回调（驱动 ScenarioFlowEngine 阈值评估）。 */
  onMetricsUpdated?: (deviceId: string, metrics: Metrics) => void
  getSelfSummary: () => DeviceSummary
  getTailnetIp?: () => string | undefined
  getLanIps?: () => readonly string[]
  getPeerPort?: () => number
  resolvePeerEndpoint?: (entry: PeerDirectoryEntry) => { host: string; port: number } | null
  initialConfig?: Partial<NodeWebConfig>
  onConfigChanged?: (config: NodeWebConfig) => void
  logger?: Logger
}

/**
 * 节点可开关本地 Web 服务管理器：
 * - 持久化 `<root>/state/node-config.json`；
 * - 支持运行时热启停（`setConfig({ enabled: true/false })`），不重启守护进程、不断 tmux / PeerServer；
 * - 内置 `MeshPeerRouter`（本机 0 跳零拷贝 + 远端 mTLS 1 跳直连）与 `LocalWebAuth`（scrypt 域口令 + 60s 一次性 open ticket）。
 */
export class LocalWebService implements WebConfigController {
  private readonly configPath: string
  private readonly options: LocalWebServiceOptions
  private readonly logger: Logger
  private readonly startedAt: string
  private readonly auth: LocalWebAuth
  private readonly pool: MtlsPeerPool
  private readonly router: MeshPeerRouter
  private readonly uiHub: MeshUiHub
  private readonly fcmWakeupSender: FcmWakeupSender | null = null
  private readonly engineRuntime: ZeroHubEngineRuntime | null = null
  private readonly unsubscribeReleaseSync: (() => void) | null = null
  private config: NodeWebConfig
  private server: MeshWebServer | null = null
  private startingServer: Promise<void> | null = null
  private opChain: Promise<void> = Promise.resolve()
  private ephemeralFallback = false
  private boundPort = 0
  private boundHosts: string[] = []
  private activePeerPort = 0
  private activePeerBoundHosts: string[] | undefined = undefined
  private closing = false

  constructor(options: LocalWebServiceOptions) {
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.startedAt = new Date().toISOString()
    this.configPath = join(options.root, 'state', 'node-config.json')
    this.config = loadStoredNodeConfig(this.configPath, options.initialConfig)

    let uiHubRef: MeshUiHub | null = null
    let routerRef: MeshPeerRouter | null = null

    const wsRuntime = options.workspace ?? null
    this.auth = new LocalWebAuth({
      getVerifier: () => wsRuntime?.store.getSnapshot().ns1.webAuth.data.verifier,
      ...(wsRuntime !== null
        ? {
            deviceChallenge: {
              getWorkspaceId: () => wsRuntime.workspaceId,
              getActiveMember: deviceId => wsRuntime.getActiveMemberInfo(deviceId),
              verifySignature: input => wsRuntime.verifyDeviceLoginSignature(input),
            },
          }
        : {}),
    })
    if (wsRuntime !== null) {
      wsRuntime.addListeners({
        onDeviceRevoked: deviceId => {
          this.server?.disconnectDeviceSessions(deviceId, 'device_revoked')
          if (deviceId === options.selfDeviceId && this.server !== null) void this.enqueueOp(() => this.stopServer())
        },
      })
    }

    const callbacks = {
      onDeviceChanged: (summary: DeviceSummary) => {
        // 远端节点的 ws.open 会先用重启前缓存的旧版本触发 onDeviceChanged；
        // 仅本机在此对账，远端节点统一等 /peer/info 刷新后由 onPeerInfoRefreshed 对账，避免把 switching 误判为 rolled_back。
        if (
          summary.deviceId === options.selfDeviceId &&
          summary.status === 'online' &&
          options.directReleases != null
        ) {
          const settled = options.directReleases.reconcileDeviceVersion(
            summary.deviceId,
            summary.version,
          )
          for (const rec of settled) uiHubRef?.updateStatus(rec)
        }
        if (summary.status === 'online' && summary.metrics !== undefined) options.onMetricsUpdated?.(summary.deviceId, summary.metrics)
        uiHubRef?.deviceStatus(routerRef?.enrichSummary(summary) ?? summary)
      },
      onPeerInfoRefreshed: (summary: DeviceSummary) => {
        if (summary.status === 'online' && options.directReleases != null) {
          const settled = options.directReleases.reconcileDeviceVersion(
            summary.deviceId,
            summary.version,
          )
          for (const rec of settled) uiHubRef?.updateStatus(rec)
        }
        if (summary.status === 'online') {
          options.onPeerOnlineForAutoUpdate?.(summary.deviceId)
          this.engineRuntime?.orchestrator.autoEnsure(summary.deviceId)
        }
      },
      onPeerDisconnected: (deviceId: string, gen: number) => {
        routerRef?.clearPeerExecs(deviceId)
        uiHubRef?.peerDisconnected(deviceId, gen)
      },
      onExecOutput: (deviceId: string, body: Parameters<MeshUiHub['execOutput']>[1]) => uiHubRef?.execOutput(deviceId, body),
      onExecExit: (deviceId: string, body: Parameters<MeshUiHub['execExit']>[1]) => { routerRef?.markExecExited(deviceId, body.execId); uiHubRef?.execExit(deviceId, body) },
      onFsChanged: (deviceId: string, body: Parameters<MeshUiHub['fsChanged']>[1]) => uiHubRef?.fsChanged(deviceId, body),
      onChatEvent: (deviceId: string, body: Parameters<MeshUiHub['chatEvent']>[1]) => {
        uiHubRef?.chatEvent(deviceId, body)
        if (isHighPriorityChatEventForWakeup(body.event)) void this.fcmWakeupSender?.notifyHighPriorityAttention()
      },
      onTaskSetupProgress: (deviceId: string, body: Parameters<MeshUiHub['taskSetupProgress']>[1]) => uiHubRef?.taskSetupProgress(deviceId, body),
      onTaskRemoteStatus: (deviceId: string, body: Parameters<MeshUiHub['taskRemoteStatus']>[1]) => {
        uiHubRef?.taskRemoteStatus(deviceId, body)
        if (isHighPriorityTaskRemoteStatusForWakeup(body.status)) void this.fcmWakeupSender?.notifyHighPriorityAttention()
      },
      onBotEvent: (deviceId: string, body: Parameters<MeshUiHub['botEvent']>[1]) => {
        uiHubRef?.botEvent(deviceId, body)
        if (isHighPriorityBotEventForWakeup(body.event)) void this.fcmWakeupSender?.notifyHighPriorityAttention()
      },
      onEnginesStatus: (deviceId: string, body: { engines: Parameters<MeshUiHub['enginesStatus']>[1] }) =>
        uiHubRef?.enginesStatus(deviceId, body.engines),
      onAgentConfigApplied: (deviceId: string, body: import('@starhive/protocol').BrokerEvtBody<'agentConfig.applied'>) =>
        uiHubRef?.agentConfigDeviceStatus(body.ok ? { deviceId, appliedRev: body.rev } : { deviceId, pendingRev: body.rev, error: body.error }),
      onProjectsChanged: (
        deviceId: string,
        body: { projects: readonly { path: string; addedAt: string }[] },
      ) => {
        routerRef?.updateCachedPeerProjects(deviceId, body.projects)
        void routerRef?.listProjects().then(all => uiHubRef?.projectsChanged(all)).catch(() => undefined)
      },
      onUpdateProgress: (
        deviceId: string,
        body: import('@starhive/protocol').BrokerEvtBody<'update.progress'>,
      ) => {
        const peerSummary = routerRef?.getSummary(deviceId)
        const adopt =
          peerSummary !== undefined
            ? { from: peerSummary.version, to: peerSummary.updateAvailable?.version ?? peerSummary.version }
            : undefined
        const updated = options.directReleases?.handleUpdateProgress(deviceId, body, adopt)
        if (updated !== undefined) uiHubRef?.updateStatus(updated)
      },
      onUpdateFailed: (
        deviceId: string,
        body: import('@starhive/protocol').BrokerEvtBody<'update.failed'>,
      ) => {
        const failed = options.directReleases?.handleUpdateFailed(deviceId, body)
        if (failed !== undefined) uiHubRef?.updateStatus(failed)
      },
      onTerminalData: (deviceId: string, channel: number, payload: Uint8Array, gen: number) =>
        uiHubRef?.terminalData(deviceId, channel, payload, gen),
      onTermClosed: (
        deviceId: string,
        channel: number,
        reason: Parameters<MeshUiHub['termClosed']>[2],
        gen: number,
      ) => uiHubRef?.termClosed(deviceId, channel, reason, gen),
    }

    this.pool = createWorkspacePeerPool({
      selfDeviceId: options.selfDeviceId,
      workspace: options.workspace ?? null,
      callbacks,
      ...(options.resolvePeerEndpoint !== undefined
        ? { resolveEndpoint: options.resolvePeerEndpoint }
        : {}),
      logger: this.logger,
    })

    this.router = new MeshPeerRouter({
      selfDeviceId: options.selfDeviceId,
      runtime: options.runtime,
      getSelfSummary: options.getSelfSummary,
      pool: this.pool,
      callbacks,
      ...(options.directReleases != null
        ? {
            getUpdateAvailable: (_deviceId: string, currentVersion: string, summary?: DeviceSummary) =>
              summary !== undefined
                ? options.directReleases!.getUpdateAvailable(
                    summary.os,
                    summary.arch,
                    currentVersion,
                  )
                : undefined,
          }
        : {}),
      ...(wsRuntime !== null ? { getDeviceCustomName: id => wsRuntime.getDeviceCustomName(id) } : {}),
    })
    routerRef = this.router

    const botReg = wsRuntime !== null ? new WorkspaceBotRegistryService(wsRuntime) : null
    if (wsRuntime !== null && botReg !== null) {
      wsRuntime.addListeners({
        onStateChanged: delta => {
          uiHubRef?.botsChanged({ bots: botReg.listBots({ includeArchived: false }) })
          if ((delta.ns3?.requests?.length ?? 0) > 0) void this.fcmWakeupSender?.notifyHighPriorityAttention()
        },
      })
    }
    this.uiHub = new MeshUiHub({
      router: this.router,
      ...(botReg !== null ? { resolveBot: id => botReg.getBot(id), listBots: () => botReg.listBots({ includeArchived: false }), setBotDefaultEngine: (botId, engine) => botReg.setDefaultEngine(botId, engine) } : {}),
      listUpdates: ids => {
        const list = options.directReleases?.listUpdates() ?? []
        return ids === undefined ? list : list.filter(u => ids.includes(u.updateId))
      },
      logger: this.logger,
    })
    uiHubRef = this.uiHub
    if (wsRuntime !== null) {
      this.fcmWakeupSender = new FcmWakeupSender({
        root: options.root, workspaceId: wsRuntime.workspaceId, logger: this.logger,
        listEndpoints: () => listActiveDevicePushEndpoints(wsRuntime.store),
        isDeviceActiveOnUi: deviceId => this.uiHub.hasActiveDeviceConnection(deviceId),
      })
      this.engineRuntime = createZeroHubEngineRuntime({
        workspace: wsRuntime, router: this.router, agentConfig: options.workspaceAgentConfig ?? null,
        directReleases: options.directReleases ?? null, uiHub: this.uiHub,
        autoStartAutoUpdater: true, logger: this.logger,
      })
    }
    this.unsubscribeReleaseSync =
      options.directReleases?.addSyncListener(() => {
        for (const summary of this.router.listSummaries()) {
          this.uiHub.deviceStatus(summary)
        }
      }) ?? null
  }

  createAutoUpdateTransport(): PeerAutoUpdateTransport {
    return {
      listRemoteOnlineSummaries: () =>
        this.pool
          .listRefreshedOnlineSummaries()
          .map(s => this.router.enrichSummary(s))
          .filter(s => s.deviceId !== this.options.selfDeviceId && s.status === 'online'),
      dispatchDirectUpdate: (deviceId, body) =>
        this.router.request(deviceId, 'broker.directUpdate', body),
      notifyUpdateStatus: record => this.uiHub.updateStatus(record),
    }
  }

  get peerPool(): MtlsPeerPool { return this.pool }
  get peerRouter(): MeshPeerRouter { return this.router }
  get activePort(): number { return this.boundPort }
  get isRunning(): boolean { return this.server !== null }

  getConfig(): { config: NodeWebConfig; urls: string[] } {
    const effectivePort =
      this.ephemeralFallback && this.boundPort > 0
        ? this.boundPort
        : this.config.port > 0 ? this.config.port : this.boundPort > 0 ? this.boundPort : DEFAULT_WEB_PORT
    return { config: { ...this.config, port: effectivePort }, urls: this.currentUrls() }
  }

  onDirectoryUpdated(doc: PeerDirectoryDocument): void {
    this.pool.syncDirectory(doc)
    for (const summary of this.router.listSummaries()) this.uiHub.deviceStatus(summary)
  }

  reloadTls(material: DeviceTlsMaterial): void { this.server?.reloadTls(material) }

  /** Tailnet 网卡晚就绪或 IP 变更时，仅在 `bind === 'tailnet'` 且非临时回环兜底态下动态补绑并更新 `boundHosts`。 */
  syncTailnetIp(tailnetIp?: string): Promise<void> {
    return this.enqueueOp(async () => {
      if (this.closing || this.server === null || this.ephemeralFallback || this.config.bind !== 'tailnet') return
      const tls = this.resolveWebTls()
      if (tls !== null) this.server.reloadTls(tls)
      const hosts = resolveLocalWebListenHosts('tailnet', tailnetIp ?? this.options.getTailnetIp?.(), tls?.certPem)
      const res = await this.server.reconcileHosts(hosts)
      this.boundHosts = res.bound
      if (res.added.length > 0 || res.removed.length > 0) {
        this.logger.info(`local web service reconciled hosts: ${this.currentUrls().join(', ')}`)
      }
    })
  }

  setPeerPort(port: number, boundHosts?: readonly string[]): void {
    if (Number.isInteger(port) && port > 0) this.activePeerPort = port
    if (boundHosts !== undefined) this.activePeerBoundHosts = [...boundHosts]
  }

  notifyLocalChatsChanged(): void { this.uiHub.chatsChanged(this.options.selfDeviceId) }
  notifySelfSummaryChanged(): void { this.uiHub.deviceStatus(this.router.enrichSummary(this.options.getSelfSummary())) }
  notifyAgentConfigChanged(rev: number): void { this.uiHub.agentConfigChanged(rev) }

  private enqueueOp<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.opChain.then(fn, fn)
    this.opChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  /** 启动时按持久化 node-config.json 配置决定是否开启本地 Web（端口冲突回退临时回环端口）。 */
  startIfEnabled(): Promise<void> {
    return this.enqueueOp(async () => {
      if (!this.config.enabled || this.closing) return
      try {
        await this.startServer()
      } catch (error) {
        if (!isAddrInUseError(error) || this.config.port === 0) throw error
        this.logger.warn(`local web port ${String(this.config.port)} in use; falling back to ephemeral loopback port`)
        await this.startServer({ bind: 'loopback', port: 0 })
      }
    })
  }

  /** 运行时热修改并切换本地 Web 开关/绑定模式/端口（串行互斥）。 */
  setConfig(patch: Partial<NodeWebConfig>): Promise<{ config: NodeWebConfig; urls: string[] }> {
    return this.enqueueOp(() => this.setConfigUnlocked(patch))
  }

  private async setConfigUnlocked(patch: Partial<NodeWebConfig>): Promise<{ config: NodeWebConfig; urls: string[] }> {
    const prevConfig = this.config
    const prevRunning = this.server !== null
    const prevEphemeralFallback = this.ephemeralFallback
    const nextProxyTargets = patch.proxyTargets ?? this.config.proxyTargets
    const next: NodeWebConfig = {
      enabled: patch.enabled ?? this.config.enabled,
      bind: patch.bind ?? this.config.bind,
      port: patch.port ?? this.config.port,
      ...(nextProxyTargets !== undefined ? { proxyTargets: nextProxyTargets } : {}),
    }
    const needRestart =
      prevRunning &&
      (prevEphemeralFallback || next.bind !== this.config.bind || next.port !== this.config.port)
    this.config = next

    try {
      if (!next.enabled) {
        await this.stopServer()
      } else if (needRestart) {
        await this.stopServer()
        await this.startServer()
      } else if (this.server === null) {
        await this.startServer()
      }
    } catch (error) {
      this.config = prevConfig
      if (prevRunning && this.server === null && !this.closing) {
        try {
          if (prevEphemeralFallback) {
            await this.startServer({ bind: 'loopback', port: 0 })
          } else {
            await this.startServer()
          }
        } catch (rollbackError) {
          this.logger.warn(
            `failed to rollback previous local web listener after switch error: ${String(rollbackError)}`,
          )
        }
      }
      throw error
    }
    const effective = this.getConfig().config
    this.config = effective
    persistStoredNodeConfig(this.configPath, effective)
    this.options.onConfigChanged?.(effective)
    return this.getConfig()
  }

  /** 签发 60 秒一次性 `starhive web open` 快捷登录链接。 */
  issueOpenUrl(): { url: string; expiresAt: string } {
    if (this.server === null) {
      throw new Error('local web service is not enabled; run `web enable` first')
    }
    const { ticket, expiresAt } = this.auth.issueTicket()
    const base = this.currentUrls()[0] ?? `https://127.0.0.1:${this.boundPort}`
    return { url: `${base}/#login_ticket=${ticket}`, expiresAt }
  }

  async close(): Promise<void> {
    this.closing = true
    this.fcmWakeupSender?.close(); this.engineRuntime?.close(); this.unsubscribeReleaseSync?.()
    await this.enqueueOp(() => this.stopServer())
    this.uiHub.close(); this.pool.close()
    await this.router.close()
  }

  /** 为本机桌面壳提供一键挂载：确保 `127.0.0.1` loopback Web 开启并签发一次性登录票据与目标地址。 */
  attachDesktopLocal(): Promise<{ url: string; ticket: string; expiresAt: string; serverPin?: string }> {
    return this.enqueueOp(() => this.attachDesktopLocalUnlocked())
  }

  private async attachDesktopLocalUnlocked(): Promise<{
    url: string
    ticket: string
    expiresAt: string
    serverPin?: string
  }> {
    if (this.closing) throw new Error('local web service is closing')
    if (this.server === null || !this.boundHosts.includes('127.0.0.1')) {
      const startEphemeralLoopback = async (reason: string): Promise<void> => {
        this.logger.warn(
          `${reason}; falling back to runtime ephemeral loopback port without overwriting node-config.json`,
        )
        await this.stopServer()
        await this.startServer({ bind: 'loopback', port: 0 })
      }
      if (this.server !== null) {
        await startEphemeralLoopback(
          `local web is missing 127.0.0.1 binding (${this.boundHosts.join(', ')}) during desktopAttach`,
        )
      } else {
        try {
          await this.setConfigUnlocked({ enabled: true, bind: this.config.bind, port: this.config.port })
          if (!this.boundHosts.includes('127.0.0.1')) {
            await startEphemeralLoopback(
              `local web port ${String(this.config.port)} did not bind 127.0.0.1 during desktopAttach`,
            )
          }
        } catch (error) {
          if (!isAddrInUseError(error) || this.config.port === 0) throw error
          await startEphemeralLoopback(
            `local web port ${String(this.config.port)} is in use during desktopAttach`,
          )
        }
      }
    }
    if (!this.boundHosts.includes('127.0.0.1') || this.boundPort <= 0) {
      throw new Error('local web service failed to bind 127.0.0.1 for desktopAttach')
    }
    const { ticket, expiresAt } = this.auth.issueTicket()
    const base = `https://127.0.0.1:${this.boundPort}`
    const mat = this.resolveWebTls()
    return {
      url: base,
      ticket,
      expiresAt,
      ...(mat !== null ? { serverPin: computeCertSpkiPin(mat.certPem) } : {}),
    }
  }

  private resolvePairingAdvertiseInfo(): PairingAdvertiseInfo | undefined {
    const ws = this.options.workspace ?? null
    if (ws === null) return undefined
    const peerTls = ws.tlsMaterial
    if (peerTls === null) return undefined
    const peerPort =
      this.activePeerPort > 0 ? this.activePeerPort : (this.options.getPeerPort?.() ?? 8445)
    if (peerPort <= 0) return undefined
    const webPort = this.boundPort > 0 ? this.boundPort : undefined
    const { endpoints, lanEndpoints } = buildPairingEndpoints({
      ...(this.options.getTailnetIp?.() !== undefined ? { tailnetIp: this.options.getTailnetIp() } : {}),
      lanIps: this.options.getLanIps !== undefined ? this.options.getLanIps() : collectLanIpv4Hosts(),
      peerPort,
      ...(webPort !== undefined ? { webPort } : {}),
      boundHosts: this.boundHosts,
      ...(this.activePeerBoundHosts !== undefined ? { peerBoundHosts: this.activePeerBoundHosts } : {}),
    })
    const webMat = this.resolveWebTls()
    return {
      endpoints,
      ...(lanEndpoints.length > 0 ? { lanEndpoints } : {}),
      serverPin: computeCertSpkiPin(peerTls.certPem),
      ...(webMat !== null ? { webServerPin: computeCertSpkiPin(webMat.certPem) } : {}),
    }
  }

  private resolveWebTls(): DeviceTlsMaterial | null {
    return loadTrustedWebTlsFromDisk(this.options.root) ?? this.options.workspace?.tlsMaterial ?? null
  }

  private async startServer(runtimeOverride?: {
    bind: NodeWebConfig['bind']
    port: number
  }): Promise<void> {
    if (this.closing || this.server !== null) return
    if (this.startingServer !== null) {
      await this.startingServer
      return
    }
    const task = this.startServerUnlocked(runtimeOverride)
    this.startingServer = task
    try {
      await task
    } finally {
      if (this.startingServer === task) this.startingServer = null
    }
  }

  private async startServerUnlocked(runtimeOverride?: {
    bind: NodeWebConfig['bind']
    port: number
  }): Promise<void> {
    if (this.closing || this.server !== null) return
    const tls = this.resolveWebTls()
    if (tls === null) {
      throw new Error('cannot start local web service before device TLS certificate is ready')
    }
    const effectiveBind = runtimeOverride?.bind ?? this.config.bind
    const effectivePort = runtimeOverride?.port ?? this.config.port
    const hosts = resolveLocalWebListenHosts(effectiveBind, this.options.getTailnetIp?.(), tls.certPem)

    const ws = this.options.workspace ?? null
    const zeroHubControl =
      ws !== null
        ? createZeroHubWebController({
            workspace: ws,
            agentConfig: this.options.workspaceAgentConfig ?? null,
            directReleases: this.options.directReleases ?? null,
            router: this.router,
            uiHub: this.uiHub,
            engineRuntime: this.engineRuntime,
            logger: this.logger,
            getPairingAdvertiseInfo: () => this.resolvePairingAdvertiseInfo(),
            getLocalProxyTargets: () => this.config.proxyTargets ?? [],
          })
        : undefined
    const server = createMeshWebServer({
      webDir: this.options.webDir,
      version: this.options.version,
      startedAt: this.startedAt,
      auth: this.auth,
      router: this.router,
      uiHub: this.uiHub,
      tls,
      getProxyTargets: () =>
        zeroHubControl?.listProxyConfigTargets?.().targets ??
        mergeProxyTargets(this.config.proxyTargets ?? [], [], this.router),
      getTlsInfo: () => {
        const mat = this.resolveWebTls()
        return mat === null ? undefined : tlsPublicInfoOf(mat)
      },
      ...(ws !== null && zeroHubControl !== undefined
        ? {
            getWorkspaceInfo: () =>
              ws.role === 'root' || ws.role === 'member'
                ? { workspaceId: ws.workspaceId, deviceId: ws.deviceId, role: ws.role, canWrite: ws.canWrite }
                : undefined,
            zeroHubControl,
            onTailnetPolicyPublished: async res => {
              if (!ws.canWrite) return
              try {
                await ws.putConfig(WORKSPACE_TAILNET_POLICY_KEY, {
                  model: res.state.model,
                  revision: res.revision,
                  updatedAt: res.updatedAt,
                  message: res.changes[0] ?? `网络策略 v${res.revision}`,
                  ...(res.state.livePolicySha256 !== undefined ? { compiledSha256: res.state.livePolicySha256 } : {}),
                } satisfies WorkspaceTailnetPolicyRecord)
              } catch (error) {
                this.logger.warn(`failed to persist tailnet policy into workspace NS2: ${String(error)}`)
              }
            },
          }
        : {}),
      logger: this.logger,
    })
    const listenRes = await server.listen(hosts, effectivePort)
    if (this.closing) { await server.close(); return }
    this.server = server
    this.boundPort = listenRes.port
    this.boundHosts = listenRes.bound
    this.ephemeralFallback = runtimeOverride !== undefined
    this.pool.acquireKeepAlive('local-web')
    this.logger.info(`local web service listening on ${this.currentUrls().join(', ')}`)
  }

  private async stopServer(): Promise<void> {
    this.pool.releaseKeepAlive('local-web')
    const srv = this.server
    this.server = null; this.boundPort = 0; this.boundHosts = []; this.ephemeralFallback = false
    if (srv !== null) await srv.close()
  }

  private currentUrls(): string[] {
    if (this.server === null || this.boundPort === 0) return []
    return this.boundHosts.map(h => `https://${h.includes(':') ? `[${h}]` : h}:${this.boundPort}`)
  }
}
