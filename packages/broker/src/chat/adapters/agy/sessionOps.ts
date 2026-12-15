import {
  DEFAULT_AGY_MODEL,
  type ChatCatalogCommand,
  type ChatCatalogModel,
  type ChatMode,
  type ChatToolDetail,
} from '@starhive/protocol'

import { abortableSleep } from '../../../shared/retry.js'
import type {
  AdapterCatalog,
  AdapterEvent,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
} from '../../contracts.js'
import { isRecord, nonNegativeInt, positiveInt } from '../shared/parse.js'
import type { AdapterPendingQueue } from '../shared/pendingQueue.js'
import {
  AgyStartError,
  CLIENT_INFO,
  PROTOCOL_VERSION,
  SESSION_INIT_TIMEOUT_MS,
  composeAgyInstructions,
  formatAgyAuthRequiredError,
  isAgyAuthRequiredError,
  isAgyNativeMode,
  modeOf,
  supportsSystemPromptAppend,
  type ActiveTurn,
} from './helpers.js'
import type { AgyInteractionStore } from './interactions.js'
import {
  contentText,
  currentModelFromOptions,
  extractTrailingAgyWarning,
  parseAgyPlanEntries,
  parseAgySessionModels,
  parseAvailableCommands,
  resolveAgyTurnOutcome,
  usageFromResult,
} from './protocol.js'
import {
  AGY_AUTO_CONTINUE_PROMPT,
  AGY_TURN_RETRY_DELAYS_MS,
  formatAgyRetryNotice,
  formatAgyTurnRetryNotice,
  isAgyTransientTurnWarning,
  requestAgyWithRetry,
} from './retry.js'
import type { AgyToolTracker } from './tools.js'

export interface AgySessionOpsHost {
  readonly tools: AgyToolTracker
  readonly interactions: AgyInteractionStore
  readonly pendingQueue: AdapterPendingQueue

  getSessionId(): string | undefined
  setSessionId(sessionId: string): void
  getMode(): ChatMode
  setModeValue(mode: ChatMode): void
  getEngineMode(): ChatMode
  setEngineMode(mode: ChatMode): void
  getModels(): ChatCatalogModel[]
  setModels(models: ChatCatalogModel[]): void
  getCurrentModel(): string | undefined
  setCurrentModelValue(model: string): void
  updateCurrentModel(model: string, publish?: boolean): void
  getCommands(): ChatCatalogCommand[]
  setCommands(commands: ChatCatalogCommand[]): void
  isReady(): boolean
  setReady(ready: boolean): void
  isClosed(): boolean
  isExitEmitted(): boolean
  getActiveTurn(): ActiveTurn | null
  setActiveTurn(turn: ActiveTurn | null): void
  getAutoDrainPaused(): boolean
  setAutoDrainPaused(paused: boolean): void
  getInterruptingForSend(): boolean
  setInterruptingForSend(value: boolean): void

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  getSessionInitTimeoutMs?(): number
  /** 测试注入：bridge 层细粒度重试退避（缺省 1s → 3s）。 */
  getRetryDelaysMs?(): readonly number[] | undefined
  /** 测试注入：单轮中途上游瞬时错误自动续跑退避（缺省 2s → 5s）。 */
  getTurnRetryDelaysMs?(): readonly number[] | undefined
  startTurn(payload: SendPayload): Promise<void>
  continueActiveTurn(turn: ActiveTurn, promptGen: number, text: string): Promise<void>
  steerActiveTurn(payload: SendPayload): Promise<void>
  drainNextQueued(): Promise<void>
  emitResultUsage(result: unknown): void
  catalogSnapshot(): AdapterCatalog
  pushReasoningDelta(text: string): void
  flushReasoning(): void
  emitTodo(items: ReturnType<typeof parseAgyPlanEntries>): void
  emitQueue(): void
  emitEvent(event: AdapterEvent): void
  redact(text: string): string
  redactDetail(detail: ChatToolDetail): ChatToolDetail
}

/** 完成 agy ACP 协议握手、会话新建/恢复以及模式/模型还原。 */
export async function initializeAgySession(
  host: AgySessionOpsHost,
  options: EngineStartOptions,
): Promise<void> {
  const init = await host.request('initialize', {
    protocolVersion: PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: CLIENT_INFO,
  })
  const mcpServers = options.runtime.mcpServers ?? []
  const instructions = composeAgyInstructions(
    options.runtime.instructions,
    options.planDir,
    options.runtime.env,
    options.runtime.taskDeliveryBrief,
    options.runtime.taskProjectMemoryIndex,
  )
  const appendSupported = supportsSystemPromptAppend(init)
  const additionalDirs =
    options.runtime.configDir.length > 0 ? { additionalDirectories: [options.runtime.configDir] } : {}

  const sessionInitTimeoutMs = host.getSessionInitTimeoutMs?.() ?? SESSION_INIT_TIMEOUT_MS
  let result: unknown
  let sessionId: string | undefined
  let isNewSession = false
  if (options.resumeId !== undefined) {
    try {
      result = await host.request(
        'session/resume',
        {
          sessionId: options.resumeId,
          cwd: options.cwd,
          mcpServers,
          ...additionalDirs,
        },
        sessionInitTimeoutMs,
      )
      sessionId = options.resumeId
    } catch (error) {
      if (isAgyAuthRequiredError(error)) {
        throw new AgyStartError('auth', formatAgyAuthRequiredError())
      }
      host.emitEvent({
        type: 'notice',
        level: 'warn',
        code: 'agy_resume_failed',
        message: host
          .redact(`无法恢复 Antigravity 会话，已新建会话：${(error as Error).message}`)
          .slice(0, 2000),
      })
    }
  }
  if (sessionId === undefined) {
    const params: Record<string, unknown> = { cwd: options.cwd, mcpServers, ...additionalDirs }
    if (instructions.length > 0 && appendSupported) {
      params._meta = { antigravity: { systemPrompt: { append: instructions } } }
    }
    try {
      result = await host.request('session/new', params, sessionInitTimeoutMs)
    } catch (error) {
      if (isAgyAuthRequiredError(error)) {
        throw new AgyStartError('auth', formatAgyAuthRequiredError())
      }
      throw error
    }
    const record = isRecord(result) ? result : {}
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
      throw new Error('agy session/new response missing sessionId')
    }
    sessionId = record.sessionId
    isNewSession = true
  }
  host.setSessionId(sessionId)
  host.tools.seedExistingSubagents(sessionId)
  const parsedModels = parseAgySessionModels(result)
  host.setModels(parsedModels.models)
  if (parsedModels.currentModel !== undefined) host.setCurrentModelValue(parsedModels.currentModel)
  host.emitEvent({ type: 'engine_session', resumeId: sessionId })

  const engineMode = modeOf(result) ?? 'default'
  host.setEngineMode(engineMode)
  const mode = host.getMode()
  if (isAgyNativeMode(mode) && mode !== engineMode) {
    await host.request('session/set_mode', { sessionId, modeId: mode }).then(
      () => {
        host.setEngineMode(mode)
      },
      (error: Error) => {
        host.emitEvent({
          type: 'notice',
          level: 'warn',
          code: 'agy_mode_restore_failed',
          message: host.redact(`恢复模式 ${mode} 失败：${error.message}`).slice(0, 2000),
        })
      },
    )
  }
  const targetModel =
    options.model !== undefined
      ? options.model
      : isNewSession && parsedModels.models.some(entry => entry.id === DEFAULT_AGY_MODEL)
        ? DEFAULT_AGY_MODEL
        : undefined
  if (targetModel !== undefined && targetModel !== host.getCurrentModel()) {
    try {
      await setAgyModelWithRetry(host, targetModel)
      host.updateCurrentModel(targetModel, false)
    } catch (error) {
      host.emitEvent({
        type: 'notice',
        level: 'warn',
        code: 'agy_model_restore_failed',
        message: host.redact(`恢复模型 ${targetModel} 失败：${(error as Error).message}`).slice(0, 2000),
      })
    }
  }
  host.setReady(true)
  host.emitEvent({ type: 'catalog', catalog: host.catalogSnapshot() })
}

/**
 * 以有界退避调用 `session/set_model`：仅对 Unknown model ID / HTTP 400 抖动与瞬时错误重试（最多 2 次），
 * 适配器关闭、引擎退出或 `isCurrent()` 返回 false（被更新的模型切换取代）时立即停止重试。
 */
export async function setAgyModelWithRetry(
  host: AgySessionOpsHost,
  model: string,
  isCurrent: () => boolean = () => true,
): Promise<void> {
  const delaysMs = host.getRetryDelaysMs?.()
  await requestAgyWithRetry({
    method: 'session/set_model',
    params: { sessionId: host.getSessionId(), modelId: model },
    request: (method, params) => host.request(method, params),
    ...(delaysMs !== undefined ? { delaysMs } : {}),
    shouldContinue: () => !host.isClosed() && !host.isExitEmitted() && isCurrent(),
    onRetry: info => {
      host.emitEvent({
        type: 'notice',
        level: 'info',
        code: 'agy_set_model_retry',
        message: host.redact(formatAgyRetryNotice(`切换模型 ${model} `, info)).slice(0, 2000),
      })
    },
  })
}

/**
 * 用户发起的模型切换：带有界重试；被更新的切换取代时抛出明确错误（而非静默成功），
 * 防止上层把未生效的旧切换记录为 `model_changed`。
 */
export async function switchAgyModel(
  host: AgySessionOpsHost,
  model: string,
  isCurrent: () => boolean,
): Promise<void> {
  try {
    await setAgyModelWithRetry(host, model, isCurrent)
  } catch (error) {
    if (!isCurrent()) throw new Error(`agy 模型切换 ${model} 已被更新的切换取代`)
    throw error
  }
  if (!isCurrent()) throw new Error(`agy 模型切换 ${model} 已被更新的切换取代`)
  host.updateCurrentModel(model)
}

/** 处理 agy 排队消息编辑（cancel / replace / steer）。 */
export async function editAgyQueue(
  host: AgySessionOpsHost,
  req: QueueEditRequest,
): Promise<void> {
  if (host.isClosed()) throw new Error('agy adapter is closed')
  if (req.op === 'cancel') {
    host.pendingQueue.cancel(req.clientMessageId)
    if (!host.pendingQueue.hasInterrupt()) host.setInterruptingForSend(false)
    host.emitQueue()
    return
  }
  if (req.op === 'replace') {
    host.pendingQueue.replace(req.clientMessageId, req.text ?? '')
    host.emitQueue()
    return
  }
  if (req.op === 'steer') {
    const { item } = host.pendingQueue.requireQueued(req.clientMessageId)
    host.pendingQueue.markSending(item)
    host.emitQueue()
    const steerPayload: SendPayload = {
      ...item.payload,
      clientMessageId: item.clientMessageId,
      delivery: 'steer',
    }
    try {
      if (host.getActiveTurn() !== null) {
        await host.steerActiveTurn(steerPayload)
      } else {
        host.setAutoDrainPaused(false)
        await host.startTurn(steerPayload)
      }
    } catch (error) {
      if (!host.isClosed() && !host.isExitEmitted() && host.pendingQueue.restoreQueued(item)) {
        host.emitQueue()
      }
      throw error
    }
    host.pendingQueue.remove(item)
    if (!host.pendingQueue.hasInterrupt()) host.setInterruptingForSend(false)
    host.emitQueue()
    return
  }
  throw new Error(`agy adapter does not support queueEdit ${req.op}`)
}

/** 处理 agy ACP `session/update` 通知，将增量文本、思考、工具、用量与目录更新映射为 AdapterEvent。 */
export function handleAgyNotification(
  host: AgySessionOpsHost,
  method: string,
  params: unknown,
): void {
  if (method !== 'session/update' || !isRecord(params)) return
  const sessionId = host.getSessionId()
  if (sessionId !== undefined && params.sessionId !== sessionId) return
  const update = isRecord(params.update) ? params.update : null
  if (update === null) return

  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      host.flushReasoning()
      const text = contentText(update.content)
      if (text.length === 0) return
      const active = host.getActiveTurn()
      if (active !== null) active.text += text
      host.emitEvent({ type: 'text_delta', text })
      return
    }
    case 'agent_thought_chunk': {
      const text = contentText(update.content)
      if (text.length > 0) host.pushReasoningDelta(text)
      return
    }
    case 'tool_call':
    case 'tool_call_update':
      host.tools.handleUpdate(update, {
        sessionId,
        redact: text => host.redact(text),
        redactDetail: detail => host.redactDetail(detail),
        onFirstSeen: () => host.flushReasoning(),
        onTodo: items => host.emitTodo(items),
        onQuestion: (id, questions) => host.interactions.registerQuestion(id, questions),
        emit: event => host.emitEvent(event),
      })
      return
    case 'usage_update': {
      const used = nonNegativeInt(update.used)
      if (used === undefined) return
      const size = positiveInt(update.size)
      const currentModel = host.getCurrentModel()
      host.emitEvent({
        type: 'usage',
        context: { usedTokens: used, ...(size !== undefined ? { limitTokens: size } : {}) },
        ...(currentModel !== undefined ? { model: currentModel } : {}),
      })
      return
    }
    case 'session_info_update': {
      const title = typeof update.title === 'string' ? update.title.trim().slice(0, 200) : ''
      if (title.length > 0) host.emitEvent({ type: 'title', title })
      return
    }
    case 'current_mode_update': {
      const modeId = update.currentModeId
      if (typeof modeId !== 'string' || !isAgyNativeMode(modeId) || modeId === host.getEngineMode()) {
        return
      }
      host.setEngineMode(modeId)
      if (host.getMode() !== modeId && isAgyNativeMode(host.getMode())) {
        host.setModeValue(modeId)
        if (host.isReady()) host.emitEvent({ type: 'catalog', catalog: host.catalogSnapshot() })
      }
      return
    }
    case 'config_option_update': {
      const model = currentModelFromOptions(update.configOptions, host.getModels())
      if (model !== undefined) host.updateCurrentModel(model)
      return
    }
    case 'available_commands_update': {
      const next = parseAvailableCommands(update.availableCommands)
      if (JSON.stringify(next) === JSON.stringify(host.getCommands())) return
      host.setCommands(next)
      if (host.isReady()) host.emitEvent({ type: 'catalog', catalog: host.catalogSnapshot() })
      return
    }
    case 'plan':
      if (Array.isArray(update.entries)) host.emitTodo(parseAgyPlanEntries(update.entries))
      return
    default:
      return
  }
}

/** 结算 agy 本轮响应：处理 steer 窗口竞态、用量上报、最终文本与排队消息推进。 */
export function finishAgyTurn(
  host: AgySessionOpsHost,
  turn: ActiveTurn,
  promptGen: number,
  result: unknown,
  error: Error | undefined,
): void {
  if (host.getActiveTurn() !== turn) return
  if (promptGen !== turn.promptGen) {
    if (turn.steerWindow?.prevGen === promptGen) {
      turn.steerWindow.outcome = { result, error }
      return
    }
    host.emitResultUsage(result)
    return
  }
  if (host.isExitEmitted()) {
    host.setActiveTurn(null)
    host.flushReasoning()
    host.interactions.cancelPermissions()
    return
  }

  const record = isRecord(result) ? result : {}
  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
  const usage = isRecord(record.usage) ? usageFromResult(record.usage) : undefined

  if (
    error === undefined &&
    stopReason !== 'cancelled' &&
    stopReason !== 'refusal' &&
    !host.isClosed() &&
    !host.getInterruptingForSend()
  ) {
    const trailing = extractTrailingAgyWarning(turn.text, usage !== undefined)
    const delaysMs = host.getTurnRetryDelaysMs?.() ?? AGY_TURN_RETRY_DELAYS_MS
    if (
      trailing !== null &&
      isAgyTransientTurnWarning(trailing.warning) &&
      turn.autoRetryCount < delaysMs.length
    ) {
      scheduleAgyTurnAutoRetry(host, turn, trailing, usage, delaysMs)
      return
    }
  }

  host.setActiveTurn(null)
  host.flushReasoning()
  host.interactions.cancelPermissions()
  if (usage !== undefined) {
    const currentModel = host.getCurrentModel()
    host.emitEvent({
      type: 'usage',
      ...usage,
      ...(currentModel !== undefined ? { model: currentModel } : {}),
    })
  }
  const text = turn.text
  if (text.length > 0) host.emitEvent({ type: 'assistant_message', text })

  const outcome = resolveAgyTurnOutcome({
    text,
    stopReason,
    hasUsage: usage !== undefined,
    error,
    interruptingForSend: host.getInterruptingForSend(),
    redact: value => host.redact(value),
  })
  for (const event of outcome.events) host.emitEvent(event)
  const state = outcome.state
  host.emitEvent({
    type: 'turn_finished',
    turnId: turn.turnId,
    state,
    ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
  })

  if (host.isClosed() || host.isExitEmitted() || host.pendingQueue.isEmpty()) {
    host.setInterruptingForSend(false)
    return
  }
  if (state === 'completed' && !host.getAutoDrainPaused()) {
    host.setInterruptingForSend(false)
    void host.drainNextQueued()
    return
  }
  if (state === 'interrupted' && host.getInterruptingForSend()) {
    host.setInterruptingForSend(false)
    if (host.pendingQueue.peek()?.delivery === 'interrupt') void host.drainNextQueued()
    return
  }
  if (state === 'failed') {
    host.setInterruptingForSend(false)
    host.setAutoDrainPaused(true)
  }
}

/** 在同一 sessionId 上对上游瞬时传输错误执行有界退避自动续跑（可被 interrupt/steer/close 立即取消）。 */
function scheduleAgyTurnAutoRetry(
  host: AgySessionOpsHost,
  turn: ActiveTurn,
  trailing: { warning: string; prefix: string },
  usage: ReturnType<typeof usageFromResult>,
  delaysMs: readonly number[],
): void {
  host.flushReasoning()
  host.interactions.cancelPermissions()
  if (usage !== undefined) {
    const currentModel = host.getCurrentModel()
    host.emitEvent({
      type: 'usage',
      ...usage,
      ...(currentModel !== undefined ? { model: currentModel } : {}),
    })
  }
  if (trailing.prefix.length > 0) {
    host.emitEvent({ type: 'assistant_message', text: trailing.prefix })
  }
  turn.text = ''
  const delayMs = Math.max(0, delaysMs[turn.autoRetryCount] ?? 0)
  const attempt = turn.autoRetryCount + 1
  turn.autoRetryCount = attempt
  const retryGen = ++turn.promptGen
  const retryAbort = new AbortController()
  turn.retryAbort = retryAbort
  host.emitEvent({
    type: 'notice',
    level: 'warn',
    code: 'agy_turn_retry',
    message: host
      .redact(formatAgyTurnRetryNotice(trailing.warning, { attempt, maxRetries: delaysMs.length, delayMs }))
      .slice(0, 2000),
  })
  void (async () => {
    await abortableSleep(delayMs, retryAbort.signal)
    if (
      retryAbort.signal.aborted ||
      host.isClosed() ||
      host.isExitEmitted() ||
      host.getActiveTurn() !== turn ||
      turn.promptGen !== retryGen
    ) {
      return
    }
    if (turn.retryAbort === retryAbort) delete turn.retryAbort
    try {
      await host.continueActiveTurn(turn, retryGen, AGY_AUTO_CONTINUE_PROMPT)
    } catch (error) {
      finishAgyTurn(
        host,
        turn,
        retryGen,
        undefined,
        error instanceof Error ? error : new Error(String(error)),
      )
    }
  })()
}
