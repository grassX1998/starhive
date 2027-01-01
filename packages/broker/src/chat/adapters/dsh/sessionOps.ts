import type {
  ChatCatalogCommand,
  ChatToolDetail,
} from '@starhive/protocol'

import type {
  AdapterCatalog,
  AdapterEvent,
  EngineStartOptions,
  QueueEditRequest,
  SendPayload,
  SetModelRequest,
} from '../../contracts.js'
import { parseAvailableCommands } from '../shared/acp/acpCatalog.js'
import type { AcpInteractionStore } from '../shared/acp/acpInteractionStore.js'
import {
  buildAcpQuestions,
  buildAcpToolState,
  contentText,
  diffOf,
  parseAcpPlanEntries,
  toolOutput,
  toolPresentation,
  toolStatus,
  usageFromResult,
  type ToolState,
} from '../shared/acp/acpProtocol.js'
import { classifyAdapterError } from '../shared/errors.js'
import { isRecord, nonNegativeInt, positiveInt, stringField, truncate } from '../shared/parse.js'
import type { AdapterPendingQueue } from '../shared/pendingQueue.js'
import {
  TRANSIENT_TURN_RETRY_DELAYS_MS,
  formatTransientTurnRetryNotice,
  isRetryableTransientTurnError,
  runDelayedTurnRetry,
  selectTransientTurnRetryPrompt,
} from '../shared/transientTurnRetry.js'
import {
  DSH_CLIENT_INFO,
  DSH_PROTOCOL_VERSION,
  applyDshConfigOptions,
  formatDshSessionParams,
  isDshAuthError,
  parseDshSessionModels,
  resolveDshModelValue,
  type DshActiveTurn,
  type DshModelState,
} from './helpers.js'
import type { DshTitleGenerator } from './title.js'

export interface DshSessionHost {
  readonly tools: Map<string, ToolState>
  readonly interactions: AcpInteractionStore
  readonly pendingQueue: AdapterPendingQueue
  readonly titleGenerator: DshTitleGenerator
  readonly modelState: DshModelState
  readonly sessionInitTimeoutMs: number

  getSessionId(): string | undefined
  setSessionId(id: string): void
  getFirstUserPrompt(): string | undefined
  updateCurrentModel(model: string, publish?: boolean): void
  getCommands(): ChatCatalogCommand[]
  setCommands(commands: ChatCatalogCommand[]): void
  isReady(): boolean
  setReady(ready: boolean): void
  isClosed(): boolean
  isExitEmitted(): boolean
  isTainted(): boolean
  consumeTurnRetryBudget(): boolean
  getActiveTurn(): DshActiveTurn | null
  setActiveTurn(turn: DshActiveTurn | null): void
  getAutoDrainPaused(): boolean
  setAutoDrainPaused(paused: boolean): void
  getInterruptingForSend(): boolean
  setInterruptingForSend(value: boolean): void

  request(method: string, params: unknown, timeoutMs?: number): Promise<unknown>
  getTurnRetryDelaysMs?(): readonly number[] | undefined
  startTurn(payload: SendPayload): Promise<void>
  continueActiveTurn(turn: DshActiveTurn, promptGen: number, prompt: unknown[]): Promise<void>
  steerActiveTurn(payload: SendPayload): Promise<void>
  drainNextQueued(): Promise<void>
  catalogSnapshot(): AdapterCatalog
  pushReasoningDelta(text: string): void
  flushReasoning(): void
  emitTodo(items: ReturnType<typeof parseAcpPlanEntries>): void
  emitQueue(): void
  emitCatalog(): void
  emitEvent(event: AdapterEvent): void
  redact(text: string): string
  redactDetail(detail: ChatToolDetail): ChatToolDetail
}

export async function initializeDshSession(
  host: DshSessionHost,
  options: EngineStartOptions,
): Promise<void> {
  await host.request('initialize', {
    protocolVersion: DSH_PROTOCOL_VERSION,
    clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
    clientInfo: DSH_CLIENT_INFO,
  })

  let result: unknown
  let sessionId: string | undefined
  if (options.resumeId !== undefined) {
    try {
      result = await host.request(
        'session/resume',
        formatDshSessionParams(options, options.resumeId),
        host.sessionInitTimeoutMs,
      )
      sessionId = options.resumeId
    } catch (error) {
      if (isDshAuthError(error)) throw error
      host.emitEvent({
        type: 'notice',
        level: 'warn',
        code: 'dsh_resume_failed',
        message: host
          .redact(`无法恢复 DSH 会话，已新建会话：${(error as Error).message}`)
          .slice(0, 2000),
      })
    }
  }
  if (sessionId === undefined) {
    result = await host.request(
      'session/new',
      formatDshSessionParams(options),
      host.sessionInitTimeoutMs,
    )
    const record = isRecord(result) ? result : {}
    if (typeof record.sessionId !== 'string' || record.sessionId.length === 0) {
      throw new Error('dsh session/new response missing sessionId')
    }
    sessionId = record.sessionId
  }
  host.setSessionId(sessionId)

  const defaultModel = options.model ?? options.runtime.model
  host.modelState.runtimeModels = options.runtime.models ?? []
  host.modelState.defaultModel = defaultModel
  const parsedModels = parseDshSessionModels(result, host.modelState.runtimeModels, defaultModel)
  host.modelState.models = parsedModels.models
  host.modelState.currentModel = parsedModels.currentModel
  host.modelState.modelValues = parsedModels.modelValues
  host.modelState.modelConfigId = parsedModels.modelConfigId
  host.emitEvent({ type: 'engine_session', resumeId: sessionId })

  if (defaultModel !== undefined && defaultModel !== host.modelState.currentModel) {
    const value = resolveDshModelValue(host.modelState, defaultModel)
    await host
      .request('session/set_config_option', {
        sessionId,
        configId: host.modelState.modelConfigId,
        value,
      })
      .then(
        res => {
          const applied = applyDshConfigOptions(
            host.modelState,
            isRecord(res) ? res.configOptions : undefined,
          )
          if (!applied) host.updateCurrentModel(defaultModel, false)
        },
        (error: Error) => {
          host.emitEvent({
            type: 'notice',
            level: 'warn',
            code: 'dsh_model_restore_failed',
            message: host.redact(`恢复模型 ${defaultModel} 失败：${error.message}`).slice(0, 2000),
          })
        },
      )
  }

  host.setReady(true)
  host.emitCatalog()
}

export async function setDshModel(host: DshSessionHost, req: SetModelRequest): Promise<void> {
  const sessionId = host.getSessionId()
  if (sessionId === undefined) throw new Error('dsh adapter is not started')
  const value = resolveDshModelValue(host.modelState, req.model)
  const res = await host.request('session/set_config_option', {
    sessionId,
    configId: host.modelState.modelConfigId,
    value,
  })
  const applied = applyDshConfigOptions(
    host.modelState,
    isRecord(res) ? res.configOptions : undefined,
  )
  if (applied) {
    if (host.isReady()) host.emitCatalog()
    return
  }
  host.updateCurrentModel(req.model)
}

export async function editDshQueue(host: DshSessionHost, req: QueueEditRequest): Promise<void> {
  if (host.isClosed()) throw new Error('dsh adapter is closed')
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
  throw new Error(`dsh adapter does not support queueEdit ${req.op}`)
}

export function handleDshNotification(
  host: DshSessionHost,
  method: string,
  params: unknown,
): void {
  if (method !== 'session/update' || !isRecord(params)) return
  const update = isRecord(params.update) ? params.update : null
  if (update === null) return
  const incomingSessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined
  if (host.titleGenerator.handleSessionUpdate(incomingSessionId, update)) return
  const sessionId = host.getSessionId()
  if (sessionId !== undefined && params.sessionId !== sessionId) return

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
    case 'tool_call_update': {
      const active = host.getActiveTurn()
      if (active !== null) active.hasToolActivity = true
      handleDshToolUpdate(host, update)
      return
    }
    case 'usage_update': {
      const used = nonNegativeInt(update.used)
      if (used === undefined) return
      const size = positiveInt(update.size)
      const currentModel = host.modelState.currentModel
      host.emitEvent({
        type: 'usage',
        context: { usedTokens: used, ...(size !== undefined ? { limitTokens: size } : {}) },
        ...(currentModel !== undefined ? { model: currentModel } : {}),
      })
      return
    }
    case 'session_info_update': {
      host.titleGenerator.noteNativeTitle(update.title)
      return
    }
    case 'config_option_update': {
      const prevModel = host.modelState.currentModel
      const prevModelsSig = JSON.stringify(host.modelState.models)
      if (!applyDshConfigOptions(host.modelState, update.configOptions)) return
      if (
        host.isReady() &&
        (host.modelState.currentModel !== prevModel ||
          JSON.stringify(host.modelState.models) !== prevModelsSig)
      ) {
        host.emitCatalog()
      }
      return
    }
    case 'available_commands_update': {
      const next = parseAvailableCommands(update.availableCommands)
      if (JSON.stringify(next) === JSON.stringify(host.getCommands())) return
      host.setCommands(next)
      if (host.isReady()) host.emitCatalog()
      return
    }
    case 'plan':
      if (Array.isArray(update.entries)) host.emitTodo(parseAcpPlanEntries(update.entries))
      return
    default:
      return
  }
}

function handleDshToolUpdate(host: DshSessionHost, update: Record<string, unknown>): void {
  const id = typeof update.toolCallId === 'string' ? update.toolCallId : ''
  if (id.length === 0) return
  const previous = host.tools.get(id)
  if (previous === undefined) host.flushReasoning()
  const state = buildAcpToolState(update, previous)
  host.tools.set(id, state)

  if (state.name.toLowerCase() === 'ask_question') {
    const questions = buildAcpQuestions(state.rawInput)
    if (questions !== null) host.interactions.registerQuestion(id, questions)
  }

  const content = Array.isArray(update.content) ? update.content.filter(isRecord) : []
  const diffItem = content.find(
    item => item.type === 'diff' && typeof item.path === 'string' && typeof item.newText === 'string',
  )
  const diff = diffItem !== undefined ? diffOf(diffItem) : undefined
  const status = toolStatus(update.status)
  const presentation = toolPresentation(state, update.rawOutput, diff)
  const output = status !== 'running' ? toolOutput(update.rawOutput, content) : undefined

  if (state.reported !== status) {
    state.reported = status
    const durationMs = status !== 'running' ? Math.max(0, Date.now() - state.startedAt) : undefined
    host.emitEvent({
      type: 'tool_call',
      id: truncate(id, 128),
      name: truncate(state.name, 128),
      summary: host.redact(truncate(presentation.summary, 200)),
      status,
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: host.redactDetail(presentation.detail) } : {}),
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(output !== undefined ? { output: host.redact(output) } : {}),
      ...(diff !== undefined ? { diff: host.redact(diff.patch) } : {}),
    })
  }
  if (status === 'succeeded' || status === 'failed') {
    host.tools.delete(id)
  }
}

const DSH_EXPLICIT_BG_TOOL_NAMES = new Set([
  'schedule',
  'monitor',
  'croncreate',
  'run_workflow',
])

function isDshExplicitBgTool(state: ToolState): boolean {
  const lower = state.name.toLowerCase()
  if (DSH_EXPLICIT_BG_TOOL_NAMES.has(lower)) return true
  if (lower === 'swarm') {
    const action = (stringField(state.rawInput.action) ?? '').toLowerCase()
    return action === '' || action === 'add'
  }
  return (
    state.rawInput.IsDaemon === true ||
    state.rawInput.run_in_background === true ||
    state.rawInput.background === true
  )
}

/** Turn 结束时收口 dsh 中未收到终态回执的残留普通工具，严格保护显式后台原语。 */
export function reconcileRunningDshToolsOnTurnFinished(
  host: DshSessionHost,
  turnState: 'completed' | 'interrupted' | 'failed',
): void {
  const status = turnState === 'interrupted' ? 'cancelled' : 'failed'
  const now = Date.now()
  for (const [id, state] of [...host.tools.entries()]) {
    if (isDshExplicitBgTool(state)) continue
    host.tools.delete(id)
    if (state.reported !== 'running') continue
    state.reported = status
    const presentation = toolPresentation(state, undefined, undefined)
    host.emitEvent({
      type: 'tool_call',
      id: truncate(id, 128),
      name: truncate(state.name, 128),
      summary: host.redact(truncate(presentation.summary, 200)),
      status,
      output: '本轮已结束，未收到工具完成回执',
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: host.redactDetail(presentation.detail) } : {}),
      durationMs: Math.max(0, now - state.startedAt),
    })
  }
}

export function failRunningDshTools(host: DshSessionHost): void {
  for (const [id, state] of host.tools) {
    if (state.reported !== 'running') continue
    state.reported = 'failed'
    const presentation = toolPresentation(state, undefined, undefined)
    host.emitEvent({
      type: 'tool_call',
      id: truncate(id, 128),
      name: truncate(state.name, 128),
      summary: host.redact(truncate(presentation.summary, 200)),
      status: 'failed',
      ...(presentation.kind !== undefined ? { kind: presentation.kind } : {}),
      ...(presentation.detail !== undefined ? { detail: host.redactDetail(presentation.detail) } : {}),
      durationMs: Math.max(0, Date.now() - state.startedAt),
    })
  }
  host.tools.clear()
}

export function emitDshResultUsage(host: DshSessionHost, result: unknown): void {
  if (host.isExitEmitted() || !isRecord(result) || !isRecord(result.usage)) return
  const usage = usageFromResult(result.usage)
  if (usage !== undefined) {
    const currentModel = host.modelState.currentModel
    host.emitEvent({
      type: 'usage',
      ...usage,
      ...(currentModel !== undefined ? { model: currentModel } : {}),
    })
  }
}

export function finishDshTurn(
  host: DshSessionHost,
  turn: DshActiveTurn,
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
    emitDshResultUsage(host, result)
    return
  }
  if (host.isExitEmitted()) {
    host.setActiveTurn(null)
    host.flushReasoning()
    host.interactions.cancelPermissions()
    return
  }

  if (
    error !== undefined &&
    !host.isClosed() &&
    !host.getInterruptingForSend() &&
    !host.isTainted() &&
    isRetryableTransientTurnError(error)
  ) {
    const delaysMs = host.getTurnRetryDelaysMs?.() ?? TRANSIENT_TURN_RETRY_DELAYS_MS
    if (turn.autoRetryCount < delaysMs.length && host.consumeTurnRetryBudget()) {
      scheduleDshTurnAutoRetry(host, turn, error.message, delaysMs)
      return
    }
  }

  host.setActiveTurn(null)
  host.flushReasoning()
  host.interactions.cancelPermissions()

  const record = isRecord(result) ? result : {}
  const stopReason = typeof record.stopReason === 'string' ? record.stopReason : undefined
  const usage = isRecord(record.usage) ? usageFromResult(record.usage) : undefined
  if (usage !== undefined) {
    const currentModel = host.modelState.currentModel
    host.emitEvent({
      type: 'usage',
      ...usage,
      ...(currentModel !== undefined ? { model: currentModel } : {}),
    })
  }
  if (turn.text.length > 0) host.emitEvent({ type: 'assistant_message', text: turn.text })

  let state: 'completed' | 'interrupted' | 'failed' = 'completed'
  if (error !== undefined) {
    if (host.getInterruptingForSend()) {
      state = 'interrupted'
    } else {
      host.emitEvent({
        type: 'error',
        kind: classifyAdapterError(error.message),
        message: host.redact(error.message),
      })
      state = 'failed'
    }
  } else if (stopReason === 'cancelled') {
    state = 'interrupted'
  } else if (stopReason === 'refusal') {
    host.emitEvent({ type: 'error', kind: 'engine', message: 'dsh 拒绝了本轮请求' })
    state = 'failed'
  }

  reconcileRunningDshToolsOnTurnFinished(host, state)
  host.emitEvent({
    type: 'turn_finished',
    turnId: turn.turnId,
    state,
    ...(state === 'interrupted' ? { reason: 'user_interrupt' as const } : {}),
  })
  if (state === 'completed') {
    host.titleGenerator.scheduleFallbackIfNeeded(host.getFirstUserPrompt(), turn.text)
  }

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

/** 在同一 sessionId 上对 dsh 上游瞬时传输错误执行有界退避自动重试/续跑。 */
function scheduleDshTurnAutoRetry(
  host: DshSessionHost,
  turn: DshActiveTurn,
  reason: string,
  delaysMs: readonly number[],
): void {
  host.flushReasoning()
  host.interactions.cancelPermissions()
  if (turn.text.length > 0) {
    host.emitEvent({ type: 'assistant_message', text: turn.text })
    turn.text = ''
    turn.hasEmittedAssistantMessage = true
  }
  const { mode, prompt } = selectTransientTurnRetryPrompt({
    hasToolActivity: turn.hasToolActivity,
    hasEmittedAssistantMessage: turn.hasEmittedAssistantMessage === true,
    originalPromptBlocks: turn.promptBlocks,
  })
  const delayMs = Math.max(0, delaysMs[turn.autoRetryCount] ?? 0)
  const attempt = turn.autoRetryCount + 1
  turn.autoRetryCount = attempt
  const retryGen = ++turn.promptGen
  const retryAbort = new AbortController()
  turn.retryAbort = retryAbort
  host.emitEvent({
    type: 'notice',
    level: 'warn',
    code: 'dsh_turn_retry',
    message: host
      .redact(formatTransientTurnRetryNotice(reason, { attempt, maxRetries: delaysMs.length, delayMs, mode }))
      .slice(0, 2000),
  })
  const isStale = (): boolean =>
    retryAbort.signal.aborted ||
    host.isClosed() ||
    host.isExitEmitted() ||
    host.getActiveTurn() !== turn ||
    turn.promptGen !== retryGen
  runDelayedTurnRetry({
    delayMs,
    signal: retryAbort.signal,
    isStale,
    onBeforeDispatch: () => { if (turn.retryAbort === retryAbort) delete turn.retryAbort },
    dispatch: () => host.continueActiveTurn(turn, retryGen, prompt),
    onError: err => finishDshTurn(host, turn, retryGen, undefined, err),
  })
}
