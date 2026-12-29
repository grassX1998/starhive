import {
  parseUiFrame,
  parseUiResponse,
  type DeviceSummary,
  type FrameId,
  type Project,
  type UiReqBody,
  type UiReqOp,
  type UiResBody,
} from '@starhive/protocol'

import { bytesOf, defaultSocketFactory, withUiFeatures } from './helpers'
import { UiRpcFacade } from './rpcFacade'
import {
  ConnectionError,
  UI_FEATURES,
  type ConnectionEvent,
  type ConnectionState,
  type SocketFactory,
  type SocketLike,
  type UiConnectionOptions,
} from './types'
import { dispatchUiEvent } from './uiEvents'

export { defaultSocketFactory, UI_FEATURES, type UiConnectionOptions }

interface PendingRequest {
  op: UiReqOp
  resolve: (body: unknown) => void
  reject: (error: ConnectionError) => void
}

/**
 * 单一 WebSocket 连接状态机：/ws/ui 连接、退避重连、resume 协调与帧分发。
 *
 * 子域 RPC 方法由父类 {@link UiRpcFacade} 统一转发。
 */
export class UiConnection extends UiRpcFacade {
  private readonly url: string
  private readonly createSocket: SocketFactory
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly onReconnectFailed: (() => void) | undefined
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly pending = new Map<FrameId, PendingRequest>()
  private readonly deviceOnline = new Map<string, boolean>()
  private socket: SocketLike | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private foregroundProbeTimer: ReturnType<typeof setTimeout> | undefined
  private foregroundProbeInFlight = false
  private connectStartedAtMs = 0
  private attempt = 0
  private requestSeq = 0
  private hasOpened = false
  private openedCurrentSocket = false
  private disposed = false
  private currentState: ConnectionState = 'idle'
  /** 连接代次：每次 socket 打开或关闭都递增，用于丢弃跨连接的迟到响应。 */
  private connGen = 0
  /** 兜底 Blob 二进制帧的串行 FIFO 队列，确保异步解包不打乱帧顺序。 */
  private binaryQueue: Promise<void> = Promise.resolve()

  constructor(options: UiConnectionOptions) {
    super(
      {
        isOpen: () => this.isOpen,
        connGen: () => this.connGen,
        request: (op, body) => this.request(op, body),
        emit: event => this.emit(event),
      },
      {
        isDeviceOnline: deviceId => this.deviceOnline.get(deviceId),
        sendBinary: bytes => this.socket?.send(bytes),
      },
    )
    this.url = withUiFeatures(options.url)
    this.createSocket = options.createSocket
    this.reconnectBaseMs = options.reconnectBaseMs ?? 500
    this.reconnectMaxMs = options.reconnectMaxMs ?? 8000
    this.onReconnectFailed = options.onReconnectFailed
  }

  get state(): ConnectionState {
    return this.currentState
  }

  get isOpen(): boolean {
    return this.socket !== undefined && this.socket.readyState === 1
  }

  subscribe(listener: (event: ConnectionEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  /** 只订阅项目列表的全量推送；返回取消函数。 */
  subscribeProjects(listener: (projects: Project[]) => void): () => void {
    return this.subscribe(event => {
      if (event.type === 'projects') listener(event.projects)
    })
  }

  connect(): void {
    if (this.disposed) return
    this.clearReconnectTimer()
    this.setState('connecting')
    this.openSocket()
  }

  /**
   * 前台恢复唤醒：
   * - `idle`：直接建连；
   * - `reconnecting`：取消退避定时器并重置退避计数，立刻重连；
   * - `connecting`：若当前握手已耗时超过 `connectingTimeoutMs`（默认 1500ms），踢断卡死 socket 并 0ms 重试；
   * - `open`：防重入发起轻量 `devices.subscribe` 探活（默认超时 2000ms），超时或失败立刻踢断僵尸 socket 并 0ms 重连。
   */
  handleForegroundResume(probeTimeoutMs = 2_000, connectingTimeoutMs = 1_500): void {
    if (this.disposed) return
    if (this.currentState === 'idle') {
      this.connect()
      return
    }
    if (this.currentState === 'reconnecting') {
      this.clearReconnectTimer()
      this.attempt = 0
      this.setState('connecting')
      this.openSocket()
      return
    }
    if (this.currentState === 'connecting') {
      if (
        this.connectStartedAtMs > 0 &&
        Date.now() - this.connectStartedAtMs > Math.max(0, connectingTimeoutMs)
      ) {
        this.forceReconnectNow()
      }
      return
    }
    if (this.currentState !== 'open') return
    if (!this.isOpen) {
      this.forceReconnectNow()
      return
    }
    if (this.foregroundProbeInFlight) return
    this.foregroundProbeInFlight = true
    const probeGen = this.connGen
    const timeoutMs = Math.max(1, probeTimeoutMs)
    this.foregroundProbeTimer = setTimeout(() => {
      this.foregroundProbeTimer = undefined
      this.foregroundProbeInFlight = false
      if (this.disposed || this.connGen !== probeGen) return
      this.forceReconnectNow()
    }, timeoutMs)
    void this.request('devices.subscribe', {}).then(
      body => {
        if (this.disposed || this.connGen !== probeGen) return
        this.clearForegroundProbe()
        const { devices } = body as UiResBody<'devices.subscribe'>
        this.rememberDevices(devices)
        this.emit({ type: 'devices', devices })
      },
      () => {
        if (this.disposed || this.connGen !== probeGen) return
        this.clearForegroundProbe()
        this.forceReconnectNow()
      },
    )
  }

  dispose(): void {
    this.disposed = true
    this.connectStartedAtMs = 0
    this.clearForegroundProbe()
    this.clearReconnectTimer()
    this.chatClient.dispose()
    this.rejectPending()
    const socket = this.socket
    this.socket = undefined
    try {
      socket?.close()
    } catch {
      // 已关闭的 socket 忽略。
    }
    this.setState('idle')
    this.binaryQueue = Promise.resolve()
    this.listeners.clear()
    this.terminalMgr.dispose()
  }

  private openSocket(): void {
    if (this.disposed) return
    this.openedCurrentSocket = false
    this.connectStartedAtMs = Date.now()
    let socket: SocketLike
    try {
      socket = this.createSocket(this.url)
    } catch {
      this.handleClose()
      return
    }
    this.socket = socket
    socket.onopen = () => {
      if (this.socket !== socket) return
      this.handleOpen()
    }
    socket.onmessage = event => {
      if (this.socket !== socket) return
      this.handleMessage(event.data)
    }
    socket.onclose = () => {
      if (this.socket !== socket) return
      this.handleClose()
    }
    socket.onerror = () => {
      // onclose 随后到达；这里不重复改状态。
    }
  }

  private handleOpen(): void {
    if (this.disposed) return
    this.attempt = 0
    this.connGen += 1
    this.openedCurrentSocket = true
    this.connectStartedAtMs = 0
    this.setState('open')
    const resuming = this.hasOpened
    this.hasOpened = true
    if (resuming) {
      this.resume()
      return
    }
    void this.request('devices.subscribe', {})
      .then(body => {
        const { devices } = body as UiResBody<'devices.subscribe'>
        this.rememberDevices(devices)
        this.emit({ type: 'devices', devices })
        this.terminalMgr.openAllAttached()
      })
      .catch(() => {
        // 订阅失败时连接状态仍由后续帧/关闭事件决定。
      })
  }

  private resume(): void {
    const connGen = this.connGen
    const { targets, generations, terminals } = this.terminalMgr.collectForResume(connGen)
    const { requestedWatches, watches } = this.fsGit.collectForResume()
    const { chatGenerations, chats } = this.chatClient.collectForResume(connGen)
    const body: UiReqBody<'resume'> = {}
    if (terminals.length > 0) body.terminals = terminals
    if (watches.length > 0) body.watches = watches
    if (chats.length > 0) body.chats = chats
    void this.request('resume', body)
      .then(response => {
        this.rememberDevices(response.devices)
        this.emit({ type: 'devices', devices: response.devices })
        this.emit({ type: 'updates', updates: response.updates })
        this.terminalMgr.applyResume(response, generations, connGen)
        this.fsGit.applyResume(response, requestedWatches, connGen)
        this.chatClient.applyResume(response, connGen, chatGenerations)
      })
      .catch(() => {
        this.chatClient.failResume(connGen)
        this.terminalMgr.failResume(targets, generations)
      })
  }

  private rememberDevices(devices: DeviceSummary[]): void {
    for (const device of devices) this.deviceOnline.set(device.deviceId, device.status === 'online')
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed) return
    if (typeof raw === 'string') {
      this.handleText(raw)
      return
    }
    const bytes = bytesOf(raw)
    if (bytes !== undefined) {
      this.terminalMgr.handleBinary(bytes)
      return
    }
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      const gen = this.connGen
      const read = raw.arrayBuffer()
      this.binaryQueue = this.binaryQueue
        .then(() => read)
        .then(buffer => {
          if (this.disposed || this.connGen !== gen) return
          this.terminalMgr.handleBinary(new Uint8Array(buffer))
        })
        .catch(() => {
          // 忽略单个损坏 Blob 读取失败，避免中断后续帧链。
        })
    }
  }

  private handleText(text: string): void {
    const parsed = parseUiFrame(text)
    if (!parsed.ok) return
    const frame = parsed.frame
    if (frame.t === 'res') {
      const pending = this.pending.get(frame.id)
      if (pending === undefined) return
      this.pending.delete(frame.id)
      const response = parseUiResponse(pending.op, text)
      if (!response.ok) {
        pending.reject(new ConnectionError('BAD_REQUEST', response.error.message))
        return
      }
      if (response.frame.ok) pending.resolve(response.frame.body)
      else pending.reject(new ConnectionError(response.frame.error.code, response.frame.error.message))
      return
    }
    if (frame.t === 'evt') {
      dispatchUiEvent(frame.op, frame.body, {
        emit: event => this.emit(event),
        setDeviceOnline: (deviceId, online) => this.deviceOnline.set(deviceId, online),
        deleteDeviceOnline: deviceId => this.deviceOnline.delete(deviceId),
        retryDeviceTerminals: deviceId => this.terminalMgr.retryDevice(deviceId),
        handleTermClosed: body => this.terminalMgr.handleTermClosed(body),
        handleChatEvent: body => this.chatClient.handleChatEvent(body),
      })
    }
  }

  private handleClose(): void {
    const failedReconnectAttempt = !this.openedCurrentSocket && (this.hasOpened || this.attempt >= 1)
    this.clearForegroundProbe()
    this.openedCurrentSocket = false
    this.connectStartedAtMs = 0
    this.socket = undefined
    this.connGen += 1
    this.binaryQueue = Promise.resolve()
    this.rejectPending()
    if (this.disposed) return
    this.terminalMgr.resetOnClose()
    this.fsGit.resetOnClose()
    this.chatClient.resetOnClose()
    this.setState('reconnecting')
    this.scheduleReconnect()
    if (failedReconnectAttempt) this.onReconnectFailed?.()
  }

  private forceReconnectNow(): void {
    if (this.disposed) return
    this.clearForegroundProbe()
    this.clearReconnectTimer()
    const oldSocket = this.socket
    this.socket = undefined
    this.openedCurrentSocket = false
    this.connGen += 1
    this.binaryQueue = Promise.resolve()
    this.rejectPending()
    this.terminalMgr.resetOnClose()
    this.fsGit.resetOnClose()
    this.chatClient.resetOnClose()
    try {
      oldSocket?.close()
    } catch {
      // 已关闭的 socket 忽略。
    }
    this.attempt = 0
    this.setState('reconnecting')
    this.setState('connecting')
    this.openSocket()
  }

  private clearReconnectTimer(): void {
    if (this.timer !== undefined) {
      clearTimeout(this.timer)
      this.timer = undefined
    }
  }

  private clearForegroundProbe(): void {
    if (this.foregroundProbeTimer !== undefined) {
      clearTimeout(this.foregroundProbeTimer)
      this.foregroundProbeTimer = undefined
    }
    this.foregroundProbeInFlight = false
  }

  private scheduleReconnect(): void {
    if (this.timer !== undefined || this.disposed) return
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * 2 ** this.attempt)
    this.attempt += 1
    this.timer = setTimeout(() => {
      this.timer = undefined
      if (this.disposed) return
      this.openSocket()
    }, delay)
  }

  private rejectPending(): void {
    for (const pending of this.pending.values()) {
      pending.reject(new ConnectionError('INTERNAL', 'connection closed'))
    }
    this.pending.clear()
  }

  private request<T extends UiReqOp>(op: T, body: UiReqBody<T>): Promise<UiResBody<T>> {
    if (!this.isOpen || this.socket === undefined) {
      return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    }
    const id = ++this.requestSeq
    return new Promise<UiResBody<T>>((resolve, reject) => {
      this.pending.set(id, {
        op,
        resolve: value => resolve(value as UiResBody<T>),
        reject,
      })
      try {
        this.socket?.send(JSON.stringify({ t: 'req', id, op, body }))
      } catch {
        this.pending.delete(id)
        reject(new ConnectionError('INTERNAL', 'failed to send frame'))
      }
    })
  }

  private setState(state: ConnectionState): void {
    if (this.currentState === state) return
    this.currentState = state
    this.emit({ type: 'state', state })
  }

  private emit(event: ConnectionEvent): void {
    for (const listener of this.listeners) listener(event)
  }
}
