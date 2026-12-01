import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import { randomUUID } from 'node:crypto'

import type {
  ChatApprovalDecision,
  ChatCatalogMcp,
  ChatChildHistoryResponse,
  ChatEngine,
  ChatMode,
  ChatRewindFilesResponse,
  ChatSendDelivery,
} from '@starhive/protocol'

import { AsyncQueue } from '../async-queue.js'
import type {
  AdapterApprovalProposal,
  AdapterCatalog,
  AdapterEvent,
  AdapterQuestionAnswer,
  AnswerExtra,
  EngineAdapter,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../contracts.js'
import { ClaudeApprovalManager } from './claude/approvals.js'
import { ClaudeCatalogStore } from './claude/catalog.js'
import { ClaudeControlChannel, loadClaudeMcpServers } from './claude/control.js'
import {
  buildArgs,
  buildSendText,
  classifyError,
  composeUserText,
  errorMessage,
  isObject,
  nonNegativeInt,
  readImageBlocks,
  stringArray,
  waitForExit,
} from './claude/helpers.js'
import { ClaudeDeliveryQueue } from './claude/queue.js'
import { ClaudeStreamTracker } from './claude/stream.js'
import { ClaudeSubagentTracker } from './claude/subagents.js'
import {
  CLOSE_INTERRUPT_TIMEOUT_MS,
  CLOSE_TIMEOUT_MS,
  CONTEXT_USAGE_TIMEOUT_MS,
  ENGINE,
  INTERRUPT_TIMEOUT_MS,
  STDERR_LIMIT,
  type ActiveTurn,
  type ClaudeAdapterOptions,
  type CommandRecord,
  type SpawnLike,
} from './claude/types.js'
import { buildPlanEnv } from '../host/planWatcher.js'
import { killChildOrGroup } from './shared/process.js'
import { applyExtraPathDirs, collectSecretValues, redactSecrets } from './shared/redactor.js'

export type { ClaudeAdapterOptions }

export function createClaudeAdapter(options: ClaudeAdapterOptions = {}): EngineAdapter {
  return new ClaudeEngineAdapter(options)
}

class ClaudeEngineAdapter implements EngineAdapter {
  readonly engine: ChatEngine = ENGINE

  private readonly queue = new AsyncQueue<AdapterEvent>()
  private readonly baseEnv: NodeJS.ProcessEnv
  private readonly spawnImpl: SpawnLike
  private readonly usesDetachedGroup: boolean
  private readonly catalogStore: ClaudeCatalogStore
  private readonly subagents: ClaudeSubagentTracker
  private readonly stream: ClaudeStreamTracker
  private readonly approvals: ClaudeApprovalManager
  private readonly control: ClaudeControlChannel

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
  private receivedInit = false
  private resumeFallbackUsed = false
  private spawnContext: {
    options: EngineStartOptions
    env: NodeJS.ProcessEnv
    mcpServers: Record<string, unknown> | undefined
  } | null = null

  private turnCounter = 0
  private activeTurn: ActiveTurn | null = null
  private interruptRequested = false
  private interruptTimer: NodeJS.Timeout | null = null

  private lastMessageUuid: string | undefined
  private preparedUserUuid: string | undefined
  private turnWrittenPlanPath: string | undefined
  private firstUserPrompt: string | undefined

  private stderrText = ''
  private startupResumeError = false
  private redactValues: string[] = []
  private resultsInFlight = 0

  private readonly deliveryQueue = new ClaudeDeliveryQueue()

  private compactionActive = false
  private compactionTrigger: 'auto' | 'manual' = 'auto'
  private manualCompactionPending = false

  private resultChain: Promise<void> = Promise.resolve()

  constructor(options: ClaudeAdapterOptions) {
    this.baseEnv = options.env ?? process.env
    const contextUsageTimeoutMs = options.contextUsageTimeoutMs ?? CONTEXT_USAGE_TIMEOUT_MS
    this.usesDetachedGroup = options.spawn === undefined && process.platform !== 'win32'
    this.spawnImpl =
      options.spawn ??
      ((command, args, spawnOptions) =>
        spawn(command, [...args], {
          ...spawnOptions,
          ...(this.usesDetachedGroup ? { detached: true } : {}),
        }) as ChildProcessWithoutNullStreams)

    this.catalogStore = new ClaudeCatalogStore(event => this.emit(event))
    this.control = new ClaudeControlChannel({
      isRunning: () => !this.closed && this.child !== null,
      isStopped: () => this.closed || this.exitedSent,
      getConfigDir: () => this.configDir,
      contextUsageTimeoutMs,
      catalogStore: this.catalogStore,
      writeJson: frame => this.writeJson(frame),
      writeJsonAwait: frame => this.writeJsonAwait(frame),
      emit: event => this.emit(event),
      redact: text => this.redact(text),
    })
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
        this.emit({ type: 'plan_file_hint', path: filePath })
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
      writeControlResponse: (id, response) => this.control.writeResponse(id, response),
      writeControlResponseAwait: (id, response) => this.control.writeResponseAwait(id, response),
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

    const mcpServers = await loadClaudeMcpServers(options.runtime)
    const env: NodeJS.ProcessEnv = { ...this.baseEnv }
    for (const key of Object.keys(env)) {
      if (key === 'CLAUDECODE' || key.startsWith('CLAUDE_CODE_') || key.startsWith('CLAUDE_AGENT_SDK')) delete env[key]
    }
    env.CLAUDE_CONFIG_DIR = options.runtime.configDir
    env.CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING = '1'
    Object.assign(env, options.runtime.env, buildPlanEnv(options.chatId, options.planDir))
    applyExtraPathDirs(env, options.runtime.extraPathDirs)
    if (options.runtime.authMode === 'subscription') {
      delete env.ANTHROPIC_BASE_URL
      delete env.ANTHROPIC_AUTH_TOKEN
      delete env.ANTHROPIC_API_KEY
    }

    this.spawnContext = { options, env, mcpServers }
    this.receivedInit = false
    this.resumeFallbackUsed = false
    this.stream.resetUsageBaseline(options.resumeId !== undefined || options.forkFrom !== undefined)
    options.signal.addEventListener('abort', this.onAbort, { once: true })
    this.spawnChild(options, env, mcpServers)
  }

  private spawnChild(
    options: EngineStartOptions,
    env: NodeJS.ProcessEnv,
    mcpServers: Record<string, unknown> | undefined,
  ): void {
    const args = buildArgs(options, options.runtime)
    const child = this.spawnImpl(options.runtime.binPath, args, {
      cwd: options.cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    this.child = child
    this.attachChild(child)

    this.control.registerRequest(
      'initialize',
      this.control.writeRequest({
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
    if (
      this.resumeId === undefined &&
      this.firstUserPrompt === undefined &&
      payload.command === undefined &&
      payload.shell === undefined
    ) {
      const trimmedPrompt = payload.text.trim()
      if (trimmedPrompt.length > 0) this.firstUserPrompt = trimmedPrompt.slice(0, 1_000)
    }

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
      record = this.deliveryQueue.add({
        uuid,
        clientMessageId: payload.clientMessageId ?? uuid,
        text,
        delivery: payload.delivery as ChatSendDelivery,
      })
      this.emitQueue()
    }
    try {
      this.writeJson(frame)
    } catch (error) {
      if (record !== undefined) {
        this.deliveryQueue.remove(uuid)
        this.emitQueue()
      }
      throw error
    }
    if (!queued) {
      if (payload.delivery !== undefined && payload.clientMessageId !== undefined) {
        this.emit({ type: 'user_message_delivered', clientMessageId: payload.clientMessageId })
      }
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
    this.control.registerRequest('interrupt', this.control.writeRequest({ subtype: 'interrupt' }))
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
    this.control.registerRequest(
      'set_permission_mode',
      this.control.writeRequest({ subtype: 'set_permission_mode', mode }),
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
    return this.control.setModel(req.model)
  }

  async queueEdit(req: QueueEditRequest): Promise<void> {
    if (req.op !== 'cancel') {
      throw new Error(`claude adapter does not support queueEdit ${req.op}`)
    }
    if (!this.catalogStore.queueCancelSupported || this.closed || this.child === null) {
      throw new Error('claude adapter does not support queue cancel')
    }
    const record = this.deliveryQueue.findByClientMessageId(req.clientMessageId)
    if (record === undefined || record.state !== 'queued') {
      throw new Error(`claude adapter has no queued message ${req.clientMessageId}`)
    }
    await this.control.cancelQueuedMessage(record.uuid, req.clientMessageId)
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
    return this.control.rewindFiles(req.userUuid)
  }

  async compact(): Promise<void> {
    await this.send({ text: '', command: { name: 'compact' } })
  }

  async mcp(req: {
    op: 'status' | 'toggle' | 'reconnect'
    name?: string
    enabled?: boolean
  }): Promise<ChatCatalogMcp[]> {
    return this.control.mcp(req)
  }

  async childHistory(req: {
    childRef: string
    cursor?: string
  }): Promise<ChatChildHistoryResponse> {
    return this.control.childHistory(req)
  }

  async stopTask(req: { toolId: string; childRef?: string }): Promise<boolean> {
    if (this.closed || this.child === null) return false
    const record = this.subagents.findStopTarget(req.toolId, req.childRef)
    if (record === undefined || record.agentId === undefined) return false
    const stopped = await this.control.stopTask(record.agentId)
    if (stopped) {
      this.subagents.markStopRequested(record)
      return true
    }
    return false
  }

  async close(): Promise<void> {
    if (this.closed && this.child === null) return
    this.closing = true
    const child = this.child
    if (
      child !== null &&
      this.subagents.hasRunningBackground() &&
      child.exitCode === null &&
      child.signalCode === null &&
      !child.stdin.destroyed &&
      child.stdin.writable
    ) {
      await Promise.all(
        this.subagents
          .runningBackgroundTaskIds()
          .map(id => this.control.stopTask(id, CLOSE_INTERRUPT_TIMEOUT_MS).catch(() => false)),
      )
      if (this.subagents.hasRunningBackground() && !child.stdin.destroyed && child.stdin.writable) {
        try {
          const reqId = this.control.writeRequest({ subtype: 'interrupt' })
          this.control.registerRequest('interrupt', reqId)
          await this.control.awaitResponse(reqId, CLOSE_INTERRUPT_TIMEOUT_MS)
        } catch {
          // stdin 已不可写：照常关闭。
        }
      }
    }
    this.closed = true
    this.clearInterruptTimer()
    this.control.resolveAllWaiters()
    this.abortSignal?.removeEventListener('abort', this.onAbort)
    this.abortSignal = undefined
    if (child !== null) {
      if (!child.stdin.destroyed) child.stdin.end()
      if (child.exitCode === null && child.signalCode === null) {
        if (!(await waitForExit(child, CLOSE_TIMEOUT_MS))) {
          this.killQuietly('SIGTERM')
          if (!(await waitForExit(child, CLOSE_TIMEOUT_MS))) this.killQuietly('SIGKILL')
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
      if (this.child !== child) return
      this.clearInterruptTimer()
      this.emit({ type: 'error', kind: 'engine', message: this.redact(error.message) })
      this.finishExit(null)
    })

    child.once('close', (code, signal) => {
      if (this.child !== child) return
      this.clearInterruptTimer()
      const interrupted = this.interruptRequested
      this.interruptRequested = false
      const detail = this.stderrText.trim()
      // 若带 --resume 启动但磁盘上并无对应会话（如首轮仅执行本地 /resume 命令），自动降级为新会话重拉一次。
      if (
        !this.closing &&
        !interrupted &&
        !this.exitedSent &&
        code !== 0 &&
        !this.receivedInit &&
        !this.resumeFallbackUsed &&
        this.resumeId !== undefined &&
        this.spawnContext !== null &&
        this.spawnContext.options.forkFrom === undefined &&
        (this.startupResumeError || /No conversation found with session ID/i.test(detail))
      ) {
        this.resumeFallbackUsed = true
        this.startupResumeError = false
        this.resumeId = undefined
        this.sessionId = undefined
        this.stderrText = ''
        this.control.resolveAllWaiters()
        const { options: prevOptions, env, mcpServers } = this.spawnContext
        const freshOptions: EngineStartOptions = { ...prevOptions }
        delete freshOptions.resumeId
        this.spawnContext = { options: freshOptions, env, mcpServers }
        this.stream.resetUsageBaseline(false)
        this.emit({ type: 'anchor_generation', reason: 'rebuild' })
        this.spawnChild(freshOptions, env, mcpServers)
        return
      }
      if (!this.closing && !interrupted && !this.exitedSent && code !== 0) {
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
    this.deliveryQueue.clear()
    this.stream.flushThinkingBlocks()
    this.control.resolveAllWaiters()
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
      this.control.handleResponse(frame['response'])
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
    if (subtype === 'session_title_changed') {
      this.control.noteNativeTitle(frame['title'])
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
    this.receivedInit = true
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
    const record = this.deliveryQueue.get(uuid)
    if (record === undefined) return

    if (state === 'queued') {
      if (record.state !== 'queued') {
        record.state = 'queued'
        this.emitQueue()
      }
      return
    }
    if (state === 'started') {
      if (record.turnId === undefined) {
        if (this.activeTurn !== null) {
          this.finishTurn(this.activeTurn, 'interrupted', 'user_interrupt')
        }
        this.emit({ type: 'user_message_delivered', clientMessageId: record.clientMessageId })
        if (record.state !== 'delivered') {
          record.state = 'delivered'
          this.emitQueue()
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
      } else if (record.state !== 'delivered') {
        record.state = 'delivered'
        this.emitQueue()
      }
      return
    }
    if (state === 'completed') {
      if (record.turnId !== undefined && !record.finished) {
        this.finishTurn({ id: record.turnId, commandUuid: uuid }, 'completed')
      }
      this.deliveryQueue.remove(uuid)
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
    this.deliveryQueue.markFinished(turn.commandUuid)
    this.clearInterruptTimer()
    this.emit({
      type: 'turn_finished',
      turnId: turn.id,
      state,
      ...(reason !== undefined ? { reason } : {}),
    })
  }

  private emitQueue(): void {
    this.emit({
      type: 'queue',
      items: this.deliveryQueue.toProtocolItems(this.catalogStore.queueCancelSupported),
    })
  }

  private async handleResult(frame: Record<string, unknown>): Promise<void> {
    const isError = frame['is_error'] === true
    const rawText = typeof frame['result'] === 'string' ? frame['result'] : undefined
    const errors = stringArray(frame['errors'])
    const errorText = rawText ?? errors.join('\n')
    const interruptedBeforeResult = this.interruptRequested
    if (
      isError &&
      !interruptedBeforeResult &&
      !this.receivedInit &&
      !this.resumeFallbackUsed &&
      this.resumeId !== undefined &&
      this.spawnContext?.options.forkFrom === undefined &&
      /No conversation found with session ID/i.test(errorText)
    ) {
      this.startupResumeError = true
      return
    }
    if (isError && !interruptedBeforeResult) {
      this.emit({
        type: 'error',
        kind: classifyError(errorText),
        message: this.redact(errorText.length > 0 ? errorText : '引擎执行失败'),
      })
    }
    if (rawText !== undefined && rawText.length > 0) {
      this.emit({ type: 'assistant_message', text: rawText })
    }
    this.stream.flushThinkingBlocks()

    const turn = this.activeTurn
    const interrupted = this.interruptRequested
    const context = await this.control.fetchContextUsage()
    const usages = this.stream.buildUsageEvents(frame, context)
    for (const usage of usages) this.emit({ type: 'usage', ...usage })

    this.activeTurn = null
    this.deliveryQueue.markFinished(turn?.commandUuid)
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
    if (!interrupted && !isError) {
      this.control.maybeGenerateFallbackTitle(this.firstUserPrompt)
    }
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
    if (this.child === null) return
    killChildOrGroup(this.child, signal, this.usesDetachedGroup)
  }

  private readonly onAbort = (): void => {
    void this.close()
  }
}
