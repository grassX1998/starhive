import { statSync } from 'node:fs'
import { arch as osArch, homedir as osHomedir, hostname as osHostname, platform as osPlatform } from 'node:os'
import { join } from 'node:path'

import {
  FEATURE_HEADER,
  MAX_TEXT_FRAME_BYTES,
  MAX_WS_BUFFERED_BYTES,
  PROTOCOL_VERSION,
  buildBrokerHeartbeatBody,
  buildBrokerHelloBody,
  decodeTerminalFrame,
  downgradeChatEventImages,
  formatFeatureHeader,
  frameIdSchema,
  hasEnginesV2,
  normalizePlatform,
  parseBrokerFrame,
  parseBrokerResponse,
  parseFeatureHeader,
  projectChatFrameToV2,
  projectEffectiveAgentConfigWithoutModels,
  projectEffectiveAgentConfigWithoutSystemEngines,
  projectEnginesForNegotiated,
  projectSessionsWithoutSystemEngines,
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

import { createAgentConfigManager, AgentConfigError } from './agentConfig/index.js'
import type { AgentConfigManager } from './agentConfig/index.js'
import type { AgentRuntimeProvider } from './chat/contracts.js'
import { ChatOpError } from './chat/errors.js'
import { createTmuxAgentHostLauncher, type AgentHostLauncher } from './chat/launcher.js'
import { createChatManager, type ChatManager } from './chat/manager.js'
import { createEngineManager, EngineError } from './engines/index.js'
import { createSystemEngineProbe, type SystemEngineProbe } from './engines/system.js'
import type { EngineManager } from './engines/index.js'

import type { Credentials } from './enroll.js'
import { createExecManager, type ExecManager } from './exec.js'
import { FsError, createFsManager, type FsManager } from './fs.js'
import { GitError, createGitManager, type GitManager } from './git/runner.js'
import { silentLogger, type Logger } from './log.js'
import { collectMetrics } from './metrics.js'
import { isInternalSessionName } from './tmux.js'
import {
  TerminalChannelBusyError,
  TerminalSessionGoneError,
  createTerminalManager,
  type TerminalManager,
} from './terminal.js'
import {
  TmuxServerUnavailableError,
  TmuxSessionExitedError,
  TmuxSessionNotFoundError,
  createTmuxManager,
  type TmuxCommands,
  type TmuxManager,
} from './tmux.js'
import { detectTools } from './tools.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import {
  UpdateInProgressError,
  UpdateInvalidError,
  createUpdater,
  type Updater,
  type UpdaterTimeouts,
} from './updater.js'
import { brokerUrl } from './url.js'
import { detectTailnet } from './tailnet.js'

/** 所有时限与容量阈值，测试可注入短值。 */
export interface ClientTimeouts {
  reconnectMinMs: number
  reconnectMaxMs: number
  handshakeFatalBackoffMs: number
  requestTimeoutMs: number
  heartbeatIntervalMs: number
  onlineTimeoutMs: number
  execKillGraceMs: number
  execDefaultTimeoutMs: number
  maxExecOutputBytes: number
  maxWsBufferedBytes: number
  ptyBackpressurePollMs: number
  /** 托管 tmux server 探测退避：1s 起，封顶 30s。 */
  tmuxProbeMinMs: number
  tmuxProbeMaxMs: number
  /** hello.tools 单个 `command -v` 检测超时。 */
  toolsTimeoutMs: number
  /** hello.tailnet 探测超时（tailscale status --json）。 */
  tailnetTimeoutMs: number
}

export const DEFAULT_TIMEOUTS: ClientTimeouts = {
  reconnectMinMs: 500,
  reconnectMaxMs: 30_000,
  handshakeFatalBackoffMs: 30_000,
  requestTimeoutMs: 10_000,
  heartbeatIntervalMs: 5_000,
  onlineTimeoutMs: 15_000,
  execKillGraceMs: 2_000,
  execDefaultTimeoutMs: 0,
  maxExecOutputBytes: 4 * 1024 * 1024,
  maxWsBufferedBytes: MAX_WS_BUFFERED_BYTES,
  ptyBackpressurePollMs: 50,
  tmuxProbeMinMs: 1_000,
  tmuxProbeMaxMs: 30_000,
  toolsTimeoutMs: 3_000,
  tailnetTimeoutMs: 2_000,
}

/**
 * broker↔gateway 未协商 chat.v3 时，把 chat.event body 投影成 v2 合法帧。
 * 投影是纯函数：不改日志、不改共享广播对象；subscriptionId / seq 原样保留。
 */
function projectChatEventBodyToV2(
  body: BrokerEvtBody<'chat.event'>,
): BrokerEvtBody<'chat.event'> {
  const projected = projectChatFrameToV2({
    seq: body.seq,
    event: body.event,
    ...(body.subscriptionId !== undefined ? { subscriptionId: body.subscriptionId } : {}),
  })
  return {
    chatId: body.chatId,
    seq: projected.seq,
    event: projected.event,
    ...(projected.subscriptionId !== undefined ? { subscriptionId: projected.subscriptionId } : {}),
  }
}

export interface ReadyInfo {
  connGen: number
  configRev: number
}

/** Phase C 对话能力注入点（引擎运行时由 W3/配置车道实现，测试注入假实现）。 */
export interface BrokerChatOptions {
  runtimeProvider?: AgentRuntimeProvider
  launcher?: AgentHostLauncher
  /** 覆盖 main.mjs 路径（默认 `<root>/current/main.mjs`）。 */
  agentHostEntry?: string
  nodePath?: string
}

/**
 * 真实三引擎适配器已就绪，默认开启 chat.v2 协商（可由 `createBroker({chatSupported})` 覆盖）。
 * 只有为 true 时升级握手才请求 `chat.v2`。
 */
export const DEFAULT_CHAT_SUPPORTED = true

export interface BrokerClientOptions {
  credentials: Credentials
  gatewayUrl: string
  tmuxSocket: string
  /** broker root；提供时启用升级（事务/trust/下载目录都在 root 下）。 */
  root?: string
  commands?: TmuxCommands
  /** 托管模式：tmux 命令加 -N，server 由 systemd 管理。 */
  tmuxManaged?: boolean
  /** 钉扎的 gateway CA PEM（wss 与 https 请求严格校验）。 */
  ca?: string
  /** 工具探测所用环境（默认 process.env）；测试可注入临时 PATH。 */
  toolsEnv?: NodeJS.ProcessEnv
  /** 直接注入工具探测结果（测试/嵌入式使用），跳过登录 shell 检测。 */
  toolsDetector?: () => Promise<DeviceTools>
  /** 直接注入 tailnet 身份探测（测试/嵌入式使用）。 */
  tailnetDetector?: () => Promise<TailnetInfo | null>
  /**
   * 系统引擎（agy）探测（A1/A2）。缺省按 `toolsEnv` 用登录 shell 探测；注入了
   * `toolsDetector`（测试/嵌入式）时缺省不探测（agy 保持 missing），可显式注入。
   */
  systemEngines?: SystemEngineProbe | null
  timeouts?: Partial<ClientTimeouts>
  updaterTimeouts?: Partial<UpdaterTimeouts>
  version: string
  hostname?: string
  os?: string
  arch?: string
  /** 设备用户 home；默认 os.homedir()，供 hello 上报与 `~` 展开（测试可注入）。 */
  home?: string
  logger?: Logger
  /** 启动时读取的 hello.update 回执；hello 被接受后视为 gateway 已确认。 */
  pendingUpdateReceipt?: PendingUpdateReceipt
  /** hello 被接受、回执已上报后调用（用于本地记录 txnId，避免重复上报）。 */
  onUpdateReceiptReported?: (txnId: string) => void
  /** 测试注入：升级完成后的退出函数，默认 process.exit。 */
  updaterExit?: (code: number) => void
  /** hello 被网关接受后触发（每次连接成功都会触发）。 */
  onReady?: (info: ReadyInfo) => void
  /** 对话列表变化（新建/关闭/模式或标题变化）；gateway 车道据此发 chats.changed。 */
  onChatsChanged?: () => void
  /** Phase C 对话能力（缺省时使用本 broker 的 agentConfig 作为运行时 provider）。 */
  chat?: BrokerChatOptions
  /** hello 以 PROTOCOL_UNSUPPORTED/UNAUTHORIZED 被拒时触发；用于第二阶段 launcher 判定回滚。 */
  onHandshakeRejected?: (error: ProtocolError) => void
  /** 本 broker 是否具备 chat 能力（agent-host 一旦落地即具备）；默认 false，
   * 只有为 true 时升级握手才请求 `chat.v2`。
   */
  chatSupported?: boolean
  /** 测试/嵌入式：注入引擎安装器（默认按 root 创建）。 */
  engines?: EngineManager
  random?: () => number
}

export interface BrokerClientState {
  connected: boolean
  connGen: number
  configRev: number
  configParams: ConfigParams
  activeExecs: number
  activeTerminals: number[]
}

type ConfigParams = BrokerResBody<'hello'>['config']['params']

interface PendingRequest {
  op: BrokerReqOp
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export class BrokerRequestError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'BrokerRequestError'
    this.code = code
  }
}

/** W2 缺省运行时：真实引擎运行时由 W3/配置车道注入；未注入时 host 报 auth/unsupported。 */
const unavailableRuntimeProvider: AgentRuntimeProvider = {
  async resolve() {
    return {
      unavailable: { reason: 'not-installed', message: '引擎尚未安装或未配置' },
    }
  },
}

function pendingKey(id: FrameId): string {
  return `${typeof id}:${String(id)}`
}

function rawToBuffer(data: RawData): Buffer {
  if (Array.isArray(data)) return Buffer.concat(data)
  if (data instanceof ArrayBuffer) return Buffer.from(data)
  return Buffer.from(data.buffer, data.byteOffset, data.byteLength)
}

function toProtocolError(error: unknown): ProtocolError {
  if (error instanceof BrokerRequestError) return protocolError(error.code, error.message)
  if (error instanceof ChatOpError) return protocolError(error.code, error.message)
  if (error instanceof EngineError) return protocolError(error.code, error.message)
  if (error instanceof AgentConfigError) return protocolError(error.code, error.message)
  if (error instanceof FsError) return protocolError(error.code, error.message)
  if (error instanceof GitError) return protocolError(error.code, error.message)
  if (error instanceof TmuxSessionNotFoundError) return protocolError('NOT_FOUND', error.message)
  if (error instanceof TmuxServerUnavailableError) return protocolError('BAD_REQUEST', error.message)
  if (error instanceof TmuxSessionExitedError) return protocolError('BAD_REQUEST', error.message)
  if (error instanceof TerminalSessionGoneError) return protocolError('NOT_FOUND', error.message)
  if (error instanceof TerminalChannelBusyError) return protocolError('CONFLICT', error.message)
  if (error instanceof Error) return protocolError('INTERNAL', error.message)
  return protocolError('INTERNAL', String(error))
}

/** `~` / `~/...` 展开为设备 home；`~user` 不做展开。 */
export function expandHomeCwd(cwd: string, home: string): string {
  if (cwd === '~') return home
  if (cwd.startsWith('~/')) return join(home, cwd.slice(2))
  return cwd
}

/** session.create 的工作目录：展开 `~` 并校验目录存在，错误信息面向人。 */
export function resolveSessionCwd(cwd: string, home: string): string {
  const expanded = expandHomeCwd(cwd, home)
  let stats
  try {
    stats = statSync(expanded)
  } catch {
    throw new BrokerRequestError('BAD_REQUEST', `目录不存在：${expanded}`)
  }
  if (!stats.isDirectory()) {
    throw new BrokerRequestError('BAD_REQUEST', `不是目录：${expanded}`)
  }
  return expanded
}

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

  private heartbeatTimer: NodeJS.Timeout | null = null
  private heartbeatInFlight = false
  private heartbeatIntervalMs: number
  private onlineTimeoutMs: number
  private maxWsBufferedBytes: number
  private configParams: ConfigParams = {}
  private configRev = 0
  private connGen = 0

  private tmuxProbeTimer: NodeJS.Timeout | null = null
  private tmuxProbeDelayMs: number
  private tmuxUnavailableWarned = false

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
    this.heartbeatIntervalMs = this.timeouts.heartbeatIntervalMs
    this.onlineTimeoutMs = this.timeouts.onlineTimeoutMs
    this.maxWsBufferedBytes = this.timeouts.maxWsBufferedBytes
    this.tmuxProbeDelayMs = this.timeouts.tmuxProbeMinMs

    this.tmux = createTmuxManager({
      socket: options.tmuxSocket,
      ...(options.commands !== undefined ? { commands: options.commands } : {}),
      ...(this.tmuxManaged
        ? {
            managed: true,
            onServerUnavailable: () => this.scheduleTmuxProbe(),
          }
        : {}),
      logger: this.logger,
    })
    this.exec = createExecManager({
      send: {
        output: body => this.sendEvent('exec.output', body),
        exit: body => this.sendEvent('exec.exit', body),
      },
      maxOutputBytes: this.timeouts.maxExecOutputBytes,
      killGraceMs: this.timeouts.execKillGraceMs,
      defaultTimeoutMs: this.timeouts.execDefaultTimeoutMs,
      logger: this.logger,
    })
    this.terminal = createTerminalManager({
      tmux: this.tmux,
      sink: {
        sendBinary: frame => this.sendBinary(frame),
        sendClosed: body => this.sendEvent('term.closed', body),
        bufferedAmount: () => this.ws?.bufferedAmount ?? 0,
      },
      maxBufferedBytes: this.maxWsBufferedBytes,
      pollIntervalMs: this.timeouts.ptyBackpressurePollMs,
      logger: this.logger,
    })
    this.fs = createFsManager({
      home: this.home,
      send: body => {
        this.sendEvent('fs.changed', body)
      },
      logger: this.logger,
    })
    this.git = createGitManager({
      env: this.toolsEnv,
      home: this.home,
      logger: this.logger,
    })
    const platform = normalizePlatform(this.os, this.arch)
    this.updater =
      this.root === null
        ? null
        : createUpdater({
            root: this.root,
            gatewayUrl: this.gatewayUrl,
            credentials: this.credentials,
            ...(platform !== undefined ? { platform } : {}),
            ...(this.ca !== null ? { ca: this.ca } : {}),
            send: {
              progress: body => this.sendEvent('update.progress', body),
              failed: body => this.sendEvent('update.failed', body),
            },
            exec: this.exec,
            terminal: this.terminal,
            ...(options.updaterTimeouts !== undefined
              ? { timeouts: options.updaterTimeouts }
              : {}),
            ...(options.updaterExit !== undefined ? { exit: options.updaterExit } : {}),
            logger: this.logger,
          })

    const root = this.root
    this.engines =
      options.engines ?? (root === null ? null : createEngineManager({ root, logger: this.logger }))
    const engines = this.engines
    this.systemEngines =
      engines === null
        ? null
        : options.systemEngines !== undefined
          ? options.systemEngines
          : options.toolsDetector !== undefined
            ? null
            : createSystemEngineProbe({
                env: this.toolsEnv,
                logger: this.logger,
                onStatus: (engine, status) => engines.setSystemStatus(engine, status),
              })
    this.agentConfig =
      root === null || this.engines === null
        ? null
        : createAgentConfigManager({
            root,
            home: this.home,
            engines: this.engines,
            ...(this.systemEngines !== null ? { system: this.systemEngines } : {}),
            requestBlob: (sha256, offset, length) =>
              this.request('agentConfig.blobGet', { sha256, offset, length }),
            logger: this.logger,
          })
    this.engines?.onChange(map => {
      if (this.hasFeature('engines.v1')) {
        // A4：未协商 engines.v2 的 gateway 不认识系统引擎 agy。
        this.sendEvent('engines.status', { engines: projectEnginesForNegotiated(this.negotiated, map) })
      }
    })
    this.chat =
      this.root === null
        ? null
        : createChatManager({
            root: this.root,
            home: this.home,
            runtimeProvider:
              options.chat?.runtimeProvider ?? this.agentConfig ?? unavailableRuntimeProvider,
            launcher:
              options.chat?.launcher ??
              createTmuxAgentHostLauncher({
                tmux: this.tmux,
                ...(options.chat?.agentHostEntry !== undefined
                  ? { entryPath: options.chat.agentHostEntry }
                  : {}),
                ...(options.chat?.nodePath !== undefined
                  ? { nodePath: options.chat.nodePath }
                  : {}),
                logger: this.logger,
              }),
            sink: {
              // broker 按本次 broker↔gateway 连接协商结果投影：未协商 chat.v3 时
              // 每个 chat.event 都投影成 v2 合法帧（含回放帧与 snapshot）。
              // 旧 gateway 未协商 chat.images.v1 时再把图片附件降级为 file。
              sendEvent: body => {
                const projected = this.hasFeature('chat.v3')
                  ? body
                  : projectChatEventBodyToV2(body)
                return this.sendEvent(
                  'chat.event',
                  this.hasFeature('chat.images.v1')
                    ? projected
                    : { ...projected, event: downgradeChatEventImages(projected.event) },
                )
              },
              ...(this.onChatsChanged !== undefined
                ? { onChatsChanged: this.onChatsChanged }
                : {}),
            },
            // A4：gateway 未协商 engines.v2 时过滤/拒绝系统引擎（agy）对话。
            systemEnginesAllowed: () => hasEnginesV2(this.negotiated),
            ...(options.chat?.launcher === undefined && options.chat?.agentHostEntry === undefined
              ? { brokerVersion: this.version }
              : {}),
            logger: this.logger,
            random: this.random,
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
    if (this.tmuxManaged) void this.probeTmuxServer()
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
    this.clearHeartbeatTimer()
    this.clearTmuxProbeTimer()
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
    void this.buildHelloBody()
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

  private async buildHelloBody(): Promise<BrokerReqBody<'hello'>> {
    // 首次 hello 前扫描已安装引擎版本；之后安装状态由安装器维护。
    await this.engines?.scan()

    let tools: DeviceTools
    try {
      tools =
        this.toolsDetector !== undefined
          ? await this.toolsDetector()
          : await detectTools({
              env: this.toolsEnv,
              timeoutMs: this.timeouts.toolsTimeoutMs,
            })
    } catch (error) {
      this.logger.warn(`tool detection failed: ${(error as Error).message}`)
      tools = { codex: false, claude: false, opencode: false, agy: false }
    }

    let tailnet: TailnetInfo | null
    try {
      tailnet =
        this.tailnetDetector !== undefined
          ? await this.tailnetDetector()
          : await detectTailnet({
              env: this.toolsEnv,
              timeoutMs: this.timeouts.tailnetTimeoutMs,
            })
    } catch (error) {
      this.logger.warn(`tailnet detection failed: ${(error as Error).message}`)
      tailnet = null
    }

    return buildBrokerHelloBody(this.negotiated, {
      protocol: PROTOCOL_VERSION,
      version: this.version,
      hostname: this.hostname,
      os: this.os,
      arch: this.arch,
      home: this.home,
      tools,
      // chat 能力由 chatSupported + 升级握手协商决定；buildBrokerHelloBody 按协商结果追加。
      caps: ['fs', 'git'],
      tailnet,
      ...(this.pendingUpdateReceipt !== null
        ? { update: this.pendingUpdateReceipt.receipt }
        : {}),
      ...(this.engines !== null ? { engines: this.engines.status() } : {}),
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
    this.rescheduleHeartbeat()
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
    this.clearHeartbeatTimer()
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

  /**
   * 托管模式探测：tmux server 当前是否存活。server 不在时按 1s→30s 退避重试，
   * 恢复后记一条 info，后续操作正常。探测命令带 -N，绝不自行拉起 server。
   */
  private async probeTmuxServer(): Promise<void> {
    if (!this.tmuxManaged || this.stopping) return
    let alive: boolean
    try {
      alive = await this.tmux.hasServer()
    } catch (error) {
      this.logger.warn(`tmux server probe failed: ${(error as Error).message}`)
      this.scheduleTmuxProbe()
      return
    }
    if (this.stopping) return

    if (!alive) {
      if (!this.tmuxUnavailableWarned) {
        this.logger.warn('tmux server is not running; waiting for systemd to restore it')
        this.tmuxUnavailableWarned = true
      }
      this.scheduleTmuxProbe()
      return
    }

    if (this.tmuxUnavailableWarned) {
      this.logger.info('tmux server recovered')
    }
    this.tmuxUnavailableWarned = false
    this.tmuxProbeDelayMs = this.timeouts.tmuxProbeMinMs
  }

  private scheduleTmuxProbe(): void {
    if (!this.tmuxManaged || this.stopping || this.tmuxProbeTimer !== null) return
    const delay = this.tmuxProbeDelayMs
    this.tmuxProbeDelayMs = Math.min(
      this.timeouts.tmuxProbeMaxMs,
      Math.max(this.timeouts.tmuxProbeMinMs, delay * 2),
    )
    this.tmuxProbeTimer = setTimeout(() => {
      this.tmuxProbeTimer = null
      void this.probeTmuxServer()
    }, delay)
    this.tmuxProbeTimer.unref?.()
  }

  private clearTmuxProbeTimer(): void {
    if (this.tmuxProbeTimer !== null) {
      clearTimeout(this.tmuxProbeTimer)
      this.tmuxProbeTimer = null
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
    switch (frame.op) {
      case 'exec.start': {
        if (this.updater?.isUpdating() === true) {
          throw new BrokerRequestError(
            'BROKER_UPDATING',
            'broker is updating; new exec is rejected',
          )
        }
        if (this.exec.has(frame.body.execId)) {
          throw new BrokerRequestError('CONFLICT', `exec already running: ${frame.body.execId}`)
        }
        this.exec.start(frame.body)
        return { execId: frame.body.execId }
      }
      case 'exec.kill': {
        if (!this.exec.kill(frame.body.execId)) {
          throw new BrokerRequestError('NOT_FOUND', `exec not found: ${frame.body.execId}`)
        }
        return {}
      }
      case 'session.list': {
        const sessions = await this.tmux.list()
        return {
          sessions: hasEnginesV2(this.negotiated)
            ? sessions
            : projectSessionsWithoutSystemEngines(sessions),
        }
      }
      case 'session.create': {
        if (frame.body.name !== undefined && isInternalSessionName(frame.body.name)) {
          throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
        }
        return {
          session: await this.tmux.create({
            ...frame.body,
            cwd: resolveSessionCwd(frame.body.cwd, this.home),
          }),
        }
      }
      case 'session.kill':
        if (isInternalSessionName(frame.body.name)) {
          throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
        }
        await this.tmux.kill(frame.body.name)
        return {}
      case 'term.open':
        if (isInternalSessionName(frame.body.session)) {
          throw new BrokerRequestError('BAD_REQUEST', '不能在内部对话会话上执行该操作')
        }
        await this.terminal.open(frame.body)
        return {}
      case 'term.resize':
        if (!this.terminal.resize(frame.body.channel, frame.body.cols, frame.body.rows)) {
          throw new BrokerRequestError('NOT_FOUND', `terminal channel not found: ${frame.body.channel}`)
        }
        return {}
      case 'term.close':
        if (!this.terminal.close(frame.body.channel)) {
          throw new BrokerRequestError('NOT_FOUND', `terminal channel not found: ${frame.body.channel}`)
        }
        return {}
      case 'config.update': {
        this.configRev = frame.body.rev
        this.configParams = { ...this.configParams, ...frame.body.params }
        this.applyConfig()
        this.rescheduleHeartbeat()
        this.sendEvent('config.applied', { rev: frame.body.rev })
        return {}
      }
      case 'broker.update': {
        if (this.updater === null) {
          throw new BrokerRequestError(
            'INTERNAL',
            'broker.update requires a root directory (updates are not configured)',
          )
        }
        try {
          this.updater.start(frame.body)
        } catch (error) {
          if (error instanceof UpdateInProgressError) {
            throw new BrokerRequestError('CONFLICT', error.message)
          }
          if (error instanceof UpdateInvalidError) {
            throw new BrokerRequestError('BAD_REQUEST', error.message)
          }
          throw error
        }
        return {}
      }
      case 'hello':
      case 'heartbeat':
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `${frame.op} is broker-initiated and not accepted from gateway`,
        )
      case 'fs.list':
        return this.fs.list(frame.body)
      case 'fs.stat':
        return this.fs.stat(frame.body)
      case 'fs.read':
        return this.fs.read(frame.body)
      case 'fs.writeBegin':
        return this.fs.writeBegin(frame.body)
      case 'fs.writeChunk':
        await this.fs.writeChunk(frame.body)
        return {}
      case 'fs.writeCommit':
        return this.fs.writeCommit(frame.body)
      case 'fs.writeAbort':
        await this.fs.writeAbort(frame.body)
        return {}
      case 'fs.mkdir':
        await this.fs.mkdir(frame.body)
        return {}
      case 'fs.rename':
        await this.fs.rename(frame.body)
        return {}
      case 'fs.delete':
        await this.fs.delete(frame.body)
        return {}
      case 'fs.watch':
        return this.fs.watch(frame.body)
      case 'fs.unwatch':
        if (!this.fs.unwatch(frame.body.watchId)) {
          throw new BrokerRequestError('NOT_FOUND', `watch not found: ${frame.body.watchId}`)
        }
        return {}
      case 'git.status':
        return this.git.status(frame.body)
      case 'git.diffBase':
        return this.git.diffBase(frame.body)
      case 'git.stage':
        await this.git.stage(frame.body)
        return {}
      case 'git.unstage':
        await this.git.unstage(frame.body)
        return {}
      case 'git.discard':
        await this.git.discard(frame.body)
        return {}
      case 'git.commit':
        await this.git.commit(frame.body)
        return {}
      case 'git.branches':
        return this.git.branches(frame.body)
      case 'git.checkout':
        await this.git.checkout(frame.body)
        return {}
      case 'engines.ensure': {
        this.requireFeature('engines.v1')
        await this.requireEngines().ensure(frame.body.engine, frame.body.version)
        return {}
      }
      case 'agentConfig.apply': {
        this.requireFeature('agentConfig.v1')
        const agentConfig = this.requireAgentConfig()
        const body = frame.body
        // V7：未协商 agentConfig.v2 的 broker 投影掉模型目录（默认模型不受影响）。
        const withModels =
          this.hasFeature('agentConfig.v2') || body.config.model === null
            ? body
            : { ...body, config: projectEffectiveAgentConfigWithoutModels(body.config) }
        // A3：systemEngines 只在协商 engines.v2 时生效（防御：未协商的 gateway 不会发）。
        const appliedBody = hasEnginesV2(this.negotiated)
          ? withModels
          : { ...withModels, config: projectEffectiveAgentConfigWithoutSystemEngines(withModels.config) }
        // ACK 先回，实际应用（含 blob 拉取与渲染）在后台完成，结果经 applied 事件上报。
        setImmediate(() => {
          void agentConfig
            .apply(appliedBody)
            .then(applied => {
              if (this.hasFeature('agentConfig.v1')) {
                this.sendEvent('agentConfig.applied', applied)
              }
            })
            .catch((error: unknown) => {
              this.logger.warn(`agent config apply failed: ${(error as Error).message}`)
            })
        })
        return {}
      }
      case 'agentConfig.scan': {
        this.requireFeature('agentConfig.v1')
        return this.requireAgentConfig().scan()
      }
      case 'agentConfig.scanBlobGet': {
        this.requireFeature('agentConfig.v1')
        return this.requireAgentConfig().scanBlobGet(frame.body)
      }
      case 'agentConfig.modelTest': {
        this.requireFeature('agentConfig.v1')
        return this.requireAgentConfig().modelTest()
      }
      default:
        // chat.* 只在协商 chat.v2 后生效；旧 gateway 不会转发这些 op。
        if (frame.op.startsWith('chat.')) {
          if (!this.chatCapable || this.chat === null) {
            throw new BrokerRequestError(
              'UNSUPPORTED_BY_DEVICE',
              `${frame.op} requires chat.v2 negotiation`,
            )
          }
          // v3 专属 op 只在本次连接协商 chat.v3 后可用（gateway 正常不会转发）。
          if (
            (frame.op === 'chat.catalog' ||
              frame.op === 'chat.blobGet' ||
              frame.op === 'chat.answer' ||
              frame.op === 'chat.setModel' ||
              frame.op === 'chat.queueEdit' ||
              frame.op === 'chat.fork' ||
              frame.op === 'chat.rewindFiles' ||
              frame.op === 'chat.revert' ||
              frame.op === 'chat.compact' ||
              frame.op === 'chat.rename' ||
              frame.op === 'chat.archive' ||
              frame.op === 'chat.mcp' ||
              frame.op === 'chat.export' ||
              frame.op === 'chat.diff' ||
              frame.op === 'chat.childHistory' ||
              frame.op === 'chat.history') &&
            !this.hasFeature('chat.v3')
          ) {
            throw new BrokerRequestError(
              'UNSUPPORTED_BY_DEVICE',
              `${frame.op} requires chat.v3 negotiation`,
            )
          }
          return this.chat.dispatch(frame.op, frame.body)
        }
        throw new BrokerRequestError('BAD_REQUEST', `unsupported broker op: ${frame.op}`)
    }
  }

  private applyConfig(): void {
    const params = this.configParams
    if (params.heartbeatIntervalMs !== undefined) {
      this.heartbeatIntervalMs = params.heartbeatIntervalMs
    }
    if (params.onlineTimeoutMs !== undefined) {
      this.onlineTimeoutMs = params.onlineTimeoutMs
    }
    if (params.maxWsBufferedBytes !== undefined) {
      this.maxWsBufferedBytes = params.maxWsBufferedBytes
      this.terminal.setMaxBufferedBytes(params.maxWsBufferedBytes)
    }
  }

  private rescheduleHeartbeat(): void {
    this.clearHeartbeatTimer()
    if (!this.isOpen || this.stopping) return
    this.heartbeatTimer = setTimeout(() => {
      this.heartbeatTimer = null
      void this.heartbeatTick()
    }, this.heartbeatIntervalMs)
  }

  private async heartbeatTick(): Promise<void> {
    if (!this.isOpen || this.stopping) return
    if (this.heartbeatInFlight) {
      this.rescheduleHeartbeat()
      return
    }
    this.heartbeatInFlight = true
    try {
      const metrics = await collectMetrics()
      await this.request(
        'heartbeat',
        buildBrokerHeartbeatBody(this.negotiated, {
          metrics,
          ...(this.engines !== null ? { engines: this.engines.status() } : {}),
        }),
      )
    } catch (error) {
      this.logger.warn(`heartbeat failed: ${(error as Error).message}`)
    } finally {
      this.heartbeatInFlight = false
      this.rescheduleHeartbeat()
    }
  }

  private clearHeartbeatTimer(): void {
    if (this.heartbeatTimer !== null) {
      clearTimeout(this.heartbeatTimer)
      this.heartbeatTimer = null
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
