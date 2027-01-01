import type { Socket } from 'node:net'

import {
  HOST_PROTO, chatIdSchema, type ChatAttachment, type ChatBlobRef, type ChatEngine,
  type ChatMode, type ChatStreamEvent, type ChatSummary, type ErrorCode,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { createEngineAdapter } from './adapters/index.js'
import { resolveSafeReadAutoApproveForRoot } from './approvalPolicy.js'
import { generateHostInstance, planRecoveryExpirations } from './approvals.js'
import type { AdapterHostApi, EngineAdapter, EngineRuntime, EngineRuntimeUnavailable } from './contracts.js'
import { ChatOpError } from './errors.js'
import { HostAdapterEventHandler } from './host/adapterEvents.js'
import { HostInteractionController } from './host/approvalsAndQuestions.js'
import {
  delayWithAbort, evaluateAdapterStartFailure, nowIso, prepareAdapterStartOptions,
  shouldSkipPassiveAdapterStart, type AdapterStartFailureState,
} from './host/helpers.js'
import {
  buildHostHelloMessage, closeAdaptersWithTimeout, connectHostSocketOnce, consumeAdapterEvents,
  dispatchHostOp, executeHostClose, executeHostEngineExit, executeHostGracefulFinish,
  isImmediateHostOp, resolveHostEndpoint,
} from './host/ipcDispatch.js'
import { SessionPlanWatcher } from './host/planWatcher.js'
import { HostSendAndControlOps } from './host/sendAndControl.js'
import { HostSessionOps } from './host/sessionOps.js'
import { acquireHostLock, maybeCompactChatLog, removeHostLock } from './host/snapshotAndLog.js'
import { HOST_RECOVERY_NOTE, type AgentHostHandle, type AgentHostOptions } from './host/types.js'
import {
  appendChatEvent,
  appendChatEvents,
  applyChatStateEvent,
  buildChatSummary,
  chatPaths,
  loadChatState,
  persistHostChatMeta,
  putChatBlob,
  readChatAnchors,
  readChatLog,
  readChatMeta,
  syncBrokerOwnedMeta,
  type ChatMeta,
  type LoggedChatEvent,
  type PersistHostMetaOptions,
  type ReconstructedChat,
} from './log.js'
import { chatSocketPath } from './socket-path.js'
import { encodeHostLine, isRecord, type ChatHostOp, type HostToBrokerMessage } from './wire.js'

export { CHAT_TYPED_OP_COMMANDS, type AgentHostHandle, type AgentHostOptions } from './host/types.js'

/**
 * agent-host 进程：每个对话一个，持有唯一的事件写权限。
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
  private adapterStarting: EngineAdapter | null = null
  private adapterAbort: AbortController | null = null
  private adapterStarted = false
  private adapterReady: Promise<void> | null = null
  private runtimeUnavailableReported = false
  private lastRuntimeUnavailable: EngineRuntimeUnavailable | null = null
  private lastStartFailure: AdapterStartFailureState | null = null
  private runtime: EngineRuntime | null = null
  private planWatcher: SessionPlanWatcher | null = null
  private socket: Socket | null = null
  private writeChain: Promise<void> = Promise.resolve()
  private opChain: Promise<void> = Promise.resolve()
  private pendingRecoveryEntries: LoggedChatEvent[] = []
  private readonly cancelledOpIds = new Set<string>()
  private closed = false
  private hardStopped = false
  private shutdownPromise: Promise<void> | null = null

  constructor(options: AgentHostOptions) {
    this.options = options
    this.logger = options.logger ?? silentLogger
    this.socketPath = options.socketPath ?? chatSocketPath(options.root, options.chatId)

    const getUnavailableReason = (): string | null =>
      this.lastStartFailure?.message ?? this.lastRuntimeUnavailable?.message ?? null

    this.interactions = new HostInteractionController({
      logger: this.logger,
      getInstance: () => this.instance,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      getUnavailableReason,
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.recordVoid(event),
      putBlobToChat: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
      resolveSafeReadAutoApprove: projectPath =>
        resolveSafeReadAutoApproveForRoot(options.root, projectPath),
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
      persistMetaInBarrier: opts => this.persistMetaInBarrier(opts),
      record: event => this.recordVoid(event),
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
      getUnavailableReason,
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      record: event => this.recordVoid(event),
    })

    this.sessionOps = new HostSessionOps({
      root: options.root,
      chatId: options.chatId,
      events: this.events,
      getMeta: () => this.meta,
      getState: () => this.state,
      getAdapter: () => this.adapter,
      getUnavailableReason,
      touchMeta: () => this.touchMeta(),
      persistMetaInBarrier: opts => this.persistMetaInBarrier(opts),
      record: event => this.recordVoid(event),
      putBlobToChat: (bytes, mime, source) => this.putBlobToChat(bytes, mime, source),
    })
  }

  get hostInstance(): string | null {
    return this.instance.length > 0 ? this.instance : null
  }

  hardStop(): void {
    void this.shutdown(0)
  }

  shutdown(timeoutMs = 3_500): Promise<void> {
    if (this.shutdownPromise !== null) return this.shutdownPromise
    this.hardStopped = true
    this.closed = true
    this.planWatcher?.close(); this.planWatcher = null
    this.abort.abort(); this.adapterAbort?.abort(); this.adapterAbort = null
    const toClose = [this.adapter, this.adapterStarting]
    this.adapter = null; this.adapterStarting = null; this.adapterStarted = false
    this.socket?.destroy()
    this.shutdownPromise = closeAdaptersWithTimeout(toClose, timeoutMs)
    return this.shutdownPromise
  }

  async run(): Promise<void> {
    if (!chatIdSchema.safeParse(this.options.chatId).success) {
      throw new Error(`invalid chatId: ${this.options.chatId}`)
    }
    const meta = await readChatMeta(this.options.root, this.options.chatId)
    if (meta === null) throw new Error(`chat meta not found: ${this.options.chatId}`)
    this.meta = meta
    // 抢锁前仅做只读预扫以避开历史 requestId 前缀，绝不修改磁盘日志。
    const preLockState = await loadChatState(this.options.root, meta)
    this.instance = generateHostInstance(
      [...preLockState.state.approvalPrefixes, ...meta.hostInstances.map(item => item.instance)],
      this.options.random,
    )

    await acquireHostLock(
      this.options.root,
      this.options.chatId,
      this.instance,
      this.options.freshLockMs ?? 10_000,
      this.options.checkLock !== false,
    )

    // 仅在持有 host.lock 后才允许执行尾部坏行原子修复并加载权威状态。
    const loaded = await loadChatState(this.options.root, meta, { repair: true, logger: this.logger })
    this.state = loaded.state
    this.lastSeq = loaded.state.lastSeq
    const loadedAnchors = await readChatAnchors(this.options.root, meta.chatId)
    this.events.initAnchors(loadedAnchors.anchors, loadedAnchors.generation)
    this.interactions.seedPendingFromState(this.state.pending)

    const recovery = planRecoveryExpirations({
      startSeq: this.lastSeq,
      pending: this.state.pending,
      pendingNativeConfirms: meta.pendingNativeConfirms,
      questions: this.state.questions,
      runningTools: this.state.runningTools,
      turnState: this.state.turnState,
      note: HOST_RECOVERY_NOTE,
      toolOutput: () => '服务已重启，任务未完成',
    })
    if (recovery.entries.length > 0) {
      await appendChatEvents(this.options.root, meta.chatId, recovery.entries)
      for (const entry of recovery.entries) this.applyEvent(entry.seq, entry.event)
      // 延迟至与 broker 建立连接并收到 welcome 后再发布，避免 connectOnce 前静默丢包。
      this.pendingRecoveryEntries = [...recovery.entries]
    }

    meta.pendingNativeConfirms = recovery.pendingNativeConfirms
    meta.hostInstances.push({ instance: this.instance, startedAt: new Date().toISOString() })
    meta.updatedAt = new Date().toISOString()
    await this.persistMeta()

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
      await delayWithAbort(this.options.connectRetryMs ?? 250, this.abort.signal)
    }

    if (!this.hardStopped) await this.finishGracefully()
  }

  private touchMeta(): void {
    if (this.meta === null) return
    this.meta.updatedAt = new Date().toISOString()
  }

  private async persistMeta(options?: PersistHostMetaOptions): Promise<void> {
    if (this.meta === null) return
    syncBrokerOwnedMeta(this.meta, await persistHostChatMeta(this.options.root, this.meta, options))
  }

  private persistMetaInBarrier(options?: PersistHostMetaOptions): Promise<void> {
    return this.runInWriteBarrier(() => this.persistMeta(options))
  }

  private runInWriteBarrier<T>(action: () => Promise<T>): Promise<T> {
    const run = this.writeChain.then(action, action)
    this.writeChain = run.then(() => undefined, () => undefined)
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

  private recordVoid(event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)): Promise<void> {
    return this.record(event).then(() => undefined)
  }

  private record(event: ChatStreamEvent | ((seq: number) => ChatStreamEvent)): Promise<number> {
    return this.runInWriteBarrier(async () => {
      if (this.state === null || this.meta === null) return this.lastSeq
      const seq = this.lastSeq + 1
      const resolved = typeof event === 'function' ? event(seq) : event
      await appendChatEvent(this.options.root, this.options.chatId, seq, resolved)
      this.applyEvent(seq, resolved)
      if (resolved.type === 'message' && resolved.message.role === 'user') this.lastStartFailure = null
      if (
        resolved.type === 'turn_state' || resolved.type === 'message' || resolved.type === 'mode_changed' ||
        resolved.type === 'approval_req' || resolved.type === 'approval_res' ||
        resolved.type === 'question_req' || resolved.type === 'question_res' ||
        resolved.type === 'workspace_promotion_req' || resolved.type === 'workspace_promotion_res' ||
        resolved.type === 'workspace_promoted'
      ) {
        this.touchMeta()
        await this.persistMeta()
      }
      this.publish({ t: 'event', seq, event: resolved })
      return seq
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
    if (compacted !== null && this.meta !== null) {
      this.meta.baseSeq = compacted.baseSeq
      this.meta.updatedAt = compacted.updatedAt
      syncBrokerOwnedMeta(this.meta, compacted)
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.closed || this.hardStopped) return
    const endpoint = resolveHostEndpoint({
      root: this.options.root,
      chatId: this.options.chatId,
      socketPath: this.socketPath,
      ...(this.options.socketPath !== undefined ? { explicitSocketPath: this.options.socketPath } : {}),
    })
    if (endpoint === null) return
    const { targetPath, pipeToken } = endpoint
    await connectHostSocketOnce({
      socketPath: targetPath,
      signal: this.abort.signal,
      logger: this.logger,
      setSocket: socket => {
        this.socket = socket
      },
      onConnect: () => {
        if (this.meta === null) return
        const hello = buildHostHelloMessage(this.meta, this.lastSeq)
        this.publish(
          pipeToken !== undefined
            ? ({ ...hello, auth: pipeToken } as unknown as HostToBrokerMessage)
            : hello,
        )
      },
      onMessage: value => this.onBrokerMessage(value),
    })
  }

  private onBrokerMessage(value: unknown): void {
    if (!isRecord(value) || typeof value.t !== 'string') return
    if (value.t === 'welcome') {
      if (value.hostProto !== HOST_PROTO) {
        this.logger.warn(`broker hostProto ${String(value.hostProto)} is incompatible`)
        this.socket?.destroy()
        return
      }
      if (this.pendingRecoveryEntries.length > 0) {
        const pending = this.pendingRecoveryEntries
        this.pendingRecoveryEntries = []
        this.publishMany(pending)
      }
      return
    }
    if (value.t === 'runtime') {
      const runtime = value.runtime as EngineRuntime
      this.runtime = runtime
      this.lastRuntimeUnavailable = null
      if (
        this.adapter === null &&
        !this.adapterStarted &&
        !shouldSkipPassiveAdapterStart(this.lastStartFailure, runtime)
      ) {
        void this.ensureAdapterReady(true)
      }
      return
    }
    if (value.t === 'runtime_unavailable') {
      const unavailable = value.unavailable as EngineRuntimeUnavailable
      this.lastRuntimeUnavailable = unavailable
      void this.reportRuntimeUnavailable(unavailable)
      return
    }
    if (value.t === 'cancel_op' && typeof value.id === 'string' && value.id.length > 0) {
      this.cancelledOpIds.add(value.id)
      if (this.cancelledOpIds.size > 256) this.cancelledOpIds.delete(this.cancelledOpIds.values().next().value!)
      return
    }
    if (value.t === 'op') {
      const id = typeof value.id === 'string' ? value.id : ''
      const op = value.op
      if (typeof op !== 'string') return
      const hostOp = op as ChatHostOp
      const deadlineMs = typeof value.deadlineMs === 'number' ? value.deadlineMs : undefined
      // 只读查询与关闭操作不排队等 opChain，避免慢引擎启动或发送阻塞 snapshot/state/close。
      if (isImmediateHostOp(hostOp)) {
        void this.handleOp(id, hostOp, value.body, deadlineMs)
        return
      }
      this.opChain = this.opChain.then(
        () => this.handleOp(id, hostOp, value.body, deadlineMs),
        () => this.handleOp(id, hostOp, value.body, deadlineMs),
      )
    }
  }

  private respond(id: string, body: unknown): void {
    this.publish({ t: 'res', id, ok: true, body })
  }

  private respondError(id: string, code: ErrorCode, message: string): void {
    this.publish({ t: 'res', id, ok: false, error: { code, message } })
  }

  private async reportRuntimeUnavailable(unavailable: EngineRuntimeUnavailable): Promise<void> {
    if (this.adapter !== null || this.adapterStarted) return
    if (this.runtimeUnavailableReported) return
    this.runtimeUnavailableReported = true
    const kind = unavailable.reason === 'no-config' || unavailable.reason === 'missing-secret' ? 'auth' : 'unsupported'
    await this.record({ type: 'error', kind, message: unavailable.message })
  }

  private async ensureAdapterReady(allowRestart: boolean): Promise<void> {
    if (this.adapterReady !== null) {
      await this.adapterReady
      if (this.adapterReady !== null) {
        await this.adapterReady
        return
      }
    }
    if (!allowRestart || this.adapter !== null || this.adapterStarted || this.runtime === null || this.closed || this.hardStopped) {
      return
    }
    const startPromise = this.startAdapter(this.runtime)
      .catch(error => {
        this.logger.warn(`failed to start adapter: ${(error as Error).message}`)
      })
      .finally(() => {
        if (this.adapterReady === startPromise) this.adapterReady = null
      })
    this.adapterReady = startPromise
    await startPromise
  }

  private async startAdapter(runtime: EngineRuntime): Promise<void> {
    if (this.meta === null || this.state === null) return
    if (this.adapter !== null || this.adapterStarted) return
    this.adapterStarted = true
    const factory = this.options.adapterFactory ?? createEngineAdapter
    const adapter = factory(this.meta.engine)
    const adapterAbort = new AbortController()
    this.adapterStarting = adapter
    this.adapterAbort = adapterAbort
    try {
      const startOptions = await prepareAdapterStartOptions({
        root: this.options.root,
        meta: this.meta,
        state: this.state,
        runtime,
        signal: adapterAbort.signal,
        host: this.adapterHostApi(),
        persistMetaInBarrier: () => this.persistMetaInBarrier(),
      })
      if (this.closed || this.hardStopped || adapterAbort.signal.aborted) return
      await adapter.start(startOptions)
    } catch (error) {
      if (this.adapterStarting === adapter) this.adapterStarting = null
      if (this.adapterAbort === adapterAbort) this.adapterAbort = null
      this.adapter = null
      this.adapterStarted = false
      const failure = evaluateAdapterStartFailure(this.lastStartFailure, runtime, error)
      this.lastStartFailure = failure.next
      if (!this.closed && !this.hardStopped) {
        if (failure.duplicate) this.logger.warn(`skip duplicate adapter start error: ${failure.message}`)
        else await this.record({ type: 'error', kind: failure.kind, message: failure.message })
      }
      return
    }
    if (this.adapterStarting === adapter) this.adapterStarting = null
    if (this.closed || this.hardStopped || adapterAbort.signal.aborted) {
      if (this.adapterAbort === adapterAbort) this.adapterAbort = null
      this.adapterStarted = false
      await adapter.close().catch(() => undefined)
      return
    }
    this.adapter = adapter
    this.runtimeUnavailableReported = false
    this.lastRuntimeUnavailable = null
    this.lastStartFailure = null
    void this.consume(adapter)
  }

  private consume(adapter: EngineAdapter): Promise<void> {
    return consumeAdapterEvents(
      {
        logger: this.logger,
        isActiveAdapter: candidate => this.adapter === candidate && !this.closed && !this.hardStopped,
        handleAdapterEvent: event => this.events.handleAdapterEvent(event),
        handleEngineExit: (code, error) => this.handleEngineExit(code, error),
      },
      adapter,
    )
  }

  private async handleEngineExit(code: number | null, error?: unknown): Promise<void> {
    await executeHostEngineExit({ getState: () => this.state, takeAdapter: () => this.takeActiveAdapter(), interactions: this.interactions, record: event => this.recordVoid(event) }, code, error)
  }

  private takeActiveAdapter(): EngineAdapter | null {
    const adapter = this.adapter ?? this.adapterStarting
    this.adapter = null
    this.adapterStarting = null
    this.adapterStarted = false
    return adapter
  }

  private handleOp(id: string, op: ChatHostOp, body: unknown, deadlineMs?: number): Promise<void> {
    return dispatchHostOp(
      {
        root: this.options.root,
        chatId: this.options.chatId,
        logger: this.logger,
        interactions: this.interactions,
        events: this.events,
        sendAndControl: this.sendAndControl,
        sessionOps: this.sessionOps,
        getMeta: () => this.meta,
        getState: () => this.state,
        getLastSeq: () => this.lastSeq,
        ensureAdapterReady: allowRestart => this.ensureAdapterReady(allowRestart),
        runInWriteBarrier: action => this.runInWriteBarrier(action),
        recordEvent: event => this.record(event),
        summary: hostAlive => this.summary(hostAlive),
        opClose: () => this.opClose(),
        endSocket: () => this.socket?.end(),
        respond: (reqId, resBody) => this.respond(reqId, resBody),
        respondError: (reqId, code, msg) => this.respondError(reqId, code, msg),
        isCancelled: () => this.cancelledOpIds.has(id),
      },
      id,
      op,
      body,
      deadlineMs,
    ).finally(() => { this.cancelledOpIds.delete(id) })
  }

  private async opClose(): Promise<void> {
    await executeHostClose({
      getMeta: () => this.meta, getState: () => this.state, isClosed: () => this.closed,
      setClosed: closed => { this.closed = closed },
      abortAdapterStart: () => { this.adapterAbort?.abort(); this.adapterAbort = null },
      closePlanWatcher: () => { this.planWatcher?.close(); this.planWatcher = null },
      takeAdapter: () => this.takeActiveAdapter(), interactions: this.interactions,
      record: event => this.recordVoid(event), persistMetaInBarrier: () => this.persistMetaInBarrier(),
      nowIso, onClosed: this.options.onClosed,
    })
  }

  private summary(hostAlive: boolean): ChatSummary {
    if (this.meta === null || this.state === null) throw new ChatOpError('INTERNAL', 'chat state missing')
    return buildChatSummary(this.meta, this.state, { hostAlive })
  }

  private async finishGracefully(): Promise<void> {
    await executeHostGracefulFinish({
      instance: this.instance,
      closePlanWatcher: () => { this.planWatcher?.close(); this.planWatcher = null },
      getMeta: () => this.meta,
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      destroySocket: () => { this.socket?.destroy(); this.socket = null },
      removeLock: () => removeHostLock(this.options.root, this.options.chatId, this.logger, this.instance),
      nowIso,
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
    shutdown: timeoutMs => runtime.shutdown(timeoutMs),
    get instance() {
      return runtime.hostInstance
    },
  }
}

export function runAgentHost(options: AgentHostOptions): Promise<void> {
  return startAgentHost(options).done
}

export type { ChatAttachment, ChatEngine, ChatMode }
