import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { homedir } from 'node:os'
import { dirname } from 'node:path'

import type {
  ChatApprovalDecision, ChatCatalogCommand, ChatCatalogMcp, ChatCatalogModel,
  ChatCatalogSkill, ChatChildHistoryResponse, ChatEngine, ChatMode,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterCatalog, AdapterEvent, AdapterQuestionAnswer, EngineAdapter,
  EngineStartOptions, QueueEditRequest, SendPayload, SetModelRequest,
} from '../contracts.js'
import { buildPlanEnv } from '../shared/planEnv.js'
import {
  buildAgyRuntimeEnv, cleanupAgyLogFile, createAgyLogFilePath, supportsAgyLazyMcp,
} from './agy/diagnostics.js'
import {
  AGY_FEATURES, AGY_SLASH_ESCAPE, AgyStartError, CLOSE_GRACE_MS, INTERRUPT_HARD_TIMEOUT_MS,
  INTERRUPT_TIMEOUT_MS, QUEUE_PREVIEW_LIMIT, REQUEST_TIMEOUT_MS, SESSION_INIT_TIMEOUT_MS,
  SIGTERM_GRACE_MS, STDERR_TAIL_CHARS, buildAgyLaunchArgs, buildAgyPromptBlocks,
  buildAgySendText, escapeLeadingSlash, formatAgyRpcTimeoutError, isAgyMode, isAgyNativeMode,
  readAgyChildHistory, scanAgyDirectorySkills, type ActiveTurn,
} from './agy/helpers.js'
import { classifyWarning, parseAgyPlanEntries, usageFromResult } from './agy/protocol.js'
import {
  editAgyQueue, finishAgyTurn, handleAgyNotification, initializeAgySession, switchAgyModel,
  type AgySessionOpsHost,
} from './agy/sessionOps.js'
import { AgyToolTracker } from './agy/tools.js'
import { AgyWakeupController } from './agy/wakeup.js'
import { AcpInteractionStore } from './shared/acp/acpInteractionStore.js'
import { buildAcpMcpCatalog } from './shared/acp/acpMcp.js'
import { NdjsonRpcTransport } from './shared/jsonRpcTransport.js'
import { isRecord } from './shared/parse.js'
import { AdapterPendingQueue } from './shared/pendingQueue.js'
import { appendTail, cleanupExitedProcessGroup, terminateChildProcess, waitForExit } from './shared/process.js'
import {
  applyExtraPathDirs, collectSecretValues, createRedactedEventEmitter, redactSecrets, redactToolDetail,
} from './shared/redactor.js'
import { TransientTurnRetryBudget, type TransientTurnRetryBudgetOptions } from './shared/transientTurnRetry.js'

export { AGY_SLASH_ESCAPE, AgyStartError, classifyWarning, escapeLeadingSlash }

export interface AgyAdapterOptions {
  subagentPollMs?: number
  requestTimeoutMs?: number
  sessionInitTimeoutMs?: number
  interruptTimeoutMs?: number
  interruptHardTimeoutMs?: number
  retryDelaysMs?: readonly number[]
  turnRetryDelaysMs?: readonly number[]
  turnRetryBudget?: TransientTurnRetryBudgetOptions
  coldStartRetryDelaysMs?: readonly number[]
  wakeupIdleMs?: number
}

class AgyEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'agy'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc: NdjsonRpcTransport
  private readonly sessionInitTimeoutMs: number
  private readonly interruptTimeoutMs: number
  private readonly interruptHardTimeoutMs: number
  private readonly tools: AgyToolTracker
  private readonly wakeup: AgyWakeupController
  private readonly interactions = new AcpInteractionStore({
    engineLabel: 'agy',
    getMode: () => this.mode,
    getSessionId: () => this.sessionId,
    isActive: () => !this.closed && !this.exitEmitted,
    hasActiveTurn: () => this.active !== null,
    toolPathOf: toolCallId => this.tools.pathOf(toolCallId),
    redact: text => this.redact(text),
    writeLine: message => this.rpc.writeLine(message),
    writeLineAwait: message => this.rpc.writeLineAwait(message),
    dispatchSend: payload => this.dispatchSend(payload),
    emitEvent: event => this.redactionGuard.emit(event),
  })
  private readonly pendingQueue = new AdapterPendingQueue({ engineLabel: 'agy', previewLimit: QUEUE_PREVIEW_LIMIT })
  private readonly turnRetryBudget: TransientTurnRetryBudget
  private tainted = false

  private child: ChildProcessWithoutNullStreams | null = null
  private stderrTail = ''
  private secretValues: string[] = []
  private turnCounter = 0
  private setModelGen = 0 // 模型切换代次：新切换取消旧切换的后续自动重试
  private sessionId: string | undefined
  /** 逻辑模式（对外公布，可为适配层 `bypassPermissions`）。 */
  private mode: ChatMode = 'default'
  /** 引擎会话实际处于的原生模式（`session/set_mode` / `current_mode_update` 维护）。 */
  private engineMode: ChatMode = 'default'
  private models: ChatCatalogModel[] = []
  private commands: ChatCatalogCommand[] = []
  private skills: ChatCatalogSkill[] = []
  private mcpServers: ChatCatalogMcp[] = []
  private currentModel: string | undefined
  private requestedModel: string | undefined
  private active: ActiveTurn | null = null
  private interruptTimer: NodeJS.Timeout | null = null
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private lastTodoSig = ''
  private interruptingForSend = false
  private autoDrainPaused = false
  private ready = false
  private closing = false
  private closed = false
  private closePromise: Promise<void> | null = null
  private exitEmitted = false
  private spawnError: Error | null = null
  private abortCleanup: (() => void) | null = null
  private logFilePath: string | undefined
  private agentVersion: string | undefined
  private lazyMcpSupported = false
  private readonly redactionGuard = createRedactedEventEmitter(e => this.queue.push(e), t => this.redact(t))

  constructor(private readonly options: AgyAdapterOptions = {}) {
    this.rpc = new NdjsonRpcTransport(
      {
        onServerRequest: (id, method, params) =>
          this.interactions.handleServerRequest(id, method, params),
        onNotification: (method, params) => this.handleNotification(method, params),
        redact: text => this.redact(text),
      },
      {
        engineLabel: 'agy',
        defaultTimeoutMs: options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS,
        jsonRpcVersion: '2.0',
      },
    )
    this.sessionInitTimeoutMs = options.sessionInitTimeoutMs ?? SESSION_INIT_TIMEOUT_MS
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? INTERRUPT_TIMEOUT_MS
    this.interruptHardTimeoutMs = options.interruptHardTimeoutMs ??
      (options.interruptTimeoutMs !== undefined ? options.interruptTimeoutMs * 2 : INTERRUPT_HARD_TIMEOUT_MS)
    this.tools = new AgyToolTracker(options.subagentPollMs)
    this.wakeup = new AgyWakeupController(options.wakeupIdleMs)
    this.turnRetryBudget = new TransientTurnRetryBudget(options.turnRetryBudget)
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('agy adapter already started')
    if (this.closed || this.closing || options.signal.aborted) throw new Error('agy adapter aborted before start')
    const onAbort = (): void => { void this.close() }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)
    this.mode = options.mode
    this.tainted = options.tainted === true
    this.turnRetryBudget.reset()
    this.secretValues = collectSecretValues(options.runtime.env, [], { proxyUrls: [options.runtime.providerProxyUrl] })
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(this.secretValues, options.cwd)
    this.mcpServers = buildAcpMcpCatalog(options.runtime.mcpServers)
    this.skills = await scanAgyDirectorySkills(options.runtime.configDir)
    const agyGeminiDir = options.runtime.agyGeminiDir
    const { env: agyEnv, home: agyHome } = await buildAgyRuntimeEnv({
      runtimeEnv: options.runtime.env, planEnv: buildPlanEnv(options.chatId, options.planDir), fallbackHome: homedir(),
      ...(agyGeminiDir !== undefined ? { geminiDir: agyGeminiDir } : {}),
    })
    const logDir = options.planDir !== undefined && options.planDir.length > 0 ? dirname(options.planDir) : undefined
    this.logFilePath = options.runtime.authMode !== 'provider' ? createAgyLogFilePath(logDir) : undefined
    const args = await buildAgyLaunchArgs(options.runtime.configDir, agyHome, {
      ...(this.logFilePath !== undefined ? { logFilePath: this.logFilePath } : {}),
      ...(agyGeminiDir !== undefined ? { geminiDir: agyGeminiDir } : {}),
    })
    if (this.closed || this.closing || options.signal.aborted) {
      this.abortCleanup?.(); this.abortCleanup = null
      throw new Error('agy adapter closed before spawn')
    }
    applyExtraPathDirs(agyEnv, options.runtime.extraPathDirs)
    const child = spawn(options.runtime.binPath, args, {
      cwd: options.cwd, env: agyEnv, stdio: 'pipe', windowsHide: true,
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    })
    this.child = child
    this.rpc.attach(child.stdin)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => { this.stderrTail = appendTail(this.stderrTail, chunk.toString('utf8'), STDERR_TAIL_CHARS) })
    child.stdin.on('error', () => undefined)
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))
    try { await this.initializeSession(options) } catch (error) { await this.close().catch(() => undefined); throw error }
  }

  events(): AsyncIterable<AdapterEvent> { return this.queue.iterator() }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    if (payload.shell !== undefined) throw new Error('agy adapter does not accept shell input')
    if (payload.delivery === 'next') throw new Error(`agy adapter does not support delivery ${payload.delivery}`)

    const attachments = payload.attachments ?? []
    const text = buildAgySendText(payload)
    const hasImages = attachments.some(item => item.kind === 'image' && item.mimeType !== undefined)
    if (text.length === 0 && !hasImages) throw new Error('agy prompt is empty')

    this.interactions.cancelQuestions()
    await this.dispatchSend(payload)
  }

  private async dispatchSend(payload: SendPayload): Promise<void> {
    if (this.active !== null && this.active.syntheticWakeup && payload.delivery === undefined) {
      this.finishTurn(this.active, this.active.promptGen, { stopReason: 'end_turn' }, undefined)
    }
    if (this.active !== null) {
      if (payload.delivery === undefined) throw new Error('agy adapter already has an active turn')
      if (payload.delivery === 'steer') { await this.steerActiveTurn(payload); return }
      this.pendingQueue.enqueue(payload)
      this.autoDrainPaused = false
      if (payload.delivery === 'interrupt') { this.interruptingForSend = true; this.emitQueue(); this.cancelActiveTurn(); return }
      this.emitQueue()
      return
    }
    this.autoDrainPaused = false
    await this.startTurn(payload)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    return this.interactions.answerQuestion(nativeRef, response)
  }

  async interrupt(): Promise<void> {
    this.interruptingForSend = false
    if (!this.pendingQueue.isEmpty()) this.autoDrainPaused = true
    if (this.sessionId === undefined || this.active === null) return
    this.cancelActiveTurn()
  }

  async queueEdit(req: QueueEditRequest): Promise<void> { return editAgyQueue(this.sessionOpsHost(), req) }

  async setMode(mode: ChatMode): Promise<void> {
    if (!isAgyMode(mode)) throw new Error(`mode ${mode} is not supported by agy`)
    if (mode === this.mode) return
    if (this.sessionId !== undefined && isAgyNativeMode(mode) && mode !== this.engineMode) {
      await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode })
      this.engineMode = mode
      this.mode = mode
      return
    }
    this.mode = mode
    if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    this.requestedModel = req.model
    const gen = ++this.setModelGen
    await switchAgyModel(this.sessionOpsHost(), req.model, () => gen === this.setModelGen)
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> { return this.interactions.answer(nativeRef, decision) }

  async catalog(): Promise<AdapterCatalog> { return this.catalogSnapshot() }

  async compact(): Promise<void> { await this.send({ text: '', command: { name: 'compact' } }) }

  async mcp(req: { op: 'status' | 'toggle' | 'reconnect'; name?: string; enabled?: boolean }): Promise<ChatCatalogMcp[]> {
    if (req.op !== 'status') throw new Error(`agy adapter does not support mcp op ${req.op}`)
    return this.mcpServers.map(item => ({ ...item }))
  }

  async childHistory(req: { childRef: string; cursor?: string }): Promise<ChatChildHistoryResponse> { return readAgyChildHistory(req) }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    if (this.closed || this.exitEmitted) return false
    return this.tools.stopTrackedTask(req, {
      sessionId: this.sessionId,
      redact: text => this.redact(text),
      redactDetail: detail => redactToolDetail(detail, text => this.redact(text)),
      emit: event => this.redactionGuard.emit(event),
    })
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closed = true
    this.closing = true
    this.clearInterruptTimer()
    this.wakeup.clearTimer()
    this.active?.retryAbort?.abort()
    this.abortCleanup?.()
    this.abortCleanup = null
    const child = this.child
    this.closePromise = (async () => {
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

  private cancelActiveTurn(): void {
    if (this.sessionId === undefined || this.active === null) return
    this.interactions.cancelPermissions()
    this.wakeup.clearTimer()
    if (this.active.syntheticWakeup) {
      this.rpc.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })
      this.finishTurn(this.active, this.active.promptGen, { stopReason: 'cancelled' }, undefined)
      return
    }
    if (this.active.retryAbort !== undefined) {
      this.active.retryAbort.abort()
      delete this.active.retryAbort
      this.finishTurn(this.active, this.active.promptGen, { stopReason: 'cancelled' }, undefined)
      return
    }
    if (!this.rpc.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })) {
      throw new Error('agy session/cancel 写入失败')
    }
    this.armInterruptTimer(this.active, this.active.promptGen)
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer === null) return
    clearTimeout(this.interruptTimer); this.interruptTimer = null
  }

  private armInterruptTimer(turn: ActiveTurn, promptGen: number): void {
    this.clearInterruptTimer()
    const isStale = (): boolean =>
      this.closed || this.exitEmitted || this.active !== turn || turn.promptGen !== promptGen
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null
      if (isStale()) return
      if (this.sessionId !== undefined) {
        this.rpc.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })
      }
      this.redactionGuard.emit({
        type: 'notice',
        level: 'info',
        code: 'agy_interrupt_waiting',
        message: '正在等待 Antigravity 清理当前轮次与后台子代理，若继续无响应将回收进程…',
      })
      this.interruptTimer = setTimeout(() => {
        this.interruptTimer = null
        if (isStale()) return
        this.interruptingForSend = false
        this.autoDrainPaused = true
        this.finishTurn(turn, promptGen, { stopReason: 'cancelled' }, undefined)
        void this.close()
      }, this.interruptHardTimeoutMs)
      this.interruptTimer.unref?.()
    }, this.interruptTimeoutMs)
    this.interruptTimer.unref?.()
  }

  private async startTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    if (this.active !== null) throw new Error('agy adapter already has an active turn')

    const prompt = await buildAgyPromptBlocks(payload)
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.active !== null) throw new Error('agy adapter already has an active turn')

    const turnId = `turn-${++this.turnCounter}`
    const promptGen = 1
    const turn: ActiveTurn = { turnId, text: '', promptBlocks: prompt, hasToolActivity: false, promptGen, autoRetryCount: 0 }
    this.active = turn
    let finished: Promise<unknown>
    try {
      ;({ result: finished } = await this.requestDelivered('session/prompt', { sessionId: this.sessionId, prompt }))
    } catch (error) {
      if (this.active === turn) this.active = null
      throw error
    }
    if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    this.queue.push({ type: 'turn_started', turnId })
    finished.then(
      result => this.finishTurn(turn, promptGen, result, undefined),
      (error: Error) => this.finishTurn(turn, promptGen, undefined, error),
    )
  }

  private async continueActiveTurn(turn: ActiveTurn, promptGen: number, prompt: unknown[]): Promise<void> {
    if (this.closed || this.exitEmitted || this.sessionId === undefined) throw new Error('agy adapter is closed')
    if (this.active !== turn || turn.promptGen !== promptGen) return
    const { result: finished } = await this.requestDelivered('session/prompt', { sessionId: this.sessionId, prompt })
    finished.then(
      result => this.finishTurn(turn, promptGen, result, undefined),
      (error: Error) => this.finishTurn(turn, promptGen, undefined, error),
    )
  }

  private async steerActiveTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')

    const prompt = await buildAgyPromptBlocks(payload)
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.active === null) {
      this.autoDrainPaused = false
      await this.startTurn(payload)
      return
    }

    const turn = this.active
    this.clearInterruptTimer()
    this.wakeup.clearTimer()
    delete turn.syntheticWakeup
    if (turn.retryAbort !== undefined) {
      turn.retryAbort.abort()
      delete turn.retryAbort
    }
    const prevGen = turn.promptGen
    const nextGen = prevGen + 1
    const steerWindow: NonNullable<ActiveTurn['steerWindow']> = { prevGen }
    turn.promptGen = nextGen
    turn.promptBlocks = prompt
    turn.steerWindow = steerWindow

    let finished: Promise<unknown>
    try {
      ;({ result: finished } = await this.requestDelivered('session/prompt', { sessionId: this.sessionId, prompt }))
    } catch (error) {
      if (this.active === turn && turn.promptGen === nextGen) {
        const deferred = turn.steerWindow === steerWindow ? steerWindow.outcome : undefined
        turn.promptGen = prevGen
        if (turn.steerWindow === steerWindow) delete turn.steerWindow
        if (deferred !== undefined) {
          this.finishTurn(turn, prevGen, deferred.result, deferred.error)
        }
      }
      throw error
    }

    if (turn.steerWindow === steerWindow) {
      delete turn.steerWindow
      if (steerWindow.outcome !== undefined) this.emitResultUsage(steerWindow.outcome.result)
    }
    this.autoDrainPaused = false
    this.interruptingForSend = false
    this.flushReasoning()
    if (turn.text.length > 0) {
      this.redactionGuard.emit({ type: 'assistant_message', text: turn.text })
      turn.text = ''
      turn.hasEmittedAssistantMessage = true
    }
    if (payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    finished.then(
      result => this.finishTurn(turn, nextGen, result, undefined),
      (error: Error) => this.finishTurn(turn, nextGen, undefined, error),
    )
  }

  private emitResultUsage(result: unknown): void {
    if (this.exitEmitted || !isRecord(result) || !isRecord(result.usage)) return
    const usage = usageFromResult(result.usage)
    if (usage !== undefined) {
      this.queue.push({ type: 'usage', ...usage, ...(this.currentModel !== undefined ? { model: this.currentModel } : {}) })
    }
  }

  private emitQueue(): void { this.queue.push({ type: 'queue', items: this.pendingQueue.toProtocolItems() }) }

  private async drainNextQueued(): Promise<void> {
    if (this.closed || this.exitEmitted || this.active !== null) return
    const next = this.pendingQueue.peek()
    if (next === undefined) return
    this.pendingQueue.markSending(next)
    this.emitQueue()
    try {
      await this.startTurn(next.payload)
    } catch (error) {
      this.pendingQueue.remove(next)
      this.emitQueue()
      if (!this.closed && !this.exitEmitted) {
        this.redactionGuard.emit({ type: 'error', kind: 'engine', message: `排队消息发送失败：${(error as Error).message}` })
      }
      return
    }
    this.pendingQueue.remove(next)
    this.emitQueue()
  }

  private initializeSession(options: EngineStartOptions): Promise<void> { return initializeAgySession(this.sessionOpsHost(), options) }

  private catalogSnapshot(): AdapterCatalog {
    return {
      features: [...AGY_FEATURES],
      ...(this.commands.length > 0 ? { commands: this.commands.map(command => ({ ...command })) } : {}),
      models: this.models.map(model => ({ ...model })),
      ...(this.skills.length > 0 ? { skills: this.skills.map(skill => ({ ...skill })) } : {}),
      ...(this.mcpServers.length > 0 ? { mcp: this.mcpServers.map(item => ({ ...item })) } : {}),
      ...(this.currentModel !== undefined ? { current: { model: this.currentModel, mode: this.mode } } : {}),
    }
  }

  private updateCurrentModel(model: string, publish = true): void {
    if (model === this.currentModel) return
    this.currentModel = model
    if (!this.models.some(entry => entry.id === model) && this.models.length < 256) this.models.push({ id: model })
    if (publish && this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`agy 引擎进程错误：${error.message}`)
    this.rpc.rejectAll(new Error(message))
    if (!this.exitEmitted) this.redactionGuard.emit({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    if (this.child !== null) void cleanupExitedProcessGroup(this.child)
    this.rpc.flushStdout()
    this.emitExit(code)
  }

  private async request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    try {
      return await this.rpc.request(method, params, { running: !this.closed && !this.exitEmitted, ...(timeoutMs !== undefined ? { timeoutMs } : {}) })
    } catch (error) {
      throw formatAgyRpcTimeoutError(error, this.stderrTail, text => this.redact(text))
    }
  }

  private requestDelivered(method: string, params: unknown): Promise<{ result: Promise<unknown> }> {
    return this.rpc.requestDelivered(method, params, { running: !this.closed && !this.exitEmitted })
  }

  private emitExit(code: number | null): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.clearInterruptTimer()
    this.wakeup.clearTimer()
    this.active?.retryAbort?.abort()
    this.rpc.markClosed()
    this.rpc.rejectAll(new Error('agy engine exited'))
    this.interactions.clear()
    this.interruptingForSend = false
    this.flushReasoning()
    this.tools.failAllRunning(
      text => this.redact(text),
      detail => redactToolDetail(detail, text => this.redact(text)),
      event => this.redactionGuard.emit(event),
    )
    if (this.pendingQueue.clear()) this.emitQueue()
    if (!this.closing && (code === null || code !== 0)) {
      const detail = this.spawnError !== null ? this.spawnError.message : this.stderrTail.trim()
      const suffix = detail.length > 0 ? `：${detail.slice(-2000)}` : ''
      const label = code === null ? '未知' : String(code)
      this.redactionGuard.emit({ type: 'error', kind: 'engine', message: `agy 引擎异常退出（code ${label}）${suffix}` })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
    const logToClean = this.logFilePath
    this.logFilePath = undefined
    void cleanupAgyLogFile(logToClean)
  }

  private handleNotification(method: string, params: unknown): void { handleAgyNotification(this.sessionOpsHost(), method, params) }

  private sessionOpsHost(): AgySessionOpsHost {
    return {
      tools: this.tools,
      interactions: this.interactions,
      pendingQueue: this.pendingQueue,
      wakeup: this.wakeup,
      nextTurnId: () => `turn-${++this.turnCounter}`,
      getSessionId: () => this.sessionId,
      setSessionId: sessionId => { this.sessionId = sessionId },
      getMode: () => this.mode, setModeValue: mode => { this.mode = mode },
      getEngineMode: () => this.engineMode, setEngineMode: mode => { this.engineMode = mode },
      getModels: () => this.models, setModels: models => { this.models = models },
      getCurrentModel: () => this.currentModel, setCurrentModelValue: model => { this.currentModel = model },
      updateCurrentModel: (model, publish) => this.updateCurrentModel(model, publish),
      getRequestedModel: () => this.requestedModel, setRequestedModel: model => { this.requestedModel = model },
      getCommands: () => this.commands, setCommands: commands => { this.commands = commands },
      isReady: () => this.ready, setReady: ready => { this.ready = ready },
      isClosed: () => this.closed, isExitEmitted: () => this.exitEmitted, isTainted: () => this.tainted,
      consumeTurnRetryBudget: () => this.turnRetryBudget.consume(),
      getActiveTurn: () => this.active, setActiveTurn: turn => { this.active = turn },
      getAutoDrainPaused: () => this.autoDrainPaused, setAutoDrainPaused: paused => { this.autoDrainPaused = paused },
      getInterruptingForSend: () => this.interruptingForSend, setInterruptingForSend: value => { this.interruptingForSend = value },
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      getSessionInitTimeoutMs: () => this.sessionInitTimeoutMs,
      getRetryDelaysMs: () => this.options.retryDelaysMs,
      getTurnRetryDelaysMs: () => this.options.turnRetryDelaysMs,
      getColdStartRetryDelaysMs: () => this.options.coldStartRetryDelaysMs,
      getLogFilePath: () => this.logFilePath,
      setAgentVersion: version => { this.agentVersion = version; this.lazyMcpSupported = supportsAgyLazyMcp(version) },
      isLazyMcpSupported: () => this.lazyMcpSupported,
      getAgentVersion: () => this.agentVersion,
      startTurn: payload => this.startTurn(payload),
      continueActiveTurn: (turn, promptGen, prompt) => this.continueActiveTurn(turn, promptGen, prompt),
      steerActiveTurn: payload => this.steerActiveTurn(payload),
      drainNextQueued: () => this.drainNextQueued(),
      emitResultUsage: result => this.emitResultUsage(result),
      catalogSnapshot: () => this.catalogSnapshot(),
      pushReasoningDelta: text => {
        if (this.activeReasoning === null) {
          this.activeReasoning = { blockId: `think-${++this.reasoningCounter}`, startedAt: Date.now() }
        }
        this.redactionGuard.emit({ type: 'reasoning_delta', text, blockId: this.activeReasoning.blockId })
      },
      flushReasoning: () => this.flushReasoning(),
      emitTodo: items => this.emitTodo(items),
      emitQueue: () => this.emitQueue(),
      emitEvent: event => this.redactionGuard.emit(event),
      redact: text => this.redact(text),
      redactDetail: detail => redactToolDetail(detail, text => this.redact(text)),
    }
  }

  private flushReasoning(): void {
    const active = this.activeReasoning
    if (active === null) return
    this.activeReasoning = null
    this.queue.push({ type: 'reasoning_end', blockId: active.blockId, durationMs: Math.max(0, Date.now() - active.startedAt) })
  }

  private finishTurn(turn: ActiveTurn, promptGen: number, result: unknown, error: Error | undefined): void {
    if (this.active === turn && promptGen === turn.promptGen) this.clearInterruptTimer()
    finishAgyTurn(this.sessionOpsHost(), turn, promptGen, result, error)
  }

  private emitTodo(items: ReturnType<typeof parseAgyPlanEntries>): void {
    const sig = JSON.stringify(items)
    if (sig === this.lastTodoSig) return
    this.lastTodoSig = sig
    this.redactionGuard.emit({ type: 'todo', items })
  }

  private redact(text: string): string { return redactSecrets(text, this.secretValues) }
}

export function createAgyAdapter(options?: AgyAdapterOptions): EngineAdapter {
  return new AgyEngineAdapter(options)
}
