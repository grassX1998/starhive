import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'

import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatEngine,
  ChatMode,
  ChatToolStatus,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import {
  AdapterConfirmError,
  type AdapterEvent,
  type EngineAdapter,
  type EngineStartOptions,
  type SendPayload,
} from '../contracts.js'
import { ensureCodexModelCatalog } from './codexCatalog.js'

async function referencesModelCatalog(configDir: string): Promise<boolean> {
  try {
    const toml = await readFile(join(configDir, 'config.toml'), 'utf8')
    return /^\s*model_catalog_json\s*=/m.test(toml)
  } catch {
    return false
  }
}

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

const CODEX_APP_SERVER_ARGS = ['app-server', '--listen', 'stdio://']
const CLIENT_INFO = { name: 'starhive', version: '0.1.0' } as const
const REQUEST_TIMEOUT_MS = 15_000
const CLOSE_GRACE_MS = 2_000
const SIGTERM_GRACE_MS = 1_000
const SECRET_MIN_LENGTH = 8
const STDERR_TAIL_CHARS = 4_096
const SUMMARY_LIMIT = 200

const COMMAND_APPROVAL = 'item/commandExecution/requestApproval'
const FILE_APPROVAL = 'item/fileChange/requestApproval'
const LEGACY_EXEC_APPROVAL = 'execCommandApproval'
const LEGACY_PATCH_APPROVAL = 'applyPatchApproval'

interface PendingRequest {
  resolve(value: unknown): void
  reject(error: Error): void
  timer: NodeJS.Timeout
}

interface PendingApproval {
  id: string | number
  method: string
}

interface ModeSettings {
  approvalPolicy: 'on-request' | 'never'
  sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'
  sandboxPolicy: Record<string, unknown>
}

/** 协议层三种 Codex 模式 → app-server 的审批策略与沙箱。 */
const MODE_SETTINGS: Record<'read-only' | 'auto' | 'full-access', ModeSettings> = {
  'read-only': {
    approvalPolicy: 'on-request',
    sandbox: 'read-only',
    sandboxPolicy: { type: 'readOnly', networkAccess: false },
  },
  auto: {
    approvalPolicy: 'on-request',
    sandbox: 'workspace-write',
    sandboxPolicy: { type: 'workspaceWrite', writableRoots: [], networkAccess: false },
  },
  'full-access': {
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
    sandboxPolicy: { type: 'dangerFullAccess' },
  },
}

class CodexEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = 'codex'

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly pendingRequests = new Map<string, PendingRequest>()
  private readonly pendingApprovals = new Map<string, PendingApproval>()
  private readonly stdoutDecoder = new StringDecoder('utf8')
  private child: ChildProcessWithoutNullStreams | null = null
  private stdoutBuffer = ''
  private stderrTail = ''
  private secretValues: string[] = []
  private nextRequestId = 0
  private threadId: string | undefined
  private mode: ChatMode = 'full-access'
  private model: string | undefined
  private activeTurnId: string | undefined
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
    this.secretValues = Object.values(options.runtime.env)
      .filter(value => typeof value === 'string' && value.length >= SECRET_MIN_LENGTH)
      .sort((left, right) => right.length - left.length)

    // config.toml 引用了 model_catalog_json 时，用锁定版本自己的内置目录生成匹配条目。
    if (options.runtime.model !== undefined && (await referencesModelCatalog(options.runtime.configDir))) {
      const catalog = await ensureCodexModelCatalog({
        binPath: options.runtime.binPath,
        configDir: options.runtime.configDir,
        model: options.runtime.model,
      })
      if (!catalog.ok) throw new Error(this.redact(catalog.message))
    }

    const child = spawn(options.runtime.binPath, CODEX_APP_SERVER_ARGS, {
      cwd: options.cwd,
      env: {
        ...process.env,
        CODEX_HOME: options.runtime.configDir,
        ...options.runtime.env,
      },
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
    // 第二批只接线接口签名；Codex 不在 v3 第二批放行范围，保持既有行为。
    const text = payload.text
    const attachments = payload.attachments ?? []
    if (this.closed) throw new Error('codex adapter is closed')
    if (this.threadId === undefined) throw new Error('codex adapter is not started')
    if (this.activeTurnId !== undefined) throw new Error('codex adapter already has an active turn')

    this.finalAssistantText = ''
    this.deltaText = ''
    this.lastError = undefined
    const settings = modeSettings(this.mode)
    const result = await this.request('turn/start', {
      threadId: this.threadId,
      input: buildUserInput(text, attachments),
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
  // 子进程与 行分隔 JSON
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
      this.threadId = thread.id
      this.queue.push({ type: 'engine_session', resumeId: thread.id })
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

  private request(method: string, params: unknown): Promise<unknown> {
    if (this.child === null || this.closed || this.exitEmitted) {
      return Promise.reject(new Error(`codex engine is not running (${method})`))
    }
    const id = ++this.nextRequestId
    const key = String(id)
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRequests.delete(key)
        reject(new Error(this.redact(`codex ${method} 超时`)))
      }, REQUEST_TIMEOUT_MS)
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
  // 通知映射：item / turn / 审批取消 / error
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
        this.onAgentMessageDelta(record)
        return
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
        this.onReasoningDelta(record)
        return
      case 'item/started':
        this.onItem(record, false)
        return
      case 'item/completed':
        this.onItem(record, true)
        return
      case 'turn/completed':
        this.onTurnCompleted(record)
        return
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

  private onAgentMessageDelta(params: Record<string, unknown>): void {
    if (typeof params.delta !== 'string' || params.delta.length === 0) return
    this.deltaText += params.delta
    this.queue.push({ type: 'text_delta', text: params.delta })
  }

  private onReasoningDelta(params: Record<string, unknown>): void {
    if (typeof params.delta !== 'string' || params.delta.length === 0) return
    this.queue.push({ type: 'reasoning_delta', text: params.delta })
  }

  private onItem(params: Record<string, unknown>, completed: boolean): void {
    const item = isRecord(params.item) ? params.item : null
    if (item === null || typeof item.type !== 'string' || typeof item.id !== 'string') return
    switch (item.type) {
      case 'agentMessage':
        if (completed && typeof item.text === 'string' && item.text.length > 0) {
          this.finalAssistantText = item.text
        }
        return
      case 'commandExecution':
        this.onCommandItem(item, completed)
        return
      case 'fileChange':
        this.onFileChangeItem(item, completed)
        return
      case 'mcpToolCall':
        this.onMcpToolItem(item, completed)
        return
      case 'dynamicToolCall':
        this.onDynamicToolItem(item, completed)
        return
      case 'collabAgentToolCall':
        this.onCollabToolItem(item, completed)
        return
      default:
        return
    }
  }

  private onCommandItem(item: Record<string, unknown>, completed: boolean): void {
    const command = typeof item.command === 'string' ? item.command : ''
    const cwd = typeof item.cwd === 'string' ? item.cwd : undefined
    const output =
      completed && typeof item.aggregatedOutput === 'string' && item.aggregatedOutput.length > 0
        ? item.aggregatedOutput
        : undefined
    const input = JSON.stringify({ command, ...(cwd !== undefined ? { cwd } : {}) })
    this.queue.push({
      type: 'tool_call',
      id: item.id as string,
      name: 'exec_command',
      status: toolStatus(item.status, completed),
      summary: command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '运行命令',
      input,
      ...(output !== undefined ? { output } : {}),
    })
  }

  private onFileChangeItem(item: Record<string, unknown>, completed: boolean): void {
    const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : []
    const paths = changes
      .map(change => (typeof change.path === 'string' ? change.path : ''))
      .filter(path => path.length > 0)
    const summary =
      paths.length === 0
        ? '修改文件'
        : paths.length === 1
          ? `修改文件 ${truncate(paths[0] as string, SUMMARY_LIMIT)}`
          : `修改 ${paths.length} 个文件`
    this.queue.push({
      type: 'tool_call',
      id: item.id as string,
      name: 'apply_patch',
      status: toolStatus(item.status, completed),
      summary,
      ...(paths.length > 0 ? { input: JSON.stringify({ paths }) } : {}),
    })
    if (!completed) return
    for (const change of changes) {
      const path = typeof change.path === 'string' ? change.path : ''
      const diff = typeof change.diff === 'string' ? change.diff : ''
      if (path.length === 0 || diff.length === 0) continue
      const counts = countDiff(diff)
      this.queue.push({
        type: 'file_diff',
        path,
        added: counts.added,
        removed: counts.removed,
        patch: diff,
      })
    }
  }

  private onMcpToolItem(item: Record<string, unknown>, completed: boolean): void {
    const server = typeof item.server === 'string' ? item.server : 'mcp'
    const tool = typeof item.tool === 'string' ? item.tool : 'tool'
    const name = truncate(`${server}/${tool}`, 128)
    const error = isRecord(item.error) && typeof item.error.message === 'string'
      ? item.error.message
      : undefined
    const result = completed && item.result !== undefined ? safeJson(item.result) : undefined
    this.queue.push({
      type: 'tool_call',
      id: item.id as string,
      name,
      status: toolStatus(item.status, completed),
      summary: `调用工具 ${name}`,
      ...(item.arguments !== undefined ? { input: safeJson(item.arguments) } : {}),
      ...(error !== undefined ? { output: error } : result !== undefined ? { output: truncate(result, 4000) } : {}),
    })
  }

  private onDynamicToolItem(item: Record<string, unknown>, completed: boolean): void {
    const tool = typeof item.tool === 'string' ? item.tool : 'tool'
    const name = truncate(tool, 128)
    const success = item.success
    const status: ChatToolStatus = completed
      ? success === false
        ? 'failed'
        : 'succeeded'
      : 'running'
    this.queue.push({
      type: 'tool_call',
      id: item.id as string,
      name,
      status,
      summary: `调用工具 ${name}`,
      ...(item.arguments !== undefined ? { input: safeJson(item.arguments) } : {}),
    })
  }

  private onCollabToolItem(item: Record<string, unknown>, completed: boolean): void {
    const tool = typeof item.tool === 'string' ? item.tool : 'agent'
    this.queue.push({
      type: 'tool_call',
      id: item.id as string,
      name: truncate(`collab/${tool}`, 128),
      status: toolStatus(item.status, completed),
      summary: `协调子代理（${tool}）`,
    })
  }

  private onTurnCompleted(params: Record<string, unknown>): void {
    const turn = isRecord(params.turn) ? params.turn : {}
    const turnId =
      typeof turn.id === 'string' && turn.id.length > 0
        ? turn.id
        : this.activeTurnId ?? ''
    const status = typeof turn.status === 'string' ? turn.status : 'failed'
    const state: 'completed' | 'interrupted' | 'failed' =
      status === 'completed' ? 'completed' : status === 'interrupted' ? 'interrupted' : 'failed'

    if (state === 'failed') {
      const message = extractTurnError(turn) ?? this.lastError ?? 'codex 本轮生成失败'
      this.queue.push({ type: 'error', kind: classifyError(message), message: this.redact(message) })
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
    if (!this.pendingApprovals.delete(key)) return
    this.queue.push({ type: 'approval_cancelled', nativeRef: key })
  }

  // -------------------------------------------------------------------------
  // 服务端审批请求
  // -------------------------------------------------------------------------

  private handleServerRequest(id: string | number, method: string, params: unknown): void {
    const record = isRecord(params) ? params : {}
    const key = String(id)
    const approval = this.buildApproval(key, method, record)
    if (approval === null) {
      // 非审批类服务端请求（用户输入、MCP elicitation 等）当前不支持：显式回错误，避免引擎悬挂。
      this.writeLine({ id, error: { code: -32601, message: `unsupported server request: ${method}` } })
      return
    }
    this.pendingApprovals.set(key, { id, method })
    this.queue.push(approval)
  }

  private buildApproval(
    nativeRef: string,
    method: string,
    params: Record<string, unknown>,
  ): Extract<AdapterEvent, { type: 'approval' }> | null {
    if (method === COMMAND_APPROVAL) {
      const command = typeof params.command === 'string' ? params.command : undefined
      const writeStdin = params.kind === 'writeStdin'
      return {
        type: 'approval',
        nativeRef,
        kind: writeStdin ? 'other' : 'command',
        tool: writeStdin ? 'write_stdin' : 'exec_command',
        summary: command !== undefined
          ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}`
          : '请求运行命令',
        ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
        ...(command !== undefined ? { command } : {}),
        choices: approvalChoices(params.availableDecisions),
      }
    }
    if (method === FILE_APPROVAL) {
      const reason = typeof params.reason === 'string' ? params.reason : ''
      return {
        type: 'approval',
        nativeRef,
        kind: 'file',
        tool: 'apply_patch',
        summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
        ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
          ? { target: params.grantRoot }
          : {}),
        choices: ['once', 'session', 'reject'],
      }
    }
    if (method === LEGACY_EXEC_APPROVAL) {
      const parts = Array.isArray(params.command)
        ? params.command.filter((part): part is string => typeof part === 'string')
        : []
      const command = parts.join(' ')
      return {
        type: 'approval',
        nativeRef,
        kind: 'command',
        tool: 'exec_command',
        summary: command.length > 0 ? `运行命令 ${truncate(command, SUMMARY_LIMIT)}` : '请求运行命令',
        ...(typeof params.cwd === 'string' && params.cwd.length > 0 ? { target: params.cwd } : {}),
        ...(command.length > 0 ? { command } : {}),
        choices: ['once', 'session', 'reject'],
      }
    }
    if (method === LEGACY_PATCH_APPROVAL) {
      const reason = typeof params.reason === 'string' ? params.reason : ''
      return {
        type: 'approval',
        nativeRef,
        kind: 'file',
        tool: 'apply_patch',
        summary: reason.length > 0 ? truncate(reason, SUMMARY_LIMIT) : '请求修改文件',
        ...(typeof params.grantRoot === 'string' && params.grantRoot.length > 0
          ? { target: params.grantRoot }
          : {}),
        choices: ['once', 'session', 'reject'],
      }
    }
    return null
  }

  private redact(text: string): string {
    let value = text
    for (const secret of this.secretValues) {
      value = value.split(secret).join('[REDACTED]')
    }
    return value
  }
}

export function createCodexAdapter(): EngineAdapter {
  return new CodexEngineAdapter()
}

// ---------------------------------------------------------------------------
// 辅助函数
// ---------------------------------------------------------------------------

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function modeSettings(mode: ChatMode): ModeSettings {
  if (mode === 'read-only' || mode === 'auto' || mode === 'full-access') {
    return MODE_SETTINGS[mode]
  }
  throw new Error(`mode ${mode} is not supported by codex`)
}

/**
 * app-server v2 UserInput：图片走 `localImage{path}`（host 与引擎同机，由 codex 自行读取），
 * 文本与其余附件拼成一个 text 项；纯图片消息不发空 text。
 */
function buildUserInput(text: string, attachments: readonly ChatAttachment[]): unknown[] {
  const input: unknown[] = attachments
    .filter(attachment => attachment.kind === 'image')
    .map(attachment => ({ type: 'localImage', path: attachment.path }))
  const composed = formatUserInput(
    text,
    attachments.filter(attachment => attachment.kind !== 'image'),
  )
  if (composed.length > 0 || input.length === 0) input.push({ type: 'text', text: composed })
  return input
}

/** 附件按「路径（+行号）」列表拼进文本；有内容时附 fenced 代码块。 */
function formatUserInput(text: string, attachments: readonly ChatAttachment[]): string {
  if (attachments.length === 0) return text
  const blocks = attachments.map(attachment => {
    const location = attachmentLocation(attachment)
    if (attachment.text !== undefined && attachment.text.length > 0) {
      return `- ${location}\n\`\`\`\n${attachment.text}\n\`\`\``
    }
    return `- ${location}`
  })
  return `${text}\n\n附加的上下文：\n${blocks.join('\n')}`
}

function attachmentLocation(attachment: ChatAttachment): string {
  if (attachment.kind === 'selection' && attachment.startLine !== undefined) {
    const end = attachment.endLine !== undefined ? `-${attachment.endLine}` : ''
    return `${attachment.path}:${attachment.startLine}${end}`
  }
  return attachment.path
}

function toolStatus(status: unknown, completed: boolean): ChatToolStatus {
  if (status === 'completed') return 'succeeded'
  if (
    status === 'failed' ||
    status === 'declined' ||
    status === 'errored' ||
    status === 'interrupted'
  ) {
    return 'failed'
  }
  return completed ? 'succeeded' : 'running'
}

function approvalChoices(available: unknown): ChatApprovalDecision[] {
  if (!Array.isArray(available)) return ['once', 'session', 'reject']
  const values = new Set(available.filter((value): value is string => typeof value === 'string'))
  const choices: ChatApprovalDecision[] = []
  if (values.has('accept') || values.has('approved')) choices.push('once')
  if (values.has('acceptForSession') || values.has('approved_for_session')) choices.push('session')
  if (
    values.has('decline') ||
    values.has('cancel') ||
    values.has('denied') ||
    values.has('abort')
  ) {
    choices.push('reject')
  }
  return choices.length > 0 ? choices : ['reject']
}

function approvalResult(
  method: string,
  decision: ChatApprovalDecision,
): Record<string, unknown> {
  if (method === COMMAND_APPROVAL || method === FILE_APPROVAL) {
    return {
      decision:
        decision === 'once' ? 'accept' : decision === 'session' ? 'acceptForSession' : 'decline',
    }
  }
  // 旧版 execCommandApproval / applyPatchApproval 使用 ReviewDecision。
  return {
    decision:
      decision === 'once'
        ? 'approved'
        : decision === 'session'
          ? 'approved_for_session'
          : { denied: { rejection: '用户拒绝' } },
  }
}

function extractErrorMessage(params: Record<string, unknown>): string | undefined {
  const error = isRecord(params.error) ? params.error : params
  return typeof error.message === 'string' ? error.message : undefined
}

function extractTurnError(turn: Record<string, unknown>): string | undefined {
  if (!isRecord(turn.error)) return undefined
  return typeof turn.error.message === 'string' ? turn.error.message : undefined
}

/** 认证错误优先，其次网络，其余归 engine。 */
function classifyError(message: string): 'auth' | 'network' | 'engine' {
  if (/(401|403|unauthor|invalid_api_key|authentication|api key|credential)/i.test(message)) {
    return 'auth'
  }
  if (
    /(ECONN|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|network|socket|connection|fetch failed|stream disconnected|timeout)/i.test(
      message,
    )
  ) {
    return 'network'
  }
  return 'engine'
}

function countDiff(diff: string): { added: number; removed: number } {
  let added = 0
  let removed = 0
  for (const line of diff.split('\n')) {
    if (line.startsWith('+++') || line.startsWith('---')) continue
    if (line.startsWith('+')) added += 1
    else if (line.startsWith('-')) removed += 1
  }
  return { added, removed }
}

function truncate(value: string, limit: number): string {
  return value.length > limit ? value.slice(0, limit) : value
}

function safeJson(value: unknown): string {
  try {
    const text = JSON.stringify(value)
    return text === undefined ? '' : text
  } catch {
    return ''
  }
}
