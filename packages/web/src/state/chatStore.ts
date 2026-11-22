import { hasImageAttachment } from '@starhive/protocol'
import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatEngine,
  ChatErrorKind,
  ChatEvent,
  ChatMode,
  ChatSummary,
  ChatToolStatus,
  ChatTurnReason,
  ChatTurnState,
} from '@starhive/protocol'

import { CHAT_UI } from '../copy'

type ChatApprovalRequest = Extract<ChatEvent, { type: 'approval_req' }>

/**
 * 单个对话的折叠状态（Phase C W2）。
 *
 * `chat.event` 由 UiConnection 按订阅屏障排序后送入；这里仍然按 seq 去重，
 * 因此重复/旧帧不会改变已渲染的内容。状态是纯数据，组件与测试共用。
 */

export type ChatApprovalState = {
  request: ChatApprovalRequest
  status: 'pending' | 'decided' | 'expired'
  decision?: ChatApprovalDecision
  by?: 'user' | 'host'
}

export type ChatUserItem = {
  kind: 'user'
  id: string
  text: string
  at?: string
  attachments?: ChatAttachment[]
  /** 本地先渲染的用户消息；收到同文事件后转为最终态。 */
  optimistic?: boolean
}

export type ChatAssistantItem = {
  kind: 'assistant'
  id: string
  text: string
  /** 仍在流式累积（text_delta）时为 true；最终 message 事件后为 false。 */
  draft: boolean
}

export type ChatReasoningItem = {
  kind: 'reasoning'
  id: string
  text: string
  draft: boolean
}

export type ChatToolItem = {
  kind: 'tool'
  id: string
  /** 引擎侧工具调用 id（同一次调用的 started/succeeded 等更新合并到同一张卡片）。 */
  toolId: string
  name: string
  status: ChatToolStatus
  summary: string
  input?: string
  output?: string
}

export type ChatDiffItem = {
  kind: 'diff'
  id: string
  path: string
  added: number
  removed: number
  patch?: string
}

export type ChatNoticeItem = {
  kind: 'notice'
  id: string
  tone: 'warn' | 'info' | 'error'
  text: string
}

export type ChatItem =
  | ChatUserItem
  | ChatAssistantItem
  | ChatReasoningItem
  | ChatToolItem
  | ChatDiffItem
  | ChatNoticeItem

export interface ChatState {
  deviceId: string
  chatId: string
  engine: ChatEngine
  mode: ChatMode | null
  turnState: ChatTurnState
  turnReason?: ChatTurnReason
  items: ChatItem[]
  approvals: ChatApprovalState[]
  /** 已连续应用的最后一条事件 seq。 */
  lastSeq: number
  truncated: boolean
  error?: { kind: ChatErrorKind; message: string }
  summary?: ChatSummary
  gap: boolean
  nextItemId: number
}

export interface ChatInit {
  deviceId: string
  chatId: string
  engine: ChatEngine
  mode?: ChatMode | null
  turnState?: ChatTurnState
  summary?: ChatSummary
}

export type ChatAction =
  | { type: 'reset'; init: ChatInit }
  | { type: 'summary'; summary: ChatSummary }
  | { type: 'event'; seq: number; event: ChatEvent }
  | { type: 'send'; text: string; attachments?: ChatAttachment[]; at?: string }
  | { type: 'local-notice'; tone: 'warn' | 'info' | 'error'; text: string }
  | { type: 'clear-error' }

function itemId(state: ChatState, prefix: string): { id: string; next: number } {
  const id = `${prefix}-${state.nextItemId}`
  return { id, next: state.nextItemId + 1 }
}

export function createChatState(init: ChatInit): ChatState {
  return {
    deviceId: init.deviceId,
    chatId: init.chatId,
    engine: init.engine,
    mode: init.mode ?? init.summary?.mode ?? null,
    turnState: init.turnState ?? init.summary?.turnState ?? 'idle',
    ...(init.summary === undefined ? {} : { summary: init.summary }),
    items: [],
    approvals: [],
    lastSeq: 0,
    truncated: false,
    gap: false,
    nextItemId: 1,
  }
}

function appendNotice(
  state: ChatState,
  tone: ChatNoticeItem['tone'],
  text: string,
): ChatState {
  const last = state.items[state.items.length - 1]
  if (last !== undefined && last.kind === 'notice' && last.text === text && last.tone === tone) {
    return state
  }
  const { id, next } = itemId(state, 'notice')
  return {
    ...state,
    nextItemId: next,
    items: [...state.items, { kind: 'notice', id, tone, text }],
  }
}

function pushItem(state: ChatState, item: ChatItem, next: number): ChatState {
  return { ...state, nextItemId: next, items: [...state.items, item] }
}

function appendTextDelta(state: ChatState, text: string): ChatState {
  const last = state.items[state.items.length - 1]
  if (last !== undefined && last.kind === 'assistant' && last.draft) {
    const items = [...state.items]
    items[items.length - 1] = { ...last, text: last.text + text }
    return { ...state, items }
  }
  const { id, next } = itemId(state, 'assistant')
  return pushItem(state, { kind: 'assistant', id, text, draft: true }, next)
}

function appendReasoningDelta(state: ChatState, text: string): ChatState {
  const last = state.items[state.items.length - 1]
  if (last !== undefined && last.kind === 'reasoning' && last.draft) {
    const items = [...state.items]
    items[items.length - 1] = { ...last, text: last.text + text }
    return { ...state, items }
  }
  const { id, next } = itemId(state, 'reasoning')
  return pushItem(state, { kind: 'reasoning', id, text, draft: true }, next)
}

function upsertTool(state: ChatState, event: Extract<ChatEvent, { type: 'tool_call' }>): ChatState {
  const index = state.items.findIndex(item => item.kind === 'tool' && item.toolId === event.id)
  if (index >= 0) {
    const items = [...state.items]
    const previous = items[index]
    if (previous !== undefined && previous.kind === 'tool') {
      items[index] = {
        ...previous,
        name: event.name,
        status: event.status,
        summary: event.summary,
        ...(event.input === undefined ? {} : { input: event.input }),
        ...(event.output === undefined ? {} : { output: event.output }),
      }
    }
    return { ...state, items }
  }
  const { id, next } = itemId(state, 'tool')
  const item: ChatToolItem = {
    kind: 'tool',
    id,
    toolId: event.id,
    name: event.name,
    status: event.status,
    summary: event.summary,
    ...(event.input === undefined ? {} : { input: event.input }),
    ...(event.output === undefined ? {} : { output: event.output }),
  }
  return pushItem(state, item, next)
}

function upsertDiff(state: ChatState, event: Extract<ChatEvent, { type: 'file_diff' }>): ChatState {
  // 同一文件在本轮多次改动时更新同一张卡片；跨轮次保留历史卡片。
  let index = -1
  for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
    const item = state.items[cursor]
    if (item === undefined) continue
    if (item.kind === 'notice' || item.kind === 'user') break
    if (item.kind === 'diff' && item.path === event.path) {
      index = cursor
      break
    }
  }
  if (index >= 0) {
    const items = [...state.items]
    const previous = items[index]
    if (previous !== undefined && previous.kind === 'diff') {
      items[index] = {
        ...previous,
        added: event.added,
        removed: event.removed,
        ...(event.patch === undefined ? {} : { patch: event.patch }),
      }
    }
    return { ...state, items }
  }
  const { id, next } = itemId(state, 'diff')
  return pushItem(
    state,
    { kind: 'diff', id, path: event.path, added: event.added, removed: event.removed, ...(event.patch === undefined ? {} : { patch: event.patch }) },
    next,
  )
}

function upsertApproval(
  state: ChatState,
  request: ChatApprovalRequest,
): ChatState {
  const index = state.approvals.findIndex(entry => entry.request.requestId === request.requestId)
  const entry: ChatApprovalState = { request, status: 'pending' }
  if (index >= 0) {
    const approvals = [...state.approvals]
    approvals[index] = entry
    return { ...state, approvals }
  }
  return { ...state, approvals: [...state.approvals, entry] }
}

function resolveApproval(
  state: ChatState,
  event: Extract<ChatEvent, { type: 'approval_res' }>,
): ChatState {
  const index = state.approvals.findIndex(entry => entry.request.requestId === event.requestId)
  if (index < 0) return state
  const approvals = [...state.approvals]
  approvals[index] = {
    ...approvals[index]!,
    status: event.status,
    ...(event.decision === undefined ? {} : { decision: event.decision }),
    by: event.by,
  }
  const resolved: ChatState = { ...state, approvals }
  // 「已失效」由审批条统一呈现（不当作拒绝），事件流里不再重复插一条提示。
  return resolved
}

function finalizeDrafts(state: ChatState): ChatState {
  let changed = false
  const items = state.items.map(item => {
    if ((item.kind === 'assistant' || item.kind === 'reasoning') && item.draft) {
      changed = true
      return { ...item, draft: false }
    }
    return item
  })
  return changed ? { ...state, items } : state
}

function applyMessage(
  state: ChatState,
  event: Extract<ChatEvent, { type: 'message' }>,
): ChatState {
  const message = event.message
  if (message.role === 'user') {
    for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
      const item = state.items[cursor]
      if (item === undefined) continue
      if (item.kind === 'user' && item.optimistic === true && item.text === message.text) {
        const items = [...state.items]
        items[cursor] = {
          ...item,
          at: message.at,
          optimistic: false,
          ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
        }
        return { ...state, items }
      }
      if (item.kind === 'user' || item.kind === 'assistant') break
    }
    const { id, next } = itemId(state, 'user')
    const item: ChatUserItem = {
      kind: 'user',
      id,
      text: message.text,
      at: message.at,
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
    }
    return pushItem(state, item, next)
  }

  // assistant message 是本轮最终全文：替换之前累积的 text_delta 草稿。
  for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
    const item = state.items[cursor]
    if (item === undefined) continue
    if (item.kind === 'assistant' && item.draft) {
      const items = [...state.items]
      items[cursor] = { ...item, text: message.text, draft: false }
      return { ...state, items }
    }
    if (item.kind === 'user') break
  }
  const { id, next } = itemId(state, 'assistant')
  return pushItem(state, { kind: 'assistant', id, text: message.text, draft: false }, next)
}

function applySnapshot(
  state: ChatState,
  event: Extract<ChatEvent, { type: 'snapshot' }>,
): ChatState {
  let nextItemId = 1
  const items: ChatItem[] = []
  for (const message of event.messages) {
    const attachments =
      message.attachments === undefined ? {} : { attachments: message.attachments }
    if (message.role === 'user') {
      items.push({
        kind: 'user',
        id: `user-${nextItemId}`,
        text: message.text,
        at: message.at,
        ...attachments,
      })
    } else {
      items.push({
        kind: 'assistant',
        id: `assistant-${nextItemId}`,
        text: message.text,
        draft: false,
      })
    }
    nextItemId += 1
  }
  if (event.draft !== undefined && event.draft.text !== '') {
    items.push({
      kind: 'assistant',
      id: `assistant-${nextItemId}`,
      text: event.draft.text,
      draft: true,
    })
    nextItemId += 1
  }

  let next: ChatState = {
    ...state,
    items,
    approvals: event.pending.map(request => ({ request, status: 'pending' })),
    turnState: event.turnState,
    mode: event.mode,
    truncated: event.truncated,
    gap: false,
    error: undefined,
    nextItemId,
  }
  if (event.truncated) next = appendNotice(next, 'info', CHAT_UI.historyTruncated)
  if (event.draft?.truncated === true) next = appendNotice(next, 'warn', CHAT_UI.draftTruncated)
  return next
}

function applyEventBody(state: ChatState, event: ChatEvent): ChatState {
  switch (event.type) {
    case 'text_delta':
      return appendTextDelta(state, event.text)
    case 'reasoning_delta':
      return appendReasoningDelta(state, event.text)
    case 'tool_call':
      return upsertTool(state, event)
    case 'file_diff':
      return upsertDiff(state, event)
    case 'approval_req':
      return upsertApproval(state, event)
    case 'approval_res':
      return resolveApproval(state, event)
    case 'turn_state': {
      const next = finalizeDrafts({
        ...state,
        turnState: event.state,
        ...(event.reason === undefined ? { turnReason: undefined } : { turnReason: event.reason }),
      })
      if (event.reason === 'rejected') {
        return appendNotice(next, 'warn', CHAT_UI.turnRejected)
      }
      if (event.reason === 'user_interrupt') {
        return appendNotice(next, 'info', CHAT_UI.turnInterrupted)
      }
      return next
    }
    case 'mode_changed':
      return { ...state, mode: event.mode }
    case 'gap':
      if (event.reason === 'unsupported_event') {
        // 未来版本的事件：只提示一次，不进入「正在重新整理」告警态（seq 仍然连续）。
        const alreadyShown = state.items.some(
          item => item.kind === 'notice' && item.text === CHAT_UI.unsupportedEvent,
        )
        return alreadyShown ? state : appendNotice(state, 'info', CHAT_UI.unsupportedEvent)
      }
      return appendNotice({ ...state, gap: true }, 'warn', CHAT_UI.eventGap)
    case 'snapshot':
      return applySnapshot(state, event)
    case 'message':
      return applyMessage(state, event)
    case 'error':
      return { ...state, error: { kind: event.kind, message: event.message } }
  }
}

export function chatReducer(state: ChatState, action: ChatAction): ChatState {
  switch (action.type) {
    case 'reset':
      return createChatState(action.init)
    case 'summary': {
      const summary = action.summary
      return {
        ...state,
        summary,
        mode: summary.mode,
        turnState: summary.turnState,
      }
    }
    case 'event': {
      const { seq, event } = action
      if (event.type === 'snapshot') {
        // 快照压缩了 seq ≤ baseSeq 的历史；不比当前进度新的快照直接丢弃。
        if (event.baseSeq <= state.lastSeq) return state
        const next = applySnapshot(state, event)
        return { ...next, lastSeq: Math.max(state.lastSeq, seq, event.baseSeq) }
      }
      if (seq <= state.lastSeq) return state
      const next = applyEventBody(state, event)
      return { ...next, lastSeq: seq }
    }
    case 'send': {
      if (action.text === '' && !hasImageAttachment(action.attachments)) return state
      const { id, next } = itemId(state, 'user')
      return pushItem(
        { ...state, error: undefined },
        {
          kind: 'user',
          id,
          text: action.text,
          ...(action.at === undefined ? {} : { at: action.at }),
          ...(action.attachments === undefined ? {} : { attachments: action.attachments }),
          optimistic: true,
        },
        next,
      )
    }
    case 'local-notice':
      return appendNotice(state, action.tone, action.text)
    case 'clear-error':
      return state.error === undefined ? state : { ...state, error: undefined }
  }
}

/** 待确认请求（按收到顺序）；审批条只展示这些。 */
export function pendingApprovals(state: ChatState): ChatApprovalState[] {
  return state.approvals.filter(entry => entry.status === 'pending')
}

/** 最近一条审批的失效提示（只在它仍是最后一条时显示，避免旧提示常驻）。 */
export function recentlyExpiredApproval(state: ChatState): ChatApprovalState | undefined {
  const entry = state.approvals[state.approvals.length - 1]
  return entry !== undefined && entry.status === 'expired' ? entry : undefined
}

/** 对话标题：优先摘要标题，其次首条用户消息，最后回退到「新对话」。 */
export function chatTitle(
  state: Pick<ChatState, 'items' | 'summary'>,
): string {
  const titled = state.summary?.title
  if (titled !== undefined && titled !== '') return titled
  const firstUser = state.items.find(item => item.kind === 'user')
  if (firstUser !== undefined && firstUser.kind === 'user') {
    const line = firstUser.text.split('\n')[0]?.trim() ?? ''
    if (line !== '') return line.length > 32 ? `${line.slice(0, 32)}…` : line
  }
  return CHAT_UI.untitled
}
