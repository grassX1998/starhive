import type { BrokerFeature, BrokerRequestFrame, DeviceSummary, TailnetInfo } from '@starhive/protocol'
import type { WebSocket } from 'ws'

import type { AgentConfigManager } from './agentConfig/index.js'
import type { AgentRuntimeProvider } from './chat/contracts.js'
import type { ChatManager } from './chat/manager.js'
import type { EngineManager } from './engines/index.js'
import { MetricsSampler } from './metrics.js'
import { reportDeviceMetricsToFlowEngine } from './metricsReporter.js'
import {
  bootstrapBrokerPeerServer, createBrokerMeshEndpoints, createBrokerTailnetPolicy,
  createBrokerZeroHubServices, dispatchBrokerControlAction, resolveBrokerWorkspaceRuntime,
  onBrokerZeroHubReady, stopBrokerZeroHubServices, type BrokerZeroHubServices,
} from './mesh/clientMeshHelpers.js'
import { LocalControlServer, type ControlAction } from './mesh/controlSocket.js'
import { LocalProjectsStore } from './mesh/localProjects.js'
import { LocalUsageStore } from './mesh/localUsage.js'
import type { LocalWebService } from './mesh/localWeb.js'
import type { MtlsPeerPool } from './mesh/peerPool.js'
import type { PeerServer } from './mesh/peerServer.js'
import type { DeviceRuntime, WebConfigController } from './mesh/peerSession.js'
import type { TailnetWatcher } from './mesh/tailnetWatcher.js'
import {
  createDeviceRuntimeFromServices, dispatchClientRequest, runBrokerHelloHandshake,
  startBrokerBackgroundServices, stopBrokerRuntime,
} from './rpc/clientLifecycle.js'
import { createBrokerServices, type BrokerServices } from './rpc/clientServices.js'
import {
  normalizeBrokerClientConfig, type BrokerClientOptions, type BrokerClientState,
  type ConfigParams, type NormalizedBrokerClientConfig, type ReadyInfo,
} from './rpc/clientTypes.js'
import {
  HeartbeatController, buildBrokerLocalSummary, buildBrokerRequestedFeatures,
  createTerminalReadyProbe,
} from './rpc/helloAndHeartbeat.js'
import { BrokerRequestError, toProtocolError } from './rpc/router.js'
import { TmuxProbe } from './rpc/tmuxProbe.js'
import { BrokerWsTransport } from './rpc/wsTransport.js'
import type { BrokerTailnetPolicyService } from './tailnet/index.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import type { WorkspaceRuntime } from './workspace/runtime.js'

export {
  DEFAULT_CHAT_SUPPORTED,
  DEFAULT_TIMEOUTS,
  resolveSessionCwd,
  type BrokerChatOptions,
  type BrokerClientOptions,
  type BrokerClientState,
  type ClientTimeouts,
  type ReadyInfo,
} from './rpc/clientTypes.js'
export { BrokerRequestError } from './rpc/router.js'
export { expandHomeCwd } from './shared/paths.js'

/**
 * broker 出站客户端：连接 gateway /ws/broker，维护 hello/心跳/配置，
 * 分发 gateway 请求到 exec / tmux / terminal 等能力模块。
 *
 * 断线语义（architecture.md §2）：WS 一断立即按 pgid 杀掉所有 exec、关闭全部 pty，
 * 然后按指数退避（含抖动）重连。tmux session 不受影响。
 */
export class BrokerClient {
  readonly deviceId: string

  private readonly cfg: NormalizedBrokerClientConfig
  private readonly services: BrokerServices
  private readonly tmuxProbe: TmuxProbe
  private readonly heartbeat: HeartbeatController
  private readonly metricsSampler: MetricsSampler
  private readonly transport: BrokerWsTransport
  private readonly localProjects: LocalProjectsStore | null
  private readonly localUsage: LocalUsageStore | null
  private readonly runtime: DeviceRuntime
  private readonly workspace: WorkspaceRuntime | null
  private readonly zh: BrokerZeroHubServices
  private readonly tailnetPolicy: BrokerTailnetPolicyService | null
  private localWebService: LocalWebService | null = null
  private subtaskPeerPool: MtlsPeerPool | null = null
  private peerServer: PeerServer | null = null
  private tailnetWatcher: TailnetWatcher | null = null
  private controlServer: LocalControlServer | null = null
  private webController: WebConfigController | null = null
  private peerStartPromise: Promise<void> | null = null
  private peerRetryTimer: ReturnType<typeof setTimeout> | null = null
  private peerRetryAttempt = 0
  private startupAutoUpdateScheduled = false
  private lastTailnet: TailnetInfo | null = null
  private lastTerminalReady: boolean | undefined
  private readonly probeTerminalReady: (() => Promise<boolean | undefined>) | undefined
  private pendingUpdateReceipt: PendingUpdateReceipt | null

  private started = false
  private stopping = false
  private stopPromise: Promise<void> | null = null

  private configParams: ConfigParams = {}
  private configRev = 0
  private connGen = 0

  constructor(options: BrokerClientOptions) {
    const cfg = normalizeBrokerClientConfig(options)
    this.cfg = cfg
    this.deviceId = cfg.credentials.deviceId
    this.pendingUpdateReceipt = options.pendingUpdateReceipt ?? null
    this.localProjects = cfg.root !== null ? new LocalProjectsStore(cfg.root) : null
    this.localUsage = cfg.root !== null ? new LocalUsageStore(cfg.root) : null
    let runtimeRef: DeviceRuntime | null = null

    this.workspace = resolveBrokerWorkspaceRuntime({
      root: cfg.root,
      meshOptions: options.mesh,
      logger: cfg.logger,
      onDirectoryChanged: doc => {
        this.localWebService?.onDirectoryUpdated(doc)
        this.subtaskPeerPool?.syncDirectory(doc)
      },
      onDeviceRevoked: deviceId => {
        this.peerServer?.kickDevice(deviceId)
        this.localWebService?.peerPool.disconnectPeer(deviceId)
        this.subtaskPeerPool?.disconnectPeer(deviceId)
      },
    })

    this.transport = new BrokerWsTransport({
      credentials: cfg.credentials,
      gatewayUrl: cfg.gatewayUrl,
      ca: cfg.ca,
      logger: cfg.logger,
      random: cfg.random,
      reconnectMinMs: cfg.timeouts.reconnectMinMs,
      reconnectMaxMs: cfg.timeouts.reconnectMaxMs,
      handshakeFatalBackoffMs: cfg.timeouts.handshakeFatalBackoffMs,
      requestTimeoutMs: cfg.timeouts.requestTimeoutMs,
      isStopping: () => this.stopping,
      requestedFeatures: () => this.requestedFeatures(),
      onOpen: ws => this.sendHello(ws),
      onClose: () => this.onConnectionClosed(),
      onRequest: frame => {
        void this.handleRequest(frame)
      },
      onEvent: () => undefined,
      onBinaryTerminal: (channelId, payload) => {
        if (!this.services.terminal.write(channelId, payload)) {
          cfg.logger.debug(`terminal input for unknown channel: ${channelId}`)
        }
      },
    })

    this.services = createBrokerServices({
      options,
      credentials: cfg.credentials,
      gatewayUrl: cfg.gatewayUrl,
      timeouts: cfg.timeouts,
      version: cfg.version,
      os: cfg.os,
      arch: cfg.arch,
      home: cfg.home,
      hostname: cfg.hostname,
      root: cfg.root,
      localProjects: this.localProjects,
      getWorkspaceAgentConfig: () => this.zh?.workspaceAgentConfig ?? null,
      onAgentConfigChanged: rev => this.localWebService?.notifyAgentConfigChanged(rev),
      getMeshPeerPool: () => this.localWebService?.peerPool ?? this.subtaskPeerPool,
      getWorkspace: () => this.workspace, hostAgentRemote: { selfDeviceId: this.deviceId, getSelfHostname: () => cfg.hostname, getSelfSummary: () => this.buildLocalSummary(), getSelfRole: () => this.workspace?.getRoleOf(this.deviceId) ?? 'root', getPeerRole: id => this.workspace?.getRoleOf(id) ?? 'member', getPeerPool: () => this.localWebService?.peerPool ?? this.subtaskPeerPool, hasInboundPeer: id => runtimeRef?.hasInboundPeer(id) ?? false, isPeerRevoked: id => this.workspace?.isRevoked(id) ?? false },
      getWorkspaceBlob: sha => this.workspace?.store.blobs.get(sha),
      tmuxManaged: cfg.tmuxManaged,
      ca: cfg.ca,
      toolsEnv: cfg.toolsEnv,
      maxWsBufferedBytes: cfg.timeouts.maxWsBufferedBytes,
      logger: cfg.logger,
      random: cfg.random,
      onChatsChanged: () => {
        cfg.onChatsChanged?.()
        this.localWebService?.notifyLocalChatsChanged()
      },
      onTerminalReadyChanged: ready => { this.lastTerminalReady = ready },
      scheduleTmuxProbe: () => this.tmuxProbe.schedule(),
      hasFeature: feature => this.hasFeature(feature),
      getNegotiated: () =>
        cfg.zeroHub ? this.requestedFeatures() : this.transport.negotiatedFeatures,
      getWsBufferedAmount: () => this.transport.bufferedAmount,
      sendBinary: frame => this.transport.sendBinary(frame),
      sendEvent: (op, body) => this.transport.sendEvent(op, body),
      request: (op, body) => this.transport.request(op, body),
      onFanoutChatEvent: body => runtimeRef?.fanoutChatEvent(body) ?? false,
      onFanoutTaskSetupProgress: body => runtimeRef?.fanoutTaskSetupProgress(body) ?? false,
      onFanoutTaskRemoteStatus: body => runtimeRef?.fanoutTaskRemoteStatus(body) ?? false,
      onFanoutBotEvent: body => runtimeRef?.fanoutBotEvent(body) ?? false,
      onFanoutEnginesStatus: map => runtimeRef?.fanoutEnginesStatus(map),
      onFanoutUpdateProgress: body => {
        if (this.localWebService === null) this.zh.directReleases?.handleUpdateProgress(this.deviceId, body)
        return runtimeRef?.fanoutUpdateProgress(body) ?? false
      },
      onFanoutUpdateFailed: body => {
        if (this.localWebService === null) this.zh.directReleases?.handleUpdateFailed(this.deviceId, body)
        return runtimeRef?.fanoutUpdateFailed(body) ?? false
      },
      getDirectReleaseToken: () => this.zh.directReleases?.getDirectToken(),
      getDirectReleaseApiBaseUrl: () => this.zh.directReleases?.getDirectApiBaseUrl(),
      getDirectReleaseFallbackProxyUrls: () => this.zh.directReleases?.getDirectFallbackProxyUrls(),
      onLocalUsageRecord: record => this.localUsage?.record(record),
      totalActiveExecs: () => runtimeRef?.totalActiveExecs() ?? 0,
      killAllSessionExecs: reason => runtimeRef?.killAllSessionExecs(reason),
      closeAllSessionTerminals: (reason, opts) => runtimeRef?.closeAllSessionTerminals(reason, opts),
      beforeUpdaterExit: () => this.releaseListenersForUpdate(),
    })

    this.runtime = createDeviceRuntimeFromServices({
      deviceId: this.deviceId, home: cfg.home, brokerRoot: cfg.root, toolsEnv: cfg.toolsEnv,
      timeouts: cfg.timeouts, logger: cfg.logger, chatSupported: cfg.chatSupported,
      services: this.services, projects: this.localProjects, localUsage: this.localUsage,
      workspace: this.workspace, webController: this.webController,
    })
    runtimeRef = this.runtime
    this.probeTerminalReady = createTerminalReadyProbe(this.services.tmux, process.platform === 'win32' || cfg.tmuxManaged, ready => { this.lastTerminalReady = ready })
    this.metricsSampler = new MetricsSampler({
      onSampled: metrics => {
        const emit = (): void => {
          if (this.stopping) return
          this.runtime.fanoutMetrics(metrics, this.lastTerminalReady); this.localWebService?.notifySelfSummaryChanged()
          reportDeviceMetricsToFlowEngine(this.services.botManager, this.deviceId, metrics)
        }
        if (this.probeTerminalReady !== undefined) void this.probeTerminalReady().finally(emit)
        else emit()
      },
    })

    this.zh = createBrokerZeroHubServices({
      root: cfg.root, deviceId: this.deviceId, zeroHub: cfg.zeroHub, workspace: this.workspace,
      agentConfig: this.services.agentConfig, updater: this.services.updater,
      getPeerPool: () => this.localWebService?.peerPool ?? this.subtaskPeerPool,
      onAgentConfigApplied: () => this.services.chat?.onAgentConfigApplied(),
      getSelfSummary: () => this.buildLocalSummary(),
      getPeerTransport: () => this.localWebService?.createAutoUpdateTransport() ?? null,
      isSelfBusyForAutoUpdate: () => this.services.botManager?.isBusy() ?? false,
      meshOptions: cfg.meshOptions, logger: cfg.logger,
    })
    this.runtime.setWorkspaceAgentConfig(this.zh.workspaceAgentConfig)

    this.localProjects?.onChange(projects => {
      this.services.deviceRuntime?.invalidateProjectVcsCache()
      this.runtime.fanoutProjectsChanged(projects)
      if (this.hasFeature('mesh.v1')) {
        this.transport.sendEvent('projects.changed', { projects })
      }
    })

    this.tailnetPolicy = createBrokerTailnetPolicy({
      root: cfg.root,
      home: cfg.home,
      deviceId: this.deviceId,
      hostname: cfg.hostname,
      meshOptions: cfg.meshOptions,
      workspace: this.workspace,
      listDevices: () => {
        const peers =
          this.localWebService?.peerPool.listSummaries() ??
          this.subtaskPeerPool?.listSummaries() ??
          []
        return [this.buildLocalSummary(), ...peers]
      },
      logger: cfg.logger,
    })
    this.runtime.setTailnetPolicy(this.tailnetPolicy)

    const endpoints = createBrokerMeshEndpoints({
      root: cfg.root,
      deviceId: this.deviceId,
      version: cfg.version,
      zeroHub: cfg.zeroHub,
      runtime: this.runtime,
      workspace: this.workspace,
      workspaceAgentConfig: this.zh.workspaceAgentConfig,
      directReleases: this.zh.directReleases,
      onPeerOnlineForAutoUpdate: deviceId => { if (this.activePeerPool?.isInfoRefreshed(deviceId) === true) this.zh.autoUpdater?.scheduleEvaluate('peer_online') },
      onMetricsUpdated: (deviceId, metrics) => reportDeviceMetricsToFlowEngine(this.services.botManager, deviceId, metrics),
      meshOptions: cfg.meshOptions,
      getSelfSummary: () => this.buildLocalSummary(),
      getTailnetIp: () => this.lastTailnet?.ip,
      logger: cfg.logger,
    })
    this.localWebService = endpoints.localWebService
    this.subtaskPeerPool = endpoints.subtaskPeerPool
    if (this.localWebService !== null) {
      this.webController = this.localWebService
      this.runtime.setWebController(this.localWebService)
    }
    this.services.deviceRuntime?.attachRemotePool()
    this.services.botManager?.attachRemotePool()

    this.tmuxProbe = new TmuxProbe({
      tmux: this.services.tmux, logger: cfg.logger, managed: cfg.tmuxManaged,
      minDelayMs: cfg.timeouts.tmuxProbeMinMs, maxDelayMs: cfg.timeouts.tmuxProbeMaxMs, isStopping: () => this.stopping,
    })
    this.heartbeat = new HeartbeatController({
      intervalMs: cfg.timeouts.heartbeatIntervalMs, isOpen: () => this.transport.connected, isStopping: () => this.stopping,
      getNegotiated: () => this.transport.negotiatedFeatures, engines: this.services.engines,
      ...(this.probeTerminalReady !== undefined ? { probeTerminalReady: this.probeTerminalReady } : {}),
      logger: cfg.logger, sendHeartbeat: body => this.transport.request('heartbeat', body),
    })
  }

  /** 给 agent-host 车道取引擎运行时（引擎未安装/无配置/缺密钥时返回 unavailable）。 */
  get runtimeProvider(): AgentRuntimeProvider | null { return this.services.agentConfig }
  /** 引擎安装器（host 车道用 retain/release 登记运行中的引擎版本）。 */
  get engineManager(): EngineManager | null { return this.services.engines }
  /** Agent 配置管理器（host 车道用 retainRev/releaseRev 登记运行中的配置 rev）。 */
  get agentConfigManager(): AgentConfigManager | null { return this.services.agentConfig }
  /** 当前连接或 Zero-Hub / Peer 会话协商到的特性。 */
  get negotiatedFeatures(): readonly BrokerFeature[] {
    return this.cfg.zeroHub ? this.requestedFeatures() : [...this.transport.negotiatedFeatures]
  }

  get state(): BrokerClientState {
    return {
      connected: this.transport.connected,
      connGen: this.connGen,
      configRev: this.configRev,
      configParams: { ...this.configParams },
      activeExecs: this.services.exec.activeCount(),
      activeTerminals: this.services.terminal.activeChannels(),
    }
  }

  /** 只有协商了 chat.v2 且 broker 带 root 时才声明/处理 chat 能力。 */
  get chatCapable(): boolean {
    return this.services.chat !== null && this.hasFeature('chat.v2')
  }

  /** 仅供测试/嵌入式：直接驱动 chat op。 */
  get chatManager(): ChatManager | null {
    return this.services.chat
  }

  /** mesh.v1：设备级单例运行时（供本地 Web BFF 零拷贝直连及测试使用）。 */
  get deviceRuntime(): DeviceRuntime {
    return this.runtime
  }

  /** mesh.v1：当前 PeerServer 实际监听端口（未开启为 0）。 */
  get peerPort(): number {
    return this.peerServer?.port ?? 0
  }

  /** mesh.v1：本地可开关 Web 服务管理器（未启用 webSupported 时为 null）。 */
  get localWeb(): LocalWebService | null {
    return this.localWebService
  }

  /** workspace.v1：Zero-Hub Workspace 运行时。 */
  get workspaceRuntime(): WorkspaceRuntime | null {
    return this.workspace
  }

  /** tailnet-admin：本机挂载的 Tailnet 策略能力服务。 */
  get tailnetPolicyService(): BrokerTailnetPolicyService | null {
    return this.tailnetPolicy
  }

  /** 当前活跃的出站 Peer 连接池（LocalWeb 或独立 Subtask/Sync 池）。 */
  get activePeerPool(): MtlsPeerPool | null {
    return this.localWebService?.peerPool ?? this.subtaskPeerPool
  }

  /** mesh.v1：绑定本地 Web 控制器（由 Phase 2 LocalWebService 注入）。 */
  setWebController(controller: WebConfigController | null): void {
    this.webController = controller
    this.runtime.setWebController(controller)
  }

  /** mesh.v1：构造本机实时 DeviceSummary（供 PeerServer / LocalWeb 使用）。 */
  buildLocalSummary(): DeviceSummary {
    const web = this.webController?.getConfig().config
    const metrics = this.metricsSampler?.latest()
    return buildBrokerLocalSummary({
      deviceId: this.deviceId, hostname: this.cfg.hostname, os: this.cfg.os, arch: this.cfg.arch,
      version: this.cfg.version, home: this.cfg.home,
      hasChat: this.cfg.chatSupported && this.services.chat !== null,
      hasTailnetPolicy: this.tailnetPolicy !== null,
      tailnet: this.lastTailnet, engines: this.services.engines, peerPort: this.peerPort,
      ...(metrics !== undefined ? { metrics } : {}),
      ...(this.lastTerminalReady !== undefined ? { terminalReady: this.lastTerminalReady } : {}),
      ...(web !== undefined ? { web } : {}),
    })
  }

  private hasFeature(feature: BrokerFeature): boolean {
    if (this.cfg.zeroHub) return this.requestedFeatures().includes(feature)
    return this.transport.hasFeature(feature)
  }

  private requireFeature(feature: BrokerFeature): void {
    if (!this.hasFeature(feature)) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `op requires negotiated feature ${feature} (connection did not negotiate it)`,
      )
    }
  }

  /** 升级握手请求的候选特性。chat.v2 只在本 broker 具备 chat 能力时请求。 */
  private requestedFeatures(): BrokerFeature[] {
    return buildBrokerRequestedFeatures({
      hasAgentConfig: this.services.agentConfig !== null,
      hasEngines: this.services.engines !== null,
      hasChat: this.cfg.chatSupported && this.services.chat !== null,
      hasScm: this.services.scm !== null,
      hasUsage: this.services.usage !== null,
      hasRoot: this.cfg.root !== null,
      hasWorkspace: this.workspace !== null,
    })
  }

  start(): void {
    if (this.stopping) throw new Error('broker client is stopped')
    if (this.started) return
    this.started = true
    this.cfg.logger.info(
      this.cfg.zeroHub
        ? `starting broker in Zero-Hub mode as ${this.deviceId}`
        : `connecting to gateway as ${this.deviceId}`,
    )
    startBrokerBackgroundServices(this.services, this.cfg.tmuxManaged, this.tmuxProbe, this.cfg.logger)
    this.metricsSampler.start()
    if (this.cfg.meshOptions?.releaseAutoCheck === true) this.zh.directReleases?.start()
    if (this.cfg.root !== null && this.cfg.meshOptions?.controlSocket === true) {
      this.controlServer = new LocalControlServer({
        root: this.cfg.root,
        logger: this.cfg.logger,
        handler: (action, params) => this.handleControlAction(action, params),
      })
      void this.controlServer.listen().catch(error => {
        this.cfg.logger.warn(`control socket listen failed: ${(error as Error).message}`)
      })
    }
    if (this.cfg.meshOptions?.peerEnabled === true || this.cfg.zeroHub) {
      this.launchPeerServerWithRecovery()
    }
    if (!this.cfg.zeroHub) this.transport.connect()
  }

  private launchPeerServerWithRecovery(): void {
    void this.startPeerServer()
      .then(() => { this.peerRetryAttempt = 0 })
      .catch(error => {
        this.cfg.logger.warn(`peer server startup failed: ${(error as Error).message}`)
        if (this.stopping || !this.cfg.zeroHub || this.peerRetryTimer !== null) return
        const delayMs = Math.min(30_000, 2_000 * 2 ** Math.min(this.peerRetryAttempt, 4))
        this.peerRetryAttempt += 1
        this.peerRetryTimer = setTimeout(() => {
          this.peerRetryTimer = null
          if (!this.stopping && this.peerServer === null) this.launchPeerServerWithRecovery()
        }, delayMs)
        this.peerRetryTimer.unref?.()
      })
  }

  private async releaseListenersForUpdate(): Promise<void> {
    if (this.peerRetryTimer !== null) { clearTimeout(this.peerRetryTimer); this.peerRetryTimer = null }
    this.tailnetWatcher?.stop(); this.tailnetWatcher = null
    const peer = this.peerServer; const ctrl = this.controlServer
    this.peerServer = null; this.controlServer = null
    await Promise.allSettled([peer?.close(), ctrl?.close(), this.localWebService?.close()])
  }

  /** 启动/确保 mTLS Peer Server 监听（支持外部 await 就绪）。 */
  async startPeerServer(): Promise<number> {
    if (this.peerServer !== null) return this.peerServer.port
    if (this.peerStartPromise !== null) {
      await this.peerStartPromise
      return this.peerPort
    }
    if (this.workspace === null) return 0
    this.peerStartPromise = bootstrapBrokerPeerServer({
      deviceId: this.deviceId,
      hostname: this.cfg.hostname,
      os: this.cfg.os,
      arch: this.cfg.arch,
      version: this.cfg.version,
      home: this.cfg.home,
      toolsEnv: this.cfg.toolsEnv,
      tailnetTimeoutMs: this.cfg.timeouts.tailnetTimeoutMs,
      zeroHub: this.cfg.zeroHub,
      isStopping: () => this.stopping,
      meshOptions: this.cfg.meshOptions,
      ...(this.cfg.tailnetDetector !== undefined ? { tailnetDetector: this.cfg.tailnetDetector } : {}),
      ...(this.probeTerminalReady !== undefined ? { probeTerminalReady: this.probeTerminalReady } : {}),
      getLastTailnet: () => this.lastTailnet,
      setLastTailnet: info => {
        this.lastTailnet = info
      },
      runtime: this.runtime,
      workspace: this.workspace,
      workspaceAgentConfig: this.zh.workspaceAgentConfig,
      webController: this.webController,
      localWebService: this.localWebService,
      getActivePeerPool: () => this.activePeerPool,
      buildLocalSummary: () => this.buildLocalSummary(),
      requestedFeatures: () => this.requestedFeatures(),
      onPeerServerCreated: server => { this.peerServer = server },
      onTailnetWatcherCreated: watcher => { this.tailnetWatcher?.stop(); this.tailnetWatcher = watcher },
      onZeroHubReady: () => { this.handleBrokerReady({ connGen: 1, configRev: this.configRev }) },
      logger: this.cfg.logger,
    }).finally(() => {
      this.peerStartPromise = null
    })
    await this.peerStartPromise
    return this.peerPort
  }

  private handleControlAction(
    action: ControlAction,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    return dispatchBrokerControlAction(action, params, {
      deviceId: this.deviceId,
      zeroHub: this.cfg.zeroHub,
      peerPort: this.peerPort,
      activePeers: this.peerServer?.activeConnectionCount ?? 0,
      directoryEpoch: this.workspace?.store.configEpoch ?? 0,
      hasCert: this.workspace?.tlsMaterial !== null && this.workspace?.tlsMaterial !== undefined,
      hasTailnetAdmin: this.tailnetPolicy !== null,
      workspace: this.workspace,
      webController: this.webController,
      localWebService: this.localWebService, sudoDispatcher: this.services.sudo?.sudoDispatcher ?? null,
      listDeviceSummaries: () => this.localWebService?.peerRouter.listSummaries() ?? [{ ...this.buildLocalSummary(), status: 'online', linkMode: 'local' }, ...(this.activePeerPool?.listSummaries() ?? [])],
    })
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.stopPromise = this.doStop()
    return this.stopPromise
  }

  private async doStop(): Promise<void> {
    this.stopping = true
    this.metricsSampler.stop()
    if (this.peerRetryTimer !== null) { clearTimeout(this.peerRetryTimer); this.peerRetryTimer = null }
    this.tailnetWatcher?.stop(); this.tailnetWatcher = null
    stopBrokerZeroHubServices(this.zh)
    const subtaskPeerPool = this.subtaskPeerPool; const peerServer = this.peerServer; const controlServer = this.controlServer
    this.subtaskPeerPool = null; this.peerServer = null; this.controlServer = null
    await stopBrokerRuntime({
      services: this.services, transport: this.transport, heartbeat: this.heartbeat,
      tmuxProbe: this.tmuxProbe, workspace: this.workspace, localWebService: this.localWebService,
      subtaskPeerPool, peerServer, controlServer, runtime: this.runtime, localUsage: this.localUsage,
      execKillGraceMs: this.cfg.timeouts.execKillGraceMs, logger: this.cfg.logger,
    })
  }

  private sendHello(ws: WebSocket): void {
    runBrokerHelloHandshake({
      ws, transport: this.transport, heartbeat: this.heartbeat, services: this.services,
      version: this.cfg.version, hostname: this.cfg.hostname, os: this.cfg.os, arch: this.cfg.arch,
      home: this.cfg.home, toolsEnv: this.cfg.toolsEnv, timeouts: this.cfg.timeouts,
      ...(this.cfg.toolsDetector !== undefined ? { toolsDetector: this.cfg.toolsDetector } : {}),
      ...(this.cfg.tailnetDetector !== undefined ? { tailnetDetector: this.cfg.tailnetDetector } : {}),
      ...(this.probeTerminalReady !== undefined ? { probeTerminalReady: this.probeTerminalReady } : {}),
      pendingUpdateReceipt: this.pendingUpdateReceipt,
      clearPendingUpdateReceipt: () => { const reported = this.pendingUpdateReceipt; this.pendingUpdateReceipt = null; return reported },
      peerPort: this.peerPort, webController: this.webController,
      onTailnetDetected: tailnet => {
        this.lastTailnet = tailnet
        if (this.peerServer !== null && this.cfg.meshOptions?.peerHosts === undefined) {
          const ps = this.peerServer
          void ps.ensureHost(tailnet.ip).then(() => this.localWebService?.setPeerPort(ps.port, ps.boundHosts))
        }
      },
      onHelloState: (connGen, configRev, params) => {
        this.connGen = connGen; this.configRev = configRev; this.configParams = params; this.applyConfig()
      },
      hasFeature: feature => this.hasFeature(feature),
      ...(this.cfg.onUpdateReceiptReported !== undefined ? { onUpdateReceiptReported: this.cfg.onUpdateReceiptReported } : {}),
      onReady: info => { this.handleBrokerReady(info) },
      ...(this.cfg.onHandshakeRejected !== undefined ? { onHandshakeRejected: this.cfg.onHandshakeRejected } : {}),
      sendEvent: (op, body) => this.transport.sendEvent(op, body),
      logger: this.cfg.logger,
    })
  }

  private handleBrokerReady(info: ReadyInfo): void {
    this.cfg.onReady?.(info)
    if (!this.startupAutoUpdateScheduled) {
      this.startupAutoUpdateScheduled = true
      onBrokerZeroHubReady(this.zh)
    }
  }

  private onConnectionClosed(): void {
    this.heartbeat.clear()
    this.services.exec.killAll('broker_offline')
    this.services.terminal.closeAll('broker_offline')
    void this.services.fs.reset().catch(error => { this.cfg.logger.warn(`fs reset failed: ${(error as Error).message}`) })
  }

  private async handleRequest(frame: BrokerRequestFrame): Promise<void> {
    try {
      const body = await this.dispatch(frame)
      this.transport.sendResponse(frame.id, { ok: true, body })
    } catch (error) {
      this.cfg.logger.warn(`op ${frame.op} failed: ${(error as Error).message}`)
      this.transport.sendResponse(frame.id, { ok: false, error: toProtocolError(error) })
    }
  }

  private dispatch(frame: BrokerRequestFrame): Promise<unknown> {
    return dispatchClientRequest(frame, {
      home: this.cfg.home,
      brokerRoot: this.cfg.root,
      toolsEnv: this.cfg.toolsEnv,
      logger: this.cfg.logger,
      services: this.services,
      negotiated: this.cfg.zeroHub ? this.requestedFeatures() : this.transport.negotiatedFeatures,
      transportNegotiated: this.transport.negotiatedFeatures,
      chatCapable: this.chatCapable,
      localProjects: this.localProjects,
      localUsage: this.localUsage,
      webController: this.webController,
      hasFeature: feature => this.hasFeature(feature),
      requireFeature: feature => this.requireFeature(feature),
      applyConfigUpdate: (rev, params) => {
        this.configRev = rev
        this.configParams = { ...this.configParams, ...params }
        this.applyConfig()
        this.heartbeat.reschedule()
        this.transport.sendEvent('config.applied', { rev })
      },
      sendEvent: (op, body) => this.transport.sendEvent(op, body),
    })
  }

  private applyConfig(): void {
    const params = this.configParams
    if (params.heartbeatIntervalMs !== undefined) this.heartbeat.setIntervalMs(params.heartbeatIntervalMs)
    if (params.maxWsBufferedBytes !== undefined) this.services.terminal.setMaxBufferedBytes(params.maxWsBufferedBytes)
  }
}
