import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'

import type { ChatApprovalDecision, ChatCatalogCommand, ChatCatalogMcp, ChatEngine, ChatMode } from '@starhive/protocol'
import { applyProviderProxyEnv } from '../../shared/providerProxy.js'
import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterCatalog, AdapterEvent, AdapterQuestionAnswer, EngineAdapter,
  EngineStartOptions, QueueEditRequest, SendPayload, SetModelRequest,
} from '../contracts.js'
import { buildPlanEnv } from '../shared/planEnv.js'
import { buildAgyMcpCatalog } from './agy/helpers.js'
import { resolveDshSpawnSpec, terminateWindowsProcessTree } from './dsh/helpers.js'
import {
  answerOmoApproval, answerOmoQuestion, failRunningOmoTools, handleOmoRpcEvent,
  initializeOmoSession, type OmoEventHost,
} from './omo/events.js'
import {
  OMO_CLOSE_GRACE_MS, OMO_INTERRUPT_TIMEOUT_MS, OMO_QUEUE_PREVIEW_LIMIT, OMO_REQUEST_TIMEOUT_MS,
  OMO_SESSION_INIT_TIMEOUT_MS, OMO_SIGTERM_GRACE_MS, OMO_STDERR_TAIL_CHARS, OmoRpcClient,
  buildOmoCatalogSnapshot, buildOmoImages, buildOmoLaunchArgs, buildOmoSendText, createOmoModelState,
  fileExistsNonEmpty, isOmoMode, normalizeOmoMode, resolveOmoModelRef, type OmoActiveTurn, type OmoToolState,
} from './omo/protocol.js'
import { classifyAdapterError } from './shared/errors.js'
import { AdapterPendingQueue } from './shared/pendingQueue.js'
import { appendTail, cleanupExitedProcessGroup, terminateChildProcess, waitForExit } from './shared/process.js'
import { applyExtraPathDirs, collectSecretValues, createRedactedEventEmitter, redactSecrets, redactToolDetail } from './shared/redactor.js'

export interface OmoAdapterOptions {
  requestTimeoutMs?: number
  sessionInitTimeoutMs?: number
  interruptTimeoutMs?: number
  platform?: NodeJS.Platform
}

class OmoEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'omo'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc: OmoRpcClient
  private readonly sessionInitTimeoutMs: number
  private readonly interruptTimeoutMs: number
  private readonly platform: NodeJS.Platform
  private readonly pendingQueue = new AdapterPendingQueue({
    engineLabel: 'omo',
    previewLimit: OMO_QUEUE_PREVIEW_LIMIT,
  })
  private readonly tools = new Map<string, OmoToolState>()
  private readonly pendingUiRequests = new Map<string, { method: string; options?: string[] }>()
  private readonly modelState = createOmoModelState()

  private child: ChildProcessWithoutNullStreams | null = null
  private useWindowsTreeKill = false
  private stderrTail = ''
  private secretValues: string[] = []
  private sessionId: string | undefined
  private sessionFile: string | undefined
  private mode: ChatMode = 'full-access'
  private commands: ChatCatalogCommand[] = []
  private mcpServers: ChatCatalogMcp[] = []
  private turnCounter = 0
  private active: OmoActiveTurn | null = null
  private interruptTimer: NodeJS.Timeout | null = null
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private interruptingForSend = false
  private autoDrainPaused = false
  private ready = false
  private closing = false
  private closed = false
  private closePromise: Promise<void> | null = null
  private exitEmitted = false
  private spawnError: Error | null = null
  private abortCleanup: (() => void) | null = null

  private readonly redactionGuard = createRedactedEventEmitter(
    event => this.queue.push(event),
    text => this.redact(text),
  )

  constructor(options: OmoAdapterOptions = {}) {
    this.platform = options.platform ?? process.platform
    this.sessionInitTimeoutMs = options.sessionInitTimeoutMs ?? OMO_SESSION_INIT_TIMEOUT_MS
    this.interruptTimeoutMs = options.interruptTimeoutMs ?? OMO_INTERRUPT_TIMEOUT_MS
    this.rpc = new OmoRpcClient(
      event => handleOmoRpcEvent(this.eventHost(), event),
      options.requestTimeoutMs ?? OMO_REQUEST_TIMEOUT_MS,
    )
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('omo adapter already started')
    if (this.closed || this.closing || options.signal.aborted) {
      throw new Error('omo adapter aborted before start')
    }

    const onAbort = (): void => {
      void this.close()
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)

    this.mode = normalizeOmoMode(options.mode)
    this.secretValues = collectSecretValues(options.runtime.env, [], {
      proxyUrls: [options.runtime.providerProxyUrl],
    })
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(this.secretValues, options.cwd)
    this.mcpServers = buildAgyMcpCatalog(options.runtime.mcpServers)

    let resumeFile: string | undefined
    if (options.resumeId !== undefined && options.resumeId.length > 0) {
      if (await fileExistsNonEmpty(options.resumeId)) {
        resumeFile = options.resumeId
      } else {
        this.emit({
          type: 'notice',
          level: 'warn',
          code: 'omo_resume_missing',
          message: '原 OmO 会话文件不存在，已自动新建会话',
        })
      }
    }

    const sessionDir =
      options.planDir !== undefined && options.planDir.length > 0
        ? join(options.planDir, '..', 'omo-sessions')
        : undefined
    if (sessionDir !== undefined && resumeFile === undefined) {
      await mkdir(sessionDir, { recursive: true, mode: 0o700 }).catch(() => undefined)
    }

    const { args, hasModelsJson } = await buildOmoLaunchArgs({
      configDir: options.runtime.configDir,
      ...(sessionDir !== undefined ? { sessionDir } : {}),
      ...(resumeFile !== undefined ? { resumeFile } : {}),
    })

    if (this.closed || this.closing || options.signal.aborted) {
      this.abortCleanup?.()
      this.abortCleanup = null
      throw new Error('omo adapter closed before spawn')
    }

    const omoEnv: NodeJS.ProcessEnv = {
      ...process.env,
      ...options.runtime.env,
      ...buildPlanEnv(options.chatId, options.planDir),
    }
    if (hasModelsJson && options.runtime.configDir.length > 0) {
      omoEnv.PI_CODING_AGENT_DIR = options.runtime.configDir
    }
    applyProviderProxyEnv(omoEnv, options.runtime)
    applyExtraPathDirs(omoEnv, options.runtime.extraPathDirs, this.platform)

    const spec = resolveDshSpawnSpec(
      options.runtime.binPath,
      args,
      this.platform,
      omoEnv.ComSpec ?? omoEnv.COMSPEC,
    )
    this.useWindowsTreeKill = spec.useWindowsTreeKill

    const child = spawn(spec.command, spec.args, {
      cwd: options.cwd,
      env: omoEnv,
      stdio: 'pipe',
      windowsHide: true,
      ...(spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
      ...(spec.detached ? { detached: true } : {}),
    })
    this.child = child
    this.rpc.attach(child.stdin)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => {
      this.stderrTail = appendTail(this.stderrTail, chunk.toString('utf8'), OMO_STDERR_TAIL_CHARS)
    })
    child.stdin.on('error', () => undefined)
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))

    try {
      await initializeOmoSession(
        {
          modelState: this.modelState,
          sessionInitTimeoutMs: this.sessionInitTimeoutMs,
          getMode: () => this.mode,
          setSession: (id, file) => {
            this.sessionId = id
            this.sessionFile = file
          },
          setCommands: cmds => {
            this.commands = cmds
          },
          setReady: () => {
            this.ready = true
          },
          request: (type, params, timeoutMs) => this.rpc.request(type, params, timeoutMs),
          emit: event => this.emit(event),
          emitCatalog: () => {
            this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
          },
          redact: text => this.redact(text),
        },
        options,
      )
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('omo adapter is closed')
    if (this.sessionId === undefined) throw new Error('omo adapter is not started')
    if (payload.shell !== undefined) throw new Error('omo adapter does not accept shell input')
    if (payload.delivery === 'next') {
      throw new Error(`omo adapter does not support delivery ${payload.delivery}`)
    }
    const text = buildOmoSendText(payload)
    const images = await buildOmoImages(payload)
    if (text.length === 0 && images.length === 0) throw new Error('omo prompt is empty')
    await this.dispatchSend(payload)
  }

  private async dispatchSend(payload: SendPayload): Promise<void> {
    if (this.active !== null) {
      if (payload.delivery === undefined) throw new Error('omo adapter already has an active turn')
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

  private async startTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('omo adapter is closed')
    if (this.active !== null) throw new Error('omo adapter already has an active turn')
    const message = buildOmoSendText(payload)
    const images = await buildOmoImages(payload)
    if (this.closed) throw new Error('omo adapter is closed')
    if (this.active !== null) throw new Error('omo adapter already has an active turn')
    const turnId = `turn-${++this.turnCounter}`
    const turn: OmoActiveTurn = {
      turnId,
      text: '',
      abortedByUser: false,
      ...(payload.delivery !== undefined && payload.clientMessageId !== undefined
        ? { pendingDeliveredClientMessageId: payload.clientMessageId }
        : {}),
    }
    this.active = turn

    try {
      await this.rpc.request('prompt', {
        message,
        ...(images.length > 0 ? { images } : {}),
      })
    } catch (error) {
      if (this.active === turn) {
        if (turn.startedEmitted === true) {
          turn.errorMessage = error instanceof Error ? error.message : String(error)
          this.finishActiveTurn('failed')
        } else {
          this.active = null
        }
      }
      throw error
    }

    if (!this.closed && !this.exitEmitted && this.active === turn) {
      this.ensureTurnStarted(turn)
    }
  }

  private async steerActiveTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('omo adapter is closed')
    const message = buildOmoSendText(payload)
    const images = await buildOmoImages(payload)
    if (this.closed) throw new Error('omo adapter is closed')
    if (this.active === null) {
      this.autoDrainPaused = false
      await this.startTurn(payload)
      return
    }
    await this.rpc.request('steer', { message, ...(images.length > 0 ? { images } : {}) })
    this.autoDrainPaused = false
    this.interruptingForSend = false
    if (payload.clientMessageId !== undefined) {
      this.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
  }

  private ensureTurnStarted(turn: OmoActiveTurn | null = this.active): void {
    if (turn === null || turn.startedEmitted === true || this.exitEmitted) return
    turn.startedEmitted = true
    if (turn.pendingDeliveredClientMessageId !== undefined) {
      const clientMessageId = turn.pendingDeliveredClientMessageId
      delete turn.pendingDeliveredClientMessageId
      this.emit({ type: 'user_message_delivered', clientMessageId })
    }
    this.emit({ type: 'turn_started', turnId: turn.turnId })
  }

  async interrupt(): Promise<void> {
    this.interruptingForSend = false
    if (!this.pendingQueue.isEmpty()) this.autoDrainPaused = true
    if (this.active === null) return
    this.cancelActiveTurn()
  }

  private cancelActiveTurn(): void {
    const turn = this.active
    if (turn === null) return
    turn.abortedByUser = true
    void this.rpc.request('abort', {}).catch(() => undefined)
    this.clearInterruptTimer()
    this.interruptTimer = setTimeout(() => {
      this.interruptTimer = null
      if (this.closed || this.exitEmitted || this.active !== turn) return
      this.finishActiveTurn('interrupted')
      void this.close()
    }, this.interruptTimeoutMs)
    this.interruptTimer.unref?.()
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer === null) return
    clearTimeout(this.interruptTimer)
    this.interruptTimer = null
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.closed) throw new Error('omo adapter is closed')
    if (req.op === 'cancel') {
      this.pendingQueue.cancel(req.clientMessageId)
      if (!this.pendingQueue.hasInterrupt()) this.interruptingForSend = false
      this.emitQueue()
      return
    }
    if (req.op === 'replace') {
      this.pendingQueue.replace(req.clientMessageId, req.text ?? '')
      this.emitQueue()
      return
    }
    if (req.op === 'steer') {
      const { item } = this.pendingQueue.requireQueued(req.clientMessageId)
      this.pendingQueue.markSending(item)
      this.emitQueue()
      const steerPayload: SendPayload = {
        ...item.payload,
        clientMessageId: item.clientMessageId,
        delivery: 'steer',
      }
      try {
        if (this.active !== null) await this.steerActiveTurn(steerPayload)
        else await this.startTurn(steerPayload)
      } catch (error) {
        if (!this.closed && !this.exitEmitted && this.pendingQueue.restoreQueued(item)) {
          this.emitQueue()
        }
        throw error
      }
      this.pendingQueue.remove(item)
      if (!this.pendingQueue.hasInterrupt()) this.interruptingForSend = false
      this.emitQueue()
      return
    }
    throw new Error(`omo adapter does not support queueEdit ${req.op}`)
  }

  async setMode(mode: ChatMode): Promise<void> {
    if (!isOmoMode(mode)) throw new Error(`mode ${mode} is not supported by omo`)
    if (mode === this.mode) return
    await this.rpc.request('set_permission_preset', { permissionPreset: mode })
    this.mode = mode
    if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  async setModel(req: SetModelRequest): Promise<void> {
    const ref = resolveOmoModelRef(this.modelState, req.model)
    if (ref === undefined) throw new Error(`omo model ${req.model} not found`)
    await this.rpc.request('set_model', { provider: ref.provider, modelId: ref.modelId })
    this.modelState.currentModel = ref.modelId
    if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    answerOmoApproval(this.uiAnswerHost(), nativeRef, decision)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    answerOmoQuestion(this.uiAnswerHost(), nativeRef, response)
  }

  private uiAnswerHost() {
    return {
      pendingUiRequests: this.pendingUiRequests,
      writeRaw: (payload: Record<string, unknown>) => this.rpc.writeRaw(payload),
      isActive: () => !this.closed && !this.exitEmitted,
    }
  }

  async catalog(): Promise<AdapterCatalog> {
    return this.catalogSnapshot()
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (req.op !== 'status') throw new Error(`omo adapter does not support mcp op ${req.op}`)
    return this.mcpServers.map(item => ({ ...item }))
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closed = true
    this.closing = true
    this.clearInterruptTimer()
    this.abortCleanup?.()
    this.abortCleanup = null
    const child = this.child
    this.closePromise = (async () => {
      if (child !== null && !this.exitEmitted) {
        if (this.useWindowsTreeKill && child.pid !== undefined) {
          try {
            child.stdin.end()
          } catch {
            // ignore
          }
          if (!(await waitForExit(child, OMO_CLOSE_GRACE_MS))) {
            await terminateWindowsProcessTree(child.pid)
            await waitForExit(child, OMO_SIGTERM_GRACE_MS)
          }
        } else {
          await terminateChildProcess(child, {
            waitForExit: ms => (this.exitEmitted ? Promise.resolve(true) : waitForExit(child, ms)),
            graceMs: OMO_CLOSE_GRACE_MS,
            sigtermMs: OMO_SIGTERM_GRACE_MS,
          })
        }
      } else if (child !== null) {
        await cleanupExitedProcessGroup(child)
      }
      this.emitExit(child?.exitCode ?? null)
    })()
    return this.closePromise
  }

  private finishActiveTurn(state: 'completed' | 'interrupted' | 'failed'): void {
    const turn = this.active
    if (turn === null) return
    this.ensureTurnStarted(turn)
    this.clearInterruptTimer()
    this.active = null
    this.flushReasoning()

    if (turn.text.length > 0) this.emit({ type: 'assistant_message', text: turn.text })
    if (state === 'failed' && turn.errorMessage !== undefined) {
      this.emit({
        type: 'error',
        kind: classifyAdapterError(turn.errorMessage),
        message: this.redact(turn.errorMessage),
      })
    }
    this.emit({
      type: 'turn_finished',
      turnId: turn.turnId,
      state,
      ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
    })

    if (this.closed || this.exitEmitted || this.pendingQueue.isEmpty()) {
      this.interruptingForSend = false
      return
    }
    if (state === 'completed' && !this.autoDrainPaused) {
      this.interruptingForSend = false
      void this.drainNextQueued()
      return
    }
    if (state === 'interrupted' && this.interruptingForSend) {
      this.interruptingForSend = false
      if (this.pendingQueue.peek()?.delivery === 'interrupt') void this.drainNextQueued()
      return
    }
    if (state === 'failed') {
      this.interruptingForSend = false
      this.autoDrainPaused = true
    }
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

  private catalogSnapshot(): AdapterCatalog {
    return buildOmoCatalogSnapshot({
      commands: this.commands,
      models: this.modelState.models,
      mcpServers: this.mcpServers,
      currentModel: this.modelState.currentModel,
      mode: this.mode,
    })
  }

  private emitQueue(): void {
    this.queue.push({ type: 'queue', items: this.pendingQueue.toProtocolItems() })
  }

  private emit(event: AdapterEvent): void {
    this.redactionGuard.emit(event)
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`omo 引擎进程错误：${error.message}`)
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
    this.rpc.markClosed()
    const detail = this.spawnError !== null ? this.spawnError.message : this.stderrTail.trim()
    const tail = detail.slice(-2000)
    const rejectLabel = code === null ? 'unknown' : String(code)
    this.rpc.rejectAll(
      new Error(
        this.redact(`omo engine exited (code ${rejectLabel})${tail.length > 0 ? `: ${tail}` : ''}`),
      ),
    )
    this.pendingUiRequests.clear()
    this.interruptingForSend = false
    this.flushReasoning()
    failRunningOmoTools(this.eventHost())
    if (this.pendingQueue.clear()) this.emitQueue()
    if (!this.closing && (code === null || code !== 0)) {
      const suffix = tail.length > 0 ? `：${tail}` : ''
      const label = code === null ? '未知' : String(code)
      this.emit({
        type: 'error',
        kind: 'engine',
        message: `omo 引擎异常退出（code ${label}）${suffix}`,
      })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
  }

  private eventHost(): OmoEventHost {
    return {
      tools: this.tools,
      pendingUiRequests: this.pendingUiRequests,
      getMode: () => this.mode,
      getSessionId: () => this.sessionId,
      getCurrentModel: () => this.modelState.currentModel,
      getActiveTurn: () => this.active,
      ensureTurnStarted: () => this.ensureTurnStarted(),
      pushReasoningDelta: text => {
        if (this.activeReasoning === null) {
          this.activeReasoning = {
            blockId: `think-${++this.reasoningCounter}`,
            startedAt: Date.now(),
          }
        }
        this.emit({ type: 'reasoning_delta', text, blockId: this.activeReasoning.blockId })
      },
      flushReasoning: () => this.flushReasoning(),
      finishActiveTurn: state => this.finishActiveTurn(state),
      isInterruptingForSend: () => this.interruptingForSend,
      writeRaw: payload => this.rpc.writeRaw(payload),
      emit: event => this.emit(event),
      redact: text => this.redact(text),
      redactDetail: detail => redactToolDetail(detail, text => this.redact(text)),
    }
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secretValues)
  }
}

export function createOmoAdapter(options?: OmoAdapterOptions): EngineAdapter {
  return new OmoEngineAdapter(options)
}
