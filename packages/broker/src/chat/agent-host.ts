import { mkdir } from 'node:fs/promises'
import type { Socket } from 'node:net'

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
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { createEngineAdapter } from './adapters/index.js'
import { buildFailedToolEvent, generateHostInstance, planRecoveryExpirations } from './approvals.js'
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
import {
  buildHostHelloMessage,
  connectHostSocketOnce,
  dispatchHostOp,
  executeHostClose,
} from './host/ipcDispatch.js'
import { SessionPlanWatcher } from './host/planWatcher.js'
import { HostSendAndControlOps } from './host/sendAndControl.js'
import { HostSessionOps } from './host/sessionOps.js'
import {
  checkHostLock,
  maybeCompactChatLog,
  removeHostLock,
  writeHostLock,
} from './host/snapshotAndLog.js'
import {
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
  persistHostChatMeta,
  putChatBlob,
  readChatAnchors,
  readChatMeta,
  syncBrokerOwnedMeta,
  type ChatMeta,
  type LoggedChatEvent,
  type ReconstructedChat,
} from './log.js'
import { chatSocketPath, isNamedPipePath, readChatPipeEndpointFile } from './socket-path.js'
import {
  encodeHostLine,
  isRecord,
  type ChatHostOp,
  type HostToBrokerMessage,
} from './wire.js'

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
  private adapterStarted = false
  private adapterReady: Promise<void> | null = null
  private runtimeUnavailableReported = false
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

    const recovery = planRecoveryExpirations({
      startSeq: this.lastSeq,
      pending: this.state.pending,
      pendingNativeConfirms: meta.pendingNativeConfirms,
      questions: this.state.questions,
      runningTools: this.state.runningTools,
      note: HOST_RECOVERY_NOTE,
      toolOutput: () => '服务已重启，任务未完成',
    })
    if (recovery.entries.length > 0) {
      await appendChatEvents(this.options.root, meta.chatId, recovery.entries)
      for (const entry of recovery.entries) this.applyEvent(entry.seq, entry.event)
      this.publishMany(recovery.entries)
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
      await this.delay(this.options.connectRetryMs ?? 250)
    }

    if (!this.hardStopped) await this.finishGracefully()
  }

  private touchMeta(): void {
    if (this.meta === null) return
    this.meta.updatedAt = new Date().toISOString()
  }

  private async persistMeta(): Promise<void> {
    if (this.meta === null) return
    syncBrokerOwnedMeta(this.meta, await persistHostChatMeta(this.options.root, this.meta))
  }

  private persistMetaInBarrier(): Promise<void> {
    return this.runInWriteBarrier(() => this.persistMeta())
  }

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
    if (compacted !== null && this.meta !== null) {
      this.meta.baseSeq = compacted.baseSeq
      this.meta.updatedAt = compacted.updatedAt
      syncBrokerOwnedMeta(this.meta, compacted)
    }
  }

  private async connectOnce(): Promise<void> {
    if (this.closed || this.hardStopped) return
    let targetPath = this.socketPath
    let pipeToken: string | undefined
    if (this.options.socketPath === undefined) {
      const desc = readChatPipeEndpointFile(this.options.root, this.options.chatId)
      if (isNamedPipePath(targetPath)) {
        if (desc === null) return
        targetPath = desc.endpoint
        pipeToken = desc.token
      } else if (desc !== null && desc.endpoint === targetPath) {
        pipeToken = desc.token
      }
    }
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

  private async reportRuntimeUnavailable(unavailable: EngineRuntimeUnavailable): Promise<void> {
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
    for (const tool of [...(this.state?.runningTools.values() ?? [])]) {
      await this.record(
        buildFailedToolEvent(
          tool,
          isSubagentToolCall(tool) ? '引擎已退出，子代理未完成' : '引擎已退出，后台任务未完成',
        ),
      )
    }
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

  private handleOp(id: string, op: ChatHostOp, body: unknown): Promise<void> {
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
        getAdapterReady: () => this.adapterReady,
        runInWriteBarrier: action => this.runInWriteBarrier(action),
        summary: hostAlive => this.summary(hostAlive),
        opClose: () => this.opClose(),
        endSocket: () => this.socket?.end(),
        respond: (reqId, resBody) => this.respond(reqId, resBody),
        respondError: (reqId, code, msg) => this.respondError(reqId, code, msg),
      },
      id,
      op,
      body,
    )
  }

  private async opClose(): Promise<void> {
    await executeHostClose({
      getMeta: () => this.meta,
      getState: () => this.state,
      isClosed: () => this.closed,
      setClosed: closed => {
        this.closed = closed
      },
      closePlanWatcher: () => {
        this.planWatcher?.close()
        this.planWatcher = null
      },
      takeAdapter: () => {
        const adapter = this.adapter
        this.adapter = null
        this.adapterStarted = false
        return adapter
      },
      interactions: this.interactions,
      record: event => this.record(event),
      persistMetaInBarrier: () => this.persistMetaInBarrier(),
      nowIso,
      onClosed: this.options.onClosed,
    })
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
