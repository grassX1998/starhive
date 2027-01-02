import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatMode,
} from '@starhive/protocol'

import { applyProviderProxyEnv } from '../../shared/providerProxy.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  EngineAdapter,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { buildPlanEnv } from '../shared/planEnv.js'
import { ensureCodexModelCatalog } from './codex/catalog.js'
import { CodexChildHistoryReader } from './codex/childHistory.js'
import {
  CLOSE_GRACE_MS,
  CODEX_APP_SERVER_ARGS,
  CODEX_QUEUE_PREVIEW_LIMIT,
  REQUEST_TIMEOUT_MS,
  SECRET_MIN_LENGTH,
  SIGTERM_GRACE_MS,
  STDERR_TAIL_CHARS,
  modeSettings,
  referencesModelCatalog,
  zeroCodexTokenBucket,
  type CodexTokenBucket,
  type CodexTokenUsageParsed,
} from './codex/helpers.js'
import { CodexCatalogManager, CodexInteractionStore } from './codex/interactions.js'
import {
  failRunningCodexTools,
  handleCodexNotification,
  type CodexActiveToolRecord,
  type CodexNotificationHost,
} from './codex/notifications.js'
import { buildUserInput } from './codex/protocol.js'
import {
  dispatchCodexImmediateSend,
  editCodexQueue,
  forkCodexThread,
  initializeCodexSession,
  updateCodexModel,
  type CodexSessionOpsHost,
} from './codex/sessionOps.js'
import { CodexSubagentUsageTracker } from './codex/subagents.js'
import { CodexTitleGenerator } from './codex/title.js'
import { NdjsonRpcTransport } from './shared/jsonRpcTransport.js'
import { AdapterPendingQueue } from './shared/pendingQueue.js'
import { appendTail, cleanupExitedProcessGroup, terminateChildProcess, waitForExit } from './shared/process.js'
import { applyExtraPathDirs, collectSecretValues, createRedactedEventEmitter, redactSecrets } from './shared/redactor.js'

/**
 * Codex 引擎适配器：把 `codex app-server` 的 v2 JSON-RPC 协议映射成归一化 AdapterEvent。
 */

export interface CodexAdapterOptions {
  /** 测试注入：兜底标题生成延迟（默认 1200ms）。 */
  titleFallbackDelayMs?: number
  /** 测试注入：兜底标题生成超时（默认 12000ms）。 */
  titleGenerateTimeoutMs?: number
}

class CodexEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'codex'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc = new NdjsonRpcTransport(
    {
      onServerRequest: (id, method, params) => this.interactions.handleServerRequest(id, method, params),
      onNotification: (method, params) => this.handleNotification(method, params),
      redact: text => this.redact(text),
    },
    { engineLabel: 'codex', defaultTimeoutMs: REQUEST_TIMEOUT_MS },
  )
  private readonly subagents = new CodexSubagentUsageTracker({
    getMainThreadId: () => this.threadId,
    getFallbackModel: () => this.model,
    isActive: () => !this.closed && !this.exitEmitted,
    requestThreadRead: childThreadId =>
      this.request('thread/read', { threadId: childThreadId, includeTurns: false }, 5_000),
    emitEvent: event => this.pushEvent(event),
  })
  private readonly interactions = new CodexInteractionStore({
    getThreadId: () => this.threadId,
    isActive: () => !this.closed && !this.exitEmitted,
    writeLine: message => this.rpc.writeLine(message),
    emitEvent: event => this.pushEvent(event),
  })
  private readonly catalogManager = new CodexCatalogManager({
    getCwd: () => this.cwd,
    getModel: () => this.model,
    getMode: () => this.mode,
    isActive: () => !this.closed && !this.exitEmitted,
    request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
    emitEvent: event => this.pushEvent(event),
  })
  private readonly titles: CodexTitleGenerator
  private readonly childHistoryReader = new CodexChildHistoryReader((childThreadId, includeTurns) =>
    this.request('thread/read', { threadId: childThreadId, includeTurns }, 10_000),
  )
  private readonly itemStartedAt = new Map<string, number>()
  private readonly activeTools = new Map<string, CodexActiveToolRecord>()
  private readonly toolOutputCursors = new Map<string, number>()
  private readonly pendingQueue = new AdapterPendingQueue({
    engineLabel: 'codex',
    previewLimit: CODEX_QUEUE_PREVIEW_LIMIT,
  })
  private readonly finishedTurnIds = new Set<string>()
  private readonly startedTurnIds = new Set<string>()
  private readonly sessionHost: CodexSessionOpsHost

  private child: ChildProcessWithoutNullStreams | null = null
  private stderrTail = ''
  private secretValues: string[] = []
  private threadId: string | undefined
  private cwd = ''
  private mode: ChatMode = 'full-access'
  private model: string | undefined
  private effort: string | undefined
  private isResumedSession = false
  private firstUserPrompt: string | undefined
  private activeTurnId: string | undefined
  private compactionActive = false
  private manualCompactionPending = false
  private compactionCompletedInTurn = false
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private interruptingForSend = false
  private autoDrainPaused = false
  private finalAssistantText = ''
  private deltaText = ''
  private lastError: string | undefined
  private committedTotalUsage: CodexTokenBucket | null = null
  private pendingTurnUsage: CodexTokenUsageParsed | null = null
  private closing = false
  private closed = false
  private closePromise: Promise<void> | null = null
  private exitEmitted = false
  private spawnError: Error | null = null
  private abortCleanup: (() => void) | null = null

  constructor(options: CodexAdapterOptions = {}) {
    this.titles = new CodexTitleGenerator({
      getMainThreadId: () => this.threadId,
      getCwd: () => this.cwd,
      getModel: () => this.model,
      isActive: () => !this.closed && !this.exitEmitted,
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      emitEvent: event => this.pushEvent(event),
      ...(options.titleFallbackDelayMs !== undefined ? { fallbackDelayMs: options.titleFallbackDelayMs } : {}),
      ...(options.titleGenerateTimeoutMs !== undefined ? { generateTimeoutMs: options.titleGenerateTimeoutMs } : {}),
    })
    this.sessionHost = {
      isClosed: () => this.closed,
      isExitEmitted: () => this.exitEmitted,
      getThreadId: () => this.threadId,
      setThreadId: threadId => { this.threadId = threadId },
      getCwd: () => this.cwd,
      setCwd: cwd => { this.cwd = cwd },
      getMode: () => this.mode,
      getModel: () => this.model,
      setModelLocal: model => { this.model = model },
      getEffort: () => this.effort,
      setEffortLocal: effort => { this.effort = effort },
      getActiveTurnId: () => this.activeTurnId,
      setActiveTurnId: turnId => { this.activeTurnId = turnId },
      hasFinishedTurn: turnId => this.finishedTurnIds.has(turnId),
      markTurnStarted: turnId => this.markTurnStarted(turnId),
      resetTurnBuffers: () => {
        this.finalAssistantText = ''
        this.deltaText = ''
        this.lastError = undefined
      },
      setInterruptingForSend: value => { this.interruptingForSend = value },
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      notify: (method, params) => this.rpc.notify(method, params),
      emitEvent: event => this.pushEvent(event),
      emitQueue: () => this.emitQueue(),
      compact: () => this.compact(),
      close: () => this.close(),
      catalogManager: this.catalogManager,
      titles: this.titles,
      pendingQueue: this.pendingQueue,
    }
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('codex adapter already started')
    if (this.closed || this.closing || options.signal.aborted) {
      throw new Error('codex adapter aborted before start')
    }
    const onAbort = (): void => { void this.close() }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)

    this.mode = options.mode
    this.model = options.model ?? options.runtime.model
    this.isResumedSession = options.resumeId !== undefined
    this.firstUserPrompt = undefined
    this.compactionActive = false
    this.manualCompactionPending = false
    this.compactionCompletedInTurn = false
    this.committedTotalUsage = options.resumeId === undefined ? zeroCodexTokenBucket() : null
    this.pendingTurnUsage = null
    this.subagents.reset()
    this.titles.reset()
    this.childHistoryReader.clear()
    this.itemStartedAt.clear()
    this.activeTools.clear()
    this.toolOutputCursors.clear()
    this.secretValues = collectSecretValues(
      options.runtime.env,
      options.runtime.providerProxyUrl !== undefined ? [options.runtime.providerProxyUrl] : [],
      { minLength: SECRET_MIN_LENGTH, skipProxyEnv: false },
    )
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(this.secretValues, options.cwd)

    // config.toml 引用了 model_catalog_json 时，用锁定版本自己的内置目录生成匹配条目。
    if (
      options.runtime.model !== undefined &&
      (await referencesModelCatalog(options.runtime.configDir))
    ) {
      const catalog = await ensureCodexModelCatalog({
        binPath: options.runtime.binPath,
        configDir: options.runtime.configDir,
        model: options.runtime.model,
      })
      if (!catalog.ok) throw new Error(this.redact(catalog.message))
    }
    if (this.closed || this.closing || options.signal.aborted) {
      this.abortCleanup?.()
      this.abortCleanup = null
      throw new Error('codex adapter closed before spawn')
    }

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: options.runtime.codexHomeDir ?? options.runtime.configDir,
      ...options.runtime.env,
      ...buildPlanEnv(options.chatId, options.planDir),
    }
    applyExtraPathDirs(childEnv, options.runtime.extraPathDirs)
    applyProviderProxyEnv(childEnv, options.runtime)
    if (options.runtime.authMode === 'subscription') {
      delete childEnv.MAGPIE_API_KEY
      delete childEnv.OPENAI_API_KEY
      delete childEnv.CODEX_API_KEY
    }

    const child = spawn(options.runtime.binPath, CODEX_APP_SERVER_ARGS, {
      cwd: options.cwd,
      env: childEnv,
      stdio: 'pipe',
      windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    })
    this.child = child
    this.rpc.attach(child.stdin)
    child.stdin.on('error', () => undefined)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = appendTail(this.stderrTail, chunk.toString('utf8'), STDERR_TAIL_CHARS)
    })
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))

    await initializeCodexSession(this.sessionHost, options)
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')

    if (
      !this.isResumedSession &&
      this.firstUserPrompt === undefined &&
      payload.command === undefined &&
      payload.shell === undefined
    ) {
      const trimmedPrompt = payload.text.trim()
      if (trimmedPrompt.length > 0) this.firstUserPrompt = trimmedPrompt.slice(0, 1_000)
    }

    if (this.activeTurnId !== undefined) {
      if (payload.delivery === undefined) {
        throw new Error('codex adapter already has an active turn')
      }
      if (payload.delivery === 'steer' && payload.shell === undefined && payload.command === undefined) {
        const input = buildUserInput(
          payload.text,
          payload.attachments ?? [],
          this.catalogManager.skillMap,
          undefined,
          payload.mentions,
        )
        await this.request('turn/steer', {
          threadId: this.threadId,
          expectedTurnId: this.activeTurnId,
          input,
        })
        if (payload.clientMessageId !== undefined) {
          this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
        }
        return
      }
      this.pendingQueue.enqueue(payload)
      this.autoDrainPaused = false
      if (payload.delivery === 'interrupt') {
        this.interruptingForSend = true
        this.emitQueue()
        await this.request('turn/interrupt', {
          threadId: this.threadId,
          turnId: this.activeTurnId,
        }).catch(() => undefined)
        return
      }
      this.emitQueue()
      return
    }

    this.autoDrainPaused = false
    await dispatchCodexImmediateSend(this.sessionHost, payload)
  }

  async catalog(): Promise<AdapterCatalog> {
    return this.catalogManager.catalog()
  }

  async compact(): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    this.manualCompactionPending = true
    try {
      await this.request('thread/compact/start', { threadId: this.threadId })
    } catch (error) {
      this.manualCompactionPending = false
      throw error
    }
  }

  async fork(req: { nativeSession: string; codex?: { turnId: string } }): Promise<{ resumeId: string }> {
    return forkCodexThread(this.sessionHost, req)
  }

  async childHistory(req: { childRef: string; cursor?: string }): Promise<ChatChildHistoryResponse> {
    if (this.closed || this.exitEmitted) throw new Error('codex adapter is closed')
    return this.childHistoryReader.read(req)
  }

  async setModel(req: SetModelRequest): Promise<void> { return updateCodexModel(this.sessionHost, req) }

  async queueEdit(req: QueueEditRequest): Promise<void> { return editCodexQueue(this.sessionHost, req) }

  async mcp(req: { op: 'status' | 'toggle' | 'reconnect'; name?: string; enabled?: boolean }): Promise<ChatCatalogMcp[]> {
    if (this.closed) throw new Error('codex adapter is closed')
    return this.catalogManager.mcp(req)
  }

  async interrupt(): Promise<void> {
    this.interruptingForSend = false
    if (!this.pendingQueue.isEmpty()) this.autoDrainPaused = true
    if (this.threadId === undefined) return
    const turnId = this.activeTurnId
    if (turnId === undefined) return
    await this.request('turn/interrupt', { threadId: this.threadId, turnId })
  }

  async setMode(mode: ChatMode): Promise<void> {
    modeSettings(mode)
    this.mode = mode
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    return this.interactions.answer(nativeRef, decision)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    return this.interactions.answerQuestion(nativeRef, response)
  }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    if (this.closed || this.exitEmitted) return false
    const send = (threadId: string, turnId: string, ms: number): Promise<unknown> =>
      this.request('turn/interrupt', { threadId, turnId }, ms)
    return this.subagents.interruptTargets(
      this.subagents.findActiveStopTargets(req.toolId, req.childRef),
      send,
      5_000,
    )
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      if (!this.exitEmitted && this.child !== null) {
        await this.subagents.interruptTargets(
          this.subagents.activeChildTurns(),
          (threadId, turnId, ms) => this.request('turn/interrupt', { threadId, turnId }, ms),
          800,
        )
      }
      this.closed = true
      this.abortCleanup?.()
      this.abortCleanup = null
      const child = this.child
      if (child !== null && !this.exitEmitted) {
        await terminateChildProcess(child, {
          waitForExit: ms => (this.exitEmitted ? Promise.resolve(true) : waitForExit(child, ms)),
          graceMs: CLOSE_GRACE_MS,
          sigtermMs: SIGTERM_GRACE_MS,
        })
      } else if (child !== null) {
        await cleanupExitedProcessGroup(child)
      }
      this.emitExit(child?.exitCode ?? null)
    })()
    return this.closePromise
  }

  private emitQueue(): void {
    this.queue.push({ type: 'queue', items: this.pendingQueue.toProtocolItems() })
  }

  private async drainNextQueued(): Promise<void> {
    if (this.closed || this.exitEmitted || this.activeTurnId !== undefined) return
    const next = this.pendingQueue.peekQueued()
    if (next === undefined) return
    this.pendingQueue.markSending(next)
    this.emitQueue()
    try {
      await dispatchCodexImmediateSend(this.sessionHost, next.payload)
    } catch (error) {
      this.pendingQueue.remove(next)
      this.emitQueue()
      if (!this.closed && !this.exitEmitted) {
        this.pushEvent({
          type: 'error',
          kind: 'engine',
          message: `排队消息发送失败：${(error as Error).message}`,
        })
      }
      return
    }
    this.pendingQueue.remove(next)
    this.emitQueue()
  }

  private flushReasoning(): void {
    const active = this.activeReasoning
    if (active === null) return
    this.activeReasoning = null
    this.queue.push({
      type: 'reasoning_end',
      blockId: active.blockId,
      durationMs: Math.max(0, Date.now() - active.startedAt),
    })
  }

  private markTurnStarted(turnId: string): void {
    if (turnId.length === 0 || this.startedTurnIds.has(turnId)) return
    this.startedTurnIds.add(turnId)
    this.queue.push({ type: 'turn_started', turnId })
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`codex 引擎进程错误：${error.message}`)
    this.rpc.rejectAll(new Error(message))
    if (!this.exitEmitted) this.pushEvent({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    if (this.child !== null) void cleanupExitedProcessGroup(this.child)
    this.rpc.flushStdout(); this.emitExit(code)
  }

  private request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    return this.rpc.request(method, params, {
      timeoutMs,
      running: this.child !== null && !this.closed && !this.exitEmitted,
    })
  }

  private emitExit(code: number | null): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.titles.cancel()
    this.childHistoryReader.clear()
    this.itemStartedAt.clear()
    this.toolOutputCursors.clear()
    this.rpc.detach()
    this.rpc.rejectAll(new Error('codex engine exited'))
    this.interactions.clear()
    failRunningCodexTools(
      this.activeTools,
      this.closing ? '对话已关闭，任务未完成' : '引擎已退出，任务未完成',
      event => this.pushEvent(event),
    )
    this.subagents.failRunningCards(this.closing ? '对话已关闭，子代理未完成' : '引擎已退出，子代理未完成')
    this.subagents.reset()
    this.interruptingForSend = false
    this.flushReasoning()
    if (this.pendingQueue.clear()) this.emitQueue()
    if (!this.closing && (code === null || code !== 0)) {
      const detail = this.spawnError !== null ? this.spawnError.message : this.stderrTail.trim()
      const suffix = detail.length > 0 ? `：${detail.slice(-2000)}` : ''
      const label = code === null ? '未知' : String(code)
      this.pushEvent({
        type: 'error',
        kind: 'engine',
        message: `codex 引擎异常退出（code ${label}）${suffix}`,
      })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
  }

  private handleNotification(method: string, params: unknown): void {
    handleCodexNotification(this.notificationHost(), method, params)
  }

  private notificationHost(): CodexNotificationHost {
    return {
      subagents: this.subagents,
      interactions: this.interactions,
      titles: this.titles,
      pendingQueue: this.pendingQueue,
      itemStartedAt: this.itemStartedAt,
      activeTools: this.activeTools,
      toolOutputCursors: this.toolOutputCursors,
      finishedTurnIds: this.finishedTurnIds,
      getThreadId: () => this.threadId,
      getModel: () => this.model,
      getFirstUserPrompt: () => this.firstUserPrompt,
      getActiveTurnId: () => this.activeTurnId,
      setActiveTurnId: turnId => {
        this.activeTurnId = turnId
      },
      isClosed: () => this.closed,
      isExitEmitted: () => this.exitEmitted,
      getInterruptingForSend: () => this.interruptingForSend,
      setInterruptingForSend: value => {
        this.interruptingForSend = value
      },
      getAutoDrainPaused: () => this.autoDrainPaused,
      setAutoDrainPaused: value => {
        this.autoDrainPaused = value
      },
      getFinalAssistantText: () => this.finalAssistantText,
      setFinalAssistantText: value => {
        this.finalAssistantText = value
      },
      getDeltaText: () => this.deltaText,
      appendDeltaText: delta => {
        this.deltaText += delta
      },
      resetDeltaText: () => {
        this.deltaText = ''
      },
      getLastError: () => this.lastError,
      setLastError: value => {
        this.lastError = value
      },
      getCommittedTotalUsage: () => this.committedTotalUsage,
      setCommittedTotalUsage: value => {
        this.committedTotalUsage = value
      },
      getPendingTurnUsage: () => this.pendingTurnUsage,
      setPendingTurnUsage: value => {
        this.pendingTurnUsage = value
      },
      resetTurnCompaction: () => {
        this.compactionActive = false
        this.manualCompactionPending = false
        this.compactionCompletedInTurn = false
      },
      markTurnStarted: turnId => this.markTurnStarted(turnId),
      pushReasoningDelta: delta => {
        if (this.activeReasoning === null) {
          this.activeReasoning = {
            blockId: `think-${++this.reasoningCounter}`,
            startedAt: Date.now(),
          }
        }
        this.pushEvent({
          type: 'reasoning_delta',
          text: delta,
          blockId: this.activeReasoning.blockId,
        })
      },
      flushReasoning: () => this.flushReasoning(),
      emitCompactionStarted: () => this.emitCompactionStarted(),
      emitCompactionCompleted: () => this.emitCompactionCompleted(),
      drainNextQueued: () => this.drainNextQueued(),
      emitEvent: event => this.pushEvent(event),
      redact: text => this.redact(text),
    }
  }

  private readonly redactionGuard = createRedactedEventEmitter(e => this.queue.push(e), t => this.redact(t))

  private pushEvent(event: AdapterEvent): void {
    this.redactionGuard.emit(event)
  }

  private emitCompactionStarted(): void {
    if (this.compactionActive) return
    this.compactionActive = true
    this.compactionCompletedInTurn = false
    const trigger: 'auto' | 'manual' = this.manualCompactionPending ? 'manual' : 'auto'
    this.queue.push({ type: 'compaction', phase: 'started', trigger })
  }

  private emitCompactionCompleted(): void {
    if (this.compactionCompletedInTurn) return
    this.compactionCompletedInTurn = true
    this.compactionActive = false
    const trigger: 'auto' | 'manual' = this.manualCompactionPending ? 'manual' : 'auto'
    this.manualCompactionPending = false
    this.queue.push({ type: 'compaction', phase: 'completed', trigger })
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secretValues)
  }
}

export function createCodexAdapter(options?: CodexAdapterOptions): EngineAdapter {
  return new CodexEngineAdapter(options)
}
