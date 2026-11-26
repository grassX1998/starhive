import { hasImageAttachment } from '@starhive/protocol'
import type {
  ChatApprovalDecision,
  ChatQuestionRequestEvent,
  ChatStreamEvent,
} from '@starhive/protocol'

import { coalesceStreamEvents } from './chat/coalesce'
import { applyMessageEvent, applySnapshotEvent, type ChatItemHelpers } from './chat/snapshot'
import type {
  ChatAction,
  ChatAnsweredItem,
  ChatApprovalRequest,
  ChatApprovalState,
  ChatCompactionItem,
  ChatDiffItem,
  ChatInit,
  ChatItem,
  ChatNoticeCode,
  ChatNoticeItem,
  ChatQuestionState,
  ChatState,
  ChatToolItem,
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
  code?: ChatNoticeCode,
): ChatState {
  const last = state.items[state.items.length - 1]
  if (
    last !== undefined &&
    last.kind === 'notice' &&
    last.tone === tone &&
    last.code === code &&
    last.text === text
  ) {
    return state
  }
  const { id, next } = itemId(state, 'notice')
  return {
    ...state,
    nextItemId: next,
    items: [
      ...state.items,
      { kind: 'notice', id, tone, text, ...(code === undefined ? {} : { code }) },
    ],
  }
}

function appendCodedNotice(
  state: ChatState,
  tone: ChatNoticeItem['tone'],
  code: ChatNoticeCode,
): ChatState {
  return appendNotice(state, tone, '', code)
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

function appendTextDelta(state: ChatState, text: string, at?: string): ChatState {
  const base = finalizeReasoningDrafts(state)
  const last = base.items[base.items.length - 1]
  if (last !== undefined && last.kind === 'assistant' && last.draft) {
    const items = [...base.items]
    items[items.length - 1] = {
      ...last,
      text: last.text + text,
      ...(at === undefined ? {} : { at }),
    }
    return { ...base, items }
  }
  const { id, next } = itemId(base, 'assistant')
  return pushItem(
    base,
    {
      kind: 'assistant',
      id,
      text,
      ...(at === undefined ? {} : { at }),
      draft: true,
    },
    next,
  )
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

function startReasoning(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'reasoning_start' }>,
): ChatState {
  if (event.blockId !== undefined) {
    for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
      const item = state.items[cursor]
      if (item === undefined || item.kind !== 'reasoning') continue
      if (item.blockId === event.blockId && item.draft) return state
      if (item.draft) break
    }
  } else {
    const last = state.items[state.items.length - 1]
    if (last !== undefined && last.kind === 'reasoning' && last.draft) return state
  }
  const { id, next } = itemId(state, 'reasoning')
  return pushItem(
    state,
    {
      kind: 'reasoning',
      id,
      text: '',
      draft: true,
      ...(event.blockId === undefined ? {} : { blockId: event.blockId }),
    },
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
    items[cursor] = {
      ...item,
      draft: false,
      durationMs: event.durationMs,
      ...(event.textRef === undefined ? {} : { textRef: event.textRef }),
    }
    return { ...state, items }
  }
  if (event.textRef === undefined) return state
  const { id, next } = itemId(state, 'reasoning')
  return pushItem(
    state,
    {
      kind: 'reasoning',
      id,
      text: '',
      draft: false,
      ...(event.blockId === undefined ? {} : { blockId: event.blockId }),
      durationMs: event.durationMs,
      textRef: event.textRef,
    },
    next,
  )
}

function upsertTool(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'tool_call' }>,
  receivedAt?: string,
): ChatState {
  const isActive = event.status === 'started' || event.status === 'running'
  const parsedReceived = receivedAt !== undefined ? Date.parse(receivedAt) : Number.NaN
  const nowMs = Number.isNaN(parsedReceived) ? Date.now() : parsedReceived
  const index = state.items.findIndex(item => item.kind === 'tool' && item.toolId === event.id)
  if (index >= 0) {
    const items = [...state.items]
    const previous = items[index]
    if (previous !== undefined && previous.kind === 'tool') {
      const wasActive = previous.status === 'started' || previous.status === 'running'
      const nextStartedAt = isActive
        ? event.durationMs !== undefined
          ? Math.max(0, nowMs - event.durationMs)
          : wasActive
            ? (previous.startedAt ?? nowMs)
            : nowMs
        : previous.startedAt
      const updated: ChatToolItem = {
        ...previous,
        name: event.name,
        status: event.status,
        summary: event.summary,
        ...(event.input === undefined ? {} : { input: event.input }),
        ...(event.inputRef === undefined ? {} : { inputRef: event.inputRef }),
        ...(event.output === undefined ? {} : { output: event.output, outputCursor: undefined }),
        ...(event.kind === undefined ? {} : { toolKind: event.kind }),
        ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
        ...(event.childRef === undefined ? {} : { childRef: event.childRef }),
        ...(event.detail === undefined ? {} : { detail: event.detail }),
        ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
        ...(event.outputRef === undefined ? {} : { outputRef: event.outputRef }),
        ...(nextStartedAt === undefined ? {} : { startedAt: nextStartedAt }),
      }
      // 二次唤醒（如 task_revive）从终态回到 running 时清理旧轮输出，避免误显示上轮结果。
      if (isActive && !wasActive && event.output === undefined) {
        delete updated.output
        delete updated.outputRef
      }
      items[index] = updated
    }
    return { ...state, items }
  }
  // 新工具开始调用说明此前的思考阶段已结束，先收尾思考草稿，避免旧「正在思考…」一直转圈。
  const base = finalizeReasoningDrafts(state)
  const { id, next } = itemId(base, 'tool')
  const startedAt = isActive
    ? event.durationMs !== undefined
      ? Math.max(0, nowMs - event.durationMs)
      : nowMs
    : undefined
  const item: ChatToolItem = {
    kind: 'tool',
    id,
    toolId: event.id,
    name: event.name,
    status: event.status,
    summary: event.summary,
    ...(event.input === undefined ? {} : { input: event.input }),
    ...(event.inputRef === undefined ? {} : { inputRef: event.inputRef }),
    ...(event.output === undefined ? {} : { output: event.output }),
    ...(event.kind === undefined ? {} : { toolKind: event.kind }),
    ...(event.parentId === undefined ? {} : { parentId: event.parentId }),
    ...(event.childRef === undefined ? {} : { childRef: event.childRef }),
    ...(event.detail === undefined ? {} : { detail: event.detail }),
    ...(event.durationMs === undefined ? {} : { durationMs: event.durationMs }),
    ...(event.outputRef === undefined ? {} : { outputRef: event.outputRef }),
    ...(startedAt === undefined ? {} : { startedAt }),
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
      const updated: ChatDiffItem = {
        ...previous,
        added: event.added,
        removed: event.removed,
        ...(event.patch === undefined ? {} : { patch: event.patch }),
        ...(event.patchRef === undefined ? {} : { patchRef: event.patchRef }),
      }
      if (event.patchRef !== undefined && event.patch === undefined) {
        delete updated.patch
      } else if (event.patch !== undefined && event.patchRef === undefined) {
        delete updated.patchRef
      }
      items[index] = updated
    }
    return { ...state, items }
  }
  const { id, next } = itemId(state, 'diff')
  return pushItem(
    state,
    {
      kind: 'diff',
      id,
      path: event.path,
      added: event.added,
      removed: event.removed,
      ...(event.patch === undefined ? {} : { patch: event.patch }),
      ...(event.patchRef === undefined ? {} : { patchRef: event.patchRef }),
    },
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

const itemHelpers: ChatItemHelpers = {
  itemId,
  pushItem,
  finalizeReasoningDrafts,
  appendCodedNotice,
}

function applyMessage(
  rawState: ChatState,
  event: Extract<ChatStreamEvent, { type: 'message' }>,
): ChatState {
  return applyMessageEvent(rawState, event, itemHelpers)
}

function applySnapshot(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'snapshot' }>,
): ChatState {
  return applySnapshotEvent(state, event, itemHelpers)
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

function applyEventBody(state: ChatState, event: ChatStreamEvent, receivedAt?: string): ChatState {
  switch (event.type) {
    case 'text_delta':
      return appendTextDelta(state, event.text, receivedAt)
    case 'reasoning_start':
      return startReasoning(state, event)
    case 'reasoning_delta':
      return appendReasoningDelta(state, event.text, event.blockId)
    case 'reasoning_end':
      return finalizeReasoning(state, event)
    case 'tool_call':
      return upsertTool(state, event, receivedAt)
    case 'file_diff':
      return upsertDiff(state, event)
    case 'approval_req':
      return isGenericApprovalRequest(event) || event.kind === 'edit' || event.kind === 'plan'
        ? upsertApproval(state, event)
        : appendCodedNotice(state, 'warn', 'unsupportedInteraction')
    case 'approval_res': {
      const resolved = resolveApproval(state, event)
      if (
        resolved !== state &&
        event.status === 'expired' &&
        event.note !== undefined &&
        event.note.includes('文件已变化')
      ) {
        return appendCodedNotice(resolved, 'warn', 'proposalFileChanged')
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
    case 'plan_state': {
      const { type: _type, ...plan } = event
      return { ...state, plan }
    }
    case 'turn_state': {
      const next = finalizeDrafts({
        ...state,
        turnState: event.state,
        ...(event.state === 'running' ? { error: undefined } : {}),
        ...(event.reason === undefined ? { turnReason: undefined } : { turnReason: event.reason }),
      })
      if (event.reason === 'rejected') {
        return appendCodedNotice(next, 'warn', 'turnRejected')
      }
      if (event.reason === 'user_interrupt') {
        return appendCodedNotice(next, 'info', 'turnInterrupted')
      }
      return next
    }
    case 'mode_changed':
      return { ...state, mode: event.mode }
    case 'gap':
      if (event.reason === 'unsupported_event') {
        // 未来版本的事件：只提示一次，不进入「正在重新整理」告警态（seq 仍然连续）。
        const alreadyShown = state.items.some(
          item => item.kind === 'notice' && item.code === 'unsupportedEvent',
        )
        return alreadyShown ? state : appendCodedNotice(state, 'info', 'unsupportedEvent')
      }
      return appendCodedNotice({ ...state, gap: true }, 'warn', 'eventGap')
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
  receivedAt?: string,
): ChatState {
  if (event.type === 'snapshot') {
    // 快照压缩了 seq ≤ baseSeq 的历史；不比当前进度新的快照直接丢弃。
    if (event.baseSeq <= state.lastSeq) return state
    const next = applySnapshot(state, event)
    return { ...next, lastSeq: Math.max(state.lastSeq, seq, event.baseSeq) }
  }
  if (seq <= state.lastSeq) return state
  const next = applyEventBody(state, event, receivedAt)
  return { ...next, lastSeq: seq }
}

/** 将一段按时间正序排列的协议事件流折叠为可渲染的 ChatItem[]（供只读子会话复用主对话渲染逻辑）。 */
export function foldChatStreamEvents(
  events: readonly ChatStreamEvent[],
  engine: ChatInit['engine'] = 'claude',
): ChatItem[] {
  let state = createChatState({
    deviceId: '',
    chatId: '',
    engine,
  })
  const sequenced = events.map((event, index) => ({ seq: index + 1, event }))
  for (const entry of coalesceStreamEvents(sequenced)) {
    state = applyEventBody(state, entry.event)
  }
  return finalizeDrafts(state).items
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
      const receivedAt = action.at ?? new Date().toISOString()
      return applySingleSequencedEvent(state, action.seq, action.event, receivedAt)
    }
    case 'batch-events': {
      let current = state
      for (const entry of coalesceStreamEvents(action.events, current.lastSeq)) {
        current = applySingleSequencedEvent(current, entry.seq, entry.event)
      }
      const last = current.items[current.items.length - 1]
      if (
        last !== undefined &&
        last.kind === 'assistant' &&
        last.draft &&
        last.at === undefined &&
        current.summary?.updatedAt !== undefined
      ) {
        const items = [...current.items]
        items[items.length - 1] = { ...last, at: current.summary.updatedAt }
        return { ...current, items }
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
      const existingToolIndex = new Map<string, number>()
      state.items.forEach((item, idx) => {
        if (item.kind === 'tool') existingToolIndex.set(item.toolId, idx)
      })
      let currentItems = state.items
      const olderItems: ChatItem[] = []
      pageState.items.forEach((item, idx) => {
        if (item.kind === 'tool') {
          const matchIdx = existingToolIndex.get(item.toolId)
          if (matchIdx !== undefined) {
            // 同一 toolId 已在较新页中出现（如跨页运行中子代理或已完成工具）：仅补齐缺失静态字段，不前置旧状态副本。
            const newer = currentItems[matchIdx] as ChatToolItem
            const merged: ChatToolItem = {
              ...newer,
              ...(newer.input === undefined && item.input !== undefined ? { input: item.input } : {}),
              ...(newer.inputRef === undefined && item.inputRef !== undefined
                ? { inputRef: item.inputRef }
                : {}),
              ...(newer.toolKind === undefined && item.toolKind !== undefined
                ? { toolKind: item.toolKind }
                : {}),
              ...(newer.parentId === undefined && item.parentId !== undefined
                ? { parentId: item.parentId }
                : {}),
              ...(newer.childRef === undefined && item.childRef !== undefined
                ? { childRef: item.childRef }
                : {}),
              ...(newer.detail === undefined && item.detail !== undefined
                ? { detail: item.detail }
                : {}),
            }
            if (currentItems === state.items) currentItems = [...state.items]
            currentItems[matchIdx] = merged
            return
          }
        }
        const candidate = `${prefix}${item.id}`
        olderItems.push(
          existingIds.has(candidate)
            ? { ...item, id: `${prefix}${idx}-${item.id}` }
            : { ...item, id: candidate },
        )
      })
      return {
        ...state,
        items: [...olderItems, ...currentItems],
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
    case 'rollback-send': {
      let index = -1
      for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
        const item = state.items[cursor]
        if (item === undefined || item.kind !== 'user' || item.optimistic !== true) continue
        if (action.clientMessageId !== undefined) {
          if (item.clientMessageId === action.clientMessageId) {
            index = cursor
            break
          }
        } else if (action.text === undefined || item.text === action.text) {
          index = cursor
          break
        }
      }
      if (index < 0) return state
      const items = [...state.items]
      items.splice(index, 1)
      return { ...state, items }
    }
    case 'local-notice':
      return appendNotice(state, action.tone, action.text)
    case 'clear-error':
      return state.error === undefined ? state : { ...state, error: undefined }
  }
}
