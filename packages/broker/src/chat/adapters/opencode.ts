import { spawn, type ChildProcess } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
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
import { buildPlanEnv } from '../host/planWatcher.js'
import { killChildOrGroup } from './shared/process.js'
import { collectSecretValues } from './shared/redactor.js'
import { OpencodeEventRouter } from './opencode/events.js'
import {
  OPENCODE_LEGACY_PLACEHOLDER_TITLE,
  buildOpencodeCreateSessionBody,
  buildOpencodeModelRef,
  buildOpencodePromptBody,
  buildOpencodeSpawnEnv,
  dataArrayOf,
  delay,
  findFreePort,
  isRecord,
  lookupOpencodeModelLimit,
  modelRefOf,
  normalizeOpencodeSessionTitle,
  parseOpencodeModelLimits,
  previewOf,
  stringField,
  syncOpencodeSubscriptionAuth,
  type OpencodeModelRef,
} from './opencode/helpers.js'
import { OpencodeHttpClient, type OpencodeHttpResponse } from './opencode/httpClient.js'
import { OpencodeInteractionManager } from './opencode/interactions.js'
import { OpencodeSessionOps } from './opencode/sessionOps.js'
import { OpencodeShellPoller } from './opencode/shellPoller.js'
import { OpencodeSseController } from './opencode/sseReconcile.js'
import {
  CATALOG_REFRESH_DEBOUNCE_MS,
  OpencodeStartError,
  READY_TIMEOUT_MS,
  READY_TIMEOUT_WITH_PLUGINS_MS,
  TERMINATE_GRACE_MS,
  describe,
  responseErrorKind,
  type ActiveTurn,
  type QueueDelivery,
} from './opencode/types.js'

export { OpencodeStartError } from './opencode/types.js'

/**
 * OpenCode 2.2.x 引擎适配器。
 *
 * 实测（W0，`opencode 2.2.1`）：
 * - `opencode serve --hostname 127.0.0.1 --port <port>` 起 v2 HTTP 面；
 * - 所有 API 在 `/api/*` 下（`/api/session`、`/api/event`）；
 * - Basic Auth：用户名 `opencode`，密码取环境变量 `OPENCODE_SERVER_PASSWORD`；
 * - 轮次进 `POST /api/session/:id/prompt`（`{text}`），中断 `POST /api/session/:id/interrupt`，
 *   切 primary agent `POST /api/session/:id/agent`（`{agent}`），
 *   审批回传 `POST /api/session/:id/permission/:requestID/reply`（`{decision}`）。
 *
 * 事件按 `session.<domain>.<phase>` 命名：`session.text.delta` / `session.reasoning.delta` /
 * `session.tool.*` / `permission.asked` / `session.execution.succeeded|failed|interrupted`。
 * 本适配器只做「OpenCode 原生事件 → AdapterEvent」的转换，seq、日志与审批单写者归 host。
 */

class OpencodeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'opencode'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly http = new OpencodeHttpClient()
  private readonly shellPoller: OpencodeShellPoller
  private readonly interactions: OpencodeInteractionManager
  private readonly sessionOps: OpencodeSessionOps
  private readonly sse: OpencodeSseController
  private readonly eventRouter: OpencodeEventRouter
  /** `/api/model` 的上下文上限：同时按 `provider/id` 与 `id` 登记。 */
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
  private exitedEmitted = false
  private closing = false
  private networkErrorEmitted = false
  private stderrTail = ''
  private signal: AbortSignal | null = null
  private readonly abortListener: () => void

  private currentModel: OpencodeModelRef | null = null
  private currentAgent: string | null = null
  /** oh-my-opencode-slim 是否已在原生 OpenCode 中注册可见 primary agent `orchestrator`。 */
  private hasOrchestrator = false
  /** 运行中切换的模式：下一条消息发出前再应用。 */
  private pendingAgent: string | null = null
  private lastModelSignature: string | null = null
  private lastEmittedTitle: string | null = null
  /** 历史会话曾硬编码传入 title: 'starhive'，会抑制 OpenCode 自动命名。 */
  private legacyPlaceholderTitle = false
  private catalogTimer: NodeJS.Timeout | null = null
  private catalogBusy = false
  private catalogDirty = false

  constructor() {
    this.abortListener = () => void this.close()
    const emit = (event: AdapterEvent): void => this.queue.push(event)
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
      postPrompt: (sessionId, payload, delivery) => this.postPrompt(sessionId, payload, delivery),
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
      loadModelLimits: () => this.loadModelLimits(),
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
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.runtime !== null) throw new Error('opencode adapter already started')
    if (options.signal.aborted) throw new Error('opencode adapter start aborted')
    this.runtime = options.runtime
    this.cwd = options.cwd
    this.mode = options.mode
    this.familyDir = options.familyDir ?? null
    this.serverPassword = randomBytes(24).toString('hex')
    const secrets = collectSecretValues(options.runtime.env, [this.serverPassword])
    this.http.configure({
      serverPassword: this.serverPassword,
      cwd: this.cwd,
      secrets,
    })

    this.tempDir = await mkdtemp(join(tmpdir(), `starhive-opencode-${options.chatId}-`))
    const storageDir = this.familyDir ?? this.tempDir
    await Promise.all([
      mkdir(join(this.tempDir, 'home'), { recursive: true, mode: 0o700 }),
      mkdir(join(this.tempDir, 'tmp'), { recursive: true, mode: 0o700 }),
      ...['config', 'data', 'state', 'cache'].map(name =>
        mkdir(join(storageDir, name), { recursive: true, mode: 0o700 }),
      ),
    ])

    options.signal.addEventListener('abort', this.abortListener, { once: true })
    this.signal = options.signal
    try {
      const port = await findFreePort()
      this.http.configure({ port })
      await this.spawnServer(options)
      await this.waitReady()
      await this.detectPrimaryAgents()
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
      this.sessionId = await this.resolveSession(options.resumeId)
      if (options.resumeId !== undefined) {
        await this.applyMode(this.mode)
        await this.sse.preloadAnchoredMessages(this.sessionId)
      }
      if (syncedMode !== null) {
        this.queue.push({ type: 'mode_changed', mode: syncedMode })
      }
      this.queue.push({ type: 'engine_session', resumeId: this.sessionId })
      await this.loadModelLimits()
      await this.refreshSessionState()
      // 目录读取不阻塞启动；稍后推 catalog，host 也会在 chat.catalog 时按需调用。
      void this.refreshCatalogAndEmit()
    } catch (error) {
      options.signal.removeEventListener('abort', this.abortListener)
      await this.terminateChild()
      await this.removeTempDir()
      throw this.http.redactError(error)
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')

    const delivery = payload.delivery

    if (payload.command !== undefined) {
      await this.sendCommand(sessionId, payload)
      return
    }
    if (payload.shell !== undefined) {
      await this.shellPoller.sendShell(sessionId, payload.shell.command)
      return
    }

    if (this.activeTurn !== null && delivery === 'interrupt') {
      await this.interruptForSend()
    }

    if (this.activeTurn !== null) {
      if (delivery !== 'queue' && delivery !== 'steer') {
        throw new Error('opencode adapter already has an active turn')
      }
      await this.flushPendingAgent()
      const response = await this.postPrompt(sessionId, payload, delivery)
      if (response.status < 200 || response.status >= 300) {
        throw this.http.redactError(
          new Error(`opencode prompt failed with HTTP ${response.status}`),
        )
      }
      this.interactions.noteQueuedPrompt(response.body, payload, delivery)
      return
    }

    await this.flushPendingAgent()
    if (delivery !== undefined && payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    const turn = this.beginTurn()
    try {
      const response = await this.postPrompt(sessionId, payload)
      if (response.status < 200 || response.status >= 300) {
        this.failActiveTurn(
          'failed',
          responseErrorKind(response.status),
          `发送消息失败（HTTP ${response.status}）`,
        )
        throw new Error(`opencode prompt failed with HTTP ${response.status}`)
      }
      await this.sse.syncLatestUserAnchor(sessionId, payload.clientMessageId, response.body)
    } catch (error) {
      if (this.activeTurn === turn) {
        this.failActiveTurn('failed', 'network', describe(error))
      }
      throw this.http.redactError(error)
    }
  }

  private async sendCommand(sessionId: string, payload: SendPayload): Promise<void> {
    const command = payload.command
    if (command === undefined) return
    const delivery = payload.delivery
    if (this.activeTurn !== null && delivery === 'interrupt') {
      await this.interruptForSend()
    }
    const queued =
      this.activeTurn !== null && (delivery === 'queue' || delivery === 'steer')
    if (this.activeTurn !== null && !queued) {
      throw new Error('opencode adapter already has an active turn')
    }
    await this.flushPendingAgent()
    const body: Record<string, unknown> = {
      name: command.name,
      text: command.args ?? '',
      ...(queued && delivery !== undefined ? { delivery } : {}),
    }
    if (!queued && delivery !== undefined && payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    const turn = queued ? null : this.beginTurn()
    const pendingSend =
      queued && payload.clientMessageId !== undefined
        ? {
            clientMessageId: payload.clientMessageId,
            preview: previewOf(
              `/${command.name}${command.args !== undefined ? ` ${command.args}` : ''}`,
            ),
            delivery: delivery as QueueDelivery,
          }
        : undefined
    if (pendingSend !== undefined) {
      this.interactions.pushPendingQueueSend(pendingSend)
    }
    try {
      const response = await this.http.request(
        'POST',
        `/api/session/${encodeURIComponent(sessionId)}/command`,
        body,
      )
      if (response.status < 200 || response.status >= 300) {
        if (turn !== null) {
          this.failActiveTurn(
            'failed',
            responseErrorKind(response.status),
            `执行命令失败（HTTP ${response.status}）`,
          )
        }
        throw new Error(`opencode command failed with HTTP ${response.status}`)
      }
    } catch (error) {
      if (pendingSend !== undefined) {
        this.interactions.removePendingQueueSend(pendingSend)
      }
      if (turn !== null && this.activeTurn === turn) {
        this.failActiveTurn('failed', 'network', describe(error))
      }
      throw this.http.redactError(error)
    }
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

  private postPrompt(
    sessionId: string,
    payload: SendPayload,
    delivery?: QueueDelivery,
  ): Promise<OpencodeHttpResponse> {
    return this.http.request(
      'POST',
      `/api/session/${encodeURIComponent(sessionId)}/prompt`,
      buildOpencodePromptBody(payload, delivery),
    )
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
      await idle.catch(() => undefined)
      throw error
    }
    await idle
  }

  private waitForIdle(timeoutMs = 30_000): Promise<void> {
    if (this.activeTurn === null) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.idleWaiters = this.idleWaiters.filter(item => item !== done)
        reject(new Error('等待 OpenCode 空闲超时'))
      }, timeoutMs)
      const done = (): void => {
        clearTimeout(timer)
        resolve()
      }
      this.idleWaiters.push(done)
    })
  }

  private resolveIdleWaiters(): void {
    const waiters = this.idleWaiters
    this.idleWaiters = []
    for (const waiter of waiters) waiter()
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
    if (mode === 'orchestrator' && !this.hasOrchestrator) {
      throw new Error('当前会话未加载 orchestrator（请确认 oh-my-opencode-slim 插件已启用并就绪）')
    }
    const resolvedAgent = this.resolveAgentForMode(mode)
    if (this.sessionId === null) {
      this.mode = mode
      this.currentAgent = resolvedAgent
      return
    }
    if (this.activeTurn !== null) {
      // 运行中只记录目标 agent；下一条消息发出前再落原生切换（V6）。
      this.mode = mode
      this.currentAgent = resolvedAgent
      this.pendingAgent = mode
      this.scheduleCatalogRefresh()
      return
    }
    await this.applyMode(mode)
    this.mode = mode
    this.currentAgent = resolvedAgent
    this.pendingAgent = null
    this.scheduleCatalogRefresh()
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.closing) throw new Error('opencode adapter is closed')
    const sessionId = this.sessionId
    if (sessionId === null) throw new Error('opencode session is not started')
    const model = buildOpencodeModelRef(req.model, req.variant, this.runtime)
    const response = await this.http
      .request('POST', `/api/session/${encodeURIComponent(sessionId)}/model`, {
        model: {
          id: model.id,
          ...(model.providerID !== undefined ? { providerID: model.providerID } : {}),
          ...(model.variant !== undefined ? { variant: model.variant } : {}),
        },
      })
      .catch(error => {
        throw this.http.redactError(error)
      })
    if (response.status < 200 || response.status >= 300) {
      // 失败不改 current：只有 2xx 才更新本地模型并通知。
      throw new Error(`切换 OpenCode 模型失败（HTTP ${response.status}）`)
    }
    this.noteCurrentModel(model, true)
    this.scheduleCatalogRefresh()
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
  }): Promise<{
    resumeId: string
    restoredInput?: string
    initialMessages?: Array<{
      role: 'user' | 'assistant'
      text: string
      at?: string
      opencode?: { messageId: string }
    }>
  }> {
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

  childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse> {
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

  async close(): Promise<void> {
    if (this.closing) return
    if (!this.childExited) await this.eventRouter.interruptActiveBackgroundSubagents()
    this.closing = true
    this.signal?.removeEventListener('abort', this.abortListener)
    this.activeTurn = null
    this.resolveIdleWaiters()
    this.interactions.clear()
    this.eventRouter.finishReasoning()
    this.eventRouter.clear()
    this.shellPoller.clear()
    this.clearCatalogTimer()
    this.sse.destroyEventStream()
    if (this.child !== null && !this.childExited) {
      killChildOrGroup(this.child, 'SIGTERM')
      if (!(await this.waitForExit(TERMINATE_GRACE_MS))) {
        killChildOrGroup(this.child, 'SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    if (!this.exitedEmitted) this.emitExited(this.child?.exitCode ?? null)
    this.queue.close()
    await this.removeTempDir()
  }

  // -------------------------------------------------------------------------
  // 子进程、会话初始化与目录刷新
  // -------------------------------------------------------------------------

  private async spawnServer(options: EngineStartOptions): Promise<void> {
    const runtime = options.runtime
    const tempDir = this.tempDir as string
    const storageDir = this.familyDir ?? tempDir
    const hostHome = process.env.HOME ?? homedir()
    const hostDataHome = process.env.XDG_DATA_HOME ?? join(hostHome, '.local', 'share')
    const dataDir = join(storageDir, 'data')
    await syncOpencodeSubscriptionAuth(dataDir, hostDataHome, runtime.authMode === 'subscription')
    const cacheDir = runtime.sharedCacheDir ?? join(storageDir, 'cache')
    if (runtime.sharedCacheDir !== undefined) {
      await mkdir(runtime.sharedCacheDir, { recursive: true, mode: 0o700 })
    }
    const env = buildOpencodeSpawnEnv({
      runtime,
      tempDir,
      storageDir,
      dataDir,
      cacheDir,
      serverPassword: this.serverPassword,
      planEnv: buildPlanEnv(options.chatId, options.planDir),
    })

    const child = spawn(runtime.binPath, ['serve', '--hostname', '127.0.0.1', '--port', String(this.http.port)], {
      cwd: options.cwd, env, stdio: ['ignore', 'pipe', 'pipe'], ...(process.platform !== 'win32' ? { detached: true } : {}),
    })
    this.child = child
    child.stdout?.on('data', () => undefined)
    child.stderr?.on('data', data => {
      const text = typeof data === 'string' ? data : data.toString('utf8')
      this.stderrTail = `${this.stderrTail}${text}`.slice(-8_000)
    })
    child.once('error', error => {
      this.childExited = true
      this.failNetwork(`OpenCode 启动失败：${describe(error)}`)
      this.emitExited(null)
      this.queue.close()
    })
    child.once('exit', code => {
      this.childExited = true
      this.activeTurn = null
      this.resolveIdleWaiters()
      this.emitExited(code)
      this.queue.close()
    })
  }

  private async waitReady(): Promise<void> {
    const timeoutMs =
      this.runtime?.hasPlugins === true ? READY_TIMEOUT_WITH_PLUGINS_MS : READY_TIMEOUT_MS
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (this.childExited) {
        throw new Error(`OpenCode 启动失败：${this.stderrTail.trim() || '进程已退出'}`)
      }
      try {
        const response = await this.http.request('GET', '/api/session')
        if (response.status >= 200 && response.status < 300) return
        if (response.status === 401 || response.status === 403) {
          throw new Error('OpenCode 鉴权失败（OPENCODE_SERVER_PASSWORD）')
        }
      } catch (error) {
        if (error instanceof Error && error.message.includes('鉴权失败')) throw error
      }
      await delay(200)
    }
    throw new Error(`OpenCode 启动超时：${this.stderrTail.trim() || '未就绪'}`)
  }

  private async resolveSession(resumeId: string | undefined): Promise<string> {
    if (resumeId !== undefined && resumeId.length > 0) {
      let existing: OpencodeHttpResponse
      try {
        existing = await this.http.request('GET', `/api/session/${encodeURIComponent(resumeId)}`)
      } catch (error) {
        throw new OpencodeStartError('network', `恢复 OpenCode 会话失败：${describe(error)}`)
      }
      if (existing.status >= 200 && existing.status < 300) {
        const parsed = this.http.parseJson(existing.body)
        const id =
          isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
        return id ?? resumeId
      }
      if (existing.status === 404) {
        // 当前临时 DB 设计下重启必然丢上下文（根治见 P3 持久化）；但要明确告诉用户，
        // 不能静默换成一个全新对话。
        const created = await this.createSession()
        this.queue.push({
          type: 'error',
          kind: 'engine',
          message: '引擎原有上下文已丢失，已开始新的上下文',
        })
        return created
      }
      if (existing.status === 401 || existing.status === 403) {
        throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${existing.status}）`)
      }
      // 5xx / 其他非 404 失败都不新建会话：上下文是否丢失未知，静默新建会丢历史。
      throw new OpencodeStartError('engine', `恢复 OpenCode 会话失败（HTTP ${existing.status}）`)
    }
    return this.createSession()
  }

  private resolveAgentForMode(mode: ChatMode): string {
    return mode
  }

  /** 启用插件时等待插件加载完成并探测原生 primary agent（检测 omo-slim 是否注册了 orchestrator）。 */
  private async detectPrimaryAgents(): Promise<void> {
    this.hasOrchestrator = false
    if (this.runtime?.hasPlugins !== true) return
    const expectOrchestrator = this.runtime.omoSlimEnabled === true
    const deadline = Date.now() + 60_000
    while (Date.now() < deadline && !this.childExited && !this.closing) {
      try {
        const list = dataArrayOf(await this.http.getJson('/api/agent')).filter(isRecord)
        if (
          list.some(
            a => a.hidden !== true && a.mode !== 'subagent' && stringField(a.id) === 'orchestrator',
          )
        ) {
          this.hasOrchestrator = true
          return
        }
        if (!expectOrchestrator && list.length > 0) return
      } catch {
        // 插件冷安装期间可能尚未就绪，稍后重试
      }
      await delay(300)
    }
    if (expectOrchestrator && !this.childExited && !this.closing) {
      this.queue.push({
        type: 'notice',
        level: 'warn',
        code: 'opencode_plugin_fallback',
        message: 'oh-my-opencode-slim 插件加载超时，已回落至默认构建模式（请检查设备网络/代理）',
      })
    }
  }

  private async createSession(): Promise<string> {
    const body = buildOpencodeCreateSessionBody(
      this.cwd,
      this.resolveAgentForMode(this.mode),
      this.runtime as EngineRuntime,
    )
    const response = await this.http.request('POST', '/api/session', body)
    if (response.status === 401 || response.status === 403) {
      throw new OpencodeStartError('auth', `OpenCode 鉴权失败（HTTP ${response.status}）`)
    }
    if (response.status < 200 || response.status >= 300) {
      throw new OpencodeStartError('engine', `创建 OpenCode 会话失败（HTTP ${response.status}）`)
    }
    const parsed = this.http.parseJson(response.body)
    const id = isRecord(parsed) && isRecord(parsed.data) ? stringField(parsed.data.id) : undefined
    if (id === undefined) {
      throw new OpencodeStartError('engine', '创建 OpenCode 会话失败：响应缺少 session id')
    }
    return id
  }

  private async applyMode(mode: ChatMode): Promise<void> {
    if (this.sessionId === null) return
    const response = await this.http.request(
      'POST',
      `/api/session/${encodeURIComponent(this.sessionId)}/agent`,
      { agent: this.resolveAgentForMode(mode) },
    )
    if (response.status < 200 || response.status >= 300) {
      throw new Error(`切换 OpenCode 模式失败（HTTP ${response.status}）`)
    }
  }

  private async loadModelLimits(): Promise<void> {
    const parsed = parseOpencodeModelLimits(await this.http.getJson('/api/model'))
    if (parsed.size === 0) return
    this.modelLimits.clear()
    for (const [key, value] of parsed) this.modelLimits.set(key, value)
  }

  /** 记录当前模型；签名变化时发 model_changed（未确定模型时什么也不发）。 */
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

  /** 记录并去重推送引擎生成的会话标题。 */
  private noteSessionTitle(title: string): void {
    this.legacyPlaceholderTitle = false
    if (title === this.lastEmittedTitle) return
    this.lastEmittedTitle = title
    this.queue.push({ type: 'title', title })
  }

  /** 主动请求 OpenCode 补生成会话标题（用于历史遗留 `'starhive'` 占位标题会话）。 */
  private triggerTitleGeneration(): void {
    const sessionId = this.sessionId
    if (sessionId === null || this.closing || this.childExited) return
    void this.http
      .request('PATCH', `/api/session/${encodeURIComponent(sessionId)}`, { title: '' })
      .catch(() => undefined)
  }

  private async refreshSessionState(): Promise<void> {
    if (this.sessionId === null) return
    const raw = await this.http.getJson(`/api/session/${encodeURIComponent(this.sessionId)}`)
    const info = isRecord(raw) && isRecord(raw.data) ? raw.data : null
    const model = info !== null ? modelRefOf(info.model) : undefined
    if (model !== undefined) {
      this.noteCurrentModel(model, true)
    } else if (this.runtime?.model !== undefined) {
      this.noteCurrentModel({ id: this.runtime.model }, true)
    }
    const agent = info !== null ? stringField(info.agent) : undefined
    if (agent !== undefined) this.currentAgent = agent
    const rawTitle = info !== null ? stringField(info.title) : undefined
    const title = normalizeOpencodeSessionTitle(rawTitle)
    if (title !== undefined) {
      this.noteSessionTitle(title)
    } else if (rawTitle === OPENCODE_LEGACY_PLACEHOLDER_TITLE) {
      this.legacyPlaceholderTitle = true
      this.triggerTitleGeneration()
    }
    const sessionsRaw = await this.http.getJson('/api/session').catch(() => undefined)
    if (sessionsRaw !== undefined) {
      this.eventRouter.discoverRunningChildren(sessionsRaw)
    }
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

  // -------------------------------------------------------------------------
  // 轮次结束与进程收尾
  // -------------------------------------------------------------------------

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
    if (turn.text.length > 0) {
      this.queue.push({ type: 'assistant_message', text: turn.text })
    }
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
    const turn = this.activeTurn
    if (turn === null) return
    this.queue.push({ type: 'error', kind, message: this.http.redactText(message) })
    this.finishTurn(state)
  }

  private failNetwork(message: string): void {
    if (this.networkErrorEmitted) return
    this.networkErrorEmitted = true
    this.queue.push({ type: 'error', kind: 'network', message: this.http.redactText(message) })
    this.finishTurn('failed')
  }

  private emitExited(code: number | null): void {
    if (this.exitedEmitted) return
    this.exitedEmitted = true
    this.queue.push({ type: 'exited', code })
  }

  private waitForExit(timeoutMs: number): Promise<boolean> {
    if (this.child === null || this.childExited) return Promise.resolve(true)
    const child = this.child
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        child.removeListener('exit', onExit)
        resolve(false)
      }, timeoutMs)
      const onExit = (): void => {
        clearTimeout(timer)
        resolve(true)
      }
      child.once('exit', onExit)
    })
  }

  private async terminateChild(): Promise<void> {
    if (this.child !== null && !this.childExited) {
      killChildOrGroup(this.child, 'SIGTERM')
      if (!(await this.waitForExit(TERMINATE_GRACE_MS))) {
        killChildOrGroup(this.child, 'SIGKILL')
        await this.waitForExit(1_000)
      }
    }
    this.sse.destroyEventStream()
  }

  private async removeTempDir(): Promise<void> {
    const dir = this.tempDir
    this.tempDir = null
    if (dir !== null) await rm(dir, { recursive: true, force: true }).catch(() => undefined)
  }
}

export function createOpenCodeAdapter(): EngineAdapter {
  return new OpencodeEngineAdapter()
}
