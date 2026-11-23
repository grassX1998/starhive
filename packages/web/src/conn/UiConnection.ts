import {
  BROKER_FEATURES,
  FEATURE_QUERY,
  FS_CHUNK_BYTES,
  MAX_CHAT_BLOB_CHUNK_BYTES,
  MAX_EDITABLE_FILE_BYTES,
  apiErrorResponseSchema,
  createProjectResponseSchema,
  decodeTerminalFrame,
  deleteProjectResponseSchema,
  encodeTerminalFrame,
  formatFeatureHeader,
  parseUiFrame,
  parseUiResponse,
  projectListResponseSchema,
  type AgentConfigAppliedError,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMode,
  type ChatSendDelivery,
  type ChatSendV3Input,
  type ChatStreamEvent,
  type ChatSummary,
  type ChatSubscribeResponse,
  type DeviceSummary,
  type EngineStatusMap,
  type ErrorCode,
  type ExecExitReason,
  type ExecStream,
  type FrameId,
  type Project,
  type ProtocolError,
  type TermClosedReason,
  type UiEvtBody,
  type UiEvtOp,
  type UiReqBody,
  type UiReqOp,
  type UiResBody,
  type UpdateRecord,
} from '@starhive/protocol'

import type { ConnectionState, TabStatus } from '../state/appState'
import { terminalKey } from '../state/terminalKey'

/**
 * `/ws/ui?features=` 的常量（B2）。
 *
 * 浏览器 WebSocket 不能自定义头，用查询参数 opt-in；未带时 gateway 投影成旧形状。
 */
export const UI_FEATURES = formatFeatureHeader(BROKER_FEATURES)

export type FsEntry = UiResBody<'fs.list'>['entries'][number]
export type FsStat = UiResBody<'fs.stat'>
export type GitChange = UiResBody<'git.status'>['changes'][number]
export type GitStatusResult = UiResBody<'git.status'>
export type GitBranch = UiResBody<'git.branches'>['branches'][number]
export type FileChangeKind = UiEvtBody<'fs.changed'>['kind']

/** UTF-8 文本与 base64 分块互转：先按字节编码/拼接，跨块的多字节字符不会被截断。 */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  const step = 0x4000
  for (let offset = 0; offset < bytes.length; offset += step) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + step))
  }
  return btoa(binary)
}

export function base64ToBytes(value: string): Uint8Array {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index)
  }
  return bytes
}

export function concatBytes(parts: readonly Uint8Array[]): Uint8Array {
  const total = parts.reduce((sum, part) => sum + part.byteLength, 0)
  const merged = new Uint8Array(total)
  let offset = 0
  for (const part of parts) {
    merged.set(part, offset)
    offset += part.byteLength
  }
  return merged
}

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

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>

interface SchemaLike<T> {
  safeParse: (value: unknown) => { success: true; data: T } | { success: false; error: unknown }
}

/**
 * `GET /api/projects` 的结果。旧 hub 没有该路由（404）时返回 `supported:false`，
 * 与「hub 支持但项目为空」明确区分。
 */
export type ProjectListResult =
  | { supported: true; projects: Project[] }
  | { supported: false }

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
  /** 视图是否已订阅数据（订阅就绪后才发起 attach）。 */
  viewAttached: boolean
  /** 本入口当前 attach 代次：每次发起 open/resume 时刷新。 */
  attachGen: number
  /** 当前 attach 所属的连接代次。 */
  connGen: number
}

interface WatchEntry {
  deviceId: string
  path: string
  /** 断线期间为 null；resume 成功后由 gateway 重新分配。 */
  watchId: string | null
  /** 消费者引用计数；末个消费者离开才向 gateway 释放。 */
  refs: number
  /** 正在等待同一条在途 fs.watch 的调用数（失败时按此回退 refs）。 */
  pending: number
  /** 在途 fs.watch；同一路径的并发订阅合并到这里。 */
  opening: Promise<string> | null
  /** 当前 watchId 所属的连接代次。 */
  connGen: number
}

function watchKey(deviceId: string, path: string): string {
  return `${deviceId}\u0000${path}`
}

function chatKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

interface ChatFrame {
  deviceId: string
  chatId: string
  seq: number
  event: ChatStreamEvent
  subscriptionId?: string
}

/**
 * 单个对话订阅的回放屏障（B3）。
 *
 * 回执前收到的实时帧按 seq 暂存；回放帧（带 subscriptionId）应用到 replayTo 后
 * 合并实时帧。重复/旧 seq 丢弃，跳号触发重新订阅；旧代次（gen）的迟到帧不改状态。
 */
interface ChatSubscriptionEntry {
  deviceId: string
  chatId: string
  /** 已连续应用的最后一条 seq；resume.chats / 重新订阅都以它为 fromSeq。 */
  lastApplied: number
  subscriptionId: string | null
  replayTo: number
  phase: 'idle' | 'subscribing' | 'replaying' | 'live'
  /** 每次（重新）订阅递增；回执与帧只接受当前代次。 */
  gen: number
  connGen: number
  summary: ChatSummary | null
  buffered: Map<number, ChatFrame>
  resubscribeTimer: ReturnType<typeof setTimeout> | null
}

export type ConnectionEvent =
  | { type: 'state'; state: ConnectionState }
  | { type: 'devices'; devices: DeviceSummary[] }
  | { type: 'device'; device: DeviceSummary }
  /** 项目列表全量快照（多窗口同步；§8.12）。 */
  | { type: 'projects'; projects: Project[] }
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
      type: 'fs-changed'
      deviceId: string
      watchId: string
      path: string
      kind: FileChangeKind
    }
  | { type: 'fs-watch-failed'; deviceId: string; path: string; error: ProtocolError }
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
  /** 订阅回执（屏障）：summary 与 replayTo 用于界面状态。 */
  | {
      type: 'chat-subscribed'
      deviceId: string
      chatId: string
      subscriptionId: string
      summary: ChatSummary
      replayTo: number
    }
  /** 已按 seq 排好序、去重的对话事件。 */
  | { type: 'chat-event'; deviceId: string; chatId: string; seq: number; event: ChatStreamEvent }
  /** 回放完成、订阅进入直播；界面据此恢复审批按钮（对账完成）。 */
  | { type: 'chat-live'; deviceId: string; chatId: string }
  | { type: 'chat-subscribe-failed'; deviceId: string; chatId: string; error: ProtocolError }
  /** 对话列表变化（新建、关闭、模式或标题改变）：重新拉取 chat.list。 */
  | { type: 'chats-changed'; deviceId: string }
  /** Agent 配置 rev 变化（其它窗口保存后提示本窗口重新载入）。 */
  | { type: 'agent-config-changed'; rev: number }
  /** 单台设备的 Agent 配置应用进度。 */
  | {
      type: 'agent-config-device-status'
      deviceId: string
      appliedRev?: number
      pendingRev?: number
      error?: AgentConfigAppliedError
    }
  /** 设备引擎安装状态更新（与 DeviceSummary.engines 同源）。 */
  | { type: 'engines-status'; deviceId: string; engines: EngineStatusMap }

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
  /** 项目 REST 使用的 fetch；测试注入，生产默认用全局 fetch。 */
  fetchImpl?: FetchLike
  reconnectBaseMs?: number
  reconnectMaxMs?: number
}

/** REST 失败；`status` 用于区分路由不存在（404）与其它错误。 */
class RestRequestError extends ConnectionError {
  readonly status: number

  constructor(status: number, code: ErrorCode, message: string) {
    super(code, message)
    this.name = 'RestRequestError'
    this.status = status
  }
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

function abortError(): Error {
  const error = new Error('aborted')
  error.name = 'AbortError'
  return error
}

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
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

/** browser→gateway 用查询参数 opt-in 新特性（浏览器 WebSocket 不能自定义头）。 */
function withUiFeatures(url: string): string {
  const token = encodeURIComponent(formatFeatureHeader(BROKER_FEATURES))
  if (token === '') return url
  const queryStart = url.indexOf('?')
  if (queryStart !== -1 && new URLSearchParams(url.slice(queryStart + 1)).has(FEATURE_QUERY)) {
    return url
  }
  const separator = queryStart !== -1 ? '&' : '?'
  return `${url}${separator}${FEATURE_QUERY}=${token}`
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
  private readonly fetchImpl: FetchLike
  private readonly listeners = new Set<(event: ConnectionEvent) => void>()
  private readonly terminalDataListeners = new Map<string, Set<(data: Uint8Array) => void>>()
  private readonly terminals = new Map<string, TerminalEntry>()
  private readonly terminalsByChannel = new Map<number, TerminalEntry>()
  private readonly watches = new Map<string, WatchEntry>()
  private readonly chatSubs = new Map<string, ChatSubscriptionEntry>()
  private readonly pending = new Map<FrameId, PendingRequest>()
  private readonly deviceOnline = new Map<string, boolean>()
  private socket: SocketLike | undefined
  private timer: ReturnType<typeof setTimeout> | undefined
  private attempt = 0
  private requestSeq = 0
  private hasOpened = false
  private disposed = false
  private currentState: ConnectionState = 'idle'
  /** 连接代次：每次 socket 打开或关闭都递增，用于丢弃跨连接的迟到响应。 */
  private connGen = 0
  /** attach 代次：每次 attach 尝试递增，用于识别被取代的 open/resume。 */
  private nextAttachGen = 0

  constructor(options: UiConnectionOptions) {
    this.url = withUiFeatures(options.url)
    this.createSocket = options.createSocket
    this.reconnectBaseMs = options.reconnectBaseMs ?? 500
    this.reconnectMaxMs = options.reconnectMaxMs ?? 8000
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) => {
        if (typeof fetch !== 'function') {
          return Promise.reject(new TypeError('fetch is not available'))
        }
        return fetch(input, init)
      })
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
    this.setState('connecting')
    this.openSocket()
  }

  dispose(): void {
    this.disposed = true
    if (this.timer !== undefined) clearTimeout(this.timer)
    this.timer = undefined
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) clearTimeout(entry.resubscribeTimer)
    }
    this.chatSubs.clear()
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
    this.terminalDataListeners.clear()
    this.terminalsByChannel.clear()
  }

  /** 按终端 key 定向订阅高频二进制输出，避免每帧唤醒所有全局事件监听器。 */
  subscribeTerminalData(key: string, listener: (data: Uint8Array) => void): () => void {
    let bucket = this.terminalDataListeners.get(key)
    if (bucket === undefined) {
      bucket = new Set()
      this.terminalDataListeners.set(key, bucket)
    }
    bucket.add(listener)
    return () => {
      const current = this.terminalDataListeners.get(key)
      if (current === undefined) return
      current.delete(listener)
      if (current.size === 0) this.terminalDataListeners.delete(key)
    }
  }

  private setTerminalChannel(entry: TerminalEntry, channel: number | null): void {
    if (entry.channel !== null && this.terminalsByChannel.get(entry.channel) === entry) {
      this.terminalsByChannel.delete(entry.channel)
    }
    entry.channel = channel
    if (channel !== null) this.terminalsByChannel.set(channel, entry)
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
      viewAttached: false,
      attachGen: ++this.nextAttachGen,
      connGen: this.connGen,
    }
    this.terminals.set(entry.key, entry)
    this.emit({ type: 'terminal', key: entry.key, status: entry.status })
  }

  /**
   * 视图已订阅终端数据、可以开始 attach。
   *
   * attach 由视图侧触发，避免 term.open 的响应早于 xterm 订阅而丢数据；
   * 同一终端重复调用是幂等的。
   */
  attachTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.viewAttached = true
    if (entry.channel !== null || entry.opening) return
    if (!isResumable(entry.status)) return
    if (!this.isOpen || this.deviceOnline.get(entry.deviceId) === false) return
    void this.openTerminal(key)
  }

  /**
   * 视图解绑：只归还 channel（term.close），绝不结束设备上的 tmux 会话。
   * 在途 attach 会被新代次取代，迟到响应由连接层回收。
   */
  detachTerminal(key: string): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    entry.viewAttached = false
    entry.attachGen = ++this.nextAttachGen
    entry.opening = false
    const channel = entry.channel
    this.setTerminalChannel(entry, null)
    if (channel !== null && this.isOpen) {
      void this.request('term.close', { channel }).catch(() => undefined)
    }
  }

  /** 关闭标签：先移除登记，再通知 gateway；删除后不会出现在 resume 里。 */
  removeTerminal(key: string, sendClose: boolean): void {
    const entry = this.terminals.get(key)
    if (entry === undefined) return
    const channel = entry.channel
    this.setTerminalChannel(entry, null)
    this.terminals.delete(key)
    if (sendClose && channel !== null && this.isOpen) {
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
    this.setTerminalChannel(entry, null)
    entry.status = this.isOpen ? 'connecting' : 'reconnecting'
    this.emit({ type: 'terminal', key, status: entry.status })
    if (this.isOpen) void this.openTerminal(key)
  }

  // -------------------------------------------------------------------------
  // fs.*：目录、分块读取、三步写入与监听
  // -------------------------------------------------------------------------

  async listDirectory(deviceId: string, path: string): Promise<FsEntry[]> {
    const body = await this.request('fs.list', { deviceId, path })
    return [...body.entries].sort((left, right) => {
      if (left.type !== right.type) {
        if (left.type === 'dir') return -1
        if (right.type === 'dir') return 1
      }
      return left.name.localeCompare(right.name, 'zh-CN')
    })
  }

  async statFile(deviceId: string, path: string): Promise<FsStat> {
    return this.request('fs.stat', { deviceId, path })
  }

  /** 按 512 KiB 分块拉取后一次性按 UTF-8 解码，跨块的多字节字符保持完整。 */
  async readFile(deviceId: string, path: string): Promise<{ content: string; totalSize: number }> {
    const merged = await this.readFileBytes(deviceId, path)
    return { content: new TextDecoder().decode(merged), totalSize: merged.byteLength }
  }

  /**
   * 按 512 KiB 分块拉取原始字节。maxBytes 给出时读到超过上限即抛 BAD_REQUEST，
   * 避免把意外的大文件整个拉进内存（如对话图片缩略图）。
   */
  async readFileBytes(deviceId: string, path: string, maxBytes?: number): Promise<Uint8Array> {
    const parts: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const chunk = await this.request('fs.read', { deviceId, path, offset })
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      if (maxBytes !== undefined && offset > maxBytes) {
        throw new ConnectionError('BAD_REQUEST', 'file is too large to read')
      }
      if (chunk.eof) break
      if (bytes.byteLength === 0) break
    }
    return concatBytes(parts)
  }

  /**
   * 三步写入：writeBegin(baseSha256) → writeChunk × N → writeCommit。
   * 任一步失败都会尽力 abort，绝不留下半截临时文件；CONFLICT 原样抛给调用方。
   */
  async writeFile(
    deviceId: string,
    path: string,
    content: string,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    return this.writeFileBytes(deviceId, path, new TextEncoder().encode(content), baseSha256)
  }

  /** 同 writeFile，但直接写原始字节（对话图片上传）；baseSha256 为 null 表示新建、已存在即 CONFLICT。 */
  async writeFileBytes(
    deviceId: string,
    path: string,
    bytes: Uint8Array,
    baseSha256: string | null,
  ): Promise<{ sha256: string; mtimeMs: number }> {
    if (bytes.byteLength > MAX_EDITABLE_FILE_BYTES) {
      throw new ConnectionError('BAD_REQUEST', 'file is too large to save')
    }
    const begin = await this.request('fs.writeBegin', {
      deviceId,
      path,
      baseSha256,
      size: bytes.byteLength,
    })
    const uploadId = begin.uploadId
    try {
      let offset = 0
      while (offset < bytes.byteLength) {
        const slice = bytes.subarray(offset, Math.min(bytes.byteLength, offset + FS_CHUNK_BYTES))
        await this.request('fs.writeChunk', {
          deviceId,
          uploadId,
          offset,
          data: bytesToBase64(slice),
        })
        offset += slice.byteLength
      }
      return await this.request('fs.writeCommit', { deviceId, uploadId })
    } catch (error) {
      void this.request('fs.writeAbort', { deviceId, uploadId }).catch(() => undefined)
      throw error
    }
  }

  async makeDirectory(deviceId: string, path: string): Promise<void> {
    await this.request('fs.mkdir', { deviceId, path, recursive: true })
  }

  async renamePath(deviceId: string, from: string, to: string): Promise<void> {
    await this.request('fs.rename', { deviceId, from, to })
  }

  async deletePath(deviceId: string, path: string, recursive = true): Promise<void> {
    await this.request('fs.delete', { deviceId, path, recursive })
  }

  /**
   * 监听已打开的文件；按 (deviceId, path) 引用计数，合并同路径的在途请求。
   * 返回 broker 分配的 watchId。
   */
  async watchFile(deviceId: string, path: string): Promise<string> {
    const key = watchKey(deviceId, path)
    let entry = this.watches.get(key)
    if (entry === undefined) {
      entry = {
        deviceId,
        path,
        watchId: null,
        refs: 0,
        pending: 0,
        opening: null,
        connGen: this.connGen,
      }
      this.watches.set(key, entry)
    }
    entry.refs += 1
    if (entry.watchId !== null) return entry.watchId
    if (entry.opening !== null) {
      entry.pending += 1
      return entry.opening
    }
    if (!this.isOpen) {
      entry.refs -= 1
      if (entry.refs <= 0) this.watches.delete(key)
      throw new ConnectionError('INTERNAL', 'connection is not open')
    }
    const target = entry
    const connGen = this.connGen
    target.connGen = connGen
    target.pending += 1
    const promise = this.request('fs.watch', { deviceId, path })
      .then(body => {
        target.opening = null
        target.pending = 0
        target.watchId = body.watchId
        target.connGen = connGen
        if (target.refs <= 0) {
          // 请求在途期间消费者已全部离开：迟到成功也要立即释放。
          this.releaseWatch(target)
        }
        return body.watchId
      })
      .catch(error => {
        target.opening = null
        // 等待这条在途请求的调用方都拿不到 watch，按 pending 回退引用。
        target.refs = Math.max(0, target.refs - target.pending)
        target.pending = 0
        if (target.refs <= 0 && this.watches.get(key) === target) this.watches.delete(key)
        throw error
      })
    target.opening = promise
    return promise
  }

  /** 关闭文件或标签时取消监听；最后一个消费者离开才真正释放。 */
  async unwatchFile(deviceId: string, path: string): Promise<void> {
    const key = watchKey(deviceId, path)
    const entry = this.watches.get(key)
    if (entry === undefined) return
    entry.refs = Math.max(0, entry.refs - 1)
    if (entry.refs > 0) return
    // 在途请求返回后再释放，避免丢失迟到成功的 watchId。
    if (entry.opening !== null) return
    this.releaseWatch(entry)
  }

  /** 从登记表移除并尽力向 gateway 发带 deviceId 的 fs.unwatch。 */
  private releaseWatch(entry: WatchEntry): void {
    const key = watchKey(entry.deviceId, entry.path)
    if (this.watches.get(key) === entry) this.watches.delete(key)
    const watchId = entry.watchId
    entry.watchId = null
    if (watchId === null) return
    if (!this.isOpen || this.connGen !== entry.connGen) return
    void this.request('fs.unwatch', { deviceId: entry.deviceId, watchId }).catch(() => undefined)
  }

  // -------------------------------------------------------------------------
  // git.*：状态、分块 diff、暂存与提交
  // -------------------------------------------------------------------------

  async gitStatus(deviceId: string, root: string): Promise<GitStatusResult> {
    return this.request('git.status', { deviceId, root })
  }

  async gitBranches(deviceId: string, root: string): Promise<UiResBody<'git.branches'>> {
    return this.request('git.branches', { deviceId, root })
  }

  async gitCheckout(deviceId: string, root: string, branch: string): Promise<void> {
    await this.request('git.checkout', { deviceId, root, branch })
  }

  async gitStage(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.request('git.stage', { deviceId, root, paths })
  }

  async gitUnstage(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.request('git.unstage', { deviceId, root, paths })
  }

  async gitDiscard(deviceId: string, root: string, paths: string[]): Promise<void> {
    await this.request('git.discard', { deviceId, root, paths })
  }

  async gitCommit(deviceId: string, root: string, message: string): Promise<void> {
    await this.request('git.commit', { deviceId, root, message })
  }

  /** git.diffBase 与 fs.read 一样分块拉取；ref 为 HEAD（对工作区）或 INDEX（对暂存区）。 */
  async gitDiffBase(
    deviceId: string,
    root: string,
    path: string,
    ref: 'HEAD' | 'INDEX',
  ): Promise<string> {
    const parts: Uint8Array[] = []
    let offset = 0
    for (;;) {
      const chunk = await this.request('git.diffBase', {
        deviceId,
        root,
        path,
        ref,
        offset,
      })
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      if (chunk.eof) break
      if (bytes.byteLength === 0) break
    }
    return new TextDecoder().decode(concatBytes(parts))
  }

  // -------------------------------------------------------------------------
  // chat.*：对话列表、发送、审批与带回放屏障的订阅
  // -------------------------------------------------------------------------

  async listChats(
    deviceId: string,
    options: { includeClosed?: boolean; includeArchived?: boolean; cursor?: string } = {},
  ): Promise<UiResBody<'chat.list'>> {
    const body: UiReqBody<'chat.list'> = { deviceId }
    if (options.includeClosed !== undefined) body.includeClosed = options.includeClosed
    if (options.includeArchived !== undefined) body.includeArchived = options.includeArchived
    if (options.cursor !== undefined) body.cursor = options.cursor
    return this.request('chat.list', body)
  }

  async createChat(
    deviceId: string,
    engine: ChatEngine,
    cwd: string,
    mode?: ChatMode,
  ): Promise<{ chatId: string }> {
    const body: UiReqBody<'chat.create'> = { deviceId, engine, cwd }
    if (mode !== undefined) body.mode = mode
    return this.request('chat.create', body)
  }

  async sendChat(
    deviceId: string,
    chatId: string,
    text: string,
    attachments?: ChatAttachment[],
  ): Promise<void> {
    const body: UiReqBody<'chat.send'> = { deviceId, chatId, text }
    if (attachments !== undefined && attachments.length > 0) body.attachments = attachments
    await this.request('chat.send', body)
  }

  async interruptChat(deviceId: string, chatId: string): Promise<void> {
    await this.request('chat.interrupt', { deviceId, chatId })
  }

  async approveChat(
    deviceId: string,
    chatId: string,
    requestId: string,
    decision: UiReqBody<'chat.approve'>['decision'],
    options: {
      /** chat.v3：提案审阅只回 proposalId，不回哈希。 */
      proposalId?: string
      /** chat.v3：拒绝时的修改意见。 */
      message?: string
      /** chat.v3：编辑后接受；只允许改提案开放编辑的正文。 */
      edited?: { proposalId: string; text: string }
      /** chat.v3 第三批：计划审阅批准后要切换到的目标模式。 */
      nextMode?: ChatMode
    } = {},
  ): Promise<void> {
    const body = {
      deviceId,
      chatId,
      requestId,
      decision,
      ...(options.proposalId === undefined ? {} : { proposalId: options.proposalId }),
      ...(options.message === undefined ? {} : { message: options.message }),
      ...(options.edited === undefined ? {} : { edited: options.edited }),
      ...(options.nextMode === undefined ? {} : { nextMode: options.nextMode }),
    } as UiReqBody<'chat.approve'>
    await this.request('chat.approve', body)
  }

  /**
   * chat.v3 发送：clientMessageId 由 Web 生成，input 是 prompt / command / shell 互斥联合。
   * 排队与中断通过 `delivery` 表达；未协商 chat.v3 时调用方必须走 {@link sendChat}。
   */
  async sendChatV3(
    deviceId: string,
    chatId: string,
    body: {
      clientMessageId: string
      input: ChatSendV3Input
      delivery?: ChatSendDelivery
      revertVersion?: number
    },
  ): Promise<void> {
    const request: UiReqBody<'chat.send'> = {
      deviceId,
      chatId,
      clientMessageId: body.clientMessageId,
      input: body.input,
    }
    if (body.delivery !== undefined) request.delivery = body.delivery
    if (body.revertVersion !== undefined) request.revertVersion = body.revertVersion
    await this.request('chat.send', request)
  }

  /** chat.v3：回答问题（逐题选择）或取消回答。 */
  async chatAnswer(
    deviceId: string,
    chatId: string,
    requestId: string,
    answer: { answers: Record<string, string[]> } | { cancel: true },
  ): Promise<void> {
    const body: UiReqBody<'chat.answer'> = { deviceId, chatId, requestId, ...answer }
    await this.request('chat.answer', body)
  }

  /** chat.v3：切换模型与可调项；失败时不改 current。 */
  async chatSetModel(
    deviceId: string,
    chatId: string,
    model: {
      model: string
      variant?: string
      effort?: string
      thinking?: boolean
    },
  ): Promise<void> {
    const body: UiReqBody<'chat.setModel'> = { deviceId, chatId, model: model.model }
    if (model.variant !== undefined) body.variant = model.variant
    if (model.effort !== undefined) body.effort = model.effort
    if (model.thinking !== undefined) body.thinking = model.thinking
    await this.request('chat.setModel', body)
  }

  /** chat.v3：编辑待发送队列项（cancel / steer / replace）。 */
  async chatQueueEdit(
    deviceId: string,
    chatId: string,
    clientMessageId: string,
    version: number,
    op: 'cancel' | 'steer' | 'replace',
    text?: string,
  ): Promise<void> {
    const body: UiReqBody<'chat.queueEdit'> = {
      deviceId,
      chatId,
      clientMessageId,
      version,
      op,
    }
    if (text !== undefined) body.text = text
    await this.request('chat.queueEdit', body)
  }

  async setChatMode(deviceId: string, chatId: string, mode: ChatMode): Promise<void> {
    await this.request('chat.setMode', { deviceId, chatId, mode })
  }

  /** chat.v3：只读目录；调用方据此判断当前对话支持哪些能力。 */
  async catalogChat(deviceId: string, chatId: string): Promise<UiResBody<'chat.catalog'>> {
    return this.request('chat.catalog', { deviceId, chatId })
  }

  /** chat.v3 第三批：从指定用户消息锚点分叉新对话（可选同时回退文件）。 */
  async chatFork(
    deviceId: string,
    chatId: string,
    body: { opId?: string; messageId: string; files?: boolean; rewindFiles?: boolean },
  ): Promise<UiResBody<'chat.fork'>> {
    const files = body.files ?? body.rewindFiles
    return this.request('chat.fork', {
      deviceId,
      chatId,
      opId: body.opId ?? newOpId(),
      messageId: body.messageId,
      ...(files === undefined ? {} : { files }),
    })
  }

  /** chat.v3 第三批：仅回退文件到指定用户消息之前（Claude 检查点）。 */
  async chatRewindFiles(
    deviceId: string,
    chatId: string,
    messageId: string,
    opId?: string,
  ): Promise<UiResBody<'chat.rewindFiles'>> {
    return this.request('chat.rewindFiles', {
      deviceId,
      chatId,
      opId: opId ?? newOpId(),
      messageId,
    })
  }

  /** chat.v3 第三批：OpenCode 暂存 / 撤销 / 提交回退。 */
  async chatRevert(
    deviceId: string,
    chatId: string,
    body: { opId?: string; op: 'stage' | 'clear' | 'commit'; messageId?: string; version?: number },
  ): Promise<UiResBody<'chat.revert'>> {
    return this.request('chat.revert', {
      deviceId,
      chatId,
      opId: body.opId ?? newOpId(),
      op: body.op,
      ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
      ...(body.version === undefined ? {} : { version: body.version }),
    })
  }

  /** chat.v3 第三批：主动触发上下文压缩。 */
  async chatCompact(deviceId: string, chatId: string): Promise<UiResBody<'chat.compact'>> {
    return this.request('chat.compact', { deviceId, chatId })
  }

  /** chat.v3 第三批：重命名对话。 */
  async chatRename(
    deviceId: string,
    chatId: string,
    title: string,
  ): Promise<UiResBody<'chat.rename'>> {
    return this.request('chat.rename', { deviceId, chatId, title })
  }

  /** chat.v3 第三批：归档 / 取消归档已结束的对话。 */
  async chatArchive(
    deviceId: string,
    chatId: string,
    archived: boolean,
  ): Promise<UiResBody<'chat.archive'>> {
    return this.request('chat.archive', { deviceId, chatId, archived })
  }

  /** chat.v3 第三批：会话内 MCP 状态查询、启停与重连。 */
  async chatMcp(
    deviceId: string,
    chatId: string,
    body: { op: 'status' | 'toggle' | 'reconnect'; name?: string; enabled?: boolean },
  ): Promise<UiResBody<'chat.mcp'>> {
    return this.request('chat.mcp', {
      deviceId,
      chatId,
      op: body.op,
      ...(body.name === undefined ? {} : { name: body.name }),
      ...(body.enabled === undefined ? {} : { enabled: body.enabled }),
    })
  }

  /** chat.v3 第三批：导出当前对话为 blob，再经 fetchChatBlobText 下载。 */
  async chatExport(
    deviceId: string,
    chatId: string,
    format: 'markdown' | 'json',
  ): Promise<UiResBody<'chat.export'>> {
    return this.request('chat.export', { deviceId, chatId, format })
  }

  /** chat.v3 第三批：按轮次或整会话汇总文件 diff。 */
  async chatDiff(
    deviceId: string,
    chatId: string,
    body: { scope: 'turn' | 'chat'; messageId?: string },
  ): Promise<UiResBody<'chat.diff'>> {
    return this.request('chat.diff', {
      deviceId,
      chatId,
      scope: body.scope,
      ...(body.messageId === undefined ? {} : { messageId: body.messageId }),
    })
  }

  /** chat.v3 第三批：只读分页拉取子会话历史消息。 */
  async chatChildHistory(
    deviceId: string,
    chatId: string,
    body: { childRef: string; cursor?: string },
  ): Promise<UiResBody<'chat.childHistory'>> {
    return this.request('chat.childHistory', {
      deviceId,
      chatId,
      childRef: body.childRef,
      ...(body.cursor === undefined ? {} : { cursor: body.cursor }),
    })
  }

  /** chat.v3：按 seq 向前分页加载更早的完整事件流（不丢工具卡、改动与思考块）。 */
  async chatHistory(
    deviceId: string,
    chatId: string,
    body: { beforeSeq: number; limitTurns?: number },
  ): Promise<UiResBody<'chat.history'>> {
    return this.request('chat.history', {
      deviceId,
      chatId,
      beforeSeq: body.beforeSeq,
      ...(body.limitTurns === undefined ? {} : { limitTurns: body.limitTurns }),
    })
  }

  async getChatBlobChunk(
    deviceId: string,
    chatId: string,
    blobId: string,
    offset: number,
    length: number,
  ): Promise<UiResBody<'chat.blobGet'>> {
    return this.request('chat.blobGet', { deviceId, chatId, blobId, offset, length })
  }

  /**
   * chat.v3：按 ≤512 KiB 的块读取完整 blob。`onProgress` 每块回报一次；
   * `signal` 只停止本窗口的读取，不影响设备上的任务。
   */
  async fetchChatBlob(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    } = {},
  ): Promise<Uint8Array> {
    const parts: Uint8Array[] = []
    let offset = 0
    while (offset < blobRef.bytes) {
      if (isAborted(options.signal)) throw abortError()
      const length = Math.min(MAX_CHAT_BLOB_CHUNK_BYTES, blobRef.bytes - offset)
      const chunk = await this.getChatBlobChunk(deviceId, chatId, blobRef.blobId, offset, length)
      if (isAborted(options.signal)) throw abortError()
      const bytes = base64ToBytes(chunk.data)
      parts.push(bytes)
      offset += bytes.byteLength
      options.onProgress?.(offset, blobRef.bytes)
      if (chunk.eof || bytes.byteLength === 0) break
    }
    return concatBytes(parts)
  }

  /** chat.v3：读取完整 blob 并按 UTF-8 解码（工具输出是文本）。 */
  async fetchChatBlobText(
    deviceId: string,
    chatId: string,
    blobRef: ChatBlobRef,
    options: {
      onProgress?: (received: number, total: number) => void
      signal?: AbortSignal
    } = {},
  ): Promise<string> {
    const bytes = await this.fetchChatBlob(deviceId, chatId, blobRef, options)
    return new TextDecoder().decode(bytes)
  }

  async closeChat(deviceId: string, chatId: string): Promise<void> {
    const key = chatKey(deviceId, chatId)
    const entry = this.chatSubs.get(key)
    if (entry !== undefined) this.releaseChatEntry(entry)
    await this.request('chat.close', { deviceId, chatId })
  }

  /**
   * 订阅对话。`fromSeq` 为窗口已连续应用的 seq；首次订阅传 0。
   * 回执前收到的实时帧会暂存，回放完成后再合并（B3）。
   */
  async subscribeChat(
    deviceId: string,
    chatId: string,
    fromSeq: number,
  ): Promise<ChatSubscribeResponse> {
    const key = chatKey(deviceId, chatId)
    let entry = this.chatSubs.get(key)
    if (entry === undefined) {
      entry = {
        deviceId,
        chatId,
        lastApplied: fromSeq,
        subscriptionId: null,
        replayTo: 0,
        phase: 'idle',
        gen: 0,
        connGen: this.connGen,
        summary: null,
        buffered: new Map(),
        resubscribeTimer: null,
      }
      this.chatSubs.set(key, entry)
    }
    return this.startChatSubscribe(entry, fromSeq, true)
  }

  /** 只停止推送，不影响设备上的 host。 */
  async unsubscribeChat(deviceId: string, chatId: string): Promise<void> {
    const key = chatKey(deviceId, chatId)
    const entry = this.chatSubs.get(key)
    if (entry !== undefined) this.releaseChatEntry(entry)
    if (!this.isOpen) return
    await this.request('chat.unsubscribe', { deviceId, chatId })
  }

  private releaseChatEntry(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) clearTimeout(entry.resubscribeTimer)
    entry.resubscribeTimer = null
    entry.buffered.clear()
    const key = chatKey(entry.deviceId, entry.chatId)
    if (this.chatSubs.get(key) === entry) this.chatSubs.delete(key)
  }

  private startChatSubscribe(
    entry: ChatSubscriptionEntry,
    fromSeq: number,
    reset: boolean,
  ): Promise<ChatSubscribeResponse> {
    if (!this.isOpen) return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    if (entry.resubscribeTimer !== null) {
      clearTimeout(entry.resubscribeTimer)
      entry.resubscribeTimer = null
    }
    if (reset) {
      entry.lastApplied = fromSeq
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.summary = null
    }
    entry.buffered.clear()
    const gen = ++entry.gen
    entry.connGen = this.connGen
    entry.phase = 'subscribing'
    const body: UiReqBody<'chat.subscribe'> = {
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      fromSeq: entry.lastApplied,
    }
    if (entry.subscriptionId !== null) body.subscriptionId = entry.subscriptionId
    return this.request('chat.subscribe', body).then(
      response => {
        if (this.isCurrentChatEntry(entry, gen)) this.acceptChatAck(entry, response)
        return response
      },
      (error: unknown) => {
        if (this.isCurrentChatEntry(entry, gen)) {
          entry.phase = 'idle'
          entry.subscriptionId = null
          this.emit({
            type: 'chat-subscribe-failed',
            deviceId: entry.deviceId,
            chatId: entry.chatId,
            error: asError(error),
          })
        }
        throw error
      },
    )
  }

  private isCurrentChatEntry(entry: ChatSubscriptionEntry, gen: number): boolean {
    return (
      this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) === entry &&
      entry.gen === gen &&
      entry.connGen === this.connGen &&
      this.isOpen
    )
  }

  private acceptChatAck(
    entry: ChatSubscriptionEntry,
    response: ChatSubscribeResponse,
  ): void {
    entry.subscriptionId = response.subscriptionId
    entry.summary = response.summary
    entry.replayTo = response.replayTo
    entry.phase = entry.lastApplied >= response.replayTo ? 'live' : 'replaying'
    this.emit({
      type: 'chat-subscribed',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      subscriptionId: response.subscriptionId,
      summary: response.summary,
      replayTo: response.replayTo,
    })
    if (entry.phase === 'live') this.markChatLive(entry)
    this.flushChatBuffer(entry)
  }

  private markChatLive(entry: ChatSubscriptionEntry): void {
    this.emit({ type: 'chat-live', deviceId: entry.deviceId, chatId: entry.chatId })
  }

  private handleChatEvent(payload: unknown): void {
    const body = payload as {
      deviceId: string
      chatId: string
      seq: number
      event: ChatStreamEvent
      subscriptionId?: string
    }
    const entry = this.chatSubs.get(chatKey(body.deviceId, body.chatId))
    if (entry === undefined || entry.connGen !== this.connGen) return
    const frame: ChatFrame = body
    if (body.subscriptionId !== undefined) {
      // 定向回放帧只接受当前订阅代次；旧代次/其他窗口的帧不得改状态。
      if (entry.subscriptionId === null || entry.subscriptionId !== body.subscriptionId) return
      if (entry.phase === 'subscribing') {
        this.bufferChatFrame(entry, frame)
        return
      }
      this.applyChatFrame(entry, frame)
      return
    }
    // 实时帧：回执/回放完成前按 seq 暂存，完成后合并。
    if (entry.phase !== 'live') {
      this.bufferChatFrame(entry, frame)
      return
    }
    this.applyChatFrame(entry, frame)
  }

  private bufferChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    entry.buffered.set(frame.seq, frame)
    // 防御异常对端：限制暂存上限，避免断线期间无限增长。
    if (entry.buffered.size > 2048) {
      const oldest = entry.buffered.keys().next().value
      if (oldest !== undefined) entry.buffered.delete(oldest)
    }
  }

  private applyChatFrame(entry: ChatSubscriptionEntry, frame: ChatFrame): void {
    if (frame.event.type === 'snapshot') {
      if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) return
      entry.lastApplied = Math.max(entry.lastApplied, frame.seq, frame.event.baseSeq)
      this.emit({
        type: 'chat-event',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        seq: frame.seq,
        event: frame.event,
      })
      this.finishChatFrame(entry)
      return
    }
    if (frame.seq <= entry.lastApplied) return
    if (frame.seq !== entry.lastApplied + 1) {
      this.scheduleChatResubscribe(entry)
      return
    }
    entry.lastApplied = frame.seq
    this.emit({
      type: 'chat-event',
      deviceId: entry.deviceId,
      chatId: entry.chatId,
      seq: frame.seq,
      event: frame.event,
    })
    this.finishChatFrame(entry)
  }

  private finishChatFrame(entry: ChatSubscriptionEntry): void {
    if (entry.phase === 'replaying' && entry.lastApplied >= entry.replayTo) {
      entry.phase = 'live'
      this.markChatLive(entry)
      this.flushChatBuffer(entry)
    }
  }

  private flushChatBuffer(entry: ChatSubscriptionEntry): void {
    if (entry.buffered.size === 0) return
    const frames = [...entry.buffered.values()].sort((left, right) => left.seq - right.seq)
    for (const frame of frames) {
      if (entry.buffered.get(frame.seq) !== frame) continue
      // 回放尚未结束时，实时帧（seq > replayTo）继续等待。
      if (
        entry.phase === 'replaying' &&
        frame.seq > entry.replayTo &&
        frame.event.type !== 'snapshot'
      ) {
        break
      }
      if (frame.event.type === 'snapshot') {
        if (frame.event.baseSeq <= entry.lastApplied && frame.seq <= entry.lastApplied) {
          entry.buffered.delete(frame.seq)
          continue
        }
      } else if (frame.seq <= entry.lastApplied) {
        entry.buffered.delete(frame.seq)
        continue
      } else if (frame.seq !== entry.lastApplied + 1) {
        this.scheduleChatResubscribe(entry)
        return
      }
      entry.buffered.delete(frame.seq)
      this.applyChatFrame(entry, frame)
      if (entry.phase === 'subscribing') return
    }
  }

  private scheduleChatResubscribe(entry: ChatSubscriptionEntry): void {
    if (entry.resubscribeTimer !== null) return
    entry.resubscribeTimer = setTimeout(() => {
      entry.resubscribeTimer = null
      if (!this.isOpen) return
      if (this.chatSubs.get(chatKey(entry.deviceId, entry.chatId)) !== entry) return
      entry.buffered.clear()
      void this.startChatSubscribe(entry, entry.lastApplied, false).catch(() => undefined)
    }, 0)
  }

  // -------------------------------------------------------------------------
  // /api/projects：项目列表走 REST（写操作由 hub 推送全量列表同步到各窗口）
  // -------------------------------------------------------------------------

  /** GET /api/projects；旧 hub 返回 404 时得到 `supported:false`，不当作空列表。 */
  async listProjects(): Promise<ProjectListResult> {
    try {
      const response = await this.restRequest('GET', '/api/projects')
      const body = await this.parseRest(projectListResponseSchema, response, 'GET /api/projects')
      return { supported: true, projects: body.projects }
    } catch (error) {
      if (error instanceof RestRequestError && error.status === 404) return { supported: false }
      throw error
    }
  }

  /** POST /api/projects（幂等）。404 多为设备不存在，按错误抛出。 */
  async addProject(deviceId: string, path: string): Promise<Project> {
    const response = await this.restRequest('POST', '/api/projects', { deviceId, path })
    const body = await this.parseRest(createProjectResponseSchema, response, 'POST /api/projects')
    return body.project
  }

  /** DELETE /api/projects：只解除归属，不结束会话；不存在也成功。 */
  async removeProject(deviceId: string, path: string): Promise<void> {
    const response = await this.restRequest('DELETE', '/api/projects', { deviceId, path })
    await this.parseRest(deleteProjectResponseSchema, response, 'DELETE /api/projects')
  }

  private async restRequest(method: string, path: string, body?: unknown): Promise<Response> {
    let response: Response
    try {
      response = await this.fetchImpl(path, {
        method,
        credentials: 'include',
        headers: body === undefined ? undefined : { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      })
    } catch {
      throw new RestRequestError(0, 'INTERNAL', `network request failed: ${method} ${path}`)
    }

    if (!response.ok) {
      let code: ErrorCode =
        response.status === 401
          ? 'UNAUTHORIZED'
          : response.status === 404
            ? 'NOT_FOUND'
            : 'INTERNAL'
      try {
        const parsed = apiErrorResponseSchema.safeParse(await response.json())
        if (parsed.success) code = parsed.data.error.code
      } catch {
        // 错误体不是 JSON 时按状态码处理。
      }
      throw new RestRequestError(response.status, code, `request failed: ${method} ${path}`)
    }
    return response
  }

  private async parseRest<T>(
    schema: SchemaLike<T>,
    response: Response,
    what: string,
  ): Promise<T> {
    let payload: unknown
    try {
      payload = await response.json()
    } catch {
      throw new RestRequestError(response.status, 'INTERNAL', `invalid JSON in ${what}`)
    }
    const parsed = schema.safeParse(payload)
    if (!parsed.success) {
      throw new RestRequestError(response.status, 'INTERNAL', `unexpected response for ${what}`)
    }
    return parsed.data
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
    this.connGen += 1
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
        for (const entry of this.terminals.values()) {
          if (entry.channel === null && entry.viewAttached) void this.openTerminal(entry.key)
        }
      })
      .catch(() => {
        // 订阅失败时连接状态仍由后续帧/关闭事件决定。
      })
  }

  private resume(): void {
    const connGen = this.connGen
    const targets: TerminalEntry[] = []
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status) || !entry.viewAttached) continue
      this.setTerminalChannel(entry, null)
      entry.opening = false
      entry.status = 'reconnecting'
      entry.attachGen = ++this.nextAttachGen
      entry.connGen = connGen
      targets.push(entry)
      this.emit({ type: 'terminal', key: entry.key, status: entry.status })
    }
    const terminals = targets.map(entry => ({
      deviceId: entry.deviceId,
      session: entry.session,
      cols: entry.cols,
      rows: entry.rows,
    }))
    const requestedWatches = new Set<string>()
    for (const [key, watch] of this.watches) {
      if (watch.refs <= 0 && watch.opening === null) {
        this.watches.delete(key)
        continue
      }
      watch.watchId = null
      if (watch.refs > 0) requestedWatches.add(key)
    }
    const watches = [...requestedWatches].map(key => {
      const watch = this.watches.get(key)
      return { deviceId: watch?.deviceId ?? '', path: watch?.path ?? '' }
    })
    const chatGenerations = new Map<string, number>()
    const chats: UiReqBody<'resume'>['chats'] = []
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer)
        entry.resubscribeTimer = null
      }
      entry.buffered.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.phase = 'subscribing'
      entry.connGen = connGen
      const gen = ++entry.gen
      chatGenerations.set(chatKey(entry.deviceId, entry.chatId), gen)
      chats.push({ deviceId: entry.deviceId, chatId: entry.chatId, fromSeq: entry.lastApplied })
    }
    const body: UiReqBody<'resume'> = {}
    if (terminals.length > 0) body.terminals = terminals
    if (watches.length > 0) body.watches = watches
    if (chats.length > 0) body.chats = chats
    const generations = new Map(targets.map(entry => [entry.key, entry.attachGen]))
    void this.request('resume', body)
      .then(response =>
        this.applyResume(response, generations, requestedWatches, connGen, chatGenerations),
      )
      .catch(() => {
        for (const entry of this.chatSubs.values()) {
          if (entry.connGen !== connGen || entry.phase !== 'subscribing') continue
          entry.phase = 'idle'
          this.emit({
            type: 'chat-subscribe-failed',
            deviceId: entry.deviceId,
            chatId: entry.chatId,
            error: { code: 'INTERNAL', message: 'resume failed' },
          })
        }
        for (const entry of targets) {
          const current = this.terminals.get(entry.key)
          if (current !== entry || entry.attachGen !== generations.get(entry.key)) continue
          if (!isResumable(entry.status)) continue
          entry.status = 'reconnecting'
          this.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
        }
      })
  }

  private applyResume(
    body: UiResBody<'resume'>,
    generations: Map<string, number>,
    requestedWatches: Set<string>,
    connGen: number,
    chatGenerations: Map<string, number>,
  ): void {
    this.rememberDevices(body.devices)
    this.emit({ type: 'devices', devices: body.devices })
    this.emit({ type: 'updates', updates: body.updates })

    const handled = new Set<string>()
    for (const terminal of body.terminals) {
      const key = terminalKey(terminal.deviceId, terminal.session)
      const entry = this.currentAttach(key, generations, connGen)
      if (entry === undefined) {
        // 等待期间已无主（或已被更新的 attach 取代）：在原连接仍有效时归还 channel。
        this.closeStaleChannel(terminal.channel, connGen)
        continue
      }
      handled.add(key)
      this.setTerminalChannel(entry, terminal.channel)
      entry.status = 'ok'
      entry.opening = false
      this.emit({ type: 'terminal', key, status: 'ok', channel: terminal.channel })
    }

    for (const terminal of body.failedTerminals ?? []) {
      const key = terminalKey(terminal.deviceId, terminal.session)
      const entry = this.currentAttach(key, generations, connGen)
      // 迟到失败不得把新实例标为断线。
      if (entry === undefined) continue
      handled.add(key)
      this.setTerminalChannel(entry, null)
      entry.status = statusForFailedTerminal(terminal.error)
      entry.opening = false
      this.emit({ type: 'terminal', key, status: entry.status, error: terminal.error })
    }

    for (const [key, attachGen] of generations) {
      const entry = this.terminals.get(key)
      if (entry === undefined || entry.attachGen !== attachGen || entry.connGen !== connGen) continue
      if (handled.has(key)) continue
      this.setTerminalChannel(entry, null)
      entry.status = this.deviceOnline.get(entry.deviceId) === false ? 'offline' : 'reconnecting'
      entry.opening = false
      this.emit({ type: 'terminal', key, status: entry.status })
      if (
        entry.status === 'reconnecting' &&
        this.deviceOnline.get(entry.deviceId) !== false &&
        this.connGen === connGen
      ) {
        void this.openTerminal(key)
      }
    }

    for (const watch of body.watches ?? []) {
      const key = watchKey(watch.deviceId, watch.path)
      const entry = this.watches.get(key)
      if (entry === undefined || entry.refs <= 0 || entry.opening !== null) {
        // 迟到/无主的成功 watch：立即释放，避免 broker 侧泄漏。
        this.closeStaleWatch(watch.deviceId, watch.watchId, connGen)
        continue
      }
      entry.watchId = watch.watchId
      entry.connGen = connGen
    }

    for (const failed of body.failedWatches ?? []) {
      const key = watchKey(failed.deviceId, failed.path)
      if (!requestedWatches.has(key)) continue
      const entry = this.watches.get(key)
      if (entry === undefined) continue
      this.watches.delete(key)
      this.emit({ type: 'fs-watch-failed', deviceId: entry.deviceId, path: entry.path, error: failed.error })
    }

    for (const chat of body.chats ?? []) {
      const key = chatKey(chat.deviceId, chat.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      if (entry.connGen !== connGen || connGen !== this.connGen) continue
      this.acceptChatAck(entry, {
        subscriptionId: chat.subscriptionId,
        summary: chat.summary,
        replayTo: chat.replayTo,
      })
    }

    for (const failed of body.failedChats ?? []) {
      const key = chatKey(failed.deviceId, failed.chatId)
      const entry = this.chatSubs.get(key)
      if (entry === undefined) continue
      if (entry.gen !== chatGenerations.get(key)) continue
      entry.phase = 'idle'
      entry.subscriptionId = null
      this.emit({
        type: 'chat-subscribe-failed',
        deviceId: entry.deviceId,
        chatId: entry.chatId,
        error: failed.error,
      })
    }
  }

  /** 只接受本次 resume 发起、且仍是同一入口/同一连接代次的终端。 */
  private currentAttach(
    key: string,
    generations: Map<string, number>,
    connGen: number,
  ): TerminalEntry | undefined {
    const entry = this.terminals.get(key)
    if (entry === undefined) return undefined
    if (entry.attachGen !== generations.get(key)) return undefined
    if (entry.connGen !== connGen || connGen !== this.connGen) return undefined
    return entry
  }

  private closeStaleChannel(channel: number, connGen: number): void {
    if (!this.isOpen || this.connGen !== connGen) return
    void this.request('term.close', { channel }).catch(() => undefined)
  }

  private closeStaleWatch(deviceId: string, watchId: string, connGen: number): void {
    if (!this.isOpen || this.connGen !== connGen) return
    void this.request('fs.unwatch', { deviceId, watchId }).catch(() => undefined)
  }

  private rememberDevices(devices: DeviceSummary[]): void {
    for (const device of devices) this.deviceOnline.set(device.deviceId, device.status === 'online')
  }

  private async openTerminal(key: string): Promise<void> {
    const entry = this.terminals.get(key)
    if (entry === undefined || entry.opening || !this.isOpen || !entry.viewAttached) return
    const attachGen = ++this.nextAttachGen
    const connGen = this.connGen
    entry.attachGen = attachGen
    entry.connGen = connGen
    entry.opening = true
    entry.status = 'connecting'
    this.emit({ type: 'terminal', key, status: 'connecting' })
    // 记下 term.open 携带的尺寸；打开期间 fit 出来的新尺寸只缓存不发，
    // 等 channel 绑定后若已变化再补发一次，避免丢最后一次 resize。
    const openCols = entry.cols
    const openRows = entry.rows
    try {
      const body = (await this.request('term.open', {
        deviceId: entry.deviceId,
        session: entry.session,
        cols: entry.cols,
        rows: entry.rows,
      })) as UiResBody<'term.open'>
      const current = this.terminals.get(key)
      const stale =
        current === undefined ||
        current !== entry ||
        current.attachGen !== attachGen ||
        current.connGen !== connGen
      if (stale) {
        // 打开过程中标签已关闭或被更新的 attach 取代：把刚分配的 channel 还回去。
        this.closeStaleChannel(body.channel, connGen)
        return
      }
      this.setTerminalChannel(current, body.channel)
      current.status = 'ok'
      current.opening = false
      this.emit({ type: 'terminal', key, status: 'ok', channel: body.channel })
      if (current.cols !== openCols || current.rows !== openRows) {
        // 只发给刚通过代次校验的 channel；随后更晚的 resize 会正常走 resizeTerminal。
        void this.request('term.resize', {
          channel: body.channel,
          cols: current.cols,
          rows: current.rows,
        }).catch(() => undefined)
      }
    } catch (error) {
      const failure = asError(error)
      const current = this.terminals.get(key)
      const stale =
        current === undefined ||
        current !== entry ||
        current.attachGen !== attachGen ||
        current.connGen !== connGen
      // 迟到失败不得把新实例标为断线。
      if (stale) return
      current.opening = false
      this.setTerminalChannel(current, null)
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
      case 'projects': {
        const { projects } = body as { projects: Project[] }
        this.emit({ type: 'projects', projects })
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
        const entry = this.terminalsByChannel.get(closed.channel)
        if (entry === undefined) return
        this.setTerminalChannel(entry, null)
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
      case 'fs.changed': {
        const changed = body as { deviceId: string; watchId: string; path: string; kind: FileChangeKind }
        this.emit({
          type: 'fs-changed',
          deviceId: changed.deviceId,
          watchId: changed.watchId,
          path: changed.path,
          kind: changed.kind,
        })
        break
      }
      case 'device.removed': {
        const { deviceId } = body as { deviceId: string }
        this.deviceOnline.delete(deviceId)
        this.emit({ type: 'device-removed', deviceId })
        break
      }
      case 'chat.event': {
        this.handleChatEvent(body)
        break
      }
      case 'chats.changed': {
        const { deviceId } = body as { deviceId: string }
        this.emit({ type: 'chats-changed', deviceId })
        break
      }
      case 'agentConfig.changed': {
        const { rev } = body as UiEvtBody<'agentConfig.changed'>
        this.emit({ type: 'agent-config-changed', rev })
        break
      }
      case 'agentConfig.deviceStatus': {
        const status = body as UiEvtBody<'agentConfig.deviceStatus'>
        this.emit({
          type: 'agent-config-device-status',
          deviceId: status.deviceId,
          ...(status.appliedRev === undefined ? {} : { appliedRev: status.appliedRev }),
          ...(status.pendingRev === undefined ? {} : { pendingRev: status.pendingRev }),
          ...(status.error === undefined ? {} : { error: status.error }),
        })
        break
      }
      case 'engines.status': {
        const status = body as { deviceId: string; engines: EngineStatusMap }
        this.emit({
          type: 'engines-status',
          deviceId: status.deviceId,
          engines: status.engines,
        })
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
        entry.viewAttached &&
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
    const entry = this.terminalsByChannel.get(decoded.channelId)
    if (entry === undefined) return
    const direct = this.terminalDataListeners.get(entry.key)
    if (direct !== undefined && direct.size > 0) {
      for (const listener of [...direct]) listener(decoded.payload)
      return
    }
    this.emit({ type: 'terminal-data', key: entry.key, data: decoded.payload })
  }

  private handleClose(): void {
    this.socket = undefined
    this.connGen += 1
    this.rejectPending()
    if (this.disposed) return
    for (const entry of this.terminals.values()) {
      if (!isResumable(entry.status)) continue
      this.setTerminalChannel(entry, null)
      entry.opening = false
      entry.status = 'reconnecting'
      this.emit({ type: 'terminal', key: entry.key, status: 'reconnecting' })
    }
    for (const watch of this.watches.values()) watch.watchId = null
    for (const entry of this.chatSubs.values()) {
      if (entry.resubscribeTimer !== null) {
        clearTimeout(entry.resubscribeTimer)
        entry.resubscribeTimer = null
      }
      entry.buffered.clear()
      entry.subscriptionId = null
      entry.replayTo = 0
      entry.phase = 'idle'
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

function newOpId(): string {
  const cryptoApi = (globalThis as { crypto?: { randomUUID?: () => string } }).crypto
  if (typeof cryptoApi?.randomUUID === 'function') {
    return cryptoApi.randomUUID()
  }
  return `op-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}

export function defaultSocketFactory(url: string): SocketLike {
  return new WebSocket(url) as unknown as SocketLike
}
