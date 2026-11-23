import { hasImageAttachment } from '@starhive/protocol'
import type {
  ChatApprovalDecision,
  ChatQuestionRequestEvent,
  ChatSnapshotEventV3,
  ChatStreamEvent,
} from '@starhive/protocol'

import { CHAT_UI } from '../copy'
import { coalesceStreamEvents } from './chat/coalesce'
import type {
  ChatAction,
  ChatAnsweredItem,
  ChatApprovalRequest,
  ChatApprovalState,
  ChatCompactionItem,
  ChatInit,
  ChatItem,
  ChatNoticeItem,
  ChatQuestionState,
  ChatState,
  ChatToolItem,
  ChatUserItem,
} from './chat/types'

export * from './chat/types'
export * from './chat/selectors'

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
      for (const entry of coalesceStreamEvents(action.events, current.lastSeq)) {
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
      for (const entry of coalesceStreamEvents(action.events)) {
        pageState = applyEventBody(pageState, entry.event)
      }
      pageState = finalizeDrafts(pageState)
      const prefix = `hist-${action.events[0]?.seq ?? 0}-`
      const existingIds = new Set(state.items.map(item => item.id))
      const olderItems = pageState.items.map((item, idx) => {
        const candidate = `${prefix}${item.id}`
        return existingIds.has(candidate)
          ? { ...item, id: `${prefix}${idx}-${item.id}` }
          : { ...item, id: candidate }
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
