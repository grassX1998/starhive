import { mkdir } from 'node:fs/promises'
import { connect, type Socket } from 'node:net'

import {
  HOST_PROTO,
  chatIdSchema,
  isSubagentToolCall,
  type ChatAttachment,
  type ChatBlobRef,
  type ChatEngine,
  type ChatMode,
  type ChatStreamEvent,
  type ChatSummary,
  type ErrorCode,
  type HostHello,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { getBrokerVersion } from '../version.js'
import { createEngineAdapter } from './adapters/index.js'
import { generateHostInstance, planRecoveryExpirations } from './approvals.js'
import type {
  AdapterHostApi,
  EngineAdapter,
  EngineRuntime,
  EngineRuntimeUnavailable,
} from './contracts.js'
import { ChatOpError } from './errors.js'
import { HostAdapterEventHandler } from './host/adapterEvents.js'
import { HostInteractionController } from './host/approvalsAndQuestions.js'
import { nowIso, startErrorKind } from './host/helpers.js'
import { SessionPlanWatcher } from './host/planWatcher.js'
import { HostSendAndControlOps } from './host/sendAndControl.js'
import { HostSessionOps } from './host/sessionOps.js'
import {
  buildOpSnapshot,
  checkHostLock,
  maybeCompactChatLog,
  removeHostLock,
  writeHostLock,
} from './host/snapshotAndLog.js'
import {
  HOST_CAPS,
  HOST_RECOVERY_NOTE,
  type AgentHostHandle,
  type AgentHostOptions,
} from './host/types.js'
import {
  appendChatEvent,
  appendChatEvents,
  applyChatStateEvent,
  buildChatSummary,
  chatPaths,
  ensureOpencodeFamilyDir,
  loadChatState,
  putChatBlob,
  readChatAnchors,
  readChatMeta,
  writeChatMeta,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from './log.js'
import { chatSocketPath } from './socket-path.js'
import {
  decodeHostLines,
  encodeHostLine,
  isRecord,
  type ChatHostOp,
  type HostToBrokerMessage,
} from './wire.js'

export { CHAT_TYPED_OP_COMMANDS, type AgentHostHandle, type AgentHostOptions } from './host/types.js'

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
  private readonly interactions: HostInteractionController
  private readonly events: HostAdapterEventHandler
  private readonly sendAndControl: HostSendAndControlOps
  private readonly sessionOps: HostSessionOps

  private meta: ChatMeta | null = null
  private state: ReconstructedChat | null = null
  private lastSeq = 0
  private instance = ''
  private adapter: EngineAdapter | null = null
  private adapterStarted = false
  private adapterReady: Promise<void> | null = null
  private runtimeUnavailableReported = false
  /** broker 下发的运行时（catalog 合成时取默认模型）。 */
  private runtime: EngineRuntime | null = null
  private planWatcher: SessionPlanWatcher | null = null
  private socket: Socket | null = null
  private writeChain: Promise<void> = Promise.resolve()
  private opChain: Promise<void> = Promise.resolve()
  private closed = false
  private hardStopped = false

  constructor(options: AgentHostOptions) {
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.socketPath = options.socketPath ?? chatSocketPath(options.root, options.chatId)

    this.interactions = new HostInteractionController({
      logger: this.logger,
      getInstance: () => this.instance,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.record(event),
      putBlobToChat: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
    })

    this.events = new HostAdapterEventHandler({
      root: options.root,
      chatId: options.chatId,
      logger: this.logger,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      getRuntime: () => this.runtime,
      touchMeta: () => this.touchMeta(),
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.record(event),
      runInWriteBarrier: action => this.runInWriteBarrier(action),
      maybeCompact: () => this.maybeCompact(),
      putBlobToChat: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
      handleAdapterApproval: approval => this.interactions.handleAdapterApproval(approval),
      expireByNativeRef: (nativeRef, note) => this.interactions.expireByNativeRef(nativeRef, note),
      handleAdapterQuestion: event => this.interactions.handleAdapterQuestion(event),
      expireQuestionByNativeRef: (nativeRef, note) =>
        this.interactions.expireQuestionByNativeRef(nativeRef, note),
      handleEngineExit: code => this.handleEngineExit(code),
      notifyMetaChanged: () => this.publish({ t: 'meta_changed' }),
      schedulePlanScan: () => this.planWatcher?.scheduleScan(),
    })

    this.sendAndControl = new HostSendAndControlOps({
      root: options.root,
      chatId: options.chatId,
      logger: this.logger,
      events: this.events,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.record(event),
    })

    this.sessionOps = new HostSessionOps({
      root: options.root,
      chatId: options.chatId,
      events: this.events,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      touchMeta: () => this.touchMeta(),
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.record(event),
      putBlobToChat: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
    })
  }

  get hostInstance(): string | null {
    return this.instance.length > 0 ? this.instance : null
  }

  hardStop(): void {
    this.hardStopped = true
    this.closed = true
    this.planWatcher?.close()
    this.planWatcher = null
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
    this.events.initAnchors(loadedAnchors.anchors, loadedAnchors.generation)
    this.interactions.seedPendingFromState(this.state.pending)

    this.instance = generateHostInstance(
      [...this.state.approvalPrefixes, ...meta.hostInstances.map(item => item.instance)],
      this.options.random,
    )

    await checkHostLock(
      this.options.root,
      this.options.chatId,
      this.options.freshLockMs ?? 10_000,
      this.options.checkLock !== false,
    )
    await writeHostLock(this.options.root, this.options.chatId, this.instance)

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

    const planDir = chatPaths(this.options.root, this.options.chatId).planDir
    this.planWatcher = new SessionPlanWatcher({
      planDir,
      getEngine: () => this.meta?.engine ?? null,
      getResumeId: () => this.meta?.resumeId,
      getPlanFiles: () => this.meta?.planFiles ?? [],
      ...(this.state.plan !== undefined ? { initialState: this.state.plan } : {}),
      onState: async planState => {
        if (this.closed || this.hardStopped) return
        await this.record({ type: 'plan_state', ...planState })
      },
    })
    await this.planWatcher.start()

    while (!this.closed && !this.hardStopped) {
      await this.connectOnce()
      if (this.closed || this.hardStopped) break
      await this.delay(this.options.connectRetryMs ?? 250)
    }

    if (!this.hardStopped) await this.finishGracefully()
  }

  // -------------------------------------------------------------------------
  // 元数据、写屏障与事件发布
  // -------------------------------------------------------------------------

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

  private applyEvent(seq: number, event: ChatStreamEvent): void {
    const state = this.state
    if (state === null) return
    state.lastSeq = Math.max(state.lastSeq, seq)
    this.lastSeq = Math.max(this.lastSeq, seq)
    applyChatStateEvent(state, event)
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
        resolved.type === 'approval_res' ||
        resolved.type === 'question_req' ||
        resolved.type === 'question_res'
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

  private async maybeCompact(): Promise<void> {
    const compacted = await maybeCompactChatLog({
      root: this.options.root,
      chatId: this.options.chatId,
      meta: this.meta,
      state: this.state,
      ...(this.options.compactBytes !== undefined
        ? { compactBytes: this.options.compactBytes }
        : {}),
    })
    if (compacted !== null) this.meta = compacted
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
      if (this.adapter === null && !this.adapterStarted) {
        this.adapterReady = this.startAdapter(runtime).catch(error => {
          this.logger.warn(`failed to start adapter: ${(error as Error).message}`)
        })
      }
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
  // adapter 生命周期
  // -------------------------------------------------------------------------

  private async reportRuntimeUnavailable(unavailable: EngineRuntimeUnavailable): Promise<void> {
    // 适配器已启动或正在运行（如 broker 重启重连存活的 host）：不写入虚假不可用错误。
    if (this.adapter !== null || this.adapterStarted) return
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
      const planDir = chatPaths(this.options.root, this.meta.chatId).planDir
      await mkdir(planDir, { recursive: true, mode: 0o700 })
      await adapter.start({
        chatId: this.meta.chatId,
        cwd: this.meta.cwd,
        mode: this.meta.mode,
        runtime,
        planDir,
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
    this.runtimeUnavailableReported = false
    void this.consume(adapter)
  }

  private async consume(adapter: EngineAdapter): Promise<void> {
    try {
      for await (const event of adapter.events()) {
        if (this.adapter !== adapter || this.closed || this.hardStopped) break
        await this.events.handleAdapterEvent(event)
      }
    } catch (error) {
      this.logger.warn(`adapter event loop failed: ${(error as Error).message}`)
      if (this.adapter === adapter) {
        await this.handleEngineExit(null)
      }
    }
  }

  private async handleEngineExit(code: number | null): Promise<void> {
    const entries = this.interactions.takePendingForEngineExit()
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

  // -------------------------------------------------------------------------
  // broker 操作分发与关闭收尾
  // -------------------------------------------------------------------------

  private async handleOp(id: string, op: ChatHostOp, body: unknown): Promise<void> {
    try {
      // 保证 runtime 消息先于任何 op 生效（adapter.start 完成后再处理 send/setMode）。
      if (this.adapterReady !== null) await this.adapterReady
      switch (op) {
        case 'send':
          await this.sendAndControl.opSend(body)
          this.respond(id, {})
          return
        case 'interrupt':
          await this.sendAndControl.opInterrupt()
          this.respond(id, {})
          return
        case 'approve':
          await this.interactions.opApprove(body)
          this.respond(id, {})
          return
        case 'answer':
          await this.interactions.opAnswer(body)
          this.respond(id, {})
          return
        case 'setMode':
          await this.sendAndControl.opSetMode(body)
          this.respond(id, {})
          return
        case 'setModel':
          await this.sendAndControl.opSetModel(body)
          this.respond(id, {})
          return
        case 'queueEdit':
          await this.sendAndControl.opQueueEdit(body)
          this.respond(id, {})
          return
        case 'fork':
          this.respond(id, await this.sessionOps.opFork(body))
          return
        case 'rewindFiles':
          this.respond(id, await this.sessionOps.opRewindFiles(body))
          return
        case 'revert':
          this.respond(id, await this.sessionOps.opRevert(body))
          return
        case 'compact':
          await this.sessionOps.opCompact(body)
          this.respond(id, {})
          return
        case 'rename':
          await this.sessionOps.opRename(body)
          this.respond(id, {})
          return
        case 'mcp':
          this.respond(id, await this.sessionOps.opMcp(body))
          return
        case 'export':
          this.respond(id, await this.sessionOps.opExport(body))
          return
        case 'diff':
          this.respond(id, await this.sessionOps.opDiff(body))
          return
        case 'childHistory':
          this.respond(id, await this.sessionOps.opChildHistory(body))
          return
        case 'stopTask':
          this.respond(id, await this.sendAndControl.opStopTask(body))
          return
        case 'close':
          await this.opClose()
          this.respond(id, {})
          // 先落 closedAt 并回复，再优雅关闭 socket（不 destroy，确保响应写出）。
          this.socket?.end()
          return
        case 'snapshot': {
          const result = await buildOpSnapshot(
            {
              root: this.options.root,
              chatId: this.options.chatId,
              getMeta: () => this.meta,
              getState: () => this.state,
              getLastSeq: () => this.lastSeq,
              runInWriteBarrier: action => this.runInWriteBarrier(action),
              ensureAdapterCatalog: () => this.events.ensureAdapterCatalog(),
              refreshStateMessageActions: () => this.events.refreshStateMessageActions(),
              refreshMessageAction: message => this.events.refreshMessageAction(message),
            },
            body,
          )
          this.respond(id, result)
          return
        }
        case 'catalog':
          this.respond(id, await this.events.buildCatalog())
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

  private async opClose(): Promise<void> {
    if (this.meta === null || this.closed) return
    if (this.meta.closedAt !== undefined) {
      this.closed = true
      return
    }
    // 先停事件消费，再由 host 自己写「中断 + pending expired」，保证在关闭 socket 前发布。
    this.closed = true
    this.planWatcher?.close()
    this.planWatcher = null
    const turnWasRunning = this.state?.turnState === 'running'
    const turnId = this.state?.turnId
    const { approvalIds, questionIds } = this.interactions.takePendingIdsForClose()
    const adapter = this.adapter
    this.adapter = null
    this.adapterStarted = false
    if (adapter !== null) {
      if (turnWasRunning) await adapter.interrupt().catch(() => undefined)
      await adapter.close().catch(() => undefined)
    }
    for (const requestId of approvalIds) {
      await this.record({
        type: 'approval_res',
        requestId,
        status: 'expired',
        by: 'host',
        note: '对话已关闭',
      })
    }
    for (const requestId of questionIds) {
      await this.record({
        type: 'question_res',
        requestId,
        status: 'expired',
        by: 'host',
        summary: '对话已关闭',
      })
    }
    for (const tool of [...(this.state?.runningTools.values() ?? [])]) {
      await this.record({
        type: 'tool_call',
        id: tool.id,
        name: tool.name,
        status: 'failed',
        summary: tool.summary,
        output: isSubagentToolCall(tool)
          ? '对话已关闭，子代理已停止'
          : '对话已关闭，后台任务已停止',
        ...(tool.kind !== undefined ? { kind: tool.kind } : {}),
        ...(tool.detail !== undefined ? { detail: tool.detail } : {}),
        ...(tool.parentId !== undefined ? { parentId: tool.parentId } : {}),
        ...(tool.childRef !== undefined ? { childRef: tool.childRef } : {}),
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

  private summary(hostAlive: boolean): ChatSummary {
    if (this.meta === null || this.state === null) {
      throw new ChatOpError('INTERNAL', 'chat state missing')
    }
    return buildChatSummary(this.meta, this.state, { hostAlive })
  }

  private async finishGracefully(): Promise<void> {
    this.planWatcher?.close()
    this.planWatcher = null
    if (this.meta !== null) {
      this.meta.hostInstances = this.meta.hostInstances.map(item =>
        item.instance === this.instance && item.endedAt === undefined
          ? { ...item, endedAt: nowIso() }
          : item,
      )
      this.meta.pendingNativeConfirms = []
      await this.persistMetaInBarrier().catch(() => undefined)
    }
    await removeHostLock(this.options.root, this.options.chatId, this.logger).catch(() => undefined)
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
