import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { StringDecoder } from 'node:string_decoder'

import {
  MAX_CHAT_TEXT_CHARS,
  MAX_PATH_CHARS,
  type ChatApprovalDecision,
  type ChatAttachment,
  type ChatCatalogModel,
  type ChatEngine,
  type ChatMode,
  type ChatQueueItem,
  type ChatSendDelivery,
  type ChatToolDetail,
  type ChatToolStatus,
  type ChatUsageState,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterCatalog,
  type AdapterEvent,
  type EngineAdapter,
  type EngineStartOptions,
  type QueueEditRequest,
  type SendPayload,
  type SetModelRequest,
} from '../contracts.js'
import { PROXY_ENV_NAMES } from '../../engines/system.js'

/**
 * Antigravity（agy）系统引擎适配器：`agy acp` 的 ACP（stdio JSON-RPC 2.0，按行分帧）→ 归一化事件（A5/A6）。
 *
 * 协议事实源：agy 1.5.14 实测（/tmp/agy-probe.*）。要点：
 * - `initialize` → `session/new{cwd, mcpServers, _meta?}` 或 `session/resume{sessionId, cwd, mcpServers}`
 *   （不回放；失败新建会话并发 `notice{code:'agy_resume_failed'}`）；`sessionId` 经 `engine_session` 持久化。
 * - 全局指令经 `session/new._meta.antigravity.systemPrompt.append` 注入（initialize 公布
 *   `agentCapabilities._meta.antigravity.systemPrompt.append` 时；实测随会话保存，resume 不必重传）。
 * - `session/update`：message/thought chunk、tool_call(_update)、usage_update、session_info_update、
 *   current_mode_update、config_option_update；`session/prompt` 的结果 `stopReason` 结束本轮。
 * - 审批：`session/request_permission`（id 可能是字符串，原样回传），只有 allow_once / reject_once；
 *   逻辑模式为 bypassPermissions（适配层，引擎无原生对应）时直接回 allow_once，不弹审批。
 * - 首个非空白字符为 `/` 的 prompt 会被 agy 展开为命令（前置空格/换行都无效）；实测在 `/` 前插入
 *   U+200B（零宽空格）即按纯文本送达，模型看到的仍是原文。
 * - 未登录 / 配额耗尽：`⚠` 开头的 agent_message_chunk + 无 usage 的 end_turn（A2）。
 * - 密钥只经 env / mcpServers 注入，绝不进 argv、日志或事件文本。
 */

const AGY_ARGS = ['acp']
const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
const PROTOCOL_VERSION = 1
const REQUEST_TIMEOUT_MS = 30_000
const CLOSE_GRACE_MS = 2_000
const SIGTERM_GRACE_MS = 1_000
const SECRET_MIN_LENGTH = 8
const STDERR_TAIL_CHARS = 4_096
const SUMMARY_LIMIT = 200
const OUTPUT_LIMIT = 256 * 1024
const DIFF_LINE_LIMIT = 2_000
const DIFF_CONTEXT_LINES = 3
const MAX_DIFF_PATCH_CHARS = 8_192

/** 已公布的原生模式（A6）；`auto` 需要 OS 终端沙箱，不公布。 */
const AGY_NATIVE_MODES = ['default', 'accept-edits', 'plan'] as const
/**
 * 公开的模式集合：原生三项 + 适配层 `bypassPermissions`（引擎无此模式，不发
 * `session/set_mode`，由本适配器对 `session/request_permission` 直接回 allow，
 * 等价 CLI `--dangerously-skip-permissions`）。
 */
const AGY_MODES = [...AGY_NATIVE_MODES, 'bypassPermissions'] as const
/** A6：本期公布的能力（含适配层队列与中断立即发送、思考结束时长）。 */
const AGY_FEATURES = ['usage', 'toolOutput', 'reasoningEnd', 'interrupt', 'setModel', 'queue', 'queueCancel'] as const
const QUEUE_PREVIEW_LIMIT = 500
/** 首个非空白字符 `/` 前插入的零宽空格：agy 不再把它当作命令展开（实测）。 */
export const AGY_SLASH_ESCAPE = '\u200b'

interface AgyQueuedItem {
  clientMessageId: string
  version: number
  preview: string
  delivery: ChatSendDelivery
  payload: SendPayload
  state: 'queued' | 'sending'
}

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout | null
}

interface PendingPermission {
  id: string | number
  allowOptionId: string | undefined
  rejectOptionId: string | undefined
}

interface ToolState {
  name: string
  kind: string
  title: string
  rawInput: Record<string, unknown>
  path: string | undefined
  /** 已上报的状态（同状态的重复 update 不再发 tool_call）。 */
  reported: ChatToolStatus | undefined
}

interface ActiveTurn {
  turnId: string
  text: string
}

class AgyEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'agy'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingPermissions = new Map<string, PendingPermission>()
  private readonly tools = new Map<string, ToolState>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private stderrTail = ''
  private secretValues: string[] = []
  private nextRequestId = 0
  private turnCounter = 0
  private sessionId: string | undefined
  /** 逻辑模式（对外公布，可为适配层 `bypassPermissions`）。 */
  private mode: ChatMode = 'default'
  /** 引擎会话实际处于的原生模式（`session/set_mode` / `current_mode_update` 维护）。 */
  private engineMode: ChatMode = 'default'
  private models: ChatCatalogModel[] = []
  private currentModel: string | undefined
  private active: ActiveTurn | null = null
  private reasoningCounter = 0
  private activeReasoning: { blockId: string; startedAt: number } | null = null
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
    const proxyNames = new Set(PROXY_ENV_NAMES)
    this.secretValues = Object.entries(options.runtime.env)
      .filter(([name, value]) => !proxyNames.has(name) && value.length >= SECRET_MIN_LENGTH)
      .map(([, value]) => value)
      .sort((left, right) => right.length - left.length)

    const child = spawn(options.runtime.binPath, AGY_ARGS, {
      cwd: options.cwd,
      env: { ...process.env, ...options.runtime.env },
      stdio: 'pipe',
    })
    this.child = child
    child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk))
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
    if (payload.command !== undefined || payload.shell !== undefined) {
      // catalog 未公布 commands / shell，host 不会转发；兜底拒绝。
      throw new Error('agy adapter does not accept command or shell input')
    }
    if (payload.delivery === 'steer' || payload.delivery === 'next') {
      throw new Error(`agy adapter does not support delivery ${payload.delivery}`)
    }

    const attachments = payload.attachments ?? []
    const text = escapeLeadingSlash(formatPrompt(payload.text, attachments.filter(item => item.kind !== 'image')))
    const hasImages = attachments.some(item => item.kind === 'image' && item.mimeType !== undefined)
    if (text.length === 0 && !hasImages) throw new Error('agy prompt is empty')

    if (this.active !== null) {
      if (payload.delivery === undefined) {
        throw new Error('agy adapter already has an active turn')
      }
      const item: AgyQueuedItem = {
        clientMessageId: payload.clientMessageId ?? randomUUID(),
        version: 1,
        preview: queuePreview(payload.text),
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
    const text = escapeLeadingSlash(formatPrompt(payload.text, attachments.filter(item => item.kind !== 'image')))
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
      await this.writeLineAwait({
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
      try {
        child.stdin.end()
      } catch {
        // stdin 已损坏时直接进入终止流程。
      }
      if (!(await this.waitForClose(CLOSE_GRACE_MS))) {
        child.kill('SIGTERM')
        if (!(await this.waitForClose(SIGTERM_GRACE_MS))) {
          child.kill('SIGKILL')
          await this.waitForClose(SIGTERM_GRACE_MS)
        }
      }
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
    const instructions = options.runtime.instructions ?? ''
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
    const message = this.redact(`agy 引擎进程错误：${error.message}`)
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
      // 非 JSON 行丢弃；不把原始内容写入事件，避免泄露密钥。
      return
    }
    if (!isRecord(message)) return
    const id = message.id
    const hasId = typeof id === 'string' || typeof id === 'number'
    if (typeof message.method === 'string') {
      if (hasId) this.handleServerRequest(id, message.method, message.params)
      else this.handleNotification(message.method, message.params)
      return
    }
    if (hasId) this.handleResponse(String(id), message)
  }

  private handleResponse(key: string, message: Record<string, unknown>): void {
    const pending = this.pendingRequests.get(key)
    if (pending === undefined) return
    this.pendingRequests.delete(key)
    if (pending.timer !== null) clearTimeout(pending.timer)
    const error = message.error
    if (isRecord(error)) {
      const code = typeof error.code === 'number' ? error.code : 'error'
      const text = typeof error.message === 'string' ? error.message : 'unknown error'
      pending.reject(new Error(this.redact(`agy JSON-RPC ${code}: ${text}`)))
      return
    }
    pending.resolve(message.result)
  }

  private register(method: string, timeoutMs: number | null): { id: number; result: Promise<unknown> } {
    const id = ++this.nextRequestId
    const key = String(id)
    const result = new Promise<unknown>((resolve, reject) => {
      const timer =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              this.pendingRequests.delete(key)
              reject(new Error(this.redact(`agy ${method} 超时`)))
            }, timeoutMs)
      this.pendingRequests.set(key, { resolve, reject, timer })
    })
    return { id, result }
  }

  private unregister(id: number): void {
    const pending = this.pendingRequests.get(String(id))
    if (pending === undefined) return
    this.pendingRequests.delete(String(id))
    if (pending.timer !== null) clearTimeout(pending.timer)
  }

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.child === null || this.closed || this.exitEmitted) {
      return Promise.reject(new Error(`agy engine is not running (${method})`))
    }
    const { id, result } = this.register(method, REQUEST_TIMEOUT_MS)
    if (!this.writeLine({ jsonrpc: '2.0', id, method, params })) {
      this.unregister(id)
      return Promise.reject(new Error(`agy ${method} 写入失败`))
    }
    return result
  }

  /** 写入回调成功才 resolve（送达口径）；返回值是该请求的结果 Promise（不设超时）。 */
  private async requestDelivered(method: string, params: unknown): Promise<{ result: Promise<unknown> }> {
    if (this.child === null || this.closed || this.exitEmitted) {
      throw new Error(`agy engine is not running (${method})`)
    }
    const { id, result } = this.register(method, null)
    result.catch(() => undefined)
    try {
      await this.writeLineAwait({ jsonrpc: '2.0', id, method, params })
    } catch (error) {
      this.unregister(id)
      throw new Error(`agy ${method} 写入失败：${(error as Error).message}`)
    }
    // 包一层对象：async 函数直接返回 Promise 会等到本轮结束。
    return { result }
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

  private writeLineAwait(message: unknown): Promise<void> {
    const stdin = this.child?.stdin
    if (this.closed || stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) {
      return Promise.reject(new Error('agy adapter stdin is not writable'))
    }
    return new Promise<void>((resolve, reject) => {
      try {
        stdin.write(`${JSON.stringify(message)}\n`, error => {
          if (error) reject(error)
          else resolve()
        })
      } catch (error) {
        reject(error as Error)
      }
    })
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
    this.rejectAllRequests(new Error('agy engine exited'))
    this.pendingPermissions.clear()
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

  private rejectAllRequests(error: Error): void {
    for (const [key, pending] of this.pendingRequests) {
      this.pendingRequests.delete(key)
      if (pending.timer !== null) clearTimeout(pending.timer)
      pending.reject(error)
    }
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
      default:
        // available_commands_update（本期不公布 commands）、user_message_chunk（只在 load 回放）等忽略。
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

  /** 中断 / 轮次结束时，未答复的原生审批回 cancelled（A6），并通知 host 失效。 */
  private cancelPermissions(): void {
    for (const [key, pending] of this.pendingPermissions) {
      this.pendingPermissions.delete(key)
      this.writeLine({ jsonrpc: '2.0', id: pending.id, result: { outcome: { outcome: 'cancelled' } } })
      this.queue.push({ type: 'approval_cancelled', nativeRef: key })
    }
  }

  private redactDetail(detail: ChatToolDetail): ChatToolDetail {
    return 'command' in detail ? { ...detail, command: this.redact(detail.command) } : detail
  }

  private redact(text: string): string {
    let value = text
    for (const secret of this.secretValues) {
      value = value.split(secret).join('[REDACTED]')
    }
    return value
  }
}

export function createAgyAdapter(): EngineAdapter {
  return new AgyEngineAdapter()
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isAgyMode(mode: string): mode is ChatMode {
  return (AGY_MODES as readonly string[]).includes(mode)
}

/** 是否为 agy 引擎原生模式（可经 `session/set_mode` 下发；bypassPermissions 不是）。 */
function isAgyNativeMode(mode: string): mode is ChatMode {
  return (AGY_NATIVE_MODES as readonly string[]).includes(mode)
}

function modeOf(result: unknown): string | undefined {
  if (!isRecord(result) || !isRecord(result.modes)) return undefined
  return typeof result.modes.currentModeId === 'string' ? result.modes.currentModeId : undefined
}

function supportsSystemPromptAppend(init: unknown): boolean {
  if (!isRecord(init) || !isRecord(init.agentCapabilities)) return false
  const meta = init.agentCapabilities._meta
  if (!isRecord(meta) || !isRecord(meta.antigravity)) return false
  const systemPrompt = meta.antigravity.systemPrompt
  return isRecord(systemPrompt) && systemPrompt.append === true
}

/**
 * 普通 prompt 的首个非空白字符为 `/` 时，在它前面插入 U+200B：agy 会忽略前导空白后展开命令
 * （`/plan`、`/compact`…绕过类型化 op，V5/A5），零宽空格让它按纯文本送达。
 */
export function escapeLeadingSlash(text: string): string {
  return text.replace(/^(\s*)\//, `$1${AGY_SLASH_ESCAPE}/`)
}

/** 非图片附件按「路径（+行号）」拼到正文之后（正文在前，转义规则只看首字符）。 */
function formatPrompt(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const location =
      attachment.kind === 'selection' && attachment.startLine !== undefined
        ? `${attachment.path}:${attachment.startLine}${attachment.endLine !== undefined ? `-${attachment.endLine}` : ''}`
        : attachment.path
    if (attachment.text !== undefined && attachment.text.length > 0) {
      return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
    }
    return `- ${location}`
  })
  return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
}

/** 图片以 ACP image 内容块内联（base64；host 已校验路径与 MIME）。 */
async function readImageBlocks(attachments: readonly ChatAttachment[]): Promise<unknown[]> {
  const blocks: unknown[] = []
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.mimeType === undefined) continue
    const data = await readFile(attachment.path)
    blocks.push({ type: 'image', mimeType: attachment.mimeType, data: data.toString('base64') })
  }
  return blocks
}

function contentText(content: unknown): string {
  if (!isRecord(content)) return ''
  return content.type === 'text' && typeof content.text === 'string' ? content.text : ''
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function withCwd(rawInput: Record<string, unknown>): { target?: string } {
  const cwd = stringField(rawInput.Cwd) ?? stringField(rawInput.cwd)
  return cwd !== undefined ? { target: cwd } : {}
}

/** ACP in_progress → pending（等审批）→ in_progress → completed|failed；非终态都是 running。 */
function toolStatus(status: unknown): ChatToolStatus {
  if (status === 'completed') return 'succeeded'
  if (status === 'failed') return 'failed'
  return 'running'
}

interface DiffSummary {
  path: string
  added: number
  removed: number
  patch: string
}

/** ACP diff 内容（oldText 缺省 = 新文件）→ 精简上下文统一 diff 与增删行数（≤8 KiB）。 */
function diffOf(item: Record<string, unknown>): DiffSummary {
  const path = item.path as string
  const oldText = typeof item.oldText === 'string' ? item.oldText : null
  const newText = typeof item.newText === 'string' ? item.newText : ''
  const oldLines = oldText === null ? [] : splitLines(oldText)
  const newLines = splitLines(newText)
  const ops = lineDiff(oldLines, newLines)
  const added = ops.filter(op => op.startsWith('+')).length
  const removed = ops.filter(op => op.startsWith('-')).length
  const header = `--- ${oldText === null ? '/dev/null' : `a${path}`}\n+++ b${path}\n`
  const hunks = formatUnifiedHunks(ops, DIFF_CONTEXT_LINES)
  let patch = `${header}${hunks}`
  if (patch.length > MAX_DIFF_PATCH_CHARS) {
    const slice = patch.slice(0, MAX_DIFF_PATCH_CHARS)
    const cut = slice.lastIndexOf('\n')
    patch = cut > header.length ? slice.slice(0, cut + 1) : slice
  }
  return { path, added, removed, patch }
}

/** 将行级 diff 压缩为带前后 context 行的标准 unified hunk，避免把整个未改动文件写入事件日志。 */
function formatUnifiedHunks(ops: readonly string[], context: number): string {
  const changed: number[] = []
  for (let i = 0; i < ops.length; i += 1) {
    const line = ops[i]!
    if (!line.startsWith(' ')) changed.push(i)
  }
  if (changed.length === 0) return ''
  const ranges: Array<[number, number]> = []
  for (const idx of changed) {
    const start = Math.max(0, idx - context)
    const end = Math.min(ops.length - 1, idx + context)
    const prev = ranges[ranges.length - 1]
    if (prev !== undefined && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end)
    } else {
      ranges.push([start, end])
    }
  }
  const chunks: string[] = []
  let oldLine = 1
  let newLine = 1
  let cursor = 0
  for (const [start, end] of ranges) {
    while (cursor < start) {
      const op = ops[cursor++]!
      if (!op.startsWith('+')) oldLine += 1
      if (!op.startsWith('-')) newLine += 1
    }
    const hunkOldStart = oldLine
    const hunkNewStart = newLine
    let hunkOldCount = 0
    let hunkNewCount = 0
    const body: string[] = []
    while (cursor <= end) {
      const op = ops[cursor++]!
      body.push(op)
      if (!op.startsWith('+')) {
        hunkOldCount += 1
        oldLine += 1
      }
      if (!op.startsWith('-')) {
        hunkNewCount += 1
        newLine += 1
      }
    }
    const oldHeader = `${hunkOldCount === 0 ? 0 : hunkOldStart},${hunkOldCount}`
    const newHeader = `${hunkNewCount === 0 ? 0 : hunkNewStart},${hunkNewCount}`
    chunks.push(`@@ -${oldHeader} +${newHeader} @@\n${body.join('\n')}\n`)
  }
  return chunks.join('')
}

function splitLines(text: string): string[] {
  if (text.length === 0) return []
  const lines = text.split('\n')
  if (lines[lines.length - 1] === '') lines.pop()
  return lines
}

/** 行级 LCS（超出上限时退化为整体替换）。 */
function lineDiff(oldLines: string[], newLines: string[]): string[] {
  if (oldLines.length > DIFF_LINE_LIMIT || newLines.length > DIFF_LINE_LIMIT) {
    return [...oldLines.map(line => `-${line}`), ...newLines.map(line => `+${line}`)]
  }
  const rows = oldLines.length
  const cols = newLines.length
  const table = Array.from({ length: rows + 1 }, () => new Uint32Array(cols + 1))
  for (let i = rows - 1; i >= 0; i -= 1) {
    for (let j = cols - 1; j >= 0; j -= 1) {
      table[i]![j] =
        oldLines[i] === newLines[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!)
    }
  }
  const ops: string[] = []
  let i = 0
  let j = 0
  while (i < rows && j < cols) {
    if (oldLines[i] === newLines[j]) {
      ops.push(` ${oldLines[i]}`)
      i += 1
      j += 1
    } else if (table[i + 1]![j]! >= table[i]![j + 1]!) {
      ops.push(`-${oldLines[i]}`)
      i += 1
    } else {
      ops.push(`+${newLines[j]}`)
      j += 1
    }
  }
  while (i < rows) ops.push(`-${oldLines[i++]}`)
  while (j < cols) ops.push(`+${newLines[j++]}`)
  return ops
}

interface ToolPresentation {
  summary: string
  kind?: string
  detail?: ChatToolDetail
}

/** ACP 工具 kind → chat.v3 kind/detail（detail 必须与协议 schema 完全匹配）。 */
function toolPresentation(state: ToolState, rawOutput: unknown, diff: DiffSummary | undefined): ToolPresentation {
  const input = state.rawInput
  const title = state.title
  if (state.name === 'invoke_subagent' || state.kind === 'subagent' || state.kind === 'task') {
    const description =
      stringField(input.Role) ??
      stringField(input.description) ??
      (title.length > 0 ? title : '子代理任务')
    const subagentType = stringField(input.TypeName) ?? stringField(input.subagent_type)
    return {
      summary: `委派子任务 ${description}`,
      kind: 'task',
      detail: {
        description: description.slice(0, MAX_CHAT_TEXT_CHARS),
        ...(subagentType !== undefined && subagentType.length <= 128 ? { subagentType } : {}),
      },
    }
  }
  switch (state.kind) {
    case 'execute': {
      const command = stringField(input.CommandLine) ?? stringField(input.command) ?? (title.length > 0 ? title : undefined)
      if (command === undefined) return { summary: '运行命令', kind: 'shell' }
      const cwd = stringField(input.Cwd) ?? stringField(input.cwd)
      const exitCode = isRecord(rawOutput) && typeof rawOutput.exit_code === 'number' && Number.isSafeInteger(rawOutput.exit_code)
        ? rawOutput.exit_code
        : undefined
      return {
        summary: `运行命令 ${command}`,
        kind: 'shell',
        detail: {
          command: command.slice(0, MAX_CHAT_TEXT_CHARS),
          ...(cwd !== undefined && cwd.length <= MAX_PATH_CHARS ? { cwd } : {}),
          ...(exitCode !== undefined ? { exitCode } : {}),
        },
      }
    }
    case 'edit':
    case 'delete':
    case 'move': {
      const path = diff?.path ?? state.path
      const kind = state.name === 'write_file' ? 'write' : 'edit'
      if (path === undefined) return { summary: title.length > 0 ? title : '修改文件', kind }
      return {
        summary: `${kind === 'write' ? '写入文件' : '修改文件'} ${path}`,
        kind,
        detail: {
          path: path.slice(0, MAX_PATH_CHARS),
          ...(diff !== undefined ? { added: diff.added, removed: diff.removed } : {}),
        },
      }
    }
    case 'read': {
      const path = state.path
      if (path === undefined) return { summary: title.length > 0 ? title : '读取文件', kind: 'read' }
      return { summary: `读取文件 ${path}`, kind: 'read', detail: { path: path.slice(0, MAX_PATH_CHARS) } }
    }
    case 'search': {
      const pattern = stringField(input.Query) ?? stringField(input.Pattern) ?? stringField(input.query)
      if (pattern === undefined) return { summary: title.length > 0 ? title : '搜索', kind: 'search' }
      return { summary: `搜索 ${pattern}`, kind: 'search', detail: { pattern: pattern.slice(0, MAX_CHAT_TEXT_CHARS) } }
    }
    case 'fetch': {
      const url = stringField(input.Url) ?? stringField(input.url)
      if (url === undefined) return { summary: title.length > 0 ? title : '访问网页', kind: 'web' }
      return { summary: `访问 ${url}`, kind: 'web', detail: { url: url.slice(0, 4096) } }
    }
    default:
      return { summary: title.length > 0 ? title : `调用工具 ${state.name}` }
  }
}

/** `rawOutput.output` 优先，其次 content 里的文本块。 */
function toolOutput(rawOutput: unknown, content: Record<string, unknown>[]): string | undefined {
  if (isRecord(rawOutput) && typeof rawOutput.output === 'string' && rawOutput.output.length > 0) {
    return truncate(rawOutput.output, OUTPUT_LIMIT)
  }
  const texts = content
    .filter(item => item.type === 'content')
    .map(item => contentText(item.content))
    .filter(text => text.length > 0)
  return texts.length > 0 ? truncate(texts.join('\n'), OUTPUT_LIMIT) : undefined
}

function usageFromResult(usage: Record<string, unknown>): Pick<ChatUsageState, 'turn'> | undefined {
  const turn: NonNullable<ChatUsageState['turn']> = {}
  const pairs: Array<[keyof NonNullable<ChatUsageState['turn']>, unknown]> = [
    ['inputTokens', usage.inputTokens],
    ['outputTokens', usage.outputTokens],
    ['thinkingTokens', usage.thoughtTokens],
    ['cacheReadTokens', usage.cachedReadTokens],
    ['cacheWriteTokens', usage.cachedWriteTokens],
    ['totalTokens', usage.totalTokens],
  ]
  for (const [key, value] of pairs) {
    const parsed = nonNegativeInt(value)
    if (parsed !== undefined) turn[key] = parsed
  }
  return Object.keys(turn).length > 0 ? { turn } : undefined
}

/**
 * config_option_update 只给基础模型（`gemini-3.8-flash`）与思考档（`low`）；目录里是组合 id
 * （`gemini-3.8-flash-low`）。组合在目录里优先，否则基础 id 在目录里时用基础 id。
 */
function currentModelFromOptions(options: unknown, models: readonly ChatCatalogModel[]): string | undefined {
  if (!Array.isArray(options)) return undefined
  const valueOf = (id: string): string | undefined => {
    const option = options.find(item => isRecord(item) && item.id === id)
    return isRecord(option) && typeof option.currentValue === 'string' ? option.currentValue : undefined
  }
  const base = valueOf('model')
  if (base === undefined) return undefined
  const level = valueOf('thought_level')
  const ids = new Set(models.map(model => model.id))
  if (level !== undefined && ids.has(`${base}-${level}`)) return `${base}-${level}`
  return ids.has(base) ? base : undefined
}

/** A2：`⚠` 文本归类（配额优先于登录，配额提示里也会提到订阅）。 */
export function classifyWarning(text: string): 'quota' | 'auth' | 'other' {
  if (/(quota|rate.?limit|limit (reached|exceeded)|resets in|exhausted)/i.test(text)) return 'quota'
  if (/(log ?in|sign ?in|logged out|not logged|authenticat|credential|unauthori[sz]ed|oauth|re-?auth|token (expired|invalid))/i.test(text)) {
    return 'auth'
  }
  return 'other'
}

/** 认证错误优先，其次网络，其余归 engine。 */
function classifyError(message: string): 'auth' | 'network' | 'engine' {
  if (/(401|403|unauthori[sz]ed|authenticat|credential|not logged)/i.test(message)) return 'auth'
  if (/(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket|fetch failed|timeout|超时)/i.test(message)) {
    return 'network'
  }
  return 'engine'
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

function queuePreview(text: string): string {
  const singleLine = text.replace(/\s+/g, ' ').trim()
  return truncate(singleLine, QUEUE_PREVIEW_LIMIT)
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}
