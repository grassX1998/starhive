import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { rm } from 'node:fs/promises'

import type { ChatApprovalDecision, ChatCatalogCommand, ChatCatalogMcp, ChatEngine, ChatMode } from '@starhive/protocol'

import { applyProviderProxyEnv } from '../../shared/providerProxy.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterCatalog, AdapterEvent, AdapterQuestionAnswer, EngineAdapter,
  EngineStartOptions, QueueEditRequest, SendPayload, SetModelRequest,
} from '../contracts.js'
import { buildPlanEnv } from '../shared/planEnv.js'
import { AcpInteractionStore } from './shared/acp/acpInteractionStore.js'
import { buildAcpMcpCatalog } from './shared/acp/acpMcp.js'
import { parseAcpPlanEntries, type ToolState } from './shared/acp/acpProtocol.js'
import {
  DSH_CLOSE_GRACE_MS, DSH_INTERRUPT_TIMEOUT_MS, DSH_QUEUE_PREVIEW_LIMIT,
  DSH_REQUEST_TIMEOUT_MS, DSH_SESSION_INIT_TIMEOUT_MS, DSH_SIGTERM_GRACE_MS,
  DSH_STDERR_TAIL_CHARS, buildDshArgs, buildDshCatalogSnapshot, buildDshPromptBlocks,
  buildDshSendText, createDshModelState, isDshMode, normalizeDshMode,
  prepareDshTaskPromptPatch, resolveDshSpawnSpec, stripSocksProxyEnv, terminateWindowsProcessTree,
  type DshActiveTurn,
} from './dsh/helpers.js'
import {
  editDshQueue, emitDshResultUsage, failRunningDshTools, finishDshTurn, handleDshNotification,
  initializeDshSession, setDshModel, type DshSessionHost,
} from './dsh/sessionOps.js'
import { DshTitleGenerator } from './dsh/title.js'
import { NdjsonRpcTransport } from './shared/jsonRpcTransport.js'
import { AdapterPendingQueue } from './shared/pendingQueue.js'
import { appendTail, cleanupExitedProcessGroup, terminateChildProcess, waitForExit } from './shared/process.js'
import {
  applyExtraPathDirs, collectSecretValues, createRedactedEventEmitter, redactSecrets, redactToolDetail,
} from './shared/redactor.js'
import { TransientTurnRetryBudget, type TransientTurnRetryBudgetOptions } from './shared/transientTurnRetry.js'

export { resolveDshSpawnSpec, stripSocksProxyEnv }

export interface DshAdapterOptions {
  requestTimeoutMs?: number
  sessionInitTimeoutMs?: number
  interruptTimeoutMs?: number
  titleFallbackDelayMs?: number
  titleGenerateTimeoutMs?: number
  turnRetryDelaysMs?: readonly number[]
  turnRetryBudget?: TransientTurnRetryBudgetOptions
  platform?: NodeJS.Platform
}

class DshEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'dsh'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc: NdjsonRpcTransport
  private readonly sessionInitTimeoutMs: number
  private readonly interruptTimeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly tools = new Map<string, ToolState>()
  private readonly interactions = new AcpInteractionStore({
    engineLabel: 'dsh',
    getMode: () => this.mode,
    getSessionId: () => this.sessionId,
    isActive: () => !this.closed && !this.exitEmitted,
    hasActiveTurn: () => this.active !== null,
    toolPathOf: toolCallId => this.tools.get(toolCallId)?.path,
    redact: text => this.redact(text),
    writeLine: message => this.rpc.writeLine(message),
    writeLineAwait: message => this.rpc.writeLineAwait(message),
    dispatchSend: payload => this.dispatchSend(payload),
    emitEvent: event => this.emit(event),
  })
  private readonly pendingQueue = new AdapterPendingQueue({ engineLabel: 'dsh', previewLimit: DSH_QUEUE_PREVIEW_LIMIT })
  private readonly titleGenerator: DshTitleGenerator
  private readonly turnRetryDelaysMs: readonly number[] | undefined
  private readonly turnRetryBudget: TransientTurnRetryBudget
  private tainted = false

  private child: ChildProcessWithoutNullStreams | null = null
  private tempPatchDir: string | null = null
  private cwd = ''
  private firstUserPrompt: string | undefined
  private useWindowsTreeKill = false
  private stderrTail = ''
  private secretValues: string[] = []
  private turnCounter = 0
  private sessionId: string | undefined
  private mode: ChatMode = 'bypassPermissions'
  private readonly modelState = createDshModelState()
  private commands: ChatCatalogCommand[] = []
  private mcpServers: ChatCatalogMcp[] = []
  private active: DshActiveTurn | null = null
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

  constructor(options: DshAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.sessionInitTimeoutMs = options.sessionInitTimeoutMs ?? DSH_SESSION_INIT_TIMEOUT_MS
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? DSH_INTERRUPT_TIMEOUT_MS
    this.turnRetryDelaysMs = options.turnRetryDelaysMs
    this.turnRetryBudget = new TransientTurnRetryBudget(options.turnRetryBudget)
    this.titleGenerator = new DshTitleGenerator({
      getMainSessionId: () => this.sessionId,
      getCwd: () => this.cwd,
      isActive: () => !this.closed && !this.exitEmitted,
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      emitEvent: event => this.emit(event),
      ...(options.titleFallbackDelayMs !== undefined ? { fallbackDelayMs: options.titleFallbackDelayMs } : {}),
      ...(options.titleGenerateTimeoutMs !== undefined ? { generateTimeoutMs: options.titleGenerateTimeoutMs } : {}),
    })
    this.rpc = new NdjsonRpcTransport(
      {
        onServerRequest: (id, method, params) =>
          this.interactions.handleServerRequest(id, method, params),
        onNotification: (method, params) => handleDshNotification(this.sessionHost(), method, params),
        redact: text => this.redact(text),
      },
      {
        engineLabel: 'dsh',
        defaultTimeoutMs: options.requestTimeoutMs ?? DSH_REQUEST_TIMEOUT_MS,
        jsonRpcVersion: '2.0',
      },
    )
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('dsh adapter already started')
    if (this.closed || this.closing || options.signal.aborted) {
      throw new Error('dsh adapter aborted before start')
    }

    const onAbort = (): void => { void this.close() }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)

    this.cwd = options.cwd
    this.tainted = options.tainted === true
    this.turnRetryBudget.reset()
    this.firstUserPrompt = undefined
    this.titleGenerator.reset()
    if (options.initialTitle !== undefined) this.titleGenerator.markPreNamed(options.initialTitle)
    this.mode = normalizeDshMode(options.mode)
    this.secretValues = collectSecretValues(options.runtime.env, [], {
      proxyUrls: [options.runtime.providerProxyUrl],
    })
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(this.secretValues, options.cwd)
    this.mcpServers = buildAcpMcpCatalog(options.runtime.mcpServers)

    const dshEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.runtime.env,
      ...buildPlanEnv(options.chatId, options.planDir),
    }
    applyProviderProxyEnv(dshEnv, options.runtime)
    stripSocksProxyEnv(dshEnv)
    applyExtraPathDirs(dshEnv, options.runtime.extraPathDirs, this.platform)

    const taskPatch = await prepareDshTaskPromptPatch(options.runtime)
    if (taskPatch !== undefined) this.tempPatchDir = taskPatch.tempDir
    const rawArgs = await buildDshArgs(options.runtime.configDir, taskPatch !== undefined ? [taskPatch.patchPath] : [])
    if (this.closed || this.closing || options.signal.aborted) {
      this.abortCleanup?.(); this.abortCleanup = null
      await this.cleanupTempPatchDir()
      throw new Error('dsh adapter closed before spawn')
    }
    const spec = resolveDshSpawnSpec(options.runtime.binPath, rawArgs, this.platform, dshEnv.ComSpec ?? dshEnv.COMSPEC)
    this.useWindowsTreeKill = spec.useWindowsTreeKill

    const child = spawn(spec.command, spec.args, {
      cwd: options.cwd,
      env: dshEnv,
      stdio: 'pipe',
      windowsHide: true,
      ...(spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
      ...(spec.detached ? { detached: true } : {}),
    })
    this.child = child
    this.rpc.attach(child.stdin)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = appendTail(this.stderrTail, chunk.toString('utf8'), DSH_STDERR_TAIL_CHARS)
    })
    child.stdin.on('error', () => undefined)
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))

    try {
      await initializeDshSession(this.sessionHost(), options)
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  events(): AsyncIterable<AdapterEvent> { return this.queue.iterator() }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('dsh adapter is closed')
    if (this.sessionId === undefined) throw new Error('dsh adapter is not started')
    if (payload.shell !== undefined) throw new Error('dsh adapter does not accept shell input')
    if (payload.delivery === 'next') {
      throw new Error(`dsh adapter does not support delivery ${payload.delivery}`)
    }
    const attachments = payload.attachments ?? []
    const text = buildDshSendText(payload)
    const hasImages = attachments.some(item => item.kind === 'image' && item.mimeType !== undefined)
    if (text.length === 0 && !hasImages) throw new Error('dsh prompt is empty')
    this.interactions.cancelQuestions()
    await this.dispatchSend(payload)
  }

  private async dispatchSend(payload: SendPayload): Promise<void> {
    if (this.active !== null) {
      if (payload.delivery === undefined) throw new Error('dsh adapter already has an active turn')
      if (payload.delivery === 'steer') {
        await this.steerActiveTurn(payload)
        return
      }
      this.pendingQueue.enqueue(payload)
      this.autoDrainPaused = false
      if (payload.delivery === 'interrupt') {
        this.interruptingForSend = true
        this.emitQueue()
        this.cancelActiveTurn()
        return
      }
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

  async queueEdit(req: QueueEditRequest): Promise<void> {
    return editDshQueue(this.sessionHost(), req)
  }

  async setMode(mode: ChatMode): Promise<void> {
    if (!isDshMode(mode)) throw new Error(`mode ${mode} is not supported by dsh`)
    if (mode === this.mode) return
    this.mode = mode
    if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  async setModel(req: SetModelRequest): Promise<void> {
    return setDshModel(this.sessionHost(), req)
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    return this.interactions.answer(nativeRef, decision)
  }

  async catalog(): Promise<AdapterCatalog> { return this.catalogSnapshot() }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (req.op !== 'status') throw new Error(`dsh adapter does not support mcp op ${req.op}`)
    return this.mcpServers.map(item => ({ ...item }))
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closed = true
    this.closing = true
    this.clearInterruptTimer()
    this.active?.retryAbort?.abort()
    this.titleGenerator.cancel()
    this.abortCleanup?.()
    this.abortCleanup = null
    const child = this.child
    this.closePromise = (async () => {
      if (child !== null && !this.exitEmitted) {
        if (this.useWindowsTreeKill && child.pid !== undefined) {
          try { child.stdin.end() } catch { /* ignore */ }
          if (!(await waitForExit(child, DSH_CLOSE_GRACE_MS))) {
            await terminateWindowsProcessTree(child.pid)
            await waitForExit(child, DSH_SIGTERM_GRACE_MS)
          }
        } else {
          await terminateChildProcess(child, {
            waitForExit: ms => (this.exitEmitted ? Promise.resolve(true) : waitForExit(child, ms)),
            graceMs: DSH_CLOSE_GRACE_MS,
            sigtermMs: DSH_SIGTERM_GRACE_MS,
          })
        }
      } else if (child !== null) {
        await cleanupExitedProcessGroup(child)
      }
      this.emitExit(child?.exitCode ?? null)
      await this.cleanupTempPatchDir()
    })()
    return this.closePromise
  }

  private async cleanupTempPatchDir(): Promise<void> {
    const dir = this.tempPatchDir; this.tempPatchDir = null
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }

  private cancelActiveTurn(): void {
    if (this.sessionId === undefined || this.active === null) return
    this.interactions.cancelPermissions()
    if (this.active.retryAbort !== undefined) {
      this.active.retryAbort.abort()
      delete this.active.retryAbort
      this.finishTurn(this.active, this.active.promptGen, { stopReason: 'cancelled' }, undefined)
      return
    }
    if (!this.rpc.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })) {
      throw new Error('dsh session/cancel 写入失败')
    }
    this.armInterruptTimer(this.active, this.active.promptGen)
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer === null) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = null
  }

  private armInterruptTimer(turn: DshActiveTurn, promptGen: number): void {
    this.clearInterruptTimer()
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null
      if (this.closed || this.exitEmitted || this.active !== turn || turn.promptGen !== promptGen) return
      this.interruptingForSend = false
      this.autoDrainPaused = true
      this.finishTurn(turn, promptGen, { stopReason: 'cancelled' }, undefined)
      void this.close()
    }, this.interruptTimeoutMs)
    this.interruptTimer.unref?.()
  }

  private finishTurn(turn: DshActiveTurn, promptGen: number, result: unknown, error: Error | undefined): void {
    if (this.active === turn && promptGen === turn.promptGen) this.clearInterruptTimer()
    finishDshTurn(this.sessionHost(), turn, promptGen, result, error)
  }

  private async startTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('dsh adapter is closed')
    if (this.sessionId === undefined) throw new Error('dsh adapter is not started')
    if (this.active !== null) throw new Error('dsh adapter already has an active turn')
    const prompt = await buildDshPromptBlocks(payload)
    if (this.closed) throw new Error('dsh adapter is closed')
    if (this.active !== null) throw new Error('dsh adapter already has an active turn')
    if (this.firstUserPrompt === undefined) {
      const sendText = buildDshSendText(payload).trim()
      if (sendText.length > 0) this.firstUserPrompt = sendText
    }
    const turnId = `turn-${++this.turnCounter}`
    const turn: DshActiveTurn = {
      turnId, text: '', promptBlocks: prompt, hasToolActivity: false, promptGen: 1, autoRetryCount: 0,
    }
    this.active = turn
    let finished: Promise<unknown>
    try {
      ;({ result: finished } = await this.rpc.requestDelivered(
        'session/prompt',
        { sessionId: this.sessionId, prompt },
        { running: !this.closed && !this.exitEmitted },
      ))
    } catch (error) {
      if (this.active === turn) this.active = null
      throw error
    }
    if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
      this.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    this.emit({ type: 'turn_started', turnId })
    finished.then(
      result => this.finishTurn(turn, 1, result, undefined),
      (error: Error) => this.finishTurn(turn, 1, undefined, error),
    )
  }

  private async continueActiveTurn(turn: DshActiveTurn, promptGen: number, prompt: unknown[]): Promise<void> {
    if (this.closed || this.exitEmitted || this.sessionId === undefined) throw new Error('dsh adapter is closed')
    if (this.active !== turn || turn.promptGen !== promptGen) return
    const { result: finished } = await this.rpc.requestDelivered(
      'session/prompt',
      { sessionId: this.sessionId, prompt },
      { running: !this.closed && !this.exitEmitted },
    )
    finished.then(
      result => this.finishTurn(turn, promptGen, result, undefined),
      (error: Error) => this.finishTurn(turn, promptGen, undefined, error),
    )
  }

  private async steerActiveTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('dsh adapter is closed')
    if (this.sessionId === undefined) throw new Error('dsh adapter is not started')
    const prompt = await buildDshPromptBlocks(payload)
    if (this.closed) throw new Error('dsh adapter is closed')
    if (this.active === null) {
      this.autoDrainPaused = false
      await this.startTurn(payload)
      return
    }
    const turn = this.active
    this.clearInterruptTimer()
    if (turn.retryAbort !== undefined) {
      turn.retryAbort.abort()
      delete turn.retryAbort
    }
    const prevGen = turn.promptGen
    const nextGen = prevGen + 1
    const steerWindow: NonNullable<DshActiveTurn['steerWindow']> = { prevGen }
    turn.promptGen = nextGen
    turn.promptBlocks = prompt
    turn.steerWindow = steerWindow
    let finished: Promise<unknown>
    try {
      ;({ result: finished } = await this.rpc.requestDelivered(
        'session/prompt',
        { sessionId: this.sessionId, prompt },
        { running: !this.closed && !this.exitEmitted },
      ))
    } catch (error) {
      if (this.active === turn && turn.promptGen === nextGen) {
        const deferred = turn.steerWindow === steerWindow ? steerWindow.outcome : undefined
        turn.promptGen = prevGen
        if (turn.steerWindow === steerWindow) delete turn.steerWindow
        if (deferred !== undefined) this.finishTurn(turn, prevGen, deferred.result, deferred.error)
      }
      throw error
    }
    if (turn.steerWindow === steerWindow) {
      delete turn.steerWindow
      if (steerWindow.outcome !== undefined) emitDshResultUsage(this.sessionHost(), steerWindow.outcome.result)
    }
    this.autoDrainPaused = false
    this.interruptingForSend = false
    this.flushReasoning()
    if (turn.text.length > 0) {
      this.emit({ type: 'assistant_message', text: turn.text })
      turn.text = ''
      turn.hasEmittedAssistantMessage = true
    }
    if (payload.clientMessageId !== undefined) {
      this.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    finished.then(
      result => this.finishTurn(turn, nextGen, result, undefined),
      (error: Error) => this.finishTurn(turn, nextGen, undefined, error),
    )
  }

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
        this.emit({
          type: 'error',
          kind: 'engine',
          message: this.redact(`排队消息发送失败：${(error as Error).message}`),
        })
      }
      return
    }
    this.pendingQueue.remove(next)
    this.emitQueue()
  }

  private catalogSnapshot(): AdapterCatalog {
    return buildDshCatalogSnapshot({
      commands: this.commands,
      models: this.modelState.models,
      mcpServers: this.mcpServers,
      currentModel: this.modelState.currentModel,
      mode: this.mode,
    })
  }

  private updateCurrentModel(model: string, publish = true): void {
    if (model === this.modelState.currentModel) return
    this.modelState.currentModel = model
    if (!this.modelState.models.some(entry => entry.id === model) && this.modelState.models.length < 256) {
      this.modelState.models.push({ id: model })
    }
    if (publish && this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  private emitQueue(): void { this.queue.push({ type: 'queue', items: this.pendingQueue.toProtocolItems() }) }

  private emitTodo(items: ReturnType<typeof parseAcpPlanEntries>): void {
    const sig = JSON.stringify(items)
    if (sig === this.lastTodoSig) return
    this.lastTodoSig = sig
    this.emit({ type: 'todo', items })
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

  private readonly redactionGuard = createRedactedEventEmitter(e => this.queue.push(e), t => this.redact(t))

  private emit(event: AdapterEvent): void {
    this.redactionGuard.emit(event)
  }

  private request(method: string, params: unknown, timeoutMs?: number): Promise<unknown> {
    return this.rpc.request(method, params, {
      running: !this.closed && !this.exitEmitted,
      ...(timeoutMs !== undefined ? { timeoutMs } : {}),
    })
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`dsh 引擎进程错误：${error.message}`)
    this.rpc.rejectAll(new Error(message))
    if (!this.exitEmitted) this.emit({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    if (this.child !== null) void cleanupExitedProcessGroup(this.child)
    this.rpc.flushStdout()
    this.emitExit(code)
  }

  private emitExit(code: number | null): void {
    if (this.exitEmitted) return
    this.exitEmitted = true
    this.clearInterruptTimer()
    this.active?.retryAbort?.abort()
    this.titleGenerator.cancel()
    this.rpc.markClosed()
    const detail = this.spawnError !== null ? this.spawnError.message : this.stderrTail.trim()
    const tail = detail.slice(-2000)
    const rejectLabel = code === null ? 'unknown' : String(code)
    const rejectMessage = this.redact(
      `dsh engine exited (code ${rejectLabel})${tail.length > 0 ? `: ${tail}` : ''}`,
    )
    this.rpc.rejectAll(new Error(rejectMessage))
    this.interactions.clear()
    this.interruptingForSend = false
    this.flushReasoning()
    failRunningDshTools(this.sessionHost())
    if (this.pendingQueue.clear()) this.emitQueue()
    if (!this.closing && (code === null || code !== 0)) {
      const suffix = tail.length > 0 ? `：${tail}` : ''
      const label = code === null ? '未知' : String(code)
      this.emit({
        type: 'error',
        kind: 'engine',
        message: `dsh 引擎异常退出（code ${label}）${suffix}`,
      })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
  }

  private sessionHost(): DshSessionHost {
    return {
      tools: this.tools,
      interactions: this.interactions,
      pendingQueue: this.pendingQueue,
      titleGenerator: this.titleGenerator,
      modelState: this.modelState,
      sessionInitTimeoutMs: this.sessionInitTimeoutMs,
      getSessionId: () => this.sessionId,
      setSessionId: id => { this.sessionId = id },
      getFirstUserPrompt: () => this.firstUserPrompt,
      updateCurrentModel: (model, publish) => this.updateCurrentModel(model, publish),
      getCommands: () => this.commands,
      setCommands: commands => { this.commands = commands },
      isReady: () => this.ready,
      setReady: ready => { this.ready = ready },
      isClosed: () => this.closed,
      isExitEmitted: () => this.exitEmitted,
      isTainted: () => this.tainted,
      consumeTurnRetryBudget: () => this.turnRetryBudget.consume(),
      getActiveTurn: () => this.active,
      setActiveTurn: turn => { this.active = turn },
      getAutoDrainPaused: () => this.autoDrainPaused,
      setAutoDrainPaused: paused => { this.autoDrainPaused = paused },
      getInterruptingForSend: () => this.interruptingForSend,
      setInterruptingForSend: value => { this.interruptingForSend = value },
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      getTurnRetryDelaysMs: () => this.turnRetryDelaysMs,
      startTurn: payload => this.startTurn(payload),
      continueActiveTurn: (turn, promptGen, prompt) => this.continueActiveTurn(turn, promptGen, prompt),
      steerActiveTurn: payload => this.steerActiveTurn(payload),
      drainNextQueued: () => this.drainNextQueued(),
      catalogSnapshot: () => this.catalogSnapshot(),
      pushReasoningDelta: text => {
        if (this.activeReasoning === null) {
          this.activeReasoning = { blockId: `think-${++this.reasoningCounter}`, startedAt: Date.now() }
        }
        this.emit({ type: 'reasoning_delta', text, blockId: this.activeReasoning.blockId })
      },
      flushReasoning: () => this.flushReasoning(),
      emitTodo: items => this.emitTodo(items),
      emitQueue: () => this.emitQueue(),
      emitCatalog: () => { this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() }) },
      emitEvent: event => this.emit(event),
      redact: text => this.redact(text),
      redactDetail: detail => redactToolDetail(detail, text => this.redact(text)),
    }
  }

  private redact(text: string): string { return redactSecrets(text, this.secretValues) }
}

export function createDshAdapter(options?: DshAdapterOptions): EngineAdapter {
  return new DshEngineAdapter(options)
}
