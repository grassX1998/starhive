import { join } from 'node:path'
import { arch as osArch, homedir as osHomedir, hostname as osHostname, platform as osPlatform } from 'node:os'

import {
  DEFAULT_PEER_PORT,
  PROTOCOL_VERSION,
  hasMeshV1,
  projectEnginesForNegotiated,
  protocolError,
  type BrokerFeature,
  type BrokerRequestFrame,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type DeviceTools,
  type ProtocolError,
  type TailnetInfo,
} from '@starhive/protocol'
import type { WebSocket } from 'ws'

import type { AgentConfigManager } from './agentConfig/index.js'
import type { AgentRuntimeProvider } from './chat/contracts.js'
import type { ChatManager } from './chat/manager.js'
import type { SubtaskIpcServer } from './chat/subtaskIpc.js'
import type { EngineLoginManager, EngineManager } from './engines/index.js'
import type { SystemEngineProbe } from './engines/system.js'
import type { Credentials } from './enroll.js'
import type { ExecManager } from './exec.js'
import type { FsManager } from './fs.js'
import type { GitManager } from './git/runner.js'
import { silentLogger, type Logger } from './log.js'
import { MeshCertManager } from './mesh/certManager.js'
import { LocalControlServer } from './mesh/controlSocket.js'
import { LocalProjectsStore } from './mesh/localProjects.js'
import { LocalUsageStore } from './mesh/localUsage.js'
import { LocalWebService } from './mesh/localWeb.js'
import { MtlsPeerPool } from './mesh/peerPool.js'
import { DeviceRuntime, type WebConfigController } from './mesh/peerSession.js'
import { PeerServer } from './mesh/peerServer.js'
import { createNoopPeerPoolCallbacks } from './mesh/subtaskTransport.js'
import { createBrokerServices, type EngineAuthProbeController } from './rpc/clientServices.js'
import { detectTailnet } from './tailnet.js'
import type { UsageReporter } from './usage/reporter.js'
import {
  DEFAULT_CHAT_SUPPORTED,
  DEFAULT_TIMEOUTS,
  resolveSessionCwd,
  type BrokerClientOptions,
  type BrokerClientState,
  type ClientTimeouts,
  type ConfigParams,
  type ReadyInfo,
} from './rpc/clientTypes.js'
import { HeartbeatController, collectBrokerHelloBody } from './rpc/helloAndHeartbeat.js'
import {
  BrokerRequestError,
  dispatchBrokerRequest,
  toProtocolError,
} from './rpc/router.js'
import { TmuxProbe } from './rpc/tmuxProbe.js'
import { BrokerWsTransport } from './rpc/wsTransport.js'
import type { DeliveryAutopilot } from './scm/deliveryAutopilot.js'
import type { ScmManager } from './scm/manager.js'
import type { TaskBridgeServer } from './scm/taskBridge.js'
import type { TaskMonitor } from './scm/taskMonitor.js'
import type { TerminalManager } from './terminal.js'
import type { TmuxManager } from './tmux.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import type { Updater } from './updater.js'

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

  private readonly credentials: Credentials
  private readonly gatewayUrl: string
  private readonly timeouts: ClientTimeouts
  private readonly version: string
  private readonly hostname: string
  private readonly os: string
  private readonly arch: string
  private readonly home: string
  private readonly logger: Logger
  private readonly root: string | null
  private readonly updater: Updater | null
  private readonly tmuxManaged: boolean
  private readonly ca: string | null
  private readonly toolsEnv: NodeJS.ProcessEnv
  private readonly toolsDetector?: () => Promise<DeviceTools>
  private readonly tailnetDetector?: () => Promise<TailnetInfo | null>
  private readonly onUpdateReceiptReported?: (txnId: string) => void
  private readonly onReady?: (info: ReadyInfo) => void
  private readonly onHandshakeRejected?: (error: ProtocolError) => void
  private readonly onChatsChanged?: () => void
  private readonly random: () => number

  private readonly exec: ExecManager
  private readonly tmux: TmuxManager
  private readonly terminal: TerminalManager
  private readonly fs: FsManager
  private readonly git: GitManager
  private readonly engines: EngineManager | null
  private readonly agentConfig: AgentConfigManager | null
  private readonly systemEngines: SystemEngineProbe | null
  private readonly engineLogin: EngineLoginManager
  private readonly authProbe: EngineAuthProbeController | null
  private readonly usage: UsageReporter | null
  private readonly chat: ChatManager | null
  private readonly subtaskIpc: SubtaskIpcServer | null
  private readonly scm: ScmManager | null
  private readonly taskMonitor: TaskMonitor | null
  private readonly deliveryAutopilot: DeliveryAutopilot | null
  private readonly taskBridge: TaskBridgeServer | null
  private readonly chatSupported: boolean
  private readonly tmuxProbe: TmuxProbe
  private readonly heartbeat: HeartbeatController
  private readonly transport: BrokerWsTransport
  private readonly meshOptions: BrokerClientOptions['mesh']
  private readonly localProjects: LocalProjectsStore | null
  private readonly localUsage: LocalUsageStore | null
  private readonly runtime: DeviceRuntime
  private readonly certManager: MeshCertManager | null
  private localWebService: LocalWebService | null = null
  private subtaskPeerPool: MtlsPeerPool | null = null
  private peerServer: PeerServer | null = null
  private controlServer: LocalControlServer | null = null
  private webController: WebConfigController | null = null
  private peerStartPromise: Promise<void> | null = null
  private lastTailnet: TailnetInfo | null = null
  private pendingUpdateReceipt: PendingUpdateReceipt | null

  private started = false
  private stopping = false
  private stopPromise: Promise<void> | null = null

  private configParams: ConfigParams = {}
  private configRev = 0
  private connGen = 0

  constructor(options: BrokerClientOptions) {
    this.credentials = options.credentials
    this.deviceId = options.credentials.deviceId
    this.gatewayUrl = options.gatewayUrl
    this.timeouts = { ...DEFAULT_TIMEOUTS, ...options.timeouts }
    this.version = options.version
    this.hostname = options.hostname ?? osHostname()
    this.os = options.os ?? osPlatform()
    this.arch = options.arch ?? osArch()
    this.home = options.home ?? osHomedir()
    this.logger = options.logger ?? silentLogger
    this.root = options.root ?? null
    this.tmuxManaged = options.tmuxManaged === true
    this.ca = options.ca ?? null
    this.toolsEnv = options.toolsEnv ?? process.env
    this.toolsDetector = options.toolsDetector
    this.tailnetDetector = options.tailnetDetector
    this.onReady = options.onReady
    this.onHandshakeRejected = options.onHandshakeRejected
    this.onUpdateReceiptReported = options.onUpdateReceiptReported
    this.onChatsChanged = options.onChatsChanged
    this.pendingUpdateReceipt = options.pendingUpdateReceipt ?? null
    this.random = options.random ?? Math.random
    this.chatSupported = options.chatSupported ?? DEFAULT_CHAT_SUPPORTED
    this.meshOptions = options.mesh
    this.localProjects = this.root !== null ? new LocalProjectsStore(this.root) : null
    this.localUsage = this.root !== null ? new LocalUsageStore(this.root) : null
    let runtimeRef: DeviceRuntime | null = null

    this.transport = new BrokerWsTransport({
      credentials: this.credentials,
      gatewayUrl: this.gatewayUrl,
      ca: this.ca,
      logger: this.logger,
      random: this.random,
      reconnectMinMs: this.timeouts.reconnectMinMs,
      reconnectMaxMs: this.timeouts.reconnectMaxMs,
      handshakeFatalBackoffMs: this.timeouts.handshakeFatalBackoffMs,
      requestTimeoutMs: this.timeouts.requestTimeoutMs,
      isStopping: () => this.stopping,
      requestedFeatures: () => this.requestedFeatures(),
      onOpen: ws => this.sendHello(ws),
      onClose: () => this.onConnectionClosed(),
      onRequest: frame => {
        void this.handleRequest(frame)
      },
      onEvent: frame => {
        if (frame.op === 'directory.sync') {
          this.certManager?.applySignedDirectory(frame.body.directory)
        }
      },
      onBinaryTerminal: (channelId, payload) => {
        if (!this.terminal.write(channelId, payload)) {
          this.logger.debug(`terminal input for unknown channel: ${channelId}`)
        }
      },
    })

    const services = createBrokerServices({
      options,
      credentials: this.credentials,
      gatewayUrl: this.gatewayUrl,
      timeouts: this.timeouts,
      version: this.version,
      os: this.os,
      arch: this.arch,
      home: this.home,
      hostname: this.hostname,
      root: this.root,
      localProjects: this.localProjects,
      getMeshPeerPool: () => this.localWebService?.peerPool ?? this.subtaskPeerPool,
      tmuxManaged: this.tmuxManaged,
      ca: this.ca,
      toolsEnv: this.toolsEnv,
      maxWsBufferedBytes: this.timeouts.maxWsBufferedBytes,
      logger: this.logger,
      random: this.random,
      onChatsChanged: () => {
        this.onChatsChanged?.()
        this.localWebService?.notifyLocalChatsChanged()
      },
      scheduleTmuxProbe: () => this.tmuxProbe.schedule(),
      hasFeature: feature => this.hasFeature(feature),
      getNegotiated: () => this.transport.negotiatedFeatures,
      getWsBufferedAmount: () => this.transport.bufferedAmount,
      sendBinary: frame => this.transport.sendBinary(frame),
      sendEvent: (op, body) => this.transport.sendEvent(op, body),
      request: (op, body) => this.transport.request(op, body),
      onFanoutChatEvent: body => runtimeRef?.fanoutChatEvent(body) ?? false,
      onFanoutTaskSetupProgress: body => runtimeRef?.fanoutTaskSetupProgress(body) ?? false,
      onFanoutTaskRemoteStatus: body => runtimeRef?.fanoutTaskRemoteStatus(body) ?? false,
      onFanoutEnginesStatus: map => runtimeRef?.fanoutEnginesStatus(map),
      onLocalUsageRecord: record => this.localUsage?.record(record),
      totalActiveExecs: () => runtimeRef?.totalActiveExecs() ?? 0,
      killAllSessionExecs: reason => runtimeRef?.killAllSessionExecs(reason),
      closeAllSessionTerminals: (reason, opts) => runtimeRef?.closeAllSessionTerminals(reason, opts),
    })
    this.tmux = services.tmux
    this.exec = services.exec
    this.terminal = services.terminal
    this.fs = services.fs
    this.git = services.git
    this.updater = services.updater
    this.engines = services.engines
    this.systemEngines = services.systemEngines
    this.engineLogin = services.engineLogin
    this.authProbe = services.authProbe
    this.usage = services.usage
    this.agentConfig = services.agentConfig
    this.chat = services.chat
    this.subtaskIpc = services.subtaskIpc
    this.scm = services.scm
    this.taskMonitor = services.taskMonitor
    this.deliveryAutopilot = services.deliveryAutopilot
    this.taskBridge = services.taskBridge

    this.runtime = new DeviceRuntime({
      deviceId: this.deviceId,
      home: this.home,
      toolsEnv: this.toolsEnv,
      timeouts: this.timeouts,
      logger: this.logger,
      chatSupported: this.chatSupported,
      tmux: this.tmux,
      git: this.git,
      chat: this.chat,
      scm: this.scm,
      taskMonitor: this.taskMonitor,
      deliveryAutopilot: this.deliveryAutopilot,
      engines: this.engines,
      systemEngines: this.systemEngines,
      engineLogin: this.engineLogin,
      agentConfig: this.agentConfig,
      updater: this.updater,
      projects: this.localProjects,
      localUsage: this.localUsage,
      webController: this.webController,
    })
    runtimeRef = this.runtime
    this.localProjects?.onChange(projects => {
      this.runtime.fanoutProjectsChanged(projects)
      if (this.hasFeature('mesh.v1')) {
        this.transport.sendEvent('projects.changed', { projects })
      }
    })

    this.certManager =
      this.root === null
        ? null
        : new MeshCertManager({
            root: this.root,
            credentials: this.credentials,
            gatewayUrl: this.gatewayUrl,
            ca: this.ca,
            logger: this.logger,
            ...(this.meshOptions?.directoryPollMs !== undefined
              ? { directoryPollMs: this.meshOptions.directoryPollMs }
              : {}),
            ...(this.meshOptions?.certCheckMs !== undefined
              ? { certCheckMs: this.meshOptions.certCheckMs }
              : {}),
            ...(this.meshOptions?.fetchImpl !== undefined
              ? { fetchImpl: this.meshOptions.fetchImpl }
              : {}),
            onCertReloaded: material => {
              this.peerServer?.reloadTls(material)
              this.localWebService?.reloadTls(material)
            },
            onDirectoryUpdated: doc => {
              for (const revoked of doc.revoked) {
                this.peerServer?.kickDevice(revoked.deviceId)
              }
              this.localWebService?.onDirectoryUpdated(doc)
              this.subtaskPeerPool?.syncDirectory(doc)
            },
          })

    if (this.root !== null && this.certManager !== null && this.meshOptions?.webSupported === true) {
      const initialWebConfig = {
        ...(this.meshOptions.webEnabled !== undefined ? { enabled: this.meshOptions.webEnabled } : {}),
        ...(this.meshOptions.webBind !== undefined ? { bind: this.meshOptions.webBind } : {}),
        ...(this.meshOptions.webPort !== undefined ? { port: this.meshOptions.webPort } : {}),
      }
      this.localWebService = new LocalWebService({
        root: this.root,
        selfDeviceId: this.deviceId,
        version: this.version,
        webDir: this.meshOptions.webDir ?? join(this.root, 'current', 'web'),
        authorityUrl: this.gatewayUrl,
        gatewayCa: this.ca,
        runtime: this.runtime,
        certManager: this.certManager,
        getSelfSummary: () => this.buildLocalSummary(),
        getTailnetIp: () => this.lastTailnet?.ip,
        ...(this.meshOptions.resolvePeerEndpoint !== undefined
          ? { resolvePeerEndpoint: this.meshOptions.resolvePeerEndpoint }
          : {}),
        ...(Object.keys(initialWebConfig).length > 0 ? { initialConfig: initialWebConfig } : {}),
        logger: this.logger,
      })
      this.webController = this.localWebService
      this.runtime.setWebController(this.localWebService)
    } else if (this.root !== null && this.certManager !== null && this.meshOptions?.peerEnabled === true) {
      // 无本地 Web 的节点同样保留按需出站 mTLS 连接池，供跨项目 Subtask 1 跳 P2P 编排使用。
      this.subtaskPeerPool = new MtlsPeerPool({
        selfDeviceId: this.deviceId,
        getTls: () => this.certManager?.tlsMaterial ?? null,
        isRevoked: id => this.certManager?.isRevoked(id) ?? false,
        callbacks: createNoopPeerPoolCallbacks(),
        ...(this.meshOptions.resolvePeerEndpoint !== undefined
          ? { resolveEndpoint: this.meshOptions.resolvePeerEndpoint }
          : {}),
        logger: this.logger,
      })
      if (this.certManager.currentDirectory !== null) {
        this.subtaskPeerPool.syncDirectory(this.certManager.currentDirectory)
      }
    }

    this.tmuxProbe = new TmuxProbe({
      tmux: this.tmux,
      logger: this.logger,
      managed: this.tmuxManaged,
      minDelayMs: this.timeouts.tmuxProbeMinMs,
      maxDelayMs: this.timeouts.tmuxProbeMaxMs,
      isStopping: () => this.stopping,
    })
    this.heartbeat = new HeartbeatController({
      intervalMs: this.timeouts.heartbeatIntervalMs,
      isOpen: () => this.transport.connected,
      isStopping: () => this.stopping,
      getNegotiated: () => this.transport.negotiatedFeatures,
      engines: this.engines,
      logger: this.logger,
      sendHeartbeat: body => this.transport.request('heartbeat', body),
    })
  }

  /** 给 agent-host 车道取引擎运行时（引擎未安装/无配置/缺密钥时返回 unavailable）。 */
  get runtimeProvider(): AgentRuntimeProvider | null {
    return this.agentConfig
  }

  /** 引擎安装器（host 车道用 retain/release 登记运行中的引擎版本）。 */
  get engineManager(): EngineManager | null {
    return this.engines
  }

  /** Agent 配置管理器（host 车道用 retainRev/releaseRev 登记运行中的配置 rev）。 */
  get agentConfigManager(): AgentConfigManager | null {
    return this.agentConfig
  }

  /** 当前连接协商到的特性（未连接为空）。 */
  get negotiatedFeatures(): readonly BrokerFeature[] {
    return [...this.transport.negotiatedFeatures]
  }

  get state(): BrokerClientState {
    return {
      connected: this.transport.connected,
      connGen: this.connGen,
      configRev: this.configRev,
      configParams: { ...this.configParams },
      activeExecs: this.exec.activeCount(),
      activeTerminals: this.terminal.activeChannels(),
    }
  }

  /** 只有协商了 chat.v2 且 broker 带 root 时才声明/处理 chat 能力。 */
  get chatCapable(): boolean {
    return this.chat !== null && this.hasFeature('chat.v2')
  }

  /** 仅供测试/嵌入式：直接驱动 chat op。 */
  get chatManager(): ChatManager | null {
    return this.chat
  }

  /** mesh.v1：设备级单例运行时（供本地 Web BFF 零拷贝直连及测试使用）。 */
  get deviceRuntime(): DeviceRuntime {
    return this.runtime
  }

  /** mesh.v1：证书与签名目录管理器。 */
  get meshCertManager(): MeshCertManager | null {
    return this.certManager
  }

  /** mesh.v1：当前 PeerServer 实际监听端口（未开启为 0）。 */
  get peerPort(): number {
    return this.peerServer?.port ?? 0
  }

  /** mesh.v1：本地可开关 Web 服务管理器（未启用 webSupported 时为 null）。 */
  get localWeb(): LocalWebService | null {
    return this.localWebService
  }

  /** mesh.v1：绑定本地 Web 控制器（由 Phase 2 LocalWebService 注入）。 */
  setWebController(controller: WebConfigController | null): void {
    this.webController = controller
    this.runtime.setWebController(controller)
  }

  /** mesh.v1：构造本机实时 DeviceSummary（供 PeerServer / LocalWeb 使用）。 */
  buildLocalSummary(): DeviceSummary {
    const caps: DeviceCap[] = ['fs', 'git']
    if (this.chatSupported && this.chat !== null) caps.push('chat')
    const web = this.webController?.getConfig().config
    const directoryHostname = this.certManager?.currentDirectory?.devices.find(
      entry => entry.deviceId === this.deviceId,
    )?.hostname
    return {
      deviceId: this.deviceId,
      hostname: directoryHostname ?? this.hostname,
      os: this.os,
      arch: this.arch,
      version: this.version,
      protocol: PROTOCOL_VERSION,
      status: 'online',
      lastSeenAt: new Date().toISOString(),
      home: this.home,
      caps,
      ...(this.lastTailnet !== null ? { tailnet: this.lastTailnet } : {}),
      ...(this.engines !== null ? { engines: this.engines.status() } : {}),
      ...(this.peerPort > 0 ? { peerPort: this.peerPort } : {}),
      ...(web !== undefined
        ? {
            webEnabled: web.enabled,
            webBind: web.bind,
            ...(web.port > 0 ? { webPort: web.port } : {}),
          }
        : {}),
    }
  }

  private hasFeature(feature: BrokerFeature): boolean {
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
    const features: BrokerFeature[] = []
    if (this.agentConfig !== null) features.push('agentConfig.v1', 'agentConfig.v2', 'agentConfig.v3')
    if (this.engines !== null) features.push('engines.v1', 'engines.v2')
    if (this.chatSupported && this.chat !== null) {
      features.push(
        'chat.v2',
        'chat.v3',
        'chat.lazy.v1',
        'chat.childEvents.v1',
        'chat.images.v1',
        'tasks.v1',
        'subtasks.v1',
      )
    }
    if (this.scm !== null) features.push('scm.v1')
    if (this.usage !== null) features.push('usage.v1')
    if (this.root !== null) features.push('mesh.v1')
    return features
  }

  private requireEngines(): EngineManager {
    if (this.engines === null) {
      throw new BrokerRequestError('INTERNAL', 'engine management requires a broker root directory')
    }
    return this.engines
  }

  private requireAgentConfig(): AgentConfigManager {
    if (this.agentConfig === null) {
      throw new BrokerRequestError('INTERNAL', 'agent config requires a broker root directory')
    }
    return this.agentConfig
  }

  start(): void {
    if (this.stopping) throw new Error('broker client is stopped')
    if (this.started) return
    this.started = true
    this.logger.info(`connecting to gateway as ${this.deviceId}`)
    // 启动时扫描本地已托管安装的四引擎版本（变化经 engines.status 上报）。
    void this.engines?.scan().catch(error => {
      this.logger.warn(`engine scan failed: ${(error as Error).message}`)
    })
    this.authProbe?.start()
    this.taskMonitor?.start()
    void this.taskBridge?.start().catch(error => {
      this.logger.warn(`task bridge start failed: ${(error as Error).message}`)
    })
    void this.subtaskIpc?.start().catch(error => {
      this.logger.warn(`subtask IPC start failed: ${(error as Error).message}`)
    })
    void this.chat?.start().catch(error => {
      this.logger.warn(`chat manager start failed: ${(error as Error).message}`)
    })
    if (this.tmuxManaged) void this.tmuxProbe.probe()
    if (this.root !== null && this.meshOptions?.controlSocket === true) {
      this.controlServer = new LocalControlServer({
        root: this.root,
        logger: this.logger,
        handler: (action, params) => this.handleControlAction(action, params),
      })
      void this.controlServer.listen().catch(error => {
        this.logger.warn(`control socket listen failed: ${(error as Error).message}`)
      })
    }
    if (this.meshOptions?.peerEnabled === true) {
      void this.startPeerServer().catch(error => {
        this.logger.warn(`peer server startup failed: ${(error as Error).message}`)
      })
    }
    this.transport.connect()
  }

  /** 启动/确保 mTLS Peer Server 监听（支持外部 await 就绪）。 */
  async startPeerServer(): Promise<number> {
    if (this.peerServer !== null) return this.peerServer.port
    if (this.peerStartPromise !== null) {
      await this.peerStartPromise
      return this.peerPort
    }
    if (this.certManager === null) return 0
    this.peerStartPromise = (async () => {
      // 启动 PeerServer 前先探测本机 Tailnet IP，避免只绑定 127.0.0.1 导致远端 Peer 无法直连。
      if (this.lastTailnet === null) {
        try {
          this.lastTailnet =
            this.tailnetDetector !== undefined
              ? await this.tailnetDetector()
              : await detectTailnet({
                  env: this.toolsEnv,
                  timeoutMs: this.timeouts.tailnetTimeoutMs,
                })
        } catch (error) {
          this.logger.warn(`mesh tailnet detection failed: ${(error as Error).message}`)
        }
      }
      const requestedPort = this.meshOptions?.peerPort ?? DEFAULT_PEER_PORT
      const web = this.webController?.getConfig().config
      const material = await this.certManager!.ensureCert({
        ...(this.lastTailnet !== null
          ? { tailnetIp: this.lastTailnet.ip, tailnetName: this.lastTailnet.name }
          : {}),
        peerPort: requestedPort,
        ...(web !== undefined
          ? {
              webEnabled: web.enabled,
              webBind: web.bind,
              ...(web.port > 0 ? { webPort: web.port } : {}),
            }
          : {}),
      })
      if (material === null || this.stopping) return
      const directoryTailnetIp = this.certManager!.currentDirectory?.devices.find(
        d => d.deviceId === this.deviceId,
      )?.tailnetIp
      const tailnetBindIp = this.lastTailnet?.ip ?? directoryTailnetIp
      const hosts = this.meshOptions?.peerHosts
        ? [...this.meshOptions.peerHosts]
        : ['127.0.0.1', ...(tailnetBindIp !== undefined && tailnetBindIp !== '127.0.0.1' ? [tailnetBindIp] : [])]
      const server = new PeerServer({
        runtime: this.runtime,
        tls: material,
        isRevoked: id => this.certManager?.isRevoked(id) ?? false,
        getSummary: () => this.buildLocalSummary(),
        supportedFeatures: () => this.requestedFeatures(),
        logger: this.logger,
      })
      const listenRes = await server.listen(hosts, requestedPort)
      this.peerServer = server
      this.certManager!.startBackgroundTasks()
      // 立即同步一次最新签名目录，避免重启后长时间使用磁盘旧缓存。
      void this.certManager!.syncDirectory().catch(error => {
        this.logger.debug(`initial directory sync skipped: ${String(error)}`)
      })
      // 首次升级迁移：若本机尚未有 state/projects.json，一次性从 Hub 同步归属本设备的项目。
      if (this.localProjects !== null && !this.localProjects.existedOnDisk) {
        void this.certManager!.fetchHubProjects()
          .then(items => {
            if (items.length > 0) this.localProjects?.mergeFromRemote(items)
            this.localProjects?.markMigrated()
          })
          .catch(error => {
            this.logger.debug(`initial project migration skipped: ${String(error)}`)
          })
      }
      if (this.localWebService !== null) {
        await this.localWebService.startIfEnabled().catch(error => {
          this.logger.warn(`local web autostart failed: ${(error as Error).message}`)
        })
      }
      this.logger.info(
        `peer server listening on ${listenRes.bound.join(', ')}:${listenRes.port} (mTLS)`,
      )
    })().finally(() => {
      this.peerStartPromise = null
    })
    await this.peerStartPromise
    return this.peerPort
  }

  private async handleControlAction(
    action: 'peer.status' | 'web.status' | 'web.enable' | 'web.disable' | 'web.open',
    params: Record<string, unknown>,
  ): Promise<unknown> {
    if (action === 'peer.status') {
      return {
        deviceId: this.deviceId,
        peerPort: this.peerPort,
        activePeers: this.peerServer?.activeConnectionCount ?? 0,
        directoryEpoch: this.certManager?.currentDirectory?.epoch ?? 0,
        hasCert: this.certManager?.tlsMaterial !== null,
      }
    }
    if (this.webController === null) {
      return { enabled: false, supported: false }
    }
    if (action === 'web.status') return this.webController.getConfig()
    if (action === 'web.enable') {
      return this.webController.setConfig({
        enabled: true,
        ...(params.bind === 'loopback' || params.bind === 'tailnet' ? { bind: params.bind } : {}),
        ...(typeof params.port === 'number' ? { port: params.port } : {}),
      })
    }
    if (action === 'web.disable') {
      return this.webController.setConfig({ enabled: false })
    }
    if (action === 'web.open') {
      if (this.localWebService === null) {
        throw new Error('local web service is not enabled on this node')
      }
      return this.localWebService.issueOpenUrl()
    }
    throw new Error(`unsupported control action: ${action}`)
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.stopPromise = this.doStop()
    return this.stopPromise
  }

  private async doStop(): Promise<void> {
    this.stopping = true
    this.systemEngines?.stop()
    this.engineLogin.stopAll()
    this.authProbe?.stop()
    this.taskMonitor?.stop()
    await this.taskBridge?.stop().catch(error => {
      this.logger.warn(`task bridge stop failed: ${(error as Error).message}`)
    })
    this.transport.clearReconnectTimer()
    this.heartbeat.clear()
    this.tmuxProbe.clear()
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    this.transport.rejectPending('BROKER_DISCONNECTED', 'broker stopped')
    this.certManager?.close()
    await this.localWebService?.close().catch(() => undefined)
    this.subtaskPeerPool?.close()
    this.subtaskPeerPool = null
    await this.peerServer?.close().catch(() => undefined)
    this.peerServer = null
    await this.controlServer?.close().catch(() => undefined)
    this.controlServer = null
    await this.runtime.closeAllSessions().catch(() => undefined)
    await this.localUsage?.flush().catch(() => undefined)
    // 只断开 broker↔host 的 socket/回放；tmux 里的 agent-host 不随 broker 重启退出。
    await this.subtaskIpc?.stop().catch(error => {
      this.logger.warn(`subtask IPC stop failed: ${(error as Error).message}`)
    })
    await this.chat?.stop().catch(error => {
      this.logger.warn(`chat manager stop failed: ${(error as Error).message}`)
    })
    await this.usage?.stop().catch(error => {
      this.logger.warn(`usage reporter stop failed: ${(error as Error).message}`)
    })
    await this.fs.reset()

    // 等 exec 进程组真正退出（SIGTERM → 宽限 → SIGKILL），避免宿主提前退出留下子进程。
    const execDeadline = Date.now() + this.timeouts.execKillGraceMs + 500
    while (this.exec.activeCount() > 0 && Date.now() < execDeadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }

    await this.transport.closeGracefully()
  }

  private sendHello(ws: WebSocket): void {
    // 启动与每次重连都要按当时的安装状态重新检测工具。
    void collectBrokerHelloBody({
      negotiated: this.transport.negotiatedFeatures,
      version: this.version,
      hostname: this.hostname,
      os: this.os,
      arch: this.arch,
      home: this.home,
      toolsEnv: this.toolsEnv,
      toolsTimeoutMs: this.timeouts.toolsTimeoutMs,
      tailnetTimeoutMs: this.timeouts.tailnetTimeoutMs,
      ...(this.toolsDetector !== undefined ? { toolsDetector: this.toolsDetector } : {}),
      ...(this.tailnetDetector !== undefined ? { tailnetDetector: this.tailnetDetector } : {}),
      engines: this.engines,
      pendingUpdateReceipt: this.pendingUpdateReceipt,
      ...(this.peerPort > 0 ? { peerPort: this.peerPort } : {}),
      ...(this.webController !== null
        ? {
            webEnabled: this.webController.getConfig().config.enabled,
            webBind: this.webController.getConfig().config.bind,
            webPort: this.webController.getConfig().config.port,
          }
        : {}),
      logger: this.logger,
    })
      .then(body => {
        if (body.tailnet !== undefined && body.tailnet !== null) {
          this.lastTailnet = body.tailnet
          if (this.peerServer !== null && this.meshOptions?.peerHosts === undefined) {
            void this.peerServer.ensureHost(body.tailnet.ip)
          }
        }
        if (!this.transport.isCurrentSocket(ws) || !this.transport.connected) return
        void this.transport
          .request('hello', body)
          .then(response => {
            if (!this.transport.isCurrentSocket(ws) || !this.transport.connected) return
            this.onHelloAccepted(response)
          })
          .catch((error: unknown) => {
            if (!this.transport.isCurrentSocket(ws)) return
            this.onHelloRejected(error)
          })
      })
      .catch((error: unknown) => {
        this.logger.warn(`failed to build hello: ${(error as Error).message}`)
      })
  }

  private onHelloAccepted(response: BrokerResBody<'hello'>): void {
    this.connGen = response.connGen
    this.configRev = response.config.rev
    this.configParams = { ...response.config.params }
    this.applyConfig()
    this.transport.resetReconnectDelay()

    // gateway 接受 hello 即确认收到 update 回执；本地记下 txnId，重连/重启不再重复。
    const reported = this.pendingUpdateReceipt
    this.pendingUpdateReceipt = null
    if (reported !== null) {
      try {
        this.onUpdateReceiptReported?.(reported.txnId)
      } catch (error) {
        this.logger.warn(`onUpdateReceiptReported threw: ${(error as Error).message}`)
      }
      this.logger.info(`update receipt reported: ${reported.txnId}`)
    }

    this.logger.info(
      `hello accepted: connGen=${this.connGen} configRev=${this.configRev} version=${this.version}`,
    )
    this.heartbeat.reschedule()
    this.onReady?.({ connGen: this.connGen, configRev: this.configRev })
    this.transport.sendEvent('config.applied', { rev: this.configRev })
    if (this.engines !== null && this.hasFeature('engines.v1')) {
      this.transport.sendEvent('engines.status', {
        engines: projectEnginesForNegotiated(this.transport.negotiatedFeatures, this.engines.status()),
      })
    }
    if (this.usage !== null && this.hasFeature('usage.v1')) {
      void this.usage
        .backfillOnce()
        .then(() => this.usage?.flush())
        .catch(error => {
          this.logger.warn(`usage backfill/flush failed: ${(error as Error).message}`)
        })
    }
  }

  private onHelloRejected(error: unknown): void {
    const code = error instanceof BrokerRequestError ? error.code : null
    if (code === 'PROTOCOL_UNSUPPORTED' || code === 'UNAUTHORIZED') {
      // 第二阶段 launcher 依据此路径判定新版本不可用并回滚；这里只做长退避 + 记录。
      this.transport.markFatalHandshake(code)
      const message = error instanceof Error ? error.message : String(error)
      this.logger.error(`hello rejected: ${code}: ${message}`)
      if (this.onHandshakeRejected !== undefined) {
        try {
          this.onHandshakeRejected(protocolError(code, message))
        } catch (callbackError) {
          this.logger.warn(`onHandshakeRejected threw: ${(callbackError as Error).message}`)
        }
      }
    } else {
      this.logger.warn(`hello failed: ${(error as Error).message}`)
    }

    this.transport.closeSocket(1008, 'hello rejected')
  }

  private onConnectionClosed(): void {
    this.heartbeat.clear()
    // 断线时立即清理，优先级最高：exec 按进程组杀，pty 全部关闭，tmux session 保留。
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    // watch 属于连接生命周期；未提交的上传临时文件也一并清掉（重连后 uploadId 失效）。
    void this.fs.reset().catch(error => {
      this.logger.warn(`fs reset failed: ${(error as Error).message}`)
    })
  }

  private async handleRequest(frame: BrokerRequestFrame): Promise<void> {
    try {
      const body = await this.dispatch(frame)
      this.transport.sendResponse(frame.id, { ok: true, body })
    } catch (error) {
      this.logger.warn(`op ${frame.op} failed: ${(error as Error).message}`)
      this.transport.sendResponse(frame.id, { ok: false, error: toProtocolError(error) })
    }
  }

  private async dispatch(frame: BrokerRequestFrame): Promise<unknown> {
    if (
      frame.op === 'projects.list' ||
      frame.op === 'projects.add' ||
      frame.op === 'projects.remove' ||
      frame.op === 'usage.query' ||
      frame.op === 'node.webConfig.get' ||
      frame.op === 'node.webConfig.set'
    ) {
      if (!hasMeshV1(this.transport.negotiatedFeatures)) {
        throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', `${frame.op} requires mesh.v1`)
      }
      switch (frame.op) {
        case 'projects.list':
          return { projects: this.localProjects?.list() ?? [] }
        case 'projects.add': {
          if (this.localProjects === null) {
            throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
          }
          return { project: this.localProjects.add(frame.body.path).project }
        }
        case 'projects.remove': {
          if (this.localProjects === null) {
            throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
          }
          this.localProjects.remove(frame.body.path)
          return {}
        }
        case 'usage.query':
          return {
            records:
              this.localUsage === null ? [] : await this.localUsage.query(frame.body.sinceMs),
          }
        case 'node.webConfig.get': {
          if (this.webController === null) {
            throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
          }
          return this.webController.getConfig()
        }
        case 'node.webConfig.set': {
          if (this.webController === null) {
            throw new BrokerRequestError('UNSUPPORTED_BY_DEVICE', 'local web controller unavailable')
          }
          return this.webController.setConfig(frame.body)
        }
      }
    }

    return dispatchBrokerRequest(frame, {
      home: this.home,
      toolsEnv: this.toolsEnv,
      logger: this.logger,
      negotiated: this.transport.negotiatedFeatures,
      chatCapable: this.chatCapable,
      exec: this.exec,
      tmux: this.tmux,
      terminal: this.terminal,
      fs: this.fs,
      git: this.git,
      updater: this.updater,
      chat: this.chat,
      scm: this.scm,
      taskMonitor: this.taskMonitor,
      deliveryAutopilot: this.deliveryAutopilot,
      systemEngines: this.systemEngines,
      engineLogin: this.engineLogin,
      hasFeature: feature => this.hasFeature(feature),
      requireFeature: feature => this.requireFeature(feature),
      requireEngines: () => this.requireEngines(),
      requireAgentConfig: () => this.requireAgentConfig(),
      resolveCwd: cwd => resolveSessionCwd(cwd, this.home),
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
    if (params.heartbeatIntervalMs !== undefined) {
      this.heartbeat.setIntervalMs(params.heartbeatIntervalMs)
    }
    if (params.maxWsBufferedBytes !== undefined) {
      this.terminal.setMaxBufferedBytes(params.maxWsBufferedBytes)
    }
  }
}
