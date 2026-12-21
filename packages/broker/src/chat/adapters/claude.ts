import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatMode,
  ChatRewindFilesResponse,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterApprovalProposal,
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  AnswerExtra,
  EngineAdapter,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { ClaudeApprovalManager } from './claude/approvals.js'
import { ClaudeCatalogStore } from './claude/catalog.js'
import { ClaudeControlChannel, loadClaudeMcpServers } from './claude/control.js'
import { buildArgs } from './claude/helpers.js'
import {
  attachClaudeChild,
  type ClaudeLifecycleHost,
  type ClaudeSpawnContext,
} from './claude/lifecycle.js'
import { ClaudeDeliveryQueue } from './claude/queue.js'
import {
  buildClaudeSpawnEnv,
  sendClaudeMessage,
  type ClaudeSessionOpsHost,
} from './claude/sessionOps.js'
import { ClaudeStreamTracker } from './claude/stream.js'
import { ClaudeSubagentTracker } from './claude/subagents.js'
import {
  CLOSE_INTERRUPT_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  CONTEXT_USAGE_TIMEOUT_MS,
  ENGINE,
  INTERRUPT_TIMEOUT_MS,
  STDERR_LIMIT,
  type ActiveTurn,
  type ClaudeAdapterOptions,
  type SpawnLike,
} from './claude/types.js'
import { appendTail, cleanupExitedProcessGroup, killChildOrGroup, waitForExit } from './shared/process.js'
import { collectSecretValues, createRedactedEventEmitter, redactSecrets } from './shared/redactor.js'

export type { ClaudeAdapterOptions }

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): EngineAdapter {
  return new ClaudeEngineAdapter(options)
}

class ClaudeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = ENGINE

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly spawnImpl: SpawnLike
  private readonly usesDetachedGroup: boolean
  private readonly catalogStore: ClaudeCatalogStore
  private readonly subagents: ClaudeSubagentTracker
  private readonly stream: ClaudeStreamTracker
  private readonly approvals: ClaudeApprovalManager
  private readonly control: ClaudeControlChannel
  private readonly deliveryQueue = new ClaudeDeliveryQueue()
  private readonly sessionHost: ClaudeSessionOpsHost

  private child: ChildProcessWithoutNullStreams | null = null
  private mode: ChatMode = 'default'
  private sessionId: string | undefined
  private resumeId: string | undefined
  private chatId = ''
  private cwd: string = process.cwd()
  private configDir = ''
  private abortSignal: AbortSignal | undefined
  private closed = false
  private closing = false
  private closePromise: Promise<void> | null = null
  private exitedSent = false
  private receivedInit = false
  private resumeFallbackUsed = false
  private spawnContext: ClaudeSpawnContext | null = null

  private turnCounter = 0
  private activeTurn: ActiveTurn | null = null
  private interruptRequested = false
  private interruptTimer: NodeJS.Timeout | null = null
  private lastMessageUuid: string | undefined
  private preparedUserUuid: string | undefined
  private turnWrittenPlanPath: string | undefined
  private firstUserPrompt: string | undefined
  private stderrText = ''
  private startupResumeError = false
  private redactValues: string[] = []
  private resultsInFlight = 0
  private compactionActive = false
  private compactionTrigger: 'auto' | 'manual' = 'auto'
  private manualCompactionPending = false
  private resultChain: Promise<void> = Promise.resolve()

  constructor(options: ClaudeAdapterOptions) {
    this.baseEnv = options.env ?? process.env
    const contextUsageTimeoutMs = options.contextUsageTimeoutMs ?? CONTEXT_USAGE_TIMEOUT_MS
    this.usesDetachedGroup = options.spawn === undefined && process.platform !== 'win32'
    this.spawnImpl =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], {
          ...spawnOptions,
          windowsHide: true,
          ...(this.usesDetachedGroup ? { detached: true } : {}),
        }) as ChildProcessWithoutNullStreams)

    this.catalogStore = new ClaudeCatalogStore(event => this.emit(event))
    this.control = new ClaudeControlChannel({
      isRunning: () => !this.closed && this.child !== null,
      isStopped: () => this.closed || this.exitedSent,
      getConfigDir: () => this.configDir,
      contextUsageTimeoutMs,
      catalogStore: this.catalogStore,
      writeJson: frame => this.writeJson(frame),
      writeJsonAwait: frame => this.writeJsonAwait(frame),
      emit: event => this.emit(event),
      redact: text => this.redact(text),
    })
    this.subagents = new ClaudeSubagentTracker({
      getSessionId: () => this.sessionId,
      isStopped: () => this.closed || this.exitedSent,
      getToolMeta: id => this.stream.getToolMeta(id),
      clearToolMeta: id => this.stream.clearToolMeta(id),
      emit: event => this.emit(event),
      redact: text => this.redact(text),
    })
    this.stream = new ClaudeStreamTracker({
      getConfigDir: () => this.configDir,
      getCurrentModel: () => this.catalogStore.currentModel,
      subagents: this.subagents,
      onLastMessageUuid: uuid => {
        this.lastMessageUuid = uuid
      },
      onPlanWritten: filePath => {
        this.turnWrittenPlanPath = filePath
        this.emit({ type: 'plan_file_hint', path: filePath })
      },
      emit: event => this.emit(event),
    })
    this.approvals = new ClaudeApprovalManager({
      getCwd: () => this.cwd,
      getConfigDir: () => this.configDir,
      getSessionId: () => this.sessionId,
      getChatId: () => this.chatId,
      getTurnWrittenPlanPath: () => this.turnWrittenPlanPath,
      isRunning: () => this.child !== null && !this.closed && !this.exitedSent,
      emit: event => this.emit(event),
      redact: text => this.redact(text),
      writeControlResponse: (id, response) => this.control.writeResponse(id, response),
      writeControlResponseAwait: (id, response) => this.control.writeResponseAwait(id, response),
    })
    this.sessionHost = {
      isClosed: () => this.closed,
      hasChild: () => this.child !== null,
      getSessionId: () => this.sessionId,
      getResumeId: () => this.resumeId,
      getActiveTurn: () => this.activeTurn,
      setActiveTurn: turn => {
        this.activeTurn = turn
      },
      nextTurnId: () => `turn-${++this.turnCounter}`,
      getLastMessageUuid: () => this.lastMessageUuid,
      setLastMessageUuid: uuid => {
        this.lastMessageUuid = uuid
      },
      consumePreparedUserUuid: () => {
        const value = this.preparedUserUuid
        this.preparedUserUuid = undefined
        return value
      },
      getFirstUserPrompt: () => this.firstUserPrompt,
      setFirstUserPrompt: prompt => {
        this.firstUserPrompt = prompt
      },
      setManualCompactionPending: value => {
        this.manualCompactionPending = value
      },
      resetTurnWrittenPlanPath: () => {
        this.turnWrittenPlanPath = undefined
      },
      isInterruptRequested: () => this.interruptRequested,
      setInterruptRequested: value => {
        this.interruptRequested = value
      },
      clearInterruptTimer: () => this.clearInterruptTimer(),
      hasReceivedInit: () => this.receivedInit,
      hasUsedResumeFallback: () => this.resumeFallbackUsed,
      hasForkFrom: () => this.spawnContext?.options.forkFrom !== undefined,
      markStartupResumeError: () => {
        this.startupResumeError = true
      },
      writeJson: frame => this.writeJson(frame),
      emit: event => this.emit(event),
      emitQueue: () => this.emitQueue(),
      finishTurn: (turn, state, reason) => this.finishTurn(turn, state, reason),
      redact: text => this.redact(text),
      deliveryQueue: this.deliveryQueue,
      control: this.control,
      stream: this.stream,
    }
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('claude adapter already started')
    this.mode = options.mode
    this.resumeId = options.resumeId
    this.chatId = options.chatId
    this.cwd = options.cwd
    this.configDir = options.runtime.configDir
    this.abortSignal = options.signal
    this.redactValues = collectSecretValues(options.runtime.env, [], { skipProxyEnv: false, proxyUrls: [options.runtime.providerProxyUrl] })
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(this.redactValues, this.cwd)
    if (this.closed || this.closing || options.signal.aborted) {
      this.closed = true
      this.queue.close()
      return
    }
    options.signal.addEventListener('abort', this.onAbort, { once: true })

    const mcpServers = await loadClaudeMcpServers(options.runtime)
    if (this.closed || this.closing || options.signal.aborted) {
      options.signal.removeEventListener('abort', this.onAbort)
      this.abortSignal = undefined
      this.closed = true
      this.queue.close()
      return
    }
    const env = buildClaudeSpawnEnv(this.baseEnv, options)
    this.spawnContext = { options, env, mcpServers }
    this.receivedInit = false
    this.resumeFallbackUsed = false
    this.stream.resetUsageBaseline(options.resumeId !== undefined || options.forkFrom !== undefined)
    this.spawnChild(options, env, mcpServers)
  }

  private spawnChild(
    options: EngineStartOptions,
    env: NodeJS.ProcessEnv,
    mcpServers: Record<string, unknown> | undefined,
  ): void {
    const args = buildArgs(options, options.runtime)
    const child = this.spawnImpl(options.runtime.binPath, args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.attachChild(child)
    this.control.registerRequest(
      'initialize',
      this.control.writeRequest({
        subtype: 'initialize',
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      }),
    )
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async catalog(): Promise<AdapterCatalog> {
    return this.catalogStore.buildCatalog()
  }

  prepareUserAnchor(payload: SendPayload) {
    const userUuid = payload.clientMessageId ?? randomUUID()
    const prevUuid = this.lastMessageUuid
    this.preparedUserUuid = userUuid
    this.lastMessageUuid = userUuid
    return {
      nativeSession: this.sessionId ?? this.resumeId ?? '',
      claude: {
        userUuid,
        ...(prevUuid !== undefined ? { prevUuid } : {}),
      },
    }
  }

  async send(payload: SendPayload): Promise<void> {
    return sendClaudeMessage(this.sessionHost, payload)
  }

  async interrupt(): Promise<void> {
    if (this.closed || this.child === null) return
    const turn = this.activeTurn
    if (turn === null) return
    this.interruptRequested = true
    this.control.registerRequest('interrupt', this.control.writeRequest({ subtype: 'interrupt' }))
    this.clearInterruptTimer()
    const turnId = turn.id
    this.interruptTimer = setTimeout(() => {
      if (this.activeTurn?.id === turnId) this.killQuietly('SIGINT')
    }, INTERRUPT_TIMEOUT_MS)
    this.interruptTimer.unref?.()
  }

  async setMode(mode: ChatMode): Promise<void> {
    this.mode = mode
    if (this.closed || this.child === null) return
    this.control.registerRequest(
      'set_permission_mode',
      this.control.writeRequest({ subtype: 'set_permission_mode', mode }),
    )
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision, extra?: AnswerExtra): Promise<void> {
    return this.approvals.answer(nativeRef, decision, extra)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    return this.approvals.answerQuestion(nativeRef, response)
  }

  async repropose(nativeRef: string): Promise<AdapterApprovalProposal | null> {
    return this.approvals.repropose(nativeRef)
  }

  async setModel(req: SetModelRequest): Promise<void> {
    return this.control.setModel(req.model)
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (req.op !== 'cancel') {
      throw new Error(`claude adapter does not support queueEdit ${req.op}`)
    }
    if (!this.catalogStore.queueCancelSupported || this.closed || this.child === null) {
      throw new Error('claude adapter does not support queue cancel')
    }
    const record = this.deliveryQueue.findByClientMessageId(req.clientMessageId)
    if (record === undefined || record.state !== 'queued') {
      throw new Error(`claude adapter has no queued message ${req.clientMessageId}`)
    }
    await this.control.cancelQueuedMessage(record.uuid, req.clientMessageId)
  }

  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
  }): Promise<{ resumeId: string; forkFrom?: { resumeId: string; prevUuid?: string } }> {
    if (req.prevUuid === undefined || req.prevUuid.length === 0) {
      throw new Error('claude fork requires prevUuid')
    }
    return {
      resumeId: req.nativeSession,
      forkFrom: { resumeId: req.nativeSession, prevUuid: req.prevUuid },
    }
  }

  async rewindFiles(req: { userUuid: string }): Promise<ChatRewindFilesResponse> {
    return this.control.rewindFiles(req.userUuid)
  }

  async compact(): Promise<void> {
    await this.send({ text: '', command: { name: 'compact' } })
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    return this.control.mcp(req)
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse> {
    return this.control.childHistory(req)
  }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    if (this.closed || this.child === null) return false
    const record = this.subagents.findStopTarget(req.toolId, req.childRef)
    if (record === undefined || record.agentId === undefined) return false
    const stopped = await this.control.stopTask(record.agentId)
    if (stopped) {
      this.subagents.markStopRequested(record)
      return true
    }
    return false
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    if (this.closed && this.child === null) return Promise.resolve()
    this.closing = true
    this.closePromise = (async () => {
      const child = this.child
      if (
        child !== null &&
        this.subagents.hasRunningBackground() &&
        child.exitCode === null &&
        child.signalCode === null &&
        !child.stdin.destroyed &&
        child.stdin.writable
      ) {
        await Promise.all(
          this.subagents
            .runningBackgroundTaskIds()
            .map(id => this.control.stopTask(id, CLOSE_INTERRUPT_TIMEOUT_MS).catch(() => false)),
        )
        if (this.subagents.hasRunningBackground() && !child.stdin.destroyed && child.stdin.writable) {
          try {
            const reqId = this.control.writeRequest({ subtype: 'interrupt' })
            this.control.registerRequest('interrupt', reqId)
            await this.control.awaitResponse(reqId, CLOSE_INTERRUPT_TIMEOUT_MS)
          } catch {
            // stdin 已不可写：照常关闭。
          }
        }
      }
      this.closed = true
      this.clearInterruptTimer()
      this.control.resolveAllWaiters()
      this.abortSignal?.removeEventListener('abort', this.onAbort)
      this.abortSignal = undefined
      if (child !== null) {
        if (!child.stdin.destroyed) child.stdin.end()
        if (child.exitCode === null && child.signalCode === null) {
          if (!(await waitForExit(child, CLOSE_TIMEOUT_MS))) {
            this.killQuietly('SIGTERM')
            if (!(await waitForExit(child, CLOSE_TIMEOUT_MS))) this.killQuietly('SIGKILL')
          }
        }
        await cleanupExitedProcessGroup(child, this.usesDetachedGroup, 200)
        this.child = null
      }
      this.subagents.failRunning('对话已关闭，子代理未完成', '对话已关闭，后台任务未完成')
      this.queue.close()
    })()
    return this.closePromise
  }

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    attachClaudeChild(this.lifecycleHost(), child)
  }

  private finishExit(code: number | null): void {
    this.activeTurn = null
    this.approvals.clear()
    this.deliveryQueue.clear()
    this.stream.flushThinkingBlocks()
    this.control.resolveAllWaiters()
    this.subagents.failRunning('引擎已退出，子代理未完成', '引擎已退出，后台任务未完成')
    if (!this.exitedSent) {
      this.exitedSent = true
      this.emit({ type: 'exited', code })
    }
    this.queue.close()
  }

  private lifecycleHost(): ClaudeLifecycleHost {
    return {
      catalogStore: this.catalogStore,
      subagents: this.subagents,
      stream: this.stream,
      approvals: this.approvals,
      control: this.control,
      sessionHost: this.sessionHost,
      isClosing: () => this.closing,
      isExitedSent: () => this.exitedSent,
      getReceivedInit: () => this.receivedInit,
      setReceivedInit: value => {
        this.receivedInit = value
      },
      getResumeFallbackUsed: () => this.resumeFallbackUsed,
      setResumeFallbackUsed: value => {
        this.resumeFallbackUsed = value
      },
      getStartupResumeError: () => this.startupResumeError,
      setStartupResumeError: value => {
        this.startupResumeError = value
      },
      getResumeId: () => this.resumeId,
      setResumeId: value => {
        this.resumeId = value
      },
      setSessionId: value => {
        this.sessionId = value
      },
      getStderrText: () => this.stderrText,
      appendStderrText: (chunk, limit) => {
        this.stderrText = appendTail(this.stderrText, chunk, limit)
      },
      resetStderrText: () => {
        this.stderrText = ''
      },
      isCurrentChild: child => this.child === child,
      getSpawnContext: () => this.spawnContext,
      setSpawnContext: ctx => {
        this.spawnContext = ctx
      },
      takeInterruptRequested: () => {
        const value = this.interruptRequested
        this.interruptRequested = false
        return value
      },
      clearInterruptTimer: () => this.clearInterruptTimer(),
      spawnChild: (options, env, mcpServers) => this.spawnChild(options, env, mcpServers),
      finishExit: code => this.finishExit(code),
      noteSession: value => this.noteSession(value),
      maybeStartEngineTurn: () => this.maybeStartEngineTurn(),
      enqueueResultFrame: run => {
        this.resultsInFlight += 1
        this.chainResult('result_frame', run, () => { this.resultsInFlight -= 1 })
      },
      runAfterResults: run => {
        if (this.resultsInFlight > 0) this.chainResult('after_results', () => { if (!this.closed && !this.exitedSent) run() })
        else run()
      },
      getCompactionActive: () => this.compactionActive,
      setCompactionActive: value => {
        this.compactionActive = value
      },
      getCompactionTrigger: () => this.compactionTrigger,
      setCompactionTrigger: value => {
        this.compactionTrigger = value
      },
      getManualCompactionPending: () => this.manualCompactionPending,
      setManualCompactionPending: value => {
        this.manualCompactionPending = value
      },
      emit: event => this.emit(event),
      redact: text => this.redact(text),
    }
  }

  private chainResult(stage: string, run: () => void | Promise<void>, onFinally?: () => void): void {
    const next = this.resultChain.then(run).catch(error => this.handleResultChainError(stage, error))
    this.resultChain = onFinally !== undefined ? next.finally(onFinally) : next
  }

  private handleResultChainError(stage: string, error: unknown): void {
    const message = error instanceof Error ? error.message : String(error)
    console.warn(`[claude-adapter] resultChain ${stage} failed: ${this.redact(message)}`)
  }

  private maybeStartEngineTurn(): void {
    if (this.resultsInFlight > 0) {
      this.chainResult('engine_turn', () => this.startEngineTurn())
      return
    }
    this.startEngineTurn()
  }

  private startEngineTurn(): void {
    if (this.activeTurn !== null || this.closed || this.exitedSent) return
    const turnId = `turn-${++this.turnCounter}`
    this.activeTurn = { id: turnId }
    this.turnWrittenPlanPath = undefined
    this.interruptRequested = false
    this.emit({ type: 'turn_started', turnId })
  }

  private noteSession(value: unknown): void {
    if (typeof value !== 'string' || value.length === 0 || value === this.sessionId) return
    this.sessionId = value
    this.emit({ type: 'engine_session', resumeId: value })
  }

  private finishTurn(
    turn: ActiveTurn,
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'user_interrupt',
  ): void {
    if (this.activeTurn !== null && this.activeTurn.id === turn.id) this.activeTurn = null
    this.deliveryQueue.markFinished(turn.commandUuid)
    this.clearInterruptTimer()
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  private emitQueue(): void {
    this.emit({
      type: 'queue',
      items: this.deliveryQueue.toProtocolItems(this.catalogStore.queueCancelSupported),
    })
  }

  private writeJson(frame: unknown): void {
    const child = this.child
    if (child === null || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('claude adapter stdin is not writable')
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private writeJsonAwait(frame: unknown): Promise<void> {
    const child = this.child
    if (this.closed || child === null || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error('claude adapter stdin is not writable'))
    }
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`, error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private readonly redactionGuard = createRedactedEventEmitter(e => this.queue.push(e), t => this.redact(t))
  private emit(event: AdapterEvent): void { this.redactionGuard.emit(event) }

  private redact(text: string): string {
    return redactSecrets(text, this.redactValues)
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer !== null) {
      clearTimeout(this.interruptTimer)
      this.interruptTimer = null
    }
  }

  private killQuietly(signal: NodeJS.Signals): void {
    if (this.child === null) return
    killChildOrGroup(this.child, signal, this.usesDetachedGroup)
  }

  private readonly onAbort = (): void => {
    void this.close()
  }
}
