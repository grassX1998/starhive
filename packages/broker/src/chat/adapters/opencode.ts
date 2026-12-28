import type { ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatMode,
  ChatRevertState,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  EngineAdapter,
  EngineRuntime,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { OpencodeEventRouter } from './opencode/events.js'
import {
  findFreePort,
  lookupOpencodeModelLimit,
  type OpencodeModelRef,
} from './opencode/helpers.js'
import { OpencodeHttpClient } from './opencode/httpClient.js'
import { OpencodeInteractionManager } from './opencode/interactions.js'
import {
  appendOpencodeStderrTail,
  detectOpencodePrimaryAgents,
  loadOpencodeModelLimits,
  refreshOpencodeSessionState,
  removeOpencodeTempDir,
  resolveOpencodeSession,
  spawnOpencodeServer,
  terminateOpencodeChild,
  waitOpencodeReady,
  type OpencodeLifecycleHost,
} from './opencode/sessionLifecycle.js'
import { OpencodeSessionOps } from './opencode/sessionOps.js'
import { OpencodeShellPoller } from './opencode/shellPoller.js'
import { OpencodeSseController } from './opencode/sseReconcile.js'
import {
  postOpencodePrompt,
  sendOpencodeMessage,
  setOpencodeMode,
  setOpencodeModel,
  type OpencodeTurnControlHost,
} from './opencode/turnControl.js'
import { CATALOG_REFRESH_DEBOUNCE_MS, describe, type ActiveTurn } from './opencode/types.js'
import { collectSecretValues, createRedactedEventEmitter } from './shared/redactor.js'

export { OpencodeStartError } from './opencode/types.js'

/** OpenCode 2.2.x 引擎适配器。 */
class OpencodeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'opencode'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly http = new OpencodeHttpClient()
  private readonly shellPoller: OpencodeShellPoller
  private readonly interactions: OpencodeInteractionManager
  private readonly sessionOps: OpencodeSessionOps
  private readonly sse: OpencodeSseController
  private readonly eventRouter: OpencodeEventRouter
  private readonly lifecycleHost: OpencodeLifecycleHost
  private readonly modelLimits = new Map<string, number>()
  private idleWaiters: Array<() => void> = []

  private runtime: EngineRuntime | null = null
  private cwd = ''
  private mode: ChatMode = 'build'
  private sessionId: string | null = null
  private activeTurn: ActiveTurn | null = null
  private turnCounter = 0
  private serverPassword = ''
  private tempDir: string | null = null
  private familyDir: string | null = null
  private child: ChildProcess | null = null
  private childExited = false
  private spawnError: Error | null = null
  private exitedEmitted = false
  private closing = false
  private closePromise: Promise<void> | null = null
  private networkErrorEmitted = false
  private stderrTail = ''
  private signal: AbortSignal | null = null
  private readonly abortListener: () => void

  private currentModel: OpencodeModelRef | null = null
  private currentAgent: string | null = null
  private hasOrchestrator = false
  private pendingAgent: string | null = null
  private lastModelSignature: string | null = null
  private lastEmittedTitle: string | null = null
  private legacyPlaceholderTitle = false
  private catalogTimer: NodeJS.Timeout | null = null
  private catalogBusy = false
  private catalogDirty = false
  private readonly redactionGuard = createRedactedEventEmitter(e => this.queue.push(e), t => this.http.redactText(t))

  constructor() {
    this.abortListener = () => void this.close()
    const emit = (event: AdapterEvent): void => this.redactionGuard.emit(event)
    const setCurrentAgent = (agent: string): void => {
      this.currentAgent = agent
    }
    this.shellPoller = new OpencodeShellPoller({
      http: this.http,
      isClosing: () => this.closing,
      emit,
    })
    this.interactions = new OpencodeInteractionManager({
      http: this.http,
      isClosing: () => this.closing,
      getSessionId: () => this.sessionId,
      getActiveTurn: () => this.activeTurn,
      beginTurn: () => this.beginTurn(),
      postPrompt: (sessionId, payload, delivery) =>
        postOpencodePrompt(this.http, sessionId, payload, delivery),
      syncLatestUserAnchor: (sessionId, clientMessageId) =>
        this.sse.syncLatestUserAnchor(sessionId, clientMessageId),
      emitDiffs: files => this.eventRouter.emitDiffs(files),
      emit,
    })
    this.sessionOps = new OpencodeSessionOps({
      http: this.http,
      isClosing: () => this.closing,
      getSessionId: () => this.sessionId,
      getCwd: () => this.cwd,
      getMode: () => this.mode,
      getCurrentModel: () => this.currentModel,
      getCurrentAgent: () => this.currentAgent,
      getPendingAgent: () => this.pendingAgent,
      getRuntimeModel: () => this.runtime?.model,
      noteCurrentModel: (model, shouldEmit) => this.noteCurrentModel(model, shouldEmit),
      setCurrentAgent,
      scheduleCatalogRefresh: () => this.scheduleCatalogRefresh(),
      emit,
    })
    this.eventRouter = new OpencodeEventRouter({
      http: this.http,
      shellPoller: this.shellPoller,
      interactions: this.interactions,
      getSessionId: () => this.sessionId,
      getActiveTurn: () => this.activeTurn,
      beginTurn: () => this.beginTurn(),
      finishTurn: (state, reason) => this.finishTurn(state, reason),
      getCurrentModel: () => this.currentModel,
      getCurrentAgent: () => this.currentAgent,
      getPendingAgent: () => this.pendingAgent,
      setCurrentAgent,
      noteCurrentModel: (model, shouldEmit) => this.noteCurrentModel(model, shouldEmit),
      noteSessionTitle: title => this.noteSessionTitle(title),
      modelLimitFor: model => lookupOpencodeModelLimit(this.modelLimits, model),
      scheduleCatalogRefresh: () => this.scheduleCatalogRefresh(),
      loadModelLimits: () => loadOpencodeModelLimits(this.lifecycleHost),
      onBackgroundSubagentsChanged: () => this.sse.syncBackgroundChildReconcileTimer(),
      emit,
    })
    this.sse = new OpencodeSseController({
      http: this.http,
      interactions: this.interactions,
      isClosing: () => this.closing,
      isChildExited: () => this.childExited,
      getSessionId: () => this.sessionId,
      getActiveTurn: () => this.activeTurn,
      finishTurn: state => this.finishTurn(state),
      failNetwork: message => this.failNetwork(message),
      onEvent: raw => this.eventRouter.handleEvent(raw),
      noteSessionTitle: title => this.noteSessionTitle(title),
      getActiveBackgroundChildIds: () => this.eventRouter.activeBackgroundSubagentChildIds(),
      discoverRunningChildren: raw => this.eventRouter.discoverRunningChildren(raw),
      reconcileBackgroundChild: (childSessionId, state, lastText) =>
        this.eventRouter.reconcileBackgroundChild(childSessionId, state, lastText),
      emit,
    })
    this.lifecycleHost = {
      http: this.http,
      getRuntime: () => this.runtime,
      getCwd: () => this.cwd,
      getMode: () => this.mode,
      getSessionId: () => this.sessionId,
      getTempDir: () => this.tempDir,
      clearTempDir: () => {
        this.tempDir = null
      },
      getFamilyDir: () => this.familyDir,
      getServerPassword: () => this.serverPassword,
      isClosing: () => this.closing,
      isChildExited: () => this.childExited,
      setChild: child => {
        this.child = child
      },
      getChild: () => this.child,
      onChildSpawnError: error => {
        this.spawnError = error
        this.childExited = true
        this.failNetwork(`OpenCode 启动失败：${describe(error)}`)
        this.emitExited(null)
        this.queue.close()
      },
      getSpawnError: () => this.spawnError,
      onChildExit: code => {
        this.childExited = true
        this.activeTurn = null
        this.resolveIdleWaiters()
        this.emitExited(code)
        this.queue.close()
      },
      getStderrTail: () => this.stderrTail,
      appendStderr: text => {
        this.stderrTail = appendOpencodeStderrTail(this.stderrTail, text)
      },
      setHasOrchestrator: value => {
        this.hasOrchestrator = value
      },
      setCurrentAgent,
      noteCurrentModel: (model, shouldEmit) => this.noteCurrentModel(model, shouldEmit),
      noteSessionTitle: title => this.noteSessionTitle(title),
      markLegacyPlaceholderTitle: () => {
        this.legacyPlaceholderTitle = true
      },
      triggerTitleGeneration: () => this.triggerTitleGeneration(),
      discoverRunningChildren: raw => this.eventRouter.discoverRunningChildren(raw),
      setModelLimits: parsed => {
        this.modelLimits.clear()
        for (const [key, value] of parsed) this.modelLimits.set(key, value)
      },
      destroyEventStream: () => this.sse.destroyEventStream(),
      emit,
    }
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.runtime !== null) throw new Error('opencode adapter already started')
    if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
    this.runtime = options.runtime
    this.spawnError = null
    this.cwd = options.cwd
    this.mode = options.mode
    this.familyDir = options.familyDir ?? null
    this.serverPassword = randomBytes(24).toString('hex')
    const secrets = collectSecretValues(options.runtime.env, [this.serverPassword], {
      proxyUrls: [options.runtime.providerProxyUrl],
    })
    this.http.configure({ serverPassword: this.serverPassword, cwd: this.cwd, secrets })
    this.redactionGuard.reset()
    this.redactionGuard.checkSecrets(secrets, this.cwd)

    options.signal.addEventListener('abort', this.abortListener, { once: true })
    this.signal = options.signal
    try {
      this.tempDir = await mkdtemp(join(tmpdir(), `starhive-opencode-${options.chatId}-`))
      const storageDir = this.familyDir ?? this.tempDir
      await Promise.all([
        mkdir(join(this.tempDir, 'home'), { recursive: true, mode: 0o700 }),
        mkdir(join(this.tempDir, 'tmp'), { recursive: true, mode: 0o700 }),
        ...['config', 'data', 'state', 'cache'].map(name =>
          mkdir(join(storageDir, name), { recursive: true, mode: 0o700 }),
        ),
      ])
      if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
      const port = await findFreePort()
      if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
      this.http.configure({ port })
      await spawnOpencodeServer(this.lifecycleHost, options)
      await waitOpencodeReady(this.lifecycleHost)
      if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
      await detectOpencodePrimaryAgents(this.lifecycleHost)
      if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
      let syncedMode: ChatMode | null = null
      if (
        options.resumeId === undefined &&
        this.runtime.omoSlimEnabled === true &&
        this.hasOrchestrator &&
        this.mode === 'build'
      ) {
        this.mode = 'orchestrator'
        syncedMode = 'orchestrator'
      } else if (this.mode === 'orchestrator' && !this.hasOrchestrator) {
        this.mode = 'build'
        syncedMode = 'build'
      }
      await this.sse.openEventStream()
      if (this.closing || options.signal.aborted) throw new Error('opencode adapter start aborted')
      this.sessionId = await resolveOpencodeSession(this.lifecycleHost, options.resumeId)
      if (options.resumeId !== undefined) {
        await this.applyMode(this.mode)
        await this.sse.preloadAnchoredMessages(this.sessionId)
      }
      if (syncedMode !== null) this.queue.push({ type: 'mode_changed', mode: syncedMode })
      this.queue.push({ type: 'engine_session', resumeId: this.sessionId })
      await loadOpencodeModelLimits(this.lifecycleHost)
      await refreshOpencodeSessionState(this.lifecycleHost)
      void this.refreshCatalogAndEmit()
    } catch (error) {
      options.signal.removeEventListener('abort', this.abortListener)
      this.sse.destroyEventStream()
      await terminateOpencodeChild(this.lifecycleHost)
      await removeOpencodeTempDir(this.lifecycleHost)
      throw this.http.redactError(error)
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    return sendOpencodeMessage(this.turnControlHost(), payload)
  }

  async interrupt(): Promise<void> {
    if (this.sessionId === null || this.activeTurn === null) return
    try {
      const response = await this.http.request(
        'POST',
        `/api/session/${encodeURIComponent(this.sessionId)}/interrupt`,
        {},
      )
      if (response.status < 200 || response.status >= 300) {
        throw new Error(`opencode interrupt failed with HTTP ${response.status}`)
      }
    } catch (error) {
      throw this.http.redactError(error)
    }
  }

  async setMode(mode: ChatMode): Promise<void> {
    return setOpencodeMode(this.turnControlHost(), mode)
  }

  async setModel(req: SetModelRequest): Promise<void> {
    return setOpencodeModel(this.turnControlHost(), req)
  }

  private turnControlHost(): OpencodeTurnControlHost {
    return {
      http: this.http,
      interactions: this.interactions,
      shellPoller: this.shellPoller,
      sse: this.sse,
      isClosing: () => this.closing,
      getSessionId: () => this.sessionId,
      getActiveTurn: () => this.activeTurn,
      getRuntime: () => this.runtime,
      hasOrchestrator: () => this.hasOrchestrator,
      setModeState: (mode, currentAgent, pendingAgent) => {
        this.mode = mode
        this.currentAgent = currentAgent
        this.pendingAgent = pendingAgent
      },
      beginTurn: () => this.beginTurn(),
      failActiveTurn: (state, kind, message) => this.failActiveTurn(state, kind, message),
      flushPendingAgent: () => this.flushPendingAgent(),
      applyMode: mode => this.applyMode(mode),
      interruptForSend: () => this.interruptForSend(),
      noteCurrentModel: (model, emit) => this.noteCurrentModel(model, emit),
      scheduleCatalogRefresh: () => this.scheduleCatalogRefresh(),
      emit: event => this.redactionGuard.emit(event),
    }
  }

  queueEdit(req: QueueEditRequest): Promise<void> {
    return this.interactions.queueEdit(req)
  }

  fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
    messageId?: string
    familyDir?: string
  }) {
    return this.sessionOps.fork(req)
  }

  revert(req: { op: 'stage' | 'clear' | 'commit'; messageId?: string }): Promise<ChatRevertState> {
    return this.sessionOps.revert(req)
  }

  compact(): Promise<void> {
    return this.sessionOps.compact()
  }

  mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    return this.sessionOps.mcp(req)
  }

  export(req: { format: 'markdown' | 'json' }): Promise<{ content: string; mime: string }> {
    return this.sessionOps.export(req)
  }

  diff(req: {
    scope: 'turn' | 'chat'
    messageId?: string
    opencode?: { messageId?: string; nextMessageId?: string }
  }): Promise<{ patch: string; added: number; removed: number; truncated?: boolean }> {
    return this.sessionOps.diff(req)
  }

  childHistory(req: { childRef: string; cursor?: string }): Promise<ChatChildHistoryResponse> {
    return this.sessionOps.childHistory(req)
  }

  answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    return this.interactions.answer(nativeRef, decision)
  }

  answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    return this.interactions.answerQuestion(nativeRef, response)
  }

  catalog(): Promise<AdapterCatalog> {
    return this.sessionOps.catalog()
  }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    return !this.closing && !this.childExited && this.eventRouter.stopBackgroundTask(req)
  }

  close(): Promise<void> {
    if (this.closePromise !== null) return this.closePromise
    this.closing = true
    this.closePromise = (async () => {
      if (!this.childExited && this.child !== null) {
        await this.eventRouter.interruptActiveBackgroundSubagents()
      }
      this.signal?.removeEventListener('abort', this.abortListener)
      this.activeTurn = null
      this.resolveIdleWaiters()
      this.interactions.clear()
      this.eventRouter.finishReasoning()
      this.eventRouter.failActiveBackgroundSubagents('对话已关闭，子代理未完成')
      this.shellPoller.failAllExplicitShells('对话已关闭，后台任务未完成')
      this.eventRouter.clear()
      this.shellPoller.clear()
      this.clearCatalogTimer()
      await terminateOpencodeChild(this.lifecycleHost)
      if (!this.exitedEmitted) this.emitExited(this.child?.exitCode ?? null)
      this.queue.close()
      await removeOpencodeTempDir(this.lifecycleHost)
    })()
    return this.closePromise
  }

  private beginTurn(): ActiveTurn {
    const turnId = `turn-${++this.turnCounter}`
    const turn: ActiveTurn = {
      id: turnId,
      text: '',
      partStart: 0,
      partText: '',
      rejected: false,
      errorEmitted: false,
    }
    this.activeTurn = turn
    this.queue.push({ type: 'turn_started', turnId })
    return turn
  }

  private async flushPendingAgent(): Promise<void> {
    const agent = this.pendingAgent
    if (agent === null) return
    await this.applyMode(agent)
    this.pendingAgent = null
  }

  private async interruptForSend(): Promise<void> {
    const idle = this.waitForIdle()
    try {
      await this.interrupt()
    } catch (error) {
      idle.cancel()
      throw error
    }
    await idle.promise
  }

  private waitForIdle(timeoutMs = 30_000): { promise: Promise<void>; cancel: () => void } {
    if (this.activeTurn === null) return { promise: Promise.resolve(), cancel: () => undefined }
    let cancel = (): void => undefined
    const promise = new Promise<void>((resolve, reject) => {
      const done = (): void => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter(item => item !== done)
        reject(new Error('等待 OpenCode 空闲超时'))
      }, timeoutMs)
      cancel = (): void => {
        clearTimeout(timer)
        this.idleWaiters = this.idleWaiters.filter(item => item !== done)
        resolve()
      }
      this.idleWaiters.push(done)
    })
    return { promise, cancel }
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const waiter of waiters) waiter()
  }

  private async applyMode(mode: ChatMode): Promise<void> {
    if (this.sessionId === null) return
    const response = await this.http.request(
      'POST',
      `/api/session/${encodeURIComponent(this.sessionId)}/agent`,
      { agent: mode },
    )
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`切换 OpenCode 模式失败（HTTP ${response.status}）`)
    }
  }

  private noteCurrentModel(model: OpencodeModelRef, emit: boolean): void {
    this.currentModel = model
    const signature = `${model.providerID ?? ''}/${model.id}#${model.variant ?? ''}`
    if (!emit || signature === this.lastModelSignature) return
    this.lastModelSignature = signature
    this.queue.push({
      type: 'model_changed',
      model: model.id.slice(0, 200),
      ...(model.variant !== undefined ? { variant: model.variant.slice(0, 64) } : {}),
    })
  }

  private noteSessionTitle(title: string): void {
    this.legacyPlaceholderTitle = false
    if (title === this.lastEmittedTitle) return
    this.lastEmittedTitle = title
    this.redactionGuard.emit({ type: 'title', title })
  }

  private triggerTitleGeneration(): void {
    const sessionId = this.sessionId
    if (sessionId === null || this.closing || this.childExited) return
    void this.http
      .request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { title: '' })
      .catch(() => undefined)
  }

  private scheduleCatalogRefresh(): void {
    if (this.closing) return
    if (this.catalogTimer !== null) clearTimeout(this.catalogTimer)
    this.catalogTimer = setTimeout(() => {
      this.catalogTimer = null
      void this.refreshCatalogAndEmit()
    }, CATALOG_REFRESH_DEBOUNCE_MS)
    this.catalogTimer.unref()
  }

  private clearCatalogTimer(): void {
    if (this.catalogTimer === null) return
    clearTimeout(this.catalogTimer)
    this.catalogTimer = null
  }

  private async refreshCatalogAndEmit(): Promise<void> {
    if (this.closing) return
    if (this.catalogBusy) {
      this.catalogDirty = true
      return
    }
    this.catalogBusy = true
    try {
      const catalog = await this.catalog()
      if (!this.closing) this.queue.push({ type: 'catalog', catalog })
    } catch {
      // 目录读取失败不影响对话；host 仍可按需调用 catalog()。
    } finally {
      this.catalogBusy = false
      if (this.catalogDirty && !this.closing) {
        this.catalogDirty = false
        this.scheduleCatalogRefresh()
      }
    }
  }

  private finishTurn(
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'rejected' | 'host_restart' | 'engine_exit' | 'user_interrupt' | 'user_close',
  ): void {
    this.eventRouter.finishReasoning()
    this.shellPoller.stopAll()
    const turn = this.activeTurn
    if (turn === null) return
    this.activeTurn = null
    this.resolveIdleWaiters()
    if (turn.text.length > 0) this.redactionGuard.emit({ type: 'assistant_message', text: turn.text })
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
    this.eventRouter.resetTurnToolState()
    if (state === 'completed' && this.legacyPlaceholderTitle) {
      this.legacyPlaceholderTitle = false
      this.triggerTitleGeneration()
    }
  }

  private failActiveTurn(
    state: 'completed' | 'interrupted' | 'failed',
    kind: 'auth' | 'network' | 'engine' | 'unsupported' | 'internal',
    message: string,
  ): void {
    if (this.activeTurn === null) return
    this.redactionGuard.emit({ type: 'error', kind, message })
    this.finishTurn(state)
  }

  private failNetwork(message: string): void {
    if (this.networkErrorEmitted) return
    this.networkErrorEmitted = true
    this.redactionGuard.emit({ type: 'error', kind: 'network', message })
    this.finishTurn('failed')
  }

  private emitExited(code: number | null): void {
    if (this.exitedEmitted) return
    this.exitedEmitted = true
    this.eventRouter.failActiveBackgroundSubagents('引擎已退出，子代理未完成')
    this.shellPoller.failAllExplicitShells('引擎已退出，后台任务未完成')
    this.queue.push({ type: 'exited', code })
  }
}

export function createOpenCodeAdapter(): EngineAdapter {
  return new OpencodeEngineAdapter()
}
