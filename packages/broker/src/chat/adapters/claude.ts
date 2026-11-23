import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatEngine,
  ChatMessage,
  ChatMode,
  ChatQueueItem,
  ChatRewindFilesResponse,
  ChatSendDelivery,
  ChatUsageState,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterApprovalProposal,
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  AnswerExtra,
  EngineAdapter,
  EngineRuntime,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { ClaudeApprovalManager } from './claude/approvals.js'
import { ClaudeCatalogStore } from './claude/catalog.js'
import {
  QUEUE_PREVIEW_LIMIT,
  buildArgs,
  buildSendText,
  classifyError,
  composeUserText,
  controlResponseFrame,
  errorMessage,
  isNodeError,
  isObject,
  locateSubagentTranscript,
  nonNegativeInt,
  positiveInt,
  previewText,
  readImageBlocks,
  readSubagentTranscript,
  stringArray,
  stringifyTruncated,
  substituteEnv,
  waitForExit,
} from './claude/helpers.js'
import { ClaudeStreamTracker } from './claude/stream.js'
import { ClaudeSubagentTracker } from './claude/subagents.js'
import {
  CHILD_HISTORY_PAGE_SIZE,
  CLAUDE_CHILD_REF_RE,
  CLOSE_INTERRUPT_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  CONTEXT_USAGE_TIMEOUT_MS,
  CONTROL_REQUEST_TIMEOUT_MS,
  ENGINE,
  INTERRUPT_TIMEOUT_MS,
  STDERR_LIMIT,
  type ActiveTurn,
  type ClaudeAdapterOptions,
  type CommandRecord,
  type ControlWaiter,
  type SpawnLike,
} from './claude/types.js'
import { collectSecretValues, redactSecrets } from './shared/redactor.js'

export type { ClaudeAdapterOptions }

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): EngineAdapter {
  return new ClaudeEngineAdapter(options)
}

class ClaudeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = ENGINE

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly spawnImpl: SpawnLike
  private readonly catalogStore: ClaudeCatalogStore
  private readonly subagents: ClaudeSubagentTracker
  private readonly stream: ClaudeStreamTracker
  private readonly approvals: ClaudeApprovalManager

  private child: ChildProcessWithoutNullStreams | null = null
  private mode: ChatMode = 'default'
  private sessionId: string | undefined
  private resumeId: string | undefined
  private chatId = ''
  private cwd: string = process.cwd()
  private configDir = ''
  private abortSignal: AbortSignal | undefined
  private closed = false
  private closing = false
  private exitedSent = false

  private turnCounter = 0
  private activeTurn: ActiveTurn | null = null
  private interruptRequested = false
  private interruptTimer: NodeJS.Timeout | null = null

  private lastMessageUuid: string | undefined
  private preparedUserUuid: string | undefined
  private turnWrittenPlanPath: string | undefined

  private stderrText = ''
  private redactValues: string[] = []
  private resultsInFlight = 0

  private readonly deliveryRecords = new Map<string, CommandRecord>()
  private readonly deliveryOrder: string[] = []
  private mcpStatusRequested = false

  private compactionActive = false
  private compactionTrigger: 'auto' | 'manual' = 'auto'
  private manualCompactionPending = false

  private readonly controlRequests = new Map<string, string>()
  private readonly controlWaiters = new Map<string, ControlWaiter>()
  private readonly contextUsageTimeoutMs: number
  private resultChain: Promise<void> = Promise.resolve()

  constructor(options: ClaudeAdapterOptions) {
    this.baseEnv = options.env ?? process.env
    this.contextUsageTimeoutMs = options.contextUsageTimeoutMs ?? CONTEXT_USAGE_TIMEOUT_MS
    this.spawnImpl =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], spawnOptions) as ChildProcessWithoutNullStreams)

    this.catalogStore = new ClaudeCatalogStore(event => this.emit(event))
    this.subagents = new ClaudeSubagentTracker({
      getSessionId: () => this.sessionId,
      isStopped: () => this.closed || this.exitedSent,
      getToolMeta: id => this.stream.getToolMeta(id),
      clearToolMeta: id => this.stream.clearToolMeta(id),
      emit: event => this.emit(event),
      redact: text => this.redact(text),
    })
    this.stream = new ClaudeStreamTracker({
      getConfigDir: () => this.configDir,
      getCurrentModel: () => this.catalogStore.currentModel,
      subagents: this.subagents,
      onLastMessageUuid: uuid => {
        this.lastMessageUuid = uuid
      },
      onPlanWritten: filePath => {
        this.turnWrittenPlanPath = filePath
      },
      emit: event => this.emit(event),
    })
    this.approvals = new ClaudeApprovalManager({
      getCwd: () => this.cwd,
      getConfigDir: () => this.configDir,
      getSessionId: () => this.sessionId,
      getChatId: () => this.chatId,
      getTurnWrittenPlanPath: () => this.turnWrittenPlanPath,
      isRunning: () => this.child !== null && !this.closed && !this.exitedSent,
      emit: event => this.emit(event),
      redact: text => this.redact(text),
      writeControlResponse: (id, response) => this.writeControlResponse(id, response),
      writeControlResponseAwait: (id, response) => this.writeControlResponseAwait(id, response),
    })
  }

  async start(options: EngineStartOptions): Promise<void> {
    if (this.child !== null) throw new Error('claude adapter already started')
    this.mode = options.mode
    this.resumeId = options.resumeId
    this.chatId = options.chatId
    this.cwd = options.cwd
    this.configDir = options.runtime.configDir
    this.abortSignal = options.signal
    this.redactValues = collectSecretValues(options.runtime.env, [], { skipProxyEnv: false })
    if (options.signal.aborted) {
      this.closed = true
      this.queue.close()
      return
    }

    const mcpServers = await this.loadMcpServers(options.runtime)
    const env: NodeJS.ProcessEnv = { ...this.baseEnv }
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_') || key.startsWith('CLAUDE_AGENT_SDK')) {
        delete env[key]
      }
    }
    env.CLAUDE_CONFIG_DIR = options.runtime.configDir
    env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1'
    Object.assign(env, options.runtime.env)

    const args = buildArgs(options, options.runtime)
    const child = this.spawnImpl(options.runtime.binPath, args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.attachChild(child)
    options.signal.addEventListener('abort', this.onAbort, { once: true })

    this.registerControlRequest(
      'initialize',
      this.writeControlRequest({
        subtype: 'initialize',
        ...(mcpServers !== undefined ? { mcpServers } : {}),
      }),
    )
  }

  events(): AsyncIterable<AdapterEvent> {
    return this.queue.iterator()
  }

  async catalog(): Promise<AdapterCatalog> {
    return this.catalogStore.buildCatalog()
  }

  prepareUserAnchor(payload: SendPayload) {
    const userUuid = payload.clientMessageId ?? randomUUID()
    const prevUuid = this.lastMessageUuid
    this.preparedUserUuid = userUuid
    this.lastMessageUuid = userUuid
    return {
      nativeSession: this.sessionId ?? this.resumeId ?? '',
      claude: {
        userUuid,
        ...(prevUuid !== undefined ? { prevUuid } : {}),
      },
    }
  }

  async send(payload: SendPayload): Promise<void> {
    if (this.closed) throw new Error('claude adapter is closed')
    if (this.child === null) throw new Error('claude adapter is not started')
    if (payload.shell !== undefined) {
      throw new Error('claude adapter does not support shell input')
    }
    if (payload.delivery === 'steer' || payload.delivery === 'next') {
      throw new Error(`claude adapter does not support delivery ${payload.delivery}`)
    }

    const running = this.activeTurn !== null
    if (running && payload.delivery === undefined) {
      throw new Error('claude adapter already has an active turn')
    }
    const queued = running && payload.delivery !== undefined

    const text = buildSendText(payload)
    if (text.trim().toLowerCase().startsWith('/compact')) this.manualCompactionPending = true

    const attachments = payload.attachments ?? []
    const images = await readImageBlocks(attachments)
    if (this.closed) throw new Error('claude adapter is closed')
    if (!queued && this.activeTurn !== null) {
      throw new Error('claude adapter already has an active turn')
    }

    const wasPrepared = this.preparedUserUuid !== undefined
    const uuid = this.preparedUserUuid ?? payload.clientMessageId ?? randomUUID()
    this.preparedUserUuid = undefined
    const composed = composeUserText(text, attachments)
    const content: unknown[] = [...images]
    if (composed.length > 0) content.push({ type: 'text', text: composed })
    const priority =
      payload.delivery === 'queue' ? 'later' : payload.delivery === 'interrupt' ? 'now' : undefined
    const frame = {
      type: 'user',
      ...(priority !== undefined ? { priority } : {}),
      uuid,
      message: { role: 'user', content },
      parent_tool_use_id: null,
      session_id: this.sessionId ?? '',
    }

    let record: CommandRecord | undefined
    if (queued) {
      record = {
        uuid,
        clientMessageId: payload.clientMessageId ?? uuid,
        preview: previewText(text),
        delivery: payload.delivery as ChatSendDelivery,
        state: 'queued',
        finished: false,
      }
      this.deliveryRecords.set(uuid, record)
      this.deliveryOrder.push(uuid)
      this.emitQueue()
    }
    try {
      this.writeJson(frame)
    } catch (error) {
      if (record !== undefined) {
        this.deliveryRecords.delete(uuid)
        this.removeDeliveryOrder(uuid)
        this.emitQueue()
      }
      throw error
    }
    if (!queued) {
      if (!wasPrepared) {
        const prevUuid = this.lastMessageUuid
        this.lastMessageUuid = uuid
        this.emit({
          type: 'message_anchor',
          role: 'user',
          ...(payload.clientMessageId !== undefined
            ? { clientMessageId: payload.clientMessageId }
            : {}),
          nativeSession: this.sessionId ?? this.resumeId ?? '',
          claude: {
            userUuid: uuid,
            ...(prevUuid !== undefined ? { prevUuid } : {}),
          },
        })
      }
      const turnId = `turn-${++this.turnCounter}`
      this.activeTurn = { id: turnId, commandUuid: uuid }
      this.turnWrittenPlanPath = undefined
      this.interruptRequested = false
      this.emit({ type: 'turn_started', turnId })
    }
  }

  async interrupt(): Promise<void> {
    if (this.closed || this.child === null) return
    const turn = this.activeTurn
    if (turn === null) return
    this.interruptRequested = true
    this.registerControlRequest('interrupt', this.writeControlRequest({ subtype: 'interrupt' }))
    this.clearInterruptTimer()
    const turnId = turn.id
    this.interruptTimer = setTimeout(() => {
      if (this.activeTurn?.id === turnId) this.killQuietly('SIGINT')
    }, INTERRUPT_TIMEOUT_MS)
    this.interruptTimer.unref?.()
  }

  async setMode(mode: ChatMode): Promise<void> {
    this.mode = mode
    if (this.closed || this.child === null) return
    this.registerControlRequest(
      'set_permission_mode',
      this.writeControlRequest({ subtype: 'set_permission_mode', mode }),
    )
  }

  async answer(nativeRef: string, decision: ChatApprovalDecision, extra?: AnswerExtra): Promise<void> {
    return this.approvals.answer(nativeRef, decision, extra)
  }

  async answerQuestion(nativeRef: string, response: AdapterQuestionAnswer): Promise<void> {
    return this.approvals.answerQuestion(nativeRef, response)
  }

  async repropose(nativeRef: string): Promise<AdapterApprovalProposal | null> {
    return this.approvals.repropose(nativeRef)
  }

  async setModel(req: SetModelRequest): Promise<void> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    const requestId = this.writeControlRequest({ subtype: 'set_model', model: req.model })
    this.controlRequests.set(requestId, 'set_model')
    const payload = await this.awaitControlResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined) throw new Error(`切换模型失败：${req.model}`)
    const model =
      typeof payload['model'] === 'string' && payload['model'].length > 0
        ? payload['model']
        : req.model
    if (model !== this.catalogStore.currentModel) {
      this.catalogStore.currentModel = model.slice(0, 200)
      this.catalogStore.emitCatalog()
    }
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (req.op !== 'cancel') {
      throw new Error(`claude adapter does not support queueEdit ${req.op}`)
    }
    if (!this.catalogStore.queueCancelSupported || this.closed || this.child === null) {
      throw new Error('claude adapter does not support queue cancel')
    }
    const record = this.findDeliveryByClientMessageId(req.clientMessageId)
    if (record === undefined || record.state !== 'queued') {
      throw new Error(`claude adapter has no queued message ${req.clientMessageId}`)
    }
    const requestId = this.writeControlRequest({
      subtype: 'cancel_async_message',
      message_uuid: record.uuid,
    })
    this.controlRequests.set(requestId, 'cancel_async_message')
    const payload = await this.awaitControlResponse(requestId, CONTROL_REQUEST_TIMEOUT_MS)
    if (payload === undefined || payload['cancelled'] !== true) {
      throw new Error(`取消排队项失败：${req.clientMessageId}`)
    }
  }

  async fork(req: {
    nativeSession: string
    userUuid?: string
    prevUuid?: string
  }): Promise<{ resumeId: string; forkFrom?: { resumeId: string; prevUuid?: string } }> {
    if (req.prevUuid === undefined || req.prevUuid.length === 0) {
      throw new Error('claude fork requires prevUuid')
    }
    return {
      resumeId: req.nativeSession,
      forkFrom: { resumeId: req.nativeSession, prevUuid: req.prevUuid },
    }
  }

  async rewindFiles(req: { userUuid: string }): Promise<ChatRewindFilesResponse> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    const dryId = this.writeControlRequest({
      subtype: 'rewind_files',
      user_message_id: req.userUuid,
      dry_run: true,
    })
    this.controlRequests.set(dryId, 'rewind_files')
    const dryPayload = await this.awaitControlResponse(dryId, CONTROL_REQUEST_TIMEOUT_MS)
    if (dryPayload === undefined) return { status: 'failed', error: '文件检查点预检失败' }
    if (dryPayload['canRewind'] === false) {
      const errText =
        typeof dryPayload['error'] === 'string' && dryPayload['error'].length > 0
          ? dryPayload['error']
          : '无法回退到该消息的文件检查点'
      return { status: 'failed', error: this.redact(errText) }
    }
    const filesChanged = stringArray(dryPayload['filesChanged']).slice(0, 1024)
    if (filesChanged.length === 0) return { status: 'skipped', filesChanged: [] }

    const execId = this.writeControlRequest({
      subtype: 'rewind_files',
      user_message_id: req.userUuid,
      dry_run: false,
    })
    this.controlRequests.set(execId, 'rewind_files')
    const execPayload = await this.awaitControlResponse(execId, CONTROL_REQUEST_TIMEOUT_MS)
    if (execPayload === undefined || execPayload['canRewind'] === false) {
      const errText =
        execPayload !== undefined && typeof execPayload['error'] === 'string'
          ? execPayload['error']
          : '文件回退执行失败'
      return { status: 'failed', filesChanged, error: this.redact(errText) }
    }
    const failed = stringArray(execPayload['failed']).slice(0, 1024)
    if (failed.length > 0) {
      return {
        status: 'partial',
        filesChanged,
        failed,
        ...(typeof execPayload['error'] === 'string'
          ? { error: this.redact(execPayload['error']) }
          : {}),
      }
    }
    return { status: 'ok', filesChanged }
  }

  async compact(): Promise<void> {
    await this.send({ text: '', command: { name: 'compact' } })
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    if (this.closed || this.child === null) throw new Error('claude adapter is not started')
    if (req.op === 'toggle' && req.name !== undefined && req.enabled !== undefined) {
      const toggleId = this.writeControlRequest({
        subtype: 'mcp_toggle',
        serverName: req.name,
        name: req.name,
        enabled: req.enabled,
      })
      this.controlRequests.set(toggleId, 'mcp_toggle')
      const payload = await this.awaitControlResponse(toggleId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.catalogStore.applyMcpStatus(payload)) {
        this.catalogStore.mcpServers = this.catalogStore.mcpServers.map(item =>
          item.name === req.name
            ? { ...item, state: req.enabled ? 'connected' : 'disabled' }
            : item,
        )
      }
    } else if (req.op === 'reconnect' && req.name !== undefined) {
      const reconnectId = this.writeControlRequest({
        subtype: 'mcp_reconnect',
        serverName: req.name,
        name: req.name,
      })
      this.controlRequests.set(reconnectId, 'mcp_reconnect')
      const payload = await this.awaitControlResponse(reconnectId, CONTROL_REQUEST_TIMEOUT_MS)
      if (payload !== undefined && !this.catalogStore.applyMcpStatus(payload)) {
        this.catalogStore.mcpServers = this.catalogStore.mcpServers.map(item =>
          item.name === req.name ? { ...item, state: 'connected' } : item,
        )
      }
    }

    const statusId = this.writeControlRequest({ subtype: 'mcp_status' })
    this.controlRequests.set(statusId, 'mcp_status')
    const statusPayload = await this.awaitControlResponse(statusId, CONTROL_REQUEST_TIMEOUT_MS)
    if (statusPayload !== undefined) this.catalogStore.applyMcpStatus(statusPayload)
    this.catalogStore.emitCatalog()
    return [...this.catalogStore.mcpServers]
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<{ messages: ChatMessage[]; nextCursor?: string }> {
    const match = CLAUDE_CHILD_REF_RE.exec(req.childRef)
    if (match === null) throw new Error('无效的子会话引用')
    if (this.configDir.length === 0) throw new Error('claude adapter is not started')
    const [, sessionId, agentId] = match as unknown as [string, string, string]
    const file = await locateSubagentTranscript(this.configDir, sessionId, agentId)
    if (file === undefined) throw new Error('子会话记录不存在')
    const all = await readSubagentTranscript(file)
    const offset =
      req.cursor !== undefined && /^\d+$/.test(req.cursor) ? Number.parseInt(req.cursor, 10) : 0
    const slice = all.slice(offset, offset + CHILD_HISTORY_PAGE_SIZE)
    const nextOffset = offset + slice.length
    return {
      messages: slice,
      ...(nextOffset < all.length ? { nextCursor: String(nextOffset) } : {}),
    }
  }

  async close(): Promise<void> {
    if (this.closed && this.child === null) return
    this.closing = true
    this.closed = true
    this.clearInterruptTimer()
    this.resolveControlWaiters()
    if (this.abortSignal !== undefined) {
      this.abortSignal.removeEventListener('abort', this.onAbort)
      this.abortSignal = undefined
    }
    const child = this.child
    if (child !== null) {
      if (
        this.subagents.hasRunningBackground() &&
        child.exitCode === null &&
        child.signalCode === null &&
        !child.stdin.destroyed &&
        child.stdin.writable
      ) {
        try {
          const requestId = this.writeControlRequest({ subtype: 'interrupt' })
          this.controlRequests.set(requestId, 'interrupt')
          await this.awaitControlResponse(requestId, CLOSE_INTERRUPT_TIMEOUT_MS)
        } catch {
          // stdin 已不可写：照常关闭。
        }
      }
      if (!child.stdin.destroyed) child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        const exited = await waitForExit(child, CLOSE_TIMEOUT_MS)
        if (!exited) {
          this.killQuietly('SIGTERM')
          const terminated = await waitForExit(child, CLOSE_TIMEOUT_MS)
          if (!terminated) this.killQuietly('SIGKILL')
        }
      }
      this.child = null
    }
    this.subagents.failRunning('对话已关闭，子代理未完成', '对话已关闭，后台任务未完成')
    this.queue.close()
  }

  // -------------------------------------------------------------------------
  // 子进程与协议帧
  // -------------------------------------------------------------------------

  private attachChild(child: ChildProcessWithoutNullStreams): void {
    let buffer = ''
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      buffer += chunk
      let index = buffer.indexOf('\n')
      while (index >= 0) {
        const line = buffer.slice(0, index).trim()
        buffer = buffer.slice(index + 1)
        if (line.length > 0) this.handleLine(line)
        index = buffer.indexOf('\n')
      }
    })

    child.stderr.setEncoding('utf8')
    child.stderr.on('data', (chunk: string) => {
      this.stderrText += chunk
      if (this.stderrText.length > STDERR_LIMIT) {
        this.stderrText = this.stderrText.slice(-STDERR_LIMIT)
      }
    })

    child.once('error', error => {
      this.clearInterruptTimer()
      this.emit({ type: 'error', kind: 'engine', message: this.redact(error.message) })
      this.finishExit(null)
    })

    child.once('close', (code, signal) => {
      this.clearInterruptTimer()
      const interrupted = this.interruptRequested
      this.interruptRequested = false
      if (!this.closing && !interrupted && !this.exitedSent && code !== 0) {
        const detail = this.stderrText.trim()
        const fallback =
          code !== null ? `引擎异常退出（代码 ${code}）` : `引擎异常退出（信号 ${signal ?? 'unknown'}）`
        this.emit({
          type: 'error',
          kind: 'engine',
          message: this.redact(detail.length > 0 ? detail : fallback),
        })
      }
      this.finishExit(code)
    })
  }

  private finishExit(code: number | null): void {
    this.activeTurn = null
    this.approvals.clear()
    this.deliveryRecords.clear()
    this.deliveryOrder.length = 0
    this.stream.flushThinkingBlocks()
    this.resolveControlWaiters()
    this.subagents.failRunning('引擎已退出，子代理未完成', '引擎已退出，后台任务未完成')
    if (!this.exitedSent) {
      this.exitedSent = true
      this.emit({ type: 'exited', code })
    }
    this.queue.close()
  }

  private handleLine(line: string): void {
    let frame: unknown
    try {
      frame = JSON.parse(line)
    } catch {
      return
    }
    if (!isObject(frame)) return
    this.noteSession(frame['session_id'])

    const type = frame['type']
    if (type === 'system') {
      this.handleSystemFrame(frame)
      return
    }
    if (type === 'sdk_status') {
      this.handleStatusFrame(frame['status'], frame['metadata'])
      return
    }
    if (type === 'compact_progress') {
      this.handleCompactProgress(frame['event'])
      return
    }
    if (type === 'command_lifecycle') {
      this.handleCommandLifecycle(frame)
      return
    }
    if (type === 'stream_event') {
      this.stream.handleStreamEvent(frame['event'])
      return
    }
    if (type === 'assistant') {
      this.stream.handleAssistant(frame)
      return
    }
    if (type === 'user') {
      this.stream.handleToolResults(frame)
      return
    }
    if (type === 'result') {
      this.resultsInFlight += 1
      this.resultChain = this.resultChain
        .then(() => this.handleResult(frame))
        .catch(error => {
          this.emit({ type: 'error', kind: 'internal', message: this.redact(errorMessage(error)) })
        })
        .finally(() => {
          this.resultsInFlight -= 1
        })
      return
    }
    if (type === 'control_request') {
      this.approvals.handleControlRequest(frame)
      return
    }
    if (type === 'control_response') {
      this.handleControlResponse(frame['response'])
      return
    }
    if (type === 'control_cancel_request') {
      const requestId = frame['request_id']
      if (typeof requestId === 'string') this.approvals.cancel(requestId)
    }
  }

  private handleSystemFrame(frame: Record<string, unknown>): void {
    const subtype = frame['subtype']
    if (subtype === 'init') {
      this.noteSession(frame['session_id'])
      this.handleSystemInit(frame)
      return
    }
    if (subtype === 'commands_changed') {
      const commands = frame['commands']
      if (Array.isArray(commands)) this.catalogStore.setRichCommands(commands)
      this.catalogStore.emitCatalog()
      return
    }
    if (subtype === 'compact_boundary') {
      this.handleCompactBoundary(frame)
      return
    }
    if (subtype === 'status') {
      this.handleStatusFrame(frame['status'], frame['metadata'])
      if (frame['status'] === 'requesting' && stringArray(frame['user_message_uuids']).length === 0) {
        this.maybeStartEngineTurn()
      }
      return
    }
    if (subtype === 'task_started') {
      this.subagents.handleTaskStarted(frame)
      return
    }
    if (subtype === 'task_progress') {
      this.subagents.handleTaskProgress(frame)
      return
    }
    if (subtype === 'task_updated') {
      this.subagents.handleTaskUpdated(frame)
      return
    }
    if (subtype === 'task_notification') {
      this.subagents.handleTaskNotification(frame)
      return
    }
    if (subtype === 'background_tasks_changed') {
      this.subagents.handleBackgroundTasksChanged(frame['tasks'])
      return
    }
    this.noteSession(frame['session_id'])
  }

  private maybeStartEngineTurn(): void {
    if (this.resultsInFlight > 0) {
      this.resultChain = this.resultChain.then(() => this.startEngineTurn())
      return
    }
    this.startEngineTurn()
  }

  private startEngineTurn(): void {
    if (this.activeTurn !== null || this.closed || this.exitedSent) return
    const turnId = `turn-${++this.turnCounter}`
    this.activeTurn = { id: turnId }
    this.turnWrittenPlanPath = undefined
    this.interruptRequested = false
    this.emit({ type: 'turn_started', turnId })
  }

  private noteSession(value: unknown): void {
    if (typeof value !== 'string' || value.length === 0) return
    if (value === this.sessionId) return
    this.sessionId = value
    this.emit({ type: 'engine_session', resumeId: value })
  }

  private handleSystemInit(frame: Record<string, unknown>): void {
    this.catalogStore.setTerminalCommands(frame['terminal_slash_commands'])
    const slashCommands = stringArray(frame['slash_commands'])
    if (slashCommands.length > 0) this.catalogStore.mergeCommandNames(slashCommands)
    this.catalogStore.applyModel(frame['model'])
    const capabilities = stringArray(frame['capabilities'])
    this.catalogStore.queueCancelSupported = capabilities.includes('interrupt_cancel_queued_v1')
    const skills = stringArray(frame['skills'])
    if (skills.length > 0) this.catalogStore.setSkillNames(skills)
    this.catalogStore.mergeAgentNames(stringArray(frame['agents']))
    this.catalogStore.emitCatalog()
  }

  private handleStatusFrame(status: unknown, metadata: unknown): void {
    if (status === 'compacting') {
      this.startCompaction()
      return
    }
    if (status === null && isObject(metadata) && metadata['compactResult'] === 'failed') {
      this.compactionActive = false
      this.emit({ type: 'compaction', phase: 'failed', trigger: this.compactionTrigger })
    }
  }

  private handleCompactProgress(event: unknown): void {
    if (!isObject(event)) return
    if (event['type'] === 'compact_start') this.startCompaction()
  }

  private startCompaction(): void {
    if (this.compactionActive) return
    this.compactionActive = true
    this.compactionTrigger = this.manualCompactionPending ? 'manual' : 'auto'
    this.manualCompactionPending = false
    this.emit({ type: 'compaction', phase: 'started', trigger: this.compactionTrigger })
  }

  private handleCompactBoundary(frame: Record<string, unknown>): void {
    const metadata = isObject(frame['compact_metadata']) ? frame['compact_metadata'] : {}
    const trigger = metadata['trigger'] === 'manual' ? 'manual' : 'auto'
    const preTokens = nonNegativeInt(metadata['pre_tokens'])
    this.compactionActive = false
    this.compactionTrigger = trigger
    this.emit({
      type: 'compaction',
      phase: 'completed',
      trigger,
      ...(preTokens !== undefined ? { preTokens } : {}),
    })
  }

  private handleCommandLifecycle(frame: Record<string, unknown>): void {
    const uuid = frame['command_uuid']
    const state = frame['state']
    if (typeof uuid !== 'string' || typeof state !== 'string') return
    const record = this.deliveryRecords.get(uuid)
    if (record === undefined) return

    if (state === 'queued') {
      if (record.state !== 'queued') {
        record.state = 'queued'
        this.emitQueue()
      }
      return
    }
    if (state === 'started') {
      if (record.state !== 'delivered') {
        record.state = 'delivered'
        this.emitQueue()
      }
      if (record.turnId === undefined) {
        if (this.activeTurn !== null) {
          this.finishTurn(this.activeTurn, 'interrupted', 'user_interrupt')
        }
        const prevUuid = this.lastMessageUuid
        this.lastMessageUuid = uuid
        this.emit({
          type: 'message_anchor',
          role: 'user',
          clientMessageId: record.clientMessageId,
          nativeSession: this.sessionId ?? this.resumeId ?? '',
          claude: {
            userUuid: uuid,
            ...(prevUuid !== undefined ? { prevUuid } : {}),
          },
        })
        const turnId = `turn-${++this.turnCounter}`
        record.turnId = turnId
        this.activeTurn = { id: turnId, commandUuid: uuid }
        this.turnWrittenPlanPath = undefined
        this.interruptRequested = false
        this.emit({ type: 'turn_started', turnId })
      }
      return
    }
    if (state === 'completed') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'completed')
      }
      this.deliveryRecords.delete(uuid)
      this.removeDeliveryOrder(uuid)
      this.emitQueue()
      return
    }
    if (state === 'cancelled') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'interrupted', 'user_interrupt')
      }
      record.finished = true
      if (record.state !== 'cancelled') {
        record.state = 'cancelled'
        this.emitQueue()
      }
      return
    }
    if (state === 'discarded' || state === 'refused') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'failed')
      }
      record.finished = true
      if (record.state !== 'failed') {
        record.state = 'failed'
        this.emitQueue()
      }
    }
  }

  private finishTurn(
    turn: ActiveTurn,
    state: 'completed' | 'interrupted' | 'failed',
    reason?: 'user_interrupt',
  ): void {
    if (this.activeTurn !== null && this.activeTurn.id === turn.id) this.activeTurn = null
    if (turn.commandUuid !== undefined) {
      const record = this.deliveryRecords.get(turn.commandUuid)
      if (record !== undefined) record.finished = true
    }
    this.clearInterruptTimer()
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  private emitQueue(): void {
    const items: ChatQueueItem[] = []
    for (const uuid of this.deliveryOrder) {
      const record = this.deliveryRecords.get(uuid)
      if (record === undefined) continue
      items.push({
        clientMessageId: record.clientMessageId.slice(0, 128),
        preview: record.preview.slice(0, QUEUE_PREVIEW_LIMIT),
        delivery: record.delivery,
        state: record.state,
        version: 1,
        actions:
          record.state === 'queued' && this.catalogStore.queueCancelSupported ? ['cancel'] : [],
      })
    }
    this.emit({ type: 'queue', items: items.slice(-64) })
  }

  private removeDeliveryOrder(uuid: string): void {
    const index = this.deliveryOrder.indexOf(uuid)
    if (index >= 0) this.deliveryOrder.splice(index, 1)
  }

  private findDeliveryByClientMessageId(clientMessageId: string): CommandRecord | undefined {
    for (const record of this.deliveryRecords.values()) {
      if (record.clientMessageId === clientMessageId) return record
    }
    return undefined
  }

  private handleControlResponse(response: unknown): void {
    if (!isObject(response)) return
    const requestId = response['request_id']
    if (typeof requestId !== 'string') return
    const kind = this.controlRequests.get(requestId)
    this.controlRequests.delete(requestId)
    const waiter = this.controlWaiters.get(requestId)
    if (waiter !== undefined) {
      this.controlWaiters.delete(requestId)
      clearTimeout(waiter.timer)
      waiter.resolve(
        response['subtype'] === 'error'
          ? undefined
          : isObject(response['response'])
            ? response['response']
            : {},
      )
    }
    if (response['subtype'] === 'error') {
      const error = response['error']
      const message = typeof error === 'string' ? error : stringifyTruncated(error)
      if (kind === 'initialize') {
        this.emit({
          type: 'error',
          kind: 'unsupported',
          message: this.redact(message.length > 0 ? message : '引擎不支持 initialize 控制请求'),
        })
      }
      return
    }
    const payload = isObject(response['response']) ? response['response'] : {}
    if (kind === 'initialize') {
      const commands = payload['commands']
      if (Array.isArray(commands)) this.catalogStore.setRichCommands(commands)
      const agents = payload['agents']
      if (Array.isArray(agents)) this.catalogStore.mergeAgentObjects(agents)
      this.catalogStore.emitCatalog()
      this.requestMcpStatus()
      return
    }
    if (kind === 'mcp_status') {
      if (this.catalogStore.applyMcpStatus(payload)) this.catalogStore.emitCatalog()
    }
  }

  private requestMcpStatus(): void {
    if (this.mcpStatusRequested || this.closed || this.child === null) return
    this.mcpStatusRequested = true
    try {
      this.registerControlRequest(
        'mcp_status',
        this.writeControlRequest({ subtype: 'mcp_status' }),
      )
    } catch {
      // 进程已退出。
    }
  }

  private async fetchContextUsage(): Promise<ChatUsageState['context'] | undefined> {
    if (this.closed || this.exitedSent || this.child === null) return undefined
    let requestId: string
    try {
      requestId = this.writeControlRequest({ subtype: 'get_context_usage', detail: 'summary' })
    } catch {
      return undefined
    }
    this.controlRequests.set(requestId, 'get_context_usage')
    const payload = await this.awaitControlResponse(requestId, this.contextUsageTimeoutMs)
    if (payload === undefined) return undefined
    this.catalogStore.applyModel(payload['model'])
    this.catalogStore.enrichSkills(payload['skills'])
    const usedTokens = nonNegativeInt(payload['totalTokens'])
    if (usedTokens === undefined) return undefined
    const limitTokens = positiveInt(payload['maxTokens'])
    return {
      usedTokens,
      ...(limitTokens !== undefined ? { limitTokens } : {}),
    }
  }

  private awaitControlResponse(
    requestId: string,
    timeoutMs: number,
  ): Promise<Record<string, unknown> | undefined> {
    return new Promise(resolve => {
      const timer = setTimeout(() => {
        this.controlWaiters.delete(requestId)
        resolve(undefined)
      }, timeoutMs)
      timer.unref?.()
      this.controlWaiters.set(requestId, { resolve, timer })
    })
  }

  private resolveControlWaiters(): void {
    for (const waiter of this.controlWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.resolve(undefined)
    }
    this.controlWaiters.clear()
  }

  private async handleResult(frame: Record<string, unknown>): Promise<void> {
    const isError = frame['is_error'] === true
    const rawText = typeof frame['result'] === 'string' ? frame['result'] : undefined
    const interruptedBeforeResult = this.interruptRequested
    if (isError && !interruptedBeforeResult) {
      const text = rawText ?? ''
      this.emit({
        type: 'error',
        kind: classifyError(text),
        message: this.redact(text.length > 0 ? text : '引擎执行失败'),
      })
    }
    if (rawText !== undefined && rawText.length > 0) {
      this.emit({ type: 'assistant_message', text: rawText })
    }
    this.stream.flushThinkingBlocks()

    const turn = this.activeTurn
    const interrupted = this.interruptRequested
    const context = await this.fetchContextUsage()
    const usage = this.stream.buildUsageState(frame, context)
    if (usage !== undefined) this.emit({ type: 'usage', ...usage })

    this.activeTurn = null
    if (turn?.commandUuid !== undefined) {
      const record = this.deliveryRecords.get(turn.commandUuid)
      if (record !== undefined) record.finished = true
    }
    this.interruptRequested = false
    this.manualCompactionPending = false
    this.clearInterruptTimer()
    if (turn === null) return
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state: interrupted ? 'interrupted' : isError ? 'failed' : 'completed',
      ...(interrupted ? { reason: 'user_interrupt' as const } : {}),
    })
  }

  private registerControlRequest(kind: string, requestId: string): void {
    this.controlRequests.set(requestId, kind)
  }

  private writeControlRequest(request: Record<string, unknown>): string {
    const requestId = randomBytes(8).toString('hex')
    this.writeJson({ type: 'control_request', request_id: requestId, request })
    return requestId
  }

  private writeControlResponse(requestId: string, response: Record<string, unknown>): void {
    this.writeJson(controlResponseFrame(requestId, response))
  }

  private writeControlResponseAwait(
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    return this.writeJsonAwait(controlResponseFrame(requestId, response))
  }

  private writeJson(frame: unknown): void {
    const child = this.child
    if (child === null || child.stdin.destroyed || !child.stdin.writable) {
      throw new Error('claude adapter stdin is not writable')
    }
    child.stdin.write(`${JSON.stringify(frame)}\n`)
  }

  private writeJsonAwait(frame: unknown): Promise<void> {
    const child = this.child
    if (this.closed || child === null || child.stdin.destroyed || !child.stdin.writable) {
      return Promise.reject(new Error('claude adapter stdin is not writable'))
    }
    return new Promise<void>((resolve, reject) => {
      child.stdin.write(`${JSON.stringify(frame)}\n`, error => {
        if (error) reject(error)
        else resolve()
      })
    })
  }

  private async loadMcpServers(runtime: EngineRuntime): Promise<Record<string, unknown> | undefined> {
    let raw: string
    try {
      raw = await readFile(join(runtime.configDir, 'mcp.json'), 'utf8')
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') return undefined
      throw error
    }
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch {
      return undefined
    }
    if (!isObject(parsed) || !isObject(parsed['mcpServers'])) return undefined
    const expanded = substituteEnv(parsed['mcpServers'], runtime.env)
    return isObject(expanded) && Object.keys(expanded).length > 0 ? expanded : undefined
  }

  private emit(event: AdapterEvent): void {
    this.queue.push(event)
  }

  private redact(text: string): string {
    return redactSecrets(text, this.redactValues)
  }

  private clearInterruptTimer(): void {
    if (this.interruptTimer !== null) {
      clearTimeout(this.interruptTimer)
      this.interruptTimer = null
    }
  }

  private killQuietly(signal: NodeJS.Signals): void {
    try {
      this.child?.kill(signal)
    } catch {
      // 进程已退出。
    }
  }

  private readonly onAbort = (): void => {
    void this.close()
  }
}
