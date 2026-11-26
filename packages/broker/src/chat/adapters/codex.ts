import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatEngine,
  ChatMode,
  ChatQueueItem,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type EngineAdapter,
  type EngineStartOptions,
  type QueueEditRequest,
  type SendPayload,
  type SetModelRequest,
} from '../contracts.js'
import {
  CLIENT_INFO,
  CLOSE_GRACE_MS,
  CODEX_APP_SERVER_ARGS,
  REQUEST_TIMEOUT_MS,
  SECRET_MIN_LENGTH,
  SIGTERM_GRACE_MS,
  SKILLS_TIMEOUT_MS,
  STDERR_TAIL_CHARS,
  USER_INPUT_REQUEST,
  approvalResult,
  buildCodexApproval,
  buildCodexCatalog,
  buildCodexQuestions,
  buildUserInput,
  classifyError,
  codexQueuePreview,
  diffCodexTokenBucket,
  extractErrorMessage,
  extractTurnError,
  formatCodexQuestionResponse,
  isRecord,
  modeSettings,
  parseCodexMcpServerStatusList,
  parseCodexPlanUpdate,
  parseCodexReviewTarget,
  parseCodexSkillsList,
  parseCodexTokenUsage,
  referencesModelCatalog,
  zeroCodexTokenBucket,
  type CodexPendingQuestion,
  type CodexQueuedItem,
  type CodexSkillEntry,
  type CodexTokenBucket,
  type CodexTokenUsageParsed,
} from './codex/helpers.js'
import { mapCodexItem } from './codex/items.js'
import { CodexRpcTransport } from './codex/rpc.js'
import { CodexSubagentUsageTracker } from './codex/subagents.js'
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

interface PendingApproval {
  id: string | number
  method: string
}

class CodexEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'codex'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc = new CodexRpcTransport({
    onServerRequest: (id, method, params) => this.handleServerRequest(id, method, params),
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
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, CodexPendingQuestion>()
  private child: ChildProcessWithoutNullStreams | null = null
  private stderrTail = ''
  private secretValues: string[] = []
  private threadId: string | undefined
  private cwd = ''
  private mode: ChatMode = 'full-access'
  private model: string | undefined
  private activeTurnId: string | undefined
  private skillsList: CodexSkillEntry[] = []
  private readonly skillMap = new Map<string, CodexSkillEntry>()
  private skillsLoaded = false
  private skillsRefreshPromise: Promise<void> | null = null
  private mcpServers: ChatCatalogMcp[] = []
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private readonly pendingQueue: CodexQueuedItem[] = []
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
    this.committedTotalUsage = options.resumeId === undefined ? zeroCodexTokenBucket() : null
    this.pendingTurnUsage = null
    this.subagents.reset()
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

    if (this.activeTurnId !== undefined) {
      if (payload.delivery === undefined) {
        throw new Error('codex adapter already has an active turn')
      }
      if (payload.delivery === 'steer' && payload.shell === undefined && payload.command === undefined) {
        const input = buildUserInput(payload.text, payload.attachments ?? [], this.skillMap)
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
      const previewSource =
        payload.shell !== undefined
          ? `!${payload.shell.command}`
          : payload.command !== undefined
            ? `/${payload.command.name}${payload.command.args !== undefined && payload.command.args.length > 0 ? ` ${payload.command.args}` : ''}`
            : payload.text
      const item: CodexQueuedItem = {
        clientMessageId: payload.clientMessageId ?? randomUUID(),
        version: 1,
        preview: codexQueuePreview(previewSource),
        delivery: payload.delivery,
        payload: { ...payload },
        state: 'queued',
      }
      if (payload.delivery === 'interrupt') {
        const insertAt = this.pendingQueue.findIndex(entry => entry.delivery !== 'interrupt')
        if (insertAt < 0) this.pendingQueue.push(item)
        else this.pendingQueue.splice(insertAt, 0, item)
        this.autoDrainPaused = false
        this.interruptingForSend = true
        this.emitQueue()
        await this.request('turn/interrupt', {
          threadId: this.threadId,
          turnId: this.activeTurnId,
        }).catch(() => undefined)
        return
      }
      this.pendingQueue.push(item)
      this.autoDrainPaused = false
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
      const skill = this.skillMap.get(cmdName)
      const input =
        skill !== undefined
          ? buildUserInput(cmdArgs, attachments, this.skillMap, skill)
          : buildUserInput(
              `/${cmdName}${cmdArgs.length > 0 ? ` ${cmdArgs}` : ''}`,
              attachments,
              this.skillMap,
            )
      await this.startTurnWithInput(input, payload)
      return
    }

    await this.startTurnWithInput(buildUserInput(payload.text, attachments, this.skillMap), payload)
  }

  private async startTurnWithInput(input: unknown[], payload?: SendPayload): Promise<void> {
    const settings = modeSettings(this.mode)
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input,
      approvalPolicy: settings.approvalPolicy,
      sandboxPolicy: settings.sandboxPolicy,
      ...(this.model !== undefined ? { model: this.model } : {}),
    })
    if (payload?.delivery !== undefined && payload.clientMessageId !== undefined) {
      this.queue.push({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
    }
    const turn = isRecord(result) && isRecord(result.turn) ? result.turn : null
    if (turn === null || typeof turn.id !== 'string' || turn.id.length === 0) {
      throw new Error('codex turn/start response missing turn id')
    }
    // 本轮的 turn/completed 可能早于 turn/start 响应到达；已结束就不再标记为进行中。
    if (!this.finishedTurnIds.has(turn.id)) this.activeTurnId = turn.id
    this.markTurnStarted(turn.id)
  }

  async catalog(): Promise<AdapterCatalog> {
    if (!this.skillsLoaded && this.skillsRefreshPromise !== null) {
      await this.skillsRefreshPromise.catch(() => undefined)
    }
    return buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers)
  }

  async compact(): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    await this.request('thread/compact/start', { threadId: this.threadId })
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
    this.queue.push({
      type: 'model_changed',
      model: targetModel,
      ...(req.effort !== undefined ? { effort: req.effort } : {}),
      ...(req.variant !== undefined ? { variant: req.variant } : {}),
    })
    this.queue.push({
      type: 'catalog',
      catalog: buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers),
    })
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    const index = this.pendingQueue.findIndex(item => item.clientMessageId === req.clientMessageId)
    if (index < 0) {
      throw new Error(`codex adapter has no queued message ${req.clientMessageId}`)
    }
    const item = this.pendingQueue[index]!
    if (item.state !== 'queued') {
      throw new Error(`codex queued message ${req.clientMessageId} is already sending`)
    }
    if (req.op === 'cancel') {
      this.pendingQueue.splice(index, 1)
      if (!this.pendingQueue.some(entry => entry.delivery === 'interrupt')) {
        this.interruptingForSend = false
      }
      this.emitQueue()
      return
    }
    if (req.op === 'replace') {
      const nextText = req.text ?? ''
      item.payload = { ...item.payload, text: nextText }
      item.preview = codexQueuePreview(nextText)
      item.version += 1
      this.emitQueue()
      return
    }
    if (req.op === 'steer' && this.activeTurnId !== undefined && this.threadId !== undefined) {
      const input = buildUserInput(
        item.payload.text,
        item.payload.attachments ?? [],
        this.skillMap,
      )
      await this.request('turn/steer', {
        threadId: this.threadId,
        expectedTurnId: this.activeTurnId,
        input,
      })
      this.pendingQueue.splice(index, 1)
      this.emitQueue()
      this.queue.push({
        type: 'user_message_delivered',
        clientMessageId: item.clientMessageId,
      })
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
    if (req.op === 'toggle') {
      throw new Error('codex adapter does not support mcp toggle')
    }
    if (req.op === 'reconnect') {
      await this.request('config/mcpServer/reload', {})
    }
    const result = await this.request('mcpServerStatus/list', {}, SKILLS_TIMEOUT_MS)
    this.mcpServers = parseCodexMcpServerStatusList(result)
    this.queue.push({
      type: 'catalog',
      catalog: buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers),
    })
    return this.mcpServers.map(item => ({ ...item }))
  }

  private emitQueue(): void {
    const items: ChatQueueItem[] = this.pendingQueue.map(item => ({
      clientMessageId: item.clientMessageId,
      preview: item.preview,
      delivery: item.delivery,
      state: item.state,
      version: item.version,
      actions: item.state === 'queued' ? ['cancel', 'replace', 'steer'] : [],
    }))
    this.queue.push({ type: 'queue', items })
  }

  private async drainNextQueued(): Promise<void> {
    if (this.closed || this.exitEmitted || this.activeTurnId !== undefined) return
    const next = this.pendingQueue[0]
    if (next === undefined) return
    next.state = 'sending'
    this.emitQueue()
    try {
      await this.dispatchImmediateSend(next.payload)
    } catch (error) {
      const idx = this.pendingQueue.indexOf(next)
      if (idx >= 0) this.pendingQueue.splice(idx, 1)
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
    const idx = this.pendingQueue.indexOf(next)
    if (idx >= 0) this.pendingQueue.splice(idx, 1)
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
    if (this.pendingQueue.length > 0) this.autoDrainPaused = true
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
    const entry = this.pendingApprovals.get(nativeRef)
    if (entry === undefined) {
      throw new Error(`codex adapter has no pending approval ${nativeRef}`)
    }
    this.pendingApprovals.delete(nativeRef)
    if (!this.writeLine({ id: entry.id, result: approvalResult(entry.method, decision) })) {
      throw new AdapterConfirmError('not-sent', 'failed to answer codex approval')
    }
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const entry = this.pendingQuestions.get(nativeRef)
    if (entry === undefined) {
      throw new AdapterConfirmError('not-sent', `codex adapter has no pending question ${nativeRef}`)
    }
    this.pendingQuestions.delete(nativeRef)
    if (!this.writeLine({ id: entry.id, result: formatCodexQuestionResponse(entry, response) })) {
      if (!this.closed && !this.exitEmitted) this.pendingQuestions.set(nativeRef, entry)
      throw new AdapterConfirmError('not-sent', 'failed to answer codex question')
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true
    this.closing = true
    this.abortCleanup?.()
    this.abortCleanup = null
    const child = this.child
    if (child !== null && !this.exitEmitted) {
      await terminateChildProcess(child, {
        waitForExit: ms => this.waitForClose(ms),
        graceMs: CLOSE_GRACE_MS,
        sigtermMs: SIGTERM_GRACE_MS,
      })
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
      this.queue.push({
        type: 'catalog',
        catalog: buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers),
      })
      void this.refreshSkills()
      void this.refreshMcpStatus()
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

  private refreshSkills(): Promise<void> {
    if (this.skillsRefreshPromise !== null) return this.skillsRefreshPromise
    const promise = this.request(
      'skills/list',
      this.cwd.length > 0 ? { cwds: [this.cwd] } : {},
      SKILLS_TIMEOUT_MS,
    )
      .then(result => {
        if (this.closed || this.exitEmitted) return
        const next = parseCodexSkillsList(result)
        this.skillsLoaded = true
        const prevJson = JSON.stringify(this.skillsList)
        this.skillsList = next
        this.skillMap.clear()
        for (const skill of next) this.skillMap.set(skill.name, skill)
        if (JSON.stringify(next) !== prevJson) {
          this.queue.push({
            type: 'catalog',
            catalog: buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers),
          })
        }
      })
      .catch(() => {
        this.skillsLoaded = true
      })
      .finally(() => {
        if (this.skillsRefreshPromise === promise) this.skillsRefreshPromise = null
      })
    this.skillsRefreshPromise = promise
    return promise
  }

  private async refreshMcpStatus(): Promise<void> {
    try {
      const result = await this.request('mcpServerStatus/list', {}, SKILLS_TIMEOUT_MS)
      if (this.closed || this.exitEmitted) return
      const next = parseCodexMcpServerStatusList(result)
      if (JSON.stringify(next) === JSON.stringify(this.mcpServers)) return
      this.mcpServers = next
      this.queue.push({
        type: 'catalog',
        catalog: buildCodexCatalog(this.skillsList, this.model, this.mode, this.mcpServers),
      })
    } catch {
      // 某些旧版 app-server 或无 MCP 配置时静默降级。
    }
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

  private writeLine(message: unknown): boolean {
    return this.rpc.writeLine(message)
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
    this.rpc.detach()
    this.rpc.rejectAll(new Error('codex engine exited'))
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()
    this.interruptingForSend = false
    this.flushReasoning()
    if (this.pendingQueue.length > 0) {
      this.pendingQueue.length = 0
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
        const itemType = isRecord(record.item) && typeof record.item.type === 'string' ? record.item.type : ''
        if (itemType !== 'reasoning') this.flushReasoning()
        this.subagents.trackCollabItem(record, completed)
        const mapped = mapCodexItem(record, completed)
        if (mapped.finalAssistantText !== undefined) {
          this.finalAssistantText = mapped.finalAssistantText
        }
        for (const event of mapped.events) this.queue.push(event)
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
        this.onServerRequestResolved(record)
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
      const parsed = this.pendingTurnUsage
      const turn =
        this.committedTotalUsage !== null &&
        parsed.total !== undefined &&
        parsed.total.totalTokens >= this.committedTotalUsage.totalTokens
          ? diffCodexTokenBucket(parsed.total, this.committedTotalUsage)
          : (parsed.last ?? parsed.total)
      const usedTokens = (parsed.last ?? parsed.total)?.totalTokens
      const context =
        usedTokens !== undefined || parsed.limitTokens !== undefined
          ? {
              usedTokens: usedTokens ?? 0,
              ...(parsed.limitTokens !== undefined ? { limitTokens: parsed.limitTokens } : {}),
            }
          : undefined
      if (turn !== undefined && turn.totalTokens > 0) {
        this.queue.push({
          type: 'usage',
          turn,
          ...(context !== undefined ? { context } : {}),
          ...(this.model !== undefined ? { model: this.model } : {}),
        })
      }
      if (parsed.total !== undefined) this.committedTotalUsage = parsed.total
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

    if (this.closed || this.exitEmitted || this.pendingQueue.length === 0) {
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
      if (this.pendingQueue[0]?.delivery === 'interrupt') {
        void this.drainNextQueued()
      }
      return
    }
    if (state === 'failed') {
      this.interruptingForSend = false
      this.autoDrainPaused = true
    }
  }

  private onServerRequestResolved(params: Record<string, unknown>): void {
    const requestId = params.requestId
    if (typeof requestId !== 'string' && typeof requestId !== 'number') return
    const key = String(requestId)
    if (this.pendingApprovals.delete(key)) {
      this.queue.push({ type: 'approval_cancelled', nativeRef: key })
      return
    }
    if (this.pendingQuestions.delete(key)) {
      this.queue.push({ type: 'question_cancelled', nativeRef: key })
    }
  }

  private handleServerRequest(id: string | number, method: string, params: unknown): void {
    const record = isRecord(params) ? params : {}
    const key = String(id)
    if (method === USER_INPUT_REQUEST) {
      const built = buildCodexQuestions(record)
      if (built === null) {
        this.writeLine({ id, result: { answers: {} } })
        return
      }
      this.pendingQuestions.set(key, { id, ...built })
      this.queue.push({
        type: 'question',
        nativeRef: key,
        ownerRef: this.threadId ?? 'codex-thread',
        questions: built.questions,
      })
      return
    }
    const approval = buildCodexApproval(key, method, record)
    if (approval === null) {
      // 非审批/非提问类服务端请求（如 MCP elicitation）当前不支持：显式回错误，避免引擎悬挂。
      this.writeLine({
        id,
        error: { code: -32601, message: `unsupported server request: ${method}` },
      })
      return
    }
    this.pendingApprovals.set(key, { id, method })
    this.queue.push(approval)
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secretValues)
  }
}

export function createCodexAdapter(): EngineAdapter {
  return new CodexEngineAdapter()
}
