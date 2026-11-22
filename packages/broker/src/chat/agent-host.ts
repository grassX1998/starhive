import { createHash } from 'node:crypto'
import { readFile, rename, rm, unlink, writeFile } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'
import { isAbsolute, join, resolve as resolvePath } from 'node:path'

import {
  HOST_PROTO,
  MAX_APPROVAL_REQUEST_BYTES,
  MAX_CHAT_INTERACTION_EVENT_BYTES,
  MAX_CHAT_TEXT_CHARS,
  MAX_PENDING_APPROVALS,
  CHAT_CATALOG_FEATURES,
  chatAnswerBodySchema,
  chatApproveV3BodySchema,
  chatChildHistoryBodySchema,
  chatCompactBodySchema,
  chatDiffBodySchema,
  chatExportBodySchema,
  chatForkBodySchema,
  chatIdSchema,
  chatMcpBodySchema,
  chatQuestionRequestEventSchema,
  chatQueueEditBodySchema,
  chatRenameBodySchema,
  chatRevertBodySchema,
  chatRewindFilesBodySchema,
  chatSendBodySchema,
  chatSendV3BodySchema,
  chatSetModeBodySchema,
  chatSetModelBodySchema,
  isChatCommandDenied,
  isChatModeFor,
  isSystemEngine,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatCatalogCurrent,
  type ChatCatalogMcp,
  type ChatCatalogModel,
  type ChatCatalogResponse,
  type ChatEngine,
  type ChatForkResponse,
  type ChatMessage,
  type ChatMode,
  type ChatQuestion,
  type ChatQuestionRequestEvent,
  type ChatRevertState,
  type ChatRewindFilesResponse,
  type ChatSendDelivery,
  type ChatSendV3Body,
  type ChatStreamEvent,
  type ChatSummary,
  type ErrorCode,
  type HostHello,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { getBrokerVersion } from '../version.js'
import {
  generateHostInstance,
  fitApprovalRequest,
  isHostLockConflict,
  nextApprovalRequestId,
  planRecoveryExpirations,
  type AdapterApprovalEvent,
  type HostLockFile,
} from './approvals.js'
import { prepareImageAttachments } from './images.js'
import {
  AdapterConfirmError,
  type AdapterApprovalPlan,
  type AdapterApprovalProposal,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterHostApi,
  type AdapterQuestionAnswer,
  type EngineAdapter,
  type EngineAdapterFactory,
  type EngineRuntime,
  type EngineRuntimeUnavailable,
  type QueueEditRequest,
  type SendPayload,
  type SetModelRequest,
} from './contracts.js'
import { ChatOpError } from './errors.js'
import {
  ANCHOR_GENERATION_MARKER_ID,
  HISTORY_PAGE_DEFAULT_BYTES,
  HISTORY_PAGE_DEFAULT_TURNS,
  appendChatAnchor,
  appendChatAnchors,
  appendChatEvent,
  appendChatEvents,
  applyChatStateEvent,
  buildChatSnapshot,
  buildChatSummary,
  chatLogSize,
  chatPaths,
  compactChatLog,
  computeMessageActions,
  ensureChatDir,
  ensureOpencodeFamilyDir,
  inheritChatBlobs,
  isApprovalDecision,
  loadChatState,
  opencodeFamilyDir,
  putChatBlob,
  readChatAnchors,
  readChatLog,
  readChatLogPage,
  readChatMeta,
  unsupportedEventGap,
  writeChatMeta,
  type ChatAnchorEntry,
  type ChatApprovalRequestEvent,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from './log.js'
import { chatSocketPath } from './socket-path.js'
import { createEngineAdapter } from './adapters/index.js'
import {
  MAX_SNAPSHOT_REPLAY_BYTES,
  HOST_CAP_BLOB,
  HOST_CAP_CATALOG,
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
  HOST_CAP_V3_EVENTS,
  decodeHostLines,
  encodeHostLine,
  isRecord,
  type BrokerToHostMessage,
  type ChatApproveInput,
  type ChatHostOp,
  type ChatReplayEvent,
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

interface PendingProposal {
  proposalId: string
  path: string
  tool: string
  baseState: 'absent' | 'present'
  baseHash?: string
  editable: boolean
}

interface PendingApproval {
  request: ChatApprovalRequestEvent
  nativeRef: string
  /** edit 提案的内部状态：客户端只回 proposalId，底稿哈希留在这里。 */
  proposal?: PendingProposal
}

interface PendingQuestion {
  request: ChatQuestionRequestEvent
  nativeRef: string
}

const HOST_LOCK_FILE = 'host.lock'
const HOST_RECOVERY_NOTE = 'host 重启，请求已失效'
const HOST_EXIT_NOTE = 'host 已退出'
const PROPOSAL_BASE_CHANGED_NOTE = '文件已变化'
const CONFIRM_UNKNOWN_NOTE = '结果未知'

/** host 在 hello 里声明的能力；manager 据此决定 catalog 等 op 是否可用。 */
const HOST_CAPS = [
  HOST_CAP_CATALOG,
  HOST_CAP_BLOB,
  HOST_CAP_V3_EVENTS,
  HOST_CAP_INTERACTIONS2,
  HOST_CAP_SESSION_OPS3,
] as const

/**
 * V5 执行端校验：会改变模型/权限/会话状态的命令必须走类型化 op，不能在对话里直接执行。
 * 与 `CHAT_COMMAND_DENYLIST`（账号/provider 类，broker 端生效）互补。
 */
export const CHAT_TYPED_OP_COMMANDS = new Set([
  'model',
  'models',
  'permissions',
  'permission',
  'clear',
  'mode',
  'login',
  'logout',
])

/** 终端专属命令（不属于对话命令，不进入 catalog）。 */
const CHAT_TERMINAL_ONLY_COMMANDS = new Set(['terminal-setup', 'vim', 'emacs', 'keybindings'])

/** tool_call.output 超过该字节数时改存 blob，事件里只带 outputRef + 有界预览。 */
const CHAT_TOOL_OUTPUT_INLINE_BYTES = 64 * 1024

/** blob 化后仍保留在 tool_call.output 里的预览字符数。 */
const CHAT_TOOL_OUTPUT_PREVIEW_CHARS = 4096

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
  private pendingQuestions = new Map<string, PendingQuestion>()
  private approvalCounter = 0
  private adapter: EngineAdapter | null = null
  private adapterStarted = false
  private adapterReady: Promise<void> | null = null
  private runtimeUnavailableReported = false
  private turnId: string | undefined
  /** broker 下发的运行时（catalog 合成时取默认模型）。 */
  private runtime: EngineRuntime | null = null
  /** adapter 最近一次声明的 catalog 片段；变化时写 catalog_changed。 */
  private adapterCatalog: AdapterCatalog | null = null
  /** V2：本对话已登记的原生锚点（`<chatDir>/anchors.jsonl`）与当前代际。 */
  private anchors = new Map<string, ChatAnchorEntry>()
  private anchorGeneration = 0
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
    const loadedAnchors = await readChatAnchors(this.options.root, meta.chatId)
    this.anchors = loadedAnchors.anchors
    this.anchorGeneration = loadedAnchors.generation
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

    // 上个 host 遗留的问题卡同样失效：原生请求已随 host 退出，不自动重发。
    for (const requestId of [...this.state.questions.keys()]) {
      await this.record({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: HOST_RECOVERY_NOTE,
      })
    }

    // 上个 host 退出时仍处于 started/running 的工具卡（含后台任务）不会再有后续事件：按失败收尾。
    for (const tool of [...this.state.runningTools.values()]) {
      await this.record({
        type: 'tool_call',
        id: tool.id,
        name: tool.name,
        status: 'failed',
        summary: tool.summary,
        output: '服务已重启，任务未完成',
        ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
        ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
        ...(tool.parentId !== undefined ? { parentId: tool.parentId } : {}),
        ...(tool.childRef !== undefined ? { childRef: tool.childRef } : {}),
      })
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

  /**
   * 屏障外修改 meta 后的落盘：与日志写入/压缩串行，读到的是最新的 this.meta，
   * 不会用压缩前的旧快照把 baseSeq 等字段写回去。
   * （`record` 已在屏障内，直接调用 `persistMeta`，不要走这里。）
   */
  private persistMetaInBarrier(): Promise<void> {
    return this.runInWriteBarrier(() => this.persistMeta())
  }

  /**
   * 日志写入、压缩与回放读取共用同一屏障：host 是唯一写者，屏障内的读取
   * 不会看到压缩「写了快照/推进 meta、还没截断日志」的中间态。
   */
  private runInWriteBarrier<T>(action: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(action, action)
    this.writeChain = run.then(
      () => undefined,
      () => undefined,
    )
    return run
  }

  // -------------------------------------------------------------------------
  // 事件写入与发布
  // -------------------------------------------------------------------------

  private applyEvent(seq: number, event: ChatStreamEvent): void {
    const state = this.state
    if (state === null) return
    state.lastSeq = Math.max(state.lastSeq, seq)
    this.lastSeq = Math.max(this.lastSeq, seq)
    applyChatStateEvent(state, event)
    this.turnId = state.turnId
  }

  private publishMany(entries: readonly LoggedChatEvent[]): void {
    for (const entry of entries) {
      this.publish({ t: 'event', seq: entry.seq, event: entry.event })
    }
  }

  /**
   * 写日志（fsync）→ 应用到内存状态 → 发布。
   *
   * 事件可以是工厂函数：host 分配的 seq 要到屏障内才确定，消息 id 以 `m<seq>`
   * 派生，从而天然对话内唯一、跨压缩/重启稳定（seq 已落在日志与快照里）。
   */
  private record(event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)): Promise<void> {
    return this.runInWriteBarrier(async () => {
      if (this.state === null || this.meta === null) return
      const seq = this.lastSeq + 1
      const resolved = typeof event === 'function' ? event(seq) : event
      await appendChatEvent(this.options.root, this.options.chatId, seq, resolved)
      this.applyEvent(seq, resolved)
      if (
        resolved.type === 'turn_state' ||
        resolved.type === 'message' ||
        resolved.type === 'mode_changed' ||
        resolved.type === 'approval_req' ||
        resolved.type === 'approval_res'
      ) {
        this.touchMeta()
        await this.persistMeta()
      }
      this.publish({ t: 'event', seq, event: resolved })
    })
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
    this.publish({
      t: 'hello',
      ...hello,
      caps: [...HOST_CAPS],
      hostVersion: getBrokerVersion(),
    })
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
      this.runtime = runtime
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
      let familyDir: string | undefined
      if (this.meta.engine === 'opencode') {
        const familyRoot = this.meta.familyRoot ?? this.meta.chatId
        if (this.meta.familyRoot === undefined) {
          this.meta.familyRoot = familyRoot
          await this.persistMetaInBarrier()
        }
        familyDir = await ensureOpencodeFamilyDir(this.options.root, familyRoot)
      }
      await adapter.start({
        chatId: this.meta.chatId,
        cwd: this.meta.cwd,
        mode: this.meta.mode,
        runtime,
        ...(this.meta.resumeId !== undefined ? { resumeId: this.meta.resumeId } : {}),
        ...(familyDir !== undefined ? { familyDir } : {}),
        ...(this.meta.forkFrom !== undefined ? { forkFrom: this.meta.forkFrom } : {}),
        // A6：恢复后重设本对话最后选中的模型（日志状态 model_changed）。
        ...(this.state.model?.model !== undefined ? { model: this.state.model.model } : {}),
        signal: this.abort.signal,
        host: this.adapterHostApi(),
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
        const previousSession = this.meta.resumeId
        this.meta.resumeId = event.resumeId
        if (this.meta.forkFrom !== undefined) {
          delete this.meta.forkFrom
        }
        await this.persistMetaInBarrier()
        // 首轮尚未拿到 sessionId 时写入的锚点（或 fork 子会话首启切换出新 sessionId）：回填当前 resumeId。
        const updates: ChatAnchorEntry[] = []
        for (const [id, entry] of this.anchors) {
          if (
            entry.nativeSession === '' ||
            (previousSession !== undefined &&
              previousSession !== event.resumeId &&
              entry.nativeSession === previousSession &&
              entry.generation === 0)
          ) {
            const updated: ChatAnchorEntry = { ...entry, nativeSession: event.resumeId }
            this.anchors.set(id, updated)
            updates.push(updated)
          }
        }
        if (updates.length > 0) {
          await appendChatAnchors(this.options.root, this.options.chatId, updates)
        }
        await this.refreshAndPublishMessageActions()
        return
      }
      case 'message_anchor': {
        await this.handleMessageAnchor(event)
        return
      }
      case 'anchor_generation': {
        await this.bumpAnchorGeneration()
        return
      }
      case 'turn_started':
        this.turnId = event.turnId
        await this.record({ type: 'turn_state', state: 'running', turnId: event.turnId })
        return
      case 'text_delta':
        await this.record({ type: 'text_delta', text: event.text.slice(0, MAX_CHAT_TEXT_CHARS) })
        return
      case 'reasoning_delta':
        await this.record({
          type: 'reasoning_delta',
          text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
          ...(event.blockId !== undefined ? { blockId: event.blockId } : {}),
        })
        return
      case 'reasoning_end':
        await this.record({
          type: 'reasoning_end',
          blockId: event.blockId,
          durationMs: event.durationMs,
        })
        return
      case 'tool_call':
        await this.record(await this.buildToolCallEvent(event))
        return
      case 'tool_output':
        await this.record({
          type: 'tool_output',
          id: event.id,
          cursor: event.cursor,
          text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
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
      case 'question':
        await this.handleAdapterQuestion(event)
        return
      case 'question_cancelled':
        await this.expireQuestionByNativeRef(event.nativeRef, '引擎取消')
        return
      case 'assistant_message':
        await this.record(seq => ({
          type: 'message',
          message: {
            role: 'assistant',
            text: event.text.slice(0, MAX_CHAT_TEXT_CHARS),
            at: nowIso(),
            id: `m${seq}`,
          },
        }))
        return
      case 'todo':
        await this.record({ type: 'todo', items: event.items.slice(0, 200) })
        return
      case 'usage':
        await this.record({
          type: 'usage',
          ...(event.turn !== undefined ? { turn: event.turn } : {}),
          ...(event.context !== undefined ? { context: event.context } : {}),
          ...(event.costUsd !== undefined ? { costUsd: event.costUsd } : {}),
          ...(event.model !== undefined ? { model: event.model } : {}),
        })
        return
      case 'compaction':
        await this.record({
          type: 'compaction',
          phase: event.phase,
          trigger: event.trigger,
          ...(event.preTokens !== undefined ? { preTokens: event.preTokens } : {}),
        })
        if (event.phase === 'completed') {
          await this.bumpAnchorGeneration()
        }
        return
      case 'revert_state':
        await this.record({
          type: 'revert_state',
          staged: event.staged,
          version: event.version,
          ...(event.messageId !== undefined ? { messageId: event.messageId } : {}),
          ...(event.files !== undefined ? { files: event.files } : {}),
        })
        return
      case 'queue':
        await this.record({ type: 'queue', items: event.items })
        return
      case 'notice':
        await this.record({
          type: 'notice',
          level: event.level,
          code: event.code,
          message: event.message.slice(0, MAX_CHAT_TEXT_CHARS),
        })
        return
      case 'model_changed':
        await this.record({
          type: 'model_changed',
          model: event.model,
          ...(event.variant !== undefined ? { variant: event.variant } : {}),
          ...(event.effort !== undefined ? { effort: event.effort } : {}),
          ...(event.thinking !== undefined ? { thinking: event.thinking } : {}),
        })
        return
      case 'catalog':
        await this.handleAdapterCatalog(event.catalog)
        return
      case 'title':
        await this.handleAdapterTitle(event.title)
        return
      case 'turn_finished':
        this.turnId = undefined
        await this.record({
          type: 'turn_state',
          state: event.state === 'completed' ? 'idle' : event.state === 'interrupted' ? 'interrupted' : 'idle',
          ...(event.reason !== undefined ? { reason: event.reason } : {}),
          turnId: event.turnId,
        })
        // 压缩与回放读取同在写屏障里排队，避免回放读到「快照已写、日志未截断」的中间态。
        await this.runInWriteBarrier(() => this.maybeCompact())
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

  /**
   * 归一化 tool_call：超长 output 改存本对话 blob，事件里只带 outputRef 与有界预览；
   * 其余 v3 关联字段原样透传（detail 由 protocol schema 校验）。
   */
  private async buildToolCallEvent(
    event: Extract<AdapterEvent, { type: 'tool_call' }>,
  ): Promise<ChatStreamEvent> {
    let output = event.output
    let outputRef: ChatBlobRef | undefined
    if (output !== undefined && Buffer.byteLength(output, 'utf8') > CHAT_TOOL_OUTPUT_INLINE_BYTES) {
      try {
        outputRef = await this.putBlobToChat(
          Buffer.from(output, 'utf8'),
          'text/plain; charset=utf-8',
        )
        output = output.slice(0, CHAT_TOOL_OUTPUT_PREVIEW_CHARS)
      } catch (error) {
        this.logger.warn(`failed to store tool output as blob: ${(error as Error).message}`)
      }
    }
    if (output !== undefined && output.length > MAX_CHAT_TEXT_CHARS) {
      output = output.slice(0, MAX_CHAT_TEXT_CHARS)
    }
    return {
      type: 'tool_call',
      id: event.id,
      name: event.name.slice(0, 128),
      status: event.status,
      summary: event.summary.slice(0, MAX_CHAT_TEXT_CHARS),
      ...(event.input !== undefined ? { input: event.input.slice(0, MAX_CHAT_TEXT_CHARS) } : {}),
      ...(output !== undefined ? { output } : {}),
      ...(event.kind !== undefined ? { kind: event.kind } : {}),
      ...(event.parentId !== undefined ? { parentId: event.parentId } : {}),
      ...(event.childRef !== undefined ? { childRef: event.childRef } : {}),
      ...(event.detail !== undefined ? { detail: event.detail } : {}),
      ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
      ...(outputRef !== undefined ? { outputRef } : {}),
    }
  }

  /** 引擎生成的标题（agy session_info_update，A5）：只在用户/首条消息未命名时采用并落盘。 */
  private async handleAdapterTitle(title: string): Promise<void> {
    if (this.meta === null || this.meta.title !== undefined) return
    const trimmed = title.trim().slice(0, 200)
    if (trimmed.length === 0) return
    this.meta.title = trimmed
    this.touchMeta()
    await this.persistMetaInBarrier()
  }

  /** adapter 推来 catalog：缓存；首次之后变化时写 catalog_changed 提示 Web 重新拉取。 */
  private async handleAdapterCatalog(catalog: AdapterCatalog): Promise<void> {
    const previous = this.adapterCatalog
    this.adapterCatalog = catalog
    await this.refreshAndPublishMessageActions()
    if (previous === null) return
    if (JSON.stringify(previous) === JSON.stringify(catalog)) return
    await this.record({ type: 'catalog_changed' })
  }

  /** V2：登记原生锚点到 `anchors.jsonl` 并重算该条消息的破坏性动作。 */
  private async handleMessageAnchor(
    event: Extract<AdapterEvent, { type: 'message_anchor' }>,
  ): Promise<void> {
    if (this.state === null || this.meta === null) return
    let target: ChatMessage | undefined
    if (event.clientMessageId !== undefined) {
      target = this.state.messages.find(item => item.clientMessageId === event.clientMessageId)
    }
    if (target === undefined) {
      for (let index = this.state.messages.length - 1; index >= 0; index -= 1) {
        const candidate = this.state.messages[index]
        if (candidate !== undefined && candidate.role === event.role) {
          target = candidate
          break
        }
      }
    }
    if (target?.id === undefined) return
    const entry: ChatAnchorEntry = {
      id: target.id,
      nativeSession: event.nativeSession ?? this.meta.resumeId ?? '',
      generation: this.anchorGeneration,
      ...(event.claude !== undefined ? { claude: event.claude } : {}),
      ...(event.opencode !== undefined ? { opencode: event.opencode } : {}),
    }
    this.anchors.set(target.id, entry)
    await appendChatAnchor(this.options.root, this.options.chatId, entry)
    await this.refreshAndPublishMessageActions()
  }

  /** V2：压缩完成、上下文重建或回退定稿时递增锚点代际，使旧代际锚点失效。 */
  private async bumpAnchorGeneration(): Promise<void> {
    this.anchorGeneration += 1
    await appendChatAnchor(this.options.root, this.options.chatId, {
      id: ANCHOR_GENERATION_MARKER_ID,
      nativeSession: this.meta?.resumeId ?? '',
      generation: this.anchorGeneration,
    })
    await this.refreshAndPublishMessageActions()
  }

  private currentFeatures(): ReadonlySet<string> {
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    return new Set((this.adapterCatalog?.features ?? []).filter(item => allowed.includes(item)))
  }

  private refreshMessageAction(message: ChatMessage): ChatMessage {
    if (this.meta === null || message.id === undefined) return message
    const anchor = this.anchors.get(message.id)
    const nativeSession =
      this.meta.resumeId ??
      (anchor?.nativeSession !== undefined && anchor.nativeSession.length > 0
        ? anchor.nativeSession
        : undefined)
    const actions = computeMessageActions(message, anchor, {
      engine: this.meta.engine,
      nativeSession,
      generation: this.anchorGeneration,
      features: this.currentFeatures(),
    })
    if (actions === undefined) {
      if (message.actions === undefined) return message
      const { actions: _removed, ...rest } = message
      return rest
    }
    return { ...message, actions }
  }

  private refreshStateMessageActions(): void {
    if (this.state === null) return
    this.state.messages = this.state.messages.map(message => this.refreshMessageAction(message))
  }

  /** 重算内存消息的破坏性动作，并对 actions 发生变化的消息向在线订阅者发布更新。 */
  private async refreshAndPublishMessageActions(): Promise<void> {
    if (this.state === null) return
    const changed: ChatMessage[] = []
    this.state.messages = this.state.messages.map(message => {
      const updated = this.refreshMessageAction(message)
      const prevKey = message.actions?.join(',') ?? ''
      const nextKey = updated.actions?.join(',') ?? ''
      if (prevKey !== nextKey) {
        changed.push(updated)
      }
      return updated
    })
    for (const message of changed) {
      await this.record({ type: 'message', message })
    }
  }

  private adapterHostApi(): AdapterHostApi {
    return {
      putBlob: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
    }
  }

  private putBlobToChat(
    bytes: Uint8Array,
    mime: string,
    source: { seq?: number; requestId?: string } = {},
  ): Promise<ChatBlobRef> {
    if (this.meta === null) {
      return Promise.reject(new ChatOpError('INTERNAL', 'chat meta missing'))
    }
    return putChatBlob(this.options.root, this.meta.chatId, bytes, mime, source)
  }

  private async handleAdapterApproval(approval: AdapterApprovalEvent): Promise<void> {
    if (this.state === null) return
    const requestId = nextApprovalRequestId(this.instance, ++this.approvalCounter)

    if (approval.kind === 'plan') {
      // V4/V12：无计划文件或归属不明（无 plan 描述或正文为空）时，不出「已审阅该计划」的批准，退回普通权限卡。
      if (approval.plan === undefined || approval.plan.text.trim().length === 0) {
        return this.handleAdapterApproval({ ...approval, kind: 'tool', plan: undefined })
      }
      const built = await this.buildPlanApproval(requestId, approval, approval.plan)
      if (
        built === null ||
        this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
        Buffer.byteLength(JSON.stringify(built), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
      ) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.record({
          type: 'notice',
          level: 'warn',
          code: 'plan_rejected',
          message: '计划审阅请求过大或待确认请求过多，已取消',
        })
        return
      }
      this.pending.set(requestId, {
        request: built,
        nativeRef: approval.nativeRef,
      })
      await this.record(built)
      return
    }

    // chat.v3 第二批：edit 提案。缺提案时无法给出可审阅的卡片，直接按引擎不支持的
    // 路径拒绝原生请求并写 notice，不留下无解 pending。
    if (approval.kind === 'edit') {
      if (approval.proposal === undefined) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.record({
          type: 'notice',
          level: 'warn',
          code: 'proposal_missing',
          message: '编辑提案缺少底稿描述，已取消该请求',
        })
        return
      }
      const built = await this.buildProposalApproval(requestId, approval, approval.proposal)
      if (
        built === null ||
        this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
        Buffer.byteLength(JSON.stringify(built.request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES
      ) {
        await this.answerAdapter(approval.nativeRef, 'reject').catch(error =>
          this.recordAnswerFailure(error),
        )
        await this.record({
          type: 'notice',
          level: 'warn',
          code: 'proposal_rejected',
          message: '编辑提案过大或待确认请求过多，已取消',
        })
        return
      }
      this.pending.set(requestId, {
        request: built.request,
        nativeRef: approval.nativeRef,
        proposal: built.proposal,
      })
      await this.record(built.request)
      return
    }

    const request = fitApprovalRequest(requestId, approval)
    if (
      this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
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

  /**
   * 把 adapter 的提案描述转成协议 `approval_req{kind:'edit'}`：
   * 完整 patch 存 blob 填 `patchRef`，preview 截断到事件 8 KiB 预算内；
   * 底稿哈希留 host 内部（客户端只回 proposalId）。
   */
  private async buildProposalApproval(
    requestId: string,
    approval: AdapterApprovalEvent,
    source: AdapterApprovalProposal,
  ): Promise<{ request: ChatApprovalRequestEvent; proposal: PendingProposal } | null> {
    const proposalId = `${requestId}-p`
    const path = source.path.slice(0, 2000)
    const tool = source.tool.slice(0, 128)
    let patchRef: ChatBlobRef | undefined
    if (source.patch !== undefined && source.patch.length > 0) {
      try {
        patchRef = await this.putBlobToChat(
          Buffer.from(source.patch, 'utf8'),
          'text/x-diff; charset=utf-8',
          { requestId },
        )
      } catch (error) {
        this.logger.warn(`failed to store proposal patch as blob: ${(error as Error).message}`)
      }
    }
    const baseHash =
      source.baseState === 'present'
        ? (source.baseHash ?? (await this.hashProposalBase(path)))
        : undefined
    const previewLimit = 4000
    let preview = (source.preview ?? source.patch ?? '').slice(0, previewLimit)
    const build = (): ChatApprovalRequestEvent => ({
      type: 'approval_req',
      requestId,
      kind: 'edit',
      tool,
      summary: approval.summary.slice(0, 500) || '修改文件',
      target: path,
      choices: [...approval.choices],
      proposal: {
        proposalId,
        path,
        added: source.added,
        removed: source.removed,
        preview,
        ...(patchRef !== undefined ? { patchRef } : {}),
        baseState: source.baseState,
        editable: source.editable,
      },
    })
    let request = build()
    while (
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
      preview.length > 0
    ) {
      preview = preview.slice(0, Math.floor(preview.length / 2))
      request = build()
    }
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
      return null
    }
    return {
      request,
      proposal: {
        proposalId,
        path,
        tool,
        baseState: source.baseState,
        ...(baseHash !== undefined ? { baseHash } : {}),
        editable: source.editable,
      },
    }
  }

  /**
   * 把 adapter 的计划描述转成协议 `approval_req{kind:'plan'}`（V4/V12）：
   * 完整正文冻结为 blob 填 `plan.ref`，内联 `plan.text` 裁剪到 8 KiB 事件预算内。
   */
  private async buildPlanApproval(
    requestId: string,
    approval: AdapterApprovalEvent,
    source: AdapterApprovalPlan,
  ): Promise<ChatApprovalRequestEvent | null> {
    const tool = approval.tool.slice(0, 128)
    const path = source.path !== undefined && source.path.length > 0 ? source.path.slice(0, 2000) : undefined
    let ref: ChatBlobRef | undefined
    if (source.text.length > 0) {
      try {
        ref = await this.putBlobToChat(
          Buffer.from(source.text, 'utf8'),
          'text/markdown; charset=utf-8',
          { requestId },
        )
      } catch (error) {
        this.logger.warn(`failed to store plan as blob: ${(error as Error).message}`)
      }
    }
    let preview = source.text.slice(0, 4000)
    const build = (): ChatApprovalRequestEvent => ({
      type: 'approval_req',
      requestId,
      kind: 'plan',
      tool,
      summary: approval.summary.slice(0, 500) || '审阅实现计划',
      ...(path !== undefined ? { target: path } : {}),
      choices: [...approval.choices],
      plan: {
        text: preview,
        ...(ref !== undefined ? { ref } : {}),
        ...(path !== undefined ? { path } : {}),
        editable: source.editable,
      },
    })
    let request = build()
    while (
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES &&
      preview.length > 0
    ) {
      preview = preview.slice(0, Math.floor(preview.length / 2))
      request = build()
    }
    if (Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_APPROVAL_REQUEST_BYTES) {
      return null
    }
    return request
  }

  private proposalPath(path: string): string {
    const cwd = this.meta?.cwd ?? process.cwd()
    return isAbsolute(path) ? path : resolvePath(cwd, path)
  }

  private async hashProposalBase(path: string): Promise<string | undefined> {
    try {
      const data = await readFile(this.proposalPath(path))
      return createHash('sha256').update(data).digest('hex')
    } catch {
      return undefined
    }
  }

  /**
   * 审批回传前重新比对磁盘底稿（存在性 + sha256）。失败时返回变化说明。
   * `absent` 的提案要求文件仍不存在；`present` 要求文件存在且哈希一致。
   */
  private async proposalBaseChanged(proposal: PendingProposal): Promise<boolean> {
    let exists = true
    let hash: string | undefined
    try {
      const data = await readFile(this.proposalPath(proposal.path))
      hash = createHash('sha256').update(data).digest('hex')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') exists = false
      else return true
    }
    if (proposal.baseState === 'absent') return exists
    if (!exists) return true
    if (proposal.baseHash === undefined) return false
    return hash !== proposal.baseHash
  }

  /** 超过 8 KiB / pending 上限的问题请求：取消原生请求并写有界 notice，不留无解 pending。 */
  private async handleAdapterQuestion(
    event: Extract<AdapterEvent, { type: 'question' }>,
  ): Promise<void> {
    if (this.adapter?.answerQuestion === undefined) {
      await this.record({
        type: 'notice',
        level: 'warn',
        code: 'question_unsupported',
        message: '该引擎版本不支持问题卡，已取消该请求',
      })
      return
    }
    const requestId = nextApprovalRequestId(this.instance, ++this.approvalCounter)
    const request: ChatQuestionRequestEvent = {
      type: 'question_req',
      requestId,
      ownerRef: event.ownerRef,
      questions: event.questions,
    }
    const overLimit =
      this.pending.size + this.pendingQuestions.size >= MAX_PENDING_APPROVALS ||
      Buffer.byteLength(JSON.stringify(request), 'utf8') > MAX_CHAT_INTERACTION_EVENT_BYTES ||
      !chatQuestionRequestEventSchema.safeParse(request).success
    if (overLimit) {
      await this.cancelNativeQuestion(event.nativeRef)
      await this.record({
        type: 'notice',
        level: 'warn',
        code: 'question_rejected',
        message: '问题请求过大或过多，已取消原生请求',
      })
      return
    }
    this.pendingQuestions.set(requestId, { request, nativeRef: event.nativeRef })
    await this.record(request)
  }

  private async cancelNativeQuestion(nativeRef: string): Promise<void> {
    const answerQuestion = this.adapter?.answerQuestion
    if (answerQuestion === undefined) return
    try {
      await answerQuestion.call(this.adapter, nativeRef, { status: 'cancelled' })
    } catch (error) {
      this.logger.warn(`failed to cancel native question: ${(error as Error).message}`)
    }
  }

  private async expireQuestionByNativeRef(nativeRef: string, note: string): Promise<void> {
    for (const [requestId, entry] of this.pendingQuestions) {
      if (entry.nativeRef !== nativeRef) continue
      this.pendingQuestions.delete(requestId)
      await this.record({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: note,
      })
      return
    }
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
    const entries: ChatStreamEvent[] = []
    for (const [requestId] of this.pending) {
      entries.push({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: HOST_EXIT_NOTE,
      })
    }
    for (const [requestId] of this.pendingQuestions) {
      entries.push({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: HOST_EXIT_NOTE,
      })
    }
    this.pending.clear()
    this.pendingQuestions.clear()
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
    extra?: { editedText?: string; message?: string },
  ): Promise<void> {
    const adapter = this.adapter
    if (adapter === null) throw new Error('引擎运行时不可用')
    await adapter.answer(nativeRef, decision, extra)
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
        case 'answer':
          await this.opAnswer(body)
          this.respond(id, {})
          return
        case 'setMode':
          await this.opSetMode(body)
          this.respond(id, {})
          return
        case 'setModel':
          await this.opSetModel(body)
          this.respond(id, {})
          return
        case 'queueEdit':
          await this.opQueueEdit(body)
          this.respond(id, {})
          return
        case 'fork':
          this.respond(id, await this.opFork(body))
          return
        case 'rewindFiles':
          this.respond(id, await this.opRewindFiles(body))
          return
        case 'revert':
          this.respond(id, await this.opRevert(body))
          return
        case 'compact':
          await this.opCompact(body)
          this.respond(id, {})
          return
        case 'rename':
          await this.opRename(body)
          this.respond(id, {})
          return
        case 'mcp':
          this.respond(id, await this.opMcp(body))
          return
        case 'export':
          this.respond(id, await this.opExport(body))
          return
        case 'diff':
          this.respond(id, await this.opDiff(body))
          return
        case 'childHistory':
          this.respond(id, await this.opChildHistory(body))
          return
        case 'close':
          await this.opClose()
          this.respond(id, {})
          // 先落 closedAt 并回复，再优雅关闭 socket（不 destroy，确保响应写出）。
          this.socket?.end()
          return
        case 'snapshot': {
          const result = await this.opSnapshot(body)
          this.respond(id, result)
          return
        }
        case 'catalog':
          this.respond(id, await this.buildCatalog())
          return
        case 'state':
          this.respond(id, {
            summary: this.summary(true),
            runningTools: this.state?.runningTools.size ?? 0,
          })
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
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
    // clientProto 缺省视为 2；v3 形状的请求只有协商 chat.v3 的 Web 才会发出。
    const clientProto = body.clientProto === 3 ? 3 : 2

    let payload: SendPayload
    let displayText: string
    if ('input' in body || 'clientMessageId' in body) {
      if (clientProto === 2) {
        throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3，不能使用 v3 发送形状')
      }
      const parsed = chatSendV3BodySchema.safeParse({ chatId: this.meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
      await this.ensureAdapterCatalog()
      const features = new Set(this.adapterCatalog?.features ?? [])
      const built = this.buildSendPayload(parsed.data, features)
      payload = built.payload
      displayText = built.displayText
    } else {
      const parsed = chatSendBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.send body')
      payload = {
        text: parsed.data.text,
        ...(parsed.data.attachments !== undefined ? { attachments: parsed.data.attachments } : {}),
      }
      displayText = parsed.data.text
    }

    // OpenCode 有暂存回退时：v2 / 缺 revertVersion 的 v3 发送被拒（REVERT_STAGED），防止拿过期横幅提交。
    const revert = this.state?.revert
    if (revert?.staged === true) {
      const supplied = isRecord(body) && typeof body.revertVersion === 'number' ? body.revertVersion : undefined
      if (clientProto === 2 || supplied !== revert.version) {
        throw new ChatOpError('REVERT_STAGED', '存在暂存回退：发送必须携带当前 revertVersion')
      }
    }

    // 幂等：同 (chatId, clientMessageId) 重试同内容不重复发送；内容不同返回 CONFLICT。
    const clientMessageId = payload.clientMessageId
    if (clientMessageId !== undefined) {
      const existing = this.state?.messages.find(item => item.clientMessageId === clientMessageId)
      if (existing !== undefined) {
        if (existing.text !== displayText) {
          throw new ChatOpError('CONFLICT', `clientMessageId ${clientMessageId} 已用于不同内容`)
        }
        return
      }
    }

    if (this.adapter === null) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    }
    // 无 delivery（普通发送）仍要求空闲；排队/插话/立即发送允许运行中提交。
    if (payload.delivery === undefined && this.state !== null && this.state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    const rawAttachments = payload.attachments
    const attachments =
      rawAttachments === undefined ? undefined : await prepareImageAttachments(rawAttachments)
    const outgoing: SendPayload = {
      ...payload,
      ...(attachments !== undefined && attachments.length > 0
        ? { attachments }
        : { attachments: undefined }),
    }
    if (outgoing.attachments === undefined) delete outgoing.attachments

    // V12：携带匹配 revertVersion 的下一条发送会让暂存回退定稿，代际递增并清掉 staged。
    if (revert?.staged === true) {
      await this.bumpAnchorGeneration()
      await this.record({
        type: 'revert_state',
        staged: false,
        version: revert.version,
      })
    }

    await this.ensureAdapterCatalog()
    const preAnchor =
      payload.delivery === undefined ? this.adapter.prepareUserAnchor?.(outgoing) : undefined
    let recordedAnchor: ChatAnchorEntry | undefined
    await this.record(seq => {
      const messageId = `m${seq}`
      const baseMessage: ChatMessage = {
        role: 'user',
        text: displayText,
        at: nowIso(),
        id: messageId,
        ...(clientMessageId !== undefined ? { clientMessageId } : {}),
        ...(attachments !== undefined && attachments.length > 0
          ? { attachments: attachments.map(item => withoutEmpty(item)) }
          : {}),
      }
      if (preAnchor !== undefined && this.meta !== null) {
        const nativeSession =
          preAnchor.nativeSession.length > 0 ? preAnchor.nativeSession : (this.meta.resumeId ?? '')
        recordedAnchor = {
          id: messageId,
          nativeSession,
          generation: this.anchorGeneration,
          ...(preAnchor.claude !== undefined ? { claude: preAnchor.claude } : {}),
          ...(preAnchor.opencode !== undefined ? { opencode: preAnchor.opencode } : {}),
        }
        this.anchors.set(messageId, recordedAnchor)
        const actions = computeMessageActions(baseMessage, recordedAnchor, {
          engine: this.meta.engine,
          nativeSession: nativeSession.length > 0 ? nativeSession : undefined,
          generation: this.anchorGeneration,
          features: this.currentFeatures(),
        })
        if (actions !== undefined) baseMessage.actions = actions
      }
      return {
        type: 'message',
        message: baseMessage,
      }
    })
    if (recordedAnchor !== undefined) {
      await appendChatAnchor(this.options.root, this.options.chatId, recordedAnchor)
    }
    try {
      await this.adapter.send(outgoing)
    } catch (error) {
      await this.record({
        type: 'error',
        kind: 'engine',
        message: `发送失败：${(error as Error).message}`,
      })
      throw new ChatOpError('INTERNAL', (error as Error).message)
    }
  }

  /**
   * V5 执行端校验：把 v3 输入转成适配器载荷，并按适配器 catalog 能力门控。
   * 未声明能力时拒绝对应字段（UNSUPPORTED_BY_DEVICE），不静默降级成普通 prompt。
   */
  private buildSendPayload(
    input: ChatSendV3Body,
    features: ReadonlySet<string>,
  ): { payload: SendPayload; displayText: string } {
    const base = {
      ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
      clientMessageId: input.clientMessageId,
    }
    if (input.delivery !== undefined) {
      const required: Partial<Record<ChatSendDelivery, string>> = {
        queue: 'queue',
        steer: 'steer',
        interrupt: 'interrupt',
      }
      const feature = required[input.delivery]
      if (feature === undefined) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', `delivery ${input.delivery} 尚未对外公布`)
      }
      if (!features.has(feature)) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', `该引擎不支持 ${input.delivery} 发送`)
      }
    }
    if (input.input.kind === 'prompt') {
      const mentions = input.input.mentions
      if (mentions !== undefined && mentions.length > 0 && !features.has('mentions')) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 mentions')
      }
      // prompt 首字符是 `/` 或 `!` 时按纯文本处理：这里直接作为 text，不当作命令。
      return {
        payload: {
          ...base,
          text: input.input.text,
          ...(input.input.attachments !== undefined ? { attachments: input.input.attachments } : {}),
          ...(mentions !== undefined && mentions.length > 0 ? { mentions } : {}),
        },
        displayText: input.input.text,
      }
    }
    if (input.input.kind === 'command') {
      const name = input.input.name
      if (isChatCommandDenied(name)) {
        throw new ChatOpError('BAD_REQUEST', `命令 /${name} 不允许在对话中执行`)
      }
      if (CHAT_TYPED_OP_COMMANDS.has(name.toLowerCase())) {
        throw new ChatOpError(
          'BAD_REQUEST',
          `命令 /${name} 会改变模型/权限/会话状态，请使用界面操作`,
        )
      }
      if (!features.has('commands')) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持命令执行')
      }
      const displayText = `/${name}${input.input.args !== undefined ? ` ${input.input.args}` : ''}`
      return {
        payload: {
          ...base,
          text: '',
          command: {
            name,
            ...(input.input.args !== undefined ? { args: input.input.args } : {}),
          },
        },
        displayText,
      }
    }
    if (!features.has('shell')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 shell 输入')
    }
    return {
      payload: { ...base, text: '', shell: { command: input.input.command } },
      displayText: `!${input.input.command}`,
    }
  }

  private async ensureAdapterCatalog(): Promise<void> {
    if (this.adapterCatalog !== null) return
    const adapter = this.adapter
    if (adapter?.catalog === undefined) return
    try {
      this.adapterCatalog = await adapter.catalog()
    } catch (error) {
      this.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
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
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
    const clientProto = body.clientProto === 3 ? 3 : 2

    let requestId: string
    let decision: ChatApprovalDecision
    let note: string | undefined
    let proposalId: string | undefined
    let editedText: string | undefined
    let nextMode: ChatMode | undefined
    const v3Shape =
      clientProto === 3 ||
      'message' in body ||
      'edited' in body ||
      'proposalId' in body ||
      'nextMode' in body
    if (v3Shape) {
      const parsed = chatApproveV3BodySchema.safeParse({ chatId: this.meta.chatId, ...body })
      if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
      if (clientProto === 2) {
        // V1 上行约束：v2 窗口不得使用 v3 专属字段。
        throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
      }
      requestId = parsed.data.requestId
      decision = parsed.data.decision
      proposalId = parsed.data.proposalId
      editedText = parsed.data.edited?.text
      nextMode = parsed.data.nextMode
      if (parsed.data.message !== undefined) note = parsed.data.message.slice(0, MAX_CHAT_TEXT_CHARS)
    } else {
      const input = body as unknown as ChatApproveInput
      if (typeof input.requestId !== 'string' || !isApprovalDecision(input.decision)) {
        throw new ChatOpError('BAD_REQUEST', 'invalid chat.approve body')
      }
      requestId = input.requestId
      decision = input.decision
    }

    const entry = this.pending.get(requestId)
    if (entry === undefined) {
      throw new ChatOpError('APPROVAL_STALE', '审批已失效或已被处理')
    }
    // V1 上行约束：v2 窗口不能处理 v3 专属的 edit/plan 请求；不消费，留给 v3 窗口。
    if (clientProto === 2 && (entry.request.kind === 'edit' || entry.request.kind === 'plan')) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '该审批需要协商 chat.v3 才能处理')
    }
    if (!entry.request.choices.includes(decision)) {
      // 非法 choice 不消费。
      throw new ChatOpError('BAD_REQUEST', `decision ${decision} is not offered`)
    }

    // 计划审阅（V4/V12）：支持编辑计划后批准（updatedInput.plan）与串行段原子切换 nextMode。
    if (entry.request.kind === 'plan') {
      if (editedText !== undefined) {
        if (entry.request.plan?.editable !== true) {
          throw new ChatOpError('BAD_REQUEST', '该计划不允许编辑后批准')
        }
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝时不能携带编辑内容')
        }
      }
      if (nextMode !== undefined) {
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝计划时不能指定 nextMode')
        }
        const allowedPlanModes =
          this.meta.engine === 'claude' ? ['default', 'acceptEdits'] : []
        if (
          !isChatModeFor(this.meta.engine, nextMode) ||
          (allowedPlanModes.length > 0 && !allowedPlanModes.includes(nextMode))
        ) {
          throw new ChatOpError('BAD_REQUEST', `计划批准不支持切换到模式 ${nextMode}`)
        }
      }
    } else if (nextMode !== undefined) {
      throw new ChatOpError('BAD_REQUEST', 'nextMode 仅适用于计划审阅批准')
    }

    // 单次提案审阅（V4）：proposalId 必须匹配；编辑后接受只在 editable:true 时允许。
    if (entry.proposal !== undefined) {
      if (proposalId === undefined || proposalId !== entry.proposal.proposalId) {
        throw new ChatOpError('APPROVAL_STALE', '提案已变化，请刷新后重试')
      }
      if (editedText !== undefined) {
        if (!entry.proposal.editable) {
          throw new ChatOpError('BAD_REQUEST', '该提案不允许编辑后接受')
        }
        if (decision === 'reject') {
          throw new ChatOpError('BAD_REQUEST', '拒绝时不能携带编辑内容')
        }
      }
      // 回传 allow 前重新比对底稿：变了就作废旧请求，尝试重新提案。
      if (decision !== 'reject' && (await this.proposalBaseChanged(entry.proposal))) {
        await this.expireApproval(requestId, entry, PROPOSAL_BASE_CHANGED_NOTE)
        await this.reproposeAfterBaseChange(requestId, entry)
        return
      }
    }

    // 先同步消费，保证并发决定只有第一个生效。
    this.pending.delete(requestId)
    if (this.meta !== null) {
      this.meta.pendingNativeConfirms.push(requestId)
      await this.persistMetaInBarrier()
    }
    try {
      // 只有原生回传成功后才写 approval_res(decided) 并 ACK。
      await this.answerAdapter(entry.nativeRef, decision, {
        ...(editedText !== undefined ? { editedText } : {}),
        ...(note !== undefined ? { message: note } : {}),
      })
    } catch (error) {
      await this.clearNativeConfirm(requestId)
      // 确定未发出：恢复 pending，用户可重试；可能已送达：记 expired，不自动重发。
      if (error instanceof AdapterConfirmError && error.delivery === 'not-sent') {
        this.pending.set(requestId, entry)
        await this.recordAnswerFailure(error)
        throw new ChatOpError('INTERNAL', `审批回传失败：${(error as Error).message}`)
      }
      await this.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: CONFIRM_UNKNOWN_NOTE,
        ...this.requestKindField(entry.request),
      })
      return
    }
    await this.record({
      type: 'approval_res',
      requestId,
      status: 'decided',
      decision,
      by: 'user',
      ...(note !== undefined && decision === 'reject' ? { note } : {}),
      ...this.requestKindField(entry.request),
    })
    await this.clearNativeConfirm(requestId)
    // V4：计划批准带 nextMode 时，在串行段内把回传和切换模式一起原子完成。
    if (
      entry.request.kind === 'plan' &&
      decision !== 'reject' &&
      nextMode !== undefined &&
      this.adapter !== null &&
      this.meta !== null
    ) {
      await this.adapter.setMode(nextMode)
      this.meta.mode = nextMode
      this.meta.updatedAt = nowIso()
      if (this.state !== null) this.state.mode = nextMode
      await this.persistMetaInBarrier()
      await this.record({ type: 'mode_changed', mode: nextMode })
    }
  }

  private requestKindField(request: ChatApprovalRequestEvent): { requestKind?: 'edit' | 'plan' } {
    return request.kind === 'edit' || request.kind === 'plan'
      ? { requestKind: request.kind }
      : {}
  }

  private async clearNativeConfirm(requestId: string): Promise<void> {
    if (this.meta === null) return
    this.meta.pendingNativeConfirms = this.meta.pendingNativeConfirms.filter(
      item => item !== requestId,
    )
    await this.persistMetaInBarrier()
  }

  private async expireApproval(
    requestId: string,
    entry: PendingApproval,
    note: string,
  ): Promise<void> {
    this.pending.delete(requestId)
    await this.record({
      type: 'approval_res',
      requestId,
      status: 'expired',
      by: 'host',
      note,
      ...this.requestKindField(entry.request),
    })
  }

  /**
   * 底稿变化后尝试重新提案（V4）：适配器实现 `repropose` 且返回新提案时，用新
   * requestId / proposalId 重新发起；否则写 notice，明确不自动重发。
   */
  private async reproposeAfterBaseChange(
    previousRequestId: string,
    entry: PendingApproval,
  ): Promise<void> {
    const adapter = this.adapter
    const repropose = adapter?.repropose
    let proposal: AdapterApprovalProposal | null = null
    if (repropose !== undefined) {
      try {
        proposal = await repropose.call(adapter, entry.nativeRef)
      } catch (error) {
        this.logger.warn(`adapter repropose failed: ${(error as Error).message}`)
      }
    }
    if (this.state === null || proposal === null) {
      await this.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '文件已变化，原修改提案已失效，请重新发起',
      })
      return
    }
    if (this.state.pending.size + this.state.questions.size >= MAX_PENDING_APPROVALS) {
      await this.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '文件已变化且待确认请求过多，请稍后重新发起',
      })
      return
    }
    const requestId = nextApprovalRequestId(this.instance, ++this.approvalCounter)
    const approval: AdapterApprovalEvent = {
      type: 'approval',
      nativeRef: entry.nativeRef,
      kind: 'edit',
      tool: entry.proposal?.tool ?? entry.request.tool,
      summary: entry.request.summary,
      choices: [...entry.request.choices],
      proposal,
    }
    const built = await this.buildProposalApproval(requestId, approval, proposal)
    if (built === null) {
      await this.record({
        type: 'notice',
        level: 'warn',
        code: 'proposal_base_changed',
        message: '新提案过大，已取消；请重新发起',
      })
      return
    }
    this.pending.set(requestId, {
      request: built.request,
      nativeRef: entry.nativeRef,
      proposal: built.proposal,
    })
    await this.record(built.request)
    this.logger.debug(`reproposed edit approval ${previousRequestId} -> ${requestId}`)
  }

  private async opSetMode(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const clientProto = body.clientProto === 3 ? 3 : 2
    const parsed = chatSetModeBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setMode body')
    const mode = parsed.data.mode
    if (!isChatModeFor(this.meta.engine, mode)) {
      throw new ChatOpError('BAD_REQUEST', `mode ${mode} is not supported by ${this.meta.engine}`)
    }
    // V6：v3 放开运行中切换（按适配器原生语义即时或下一轮生效）；v2 仍要求空闲。
    if (clientProto !== 3 && this.state !== null && this.state.turnState !== 'idle') {
      throw new ChatOpError('CHAT_BUSY', '仅空闲时才能切换模式')
    }
    if (this.adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    await this.adapter.setMode(mode)
    this.meta.mode = mode
    this.meta.updatedAt = nowIso()
    if (this.state !== null) this.state.mode = mode
    await this.persistMetaInBarrier()
    await this.record({ type: 'mode_changed', mode })
  }

  /** V6：只允许本对话 catalog 目录内的模型；失败不改 current。 */
  private async opSetModel(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatSetModelBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.setModel body')
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (adapter.setModel === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持切换模型')
    }
    const target = this.catalogModels().find(model => model.id === parsed.data.model)
    if (target === undefined) {
      throw new ChatOpError('BAD_REQUEST', '模型不在本对话的目录内')
    }
    if (
      parsed.data.variant !== undefined &&
      target.variants !== undefined &&
      !target.variants.includes(parsed.data.variant)
    ) {
      throw new ChatOpError('BAD_REQUEST', 'variant 不在该模型允许的取值内')
    }
    if (
      parsed.data.effort !== undefined &&
      target.efforts !== undefined &&
      !target.efforts.includes(parsed.data.effort)
    ) {
      throw new ChatOpError('BAD_REQUEST', 'effort 不在该模型允许的取值内')
    }
    if (parsed.data.thinking === true && target.thinking === false) {
      throw new ChatOpError('BAD_REQUEST', '该模型不支持 thinking')
    }
    const request: SetModelRequest = {
      model: parsed.data.model,
      ...(parsed.data.variant !== undefined ? { variant: parsed.data.variant } : {}),
      ...(parsed.data.effort !== undefined ? { effort: parsed.data.effort } : {}),
      ...(parsed.data.thinking !== undefined ? { thinking: parsed.data.thinking } : {}),
    }
    await adapter.setModel(request)
    await this.record({
      type: 'model_changed',
      model: request.model,
      ...(request.variant !== undefined ? { variant: request.variant } : {}),
      ...(request.effort !== undefined ? { effort: request.effort } : {}),
      ...(request.thinking !== undefined ? { thinking: request.thinking } : {}),
    })
  }

  /** V5：编辑排队项。host 校验 clientMessageId / version / op 能力后透传给适配器。 */
  private async opQueueEdit(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatQueueEditBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.queueEdit body')
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (adapter.queueEdit === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持编辑排队项')
    }
    const item = this.state?.queue?.items.find(
      entry => entry.clientMessageId === parsed.data.clientMessageId,
    )
    if (item === undefined) {
      throw new ChatOpError('NOT_FOUND', '排队项不存在或已送达')
    }
    if (item.version !== parsed.data.version) {
      throw new ChatOpError('CONFLICT', '排队项版本已变化，请刷新后重试')
    }
    await this.ensureAdapterCatalog()
    const features = new Set(this.adapterCatalog?.features ?? [])
    if (parsed.data.op === 'replace') {
      if (!item.actions.includes('replace')) {
        throw new ChatOpError(
          'UNSUPPORTED_BY_DEVICE',
          '该排队项不支持替换编辑（第三批仅对声明 replace 的队列项开放）',
        )
      }
      if (item.state !== 'queued') {
        throw new ChatOpError('CONFLICT', '排队项已开始发送，无法替换')
      }
    }
    if (parsed.data.op === 'cancel' && !features.has('queueCancel')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持取消排队项')
    }
    if (parsed.data.op === 'steer' && !features.has('steer')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持插话')
    }
    const request: QueueEditRequest = {
      clientMessageId: parsed.data.clientMessageId,
      version: parsed.data.version,
      op: parsed.data.op,
      ...(parsed.data.text !== undefined ? { text: parsed.data.text } : {}),
    }
    await adapter.queueEdit(request)
  }

  /**
   * V9 破坏性操作公共排他段前置：
   * 1. 确认对话处于空闲（非 running）；
   * 2. 确认无活跃待发送排队项（queued / sending）。
   */
  private requireDestructiveIdle(): void {
    if (this.state === null || this.meta === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (this.meta.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '对话已关闭')
    }
    if (this.state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中，请先停止')
    }
    const hasActiveQueue =
      this.state.queue?.items.some(item => item.state === 'queued' || item.state === 'sending') ??
      false
    if (hasActiveQueue) {
      throw new ChatOpError('CHAT_BUSY', '存在待发送排队项，请先取消或等待完成')
    }
  }

  /** V2/V9：重新校验消息及其原生锚点仍属于当前 nativeSession 与当前 generation。 */
  private requireValidUserAnchor(messageId: string): {
    message: ChatMessage
    index: number
    anchor: ChatAnchorEntry
  } {
    if (this.state === null || this.meta === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    const index = this.state.messages.findIndex(item => item.id === messageId)
    const message = index >= 0 ? this.state.messages[index] : undefined
    if (message === undefined || message.role !== 'user') {
      throw new ChatOpError('BAD_REQUEST', '未找到对应的用户消息')
    }
    const anchor = this.anchors.get(messageId)
    if (
      anchor === undefined ||
      this.meta.resumeId === undefined ||
      this.meta.resumeId.length === 0 ||
      anchor.nativeSession !== this.meta.resumeId ||
      anchor.generation !== this.anchorGeneration
    ) {
      throw new ChatOpError('CONFLICT', '该消息缺少有效锚点或锚点已过期，无法执行此操作')
    }
    return { message, index, anchor }
  }

  /** V9 `chat.fork`：分叉对话（可选先在原会话回退文件）。支持 opId 幂等与 blob 硬链接继承。 */
  private async opFork(body: unknown): Promise<ChatForkResponse> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const childChatId = typeof body.childChatId === 'string' ? body.childChatId : ''
    if (!chatIdSchema.safeParse(childChatId).success) {
      throw new ChatOpError('INTERNAL', 'missing childChatId for chat.fork')
    }
    const { childChatId: _c, ...restBody } = body
    const parsed = chatForkBodySchema.safeParse({ chatId: this.meta.chatId, ...restBody })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.fork body')

    const existingRecord = this.meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatForkResponse
    }

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('fork') || adapter.fork === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持分叉对话')
    }
    if (parsed.data.files === true && (!features.has('rewindFiles') || adapter.rewindFiles === undefined)) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回退文件')
    }

    this.requireDestructiveIdle()
    const { message: targetMessage, index: msgIndex, anchor } = this.requireValidUserAnchor(
      parsed.data.messageId,
    )

    if (this.meta.engine === 'claude') {
      if (anchor.claude?.userUuid === undefined) {
        throw new ChatOpError('CONFLICT', '该消息缺少 Claude 原生锚点')
      }
      // V2：首条输入没有 prevUuid，绝不省略参数从最新位置分叉。
      if (anchor.claude.prevUuid === undefined || anchor.claude.prevUuid.length === 0) {
        throw new ChatOpError('BAD_REQUEST', '首条消息之前没有可分叉的历史锚点')
      }
    } else if (this.meta.engine === 'opencode') {
      if (anchor.opencode?.messageId === undefined || anchor.opencode.messageId.length === 0) {
        throw new ChatOpError('CONFLICT', '该消息缺少 OpenCode 原生锚点')
      }
    }

    let filesResult: ChatForkResponse['files']
    let rewindError: string | undefined
    if (parsed.data.files === true) {
      if (this.meta.engine !== 'claude' || anchor.claude === undefined || adapter.rewindFiles === undefined) {
        throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持分叉并回退文件')
      }
      const rewind = await adapter.rewindFiles({ userUuid: anchor.claude.userUuid })
      filesResult = {
        status: rewind.status,
        ...(rewind.failed !== undefined && rewind.failed.length > 0 ? { failed: rewind.failed } : {}),
      }
      if (rewind.error !== undefined) rewindError = rewind.error
      if (rewind.status === 'failed') {
        const failedResponse: ChatForkResponse = {
          files: filesResult,
          ...(rewindError !== undefined ? { error: rewindError } : { error: '文件回退失败' }),
        }
        this.meta.opRecords = { ...(this.meta.opRecords ?? {}), [parsed.data.opId]: failedResponse }
        await this.persistMetaInBarrier()
        return failedResponse
      }
    }

    const familyRoot = this.meta.familyRoot ?? this.meta.chatId
    const familyDir =
      this.meta.engine === 'opencode' ? opencodeFamilyDir(this.options.root, familyRoot) : undefined
    const forkResult = await adapter.fork({
      nativeSession: this.meta.resumeId!,
      ...(anchor.claude?.userUuid !== undefined ? { userUuid: anchor.claude.userUuid } : {}),
      ...(anchor.claude?.prevUuid !== undefined ? { prevUuid: anchor.claude.prevUuid } : {}),
      ...(anchor.opencode?.messageId !== undefined ? { messageId: anchor.opencode.messageId } : {}),
      ...(familyDir !== undefined ? { familyDir } : {}),
    })

    const stamp = nowIso()
    try {
      await ensureChatDir(this.options.root, childChatId)
      await inheritChatBlobs(this.options.root, this.meta.chatId, childChatId)

      const childEvents: LoggedChatEvent[] = []
      const childAnchors: ChatAnchorEntry[] = []

      if (forkResult.initialMessages !== undefined) {
        for (const [idx, item] of forkResult.initialMessages.entries()) {
          const seq = idx + 1
          const id = `m${seq}`
          const entry: ChatAnchorEntry | undefined =
            item.claude !== undefined || item.opencode !== undefined
              ? {
                  id,
                  nativeSession: forkResult.resumeId,
                  generation: 0,
                  ...(item.claude !== undefined ? { claude: item.claude } : {}),
                  ...(item.opencode !== undefined ? { opencode: item.opencode } : {}),
                }
              : undefined
          if (entry !== undefined) childAnchors.push(entry)
          const msg: ChatMessage = {
            role: item.role,
            text: item.text.slice(0, MAX_CHAT_TEXT_CHARS),
            at: item.at ?? stamp,
            id,
          }
          const actions = computeMessageActions(msg, entry, {
            engine: this.meta.engine,
            nativeSession: forkResult.resumeId,
            generation: 0,
            features,
          })
          if (actions !== undefined) msg.actions = actions
          childEvents.push({ seq, event: { type: 'message', message: msg } })
        }
      } else {
        const inheritedMessages = this.state.messages.slice(0, msgIndex)
        for (const [idx, original] of inheritedMessages.entries()) {
          const seq = idx + 1
          const id = `m${seq}`
          const origAnchor = original.id !== undefined ? this.anchors.get(original.id) : undefined
          const entry: ChatAnchorEntry | undefined =
            origAnchor !== undefined
              ? {
                  ...origAnchor,
                  id,
                  nativeSession: forkResult.resumeId,
                  generation: 0,
                }
              : undefined
          if (entry !== undefined) childAnchors.push(entry)
          const msg: ChatMessage = {
            role: original.role,
            text: original.text,
            at: original.at,
            id,
            ...(original.attachments !== undefined ? { attachments: original.attachments } : {}),
          }
          const actions = computeMessageActions(msg, entry, {
            engine: this.meta.engine,
            nativeSession: forkResult.resumeId,
            generation: 0,
            features,
          })
          if (actions !== undefined) msg.actions = actions
          childEvents.push({ seq, event: { type: 'message', message: msg } })
        }
      }

      if (childEvents.length > 0) {
        await appendChatEvents(this.options.root, childChatId, childEvents)
      }
      if (childAnchors.length > 0) {
        await appendChatAnchors(this.options.root, childChatId, childAnchors)
      }

      const baseTitle = this.meta.title ?? targetMessage.text.split('\n')[0]?.trim().slice(0, 32)
      const childMeta: ChatMeta = {
        chatId: childChatId,
        engine: this.meta.engine,
        cwd: this.meta.cwd,
        mode: this.meta.mode,
        ...(baseTitle !== undefined && baseTitle.length > 0
          ? { title: `${baseTitle} (分支)`.slice(0, 200) }
          : {}),
        createdAt: stamp,
        updatedAt: stamp,
        resumeId: forkResult.resumeId,
        configRev: this.meta.configRev,
        ...(this.meta.engineVersion !== undefined ? { engineVersion: this.meta.engineVersion } : {}),
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
        ...(this.meta.engine === 'opencode' ? { familyRoot } : {}),
        ...(forkResult.forkFrom !== undefined ? { forkFrom: forkResult.forkFrom } : {}),
      }
      await writeChatMeta(this.options.root, childMeta)
    } catch (error) {
      // V3：创建失败时清理孤儿目录。
      await rm(chatPaths(this.options.root, childChatId).dir, { recursive: true, force: true }).catch(
        () => undefined,
      )
      throw error
    }

    const response: ChatForkResponse = {
      child: { chatId: childChatId },
      ...(filesResult !== undefined ? { files: filesResult } : {}),
      restoredInput: forkResult.restoredInput ?? targetMessage.text,
      ...(rewindError !== undefined ? { error: rewindError } : {}),
    }
    this.meta.opRecords = { ...(this.meta.opRecords ?? {}), [parsed.data.opId]: response }
    await this.persistMetaInBarrier()
    return response
  }

  /** V9 `chat.rewindFiles`：Claude 文件检查点回退（支持 opId 幂等）。 */
  private async opRewindFiles(body: unknown): Promise<ChatRewindFilesResponse> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatRewindFilesBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rewindFiles body')

    const existingRecord = this.meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatRewindFilesResponse
    }

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('rewindFiles') || adapter.rewindFiles === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回退文件')
    }

    this.requireDestructiveIdle()
    const { anchor } = this.requireValidUserAnchor(parsed.data.messageId)
    if (anchor.claude?.userUuid === undefined || anchor.claude.userUuid.length === 0) {
      throw new ChatOpError('CONFLICT', '该消息缺少文件检查点锚点')
    }

    const result = await adapter.rewindFiles({ userUuid: anchor.claude.userUuid })
    this.meta.opRecords = { ...(this.meta.opRecords ?? {}), [parsed.data.opId]: result }
    await this.persistMetaInBarrier()
    return result
  }

  /** V9 `chat.revert`：OpenCode 暂存 / 取消 / 提交回退（支持 opId 幂等与 version 递增）。 */
  private async opRevert(body: unknown): Promise<ChatRevertState> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatRevertBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.revert body')

    const existingRecord = this.meta.opRecords?.[parsed.data.opId]
    if (existingRecord !== undefined) {
      return existingRecord as ChatRevertState
    }

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('revert') || adapter.revert === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持暂存回退')
    }

    this.requireDestructiveIdle()
    const currentRevert = this.state.revert
    let nativeMessageId: string | undefined
    if (parsed.data.op === 'stage') {
      if (parsed.data.messageId === undefined) {
        throw new ChatOpError('BAD_REQUEST', 'revert stage 需要指定 messageId')
      }
      const { anchor } = this.requireValidUserAnchor(parsed.data.messageId)
      if (anchor.opencode?.messageId === undefined || anchor.opencode.messageId.length === 0) {
        throw new ChatOpError('CONFLICT', '该消息缺少 OpenCode 原生锚点')
      }
      nativeMessageId = anchor.opencode.messageId
    } else {
      if (currentRevert?.staged !== true) {
        throw new ChatOpError('CONFLICT', '当前没有暂存回退')
      }
      if (parsed.data.version !== undefined && parsed.data.version !== currentRevert.version) {
        throw new ChatOpError('CONFLICT', '暂存回退版本不匹配')
      }
    }

    const adapterResult = await adapter.revert({
      op: parsed.data.op,
      ...(nativeMessageId !== undefined ? { messageId: nativeMessageId } : {}),
    })
    const prevVersion = currentRevert?.version ?? 0
    const nextVersion =
      parsed.data.op === 'stage'
        ? Math.max(prevVersion + 1, adapterResult.version)
        : Math.max(prevVersion, adapterResult.version)
    const nextRevert: ChatRevertState =
      parsed.data.op === 'stage'
        ? {
            staged: true,
            version: nextVersion,
            ...(parsed.data.messageId !== undefined ? { messageId: parsed.data.messageId } : {}),
            ...(adapterResult.files !== undefined ? { files: adapterResult.files } : {}),
          }
        : {
            staged: false,
            version: nextVersion,
          }

    if (parsed.data.op === 'commit') {
      await this.bumpAnchorGeneration()
    }
    await this.record({
      type: 'revert_state',
      ...nextRevert,
    })
    this.meta.opRecords = { ...(this.meta.opRecords ?? {}), [parsed.data.opId]: nextRevert }
    await this.persistMetaInBarrier()
    return nextRevert
  }

  /** V9 `chat.compact`：主动触发上下文压缩。 */
  private async opCompact(body: unknown): Promise<void> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatCompactBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.compact body')

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('compact') || adapter.compact === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持手动压缩上下文')
    }
    if (this.state.turnState === 'running') {
      throw new ChatOpError('CHAT_BUSY', '对话正在生成中')
    }
    await adapter.compact()
  }

  /** V9 `chat.rename`：同步更新活 host 内存中的标题并落盘。 */
  private async opRename(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    const parsed = chatRenameBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.rename body')
    this.meta.title = parsed.data.title
    this.touchMeta()
    await this.persistMetaInBarrier()
  }

  /** V6/V9 `chat.mcp`：会话内 MCP 状态查询、临时启停与重连。 */
  private async opMcp(body: unknown): Promise<{ servers: ChatCatalogMcp[] }> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatMcpBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.mcp body')

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')

    if (parsed.data.op === 'status') {
      if (adapter.mcp !== undefined) {
        const servers = (await adapter.mcp({ op: 'status' })).slice(0, 256)
        this.adapterCatalog = { ...(this.adapterCatalog ?? {}), mcp: servers }
        return { servers }
      }
      if (features.has('mcpStatus')) {
        return { servers: (this.adapterCatalog?.mcp ?? []).slice(0, 256) }
      }
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持 MCP 状态查询')
    }

    if (!features.has('mcpControl') || adapter.mcp === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持会话内 MCP 控制')
    }
    const servers = (
      await adapter.mcp({
        op: parsed.data.op,
        ...(parsed.data.name !== undefined ? { name: parsed.data.name } : {}),
        ...(parsed.data.enabled !== undefined ? { enabled: parsed.data.enabled } : {}),
      })
    ).slice(0, 256)
    this.adapterCatalog = { ...(this.adapterCatalog ?? {}), mcp: servers }
    await this.record({ type: 'catalog_changed' })
    return { servers }
  }

  /** V9 `chat.export`：将会话内容导出为绑定本对话的 blob。 */
  private async opExport(body: unknown): Promise<{ blob: ChatBlobRef }> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatExportBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.export body')

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    if (!features.has('export')) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持导出会话')
    }
    const format = parsed.data.format ?? 'markdown'
    let content: string
    let mime: string
    if (this.adapter?.export !== undefined) {
      const result = await this.adapter.export({ format })
      content = result.content
      mime = result.mime
    } else if (format === 'json') {
      content = JSON.stringify(
        {
          chatId: this.meta.chatId,
          engine: this.meta.engine,
          cwd: this.meta.cwd,
          title: this.meta.title,
          messages: this.state.messages,
        },
        null,
        2,
      )
      mime = 'application/json; charset=utf-8'
    } else {
      const title = this.meta.title ?? this.meta.chatId
      const sections = [`# ${title}\n`]
      for (const message of this.state.messages) {
        const heading = message.role === 'user' ? '## 用户' : '## 助手'
        sections.push(`${heading}\n\n${message.text}\n`)
      }
      content = sections.join('\n')
      mime = 'text/markdown; charset=utf-8'
    }
    const blob = await this.putBlobToChat(Buffer.from(content, 'utf8'), mime)
    return { blob }
  }

  /** V9 `chat.diff`：按轮次或整会话汇总文件 diff。优先调 adapter.diff，回退汇总日志 file_diff。 */
  private async opDiff(body: unknown): Promise<{
    patch: string
    added: number
    removed: number
    truncated?: boolean
  }> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatDiffBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.diff body')

    if (this.adapter?.diff !== undefined) {
      const anchor =
        parsed.data.messageId !== undefined ? this.anchors.get(parsed.data.messageId) : undefined
      let nextMessageId: string | undefined
      if (parsed.data.scope === 'turn' && parsed.data.messageId !== undefined) {
        const idx = this.state.messages.findIndex(item => item.id === parsed.data.messageId)
        if (idx >= 0) {
          for (let cursor = idx + 1; cursor < this.state.messages.length; cursor += 1) {
            const candidate = this.state.messages[cursor]
            if (candidate?.role === 'user' && candidate.id !== undefined) {
              nextMessageId = this.anchors.get(candidate.id)?.opencode?.messageId
              break
            }
          }
        }
      }
      const res = await this.adapter.diff({
        scope: parsed.data.scope,
        ...(parsed.data.messageId !== undefined ? { messageId: parsed.data.messageId } : {}),
        ...(anchor?.claude !== undefined ? { claude: anchor.claude } : {}),
        ...(anchor?.opencode !== undefined
          ? {
              opencode: {
                messageId: anchor.opencode.messageId,
                ...(nextMessageId !== undefined ? { nextMessageId } : {}),
              },
            }
          : {}),
      })
      const truncated = res.truncated === true || res.patch.length > MAX_CHAT_TEXT_CHARS
      return {
        patch: res.patch.slice(0, MAX_CHAT_TEXT_CHARS),
        added: res.added,
        removed: res.removed,
        ...(truncated ? { truncated: true } : {}),
      }
    }

    return this.collectLogDiff(parsed.data.scope, parsed.data.messageId)
  }

  private async collectLogDiff(
    scope: 'turn' | 'chat',
    messageId?: string,
  ): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }> {
    const log = await readChatLog(this.options.root, this.options.chatId)
    let startSeq = 0
    let endSeq = Number.POSITIVE_INFINITY
    if (scope === 'turn') {
      const userEntries = log.events.filter(
        entry => entry.event.type === 'message' && entry.event.message.role === 'user',
      )
      if (messageId !== undefined) {
        const index = userEntries.findIndex(
          entry => entry.event.type === 'message' && entry.event.message.id === messageId,
        )
        if (index >= 0) {
          startSeq = userEntries[index]!.seq
          const next = userEntries[index + 1]
          if (next !== undefined) endSeq = next.seq
        }
      } else if (userEntries.length > 0) {
        startSeq = userEntries[userEntries.length - 1]!.seq
      }
    }
    const byPath = new Map<string, { added: number; removed: number; patch?: string }>()
    for (const entry of log.events) {
      if (entry.seq < startSeq || entry.seq >= endSeq) continue
      if (entry.event.type !== 'file_diff') continue
      byPath.set(entry.event.path, {
        added: entry.event.added,
        removed: entry.event.removed,
        ...(entry.event.patch !== undefined ? { patch: entry.event.patch } : {}),
      })
    }
    let added = 0
    let removed = 0
    const patches: string[] = []
    for (const [path, diff] of byPath) {
      added += diff.added
      removed += diff.removed
      if (diff.patch !== undefined && diff.patch.length > 0) {
        patches.push(`--- a/${path}\n+++ b/${path}\n${diff.patch}`)
      } else {
        patches.push(`--- a/${path}\n+++ b/${path}\n@@ +${diff.added} -${diff.removed} @@`)
      }
    }
    const rawPatch = patches.join('\n')
    const truncated = rawPatch.length > MAX_CHAT_TEXT_CHARS
    return {
      patch: rawPatch.slice(0, MAX_CHAT_TEXT_CHARS),
      added,
      removed,
      ...(truncated ? { truncated: true } : {}),
    }
  }

  /** V8 `chat.childHistory`：分页只读读取子会话历史。 */
  private async opChildHistory(body: unknown): Promise<{
    messages: ChatMessage[]
    nextCursor?: string
  }> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatChildHistoryBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.childHistory body')

    await this.ensureAdapterCatalog()
    const features = this.currentFeatures()
    const adapter = this.adapter
    if (adapter === null) throw new ChatOpError('SERVICE_UNAVAILABLE', '引擎运行时不可用')
    if (!features.has('childHistory') || adapter.childHistory === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持查看子会话历史')
    }
    const result = await adapter.childHistory({
      childRef: parsed.data.childRef,
      ...(parsed.data.cursor !== undefined ? { cursor: parsed.data.cursor } : {}),
    })
    return {
      messages: result.messages.slice(0, 200),
      ...(result.nextCursor !== undefined ? { nextCursor: result.nextCursor } : {}),
    }
  }

  /** V4：问题卡回答（严格互斥联合）；单写者消费，第二窗口 APPROVAL_STALE。 */
  private async opAnswer(body: unknown): Promise<void> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    if (!isRecord(body)) throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    if (body.clientProto !== 3) {
      throw new ChatOpError('PROTOCOL_UNSUPPORTED', '当前窗口未协商 chat.v3')
    }
    const parsed = chatAnswerBodySchema.safeParse({ chatId: this.meta.chatId, ...body })
    if (!parsed.success) throw new ChatOpError('BAD_REQUEST', 'invalid chat.answer body')
    const entry = this.pendingQuestions.get(parsed.data.requestId)
    if (entry === undefined) {
      throw new ChatOpError('APPROVAL_STALE', '问题已失效或已被回答')
    }
    const adapter = this.adapter
    if (adapter === null || adapter.answerQuestion === undefined) {
      throw new ChatOpError('UNSUPPORTED_BY_DEVICE', '该引擎不支持回答问题')
    }

    let response: AdapterQuestionAnswer
    let summary: string | undefined
    if ('cancel' in parsed.data) {
      response = { status: 'cancelled' }
    } else {
      const answers = validateQuestionAnswers(entry.request.questions, parsed.data.answers)
      response = { status: 'answered', answers }
      summary = summarizeQuestionAnswers(entry.request.questions, answers)
    }

    // 同步消费：并发窗口只有第一个生效。
    this.pendingQuestions.delete(parsed.data.requestId)
    try {
      await adapter.answerQuestion(entry.nativeRef, response)
    } catch (error) {
      if (error instanceof AdapterConfirmError && error.delivery === 'not-sent') {
        this.pendingQuestions.set(parsed.data.requestId, entry)
        await this.recordAnswerFailure(error)
        throw new ChatOpError('INTERNAL', `问题回答失败：${(error as Error).message}`)
      }
      await this.record({
        type: 'question_res',
        requestId: parsed.data.requestId,
        status: 'expired',
        by: 'host',
        summary: CONFIRM_UNKNOWN_NOTE,
      })
      return
    }
    await this.record({
      type: 'question_res',
      requestId: parsed.data.requestId,
      status: response.status === 'answered' ? 'answered' : 'cancelled',
      by: 'user',
      ...(summary !== undefined ? { summary } : {}),
    })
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
    const pendingQuestionIds = [...this.pendingQuestions.keys()]
    this.pending.clear()
    this.pendingQuestions.clear()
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
    for (const requestId of pendingQuestionIds) {
      await this.record({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: '对话已关闭',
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
    await this.persistMetaInBarrier()
    this.options.onClosed?.()
  }

  /**
   * 回放数据与屏障一次性捕获。
   *
   * host 是日志唯一写者：这里在写屏障内同步读取，拿到的是截止 `replayTo` 的一致前缀，
   * 不会与自己的压缩（写快照 → 写 meta → 截断）交错，因此 manager 无需二次读盘。
   * 尾部事件超过 IPC 余量时改发快照（快照受消息预算约束，体积有界）。
   */
  private async opSnapshot(body: unknown): Promise<ChatSnapshotResult> {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    const fromSeq =
      isRecord(body) && typeof body.fromSeq === 'number' && Number.isFinite(body.fromSeq)
        ? body.fromSeq
        : 0
    return this.runInWriteBarrier(async () => {
      await this.ensureAdapterCatalog()
      this.refreshStateMessageActions()
      const meta = this.meta
      const state = this.state
      if (meta === null || state === null) {
        throw new ChatOpError('INTERNAL', 'chat state missing')
      }
      const summary = buildChatSummary(meta, state, { hostAlive: true })
      const replayTo = this.lastSeq
      const snapshot = (): ChatSnapshotResult => ({
        summary,
        replayTo,
        // 快照代表「到当前 lastSeq 为止」的内存状态：标 baseSeq = lastSeq，
        // 这样 manager 不会再从旧 baseSeq 重放尾部（那会重复已含在快照里的内容）。
        snapshot: buildChatSnapshot(meta, state, { baseSeq: this.lastSeq }),
      })
      const refreshEntry = (entry: LoggedChatEvent): ChatReplayEvent =>
        entry.event.type === 'message'
          ? {
              seq: entry.seq,
              event: {
                type: 'message',
                message: this.refreshMessageAction(entry.event.message),
              },
            }
          : entry
      const tailPageResult = async (): Promise<ChatSnapshotResult> => {
        const page = await readChatLogPage(this.options.root, this.options.chatId, {
          beforeSeq: replayTo + 1,
          minSeq: meta.baseSeq + 1,
          maxTurns: HISTORY_PAGE_DEFAULT_TURNS,
          maxBytes: HISTORY_PAGE_DEFAULT_BYTES,
        })
        const events: ChatReplayEvent[] = [
          ...page.events.map(refreshEntry),
          ...page.unknownSeqs.map(seq => ({ seq, event: unsupportedEventGap(seq) })),
        ]
        events.sort((left, right) => left.seq - right.seq)
        if (!page.hasMore || page.oldestSeq === undefined || page.oldestSeq <= meta.baseSeq + 1) {
          return { summary, replayTo, events }
        }
        // 只回放最近若干轮完整事件，并在前缘下发不含重复 messages 的状态边界快照；
        // 前端识别 baseSeq > 0 且 messages 为空时，可通过 chat.history 向上按页加载更早历史。
        return {
          summary,
          replayTo,
          snapshot: buildChatSnapshot(meta, state, {
            baseSeq: page.oldestSeq - 1,
            omitMessages: true,
          }),
          events,
        }
      }

      if (fromSeq < meta.baseSeq) return snapshot()
      // 已追平屏障：无需读盘（常见于重连时 fromSeq = lastSeq）。
      if (fromSeq >= replayTo) return { summary, replayTo, events: [] }
      // 从头订阅（首次打开或刷新页面）：优先逆向取尾部完整事件页，既快又不丢工具卡/改动/思考块。
      if (fromSeq === 0) {
        const size = await chatLogSize(this.options.root, this.options.chatId)
        if (size > HISTORY_PAGE_DEFAULT_BYTES) return tailPageResult()
      }

      const log = await readChatLog(this.options.root, this.options.chatId)
      const events: ChatReplayEvent[] = []
      let bytes = 0
      const push = (entry: ChatReplayEvent): boolean => {
        bytes += Buffer.byteLength(JSON.stringify(entry), 'utf8')
        if (bytes > MAX_SNAPSHOT_REPLAY_BYTES) return false
        events.push(entry)
        return true
      }
      for (const entry of log.events) {
        if (entry.seq <= fromSeq || entry.seq > replayTo) continue
        if (!push(refreshEntry(entry))) return tailPageResult()
      }
      // 未来格式事件在回放里以同 seq 的 gap 出现，保证 Web 端 seq 连续。
      for (const seq of log.unknownSeqs) {
        if (seq <= fromSeq || seq > replayTo) continue
        if (!push({ seq, event: unsupportedEventGap(seq) })) return tailPageResult()
      }
      events.sort((left, right) => left.seq - right.seq)
      return { summary, replayTo, events }
    })
  }

  private summary(hostAlive: boolean): ChatSummary {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    return buildChatSummary(this.meta, this.state, { hostAlive })
  }

  /**
   * 合成 `chat.catalog` 响应（V6）：
   * - configRev 取对话绑定的 meta.configRev；
   * - models 第一批只列运行时默认模型（default:true），不按 adapter 目录展开；
   * - commands 过滤 CHAT_COMMAND_DENYLIST 与终端专属命令；
   * - features 取 adapter 声明与第一批放行集合的交集（无声明即空，Web 只读降级）。
   */
  private async buildCatalog(): Promise<ChatCatalogResponse> {
    if (this.meta === null) throw new ChatOpError('INTERNAL', 'chat meta missing')
    const adapter = this.adapter
    if (adapter?.catalog !== undefined) {
      try {
        this.adapterCatalog = await adapter.catalog()
      } catch (error) {
        this.logger.warn(`adapter catalog failed: ${(error as Error).message}`)
      }
    }
    const catalog = this.adapterCatalog ?? {}
    const state = this.state
    const model = state?.model?.model ?? this.runtime?.model
    const allowed = CHAT_CATALOG_FEATURES as readonly string[]
    const features = (catalog.features ?? [])
      .filter(feature => allowed.includes(feature))
      .slice(0, 64)
    const commands = (catalog.commands ?? [])
      .filter(
        command =>
          !isChatCommandDenied(command.name) &&
          !CHAT_TERMINAL_ONLY_COMMANDS.has(command.name.toLowerCase()),
      )
      .slice(0, 256)
    const current: ChatCatalogCurrent = {
      model: model ?? catalog.current?.model ?? 'default',
      ...(state?.model?.variant !== undefined
        ? { variant: state.model.variant }
        : catalog.current?.variant !== undefined
          ? { variant: catalog.current.variant }
          : {}),
      ...(state?.model?.effort !== undefined
        ? { effort: state.model.effort }
        : catalog.current?.effort !== undefined
          ? { effort: catalog.current.effort }
          : {}),
      ...(state?.model?.thinking !== undefined
        ? { thinking: state.model.thinking }
        : catalog.current?.thinking !== undefined
          ? { thinking: catalog.current.thinking }
          : {}),
      ...(catalog.current?.agent !== undefined ? { agent: catalog.current.agent } : {}),
      mode: state?.mode ?? this.meta.mode,
    }
    return {
      configRev: this.meta.configRev,
      features,
      commands,
      models: this.catalogModels(),
      current,
      agents: (catalog.agents ?? []).slice(0, 256),
      skills: (catalog.skills ?? []).slice(0, 256),
      mcp: (catalog.mcp ?? []).slice(0, 256),
    }
  }

  /**
   * 合成 `chat.catalog.models`（V6/V7）：本对话绑定的运行时目录 + 默认模型。
   * 目录为空时只列默认模型；默认模型只由 `defaultModels` 推导，仅供展示。
   */
  private catalogModels(): ChatCatalogModel[] {
    // 默认模型只由 defaultModels（运行时 `model`）推导，与当前选中的模型无关。
    const defaultModel = this.runtime?.model
    const result: ChatCatalogModel[] = []
    const seen = new Set<string>()
    if (defaultModel !== undefined) {
      result.push({ id: defaultModel, default: true })
      seen.add(defaultModel)
    }
    for (const entry of this.runtime?.models ?? []) {
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      result.push({ ...entry })
    }
    // A6：系统引擎（agy）的模型目录取引擎原生 availableModels（走设备订阅，不经 magpie 目录）。
    if (this.meta !== null && isSystemEngine(this.meta.engine)) {
      for (const entry of this.adapterCatalog?.models ?? []) {
        if (seen.has(entry.id)) continue
        seen.add(entry.id)
        result.push({ ...entry })
      }
    }
    return result.slice(0, 256)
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
      await this.persistMetaInBarrier().catch(() => undefined)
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

/**
 * V4 问题回答校验：未知 key、必答缺失、单选多选、allowOther 与重复值。
 * 不通过返回 BAD_REQUEST（该请求不被消费）。
 */
function validateQuestionAnswers(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): Record<string, string[]> {
  const known = new Set(questions.map(question => question.key))
  for (const key of Object.keys(answers)) {
    if (!known.has(key)) throw new ChatOpError('BAD_REQUEST', `未知的问题 key：${key}`)
  }
  const normalized: Record<string, string[]> = {}
  for (const question of questions) {
    const values = answers[question.key]
    if (values === undefined || values.length === 0) {
      if (question.required) {
        throw new ChatOpError('BAD_REQUEST', `缺少必答问题：${question.key}`)
      }
      continue
    }
    if (new Set(values).size !== values.length) {
      throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 的答案重复`)
    }
    if (!question.multiSelect && values.length !== 1) {
      throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 只允许单选`)
    }
    const allowed = new Set(question.options.map(option => option.value))
    for (const value of values) {
      if (question.allowOther) continue
      if (!allowed.has(value)) {
        throw new ChatOpError('BAD_REQUEST', `问题 ${question.key} 的选项不存在：${value}`)
      }
    }
    normalized[question.key] = values
  }
  return normalized
}

/** 有界答案摘要（供重连后恢复「已回答」状态）。 */
function summarizeQuestionAnswers(
  questions: readonly ChatQuestion[],
  answers: Record<string, string[]>,
): string {
  const parts: string[] = []
  for (const question of questions) {
    const values = answers[question.key]
    if (values === undefined || values.length === 0) continue
    parts.push(`${question.header ?? question.question}: ${values.join(', ')}`)
  }
  return parts.join('; ').slice(0, MAX_CHAT_TEXT_CHARS)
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
