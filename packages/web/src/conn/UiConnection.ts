import {
  decodeTerminalFrame,
  encodeTerminalFrame,
  parseUiFrame,
  parseUiResponse,
  type DeviceSummary,
  type ErrorCode,
  type ExecExitReason,
  type ExecStream,
  type FrameId,
  type ProtocolError,
  type TermClosedReason,
  type UiEvtOp,
  type UiReqBody,
  type UiReqOp,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import type { ConnectionState, TabStatus } from '../state/appState'

export interface SocketLike {
  readyState: number
  onopen: ((event: Event) => void) | null
  onmessage: ((event: MessageEvent) => void) | null
  onclose: ((event: CloseEvent) => void) | null
  onerror: ((event: Event) => void) | null
  send(data: string | Uint8Array): void
  close(code?: number, reason?: string): void
}

export type SocketFactory = (url: string) => SocketLike

export interface TerminalRegistration {
  key: string
  deviceId: string
  session: string
  cols: number
  rows: number
}

interface TerminalEntry extends TerminalRegistration {
  channel: number | null
  status: TabStatus
  opening: boolean
}

export type ConnectionEvent =
  | { type: 'state'; state: ConnectionState }
  | { type: 'devices'; devices: DeviceSummary[] }
  | { type: 'device'; device: DeviceSummary }
  /** 设备被移除（gateway 推送时使用；REST 成功后由 App 本地派发同一路径）。 */
  | { type: 'device-removed'; deviceId: string }
  | { type: 'updates'; updates: UpdateRecord[] }
  | { type: 'update'; update: UpdateRecord }
  | {
      type: 'terminal'
      key: string
      status: TabStatus
      channel?: number | null
      reason?: TermClosedReason
      error?: ProtocolError
    }
  | { type: 'terminal-data'; key: string; data: Uint8Array }
  | {
      type: 'exec-output'
      deviceId: string
      execId: string
      stream: ExecStream
      data: string
      truncated?: boolean
    }
  | {
      type: 'exec-exit'
      deviceId: string
      execId: string
      code: number | null
      signal: string | null
      reason: ExecExitReason
    }

export class ConnectionError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ConnectionError'
    this.code = code
  }
}

interface PendingRequest {
  op: UiReqOp
  resolve: (body: unknown) => void
  reject: (error: ConnectionError) => void
}

export interface UiConnectionOptions {
  url: string
  createSocket: SocketFactory
  reconnectBaseMs?: number
  reconnectMaxMs?: number
}

function asError(error: unknown): ProtocolError {
  if (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof (error as { code: unknown }).code === 'string'
  ) {
    return error as ProtocolError
  }
  return { code: 'INTERNAL', message: 'connection request failed' }
}

function bytesOf(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data
  if (data instanceof ArrayBuffer) return new Uint8Array(data)
  if (Array.isArray(data)) {
    const parts = data.map(part => bytesOf(part)).filter((part): part is Uint8Array => part !== undefined)
    if (parts.length === 0) return undefined
    const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
    const merged = new Uint8Array(total)
    let offset = 0
    for (const part of parts) {
      merged.set(part, offset)
      offset += part.byteLength
    }
    return merged
  }
  return undefined
}

function statusForOpenError(code: ErrorCode): TabStatus {
  if (code === 'BROKER_DISCONNECTED' || code === 'BROKER_UPDATING') return 'offline'
  if (code === 'NOT_FOUND') return 'gone'
  if (code === 'TIMEOUT') return 'reconnecting'
  return 'error'
}

function statusForFailedTerminal(error: ProtocolError): TabStatus {
  if (error.code === 'NOT_FOUND') return 'gone'
  if (error.code === 'BROKER_DISCONNECTED' || error.code === 'BROKER_UPDATING') return 'offline'
  if (error.code === 'TIMEOUT') return 'reconnecting'
  return 'error'
}

/** slow_consumer / 出错 / 会话已结束只等用户操作，不随连接重建自动重试。 */
function isResumable(status: TabStatus): boolean {
  return status !== 'slow' && status !== 'error' && status !== 'gone'
}

/**
 * 单一连接状态机：/ws/ui 连接、退避重连、resume、终端 channel 注册表。
 *
 * - 终端登记由 UI 维护；关闭标签时先从注册表移除，因此不会被 resume 复活。
 * - 断线时 reject 所有未决请求，写操作不自动重放。
 * - broker_offline / broker_updating 在设备重新上线后自动重开；
 *   slow_consumer / session_gone / error 只等用户操作。
 */
export class UiConnection {
  private readonly url: string
  private readonly createSocket: SocketFactory
  private readonly reconnectBaseMs: number
  private readonly reconnectMaxMs: number
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly terminals = new Map<string, TerminalEntry>()
  private readonly pending = new Map<FrameId, PendingRequest>()
  private readonly deviceOnline = new Map<string, boolean>()
  private socket: SocketLike | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private attempt = 0
  private requestSeq = 0
  private hasOpened = false
  private disposed = false
  private currentState: ConnectionState = 'idle'

  constructor(options: UiConnectionOptions) {
    this.url = options.url
    this.createSocket = options.createSocket
    this.reconnectBaseMs = options.reconnectBaseMs ?? 500
    this.reconnectMaxMs = options.reconnectMaxMs ?? 8000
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

  connect(): void {
    if (this.disposed) return
    this.setState('connecting')
    this.openSocket()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    this.rejectPending()
    const socket = this.socket
    this.socket = undefined
    try {
      socket?.close()
    } catch {
      // 已关闭的 socket 忽略。
    }
    this.setState('idle')
    this.listeners.clear()
  }

  addTerminal(registration: TerminalRegistration): void {
    const existing = this.terminals.get(registration.key)
    if (existing !== undefined) {
      this.terminals.set(registration.key, {
        ...existing,
        cols: registration.cols,
        rows: registration.rows,
      })
      if (existing.channel === null) this.emit({ type: 'terminal', key: existing.key, status: existing.status })
      return
    }
    const entry: TerminalEntry = {
      ...registration,
      channel: null,
      status: this.isOpen ? 'connecting' : 'reconnecting',
      opening: false,
    }
    this.terminals.set(entry.key, entry)
    this.emit({ type: 'terminal', key: entry.key, status: entry.status })
    if (this.isOpen) {
      void this.openTerminal(entry.key)
    }
  }

  /** 关闭标签：先移除登记，再通知 gateway；删除后不会出现在 resume 里。 */
  removeTerminal(key: string, sendClose: boolean): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    this.terminals.delete(key)
    if (sendClose && entry.channel !== null && this.isOpen) {
      const channel = entry.channel
      void this.request('term.close', { channel }).catch(() => undefined)
    }
  }

  resizeTerminal(key: string, cols: number, rows: number): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.cols = Math.max(1, Math.floor(cols))
    entry.rows = Math.max(1, Math.floor(rows))
    if (entry.channel !== null && this.isOpen) {
      const channel = entry.channel
      void this.request('term.resize', {
        channel,
        cols: entry.cols,
        rows: entry.rows,
      }).catch(() => undefined)
    }
  }

  writeTerminal(key: string, data: string | Uint8Array): void {
    const entry = this.terminals.get(key)
    if (entry === undefined || entry.channel === null || !this.isOpen) return
    const payload = typeof data === 'string' ? new TextEncoder().encode(data) : data
    try {
      this.socket?.send(encodeTerminalFrame(entry.channel, payload))
    } catch {
      // 编码失败（超大帧等）不应打断页面；下一帧继续。
    }
  }

  /** 用户点「重新连接」：只对当前标签手动重开，不重放历史写操作。 */
  reopenTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.channel = null
    entry.status = this.isOpen ? 'connecting' : 'reconnecting'
    this.emit({ type: 'terminal', key, status: entry.status })
    if (this.isOpen) void this.openTerminal(key)
  }

  private openSocket(): void {
    if (this.disposed) return
    let socket: SocketLike
    try {
      socket = this.createSocket(this.url)
    } catch {
      this.handleClose()
      return
    }
    this.socket = socket
    socket.onopen = () => this.handleOpen()
    socket.onmessage = event => this.handleMessage(event.data)
    socket.onclose = () => this.handleClose()
    socket.onerror = () => {
      // onclose 随后到达；这里不重复改状态。
    }
  }

  private handleOpen(): void {
    if (this.disposed) return
    this.attempt = 0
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
        for (const key of this.terminals.keys()) {
          if (this.terminals.get(key)?.channel === null) void this.openTerminal(key)
        }
      })
      .catch(() => {
        // 订阅失败时连接状态仍由后续帧/关闭事件决定。
      })
  }

  private resume(): void {
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      entry.channel = null
      entry.opening = false
      entry.status = 'reconnecting'
      this.emit({ type: 'terminal', key: entry.key, status: entry.status })
    }
    const terminals = [...this.terminals.values()]
      .filter(entry => isResumable(entry.status))
      .map(entry => ({
        deviceId: entry.deviceId,
        session: entry.session,
        cols: entry.cols,
        rows: entry.rows,
      }))
    void this.request('resume', terminals.length === 0 ? {} : { terminals })
      .then(body => this.applyResume(body as UiResBody<'resume'>))
      .catch(() => {
        for (const entry of this.terminals.values()) {
          if (!isResumable(entry.status)) continue
          entry.status = 'reconnecting'
          this.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
        }
      })
  }

  private applyResume(body: UiResBody<'resume'>): void {
    this.rememberDevices(body.devices)
    this.emit({ type: 'devices', devices: body.devices })
    this.emit({ type: 'updates', updates: body.updates })

    const resumed = new Map<string, number>()
    for (const terminal of body.terminals) {
      resumed.set(`${terminal.deviceId}\u0000${terminal.session}`, terminal.channel)
    }
    const failed = new Map<string, ProtocolError>()
    for (const terminal of body.failedTerminals ?? []) {
      failed.set(`${terminal.deviceId}\u0000${terminal.session}`, terminal.error)
    }

    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      const channel = resumed.get(entry.key)
      if (channel !== undefined) {
        entry.channel = channel
        entry.status = 'ok'
        this.emit({ type: 'terminal', key: entry.key, status: 'ok', channel })
        continue
      }
      const error = failed.get(entry.key)
      if (error !== undefined) {
        entry.channel = null
        entry.status = statusForFailedTerminal(error)
        entry.opening = false
        this.emit({ type: 'terminal', key: entry.key, status: entry.status, error })
        continue
      }
      entry.channel = null
      entry.status = this.deviceOnline.get(entry.deviceId) === false ? 'offline' : 'reconnecting'
      this.emit({ type: 'terminal', key: entry.key, status: entry.status })
    }

    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      if (
        entry.channel === null &&
        entry.status === 'reconnecting' &&
        this.deviceOnline.get(entry.deviceId) !== false
      ) {
        void this.openTerminal(entry.key)
      }
    }
  }

  private rememberDevices(devices: DeviceSummary[]): void {
    for (const device of devices) this.deviceOnline.set(device.deviceId, device.status === 'online')
  }

  private async openTerminal(key: string): Promise<void> {
    const entry = this.terminals.get(key)
    if (entry === undefined || entry.opening || !this.isOpen) return
    entry.opening = true
    entry.status = 'connecting'
    this.emit({ type: 'terminal', key, status: 'connecting' })
    try {
      const body = (await this.request('term.open', {
        deviceId: entry.deviceId,
        session: entry.session,
        cols: entry.cols,
        rows: entry.rows,
      })) as UiResBody<'term.open'>
      if (!this.terminals.has(key)) {
        // 打开过程中标签已被关闭：把刚分配的 channel 还回去。
        void this.request('term.close', { channel: body.channel }).catch(() => undefined)
        return
      }
      const current = this.terminals.get(key)
      if (current === undefined) return
      current.channel = body.channel
      current.status = 'ok'
      current.opening = false
      this.emit({ type: 'terminal', key, status: 'ok', channel: body.channel })
    } catch (error) {
      const failure = asError(error)
      const current = this.terminals.get(key)
      if (current === undefined) return
      current.opening = false
      current.channel = null
      current.status = statusForOpenError(failure.code)
      this.emit({ type: 'terminal', key, status: current.status, error: failure })
    }
  }

  private handleMessage(raw: unknown): void {
    if (this.disposed) return
    if (typeof raw === 'string') {
      this.handleText(raw)
      return
    }
    const bytes = bytesOf(raw)
    if (bytes !== undefined) {
      this.handleBinary(bytes)
      return
    }
    if (typeof Blob !== 'undefined' && raw instanceof Blob) {
      void raw.arrayBuffer().then(buffer => this.handleBinary(new Uint8Array(buffer)))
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
    if (frame.t === 'evt') this.handleEvent(frame.op, frame.body)
  }

  private handleEvent(op: UiEvtOp, body: unknown): void {
    switch (op) {
      case 'device.status': {
        const { device } = body as { device: DeviceSummary }
        this.deviceOnline.set(device.deviceId, device.status === 'online')
        this.emit({ type: 'device', device })
        if (device.status === 'online') this.retryDevice(device.deviceId)
        break
      }
      case 'update.status': {
        const { update } = body as { update: UpdateRecord }
        this.emit({ type: 'update', update })
        break
      }
      case 'exec.output': {
        this.emit({ type: 'exec-output', ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-output' }>, 'type'>) })
        break
      }
      case 'exec.exit': {
        this.emit({ type: 'exec-exit', ...(body as Omit<Extract<ConnectionEvent, { type: 'exec-exit' }>, 'type'>) })
        break
      }
      case 'term.closed': {
        const closed = body as { channel: number; reason: TermClosedReason }
        const entry = [...this.terminals.values()].find(item => item.channel === closed.channel)
        if (entry === undefined) return
        entry.channel = null
        entry.opening = false
        const status: TabStatus =
          closed.reason === 'slow_consumer'
            ? 'slow'
            : closed.reason === 'session_gone'
              ? 'gone'
              : closed.reason === 'error'
                ? 'error'
                : closed.reason === 'client_closed'
                  ? entry.status
                  : 'reconnecting'
        entry.status = status
        this.emit({ type: 'terminal', key: entry.key, status, reason: closed.reason })
        break
      }
      case 'device.removed': {
        const { deviceId } = body as { deviceId: string }
        this.deviceOnline.delete(deviceId)
        this.emit({ type: 'device-removed', deviceId })
        break
      }
      default:
        break
    }
  }

  private retryDevice(deviceId: string): void {
    for (const entry of this.terminals.values()) {
      if (
        entry.deviceId === deviceId &&
        entry.channel === null &&
        (entry.status === 'reconnecting' || entry.status === 'offline')
      ) {
        void this.openTerminal(entry.key)
      }
    }
  }

  private handleBinary(bytes: Uint8Array): void {
    const decoded = decodeTerminalFrame(bytes)
    if (!decoded.ok) return
    const entry = [...this.terminals.values()].find(item => item.channel === decoded.channelId)
    if (entry === undefined) return
    this.emit({ type: 'terminal-data', key: entry.key, data: decoded.payload })
  }

  private handleClose(): void {
    this.socket = undefined
    this.rejectPending()
    if (this.disposed) return
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      entry.channel = null
      entry.opening = false
      entry.status = 'reconnecting'
      this.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
    }
    this.setState('reconnecting')
    this.scheduleReconnect()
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

export function defaultSocketFactory(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike
}
