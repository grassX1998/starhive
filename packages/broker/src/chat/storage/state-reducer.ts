import {
  MAX_CHAT_TEXT_CHARS,
  isExplicitBgToolCall,
  isInteractiveQuestionToolName,
  isSubagentToolCall,
  type ChatApprovalDecision,
  type ChatApprovalKind,
  type ChatMessage,
  type ChatMode,
  type ChatModelState,
  type ChatPlanState,
  type ChatQueueState,
  type ChatRevertState,
  type ChatStreamEvent,
  type ChatTodoState,
  type ChatTurnReason,
  type ChatTurnState,
  type ChatUsageState,
} from '@starhive/protocol'

import type {
  ChatApprovalRequestEvent,
  ChatMeta,
  ChatQuestionRequestEvent,
  ChatSnapshotEvent,
  ChatWorkspacePromotionRequestLogEvent,
  LoggedChatEvent,
} from './paths.js'

export interface ReconstructedChat {
  messages: ChatMessage[]
  pending: Map<string, ChatApprovalRequestEvent>
  /** chat.v3 第二批：未回答的问题卡（V4）。 */
  questions: Map<string, ChatQuestionRequestEvent>
  /** chat.v3：未确认的工作区晋升申请（唯一真相源为 events.jsonl）。 */
  promotions: Map<string, ChatWorkspacePromotionRequestLogEvent>
  /** 仍处于 started/running 的工具调用（供 host 重启恢复收尾与空闲热切换判定）。 */
  runningTools: Map<string, Extract<ChatStreamEvent, { type: 'tool_call' }>>
  turnState: ChatTurnState
  turnId?: string
  mode: ChatMode
  /** 进行中一轮已累积的文本草稿。 */
  draftText: string
  draftTruncated: boolean
  lastSeq: number
  /** 日志里出现过的 host 实例前缀（requestId 的前 8 字符）。 */
  approvalPrefixes: Set<string>
  resumeId?: string
  /** chat.v3 状态：todo / usage / model / revert / queue / plan 各保留最新值。 */
  todo?: ChatTodoState
  usage?: ChatUsageState
  model?: ChatModelState
  revert?: ChatRevertState
  queue?: ChatQueueState
  plan?: ChatPlanState
  /** 读到未来格式（未知事件行或宽松解析的快照）；此时禁止压缩。 */
  unknownFormat: boolean
}

export type RunningToolEvent = Extract<ChatStreamEvent, { type: 'tool_call' }>

export function isSubagentToolEvent(event: RunningToolEvent): boolean {
  return isSubagentToolCall(event)
}

export function isExplicitBgToolEvent(event: RunningToolEvent): boolean {
  return isExplicitBgToolCall(event)
}

/** 统计当前运行中的子 Agent 与后台任务数量（按 childRef 对运行中子代理去重，供 ChatSummary 驱动左侧状态图标）。 */
export function countRunningTasks(
  runningTools: ReadonlyMap<string, RunningToolEvent>,
  turnState: ChatTurnState,
): { runningSubagents: number; runningBgTasks: number } {
  let runningSubagents = 0
  let runningBgTasks = 0
  const seenSubagentChildRefs = new Set<string>()
  for (const tool of runningTools.values()) {
    if (tool.parentId !== undefined) continue
    if (isInteractiveQuestionToolName(tool.name)) continue
    if (isSubagentToolEvent(tool)) {
      if (tool.childRef !== undefined) {
        if (seenSubagentChildRefs.has(tool.childRef)) continue
        seenSubagentChildRefs.add(tool.childRef)
      }
      runningSubagents += 1
    } else if (turnState !== 'running' || isExplicitBgToolEvent(tool)) {
      runningBgTasks += 1
    }
  }
  return { runningSubagents, runningBgTasks }
}

const TURN_REASONS: readonly ChatTurnReason[] = [
  'rejected',
  'host_restart',
  'engine_exit',
  'user_interrupt',
  'user_close',
]

export interface ReconstructChatOptions {
  /** 压缩点基底：状态从该快照起，只应用 seq > snapshot.baseSeq 的日志事件。 */
  snapshot?: ChatSnapshotEvent | null
  unknownFormat?: boolean
}

/**
 * 把一条已写入日志的协议事件应用到重建状态。host 的实时 applyEvent 与
 * reconstructChat 共用同一套状态迁移，避免两条路径漂移。
 *
 * 不处理 lastSeq（调用方负责推进）。
 */
export function applyChatStateEvent(state: ReconstructedChat, event: ChatStreamEvent): void {
  switch (event.type) {
    case 'message': {
      if (event.message.id !== undefined) {
        const index = state.messages.findIndex(item => item.id === event.message.id)
        if (index >= 0) {
          state.messages[index] = event.message
          break
        }
      }
      state.messages.push(event.message)
      break
    }
    case 'approval_req': {
      state.pending.set(event.requestId, event)
      state.approvalPrefixes.add(event.requestId.slice(0, 8))
      break
    }
    case 'approval_res':
      state.pending.delete(event.requestId)
      break
    case 'question_req':
      state.questions.set(event.requestId, event)
      state.approvalPrefixes.add(event.requestId.slice(0, 8))
      break
    case 'question_res':
      state.questions.delete(event.requestId)
      break
    case 'workspace_promotion_req':
      state.promotions.set(event.requestId, event)
      break
    case 'workspace_promotion_res':
      state.promotions.delete(event.requestId)
      break
    case 'workspace_promoted':
      state.promotions.clear()
      break
    case 'tool_call':
      if (event.status === 'started' || event.status === 'running') {
        const previous = state.runningTools.get(event.id)
        if (previous !== undefined) {
          state.runningTools.set(event.id, {
            ...previous,
            ...event,
            ...(event.input === undefined && previous.input !== undefined
              ? { input: previous.input }
              : {}),
            ...(event.inputRef === undefined && previous.inputRef !== undefined
              ? { inputRef: previous.inputRef }
              : {}),
            ...(event.childRef === undefined && previous.childRef !== undefined
              ? { childRef: previous.childRef }
              : {}),
            ...(event.detail === undefined && previous.detail !== undefined
              ? { detail: previous.detail }
              : {}),
            ...(event.parentId === undefined && previous.parentId !== undefined
              ? { parentId: previous.parentId }
              : {}),
            ...(event.kind === undefined && previous.kind !== undefined
              ? { kind: previous.kind }
              : {}),
          })
        } else {
          state.runningTools.set(event.id, event)
        }
      } else {
        state.runningTools.delete(event.id)
      }
      break
    case 'turn_state':
      state.turnState = event.state
      state.turnId = event.state === 'running' ? event.turnId : undefined
      if (event.state !== 'running') {
        state.draftText = ''
        state.draftTruncated = false
      }
      break
    case 'mode_changed':
      state.mode = event.mode
      break
    case 'text_delta':
      if (state.turnState === 'running') {
        state.draftText += event.text
        if (state.draftText.length > MAX_CHAT_TEXT_CHARS) {
          state.draftText = state.draftText.slice(-MAX_CHAT_TEXT_CHARS)
          state.draftTruncated = true
        }
      }
      break
    case 'todo':
      state.todo = { items: event.items }
      break
    case 'usage': {
      const { type: _type, ...patch } = event
      const prev = state.usage
      const nextContext =
        patch.context === undefined
          ? prev?.context
          : patch.context.usedTokens === 0 && prev?.context !== undefined && prev.context.usedTokens > 0
            ? prev.context
            : patch.context
      state.usage = {
        ...(prev ?? {}),
        ...patch,
        ...(nextContext === undefined ? {} : { context: nextContext }),
      }
      break
    }
    case 'queue':
      state.queue = { items: event.items }
      break
    case 'model_changed': {
      const { type: _type, ...model } = event
      state.model = model
      break
    }
    case 'revert_state': {
      const { type: _type, ...revert } = event
      state.revert = revert
      break
    }
    case 'plan_state': {
      const { type: _type, ...plan } = event
      state.plan = plan
      break
    }
    case 'snapshot':
      // snapshot 事件不写入日志。
      break
    default:
      break
  }
}

/**
 * 从「快照基底 + 尾日志」重建状态。
 *
 * 不变量：snapshot 恰好覆盖到 S（= snapshot.baseSeq）；这里只应用 seq > S 的事件，
 * 且每条一次；返回的 lastSeq 永远 >= S。
 */
export function reconstructChat(
  meta: ChatMeta,
  events: readonly LoggedChatEvent[],
  options: ReconstructChatOptions = {},
): ReconstructedChat {
  const snapshot = options.snapshot ?? null
  const baseSeq = snapshot?.baseSeq ?? 0
  const state: ReconstructedChat = {
    messages: snapshot === null ? [] : [...snapshot.messages],
    pending: new Map<string, ChatApprovalRequestEvent>(),
    questions: new Map<string, ChatQuestionRequestEvent>(),
    promotions: new Map<string, ChatWorkspacePromotionRequestLogEvent>(),
    runningTools: new Map<string, Extract<ChatStreamEvent, { type: 'tool_call' }>>(),
    turnState: snapshot?.turnState ?? 'idle',
    turnId: snapshot?.draft?.turnId,
    mode: snapshot?.mode ?? meta.mode,
    draftText: snapshot?.draft?.text ?? '',
    draftTruncated: snapshot?.draft?.truncated ?? false,
    lastSeq: baseSeq,
    approvalPrefixes: new Set<string>(),
    ...(meta.resumeId !== undefined ? { resumeId: meta.resumeId } : {}),
    unknownFormat: options.unknownFormat === true,
  }
  if (snapshot !== null) {
    for (const request of snapshot.pending) {
      state.pending.set(request.requestId, request)
      state.approvalPrefixes.add(request.requestId.slice(0, 8))
    }
    for (const question of snapshot.questions ?? []) {
      state.questions.set(question.requestId, question)
      state.approvalPrefixes.add(question.requestId.slice(0, 8))
    }
    for (const promotion of snapshot.promotions ?? []) {
      state.promotions.set(promotion.requestId, promotion)
    }
    // 快照里的状态分区去掉 truncated 标记后作为当前值。
    if (snapshot.todo !== undefined) {
      const { truncated: _t, ...todo } = snapshot.todo
      state.todo = { items: todo.items }
    }
    if (snapshot.usage !== undefined) {
      const { truncated: _t, ...usage } = snapshot.usage
      state.usage = usage
    }
    if (snapshot.queue !== undefined) {
      const { truncated: _t, ...queue } = snapshot.queue
      state.queue = { items: queue.items }
    }
    if (snapshot.model !== undefined) {
      const { truncated: _t, ...model } = snapshot.model
      state.model = model
    }
    if (snapshot.revert !== undefined) {
      const { truncated: _t, ...revert } = snapshot.revert
      state.revert = revert
    }
    if (snapshot.plan !== undefined) {
      const { truncated: _t, ...plan } = snapshot.plan
      state.plan = plan
    }
    for (const tool of snapshot.runningTools ?? []) {
      if (tool.status === 'started' || tool.status === 'running') {
        state.runningTools.set(tool.id, tool)
      }
    }
  }

  for (const { seq, event } of events) {
    // 快照覆盖的事件（含压缩崩溃窗口里尚未截断的旧事件）一律跳过。
    if (seq <= baseSeq) continue
    state.lastSeq = Math.max(state.lastSeq, seq)
    applyChatStateEvent(state, event)
  }

  return state
}

/** 仅从日志文本中提取已出现过的 host 实例前缀（含坏尾行之前的合法部分）。 */
export function collectApprovalPrefixes(events: readonly LoggedChatEvent[]): Set<string> {
  const prefixes = new Set<string>()
  for (const { event } of events) {
    if (event.type === 'approval_req' || event.type === 'question_req') {
      prefixes.add(event.requestId.slice(0, 8))
    }
  }
  return prefixes
}

export function isTurnReason(value: unknown): value is ChatTurnReason {
  return typeof value === 'string' && (TURN_REASONS as readonly string[]).includes(value)
}

export function isApprovalKind(value: unknown): value is ChatApprovalKind {
  return value === 'command' || value === 'file' || value === 'tool' || value === 'other'
}

export function isApprovalDecision(value: unknown): value is ChatApprovalDecision {
  return value === 'once' || value === 'session' || value === 'reject'
}
