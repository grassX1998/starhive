import { readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { join } from 'node:path'

import {
  HOST_PROTO,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  chatIdSchema,
  chatSendBodySchema,
  chatSetModeBodySchema,
  isChatModeFor,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatEngine,
  type ChatEvent,
  type ChatMessage,
  type ChatMode,
  type ChatSummary,
  type ErrorCode,
  type HostHello,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import {
  generateHostInstance,
  fitApprovalRequest,
  isHostLockConflict,
  nextApprovalRequestId,
  planRecoveryExpirations,
  type AdapterApprovalEvent,
  type HostLockFile,
} from './approvals.js'
import type {
  AdapterEvent,
  EngineAdapter,
  EngineAdapterFactory,
  EngineRuntime,
  EngineRuntimeUnavailable,
} from './contracts.js'
import { ChatOpError } from './errors.js'
import {
  appendChatEvent,
  appendChatEvents,
  buildChatSnapshot,
  buildChatSummary,
  chatLogSize,
  compactChatLog,
  ensureChatDir,
  isApprovalDecision,
  loadChatState,
  readChatMeta,
  writeChatMeta,
  type ChatApprovalRequestEvent,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from './log.js'
import { chatSocketPath } from './socket-path.js'
import { createEngineAdapter } from './adapters/index.js'
import {
  decodeHostLines,
  encodeHostLine,
  isRecord,
  type BrokerToHostMessage,
  type ChatApproveInput,
  type ChatHostOp,
  type ChatSendInput,
  type ChatSetModeInput,
  type ChatSnapshotResult,
  type HostToBrokerMessage,
} from './wire.js'

export interface AgentHostOptions {
  chatId: string
  root: string
  socketPath?: string
  /** 默认 stub；W3 由三个真实引擎替换。 */
  adapterFactory?: EngineAdapterFactory
  logger?: Logger
  random?: () => number
  connectRetryMs?: number
  /** 测试可关闭锁校验（进程内反复启动同一 chat 时）。 */
  checkLock?: boolean
  freshLockMs?: number
  compactBytes?: number
  onClosed?: () => void
}

export interface AgentHostHandle {
  done: Promise<void>
  /** 模拟 host 物理死亡：不写 endedAt、不 expire 未决审批，直接断 socket。 */
  hardStop(): void
  readonly instance: string | null
}

interface PendingApproval {
  request: ChatApprovalRequestEvent
  nativeRef: string
}

const HOST_LOCK_FILE = 'host.lock'
const HOST_RECOVERY_NOTE = 'host 重启，请求已失效'
const HOST_EXIT_NOTE = 'host 已退出'

/**
 * agent-host 进程：每个对话一个，持有唯一的事件写权限。
 *
 * - 先写 `<root>/state/chats/<chatId>/events.jsonl`（fsync）再发布；seq 单调。
 * - 运行时（含密钥）只经私有 socket 的 `runtime` 消息接收。
 * - 审批单写者：requestId=`<hostInstance>-<n>`，第一个有效决定原子消费。
 */
class AgentHostRuntime {
  private readonly options: AgentHostOptions
  private readonly logger: Logger
  private readonly socketPath: string
  private readonly abort = new AbortController()

  private meta: ChatMeta | null = null
  private state: ReconstructedChat | null = null
  private lastSeq = 0
  private instance = ''
  private pending = new Map<string, PendingApproval>()
  private approvalCounter = 0
  private adapter: EngineAdapter | null = null
  private adapterStarted = false
  private adapterReady: Promise<void> | null = null
  private runtimeUnavailableReported = false
  private turnId: string | undefined
  private socket: Socket | null = null
  private writeChain: Promise<void> = Promise.resolve()
  private opChain: Promise<void> = Promise.resolve()
  private closed = false
  private hardStopped = false

  constructor(options: AgentHostOptions) {
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.socketPath = options.socketPath ?? chatSocketPath(options.root, options.chatId)
  }

  get hostInstance(): string | null {
    return this.instance.length > 0 ? this.instance : null
  }

  hardStop(): void {
    this.hardStopped = true
    this.closed = true
    this.abort.abort()
    void this.adapter?.close().catch(() => undefined)
    this.adapter = null
    this.socket?.destroy()
  }

  async run(): Promise<void> {
    if (!chatIdSchema.safeParse(this.options.chatId).success) {
      throw new Error(`invalid chatId: ${this.options.chatId}`)
    }
    const meta = await readChatMeta(this.options.root, this.options.chatId)
    if (meta === null) throw new Error(`chat meta not found: ${this.options.chatId}`)
    this.meta = meta
    // 快照基底 + 尾日志：压缩崩溃窗口里快照可能领先于 meta，也可能尾部仍含 ≤ baseSeq 的旧事件。
    const loaded = await loadChatState(this.options.root, meta)
    this.state = loaded.state
    this.lastSeq = loaded.state.lastSeq
    for (const [requestId, request] of this.state.pending) {
      this.pending.set(requestId, { request, nativeRef: '' })
    }

    this.instance = generateHostInstance(
      [
        ...this.state.approvalPrefixes,
        ...meta.hostInstances.map(item => item.instance),
      ],
      this.options.random,
    )

    await this.checkLock()
    await this.writeLock()

    // 恢复：上个 host 遗留的待审批 → expired（不是拒绝）；已决定但原生未确认 → 「结果未知」。
    const recovery = planRecoveryExpirations({
      startSeq: this.lastSeq,
      pending: this.state.pending,
      pendingNativeConfirms: meta.pendingNativeConfirms,
      note: HOST_RECOVERY_NOTE,
    })
    if (recovery.entries.length > 0) {
      await appendChatEvents(this.options.root, meta.chatId, recovery.entries)
      for (const entry of recovery.entries) this.applyEvent(entry.seq, entry.event)
      this.publishMany(recovery.entries)
    }

    meta.pendingNativeConfirms = recovery.pendingNativeConfirms
    meta.hostInstances.push({ instance: this.instance, startedAt: new Date().toISOString() })
    meta.updatedAt = new Date().toISOString()
    await writeChatMeta(this.options.root, meta)

    while (!this.closed && !this.hardStopped) {
      await this.connectOnce()
      if (this.closed || this.hardStopped) break
      await this.delay(this.options.connectRetryMs ?? 250)
    }

    if (!this.hardStopped) await this.finishGracefully()
  }

  // -------------------------------------------------------------------------
  // 锁与元数据
  // -------------------------------------------------------------------------

  private lockPath(): string {
    return join(this.options.root, 'state', 'chats', this.options.chatId, HOST_LOCK_FILE)
  }

  private async readLock(): Promise<HostLockFile | null> {
    try {
      const raw = JSON.parse(await readFile(this.lockPath(), 'utf8')) as unknown
      if (!isRecord(raw)) return null
      if (typeof raw.pid !== 'number' || typeof raw.instance !== 'string') return null
      if (typeof raw.startedAt !== 'string') return null
      return { pid: raw.pid, instance: raw.instance, startedAt: raw.startedAt }
    } catch {
      return null
    }
  }

  private async checkLock(): Promise<void> {
    if (this.options.checkLock === false) return
    const lock = await this.readLock()
    if (isHostLockConflict(lock, process.pid, Date.now(), this.options.freshLockMs ?? 10_000)) {
      throw new Error(`another agent-host is alive for ${this.options.chatId}`)
    }
  }

  private async writeLock(): Promise<void> {
    await ensureChatDir(this.options.root, this.options.chatId)
    const path = this.lockPath()
    const temp = `${path}.tmp-${process.pid}`
    const lock: HostLockFile = {
      pid: process.pid,
      instance: this.instance,
      startedAt: new Date().toISOString(),
    }
    await writeFile(temp, `${JSON.stringify(lock)}\n`, { mode: 0o600 })
    await rename(temp, path)
  }

  private async removeLock(): Promise<void> {
    try {
      await unlink(this.lockPath())
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        this.logger.warn(`failed to remove host lock: ${(error as Error).message}`)
      }
    }
  }

  private touchMeta(): void {
    if (this.meta === null) return
    this.meta.updatedAt = new Date().toISOString()
  }

  private async persistMeta(): Promise<void> {
    if (this.meta === null) return
    await writeChatMeta(this.options.root, this.meta)
  }

  // -------------------------------------------------------------------------
  // 事件写入与发布
  // -------------------------------------------------------------------------

  private applyEvent(seq: number, event: ChatEvent): void {
    const state = this.state
    if (state === null) return
    state.lastSeq = Math.max(state.lastSeq, seq)
    this.lastSeq = Math.max(this.lastSeq, seq)
    switch (event.type) {
      case 'message':
        state.messages.push(event.message)
        break
      case 'approval_req':
        state.pending.set(event.requestId, event)
        state.approvalPrefixes.add(event.requestId.slice(0, 8))
        break
      case 'approval_res':
        state.pending.delete(event.requestId)
        break
      case 'turn_state':
        state.turnState = event.state
        state.turnId = event.state === 'running' ? event.turnId : undefined
        if (event.state !== 'running') {
          state.draftText = ''
          state.draftTruncated = false
        }
        break
      case 'mode_changed':
        state.mode = event.mode
        break
      case 'text_delta':
        if (state.turnState === 'running') {
          state.draftText += event.text
          if (state.draftText.length > MAX_CHAT_TEXT_CHARS) {
            state.draftText = state.draftText.slice(-MAX_CHAT_TEXT_CHARS)
            state.draftTruncated = true
          }
        }
        break
      default:
        break
    }
    this.turnId = state.turnId
  }

  private publishMany(entries: readonly LoggedChatEvent[]): void {
    for (const entry of entries) {
      this.publish({ t: 'event', seq: entry.seq, event: entry.event })
    }
  }

  private record(event: ChatEvent): Promise<void> {
    const run = async (): Promise<void> => {
      if (this.state === null || this.meta === null) return
      const seq = this.lastSeq + 1
      await appendChatEvent(this.options.root, this.options.chatId, seq, event)
      this.applyEvent(seq, event)
      if (
        event.type === 'turn_state' ||
        event.type === 'message' ||
        event.type === 'mode_changed' ||
        event.type === 'approval_req' ||
        event.type === 'approval_res'
      ) {
        this.touchMeta()
        await this.persistMeta()
      }
      this.publish({ t: 'event', seq, event })
    }
    const next = this.writeChain.then(run, run)
    this.writeChain = next.catch(() => undefined)
    return next
  }

  private publish(message: HostToBrokerMessage): void {
    const socket = this.socket
    if (socket === null || !socket.writable) return
    try {
      socket.write(encodeHostLine(message))
    } catch (error) {
      this.logger.warn(`failed to publish host event: ${(error as Error).message}`)
    }
  }

  // -------------------------------------------------------------------------
  // socket 连接（broker 重启后自动重连）
  // -------------------------------------------------------------------------

  private async connectOnce(): Promise<void> {
    if (this.closed || this.hardStopped) return
    await new Promise<void>(resolve => {
      const socket = connect(this.socketPath)
      this.socket = socket
      socket.setNoDelay(true)
      let buffer: Buffer = Buffer.alloc(0)
      let done = false
      const finish = (): void => {
        if (done) return
        done = true
        if (this.socket === socket) this.socket = null
        resolve()
      }

      socket.on('connect', () => {
        this.sendHello()
      })
      socket.on('data', (chunk: Buffer) => {
        buffer = Buffer.concat([buffer, chunk])
        const decoded = decodeHostLines(buffer, value => this.onBrokerMessage(value))
        buffer = decoded.rest
        if (decoded.error !== undefined) {
          this.logger.warn(`host ipc error: ${decoded.error}`)
          socket.destroy()
        }
      })
      socket.on('error', error => {
        this.logger.debug(`host socket error: ${error.message}`)
      })
      socket.on('close', () => {
        finish()
      })
      this.abort.signal.addEventListener(
        'abort',
        () => {
          socket.destroy()
          finish()
        },
        { once: true },
      )
    })
  }

  private sendHello(): void {
    if (this.meta === null) return
    const hello: HostHello = {
      hostProto: HOST_PROTO,
      chatId: this.meta.chatId,
      engine: this.meta.engine,
      lastSeq: this.lastSeq,
    }
    this.publish({ t: 'hello', ...hello })
  }

  private onBrokerMessage(value: unknown): void {
    if (!isRecord(value) || typeof value.t !== 'string') return
    if (value.t === 'welcome') {
      if (value.hostProto !== HOST_PROTO) {
        this.logger.warn(`broker hostProto ${String(value.hostProto)} is incompatible`)
        this.socket?.destroy()
      }
      return
    }
    if (value.t === 'runtime') {
      const runtime = value.runtime as EngineRuntime
      this.adapterReady = this.startAdapter(runtime).catch(error => {
        this.logger.warn(`failed to start adapter: ${(error as Error).message}`)
      })
      return
    }
    if (value.t === 'runtime_unavailable') {
      void this.reportRuntimeUnavailable(value.unavailable as EngineRuntimeUnavailable)
      return
    }
    if (value.t === 'op') {
      const id = typeof value.id === 'string' ? value.id : ''
      const op = value.op
      if (typeof op !== 'string') return
      this.opChain = this.opChain.then(
        () => this.handleOp(id, op as ChatHostOp, value.body),
        () => this.handleOp(id, op as ChatHostOp, value.body),
      )
    }
  }

  private respond(id: string, body: unknown): void {
    this.publish({ t: 'res', id, ok: true, body })
  }

  private respondError(id: string, code: ErrorCode, message: string): void {
    this.publish({ t: 'res', id, ok: false, error: { code, message } })
  }

  // -------------------------------------------------------------------------
  // adapter
  // -------------------------------------------------------------------------

  private async reportRuntimeUnavailable(unavailable: EngineRuntimeUnavailable): Promise<void> {
    if (this.runtimeUnavailableReported) return
    this.runtimeUnavailableReported = true
    const kind =
      unavailable.reason === 'no-config' || unavailable.reason === 'missing-secret'
        ? 'auth'
        : 'unsupported'
    await this.record({ type: 'error', kind, message: unavailable.message })
  }

  private async startAdapter(runtime: EngineRuntime): Promise<void> {
    if (this.meta === null || this.state === null) return
    if (this.adapter !== null || this.adapterStarted) return
    this.adapterStarted = true
    const factory = this.options.adapterFactory ?? createEngineAdapter
    const adapter = factory(this.meta.engine)
    this.adapter = adapter
    try {
      await adapter.start({
        chatId: this.meta.chatId,
        cwd: this.meta.cwd,
        mode: this.meta.mode,
        runtime,
        ...(this.meta.resumeId !== undefined ? { resumeId: this.meta.resumeId } : {}),
        signal: this.abort.signal,
      })
    } catch (error) {
      this.adapter = null
      this.adapterStarted = false
      await this.record({
        type: 'error',
        kind: startErrorKind(error),
        message: `引擎启动失败：${(error as Error).message}`,
      })
      return
    }
    void this.consume(adapter)
  }

  private async consume(adapter: EngineAdapter): Promise<void> {
    try {
      for await (const event of adapter.events()) {
        if (this.adapter !== adapter || this.closed || this.hardStopped) break
        await this.handleAdapterEvent(event)
      }
    } catch (error) {
      this.logger.warn(`adapter event loop failed: ${(error as Error).message}`)
      if (this.adapter === adapter) {
        await this.handleEngineExit(null)
      }
    }
  }

  private async handleAdapterEvent(event: AdapterEvent): Promise<void> {
    switch (event.type) {
      case 'engine_session': {
        if (this.meta === null) return
        this.meta.resumeId = event.resumeId
        await this.persistMeta()
        return
      }
      case 'turn_started':
        this.turnId = event.turnId
        await this.record({ type: 'turn_state', state: 'running', turnId: event.turnId })
        return
      case 'text_delta':
        await this.record({ type: 'text_delta', text: event.text })
        return
      case 'reasoning_delta':
        await this.record({ type: 'reasoning_delta', text: event.text })
        return
      case 'tool_call': {
        const chatEvent: ChatEvent = {
          type: 'tool_call',
          id: event.id,
          name: event.name,
          status: event.status,
          summary: event.summary,
          ...(event.input !== undefined ? { input: event.input.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
          ...(event.output !== undefined ? { output: event.output.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
        }
        await this.record(chatEvent)
        return
      }
      case 'file_diff':
        await this.record({
          type: 'file_diff',
          path: event.path,
          added: event.added,
          removed: event.removed,
          ...(event.patch !== undefined ? { patch: event.patch.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
        })
        return
      case 'approval':
        await this.handleAdapterApproval(event)
        return
      case 'approval_cancelled':
        await this.expireByNativeRef(event.nativeRef, '引擎取消')
        return
      case 'assistant_message':
        await this.record({
          type: 'message',
          message: { role: 'assistant', text: event.text.slice(0, MAX_CHAT_TEXT_CHARS), at: nowIso() },
        })
        return
      case 'turn_finished':
        this.turnId = undefined
        await this.record({
          type: 'turn_state',
          state: event.state === 'completed' ? 'idle' : event.state === 'interrupted' ? 'interrupted' : 'idle',
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          turnId: event.turnId,
        })
        await this.maybeCompact()
        return
      case 'error':
        await this.record({ type: 'error', kind: event.kind, message: event.message })
        return
      case 'exited':
        await this.handleEngineExit(event.code)
        return
      default:
        return
    }
  }

  private async handleAdapterApproval(approval: AdapterApprovalEvent): Promise<void> {
    if (this.state === null) return
    const requestId = nextApprovalRequestId(this.instance, ++this.approvalCounter)
    const request = fitApprovalRequest(requestId, approval)
    if (
      this.state.pending.size >= MAX_PENDING_APPROVALS ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
    ) {
      // 超限/超长：仍写 req+res 以保持引用完整，但立即以 host 身份拒绝，pending 有界。
      await this.record(request)
      await this.record({
        type: 'approval_res',
        requestId,
        status: 'decided',
        decision: 'reject',
        by: 'host',
        note: '待确认请求过多',
      })
      await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
        this.recordAnswerFailure(error),
      )
      return
    }
    this.pending.set(requestId, { request, nativeRef: approval.nativeRef })
    await this.record(request)
  }

  private async expireByNativeRef(nativeRef: string, note: string): Promise<void> {
    for (const [requestId, entry] of this.pending) {
      if (entry.nativeRef !== nativeRef) continue
      this.pending.delete(requestId)
      await this.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note,
      })
      return
    }
  }

  private async handleEngineExit(code: number | null): Promise<void> {
    const entries: ChatEvent[] = []
    for (const [requestId] of this.pending) {
      entries.push({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: HOST_EXIT_NOTE,
      })
    }
    this.pending.clear()
    for (const event of entries) await this.record(event)
    if (this.state !== null && this.state.turnState === 'running') {
      await this.record({ type: 'turn_state', state: 'interrupted', reason: 'engine_exit' })
    }
    if (code !== null && code !== 0) {
      await this.record({ type: 'error', kind: 'engine', message: `引擎已退出（code ${code}）` })
    }
    const adapter = this.adapter
    this.adapter = null
    this.adapterStarted = false
    await adapter?.close().catch(() => undefined)
  }

  /** 原生回传给引擎；失败必须抛给调用方，由调用方决定是否保留 pending。 */
  private async answerAdapter(
    nativeRef: string,
    decision: ChatApprovalDecision,
  ): Promise<void> {
    const adapter = this.adapter
    if (adapter === null) throw new Error('引擎运行时不可用')
    await adapter.answer(nativeRef, decision)
  }

  private async recordAnswerFailure(error: unknown): Promise<void> {
    await this.record({
      type: 'error',
      kind: 'engine',
      message: `审批回传失败：${(error as Error).message}`,
    })
  }

  private async maybeCompact(): Promise<void> {
    if (this.meta === null || this.state === null) return
    // 读到未来格式时不压缩：旧形状快照会覆盖新版本写下的状态。
    if (this.state.unknownFormat) return
    if (this.state.turnState !== 'idle') return
    const size = await chatLogSize(this.options.root, this.options.chatId)
    if (size < (this.options.compactBytes ?? 32 * 1024 * 1024)) return
    this.meta = await compactChatLog(this.options.root, this.meta, this.state)
  }

  // -------------------------------------------------------------------------
  // broker 操作
  // -------------------------------------------------------------------------

  private async handleOp(id: string, op: ChatHostOp, body: unknown): Promise<void> {
    try {
      // 保证 runtime 消息先于任何 op 生效（adapter.start 完成后再处理 send/setMode）。
      if (this.adapterReady !== null) await this.adapterReady
      switch (op) {
        case 'send':
          await this.opSend(body)
          this.respond(id, {})
          return
        case 'interrupt':
          await this.opInterrupt()
          this.respond(id, {})
          return
        case 'approve':
          await this.opApprove(body)
          this.respond(id, {})
          return
        case 'setMode':
          await this.opSetMode(body)
          this.respond(id, {})
          return
        case 'close':
          await this.opClose()
          this.respond(id, {})
          // 先落 closedAt 并回复，再优雅关闭 socket（不 destroy，确保响应写出）。
          this.socket?.end()
          return
        case 'snapshot': {
          const result = this.opSnapshot(body)
          this.respond(id, result)
          return
        }
        case 'state':
          this.respond(id, { summary: this.summary(true) })
          return
        default:
          this.respondError(id, 'BAD_REQUEST', `unknown chat host op: ${String(op)}`)
      }
    } catch (error) {
      if (error instanceof ChatOpError) {
        this.respondError(id, error.code, error.message)
      } else {
        this.logger.warn(`chat host op ${op} failed: ${(error as Error).message}`)
        this.respondError(id, 'INTERNAL', (error as Error).message)
      }
    }
  }

  private async opSend(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (this.meta.closedAt !== undefined) throw new ChatOpError('BAD_REQUEST', '对话已关闭')
    const parsed = chatSendBodySchema.safeParse({ chatId: this.meta.chatId, ...(body as object) })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
    if (this.adapter === null) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    }
    if (this.state !== null && this.state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    const { text, attachments } = parsed.data
    const message: ChatMessage = {
      role: 'user',
      text,
      at: nowIso(),
      ...(attachments !== undefined && attachments.length > 0
        ? { attachments: attachments.map(item => withoutEmpty(item)) }
        : {}),
    }
    await this.record({ type: 'message', message })
    try {
      await this.adapter.send(text, attachments ?? [])
    } catch (error) {
      await this.record({
        type: 'error',
        kind: 'engine',
        message: `发送失败：${(error as Error).message}`,
      })
      throw new ChatOpError('INTERNAL', (error as Error).message)
    }
  }

  private async opInterrupt(): Promise<void> {
    if (this.adapter === null) return
    if (this.state !== null && this.state.turnState !== 'running') return
    try {
      await this.adapter.interrupt()
    } catch (error) {
      this.logger.warn(`adapter interrupt failed: ${(error as Error).message}`)
    }
  }

  private async opApprove(body: unknown): Promise<void> {
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    const input = body as unknown as ChatApproveInput
    if (typeof input.requestId !== 'string' || !isApprovalDecision(input.decision)) {
      throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    }
    const entry = this.pending.get(input.requestId)
    if (entry === undefined) {
      throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
    }
    if (!entry.request.choices.includes(input.decision)) {
      // 非法 choice 不消费。
      throw new ChatOpError('BAD_REQUEST', `decision ${input.decision} is not offered`)
    }
    // 先同步消费，保证并发决定只有第一个生效。
    this.pending.delete(input.requestId)
    if (this.meta !== null) {
      this.meta.pendingNativeConfirms.push(input.requestId)
      await this.persistMeta()
    }
    try {
      // 只有原生回传成功后才写 approval_res(decided) 并 ACK。
      await this.answerAdapter(entry.nativeRef, input.decision)
    } catch (error) {
      // 原生回传失败：请求并未被消费——恢复 pending（用户可重试）并清掉未确认标记。
      this.pending.set(input.requestId, entry)
      if (this.meta !== null) {
        this.meta.pendingNativeConfirms = this.meta.pendingNativeConfirms.filter(
          requestId => requestId !== input.requestId,
        )
        await this.persistMeta()
      }
      await this.recordAnswerFailure(error)
      throw new ChatOpError('INTERNAL', `审批回传失败：${(error as Error).message}`)
    }
    await this.record({
      type: 'approval_res',
      requestId: input.requestId,
      status: 'decided',
      decision: input.decision,
      by: 'user',
    })
    if (this.meta !== null) {
      this.meta.pendingNativeConfirms = this.meta.pendingNativeConfirms.filter(
        requestId => requestId !== input.requestId,
      )
      await this.persistMeta()
    }
  }

  private async opSetMode(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const parsed = chatSetModeBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const mode = parsed.data.mode
    if (!isChatModeFor(this.meta.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${this.meta.engine}`)
    }
    if (this.state !== null && this.state.turnState !== 'idle') {
      throw new ChatOpError('CHAT_BUSY', '仅空闲时才能切换模式')
    }
    if (this.adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    await this.adapter.setMode(mode)
    this.meta.mode = mode
    this.meta.updatedAt = nowIso()
    if (this.state !== null) this.state.mode = mode
    await this.persistMeta()
    await this.record({ type: 'mode_changed', mode })
  }

  private async opClose(): Promise<void> {
    if (this.meta === null || this.closed) return
    if (this.meta.closedAt !== undefined) {
      this.closed = true
      return
    }
    // 先停事件消费，再由 host 自己写「中断 + pending expired」，保证在关闭 socket 前发布。
    this.closed = true
    const turnWasRunning = this.state?.turnState === 'running'
    const turnId = this.state?.turnId
    const pendingIds = [...this.pending.keys()]
    this.pending.clear()
    const adapter = this.adapter
    this.adapter = null
    this.adapterStarted = false
    if (adapter !== null) {
      if (turnWasRunning) await adapter.interrupt().catch(() => undefined)
      await adapter.close().catch(() => undefined)
    }
    for (const requestId of pendingIds) {
      await this.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: '对话已关闭',
      })
    }
    if (turnWasRunning) {
      await this.record({
        type: 'turn_state',
        state: 'interrupted',
        reason: 'user_close',
        ...(turnId !== undefined ? { turnId } : {}),
      })
    }
    this.meta.closedAt = nowIso()
    this.meta.updatedAt = this.meta.closedAt
    await this.persistMeta()
    this.options.onClosed?.()
  }

  private opSnapshot(body: unknown): ChatSnapshotResult {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    const fromSeq =
      isRecord(body) && typeof body.fromSeq === 'number' && Number.isFinite(body.fromSeq)
        ? body.fromSeq
        : 0
    const summary = this.summary(true)
    const replayTo = this.lastSeq
    if (fromSeq < this.meta.baseSeq) {
      // 快照代表「到当前 lastSeq 为止」的内存状态：标 baseSeq = lastSeq，
      // 这样 manager 不会再从旧 baseSeq 回放尾部（那会重复已含在快照里的内容）。
      return {
        summary,
        replayTo,
        snapshot: buildChatSnapshot(this.meta, this.state, { baseSeq: this.lastSeq }),
      }
    }
    return { summary, replayTo }
  }

  private summary(hostAlive: boolean): ChatSummary {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    return buildChatSummary(this.meta, this.state, { hostAlive })
  }

  // -------------------------------------------------------------------------
  // 收尾
  // -------------------------------------------------------------------------

  private async finishGracefully(): Promise<void> {
    if (this.meta !== null) {
      this.meta.hostInstances = this.meta.hostInstances.map(item =>
        item.instance === this.instance && item.endedAt === undefined
          ? { ...item, endedAt: nowIso() }
          : item,
      )
      this.meta.pendingNativeConfirms = []
      await this.persistMeta().catch(() => undefined)
    }
    await this.removeLock().catch(() => undefined)
    this.socket?.destroy()
    this.socket = null
  }

  private delay(ms: number): Promise<void> {
    return new Promise(resolve => {
      if (this.abort.signal.aborted) {
        resolve()
        return
      }
      const timer = setTimeout(resolve, ms)
      this.abort.signal.addEventListener(
        'abort',
        () => {
          clearTimeout(timer)
          resolve()
        },
        { once: true },
      )
    })
  }
}

function nowIso(): string {
  return new Date().toISOString()
}

/** 适配器 start 失败可带 `kind`（如 OpencodeStartError）；否则按引擎错误处理。 */
function startErrorKind(error: unknown): 'auth' | 'network' | 'engine' {
  const kind = (error as { kind?: unknown } | null)?.kind
  return kind === 'auth' || kind === 'network' ? kind : 'engine'
}

function withoutEmpty<T extends object>(value: T): T {
  const result: Record<string, unknown> = {}
  for (const [key, item] of Object.entries(value)) {
    if (item !== undefined) result[key] = item
  }
  return result as T
}

/** 启动一个 agent-host；返回句柄用于测试模拟物理死亡。 */
export function startAgentHost(options: AgentHostOptions): AgentHostHandle {
  const runtime = new AgentHostRuntime(options)
  const done = runtime.run().catch(error => {
    if ((error as Error).name !== 'AbortError') {
      ;(options.logger ?? silentLogger).error(`agent-host failed: ${(error as Error).message}`)
      throw error
    }
  })
  return {
    done,
    hardStop: () => runtime.hardStop(),
    get instance() {
      return runtime.hostInstance
    },
  }
}

export function runAgentHost(options: AgentHostOptions): Promise<void> {
  return startAgentHost(options).done
}

export type { ChatAttachment, ChatEngine, ChatMode }
