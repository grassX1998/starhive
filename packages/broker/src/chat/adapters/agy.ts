import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type {
  ChatApprovalDecision,
  ChatCatalogCommand,
  ChatCatalogModel,
  ChatEngine,
  ChatMode,
  ChatQueueItem,
  ChatToolDetail,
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
import { buildPlanEnv } from '../host/planWatcher.js'
import { terminateChildProcess } from './shared/process.js'
import { applyExtraPathDirs, collectSecretValues, redactSecrets } from './shared/redactor.js'
import {
  AGY_ARGS,
  AGY_FEATURES,
  AGY_MODES,
  AGY_SLASH_ESCAPE,
  CLIENT_INFO,
  CLOSE_GRACE_MS,
  PROTOCOL_VERSION,
  SIGTERM_GRACE_MS,
  STDERR_TAIL_CHARS,
  SUMMARY_LIMIT,
  buildAgyQuestions,
  buildAgySendText,
  classifyError,
  classifyWarning,
  composeAgyInstructions,
  contentText,
  currentModelFromOptions,
  diffOf,
  escapeLeadingSlash,
  formatAgyQuestionAnswer,
  isAgyMode,
  isAgyNativeMode,
  isRecord,
  modeOf,
  nonNegativeInt,
  parseAgyPlanEntries,
  parseAvailableCommands,
  positiveInt,
  queuePreview,
  readImageBlocks,
  safeJson,
  stringField,
  supportsSystemPromptAppend,
  toolOutput,
  toolPresentation,
  toolStatus,
  truncate,
  usageFromResult,
  withCwd,
  type ActiveTurn,
  type AgyPendingQuestion,
  type AgyQueuedItem,
  type PendingPermission,
  type ToolState,
} from './agy/helpers.js'
import { AgyRpcTransport } from './agy/rpc.js'

export { AGY_SLASH_ESCAPE, classifyWarning, escapeLeadingSlash }

class AgyEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'agy'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly rpc = new AgyRpcTransport({
    onServerRequest: (id, method, params) => this.handleServerRequest(id, method, params),
    onNotification: (method, params) => this.handleNotification(method, params),
    redact: text => this.redact(text),
  })
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly pendingQuestions = new Map<string, AgyPendingQuestion>()
  private readonly emittedQuestionIds = new Set<string>()
  private readonly tools = new Map<string, ToolState>()
  private child: ChildProcessWithoutNullStreams | null = null
  private stderrTail = ''
  private secretValues: string[] = []
  private turnCounter = 0
  private sessionId: string | undefined
  /** 逻辑模式（对外公布，可为适配层 `bypassPermissions`）。 */
  private mode: ChatMode = 'default'
  /** 引擎会话实际处于的原生模式（`session/set_mode` / `current_mode_update` 维护）。 */
  private engineMode: ChatMode = 'default'
  private models: ChatCatalogModel[] = []
  private commands: ChatCatalogCommand[] = []
  private currentModel: string | undefined
  private active: ActiveTurn | null = null
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
  private lastTodoSig = ''
  /** 适配层待发送队列（ACP session/prompt 一次仅一轮；轮末按序出队，支持 cancel/replace/interrupt）。 */
  private readonly pendingQueue: AgyQueuedItem[] = []
  /** 正在为「立即发送」取消当前轮：当前轮以 cancelled 结束后立刻派发队首 interrupt 项。 */
  private interruptingForSend = false
  /** 用户主动停止后暂停自动出队，避免排队的旧消息继续自动发送。 */
  private autoDrainPaused = false
  /** 会话建立完成前不推 catalog（启动末尾统一推一次）。 */
  private ready = false
  private closing = false
  private closed = false
  private exitEmitted = false
  private spawnError: Error | null = null
  private abortCleanup: (() => void) | null = null

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('agy adapter already started')
    if (options.signal.aborted) throw new Error('agy adapter aborted before start')

    this.mode = options.mode
    this.secretValues = collectSecretValues(options.runtime.env)

    const agyEnv: NodeJS.ProcessEnv = { ...process.env, ...options.runtime.env, ...buildPlanEnv(options.chatId, options.planDir) }
    applyExtraPathDirs(agyEnv, options.runtime.extraPathDirs)
    const child = spawn(options.runtime.binPath, AGY_ARGS, { cwd: options.cwd, env: agyEnv, stdio: 'pipe' })
    this.child = child
    this.rpc.attach(child)
    child.stdout.on('data', (chunk: Buffer) => this.rpc.onStdout(chunk))
    child.stderr.on('data', (chunk: Buffer) => this.onStderr(chunk))
    child.stdin.on('error', () => undefined)
    child.on('error', (error: Error) => this.onProcessError(error))
    child.on('close', (code: number | null) => this.onProcessClose(code))

    const onAbort = (): void => {
      void this.close()
    }
    options.signal.addEventListener('abort', onAbort, { once: true })
    this.abortCleanup = () => options.signal.removeEventListener('abort', onAbort)

    try {
      await this.initializeSession(options)
    } catch (error) {
      // 启动失败时回收子进程，避免 host 放弃 adapter 后遗留孤儿。
      await this.close().catch(() => undefined)
      throw error
    }
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    if (payload.shell !== undefined) {
      // catalog 未公布 shell，host 不会转发；兜底拒绝。
      throw new Error('agy adapter does not accept shell input')
    }
    if (payload.delivery === 'steer' || payload.delivery === 'next') {
      throw new Error(`agy adapter does not support delivery ${payload.delivery}`)
    }

    const attachments = payload.attachments ?? []
    const text = buildAgySendText(payload)
    const hasImages = attachments.some(item => item.kind === 'image' && item.mimeType !== undefined)
    if (text.length === 0 && !hasImages) throw new Error('agy prompt is empty')

    this.cancelQuestions()
    await this.dispatchSend(payload)
  }

  private async dispatchSend(payload: SendPayload): Promise<void> {
    if (this.active !== null) {
      if (payload.delivery === undefined) {
        throw new Error('agy adapter already has an active turn')
      }
      const previewSource =
        payload.command !== undefined
          ? `/${payload.command.name}${payload.command.args !== undefined && payload.command.args.length > 0 ? ` ${payload.command.args}` : ''}`
          : payload.text
      const item: AgyQueuedItem = {
        clientMessageId: payload.clientMessageId ?? randomUUID(),
        version: 1,
        preview: queuePreview(previewSource),
        delivery: payload.delivery,
        payload: { ...payload },
        state: 'queued',
      }
      if (payload.delivery === 'interrupt') {
        // 立即发送：插在普通排队项之前（紧随已有 interrupt 项），恢复自动出队并取消当前轮。
        const insertAt = this.pendingQueue.findIndex(entry => entry.delivery !== 'interrupt')
        if (insertAt < 0) this.pendingQueue.push(item)
        else this.pendingQueue.splice(insertAt, 0, item)
        this.autoDrainPaused = false
        this.interruptingForSend = true
        this.emitQueue()
        this.cancelActiveTurn()
        return
      }
      // 排队：追加到队尾；若之前处于暂停状态，新排队表示用户希望继续执行。
      this.pendingQueue.push(item)
      this.autoDrainPaused = false
      this.emitQueue()
      return
    }

    this.autoDrainPaused = false
    await this.startTurn(payload)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    const pending = this.pendingQuestions.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError('not-sent', '问题已失效或已被回答')
    }
    this.pendingQuestions.delete(nativeRef)
    if (response.status === 'cancelled') return
    const text = formatAgyQuestionAnswer(pending.questions, response.answers ?? {})
    if (text.length === 0) return
    try {
      await this.dispatchSend({
        text,
        ...(this.active !== null ? { delivery: 'queue' as const } : {}),
      })
    } catch (error) {
      if (!this.closed && !this.exitEmitted) this.pendingQuestions.set(nativeRef, pending)
      throw new AdapterConfirmError('not-sent', `问题回答未发出：${(error as Error).message}`)
    }
  }

  async interrupt(): Promise<void> {
    this.interruptingForSend = false
    if (this.pendingQueue.length > 0) this.autoDrainPaused = true
    if (this.sessionId === undefined || this.active === null) return
    this.cancelActiveTurn()
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    const index = this.pendingQueue.findIndex(item => item.clientMessageId === req.clientMessageId)
    if (index < 0) {
      throw new Error(`agy adapter has no queued message ${req.clientMessageId}`)
    }
    const item = this.pendingQueue[index]!
    if (item.state !== 'queued') {
      throw new Error(`agy queued message ${req.clientMessageId} is already sending`)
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
      item.preview = queuePreview(nextText)
      item.version += 1
      this.emitQueue()
      return
    }
    throw new Error(`agy adapter does not support queueEdit ${req.op}`)
  }

  private cancelActiveTurn(): void {
    if (this.sessionId === undefined || this.active === null) return
    this.cancelPermissions()
    if (!this.writeLine({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: this.sessionId } })) {
      throw new Error('agy session/cancel 写入失败')
    }
  }

  private async startTurn(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('agy adapter is closed')
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    if (this.active !== null) throw new Error('agy adapter already has an active turn')

    const attachments = payload.attachments ?? []
    const prompt: unknown[] = []
    const text = buildAgySendText(payload)
    if (text.length > 0) prompt.push({ type: 'text', text })
    prompt.push(...(await readImageBlocks(attachments)))
    if (prompt.length === 0) throw new Error('agy prompt is empty')
    if (this.closed) throw new Error('agy adapter is closed')

    const turnId = `turn-${++this.turnCounter}`
    const turn: ActiveTurn = { turnId, text: '' }
    this.active = turn
    let finished: Promise<unknown>
    try {
      // 送达口径（A5）：session/prompt 请求写入 stdin 的回调成功；结果在本轮结束时才返回。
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
      result => this.finishTurn(turn, result, undefined),
      (error: Error) => this.finishTurn(turn, undefined, error),
    )
  }

  private emitQueue(): void {
    const items: ChatQueueItem[] = this.pendingQueue.map(item => ({
      clientMessageId: item.clientMessageId,
      preview: item.preview,
      delivery: item.delivery,
      state: item.state,
      version: item.version,
      actions: item.state === 'queued' ? ['cancel', 'replace'] : [],
    }))
    this.queue.push({ type: 'queue', items })
  }

  private async drainNextQueued(): Promise<void> {
    if (this.closed || this.exitEmitted || this.active !== null) return
    const next = this.pendingQueue[0]
    if (next === undefined) return
    next.state = 'sending'
    this.emitQueue()
    try {
      await this.startTurn(next.payload)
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

  async setMode(mode: ChatMode): Promise<void> {
    if (!isAgyMode(mode)) throw new Error(`mode ${mode} is not supported by agy`)
    if (mode === this.mode) return
    if (this.sessionId !== undefined && isAgyNativeMode(mode) && mode !== this.engineMode) {
      // 原生模式切换：引擎回 current_mode_update 时推 catalog，此处不重复推。
      await this.request('session/set_mode', { sessionId: this.sessionId, modeId: mode })
      this.engineMode = mode
      this.mode = mode
      return
    }
    this.mode = mode
    // 无引擎回执（bypassPermissions，或引擎已处于目标原生模式）：主动补发一次目录。
    if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.sessionId === undefined) throw new Error('agy adapter is not started')
    await this.request('session/set_model', { sessionId: this.sessionId, modelId: req.model })
    this.updateCurrentModel(req.model)
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision): Promise<void> {
    const pending = this.pendingPermissions.get(nativeRef)
    if (pending === undefined) {
      throw new AdapterConfirmError('not-sent', `agy adapter has no pending approval ${nativeRef}`)
    }
    const optionId = decision === 'once' ? pending.allowOptionId : decision === 'reject' ? pending.rejectOptionId : undefined
    if (optionId === undefined) {
      throw new AdapterConfirmError('not-sent', `agy 审批不支持 ${decision}`)
    }
    this.pendingPermissions.delete(nativeRef)
    try {
      await this.rpc.writeLineAwait({
        jsonrpc: '2.0',
        id: pending.id,
        result: { outcome: { outcome: 'selected', optionId } },
      })
    } catch (error) {
      if (!this.closed && !this.exitEmitted) this.pendingPermissions.set(nativeRef, pending)
      throw new AdapterConfirmError('not-sent', `审批回传未发出：${(error as Error).message}`)
    }
  }

  async catalog(): Promise<AdapterCatalog> {
    return this.catalogSnapshot()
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
  // 会话建立
  // -------------------------------------------------------------------------

  private async initializeSession(options: EngineStartOptions): Promise<void> {
    const init = await this.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: CLIENT_INFO,
    })
    const mcpServers = options.runtime.mcpServers ?? []
    const instructions = composeAgyInstructions(options.runtime.instructions, options.planDir, options.runtime.env)
    const appendSupported = supportsSystemPromptAppend(init)

    let result: unknown
    let sessionId: string | undefined
    if (options.resumeId !== undefined) {
      try {
        result = await this.request('session/resume', { sessionId: options.resumeId, cwd: options.cwd, mcpServers })
        sessionId = options.resumeId
      } catch (error) {
        this.queue.push({
          type: 'notice',
          level: 'warn',
          code: 'agy_resume_failed',
          message: this.redact(`无法恢复 Antigravity 会话，已新建会话：${(error as Error).message}`).slice(0, 2000),
        })
      }
    }
    if (sessionId === undefined) {
      const params: Record<string, unknown> = { cwd: options.cwd, mcpServers }
      if (instructions.length > 0 && appendSupported) {
        params._meta = { antigravity: { systemPrompt: { append: instructions } } }
      }
      result = await this.request('session/new', params)
      const record = isRecord(result) ? result : {}
      if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
        throw new Error('agy session/new response missing sessionId')
      }
      sessionId = record.sessionId
    }
    this.sessionId = sessionId
    this.applySessionState(result)
    this.queue.push({ type: 'engine_session', resumeId: sessionId })

    this.engineMode = modeOf(result) ?? 'default'
    if (isAgyNativeMode(this.mode) && this.mode !== this.engineMode) {
      await this.request('session/set_mode', { sessionId, modeId: this.mode }).then(
        () => {
          this.engineMode = this.mode
        },
        (error: Error) => {
          this.queue.push({
            type: 'notice',
            level: 'warn',
            code: 'agy_mode_restore_failed',
            message: this.redact(`恢复模式 ${this.mode} 失败：${error.message}`).slice(0, 2000),
          })
        },
      )
    }
    const model = options.model
    if (model !== undefined && model !== this.currentModel) {
      try {
        await this.request('session/set_model', { sessionId, modelId: model })
        this.updateCurrentModel(model, false)
      } catch (error) {
        this.queue.push({
          type: 'notice',
          level: 'warn',
          code: 'agy_model_restore_failed',
          message: this.redact(`恢复模型 ${model} 失败：${(error as Error).message}`).slice(0, 2000),
        })
      }
    }
    this.ready = true
    this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  private applySessionState(result: unknown): void {
    const record = isRecord(result) ? result : {}
    const models = isRecord(record.models) ? record.models : {}
    const available = Array.isArray(models.availableModels) ? models.availableModels.filter(isRecord) : []
    const seen = new Set<string>()
    this.models = []
    for (const entry of available) {
      const id = typeof entry.modelId === 'string' ? entry.modelId.slice(0, 200) : ''
      if (id.length === 0 || seen.has(id)) continue
      seen.add(id)
      this.models.push({
        id,
        ...(typeof entry.name === 'string' && entry.name.length > 0 ? { label: entry.name.slice(0, 200) } : {}),
      })
      if (this.models.length >= 256) break
    }
    if (typeof models.currentModelId === 'string' && models.currentModelId.length > 0) {
      this.currentModel = models.currentModelId.slice(0, 200)
      if (!seen.has(this.currentModel) && this.models.length < 256) this.models.push({ id: this.currentModel })
    }
  }

  private catalogSnapshot(): AdapterCatalog {
    return {
      features: [...AGY_FEATURES],
      ...(this.commands.length > 0 ? { commands: this.commands.map(command => ({ ...command })) } : {}),
      models: this.models.map(model => ({ ...model })),
      ...(this.currentModel !== undefined ? { current: { model: this.currentModel, mode: this.mode } } : {}),
    }
  }

  private updateCurrentModel(model: string, publish = true): void {
    if (model === this.currentModel) return
    this.currentModel = model
    if (!this.models.some(entry => entry.id === model) && this.models.length < 256) this.models.push({ id: model })
    if (publish && this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
  }

  // -------------------------------------------------------------------------
  // 子进程与行分隔 JSON-RPC
  // -------------------------------------------------------------------------

  private onStderr(chunk: Buffer): void {
    this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_CHARS)
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`agy 引擎进程错误：${error.message}`)
    this.rpc.rejectAllRequests(new Error(message))
    if (!this.exitEmitted) this.queue.push({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    this.rpc.flushStdout()
    this.emitExit(code)
  }

  private request(method: string, params: unknown): Promise<unknown> {
    return this.rpc.request(method, params, !this.closed && !this.exitEmitted)
  }

  private requestDelivered(method: string, params: unknown): Promise<{ result: Promise<unknown> }> {
    return this.rpc.requestDelivered(method, params, !this.closed && !this.exitEmitted)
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
    this.rpc.markClosed()
    this.rpc.rejectAllRequests(new Error('agy engine exited'))
    this.pendingPermissions.clear()
    this.pendingQuestions.clear()
    this.emittedQuestionIds.clear()
    this.interruptingForSend = false
    this.flushReasoning()
    for (const [id, state] of this.tools) {
      if (state.reported !== 'running') continue
      const presentation = toolPresentation(state, undefined, undefined)
      this.queue.push({
        type: 'tool_call',
        id,
        name: truncate(state.name, 128),
        status: 'failed',
        summary: this.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
        output: '引擎已退出，任务未完成',
        ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
        ...(presentation.detail !== undefined ? { detail: this.redactDetail(presentation.detail) } : {}),
      })
    }
    this.tools.clear()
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
        message: this.redact(`agy 引擎异常退出（code ${label}）${suffix}`),
      })
    }
    this.queue.push({ type: 'exited', code })
    this.queue.close()
  }

  // -------------------------------------------------------------------------
  // session/update 映射
  // -------------------------------------------------------------------------

  private handleNotification(method: string, params: unknown): void {
    if (method !== 'session/update' || !isRecord(params)) return
    if (this.sessionId !== undefined && params.sessionId !== this.sessionId) return
    const update = isRecord(params.update) ? params.update : null
    if (update === null) return
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        this.flushReasoning()
        const text = contentText(update.content)
        if (text.length === 0) return
        if (this.active !== null) this.active.text += text
        this.queue.push({ type: 'text_delta', text })
        return
      }
      case 'agent_thought_chunk': {
        const text = contentText(update.content)
        if (text.length > 0) {
          if (this.activeReasoning === null) {
            this.activeReasoning = {
              blockId: `think-${++this.reasoningCounter}`,
              startedAt: Date.now(),
            }
          }
          this.queue.push({
            type: 'reasoning_delta',
            text,
            blockId: this.activeReasoning.blockId,
          })
        }
        return
      }
      case 'tool_call':
      case 'tool_call_update':
        this.onToolCall(update)
        return
      case 'usage_update': {
        const used = nonNegativeInt(update.used)
        if (used === undefined) return
        const size = positiveInt(update.size)
        this.queue.push({
          type: 'usage',
          context: { usedTokens: used, ...(size !== undefined ? { limitTokens: size } : {}) },
          ...(this.currentModel !== undefined ? { model: this.currentModel } : {}),
        })
        return
      }
      case 'session_info_update': {
        const title = typeof update.title === 'string' ? update.title.trim().slice(0, 200) : ''
        if (title.length > 0) this.queue.push({ type: 'title', title })
        return
      }
      case 'current_mode_update': {
        const modeId = update.currentModeId
        if (typeof modeId !== 'string' || !isAgyNativeMode(modeId) || modeId === this.engineMode) return
        this.engineMode = modeId
        // 逻辑模式为 bypassPermissions 时保留适配层模式，只记引擎原生模式。
        if (this.mode !== modeId && isAgyNativeMode(this.mode)) {
          this.mode = modeId
          if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
        }
        return
      }
      case 'config_option_update': {
        const model = currentModelFromOptions(update.configOptions, this.models)
        if (model !== undefined) this.updateCurrentModel(model)
        return
      }
      case 'available_commands_update': {
        const next = parseAvailableCommands(update.availableCommands)
        if (JSON.stringify(next) === JSON.stringify(this.commands)) return
        this.commands = next
        if (this.ready) this.queue.push({ type: 'catalog', catalog: this.catalogSnapshot() })
        return
      }
      case 'plan': {
        if (!Array.isArray(update.entries)) return
        this.emitTodo(parseAgyPlanEntries(update.entries))
        return
      }
      default:
        // user_message_chunk（只在 load 回放）等忽略。
        return
    }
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

  private onToolCall(update: Record<string, unknown>): void {
    const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
    if (id.length === 0) return
    const previous = this.tools.get(id)
    if (previous === undefined) this.flushReasoning()
    const rawInput = isRecord(update.rawInput)
      ? update.rawInput
      : isRecord(update.args)
        ? update.args
        : (previous?.rawInput ?? {})
    const locations = Array.isArray(update.locations) ? update.locations.filter(isRecord) : []
    const location = locations.find(item => typeof item.path === 'string')
    const state: ToolState = {
      name: typeof update.name === 'string' && update.name.length > 0 ? update.name : (previous?.name ?? 'tool'),
      kind: typeof update.kind === 'string' && update.kind.length > 0 ? update.kind : (previous?.kind ?? 'other'),
      title: typeof update.title === 'string' && update.title.length > 0 ? update.title : (previous?.title ?? ''),
      rawInput,
      path: typeof location?.path === 'string' ? location.path : (previous?.path ?? stringField(rawInput.Path)),
      reported: previous?.reported,
    }
    this.tools.set(id, state)

    // Antigravity 的 update_steps 可能以工具调用形式出现（不一定同步发 ACP sessionUpdate: 'plan'）：
    // 直接映射为标准 todo 列表，确保右侧 PLAN 面板实时展示当前执行步骤。
    if (state.name.toLowerCase() === 'update_steps' && Array.isArray(rawInput.steps)) {
      const items = parseAgyPlanEntries(rawInput.steps)
      if (items.length > 0) this.emitTodo(items)
    }

    // Antigravity 的 ask_question 以 tool_call(in_progress/pending) 推送并在 turn 结束后等待用户回复：
    // 直接转为标准问题卡，并避免把 ask_question 留在 running 状态被后台任务条误判。
    if (state.name.toLowerCase() === 'ask_question') {
      const questions = buildAgyQuestions(rawInput)
      if (questions !== null && !this.emittedQuestionIds.has(id)) {
        this.emittedQuestionIds.add(id)
        this.pendingQuestions.set(id, { toolCallId: id, questions })
        this.queue.push({
          type: 'question',
          nativeRef: id,
          ownerRef: this.sessionId ?? 'agy-session',
          questions,
        })
      }
      if (state.reported !== 'succeeded') {
        state.reported = 'succeeded'
        this.queue.push({
          type: 'tool_call',
          id,
          name: truncate(state.name, 128),
          status: 'succeeded',
          summary: '等待用户回答问题',
          kind: 'question',
        })
      }
      this.tools.delete(id)
      return
    }

    const status = toolStatus(update.status)
    if (status === state.reported) return
    state.reported = status
    const content = Array.isArray(update.content) ? update.content.filter(isRecord) : []
    const diffs = content.filter(item => item.type === 'diff' && typeof item.path === 'string')
    const counts = diffs.map(item => diffOf(item))
    const presentation = toolPresentation(state, update.rawOutput, counts[0])
    const output = status === 'succeeded' || status === 'failed' ? toolOutput(update.rawOutput, content) : undefined

    this.queue.push({
      type: 'tool_call',
      id,
      name: truncate(state.name, 128),
      status,
      summary: this.redact(truncate(presentation.summary, SUMMARY_LIMIT)),
      ...(Object.keys(rawInput).length > 0 ? { input: this.redact(safeJson(rawInput)) } : {}),
      ...(output !== undefined && output.length > 0 ? { output: this.redact(output) } : {}),
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: this.redactDetail(presentation.detail) } : {}),
    })
    if (status === 'succeeded') {
      for (const diff of counts) {
        this.queue.push({ type: 'file_diff', path: diff.path, added: diff.added, removed: diff.removed, patch: diff.patch })
      }
    }
    if (status === 'succeeded' || status === 'failed') this.tools.delete(id)
  }

  // -------------------------------------------------------------------------
  // 轮次结束
  // -------------------------------------------------------------------------

  private finishTurn(turn: ActiveTurn, result: unknown, error: Error | undefined): void {
    if (this.active !== turn) return
    this.active = null
    this.flushReasoning()
    this.cancelPermissions()
    if (this.exitEmitted) return

    const record = isRecord(result) ? result : {}
    const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
    const usage = isRecord(record.usage) ? usageFromResult(record.usage) : undefined
    if (usage !== undefined) {
      this.queue.push({ type: 'usage', ...usage, ...(this.currentModel !== undefined ? { model: this.currentModel } : {}) })
    }

    const text = turn.text
    if (text.length > 0) this.queue.push({ type: 'assistant_message', text })

    let state: 'completed' | 'interrupted' | 'failed'
    if (error !== undefined) {
      if (this.interruptingForSend) {
        state = 'interrupted'
      } else {
        this.queue.push({ type: 'error', kind: classifyError(error.message), message: this.redact(error.message) })
        state = 'failed'
      }
    } else if (stopReason === 'cancelled') {
      state = 'interrupted'
    } else if (stopReason === 'refusal') {
      this.queue.push({ type: 'error', kind: 'engine', message: 'agy 拒绝了本轮请求' })
      state = 'failed'
    } else if (usage === undefined && text.trimStart().startsWith('⚠')) {
      // A2：未登录 / 配额耗尽不报 JSON-RPC 错误，只有 ⚠ 文本 + 无 usage 的 end_turn。
      const warning = this.redact(text.trim()).slice(0, 2000)
      const kind = classifyWarning(warning)
      if (kind === 'quota') {
        this.queue.push({ type: 'error', kind: 'engine', message: warning })
        this.queue.push({ type: 'notice', level: 'warn', code: 'agy_quota', message: warning })
      } else {
        this.queue.push({ type: 'error', kind: kind === 'auth' ? 'auth' : 'engine', message: warning })
      }
      state = 'failed'
    } else {
      state = 'completed'
    }
    this.queue.push({
      type: 'turn_finished',
      turnId: turn.turnId,
      state,
      ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
    })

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

  // -------------------------------------------------------------------------
  // 服务端请求（审批）
  // -------------------------------------------------------------------------

  private handleServerRequest(id: string | number, method: string, params: unknown): void {
    if (method !== 'session/request_permission' || !isRecord(params)) {
      // fs / terminal 未声明能力，其余服务端请求不支持：显式回错误，避免引擎悬挂。
      this.writeLine({ jsonrpc: '2.0', id, error: { code: -32601, message: `unsupported request: ${method}` } })
      return
    }
    const options = Array.isArray(params.options) ? params.options.filter(isRecord) : []
    const optionOf = (kind: string): string | undefined => {
      const option = options.find(item => item.kind === kind && typeof item.optionId === 'string')
      return option?.optionId as string | undefined
    }
    const allowOptionId = optionOf('allow_once')
    const rejectOptionId = optionOf('reject_once')
    // bypassPermissions（适配层模式）：直接选 allow_once，不向用户弹审批；
    // 等价 CLI `--dangerously-skip-permissions`。无 allow_once 时退回正常审批流。
    if (this.mode === 'bypassPermissions' && allowOptionId !== undefined) {
      this.writeLine({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'selected', optionId: allowOptionId } } })
      return
    }
    const key = `${typeof id}:${String(id)}`
    if (allowOptionId === undefined && rejectOptionId === undefined) {
      this.writeLine({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } })
      return
    }
    this.pendingPermissions.set(key, { id, allowOptionId, rejectOptionId })

    const toolCall = isRecord(params.toolCall) ? params.toolCall : {}
    const rawInput = isRecord(toolCall.rawInput) ? toolCall.rawInput : isRecord(toolCall.args) ? toolCall.args : {}
    const toolKind = typeof toolCall.kind === 'string' ? toolCall.kind : 'other'
    const name = typeof toolCall.name === 'string' && toolCall.name.length > 0 ? toolCall.name : 'tool'
    const title = typeof toolCall.title === 'string' ? toolCall.title : ''
    const locations = Array.isArray(toolCall.locations) ? toolCall.locations.filter(isRecord) : []
    const path =
      (locations.map(item => item.path).find((value): value is string => typeof value === 'string')) ??
      stringField(rawInput.Path) ??
      this.tools.get(String(toolCall.toolCallId))?.path
    const command = toolKind === 'execute' ? stringField(rawInput.CommandLine) : undefined
    const choices: ChatApprovalDecision[] = []
    if (allowOptionId !== undefined) choices.push('once')
    if (rejectOptionId !== undefined) choices.push('reject')

    const kind = toolKind === 'execute' ? 'command' : toolKind === 'edit' || toolKind === 'delete' || toolKind === 'move' ? 'file' : 'tool'
    const summary =
      command !== undefined
        ? `运行命令 ${command}`
        : kind === 'file' && path !== undefined
          ? `修改文件 ${path}`
          : title.length > 0
            ? title
            : `调用工具 ${name}`
    this.queue.push({
      type: 'approval',
      nativeRef: key,
      kind,
      tool: truncate(name, 128),
      summary: this.redact(truncate(summary, SUMMARY_LIMIT)),
      ...(kind === 'command' ? withCwd(rawInput) : path !== undefined ? { target: path } : {}),
      ...(command !== undefined ? { command: this.redact(command) } : {}),
      choices,
    })
  }

  /** 用户在输入框直接发新消息时，自动撤销尚未回答的 ask_question 卡片。 */
  private cancelQuestions(): void {
    for (const key of this.pendingQuestions.keys()) {
      this.pendingQuestions.delete(key)
      this.queue.push({ type: 'question_cancelled', nativeRef: key })
    }
  }

  /** 中断 / 轮次结束时，未答复的原生审批回 cancelled（A6），并通知 host 失效。 */
  private cancelPermissions(): void {
    for (const [key, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(key)
      this.writeLine({ jsonrpc: '2.0', id: pending.id, result: { outcome: { outcome: 'cancelled' } } })
      this.queue.push({ type: 'approval_cancelled', nativeRef: key })
    }
  }

  private emitTodo(items: ReturnType<typeof parseAgyPlanEntries>): void {
    const sig = JSON.stringify(items)
    if (sig === this.lastTodoSig) return
    this.lastTodoSig = sig
    this.queue.push({ type: 'todo', items })
  }

  private redactDetail(detail: ChatToolDetail): ChatToolDetail {
    return 'command' in detail ? { ...detail, command: this.redact(detail.command) } : detail
  }

  private redact(text: string): string {
    return redactSecrets(text, this.secretValues)
  }
}

export function createAgyAdapter(): EngineAdapter {
  return new AgyEngineAdapter()
}
