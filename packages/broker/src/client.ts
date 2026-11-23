import { arch as osArch, homedir as osHomedir, hostname as osHostname, platform as osPlatform } from 'node:os'

import {
  FEATURE_HEADER,
  MAX_TEXT_FRAME_BYTES,
  decodeTerminalFrame,
  formatFeatureHeader,
  frameIdSchema,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  projectEnginesForNegotiated,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerFrame,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerRequestFrame,
  type BrokerResBody,
  type DeviceTools,
  type ErrorCode,
  type FrameId,
  type ProtocolError,
  type TailnetInfo,
} from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

import type { AgentConfigManager } from './agentConfig/index.js'
import type { AgentRuntimeProvider } from './chat/contracts.js'
import type { ChatManager } from './chat/manager.js'
import type { EngineManager } from './engines/index.js'
import type { SystemEngineProbe } from './engines/system.js'
import type { Credentials } from './enroll.js'
import type { ExecManager } from './exec.js'
import type { FsManager } from './fs.js'
import type { GitManager } from './git/runner.js'
import { silentLogger, type Logger } from './log.js'
import { createBrokerServices } from './rpc/clientServices.js'
import {
  DEFAULT_CHAT_SUPPORTED,
  DEFAULT_TIMEOUTS,
  pendingKey,
  rawToBuffer,
  resolveSessionCwd,
  type BrokerClientOptions,
  type BrokerClientState,
  type ClientTimeouts,
  type ConfigParams,
  type PendingRequest,
  type ReadyInfo,
} from './rpc/clientTypes.js'
import { HeartbeatController, collectBrokerHelloBody } from './rpc/helloAndHeartbeat.js'
import {
  BrokerRequestError,
  dispatchBrokerRequest,
  toProtocolError,
} from './rpc/router.js'
import { TmuxProbe } from './rpc/tmuxProbe.js'
import type { TerminalManager } from './terminal.js'
import type { TmuxManager } from './tmux.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import type { Updater } from './updater.js'
import { brokerUrl } from './url.js'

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
 * 分发 gateway 请求到 exec / tmux / terminal 模块。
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
  private readonly chat: ChatManager | null
  private readonly chatSupported: boolean
  private readonly tmuxProbe: TmuxProbe
  private readonly heartbeat: HeartbeatController
  private pendingUpdateReceipt: PendingUpdateReceipt | null

  /** 当前连接协商到的特性；断线清空，重连重新协商。 */
  private negotiated: BrokerFeature[] = []

  private ws: WebSocket | null = null
  private isOpen = false
  private started = false
  private stopping = false
  private stopPromise: Promise<void> | null = null
  private reconnectTimer: NodeJS.Timeout | null = null
  private reconnectDelay: number
  private fatalHandshakeCode: ErrorCode | null = null

  private readonly pending = new Map<string, PendingRequest>()
  private nextRequestId = 0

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

    this.reconnectDelay = this.timeouts.reconnectMinMs

    const services = createBrokerServices({
      options,
      credentials: this.credentials,
      gatewayUrl: this.gatewayUrl,
      timeouts: this.timeouts,
      version: this.version,
      os: this.os,
      arch: this.arch,
      home: this.home,
      root: this.root,
      tmuxManaged: this.tmuxManaged,
      ca: this.ca,
      toolsEnv: this.toolsEnv,
      maxWsBufferedBytes: this.timeouts.maxWsBufferedBytes,
      logger: this.logger,
      random: this.random,
      ...(this.onChatsChanged !== undefined ? { onChatsChanged: this.onChatsChanged } : {}),
      scheduleTmuxProbe: () => this.tmuxProbe.schedule(),
      hasFeature: feature => this.hasFeature(feature),
      getNegotiated: () => this.negotiated,
      getWsBufferedAmount: () => this.ws?.bufferedAmount ?? 0,
      sendBinary: frame => this.sendBinary(frame),
      sendEvent: (op, body) => this.sendEvent(op, body),
      request: (op, body) => this.request(op, body),
    })
    this.tmux = services.tmux
    this.exec = services.exec
    this.terminal = services.terminal
    this.fs = services.fs
    this.git = services.git
    this.updater = services.updater
    this.engines = services.engines
    this.systemEngines = services.systemEngines
    this.agentConfig = services.agentConfig
    this.chat = services.chat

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
      isOpen: () => this.isOpen,
      isStopping: () => this.stopping,
      getNegotiated: () => this.negotiated,
      engines: this.engines,
      logger: this.logger,
      sendHeartbeat: body => this.request('heartbeat', body),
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
    return [...this.negotiated]
  }

  get state(): BrokerClientState {
    return {
      connected: this.isOpen,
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

  private hasFeature(feature: BrokerFeature): boolean {
    return this.negotiated.includes(feature)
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
    if (this.agentConfig !== null) features.push('agentConfig.v1', 'agentConfig.v2')
    if (this.engines !== null) features.push('engines.v1', 'engines.v2')
    if (this.chatSupported && this.chat !== null) {
      features.push('chat.v2', 'chat.v3', 'chat.images.v1')
    }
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
    // A1：启动时探测系统引擎，之后每 10 分钟重探（变化经 engines.status 上报）。
    this.systemEngines?.start()
    void this.chat?.start().catch(error => {
      this.logger.warn(`chat manager start failed: ${(error as Error).message}`)
    })
    if (this.tmuxManaged) void this.tmuxProbe.probe()
    this.connect()
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.stopPromise = this.doStop()
    return this.stopPromise
  }

  private async doStop(): Promise<void> {
    this.stopping = true
    this.systemEngines?.stop()
    this.clearReconnectTimer()
    this.heartbeat.clear()
    this.tmuxProbe.clear()
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    this.rejectPending('BROKER_DISCONNECTED', 'broker stopped')
    // 只断开 broker↔host 的 socket/回放；tmux 里的 agent-host 不随 broker 重启退出。
    await this.chat?.stop().catch(error => {
      this.logger.warn(`chat manager stop failed: ${(error as Error).message}`)
    })
    await this.fs.reset()

    // 等 exec 进程组真正退出（SIGTERM → 宽限 → SIGKILL），避免宿主提前退出留下子进程。
    const execDeadline = Date.now() + this.timeouts.execKillGraceMs + 500
    while (this.exec.activeCount() > 0 && Date.now() < execDeadline) {
      await new Promise<void>(resolve => setTimeout(resolve, 20))
    }

    const ws = this.ws
    if (ws === null) return

    await new Promise<void>(resolve => {
      let settled = false
      const finish = (): void => {
        if (settled) return
        settled = true
        resolve()
      }
      ws.once('close', finish)
      try {
        if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
          ws.close(1000, 'broker stopping')
        } else {
          finish()
        }
      } catch {
        finish()
      }
      const timer = setTimeout(() => {
        try {
          ws.terminate()
        } catch {
          // 已经断开。
        }
        finish()
      }, 1_000)
      timer.unref()
    })
  }

  private connect(): void {
    if (this.stopping) return

    const requested = this.requestedFeatures()
    this.negotiated = []
    let ws: WebSocket
    let url: string
    try {
      url = brokerUrl(this.gatewayUrl)
      ws = new WebSocket(url, {
        headers: {
          Authorization: `Bearer ${this.deviceId}.${this.credentials.deviceSecret}`,
          ...(requested.length > 0 ? { [FEATURE_HEADER]: formatFeatureHeader(requested) } : {}),
        },
        perMessageDeflate: false,
        maxPayload: MAX_TEXT_FRAME_BYTES,
        ...(url.startsWith('wss:')
          ? {
              rejectUnauthorized: true,
              ...(this.ca !== null ? { ca: this.ca } : {}),
            }
          : {}),
      })
    } catch (error) {
      this.logger.error(`failed to create websocket: ${(error as Error).message}`)
      this.scheduleReconnect(this.nextReconnectDelay())
      return
    }

    this.ws = ws
    this.isOpen = false

    // 101 响应头里带回双方交集；协商结果绑定当前连接，不支持该头即为空（旧 gateway）。
    ws.on('upgrade', (response: import('node:http').IncomingMessage) => {
      if (this.ws !== ws) return
      const raw = response.headers[FEATURE_HEADER]
      const value = Array.isArray(raw) ? raw.join(',') : raw
      this.negotiated = parseFeatureHeader(value ?? null)
      if (this.negotiated.length > 0) {
        this.logger.debug(`feature negotiation: ${this.negotiated.join(',')}`)
      }
    })

    ws.on('open', () => {
      if (this.ws !== ws) return
      this.isOpen = true
      this.logger.debug('websocket open')
      this.sendHello(ws)
    })

    ws.on('message', (data: RawData, isBinary: boolean) => {
      if (this.ws !== ws) return
      this.handleMessage(data, isBinary)
    })

    ws.on('error', (error: Error) => {
      if (this.ws !== ws) return
      this.logger.warn(`websocket error: ${error.message}`)
    })

    ws.on('close', (code: number, reason: Buffer) => {
      if (this.ws !== ws) return
      this.ws = null
      this.onConnectionClosed(code, reason.toString())
    })
  }

  private sendHello(ws: WebSocket): void {
    // 启动与每次重连都要按当时的安装状态重新检测工具。
    void collectBrokerHelloBody({
      negotiated: this.negotiated,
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
      logger: this.logger,
    })
      .then(body => {
        if (this.ws !== ws || !this.isOpen) return
        void this.request('hello', body)
          .then(response => {
            if (this.ws !== ws || !this.isOpen) return
            this.onHelloAccepted(response)
          })
          .catch((error: unknown) => {
            if (this.ws !== ws) return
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
    this.reconnectDelay = this.timeouts.reconnectMinMs
    this.fatalHandshakeCode = null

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
    this.sendEvent('config.applied', { rev: this.configRev })
    if (this.engines !== null && this.hasFeature('engines.v1')) {
      this.sendEvent('engines.status', {
        engines: projectEnginesForNegotiated(this.negotiated, this.engines.status()),
      })
    }
  }

  private onHelloRejected(error: unknown): void {
    const code = error instanceof BrokerRequestError ? error.code : null
    if (code === 'PROTOCOL_UNSUPPORTED' || code === 'UNAUTHORIZED') {
      // 第二阶段 launcher 依据此路径判定新版本不可用并回滚；这里只做长退避 + 记录。
      this.fatalHandshakeCode = code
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

    const ws = this.ws
    if (ws !== null) {
      try {
        ws.close(1008, 'hello rejected')
      } catch {
        // close 失败时等待底层 socket 自行断开。
      }
    }
  }

  private onConnectionClosed(code: number, reason: string): void {
    this.isOpen = false
    this.negotiated = []
    this.heartbeat.clear()
    this.rejectPending(
      'BROKER_DISCONNECTED',
      `connection closed (${code}${reason.length > 0 ? `: ${reason}` : ''})`,
    )

    // 断线时立即清理，优先级最高：exec 按进程组杀，pty 全部关闭，tmux session 保留。
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    // watch 属于连接生命周期；未提交的上传临时文件也一并清掉（重连后 uploadId 失效）。
    void this.fs.reset().catch(error => {
      this.logger.warn(`fs reset failed: ${(error as Error).message}`)
    })

    if (this.stopping) return

    const fatal = this.fatalHandshakeCode
    this.fatalHandshakeCode = null

    if (fatal !== null) {
      const base = this.reconnectDelay
      this.reconnectDelay = Math.min(
        this.timeouts.reconnectMaxMs,
        Math.max(base * 2, this.timeouts.handshakeFatalBackoffMs),
      )
      // 协议/鉴权被拒属于不可自愈错误：使用独立的更长退避，不被普通重连上限压回。
      const delay = Math.max(this.timeouts.handshakeFatalBackoffMs, base)
      this.logger.warn(`reconnect after ${fatal} in ${delay}ms`)
      this.scheduleReconnect(delay)
      return
    }

    this.scheduleReconnect(this.nextReconnectDelay())
  }

  private nextReconnectDelay(): number {
    const base = Math.max(this.timeouts.reconnectMinMs, this.reconnectDelay)
    const jitter = 0.8 + this.random() * 0.4
    const delay = Math.min(
      this.timeouts.reconnectMaxMs,
      Math.max(this.timeouts.reconnectMinMs, Math.round(base * jitter)),
    )
    this.reconnectDelay = Math.min(this.timeouts.reconnectMaxMs, base * 2)
    return delay
  }

  private scheduleReconnect(delay: number): void {
    if (this.stopping) return
    this.clearReconnectTimer()
    this.logger.info(`reconnecting in ${delay}ms`)
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer)
      this.reconnectTimer = null
    }
  }

  private handleMessage(data: RawData, isBinary: boolean): void {
    if (isBinary) {
      const decoded = decodeTerminalFrame(rawToBuffer(data))
      if (!decoded.ok) {
        this.logger.warn(`invalid terminal frame: ${decoded.error.message}`)
        return
      }
      if (!this.terminal.write(decoded.channelId, decoded.payload)) {
        this.logger.debug(`terminal input for unknown channel: ${decoded.channelId}`)
      }
      return
    }

    const text = rawToBuffer(data).toString('utf8')
    const parsed = parseBrokerFrame(text)
    if (!parsed.ok) {
      this.replyBadRequest(text, parsed.error)
      return
    }

    const frame = parsed.frame
    if (frame.t === 'res') {
      this.handleResponse(text, frame)
      return
    }
    if (frame.t === 'req') {
      void this.handleRequest(frame)
      return
    }
    this.logger.debug(`unexpected evt from gateway: ${frame.op}`)
  }

  private handleResponse(text: string, frame: BrokerFrame): void {
    if (frame.t !== 'res') return
    const key = pendingKey(frame.id)
    const pending = this.pending.get(key)
    if (pending === undefined) {
      this.logger.debug(`response for unknown request id: ${String(frame.id)}`)
      return
    }
    this.pending.delete(key)
    clearTimeout(pending.timer)

    const validated = parseBrokerResponse(pending.op, text)
    if (!validated.ok) {
      pending.reject(new BrokerRequestError('BAD_REQUEST', validated.error.message))
      return
    }
    if (!validated.frame.ok) {
      pending.reject(
        new BrokerRequestError(validated.frame.error.code, validated.frame.error.message),
      )
      return
    }
    pending.resolve(validated.frame.body)
  }

  private replyBadRequest(text: string, error: ProtocolError): void {
    let raw: unknown
    try {
      raw = JSON.parse(text) as unknown
    } catch {
      this.logger.warn(`invalid frame (not JSON): ${error.message}`)
      return
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      this.logger.warn(`invalid frame: ${error.message}`)
      return
    }
    const record = raw as Record<string, unknown>
    if (record.t !== 'req') {
      this.logger.warn(`invalid frame: ${error.message}`)
      return
    }
    const id = frameIdSchema.safeParse(record.id)
    if (!id.success) {
      this.logger.warn(`invalid request frame without usable id: ${error.message}`)
      return
    }
    this.sendResponse(id.data, { ok: false, error: protocolError('BAD_REQUEST', error.message) })
  }

  private async handleRequest(frame: BrokerRequestFrame): Promise<void> {
    try {
      const body = await this.dispatch(frame)
      this.sendResponse(frame.id, { ok: true, body })
    } catch (error) {
      this.logger.warn(`op ${frame.op} failed: ${(error as Error).message}`)
      this.sendResponse(frame.id, { ok: false, error: toProtocolError(error) })
    }
  }

  private async dispatch(frame: BrokerRequestFrame): Promise<unknown> {
    return dispatchBrokerRequest(frame, {
      home: this.home,
      logger: this.logger,
      negotiated: this.negotiated,
      chatCapable: this.chatCapable,
      exec: this.exec,
      tmux: this.tmux,
      terminal: this.terminal,
      fs: this.fs,
      git: this.git,
      updater: this.updater,
      chat: this.chat,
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
        this.sendEvent('config.applied', { rev })
      },
      sendEvent: (op, body) => this.sendEvent(op, body),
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

  private request<K extends BrokerReqOp>(
    op: K,
    body: BrokerReqBody<K>,
    timeoutMs = this.timeouts.requestTimeoutMs,
  ): Promise<BrokerResBody<K>> {
    return new Promise<BrokerResBody<K>>((resolve, reject) => {
      if (!this.isOpen || this.ws === null) {
        reject(new BrokerRequestError('BROKER_DISCONNECTED', 'not connected'))
        return
      }
      const id = `b${++this.nextRequestId}`
      const key = pendingKey(id)
      const timer = setTimeout(() => {
        if (this.pending.delete(key)) {
          reject(new BrokerRequestError('TIMEOUT', `${op} timed out after ${timeoutMs}ms`))
        }
      }, timeoutMs)
      this.pending.set(key, {
        op,
        resolve: resolve as (responseBody: unknown) => void,
        reject,
        timer,
      })
      try {
        this.ws.send(JSON.stringify({ t: 'req', id, op, body }))
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(key)
        reject(new BrokerRequestError('BROKER_DISCONNECTED', (error as Error).message))
      }
    })
  }

  private rejectPending(code: ErrorCode, message: string): void {
    for (const pending of this.pending.values()) {
      clearTimeout(pending.timer)
      pending.reject(new BrokerRequestError(code, message))
    }
    this.pending.clear()
  }

  private sendResponse(
    id: FrameId,
    result: { ok: true; body: unknown } | { ok: false; error: ProtocolError },
  ): void {
    if (!this.isOpen || this.ws === null) return
    const frame = result.ok
      ? { t: 'res', id, ok: true, body: result.body }
      : { t: 'res', id, ok: false, error: result.error }
    try {
      this.ws.send(JSON.stringify(frame))
    } catch (error) {
      this.logger.warn(`failed to send response: ${(error as Error).message}`)
    }
  }

  private sendEvent<K extends BrokerEvtOp>(op: K, body: BrokerEvtBody<K>): boolean {
    if (!this.isOpen || this.ws === null) return false
    try {
      this.ws.send(JSON.stringify({ t: 'evt', op, body }))
      return true
    } catch (error) {
      this.logger.warn(`failed to send ${op}: ${(error as Error).message}`)
      return false
    }
  }

  private sendBinary(frame: Uint8Array): void {
    if (!this.isOpen || this.ws === null) return
    try {
      this.ws.send(frame)
    } catch (error) {
      this.logger.warn(`failed to send terminal frame: ${(error as Error).message}`)
    }
  }
}
