import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

import type { ChatApprovalDecision, ChatEngine, ChatMode } from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type EngineAdapter,
  type EngineStartOptions,
  type SendPayload,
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
  extractErrorMessage,
  extractTurnError,
  formatCodexQuestionResponse,
  isRecord,
  modeSettings,
  parseCodexPlanUpdate,
  parseCodexReviewTarget,
  parseCodexSkillsList,
  parseCodexTokenUsage,
  diffCodexTokenBucket,
  referencesModelCatalog,
  type CodexPendingQuestion,
  type CodexSkillEntry,
  type CodexTokenBucket,
  type CodexTokenUsageParsed,
} from './codex/helpers.js'
import { mapCodexItem } from './codex/items.js'
import { buildPlanEnv } from '../host/planWatcher.js'
import { ensureCodexModelCatalog } from './codexCatalog.js'
import { terminateChildProcess } from './shared/process.js'
import { collectSecretValues, redactSecrets } from './shared/redactor.js'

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

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

interface PendingApproval {
  id: string | number
  method: string
}

class CodexEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'codex'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly pendingQuestions = new Map<string, CodexPendingQuestion>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private stderrTail = ''
  private secretValues: string[] = []
  private nextRequestId = 0
  private threadId: string | undefined
  private cwd = ''
  private mode: ChatMode = 'full-access'
  private model: string | undefined
  private activeTurnId: string | undefined
  private skillsList: CodexSkillEntry[] = []
  private readonly skillMap = new Map<string, CodexSkillEntry>()
  private skillsLoaded = false
  private skillsRefreshPromise: Promise<void> | null = null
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
    this.model = options.runtime.model
    this.committedTotalUsage =
      options.resumeId === undefined
        ? {
            inputTokens: 0,
            outputTokens: 0,
            thinkingTokens: 0,
            cacheReadTokens: 0,
            cacheWriteTokens: 0,
            totalTokens: 0,
          }
        : null
    this.pendingTurnUsage = null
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
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk))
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
    if (payload.shell !== undefined) {
      throw new Error('codex adapter does not support shell input')
    }
    if (this.activeTurnId !== undefined) throw new Error('codex adapter already has an active turn')

    const attachments = payload.attachments ?? []
    this.finalAssistantText = ''
    this.deltaText = ''
    this.lastError = undefined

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
      await this.startTurnWithInput(input)
      return
    }

    await this.startTurnWithInput(buildUserInput(payload.text, attachments, this.skillMap))
  }

  private async startTurnWithInput(input: unknown[]): Promise<void> {
    const settings = modeSettings(this.mode)
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input,
      approvalPolicy: settings.approvalPolicy,
      sandboxPolicy: settings.sandboxPolicy,
    })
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
    return buildCodexCatalog(this.skillsList, this.model, this.mode)
  }

  async compact(): Promise<void> {
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    await this.request('thread/compact/start', { threadId: this.threadId })
  }

  /** 每个轮次只发一次 turn_started，且保证早于该轮的任何其他事件。 */
  private markTurnStarted(turnId: string): void {
    if (turnId.length === 0 || this.startedTurnIds.has(turnId)) return
    this.startedTurnIds.add(turnId)
    this.queue.push({ type: 'turn_started', turnId })
  }

  async interrupt(): Promise<void> {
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
        catalog: buildCodexCatalog(this.skillsList, this.model, this.mode),
      })
      void this.refreshSkills()
    } catch (error) {
      // 启动失败时回收子进程，避免 host 放弃 adapter 后遗留孤儿。
      await this.close().catch(() => undefined)
      throw error
    }
  }

  private onStdout(chunk: Buffer): void {
    this.stdoutBuffer += this.stdoutDecoder.write(chunk)
    for (;;) {
      const index = this.stdoutBuffer.indexOf('\n')
      if (index < 0) break
      const line = this.stdoutBuffer.slice(0, index)
      this.stdoutBuffer = this.stdoutBuffer.slice(index + 1)
      this.handleLine(line)
    }
  }

  private onStderr(chunk: Buffer): void {
    this.stderrTail = `${this.stderrTail}${chunk.toString('utf8')}`.slice(-STDERR_TAIL_CHARS)
  }

  private onProcessError(error: Error): void {
    this.spawnError = error
    const message = this.redact(`codex 引擎进程错误：${error.message}`)
    this.rejectAllRequests(new Error(message))
    if (!this.exitEmitted) this.queue.push({ type: 'error', kind: 'engine', message })
  }

  private onProcessClose(code: number | null): void {
    const rest = `${this.stdoutBuffer}${this.stdoutDecoder.end()}`
    this.stdoutBuffer = ''
    if (rest.trim().length > 0) this.handleLine(rest)
    this.emitExit(code)
  }

  private handleLine(line: string): void {
    const trimmed = line.trim()
    if (trimmed.length === 0) return
    let message: unknown
    try {
      message = JSON.parse(trimmed)
    } catch {
      // 非 JSON 行（引擎调试输出）丢弃；不把原始内容写入事件，避免泄露密钥。
      return
    }
    if (!isRecord(message)) return
    if (typeof message.method === 'string') {
      if (message.id !== undefined && message.id !== null) {
        this.handleServerRequest(message.id as string | number, message.method, message.params)
      } else {
        this.handleNotification(message.method, message.params)
      }
      return
    }
    if (message.id !== undefined) this.handleResponse(message)
  }

  private handleResponse(message: Record<string, unknown>): void {
    const key = String(message.id)
    const pending = this.pendingRequests.get(key)
    if (pending === undefined) return
    this.pendingRequests.delete(key)
    clearTimeout(pending.timer)
    const error = message.error
    if (isRecord(error)) {
      const code = typeof error.code === 'number' ? error.code : 'error'
      const text = typeof error.message === 'string' ? error.message : 'unknown error'
      pending.reject(new Error(this.redact(`codex JSON-RPC ${code}: ${text}`)))
      return
    }
    pending.resolve(message.result)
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
            catalog: buildCodexCatalog(this.skillsList, this.model, this.mode),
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

  private request(method: string, params: unknown, timeoutMs = REQUEST_TIMEOUT_MS): Promise<unknown> {
    if (this.child === null || this.closed || this.exitEmitted) {
      return Promise.reject(new Error(`codex engine is not running (${method})`))
    }
    const id = ++this.nextRequestId
    const key = String(id)
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key)
        reject(new Error(this.redact(`codex ${method} 超时`)))
      }, timeoutMs)
      this.pendingRequests.set(key, { resolve, reject, timer })
      if (!this.writeLine({ id, method, params })) {
        clearTimeout(timer)
        this.pendingRequests.delete(key)
        reject(new Error(`codex ${method} 写入失败`))
      }
    })
  }

  private notify(method: string, params: unknown): void {
    this.writeLine({ method, params })
  }

  private writeLine(message: unknown): boolean {
    const stdin = this.child?.stdin
    if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) return false
    try {
      stdin.write(`${JSON.stringify(message)}\n`)
      return true
    } catch {
      return false
    }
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
    this.rejectAllRequests(new Error('codex engine exited'))
    this.pendingApprovals.clear()
    this.pendingQuestions.clear()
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

  private rejectAllRequests(error: Error): void {
    for (const [key, pending] of this.pendingRequests) {
      this.pendingRequests.delete(key)
      clearTimeout(pending.timer)
      pending.reject(error)
    }
  }

  // -------------------------------------------------------------------------
  // 通知与服务端审批请求映射
  // -------------------------------------------------------------------------

  private handleNotification(method: string, params: unknown): void {
    const record = isRecord(params) ? params : {}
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
        if (typeof record.delta === 'string' && record.delta.length > 0) {
          this.deltaText += record.delta
          this.queue.push({ type: 'text_delta', text: record.delta })
        }
        return
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        if (typeof record.delta === 'string' && record.delta.length > 0) {
          this.queue.push({ type: 'reasoning_delta', text: record.delta })
        }
        return
      case 'item/started':
      case 'item/completed': {
        const mapped = mapCodexItem(record, method === 'item/completed')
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
