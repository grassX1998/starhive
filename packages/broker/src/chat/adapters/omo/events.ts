import type { ChatApprovalDecision, ChatCatalogCommand, ChatMode, ChatToolDetail } from '@starhive/protocol'

import {
  AdapterConfirmError,
  type AdapterEvent,
  type AdapterQuestionAnswer,
  type EngineStartOptions,
} from '../../contracts.js'
import { isRecord, truncate } from '../shared/parse.js'
import {
  classifyOmoTool,
  extractOmoUsage,
  formatOmoToolResult,
  parseOmoAvailableModels,
  parseOmoCommands,
  resolveOmoModelRef,
  type OmoActiveTurn,
  type OmoModelState,
  type OmoToolState,
} from './protocol.js'

export interface OmoInitHost {
  readonly modelState: OmoModelState
  readonly sessionInitTimeoutMs: number
  getMode(): ChatMode
  setSession(sessionId: string, sessionFile: string | undefined): void
  setCommands(commands: ChatCatalogCommand[]): void
  setReady(): void
  request(type: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<unknown>
  emit(event: AdapterEvent): void
  emitCatalog(): void
  redact(text: string): string
}

export async function initializeOmoSession(
  host: OmoInitHost,
  options: EngineStartOptions,
): Promise<void> {
  const stateData = await host.request('get_state', {}, host.sessionInitTimeoutMs)
  const stateRec = isRecord(stateData) ? stateData : {}
  const sessionId =
    typeof stateRec.sessionId === 'string' && stateRec.sessionId.length > 0
      ? stateRec.sessionId
      : options.chatId
  const sessionFile =
    typeof stateRec.sessionFile === 'string' && stateRec.sessionFile.length > 0
      ? stateRec.sessionFile
      : options.resumeId
  host.setSession(sessionId, sessionFile)
  if (sessionFile !== undefined && sessionFile.length > 0) {
    host.emit({ type: 'engine_session', resumeId: sessionFile })
  }

  const defaultModel = options.model ?? options.runtime.model
  host.modelState.runtimeModels = options.runtime.models ?? []
  host.modelState.defaultModel = defaultModel
  const [modelsRes, commandsRes] = await Promise.all([
    host.request('get_available_models', {}, host.sessionInitTimeoutMs).catch(() => ({})),
    host.request('get_commands', {}, host.sessionInitTimeoutMs).catch(() => ({})),
  ])
  const parsed = parseOmoAvailableModels(modelsRes, host.modelState.runtimeModels, defaultModel)
  host.modelState.models = parsed.models
  host.modelState.modelRefs = parsed.modelRefs
  host.setCommands(parseOmoCommands(commandsRes))

  const activeModelObj = isRecord(stateRec.model) ? stateRec.model : undefined
  host.modelState.currentModel =
    activeModelObj !== undefined &&
    typeof activeModelObj.id === 'string' &&
    activeModelObj.id !== 'unknown'
      ? activeModelObj.id
      : undefined

  const desiredModel = defaultModel ?? host.modelState.models[0]?.id
  if (desiredModel !== undefined && desiredModel !== host.modelState.currentModel) {
    const ref = resolveOmoModelRef(host.modelState, desiredModel)
    if (ref !== undefined) {
      await host
        .request('set_model', { provider: ref.provider, modelId: ref.modelId })
        .then(() => {
          host.modelState.currentModel = ref.modelId
        })
        .catch((error: Error) => {
          host.emit({
            type: 'notice',
            level: 'warn',
            code: 'omo_model_restore_failed',
            message: host.redact(`设置模型 ${desiredModel} 失败：${error.message}`).slice(0, 2000),
          })
        })
    }
  }

  const currentPreset =
    typeof stateRec.permissionPreset === 'string' ? stateRec.permissionPreset : undefined
  if (currentPreset !== host.getMode()) {
    await host
      .request('set_permission_preset', { permissionPreset: host.getMode() })
      .catch(() => undefined)
  }

  host.setReady()
  host.emitCatalog()
}

export interface OmoEventHost {
  readonly tools: Map<string, OmoToolState>
  readonly pendingUiRequests: Map<string, { method: string; options?: string[] }>
  getMode(): ChatMode
  getSessionId(): string | undefined
  getCurrentModel(): string | undefined
  getActiveTurn(): OmoActiveTurn | null
  ensureTurnStarted(): void
  pushReasoningDelta(text: string): void
  flushReasoning(): void
  finishActiveTurn(state: 'completed' | 'interrupted' | 'failed'): void
  isInterruptingForSend(): boolean
  writeRaw(payload: Record<string, unknown>): boolean
  emit(event: AdapterEvent): void
  redact(text: string): string
  redactDetail(detail: ChatToolDetail): ChatToolDetail
}

export function handleOmoRpcEvent(host: OmoEventHost, event: Record<string, unknown>): void {
  const type = typeof event.type === 'string' ? event.type : ''
  switch (type) {
    case 'message_update':
      handleMessageUpdate(host, event)
      return
    case 'tool_execution_start':
      handleToolStart(host, event)
      return
    case 'tool_execution_end':
      handleToolEnd(host, event)
      return
    case 'message_end':
    case 'turn_end':
      handleMessageOrTurnEnd(host, event)
      return
    case 'agent_end':
      handleAgentEnd(host)
      return
    case 'extension_ui_request':
      handleExtensionUiRequest(host, event)
      return
    default:
      return
  }
}

function handleMessageUpdate(host: OmoEventHost, event: Record<string, unknown>): void {
  const inner = isRecord(event.assistantMessageEvent) ? event.assistantMessageEvent : null
  if (inner === null) return
  const innerType = typeof inner.type === 'string' ? inner.type : ''
  if (innerType === 'text_delta' && typeof inner.delta === 'string' && inner.delta.length > 0) {
    host.ensureTurnStarted()
    host.flushReasoning()
    const active = host.getActiveTurn()
    if (active !== null) active.text += inner.delta
    host.emit({ type: 'text_delta', text: inner.delta })
    return
  }
  if (innerType === 'thinking_delta' && typeof inner.delta === 'string' && inner.delta.length > 0) {
    host.ensureTurnStarted()
    host.pushReasoningDelta(inner.delta)
    return
  }
  if (innerType === 'thinking_end') {
    host.flushReasoning()
  }
}

function handleToolStart(host: OmoEventHost, event: Record<string, unknown>): void {
  const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
  const name = typeof event.toolName === 'string' ? event.toolName : 'tool'
  if (id.length === 0) return
  host.ensureTurnStarted()
  host.flushReasoning()
  const classified = classifyOmoTool(name, event.args)
  host.tools.set(id, { id, name, startedAt: Date.now(), ...classified })
  host.emit({
    type: 'tool_call',
    id: truncate(id, 128),
    name: truncate(name, 128),
    summary: host.redact(classified.summary),
    status: 'running',
    ...(classified.kind !== undefined ? { kind: classified.kind } : {}),
    ...(classified.detail !== undefined ? { detail: host.redactDetail(classified.detail) } : {}),
  })
}

function handleToolEnd(host: OmoEventHost, event: Record<string, unknown>): void {
  const id = typeof event.toolCallId === 'string' ? event.toolCallId : ''
  if (id.length === 0) return
  const state = host.tools.get(id)
  const name = typeof event.toolName === 'string' ? event.toolName : (state?.name ?? 'tool')
  const isError = event.isError === true
  const output = formatOmoToolResult(event.result)
  const durationMs = state !== undefined ? Math.max(0, Date.now() - state.startedAt) : undefined
  host.tools.delete(id)
  host.emit({
    type: 'tool_call',
    id: truncate(id, 128),
    name: truncate(name, 128),
    summary: host.redact(state?.summary ?? truncate(name, 200)),
    status: isError ? 'failed' : 'succeeded',
    ...(state?.kind !== undefined ? { kind: state.kind } : {}),
    ...(state?.detail !== undefined ? { detail: host.redactDetail(state.detail) } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(output !== undefined ? { output: host.redact(output) } : {}),
  })
}

function handleMessageOrTurnEnd(host: OmoEventHost, event: Record<string, unknown>): void {
  const msg = isRecord(event.message) ? event.message : null
  if (msg === null || msg.role !== 'assistant') return
  const active = host.getActiveTurn()
  if (active !== null) {
    if (typeof msg.stopReason === 'string') active.stopReason = msg.stopReason
    if (typeof msg.errorMessage === 'string' && msg.errorMessage.length > 0) {
      active.errorMessage = msg.errorMessage
    }
  }
  const usage = extractOmoUsage(msg.usage)
  if (usage !== null) {
    const model = host.getCurrentModel()
    host.emit({ type: 'usage', ...usage, ...(model !== undefined ? { model } : {}) })
  }
}

function handleAgentEnd(host: OmoEventHost): void {
  const turn = host.getActiveTurn()
  if (turn === null) return
  let state: 'completed' | 'interrupted' | 'failed' = 'completed'
  if (turn.abortedByUser || turn.stopReason === 'aborted' || host.isInterruptingForSend()) {
    state = 'interrupted'
  } else if (turn.stopReason === 'error' || turn.errorMessage !== undefined) {
    state = 'failed'
  }
  host.finishActiveTurn(state)
}

export function answerOmoApproval(
  host: Pick<OmoEventHost, 'pendingUiRequests' | 'writeRaw'> & { isActive(): boolean },
  nativeRef: string,
  decision: ChatApprovalDecision,
): void {
  const req = host.pendingUiRequests.get(nativeRef)
  if (req === undefined) {
    throw new AdapterConfirmError('not-sent', `omo adapter has no pending approval ${nativeRef}`)
  }
  host.pendingUiRequests.delete(nativeRef)
  const confirmed = decision === 'once' || decision === 'session'
  if (!host.writeRaw({
    type: 'extension_ui_response',
    id: nativeRef,
    confirmed,
    cancelled: !confirmed,
  })) {
    if (host.isActive()) host.pendingUiRequests.set(nativeRef, req)
    throw new AdapterConfirmError('not-sent', 'failed to answer omo approval')
  }
}

export function answerOmoQuestion(
  host: Pick<OmoEventHost, 'pendingUiRequests' | 'writeRaw'> & { isActive(): boolean },
  nativeRef: string,
  response: AdapterQuestionAnswer,
): void {
  const req = host.pendingUiRequests.get(nativeRef)
  if (req === undefined) {
    throw new AdapterConfirmError('not-sent', `omo adapter has no pending question ${nativeRef}`)
  }
  host.pendingUiRequests.delete(nativeRef)
  const firstAnswer = Object.values(response.answers ?? {})[0]
  const payload =
    response.status === 'cancelled'
      ? { type: 'extension_ui_response', id: nativeRef, cancelled: true }
      : {
          type: 'extension_ui_response',
          id: nativeRef,
          value: Array.isArray(firstAnswer) ? firstAnswer.join(', ') : '',
        }
  if (!host.writeRaw(payload)) {
    if (host.isActive()) host.pendingUiRequests.set(nativeRef, req)
    throw new AdapterConfirmError('not-sent', 'failed to answer omo question')
  }
}

export function failRunningOmoTools(host: Pick<OmoEventHost, 'tools' | 'emit' | 'redact' | 'redactDetail'>): void {
  for (const [id, state] of host.tools) {
    host.emit({
      type: 'tool_call',
      id: truncate(id, 128),
      name: truncate(state.name, 128),
      summary: host.redact(state.summary),
      status: 'failed',
      ...(state.kind !== undefined ? { kind: state.kind } : {}),
      ...(state.detail !== undefined ? { detail: host.redactDetail(state.detail) } : {}),
      durationMs: Math.max(0, Date.now() - state.startedAt),
    })
  }
  host.tools.clear()
}

function handleExtensionUiRequest(host: OmoEventHost, event: Record<string, unknown>): void {
  const id = typeof event.id === 'string' ? event.id : ''
  const method = typeof event.method === 'string' ? event.method : ''
  if (id.length === 0) return

  if (method === 'confirm') {
    if (host.getMode() === 'full-access') {
      host.writeRaw({ type: 'extension_ui_response', id, confirmed: true })
      return
    }
    const title = typeof event.title === 'string' ? event.title : 'OmO 权限确认'
    const detail = typeof event.message === 'string' ? event.message : title
    host.pendingUiRequests.set(id, { method })
    host.emit({
      type: 'approval',
      nativeRef: id,
      kind: 'tool',
      tool: 'omo',
      summary: host.redact(truncate(detail, 200)),
      choices: ['once', 'reject'],
    })
    return
  }

  if (method === 'select' || method === 'input') {
    const title = typeof event.title === 'string' ? event.title : 'OmO 询问'
    const rawOptions = Array.isArray(event.options)
      ? event.options.filter((item): item is string => typeof item === 'string').slice(0, 8)
      : []
    host.pendingUiRequests.set(id, { method, options: rawOptions })
    host.emit({
      type: 'question',
      nativeRef: id,
      ownerRef: host.getSessionId() ?? 'omo',
      questions: [
        {
          key: 'q1',
          question: host.redact(truncate(title, 500)),
          multiSelect: false,
          allowOther: method === 'input' || rawOptions.length === 0,
          required: true,
          options: rawOptions.map(label => {
            const safe = host.redact(truncate(label, 200))
            return { value: safe, label: safe }
          }),
        },
      ],
    })
  }
}
