import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatMode,
} from '@starhive/protocol'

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
import {
  CLIENT_INFO,
  CLOSE_GRACE_MS,
  CODEX_APP_SERVER_ARGS,
  REQUEST_TIMEOUT_MS,
  SECRET_MIN_LENGTH,
  SIGTERM_GRACE_MS,
  STDERR_TAIL_CHARS,
  buildCodexTurnUsageEvent,
  buildUserInput,
  classifyError,
  extractErrorMessage,
  extractTurnError,
  isRecord,
  modeSettings,
  parseCodexPlanUpdate,
  parseCodexReviewTarget,
  parseCodexTokenUsage,
  referencesModelCatalog,
  zeroCodexTokenBucket,
  type CodexTokenBucket,
  type CodexTokenUsageParsed,
} from './codex/helpers.js'
import { CodexChildHistoryReader } from './codex/childHistory.js'
import { CodexCatalogManager, CodexInteractionStore } from './codex/interactions.js'
import { mapCodexItem } from './codex/items.js'
import { CodexPendingQueue } from './codex/queue.js'
import { CodexRpcTransport } from './codex/rpc.js'
import { CodexSubagentUsageTracker } from './codex/subagents.js'
import { CodexTitleGenerator } from './codex/title.js'
import { buildPlanEnv } from '../host/planWatcher.js'
import { ensureCodexModelCatalog } from './codexCatalog.js'
import { terminateChildProcess } from './shared/process.js'
import { applyExtraPathDirs, collectSecretValues, redactSecrets } from './shared/redactor.js'

/**
 * Codex 引擎适配器：把 `codex app-server` 的 v2 JSON-RPC 协议映射成归一化 AdapterEvent。
 *
 * 协议事实源：Codex 0.162.1（`codex app-server generate-json-schema --experimental`）
 * 与 W0 实测（/tmp/w0-codex-run-LFlvwo）。要点：
 * - 行分隔 JSON，不带 `jsonrpc` 字段（app-server 的 JSONRPCMessage 不声明它，实测可省略）。
 * - 先 `initialize`，收到响应后发 `initialized` 通知（ClientNotification 唯一成员）。
 * - `thread/start` / `thread/resume` 带 approvalPolicy + sandbox；`turn/start` 可再按轮覆盖。
 * - 审批是服务端请求（带 id + method），客户端用 `{id, result}` 应答；
 *   引擎取消时发 `serverRequest/resolved`。
 * - 密钥只经 env 注入，绝不进 argv、日志或事件文本。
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
  private readonly rpc = new CodexRpcTransport({
    onServerRequest: (id, method, params) => this.interactions.handleServerRequest(id, method, params),
    onNotification: (method, params) => this.handleNotification(method, params),
    redact: text => this.redact(text),
  })
  private readonly subagents = new CodexSubagentUsageTracker({
    getMainThreadId: () => this.threadId,
    getFallbackModel: () => this.model,
    isActive: () => !this.closed && !this.exitEmitted,
    requestThreadRead: childThreadId =>
      this.request('thread/read', { threadId: childThreadId, includeTurns: false }, 5_000),
    emitEvent: event => this.queue.push(event),
  })
  private readonly interactions = new CodexInteractionStore({
    getThreadId: () => this.threadId,
    isActive: () => !this.closed && !this.exitEmitted,
    writeLine: message => this.rpc.writeLine(message),
    emitEvent: event => this.queue.push(event),
  })
  private readonly catalogManager = new CodexCatalogManager({
    getCwd: () => this.cwd,
    getModel: () => this.model,
    getMode: () => this.mode,
    isActive: () => !this.closed && !this.exitEmitted,
    request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
    emitEvent: event => this.queue.push(event),
  })
  private readonly titles: CodexTitleGenerator
  private readonly childHistoryReader = new CodexChildHistoryReader((childThreadId, includeTurns) =>
    this.request('thread/read', { threadId: childThreadId, includeTurns }, 10_000),
  )
  private readonly itemStartedAt = new Map<string, number>()
  private readonly toolOutputCursors = new Map<string, number>()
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

  constructor(options: CodexAdapterOptions = {}) {
    this.titles = new CodexTitleGenerator({
      getMainThreadId: () => this.threadId,
      getCwd: () => this.cwd,
      getModel: () => this.model,
      isActive: () => !this.closed && !this.exitEmitted,
      request: (method, params, timeoutMs) => this.request(method, params, timeoutMs),
      emitEvent: event => this.queue.push(event),
      ...(options.titleFallbackDelayMs !== undefined
        ? { fallbackDelayMs: options.titleFallbackDelayMs }
        : {}),
      ...(options.titleGenerateTimeoutMs !== undefined
        ? { generateTimeoutMs: options.titleGenerateTimeoutMs }
        : {}),
    })
  }
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private readonly pendingQueue = new CodexPendingQueue()
  private interruptingForSend = false
  private autoDrainPaused = false
  /**
   * 已收到 turn/completed 的轮次。turn/start 的响应可能晚于该轮的通知（含 turn/completed）到达，
   * 用它防止 send() 或迟到通知把已结束的轮次重新标记为进行中。
   */
  private readonly finishedTurnIds = new Set<string>()
  /** 已发出 turn_started 的轮次：通知可能早于 turn/start 响应，谁先到谁负责发。 */
  private readonly startedTurnIds = new Set<string>()
  private finalAssistantText = ''
  private deltaText = ''
  private lastError: string | undefined
  private committedTotalUsage: CodexTokenBucket | null = null
  private pendingTurnUsage: CodexTokenUsageParsed | null = null
  private closing = false
  private closed = false
  private exitEmitted = false
  private spawnError: Error | null = null
  private abortCleanup: (() => void) | null = null

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('codex adapter already started')
    if (options.signal.aborted) throw new Error('codex adapter aborted before start')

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
    this.toolOutputCursors.clear()
    this.secretValues = collectSecretValues(options.runtime.env, [], {
      minLength: SECRET_MIN_LENGTH,
      skipProxyEnv: false,
    })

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

    const childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      CODEX_HOME: options.runtime.configDir,
      ...options.runtime.env,
      ...buildPlanEnv(options.chatId, options.planDir),
    }
    applyExtraPathDirs(childEnv, options.runtime.extraPathDirs)
    if (options.runtime.authMode === 'subscription') {
      delete childEnv.MAGPIE_API_KEY
      delete childEnv.OPENAI_API_KEY
      delete childEnv.CODEX_API_KEY
    }

    const child = spawn(options.runtime.binPath, CODEX_APP_SERVER_ARGS, {
      cwd: options.cwd,
      env: childEnv,
      stdio: 'pipe',
      ...(process.platform !== 'win32' ? { detached: true } : {}),
    })
    this.child = child
    this.rpc.attach(child.stdin)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk))
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))

    const onAbort = (): void => {
      void this.close()
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)

    await this.initializeSession(options)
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
    await this.dispatchImmediateSend(payload)
  }

  private async dispatchImmediateSend(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    if (this.activeTurnId !== undefined) throw new Error('codex adapter already has an active turn')

    const attachments = payload.attachments ?? []
    this.finalAssistantText = ''
    this.deltaText = ''
    this.lastError = undefined

    if (payload.shell !== undefined) {
      const result = await this.request('thread/shellCommand', {
        threadId: this.threadId,
        command: payload.shell.command,
      })
      if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
        this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
      }
      const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
      if (turn !== null && typeof turn.id === 'string' && turn.id.length > 0) {
        if (!this.finishedTurnIds.has(turn.id)) this.activeTurnId = turn.id
        this.markTurnStarted(turn.id)
      }
      return
    }

    if (payload.command !== undefined) {
      const cmdName = payload.command.name.trim().replace(/^\/+/, '')
      const cmdArgs = payload.command.args?.trim() ?? ''
      if (cmdName === 'compact') {
        await this.compact()
        return
      }
      if (cmdName === 'review') {
        const result = await this.request('review/start', {
          threadId: this.threadId,
          target: parseCodexReviewTarget(cmdArgs),
          delivery: 'inline',
        })
        if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
          this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
        }
        const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
        if (turn !== null && typeof turn.id === 'string' && turn.id.length > 0) {
          if (!this.finishedTurnIds.has(turn.id)) this.activeTurnId = turn.id
          this.markTurnStarted(turn.id)
        }
        return
      }
      const skill = this.catalogManager.skillMap.get(cmdName)
      const input =
        skill !== undefined
          ? buildUserInput(cmdArgs, attachments, this.catalogManager.skillMap, skill, payload.mentions)
          : buildUserInput(
              `/${cmdName}${cmdArgs.length > 0 ? ` ${cmdArgs}` : ''}`,
              attachments,
              this.catalogManager.skillMap,
              undefined,
              payload.mentions,
            )
      await this.startTurnWithInput(input, payload)
      return
    }

    await this.startTurnWithInput(
      buildUserInput(payload.text, attachments, this.catalogManager.skillMap, undefined, payload.mentions),
      payload,
    )
  }

  private async startTurnWithInput(input: unknown[], payload?: SendPayload): Promise<void> {
    const settings = modeSettings(this.mode)
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input,
      approvalPolicy: settings.approvalPolicy,
      sandboxPolicy: settings.sandboxPolicy,
      ...(this.model !== undefined ? { model: this.model } : {}),
      ...(this.effort !== undefined ? { effort: this.effort } : {}),
    })
    if (payload?.delivery !== undefined && payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
    if (turn === null || typeof turn.id !== 'string' || turn.id.length === 0) {
      throw new Error('codex turn/start response missing turn id')
    }
    if (
      this.threadId !== undefined &&
      payload?.command === undefined &&
      payload?.shell === undefined
    ) {
      this.queue.push({
        type: 'message_anchor',
        role: 'user',
        ...(payload?.clientMessageId !== undefined
          ? { clientMessageId: payload.clientMessageId }
          : {}),
        nativeSession: this.threadId,
        codex: { turnId: turn.id },
      })
    }
    // 本轮的 turn/completed 可能早于 turn/start 响应到达；已结束就不再标记为进行中。
    if (!this.finishedTurnIds.has(turn.id)) this.activeTurnId = turn.id
    this.markTurnStarted(turn.id)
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

  async fork(req: {
    nativeSession: string
    codex?: { turnId: string }
  }): Promise<{ resumeId: string }> {
    if (this.closed) throw new Error('codex adapter is closed')
    const turnId = req.codex?.turnId
    if (turnId === undefined || turnId.length === 0) {
      throw new Error('codex fork requires turnId')
    }
    const settings = modeSettings(this.mode)
    const result = await this.request('thread/fork', {
      threadId: req.nativeSession,
      beforeTurnId: turnId,
      cwd: this.cwd || process.cwd(),
      approvalPolicy: settings.approvalPolicy,
      approvalsReviewer: 'user',
      sandbox: settings.sandbox,
      ...(this.model !== undefined ? { model: this.model } : {}),
    })
    const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
    if (thread === null || typeof thread.id !== 'string' || thread.id.length === 0) {
      throw new Error('codex thread/fork response missing thread id')
    }
    return { resumeId: thread.id }
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse> {
    if (this.closed || this.exitEmitted) throw new Error('codex adapter is closed')
    return this.childHistoryReader.read(req)
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    const targetModel = req.model.trim()
    if (targetModel.length === 0) throw new Error('codex model is empty')
    try {
      await this.request(
        'thread/settings/update',
        {
          threadId: this.threadId,
          model: targetModel,
          ...(req.effort !== undefined ? { reasoningEffort: req.effort } : {}),
        },
        2_000,
      )
    } catch {
      // 某些旧版 app-server 不支持 thread/settings/update 时，保留在本地并于下一轮 turn/start 覆盖生效。
    }
    this.model = targetModel
    if (req.effort !== undefined) this.effort = req.effort
    this.queue.push({
      type: 'model_changed',
      model: targetModel,
      ...(req.effort !== undefined ? { effort: req.effort } : {}),
      ...(req.variant !== undefined ? { variant: req.variant } : {}),
    })
    this.catalogManager.emitSnapshot()
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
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
    if (req.op === 'steer' && this.activeTurnId !== undefined && this.threadId !== undefined) {
      const { item } = this.pendingQueue.requireQueued(req.clientMessageId)
      const input = buildUserInput(
        item.payload.text,
        item.payload.attachments ?? [],
        this.catalogManager.skillMap,
        undefined,
        item.payload.mentions,
      )
      await this.request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.activeTurnId,
        input,
      })
      this.pendingQueue.remove(item)
      this.emitQueue()
      this.queue.push({ type: 'user_message_delivered', clientMessageId: item.clientMessageId })
      return
    }
    throw new Error(`codex adapter does not support queueEdit ${req.op}`)
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (this.closed) throw new Error('codex adapter is closed')
    return this.catalogManager.mcp(req)
  }

  private emitQueue(): void {
    this.queue.push({ type: 'queue', items: this.pendingQueue.toProtocolItems() })
  }

  private async drainNextQueued(): Promise<void> {
    if (this.closed || this.exitEmitted || this.activeTurnId !== undefined) return
    const next = this.pendingQueue.peek()
    if (next === undefined) return
    this.pendingQueue.markSending(next)
    this.emitQueue()
    try {
      await this.dispatchImmediateSend(next.payload)
    } catch (error) {
      this.pendingQueue.remove(next)
      this.emitQueue()
      if (!this.closed && !this.exitEmitted) {
        this.queue.push({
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

  /** 每个轮次只发一次 turn_started，且保证早于该轮的任何其他事件。 */
  private markTurnStarted(turnId: string): void {
    if (turnId.length === 0 || this.startedTurnIds.has(turnId)) return
    this.startedTurnIds.add(turnId)
    this.queue.push({ type: 'turn_started', turnId })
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
    // 仅更新内部模式；下一次 turn/start 带上新的 approvalPolicy / sandboxPolicy。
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
    const send = (threadId: string, turnId: string, ms: number): Promise<unknown> => this.request('turn/interrupt', { threadId, turnId }, ms)
    return this.subagents.interruptTargets(this.subagents.findActiveStopTargets(req.toolId, req.childRef), send, 5_000)
  }

  async close(): Promise<void> {
    if (this.closed) return
    if (!this.exitEmitted) {
      await this.subagents.interruptTargets(this.subagents.activeChildTurns(), (threadId, turnId, ms) => this.request('turn/interrupt', { threadId, turnId }, ms), 800)
    }
    this.closed = true
    this.closing = true
    this.abortCleanup?.()
    this.abortCleanup = null
    const child = this.child
    if (child !== null && !this.exitEmitted) {
      await terminateChildProcess(child, { waitForExit: ms => this.waitForClose(ms), graceMs: CLOSE_GRACE_MS, sigtermMs: SIGTERM_GRACE_MS })
    }
    this.emitExit(child?.exitCode ?? null)
  }

  // -------------------------------------------------------------------------
  // 子进程与行分隔 JSON
  // -------------------------------------------------------------------------

  private async initializeSession(options: EngineStartOptions): Promise<void> {
    try {
      await this.request('initialize', {
        clientInfo: CLIENT_INFO,
        capabilities: { experimentalApi: true },
      })
      this.notify('initialized', {})

      const settings = modeSettings(this.mode)
      const params: Record<string, unknown> = {
        cwd: options.cwd,
        approvalPolicy: settings.approvalPolicy,
        approvalsReviewer: 'user',
        sandbox: settings.sandbox,
      }
      if (this.model !== undefined) params.model = this.model

      const result =
        options.resumeId !== undefined
          ? await this.request('thread/resume', { ...params, threadId: options.resumeId })
          : await this.request('thread/start', params)
      const thread = isRecord(result) && isRecord(result.thread) ? result.thread : null
      if (thread === null || typeof thread.id !== 'string' || thread.id.length === 0) {
        throw new Error('codex thread response missing id')
      }
      this.cwd = options.cwd
      this.threadId = thread.id
      this.queue.push({ type: 'engine_session', resumeId: thread.id })
      if (typeof thread.name === 'string' && thread.name.trim().length > 0) {
        this.titles.noteNativeTitle(thread.name)
      }
      this.catalogManager.emitSnapshot()
      void this.catalogManager.refreshSkills()
      void this.catalogManager.refreshMcpStatus()
    } catch (error) {
      // 启动失败时回收子进程，避免 host 放弃 adapter 后遗留孤儿。
      await this.close().catch(() => undefined)
      throw error
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_CHARS)
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`codex 引擎进程错误：${error.message}`)
    this.rpc.rejectAll(new Error(message))
    if (!this.exitEmitted) this.queue.push({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    this.rpc.flushStdout()
    this.emitExit(code)
  }

  private request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.child === null || this.closed || this.exitEmitted) {
      return Promise.reject(new Error(`codex engine is not running (${method})`))
    }
    return this.rpc.request(method, params, timeoutMs)
  }

  private notify(method: string, params: unknown): void {
    this.rpc.notify(method, params)
  }

  private waitForClose(timeoutMs: number): Promise<boolean> {
    if (this.exitEmitted || this.child === null) return Promise.resolve(true)
    const child = this.child
    return new Promise<boolean>(resolve => {
      let settled = false
      const finish = (closed: boolean): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        child.off('close', onClose)
        resolve(closed)
      }
      const onClose = (): void => finish(true)
      const timer = setTimeout(() => finish(false), timeoutMs)
      child.once('close', onClose)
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
    this.interruptingForSend = false
    this.flushReasoning()
    if (this.pendingQueue.clear()) {
      this.emitQueue()
    }
    if (!this.closing && (code === null || code !== 0)) {
      const detail = this.spawnError !== null ? this.spawnError.message : this.stderrTail.trim()
      const suffix = detail.length > 0 ? `：${detail.slice(-2000)}` : ''
      const label = code === null ? '未知' : String(code)
      this.queue.push({
        type: 'error',
        kind: 'engine',
        message: this.redact(`codex 引擎异常退出（code ${label}）${suffix}`),
      })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
  }

  // -------------------------------------------------------------------------
  // 通知与服务端审批请求映射
  // -------------------------------------------------------------------------

  private handleNotification(method: string, params: unknown): void {
    const record = isRecord(params) ? params : {}
    const notifThreadId =
      typeof record.threadId === 'string' && record.threadId.length > 0
        ? record.threadId
        : method === 'thread/started' &&
            isRecord(record.thread) &&
            typeof record.thread.id === 'string' &&
            record.thread.id.length > 0
          ? record.thread.id
          : undefined
    const isChildThread =
      notifThreadId !== undefined && this.threadId !== undefined && notifThreadId !== this.threadId

    if (this.titles.handleNotification(notifThreadId, method, record)) {
      return
    }

    if (isChildThread) {
      this.subagents.handleNotification(notifThreadId, method, record)
      return
    }

    const notifiedTurnId =
      typeof record.turnId === 'string' && record.turnId.length > 0
        ? record.turnId
        : isRecord(record.turn) && typeof record.turn.id === 'string'
          ? record.turn.id
          : undefined
    if (notifiedTurnId !== undefined) {
      if (!this.finishedTurnIds.has(notifiedTurnId)) this.activeTurnId = notifiedTurnId
      this.markTurnStarted(notifiedTurnId)
    }
    switch (method) {
      case 'item/agentMessage/delta':
        this.flushReasoning()
        if (typeof record.delta === 'string' && record.delta.length > 0) {
          this.deltaText += record.delta
          this.queue.push({ type: 'text_delta', text: record.delta })
        }
        return
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (typeof record.delta === 'string' && record.delta.length > 0) {
          if (this.activeReasoning === null) {
            this.activeReasoning = {
              blockId: `think-${++this.reasoningCounter}`,
              startedAt: Date.now(),
            }
          }
          this.queue.push({
            type: 'reasoning_delta',
            text: record.delta,
            blockId: this.activeReasoning.blockId,
          })
        }
        return
      case 'item/started':
      case 'item/completed': {
        const completed = method === 'item/completed'
        const rawItem = isRecord(record.item) ? record.item : null
        const itemType = rawItem !== null && typeof rawItem.type === 'string' ? rawItem.type : ''
        const itemId = rawItem !== null && typeof rawItem.id === 'string' ? rawItem.id : ''
        if (itemType !== 'reasoning') this.flushReasoning()
        let durationMs: number | undefined
        if (itemId.length > 0) {
          if (!completed) {
            this.itemStartedAt.set(itemId, Date.now())
          } else {
            const startedAt = this.itemStartedAt.get(itemId)
            this.itemStartedAt.delete(itemId)
            this.toolOutputCursors.delete(itemId)
            if (startedAt !== undefined) durationMs = Math.max(0, Date.now() - startedAt)
          }
        }
        this.subagents.trackCollabItem(record, completed)
        this.subagents.trackSubagentActivity(record, completed)
        const mapped = mapCodexItem(record, completed, {
          ...(durationMs !== undefined ? { durationMs } : {}),
        })
        if (mapped.compaction === 'started') {
          this.emitCompactionStarted()
        } else if (mapped.compaction === 'completed') {
          this.emitCompactionCompleted()
        }
        if (mapped.finalAssistantText !== undefined) {
          this.finalAssistantText = mapped.finalAssistantText
        }
        for (const event of mapped.events) this.queue.push(event)
        return
      }
      case 'item/commandExecution/outputDelta': {
        const itemId = typeof record.itemId === 'string' ? record.itemId : ''
        const rawDelta = typeof record.delta === 'string' ? record.delta : ''
        if (itemId.length === 0 || rawDelta.length === 0) return
        const text = this.redact(rawDelta)
        const cursor = this.toolOutputCursors.get(itemId) ?? 0
        this.toolOutputCursors.set(itemId, cursor + Buffer.byteLength(text, 'utf8'))
        this.queue.push({ type: 'tool_output', id: itemId, cursor, text })
        return
      }
      case 'thread/name/updated': {
        this.titles.noteNativeTitle(record.threadName)
        return
      }
      case 'thread/compacted': {
        this.emitCompactionCompleted()
        return
      }
      case 'turn/completed':
        this.onTurnCompleted(record)
        return
      case 'turn/plan/updated': {
        const items = parseCodexPlanUpdate(record)
        if (items !== null) this.queue.push({ type: 'todo', items })
        return
      }
      case 'thread/tokenUsage/updated': {
        const parsed = parseCodexTokenUsage(record)
        if (parsed === null) return
        this.pendingTurnUsage = parsed
        const usedTokens = (parsed.last ?? parsed.total)?.totalTokens
        if (usedTokens !== undefined || parsed.limitTokens !== undefined) {
          this.queue.push({
            type: 'usage',
            context: {
              usedTokens: usedTokens ?? 0,
              ...(parsed.limitTokens !== undefined ? { limitTokens: parsed.limitTokens } : {}),
            },
            ...(this.model !== undefined ? { model: this.model } : {}),
          })
        }
        return
      }
      case 'serverRequest/resolved':
        this.interactions.onServerRequestResolved(record)
        return
      case 'error':
        this.lastError = extractErrorMessage(record)
        return
      default:
        return
    }
  }

  private onTurnCompleted(params: Record<string, unknown>): void {
    this.flushReasoning()
    const turn = isRecord(params.turn) ? params.turn : {}
    const turnId =
      typeof turn.id === 'string' && turn.id.length > 0 ? turn.id : (this.activeTurnId ?? '')
    const status = typeof turn.status === 'string' ? turn.status : 'failed'
    const state: 'completed' | 'interrupted' | 'failed' =
      status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed'

    if (state === 'failed') {
      const message = extractTurnError(turn) ?? this.lastError ?? 'codex 本轮生成失败'
      this.queue.push({
        type: 'error',
        kind: classifyError(message),
        message: this.redact(message),
      })
    }

    if (this.pendingTurnUsage !== null) {
      const { event, nextCommitted } = buildCodexTurnUsageEvent(
        this.pendingTurnUsage,
        this.committedTotalUsage,
        this.model,
      )
      if (event !== undefined) this.queue.push(event)
      this.committedTotalUsage = nextCommitted
      this.pendingTurnUsage = null
    }

    if (this.subagents.hasKnownChildren()) {
      this.subagents.reconcileAll()
    }

    const finalText = this.finalAssistantText.length > 0 ? this.finalAssistantText : this.deltaText
    if (finalText.length > 0) {
      this.queue.push({ type: 'assistant_message', text: finalText })
    }
    const finished: AdapterEvent = {
      type: 'turn_finished',
      turnId,
      state,
      ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
    }
    this.queue.push(finished)
    if (turnId.length > 0) this.finishedTurnIds.add(turnId)
    this.activeTurnId = undefined
    this.finalAssistantText = ''
    this.deltaText = ''
    this.lastError = undefined
    this.itemStartedAt.clear()
    this.toolOutputCursors.clear()
    this.compactionActive = false
    this.manualCompactionPending = false
    this.compactionCompletedInTurn = false

    if (state === 'completed') {
      this.titles.scheduleFallbackIfNeeded(this.firstUserPrompt, finalText)
    }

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
      if (this.pendingQueue.peek()?.delivery === 'interrupt') {
        void this.drainNextQueued()
      }
      return
    }
    if (state === 'failed') {
      this.interruptingForSend = false
      this.autoDrainPaused = true
    }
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
