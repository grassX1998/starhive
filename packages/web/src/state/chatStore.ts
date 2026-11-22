import { hasImageAttachment } from '@starhive/protocol'
import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatBlobRef,
  ChatEngine,
  ChatErrorKind,
  ChatMessageAction,
  ChatMode,
  ChatModelState,
  ChatQueueItem,
  ChatQuestionRequestEvent,
  ChatQuestionStatus,
  ChatRevertState,
  ChatSnapshotEventV3,
  ChatStreamEvent,
  ChatSummary,
  ChatTodoState,
  ChatToolDetail,
  ChatToolStatus,
  ChatTurnReason,
  ChatTurnState,
  ChatUsageState,
} from '@starhive/protocol'

import { CHAT_UI } from '../copy'

type ChatApprovalRequest = Extract<ChatStreamEvent, { type: 'approval_req' }>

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
  /** chat.v3：结果说明（如提案底稿变化时 host 写的「文件已变化」）。 */
  note?: string
}

/** chat.v3 问题请求：已回答/取消后仍保留摘要，便于消息流展示记录。 */
export type ChatQuestionState = {
  request: ChatQuestionRequestEvent
  status: 'pending' | ChatQuestionStatus
  summary?: string
}

export type ChatUserItem = {
  kind: 'user'
  id: string
  text: string
  at?: string
  attachments?: ChatAttachment[]
  /** chat.v3：本地发送时生成的 UUID；host 回显同一条消息时原样带回。 */
  clientMessageId?: string
  /** chat.v3 第三批：该条用户消息当前允许执行的锚点动作。 */
  actions?: ChatMessageAction[]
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
  /** chat.v3：同一思考块内的增量共用一个 blockId。 */
  blockId?: string
  /** chat.v3 reasoning_end.durationMs；没有事件时由前端估算。 */
  durationMs?: number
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
  /** chat.v3：工具类别（shell/edit/read/search/web/task 等）。 */
  toolKind?: string
  /** chat.v3：子代理 / 嵌套工具调用的父工具 id。 */
  parentId?: string
  childRef?: string
  /** chat.v3：按 kind 的有界结构。 */
  detail?: ChatToolDetail
  durationMs?: number
  /** chat.v3：完整输出 blob；点开后再分块拉取。 */
  outputRef?: ChatBlobRef
  /** tool_output 已应用到该字节位置；用于去重。 */
  outputCursor?: number
  /** chat.v3 tool_output 追加的实时输出；catalog 无 toolOutput 能力时不显示。 */
  streamOutput?: string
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

/** chat.v3：消息流里的上下文压缩分隔线。 */
export type ChatCompactionItem = {
  kind: 'compaction'
  id: string
  phase: 'started' | 'completed' | 'failed'
  trigger: 'auto' | 'manual'
  preTokens?: number
}

/** chat.v3：问题处理后的可展开记录（“你回答了 N 个问题”）。 */
export type ChatAnsweredItem = {
  kind: 'answered'
  id: string
  requestId: string
  status: ChatQuestionStatus
  summary?: string
  questions: { header?: string; question: string }[]
}

export type ChatItem =
  | ChatUserItem
  | ChatAssistantItem
  | ChatReasoningItem
  | ChatToolItem
  | ChatDiffItem
  | ChatNoticeItem
  | ChatCompactionItem
  | ChatAnsweredItem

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
  /** chat.v3 状态载荷（事件或快照全量替换）。 */
  todo?: ChatTodoState
  usage?: ChatUsageState
  model?: ChatModelState
  /** chat.v3：待回答的问题请求；回答后保留结果摘要。 */
  questions?: ChatQuestionState[]
  /** chat.v3：待发送队列；每次 queue 事件全量替换。 */
  queue?: ChatQueueItem[]
  /** chat.v3 第三批：OpenCode 暂存回退状态。 */
  revert?: ChatRevertState
  /** 服务端仍有更早事件可按 seq 向前分页加载（`chat.history` 的 `beforeSeq` 游标）。 */
  historyBeforeSeq?: number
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
  | { type: 'event'; seq: number; event: ChatStreamEvent }
  | { type: 'batch-events'; events: ReadonlyArray<{ seq: number; event: ChatStreamEvent }> }
  | {
      type: 'prepend-history'
      events: ReadonlyArray<{ seq: number; event: ChatStreamEvent }>
      hasMore: boolean
      nextBeforeSeq?: number
    }
  | { type: 'send'; text: string; attachments?: ChatAttachment[]; at?: string; clientMessageId?: string }
  | { type: 'local-notice'; tone: 'warn' | 'info' | 'error'; text: string }
  | { type: 'clear-error' }

const textEncoder = new TextEncoder()

function utf8Length(text: string): number {
  return textEncoder.encode(text).byteLength
}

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

function finalizeReasoningDrafts(state: ChatState): ChatState {
  let changed = false
  const items = state.items.map(item => {
    if (item.kind === 'reasoning' && item.draft) {
      changed = true
      return { ...item, draft: false }
    }
    return item
  })
  return changed ? { ...state, items } : state
}

function appendTextDelta(state: ChatState, text: string): ChatState {
  const base = finalizeReasoningDrafts(state)
  const last = base.items[base.items.length - 1]
  if (last !== undefined && last.kind === 'assistant' && last.draft) {
    const items = [...base.items]
    items[items.length - 1] = { ...last, text: last.text + text }
    return { ...base, items }
  }
  const { id, next } = itemId(base, 'assistant')
  return pushItem(base, { kind: 'assistant', id, text, draft: true }, next)
}

function appendReasoningDelta(
  state: ChatState,
  text: string,
  blockId?: string,
): ChatState {
  // v3 用 blockId 区分多个思考块；没有 blockId 时只追加到紧邻的思考草稿，不跨过工具卡或消息回写旧思考块。
  if (blockId === undefined) {
    const last = state.items[state.items.length - 1]
    if (last !== undefined && last.kind === 'reasoning' && last.draft) {
      const items = [...state.items]
      items[items.length - 1] = { ...last, text: last.text + text }
      return { ...state, items }
    }
    const { id, next } = itemId(state, 'reasoning')
    return pushItem(state, { kind: 'reasoning', id, text, draft: true }, next)
  }
  for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
    const item = state.items[cursor]
    if (item === undefined) continue
    if (item.kind === 'reasoning' && item.draft) {
      if (item.blockId !== blockId) break
      const items = [...state.items]
      items[cursor] = { ...item, text: item.text + text, blockId }
      return { ...state, items }
    }
    if (item.kind === 'reasoning' && item.blockId === blockId) break
  }
  const { id, next } = itemId(state, 'reasoning')
  return pushItem(
    state,
    { kind: 'reasoning', id, text, draft: true, blockId },
    next,
  )
}

function finalizeReasoning(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'reasoning_end' }>,
): ChatState {
  for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
    const item = state.items[cursor]
    if (item === undefined || item.kind !== 'reasoning') continue
    if (item.blockId !== event.blockId) continue
    const items = [...state.items]
    items[cursor] = { ...item, draft: false, durationMs: event.durationMs }
    return { ...state, items }
  }
  return state
}

function upsertTool(state: ChatState, event: Extract<ChatStreamEvent, { type: 'tool_call' }>): ChatState {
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
        ...(event.output === undefined ? {} : { output: event.output, outputCursor: undefined }),
        ...(event.kind === undefined ? {} : { toolKind: event.kind }),
        ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
        ...(event.childRef === undefined ? {} : { childRef: event.childRef }),
        ...(event.detail === undefined ? {} : { detail: event.detail }),
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        ...(event.outputRef === undefined ? {} : { outputRef: event.outputRef }),
      }
    }
    return { ...state, items }
  }
  // 新工具开始调用说明此前的思考阶段已结束，先收尾思考草稿，避免旧「正在思考…」一直转圈。
  const base = finalizeReasoningDrafts(state)
  const { id, next } = itemId(base, 'tool')
  const item: ChatToolItem = {
    kind: 'tool',
    id,
    toolId: event.id,
    name: event.name,
    status: event.status,
    summary: event.summary,
    ...(event.input === undefined ? {} : { input: event.input }),
    ...(event.output === undefined ? {} : { output: event.output }),
    ...(event.kind === undefined ? {} : { toolKind: event.kind }),
    ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
    ...(event.childRef === undefined ? {} : { childRef: event.childRef }),
    ...(event.detail === undefined ? {} : { detail: event.detail }),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    ...(event.outputRef === undefined ? {} : { outputRef: event.outputRef }),
  }
  return pushItem(base, item, next)
}

function applyToolOutput(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'tool_output' }>,
): ChatState {
  const index = state.items.findIndex(item => item.kind === 'tool' && item.toolId === event.id)
  if (index < 0) return state
  const previous = state.items[index]
  if (previous === undefined || previous.kind !== 'tool') return state
  // cursor 是字节偏移；已应用过的片段直接跳过（重复帧/重放）。
  const applied = previous.outputCursor ?? 0
  if (event.cursor < applied) return state
  const length = utf8Length(event.text)
  const items = [...state.items]
  items[index] = {
    ...previous,
    streamOutput: (previous.streamOutput ?? '') + event.text,
    outputCursor: event.cursor + length,
  }
  return { ...state, items }
}

function upsertDiff(state: ChatState, event: Extract<ChatStreamEvent, { type: 'file_diff' }>): ChatState {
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

/** 第一批只支持通用权限审批；edit/plan 需要专用卡片，不能落到通用审批条。 */
export function isGenericApprovalRequest(request: ChatApprovalRequest): boolean {
  return request.kind !== 'edit' && request.kind !== 'plan'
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
  event: Extract<ChatStreamEvent, { type: 'approval_res' }>,
): ChatState {
  const index = state.approvals.findIndex(entry => entry.request.requestId === event.requestId)
  if (index < 0) return state
  const approvals = [...state.approvals]
  approvals[index] = {
    ...approvals[index]!,
    status: event.status,
    ...(event.decision === undefined ? {} : { decision: event.decision }),
    by: event.by,
    ...(event.note === undefined ? {} : { note: event.note }),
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
  rawState: ChatState,
  event: Extract<ChatStreamEvent, { type: 'message' }>,
): ChatState {
  const state = finalizeReasoningDrafts(rawState)
  const message = event.message
  if (message.role === 'user') {
    let matchIndex = -1
    for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
      const item = state.items[cursor]
      if (item?.kind !== 'user') continue
      const sameId = message.id !== undefined && message.id !== '' && item.id === message.id
      const sameClientMsg =
        message.clientMessageId !== undefined && item.clientMessageId === message.clientMessageId
      if (sameId || sameClientMsg) {
        matchIndex = cursor
        break
      }
    }
    if (matchIndex < 0) {
      for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
        const item = state.items[cursor]
        if (item === undefined) continue
        if (
          item.kind === 'user' &&
          item.optimistic === true &&
          message.clientMessageId === undefined &&
          item.text === message.text
        ) {
          matchIndex = cursor
          break
        }
        if (item.kind === 'user' || item.kind === 'assistant') break
      }
    }
    if (matchIndex >= 0) {
      const item = state.items[matchIndex] as ChatUserItem
      const items = [...state.items]
      const updated: ChatUserItem = {
        ...item,
        id: message.id || item.id,
        at: message.at,
        optimistic: false,
        ...(message.clientMessageId === undefined
          ? {}
          : { clientMessageId: message.clientMessageId }),
        ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
      }
      if (message.actions !== undefined) {
        updated.actions = message.actions
      } else {
        delete updated.actions
      }
      items[matchIndex] = updated
      return { ...state, items }
    }
    const { id, next } = itemId(state, 'user')
    const item: ChatUserItem = {
      kind: 'user',
      id: message.id || id,
      text: message.text,
      at: message.at,
      ...(message.clientMessageId === undefined ? {} : { clientMessageId: message.clientMessageId }),
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
      ...(message.actions === undefined ? {} : { actions: message.actions }),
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
  event: Extract<ChatStreamEvent, { type: 'snapshot' }>,
): ChatState {
  let nextItemId = 1
  const items: ChatItem[] = []
  for (const message of event.messages) {
    const attachments =
      message.attachments === undefined ? {} : { attachments: message.attachments }
    if (message.role === 'user') {
      items.push({
        kind: 'user',
        id: message.id || `user-${nextItemId}`,
        text: message.text,
        at: message.at,
        ...(message.clientMessageId === undefined ? {} : { clientMessageId: message.clientMessageId }),
        ...(message.actions === undefined ? {} : { actions: message.actions }),
        ...attachments,
      })
    } else {
      items.push({
        kind: 'assistant',
        id: message.id || `assistant-${nextItemId}`,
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

  // v3 快照携带 todo/usage/model/queue/questions/revert；v2 快照没有这些字段，按全量状态清空。
  const v3 = event as typeof event &
    Partial<Pick<ChatSnapshotEventV3, 'todo' | 'usage' | 'model' | 'questions' | 'queue' | 'revert'>>
  // 已回答记录是本地摘要，快照不携带；重连时保留在消息流里。
  for (const item of state.items) {
    if (item.kind !== 'answered') continue
    items.push({ ...item, id: `answered-${nextItemId}` })
    nextItemId += 1
  }
  // 尾部渐进回放边界快照：baseSeq > 0、messages 为空且未截断，说明更早历史留在磁盘日志里，
  // 可经 chat.history(beforeSeq = baseSeq + 1) 向上按页补拉。
  const historyBeforeSeq =
    event.messages.length === 0 && event.baseSeq > 0 && !event.truncated
      ? event.baseSeq + 1
      : undefined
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
    todo: v3.todo,
    usage: v3.usage,
    model: v3.model,
    queue: v3.queue?.items,
    questions: v3.questions?.map(request => ({ request, status: 'pending' })),
    revert: v3.revert,
    historyBeforeSeq,
  }
  if (event.truncated) next = appendNotice(next, 'info', CHAT_UI.historyTruncated)
  if (event.draft?.truncated === true) next = appendNotice(next, 'warn', CHAT_UI.draftTruncated)
  return next
}

function clearPriorUserActions(items: readonly ChatItem[]): ChatItem[] {
  return items.map(item => {
    if (item.kind === 'user' && item.actions !== undefined) {
      const { actions: _removed, ...rest } = item
      return rest
    }
    return item
  })
}

function applyCompaction(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'compaction' }>,
): ChatState {
  if (event.phase === 'started') {
    const { id, next } = itemId(state, 'compaction')
    return pushItem(
      state,
      {
        kind: 'compaction',
        id,
        phase: event.phase,
        trigger: event.trigger,
        ...(event.preTokens === undefined ? {} : { preTokens: event.preTokens }),
      },
      next,
    )
  }
  const baseItems =
    event.phase === 'completed' ? clearPriorUserActions(state.items) : [...state.items]
  const index = baseItems.length - 1
  const last = baseItems[index]
  if (last !== undefined && last.kind === 'compaction' && last.phase === 'started') {
    baseItems[index] = {
      ...last,
      phase: event.phase,
      trigger: event.trigger,
      ...(event.preTokens === undefined ? {} : { preTokens: event.preTokens }),
    }
    return { ...state, items: baseItems }
  }
  const { id, next } = itemId(state, 'compaction')
  return {
    ...state,
    nextItemId: next,
    items: [
      ...baseItems,
      {
        kind: 'compaction',
        id,
        phase: event.phase,
        trigger: event.trigger,
        ...(event.preTokens === undefined ? {} : { preTokens: event.preTokens }),
      },
    ],
  }
}

function upsertQuestion(
  state: ChatState,
  request: ChatQuestionRequestEvent,
): ChatState {
  const questions = [...(state.questions ?? [])]
  const index = questions.findIndex(entry => entry.request.requestId === request.requestId)
  const entry: ChatQuestionState = { request, status: 'pending' }
  if (index >= 0) questions[index] = entry
  else questions.push(entry)
  return { ...state, questions }
}

function resolveQuestion(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'question_res' }>,
): ChatState {
  const questions = [...(state.questions ?? [])]
  const index = questions.findIndex(entry => entry.request.requestId === event.requestId)
  if (index < 0) {
    // 回放时若 question_req 已被快照裁剪，仍根据 question_res 恢复一条已答摘要记录。
    if (state.items.some(item => item.kind === 'answered' && item.requestId === event.requestId)) {
      return state
    }
    const { id, next } = itemId(state, 'answered')
    const fallbackRecord: ChatAnsweredItem = {
      kind: 'answered',
      id,
      requestId: event.requestId,
      status: event.status,
      ...(event.summary === undefined ? {} : { summary: event.summary }),
      questions: [],
    }
    return {
      ...state,
      nextItemId: next,
      items: [...state.items, fallbackRecord],
    }
  }
  const current = questions[index]!
  questions[index] = {
    ...current,
    status: event.status,
    ...(event.summary === undefined ? {} : { summary: event.summary }),
  }
  const { id, next } = itemId(state, 'answered')
  const record: ChatAnsweredItem = {
    kind: 'answered',
    id,
    requestId: event.requestId,
    status: event.status,
    ...(event.summary === undefined ? {} : { summary: event.summary }),
    questions: current.request.questions.map(question => ({
      ...(question.header === undefined ? {} : { header: question.header }),
      question: question.question,
    })),
  }
  return {
    ...state,
    questions,
    nextItemId: next,
    items: [...state.items, record],
  }
}

function applyEventBody(state: ChatState, event: ChatStreamEvent): ChatState {
  switch (event.type) {
    case 'text_delta':
      return appendTextDelta(state, event.text)
    case 'reasoning_delta':
      return appendReasoningDelta(state, event.text, event.blockId)
    case 'reasoning_end':
      return finalizeReasoning(state, event)
    case 'tool_call':
      return upsertTool(state, event)
    case 'file_diff':
      return upsertDiff(state, event)
    case 'approval_req':
      return isGenericApprovalRequest(event) || event.kind === 'edit' || event.kind === 'plan'
        ? upsertApproval(state, event)
        : appendNotice(state, 'warn', CHAT_UI.unsupportedInteraction)
    case 'approval_res': {
      const resolved = resolveApproval(state, event)
      if (
        resolved !== state &&
        event.status === 'expired' &&
        event.note !== undefined &&
        event.note.includes('文件已变化')
      ) {
        return appendNotice(resolved, 'warn', CHAT_UI.proposalFileChanged)
      }
      return resolved
    }
    case 'tool_output':
      return applyToolOutput(state, event)
    case 'todo':
      return { ...state, todo: { items: event.items } }
    case 'usage': {
      const prev = state.usage
      const nextContext =
        event.context === undefined
          ? prev?.context
          : event.context.usedTokens === 0 && prev?.context !== undefined && prev.context.usedTokens > 0
            ? prev.context
            : event.context
      return {
        ...state,
        usage: {
          ...(prev ?? {}),
          ...(event.turn === undefined ? {} : { turn: event.turn }),
          ...(nextContext === undefined ? {} : { context: nextContext }),
          ...(event.costUsd === undefined ? {} : { costUsd: event.costUsd }),
          ...(event.model === undefined ? {} : { model: event.model }),
        },
      }
    }
    case 'model_changed':
      return {
        ...state,
        model: {
          model: event.model,
          ...(event.variant === undefined ? {} : { variant: event.variant }),
          ...(event.effort === undefined ? {} : { effort: event.effort }),
          ...(event.thinking === undefined ? {} : { thinking: event.thinking }),
        },
      }
    case 'notice':
      return appendNotice(state, event.level, event.message)
    case 'compaction':
      return applyCompaction(state, event)
    case 'question_req':
      return upsertQuestion(state, event)
    case 'question_res':
      return resolveQuestion(state, event)
    case 'queue':
      return { ...state, queue: event.items }
    case 'catalog_changed':
      return state
    case 'revert_state':
      return {
        ...state,
        revert: {
          staged: event.staged,
          version: event.version,
          ...(event.messageId === undefined ? {} : { messageId: event.messageId }),
          ...(event.files === undefined ? {} : { files: event.files }),
        },
      }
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

function applySingleSequencedEvent(
  state: ChatState,
  seq: number,
  event: ChatStreamEvent,
): ChatState {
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
      return applySingleSequencedEvent(state, action.seq, action.event)
    }
    case 'batch-events': {
      let current = state
      const events = action.events
      for (let i = 0; i < events.length; i += 1) {
        const entry = events[i]
        if (entry === undefined) continue
        // 批量回放时先合并连续的 text_delta / 同 blockId reasoning_delta，避免大量逐字数组拷贝。
        if (entry.event.type === 'text_delta' && entry.seq > current.lastSeq) {
          let text = entry.event.text
          let endSeq = entry.seq
          while (i + 1 < events.length) {
            const next = events[i + 1]
            if (next === undefined || next.event.type !== 'text_delta' || next.seq <= endSeq) break
            text += next.event.text
            endSeq = next.seq
            i += 1
          }
          current = applySingleSequencedEvent(current, endSeq, { type: 'text_delta', text })
          continue
        }
        if (entry.event.type === 'reasoning_delta' && entry.seq > current.lastSeq) {
          let text = entry.event.text
          let endSeq = entry.seq
          const blockId = entry.event.blockId
          while (i + 1 < events.length) {
            const next = events[i + 1]
            if (
              next === undefined ||
              next.event.type !== 'reasoning_delta' ||
              next.event.blockId !== blockId ||
              next.seq <= endSeq
            ) {
              break
            }
            text += next.event.text
            endSeq = next.seq
            i += 1
          }
          current = applySingleSequencedEvent(current, endSeq, {
            type: 'reasoning_delta',
            text,
            ...(blockId === undefined ? {} : { blockId }),
          })
          continue
        }
        current = applySingleSequencedEvent(current, entry.seq, entry.event)
      }
      return current
    }
    case 'prepend-history': {
      const nextBefore = action.hasMore ? action.nextBeforeSeq : undefined
      if (action.events.length === 0) {
        return { ...state, historyBeforeSeq: nextBefore }
      }
      let pageState = createChatState({
        deviceId: state.deviceId,
        chatId: state.chatId,
        engine: state.engine,
        mode: state.mode,
      })
      for (let i = 0; i < action.events.length; i += 1) {
        const entry = action.events[i]
        if (entry === undefined) continue
        if (entry.event.type === 'text_delta') {
          let text = entry.event.text
          while (i + 1 < action.events.length && action.events[i + 1]?.event.type === 'text_delta') {
            text += (action.events[i + 1]!.event as Extract<ChatStreamEvent, { type: 'text_delta' }>).text
            i += 1
          }
          pageState = applyEventBody(pageState, { type: 'text_delta', text })
          continue
        }
        if (entry.event.type === 'reasoning_delta') {
          let text = entry.event.text
          const blockId = entry.event.blockId
          while (
            i + 1 < action.events.length &&
            action.events[i + 1]?.event.type === 'reasoning_delta' &&
            (action.events[i + 1]!.event as Extract<ChatStreamEvent, { type: 'reasoning_delta' }>).blockId ===
              blockId
          ) {
            text += (action.events[i + 1]!.event as Extract<ChatStreamEvent, { type: 'reasoning_delta' }>).text
            i += 1
          }
          pageState = applyEventBody(pageState, {
            type: 'reasoning_delta',
            text,
            ...(blockId === undefined ? {} : { blockId }),
          })
          continue
        }
        pageState = applyEventBody(pageState, entry.event)
      }
      pageState = finalizeDrafts(pageState)
      const prefix = `hist-${action.events[0]?.seq ?? 0}-`
      const existingIds = new Set(state.items.map(item => item.id))
      const olderItems = pageState.items.map((item, idx) => {
        const candidate = `${prefix}${item.id}`
        return existingIds.has(candidate) ? { ...item, id: `${prefix}${idx}-${item.id}` } : { ...item, id: candidate }
      })
      return {
        ...state,
        items: [...olderItems, ...state.items],
        historyBeforeSeq: nextBefore,
      }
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
          ...(action.clientMessageId === undefined ? {} : { clientMessageId: action.clientMessageId }),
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

/** 待回答的问题请求（按收到顺序）。 */
export function pendingQuestions(state: ChatState): ChatQuestionState[] {
  return (state.questions ?? []).filter(entry => entry.status === 'pending')
}

/** 待审阅的单次提案（approval_req.kind === 'edit'）。 */
export function pendingProposals(state: ChatState): ChatApprovalState[] {
  return pendingApprovals(state).filter(entry => entry.request.kind === 'edit')
}

/** 最近一条已失效的提案：底稿变化时提示「文件已变化」。 */
export function recentlyExpiredProposal(state: ChatState): ChatApprovalState | undefined {
  const entry = recentlyExpiredApproval(state)
  return entry !== undefined && entry.request.kind === 'edit' ? entry : undefined
}

/** 待审阅的计划请求（approval_req.kind === 'plan'）。 */
export function pendingPlans(state: ChatState): ChatApprovalState[] {
  return pendingApprovals(state).filter(entry => entry.request.kind === 'plan')
}

/** 最近一条已失效的计划审阅。 */
export function recentlyExpiredPlan(state: ChatState): ChatApprovalState | undefined {
  const entry = recentlyExpiredApproval(state)
  return entry !== undefined && entry.request.kind === 'plan' ? entry : undefined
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
