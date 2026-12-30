import type { ChatCatalogCommand, ChatCatalogModel, ChatMode, ChatToolDetail } from '@starhive/protocol'
import type { AdapterCatalog, AdapterEvent, EngineStartOptions, QueueEditRequest, SendPayload } from '../../contracts.js'
import { resolveCachedAcpModels } from '../shared/acp/acpCatalog.js'
import type { AcpInteractionStore } from '../shared/acp/acpInteractionStore.js'
import { isRecord, nonNegativeInt, positiveInt } from '../shared/parse.js'
import type { AdapterPendingQueue } from '../shared/pendingQueue.js'
import { formatTransientTurnRetryNotice, isRetryableTransientTurnError, selectTransientTurnRetryPrompt } from '../shared/transientTurnRetry.js'
import { diagnoseAgyStartupLog, parseAgyAgentVersion, readAgyLogTail } from './diagnostics.js'
import {
  AgyStartError, CLIENT_INFO, PROTOCOL_VERSION, SESSION_INIT_TIMEOUT_MS,
  buildAgyAdditionalDirsParam, composeAgyInstructions, formatAgyAuthRequiredError,
  isAgyAuthRequiredError, isAgyNativeMode, modeOf, supportsSystemPromptAppend, type ActiveTurn,
} from './helpers.js'
import {
  contentText, currentModelFromOptions, extractTrailingAgyWarning, parseAgyPlanEntries,
  parseAgySessionModels, parseAvailableCommands, resolveAgyTurnOutcome, usageFromResult,
} from './protocol.js'
import {
  AGY_COLD_START_RETRY_DELAYS_MS, AGY_TURN_RETRY_DELAYS_MS, bindAgyColdStartRetryModel,
  formatAgyColdStartRetryNotice, formatAgyRetryNotice, isAgyColdStartModelWarning,
  isAgyTransientTurnWarning, requestAgyWithRetry, runAgyDelayedRetry, selectInitialAgyModel,
} from './retry.js'
import type { AgyToolTracker } from './tools.js'
import { isTopLevelWakeupToolUpdate, type AgyWakeupController, type AgyWakeupHost } from './wakeup.js'

export interface AgySessionOpsHost {
  readonly tools: AgyToolTracker
  readonly interactions: AcpInteractionStore
  readonly pendingQueue: AdapterPendingQueue
  readonly wakeup: AgyWakeupController
  nextTurnId(): string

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
  getRequestedModel(): string | undefined
  setRequestedModel(model: string | undefined): void
  getCommands(): ChatCatalogCommand[]
  setCommands(commands: ChatCatalogCommand[]): void
  isReady(): boolean
  setReady(ready: boolean): void
  isClosed(): boolean
  isExitEmitted(): boolean
  isTainted(): boolean
  consumeTurnRetryBudget(): boolean
  getActiveTurn(): ActiveTurn | null
  setActiveTurn(turn: ActiveTurn | null): void
  getAutoDrainPaused(): boolean
  setAutoDrainPaused(paused: boolean): void
  getInterruptingForSend(): boolean
  setInterruptingForSend(value: boolean): void
  getLogFilePath?(): string | undefined
  setAgentVersion?(version: string | undefined): void
  getAgentVersion?(): string | undefined
  isLazyMcpSupported?(): boolean

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  getSessionInitTimeoutMs?(): number
  /** 测试注入：bridge 层细粒度重试退避（缺省 1s → 3s）。 */
  getRetryDelaysMs?(): readonly number[] | undefined
  /** 测试注入：单轮中途上游瞬时错误自动续跑退避（缺省 2s → 5s）。 */
  getTurnRetryDelaysMs?(): readonly number[] | undefined
  /** 测试注入：冷启动模型未就绪重试退避（缺省 2s → 5s → 10s → 15s → 20s → 20s）。 */
  getColdStartRetryDelaysMs?(): readonly number[] | undefined
  startTurn(payload: SendPayload): Promise<void>
  continueActiveTurn(turn: ActiveTurn, promptGen: number, prompt: unknown[]): Promise<void>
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
  const enrichStartupError = async (error: unknown): Promise<Error> => {
    const diag = diagnoseAgyStartupLog(await readAgyLogTail(host.getLogFilePath?.()))
    if (diag !== null) {
      host.emitEvent({ type: 'notice', level: 'warn', code: diag.code, message: diag.message })
      const base = error instanceof Error ? error.message : String(error ?? '')
      return new AgyStartError(diag.kind, `${diag.message}（原始错误：${host.redact(base)}）`)
    }
    return error instanceof Error ? error : new Error(String(error ?? 'unknown error'))
  }
  let init: unknown
  try {
    init = await host.request('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      clientInfo: CLIENT_INFO,
    })
  } catch (error) {
    throw await enrichStartupError(error)
  }
  host.setAgentVersion?.(parseAgyAgentVersion(init))
  const mcpServers = options.runtime.mcpServers ?? []
  const instructions = composeAgyInstructions(
    options.runtime.instructions,
    options.planDir,
    options.runtime.env,
    options.runtime.taskDeliveryBrief,
    options.runtime.taskProjectMemoryIndex,
  )
  const appendSupported = supportsSystemPromptAppend(init)
  const additionalDirs = buildAgyAdditionalDirsParam(options.runtime.configDir, options.runtime.env)

  const sessionInitTimeoutMs = host.getSessionInitTimeoutMs?.() ?? SESSION_INIT_TIMEOUT_MS
  let result: unknown
  let sessionId: string | undefined
  let isNewSession = false
  if (options.resumeId !== undefined) {
    try {
      result = await host.request(
        'session/resume',
        { sessionId: options.resumeId, cwd: options.cwd, mcpServers, ...additionalDirs },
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
        message: host.redact(`无法恢复 Antigravity 会话，已新建会话：${(error as Error).message}`).slice(0, 2000),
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
      throw await enrichStartupError(error)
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
  host.setRequestedModel(options.model)
  const parsedModels = parseAgySessionModels(result)
  const resolvedModels = resolveCachedAcpModels(`agy:${options.runtime.binPath}`, parsedModels)
  host.setModels(resolvedModels.models)
  if (parsedModels.currentModel !== undefined) host.setCurrentModelValue(parsedModels.currentModel)
  const emptyModelCatalog = parsedModels.models.length === 0 && parsedModels.currentModel === undefined
  if (emptyModelCatalog) {
    const diag = diagnoseAgyStartupLog(await readAgyLogTail(host.getLogFilePath?.()))
    host.emitEvent({
      type: 'notice',
      level: 'warn',
      code: diag?.code ?? 'agy_model_catalog_empty',
      message:
        diag?.message ??
        'Antigravity 握手返回空模型目录且无当前模型（可能处于冷启动刷新期），不覆盖本机默认模型；若首轮报模型未就绪将自动重试',
    })
  }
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
  const targetModel = selectInitialAgyModel({
    requestedModel: options.model, isNewSession, models: parsedModels.models, currentModel: parsedModels.currentModel,
  })
  if (targetModel !== undefined && targetModel !== host.getCurrentModel()) {
    try {
      await setAgyModelWithRetry(host, targetModel)
      host.updateCurrentModel(targetModel, false)
    } catch (error) {
      const fallbackModel = host.getCurrentModel()
      const suffix =
        fallbackModel !== undefined
          ? `，已降级使用当前模型 ${fallbackModel}`
          : '，当前无有效模型（首轮若报模型未就绪将自动重试）'
      host.emitEvent({
        type: 'notice',
        level: 'warn',
        code: 'agy_model_restore_failed',
        message: host
          .redact(`恢复模型 ${targetModel} 失败：${(error as Error).message}${suffix}`)
          .slice(0, 2000),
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
export function handleAgyNotification(host: AgySessionOpsHost, method: string, params: unknown): void {
  if (method !== 'session/update' || !isRecord(params)) return
  const sessionId = host.getSessionId()
  if (sessionId !== undefined && params.sessionId !== sessionId) return
  const update = isRecord(params.update) ? params.update : null
  if (update === null) return
  const wakeupHost: AgyWakeupHost = {
    tools: host.tools, isClosed: () => host.isClosed(), isExitEmitted: () => host.isExitEmitted(),
    getActiveTurn: () => host.getActiveTurn(), setActiveTurn: turn => host.setActiveTurn(turn),
    nextTurnId: () => host.nextTurnId(), emitTurnStarted: turnId => host.emitEvent({ type: 'turn_started', turnId }),
    finishWakeupTurn: turn => finishAgyTurn(host, turn, turn.promptGen, { stopReason: 'end_turn' }, undefined),
  }

  switch (update.sessionUpdate) {
    case 'agent_message_chunk': {
      host.flushReasoning()
      const text = contentText(update.content)
      if (text.length === 0) return
      const active = host.wakeup.ensureTurn(wakeupHost)
      if (active !== null) active.text += text
      host.emitEvent({ type: 'text_delta', text })
      return
    }
    case 'agent_thought_chunk': {
      const text = contentText(update.content)
      if (text.length > 0) { host.wakeup.ensureTurn(wakeupHost); host.pushReasoningDelta(text) }
      return
    }
    case 'tool_call':
    case 'tool_call_update': {
      const active = isTopLevelWakeupToolUpdate(update, sessionId, host.tools)
        ? host.wakeup.ensureTurn(wakeupHost)
        : host.getActiveTurn()
      if (active !== null) active.hasToolActivity = true
      host.tools.handleUpdate(update, {
        sessionId, redact: text => host.redact(text), redactDetail: detail => host.redactDetail(detail),
        onFirstSeen: () => host.flushReasoning(), onTodo: items => host.emitTodo(items),
        onQuestion: (id, questions) => host.interactions.registerQuestion(id, questions), emit: event => host.emitEvent(event),
      })
      host.wakeup.touch(wakeupHost)
      return
    }
    case 'usage_update': {
      const used = nonNegativeInt(update.used)
      if (used === undefined) return
      const size = positiveInt(update.size)
      const currentModel = host.getCurrentModel()
      host.emitEvent({
        type: 'usage', context: { usedTokens: used, ...(size !== undefined ? { limitTokens: size } : {}) },
        ...(currentModel !== undefined ? { model: currentModel } : {}),
      })
      host.wakeup.touch(wakeupHost)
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
      host.wakeup.touch(wakeupHost)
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
    host.wakeup.clearTimer()
    host.setActiveTurn(null)
    host.flushReasoning()
    host.interactions.cancelPermissions()
    return
  }

  const record = isRecord(result) ? result : {}
  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
  const usage = isRecord(record.usage) ? usageFromResult(record.usage) : undefined

  if (!turn.syntheticWakeup && !host.isClosed() && !host.getInterruptingForSend() && !host.isTainted()) {
    const delaysMs = host.getTurnRetryDelaysMs?.() ?? AGY_TURN_RETRY_DELAYS_MS
    const coldStartDelaysMs = host.getColdStartRetryDelaysMs?.() ?? AGY_COLD_START_RETRY_DELAYS_MS
    const isZeroSideEffect = !turn.hasToolActivity && turn.hasEmittedAssistantMessage !== true && usage === undefined
    if (error !== undefined) {
      if (isZeroSideEffect && turn.text.trim().length === 0 && isAgyColdStartModelWarning(error.message) && turn.autoRetryCount < coldStartDelaysMs.length) {
        scheduleAgyColdStartModelRetry(host, turn, error.message, coldStartDelaysMs)
        return
      }
      if (isRetryableTransientTurnError(error) && turn.autoRetryCount < delaysMs.length && host.consumeTurnRetryBudget()) {
        scheduleAgyTurnAutoRetry(host, turn, { reason: error.message, prefix: turn.text }, usage, delaysMs)
        return
      }
    } else if (stopReason !== 'cancelled' && stopReason !== 'refusal') {
      const trailing = extractTrailingAgyWarning(turn.text, usage !== undefined)
      if (trailing !== null) {
        if (isZeroSideEffect && trailing.prefix.length === 0 && isAgyColdStartModelWarning(trailing.warning) && turn.autoRetryCount < coldStartDelaysMs.length) {
          scheduleAgyColdStartModelRetry(host, turn, trailing.warning, coldStartDelaysMs)
          return
        }
        if (isAgyTransientTurnWarning(trailing.warning) && turn.autoRetryCount < delaysMs.length && host.consumeTurnRetryBudget()) {
          scheduleAgyTurnAutoRetry(host, turn, { reason: trailing.warning, prefix: trailing.prefix }, usage, delaysMs)
          return
        }
      }
    }
  }

  host.wakeup.clearTimer()
  host.setActiveTurn(null)
  host.flushReasoning()
  host.interactions.cancelPermissions()
  if (usage !== undefined) {
    const currentModel = host.getCurrentModel()
    host.emitEvent({ type: 'usage', ...usage, ...(currentModel !== undefined ? { model: currentModel } : {}) })
  }
  const text = turn.text
  if (text.length > 0) host.emitEvent({ type: 'assistant_message', text })
  const outcome = resolveAgyTurnOutcome({
    text, stopReason, hasUsage: usage !== undefined, error,
    interruptingForSend: host.getInterruptingForSend(), redact: value => host.redact(value),
  })
  for (const event of outcome.events) host.emitEvent(event)
  const state = outcome.state
  host.tools.reconcileOnTurnFinished(state, {
    sessionId: host.getSessionId(),
    redact: value => host.redact(value),
    redactDetail: detail => host.redactDetail(detail),
    emit: event => host.emitEvent(event),
  })
  host.emitEvent({ type: 'turn_finished', turnId: turn.turnId, state, ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}) })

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

/** 在同一 sessionId 上执行有界退避重试（支持中途续跑与冷启动原始 prompt 重发，可被 interrupt/steer/close 立即取消）。 */
function scheduleAgyRetryPrompt(
  host: AgySessionOpsHost,
  turn: ActiveTurn,
  options: {
    delaysMs: readonly number[]
    noticeCode: 'agy_turn_retry' | 'agy_cold_start_model_retry'
    formatNotice: (info: { attempt: number; maxRetries: number; delayMs: number }) => string
    prompt: unknown[]
    beforeSend?: (isStale: () => boolean, attempt: number) => Promise<void>
  },
): void {
  turn.text = ''
  const delayMs = Math.max(0, options.delaysMs[turn.autoRetryCount] ?? 0)
  const attempt = turn.autoRetryCount + 1
  turn.autoRetryCount = attempt
  const retryGen = ++turn.promptGen
  const retryAbort = new AbortController()
  turn.retryAbort = retryAbort
  host.emitEvent({
    type: 'notice',
    level: 'warn',
    code: options.noticeCode,
    message: host
      .redact(options.formatNotice({ attempt, maxRetries: options.delaysMs.length, delayMs }))
      .slice(0, 2000),
  })
  const isStale = (): boolean =>
    retryAbort.signal.aborted ||
    host.isClosed() ||
    host.isExitEmitted() ||
    host.getActiveTurn() !== turn ||
    turn.promptGen !== retryGen
  runAgyDelayedRetry({
    delayMs,
    signal: retryAbort.signal,
    isStale,
    ...(options.beforeSend !== undefined ? { beforeSend: () => options.beforeSend!(isStale, attempt) } : {}),
    onBeforeDispatch: () => { if (turn.retryAbort === retryAbort) delete turn.retryAbort },
    dispatch: () => host.continueActiveTurn(turn, retryGen, options.prompt),
    onError: error => finishAgyTurn(host, turn, retryGen, undefined, error),
  })
}

/** 在同一 sessionId 上对上游瞬时传输错误执行有界退避自动重试/续跑。 */
function scheduleAgyTurnAutoRetry(
  host: AgySessionOpsHost,
  turn: ActiveTurn,
  failure: { reason: string; prefix: string },
  usage: ReturnType<typeof usageFromResult>,
  delaysMs: readonly number[],
): void {
  host.flushReasoning()
  host.interactions.cancelPermissions()
  if (usage !== undefined) {
    const currentModel = host.getCurrentModel()
    host.emitEvent({ type: 'usage', ...usage, ...(currentModel !== undefined ? { model: currentModel } : {}) })
  }
  if (failure.prefix.length > 0) {
    host.emitEvent({ type: 'assistant_message', text: failure.prefix })
    turn.hasEmittedAssistantMessage = true
  }
  const { mode, prompt } = selectTransientTurnRetryPrompt({
    hasToolActivity: turn.hasToolActivity,
    hasEmittedAssistantMessage: turn.hasEmittedAssistantMessage === true,
    originalPromptBlocks: turn.promptBlocks,
  })
  scheduleAgyRetryPrompt(host, turn, {
    delaysMs,
    noticeCode: 'agy_turn_retry',
    formatNotice: info => formatTransientTurnRetryNotice(failure.reason, { ...info, mode }),
    prompt,
  })
}

/**
 * 零副作用启动期命中 `plan model not specified` 时，有界退避并原样重发原始用户 prompt；
 * 显式指定模型时同步补绑；未指定模型时第 1 次保留本机默认，第 2 次起自愈绑定默认/首个目录模型。
 */
function scheduleAgyColdStartModelRetry(
  host: AgySessionOpsHost,
  turn: ActiveTurn,
  warning: string,
  delaysMs: readonly number[],
): void {
  host.flushReasoning()
  host.interactions.cancelPermissions()
  scheduleAgyRetryPrompt(host, turn, {
    delaysMs,
    noticeCode: 'agy_cold_start_model_retry',
    formatNotice: info => formatAgyColdStartRetryNotice(warning, info),
    prompt: turn.promptBlocks,
    beforeSend: (isStale, attempt) =>
      bindAgyColdStartRetryModel({
        sessionId: host.getSessionId(),
        requestedModel: host.getRequestedModel(),
        getCurrentModel: () => host.getCurrentModel(),
        models: host.getModels(),
        attempt,
        isStale,
        request: (method, params) => host.request(method, params),
        updateCurrentModel: (model, publish) => host.updateCurrentModel(model, publish),
      }),
  })
}
