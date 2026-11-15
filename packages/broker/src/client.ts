import { statSync } from 'node:fs'
import { arch as osArch, homedir as osHomedir, hostname as osHostname, platform as osPlatform } from 'node:os'
import { join } from 'node:path'

import {
  MAX_BINARY_FRAME_BYTES,
  MAX_WS_BUFFERED_BYTES,
  PROTOCOL_VERSION,
  decodeTerminalFrame,
  frameIdSchema,
  parseBrokerFrame,
  parseBrokerResponse,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFrame,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerRequestFrame,
  type BrokerResBody,
  type ErrorCode,
  type FrameId,
  type ProtocolError,
} from '@starhive/protocol'
import { WebSocket, type RawData } from 'ws'

import type { Credentials } from './enroll.js'
import { createExecManager, type ExecManager } from './exec.js'
import { silentLogger, type Logger } from './log.js'
import { collectMetrics } from './metrics.js'
import {
  TerminalChannelBusyError,
  TerminalSessionGoneError,
  createTerminalManager,
  type TerminalManager,
} from './terminal.js'
import {
  TmuxSessionNotFoundError,
  createTmuxManager,
  type TmuxCommands,
  type TmuxManager,
} from './tmux.js'
import type { PendingUpdateReceipt } from './update-receipt.js'
import {
  UpdateInProgressError,
  UpdateInvalidError,
  createUpdater,
  type Updater,
  type UpdaterTimeouts,
} from './updater.js'
import { brokerUrl } from './url.js'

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
}

export interface ReadyInfo {
  connGen: number
  configRev: number
}

export interface BrokerClientOptions {
  credentials: Credentials
  gatewayUrl: string
  tmuxSocket: string
  /** broker root；提供时启用升级（事务/trust/下载目录都在 root 下）。 */
  root?: string
  commands?: TmuxCommands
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
  /** hello 以 PROTOCOL_UNSUPPORTED/UNAUTHORIZED 被拒时触发；用于第二阶段 launcher 判定回滚。 */
  onHandshakeRejected?: (error: ProtocolError) => void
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
  if (error instanceof TmuxSessionNotFoundError) return protocolError('NOT_FOUND', error.message)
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
  private readonly onUpdateReceiptReported?: (txnId: string) => void
  private readonly onReady?: (info: ReadyInfo) => void
  private readonly onHandshakeRejected?: (error: ProtocolError) => void
  private readonly random: () => number

  private readonly exec: ExecManager
  private readonly tmux: TmuxManager
  private readonly terminal: TerminalManager
  private pendingUpdateReceipt: PendingUpdateReceipt | null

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
    this.onReady = options.onReady
    this.onHandshakeRejected = options.onHandshakeRejected
    this.onUpdateReceiptReported = options.onUpdateReceiptReported
    this.pendingUpdateReceipt = options.pendingUpdateReceipt ?? null
    this.random = options.random ?? Math.random

    this.reconnectDelay = this.timeouts.reconnectMinMs
    this.heartbeatIntervalMs = this.timeouts.heartbeatIntervalMs
    this.onlineTimeoutMs = this.timeouts.onlineTimeoutMs
    this.maxWsBufferedBytes = this.timeouts.maxWsBufferedBytes

    this.tmux = createTmuxManager({
      socket: options.tmuxSocket,
      ...(options.commands !== undefined ? { commands: options.commands } : {}),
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
    this.updater =
      this.root === null
        ? null
        : createUpdater({
            root: this.root,
            gatewayUrl: this.gatewayUrl,
            credentials: this.credentials,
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

  start(): void {
    if (this.stopping) throw new Error('broker client is stopped')
    if (this.started) return
    this.started = true
    this.logger.info(`connecting to gateway as ${this.deviceId}`)
    this.connect()
  }

  async stop(): Promise<void> {
    if (this.stopPromise !== null) return this.stopPromise
    this.stopPromise = this.doStop()
    return this.stopPromise
  }

  private async doStop(): Promise<void> {
    this.stopping = true
    this.clearReconnectTimer()
    this.clearHeartbeatTimer()
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')
    this.rejectPending('BROKER_DISCONNECTED', 'broker stopped')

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

    let ws: WebSocket
    try {
      ws = new WebSocket(brokerUrl(this.gatewayUrl), {
        headers: { Authorization: `Bearer ${this.deviceId}.${this.credentials.deviceSecret}` },
        perMessageDeflate: false,
        maxPayload: MAX_BINARY_FRAME_BYTES,
      })
    } catch (error) {
      this.logger.error(`failed to create websocket: ${(error as Error).message}`)
      this.scheduleReconnect(this.nextReconnectDelay())
      return
    }

    this.ws = ws
    this.isOpen = false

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
    const body: BrokerReqBody<'hello'> = {
      protocol: PROTOCOL_VERSION,
      version: this.version,
      hostname: this.hostname,
      os: this.os,
      arch: this.arch,
      home: this.home,
      ...(this.pendingUpdateReceipt !== null
        ? { update: this.pendingUpdateReceipt.receipt }
        : {}),
    }
    void this.request('hello', body)
      .then(response => {
        if (this.ws !== ws || !this.isOpen) return
        this.onHelloAccepted(response)
      })
      .catch((error: unknown) => {
        if (this.ws !== ws) return
        this.onHelloRejected(error)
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
    this.clearHeartbeatTimer()
    this.rejectPending(
      'BROKER_DISCONNECTED',
      `connection closed (${code}${reason.length > 0 ? `: ${reason}` : ''})`,
    )

    // 断线时立即清理，优先级最高：exec 按进程组杀，pty 全部关闭，tmux session 保留。
    this.exec.killAll('broker_offline')
    this.terminal.closeAll('broker_offline')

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
      case 'session.list':
        return { sessions: await this.tmux.list() }
      case 'session.create':
        return {
          session: await this.tmux.create({
            ...frame.body,
            cwd: resolveSessionCwd(frame.body.cwd, this.home),
          }),
        }
      case 'session.kill':
        await this.tmux.kill(frame.body.name)
        return {}
      case 'term.open':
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
      await this.request('heartbeat', { metrics })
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
