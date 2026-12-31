import type { ChatSnapshotEventV3, ChatStreamEvent } from '@starhive/protocol'

import type { ChatItem, ChatNoticeCode, ChatNoticeItem, ChatState, ChatUserItem } from './types'

export interface ChatItemHelpers {
  itemId(state: ChatState, prefix: string): { id: string; next: number }
  pushItem(state: ChatState, item: ChatItem, next: number): ChatState
  finalizeReasoningDrafts(state: ChatState): ChatState
  appendCodedNotice(state: ChatState, tone: ChatNoticeItem['tone'], code: ChatNoticeCode): ChatState
}

export function applyMessageEvent(
  rawState: ChatState,
  event: Extract<ChatStreamEvent, { type: 'message' }>,
  helpers: ChatItemHelpers,
): ChatState {
  const state = helpers.finalizeReasoningDrafts(rawState)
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
    const { id, next } = helpers.itemId(state, 'user')
    const item: ChatUserItem = {
      kind: 'user',
      id: message.id || id,
      text: message.text,
      at: message.at,
      ...(message.clientMessageId === undefined ? {} : { clientMessageId: message.clientMessageId }),
      ...(message.attachments === undefined ? {} : { attachments: message.attachments }),
      ...(message.actions === undefined ? {} : { actions: message.actions }),
    }
    return helpers.pushItem(state, item, next)
  }

  // assistant message 是本轮最终全文：替换之前累积的 text_delta 草稿。
  const emptyAssistant = message.text.trim() === ''
  for (let cursor = state.items.length - 1; cursor >= 0; cursor -= 1) {
    const item = state.items[cursor]
    if (item === undefined) continue
    if (item.kind === 'assistant' && item.draft) {
      const items = [...state.items]
      if (emptyAssistant && item.text.trim() === '') {
        items.splice(cursor, 1)
      } else {
        items[cursor] = {
          ...item,
          text: emptyAssistant ? item.text : message.text,
          at: message.at,
          draft: false,
        }
      }
      return { ...state, items }
    }
    if (item.kind === 'user') break
  }
  if (emptyAssistant) return state
  const { id, next } = helpers.itemId(state, 'assistant')
  return helpers.pushItem(
    state,
    { kind: 'assistant', id, text: message.text, at: message.at, draft: false },
    next,
  )
}

export function applySnapshotEvent(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'snapshot' }>,
  helpers: ChatItemHelpers,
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
    } else if (message.text.trim() !== '') {
      items.push({
        kind: 'assistant',
        id: message.id || `assistant-${nextItemId}`,
        text: message.text,
        at: message.at,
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
      ...(state.summary?.updatedAt === undefined ? {} : { at: state.summary.updatedAt }),
      draft: true,
    })
    nextItemId += 1
  }

  // v3 快照携带 todo/usage/model/queue/questions/promotions/revert/plan/runningTools；v2 快照没有这些字段，按全量状态清空。
  const v3 = event as typeof event &
    Partial<
      Pick<
        ChatSnapshotEventV3,
        | 'todo'
        | 'usage'
        | 'model'
        | 'questions'
        | 'promotions'
        | 'queue'
        | 'revert'
        | 'plan'
        | 'runningTools'
      >
    >
  const nowMs = Date.now()
  for (const tool of v3.runningTools ?? []) {
    if (tool.status !== 'started' && tool.status !== 'running') continue
    const startedAt =
      tool.durationMs !== undefined ? Math.max(0, nowMs - tool.durationMs) : nowMs
    items.push({
      kind: 'tool',
      id: `tool-${nextItemId}`,
      toolId: tool.id,
      name: tool.name,
      status: tool.status,
      summary: tool.summary,
      ...(tool.input === undefined ? {} : { input: tool.input }),
      ...(tool.inputRef === undefined ? {} : { inputRef: tool.inputRef }),
      ...(tool.output === undefined ? {} : { output: tool.output }),
      ...(tool.kind === undefined ? {} : { toolKind: tool.kind }),
      ...(tool.parentId === undefined ? {} : { parentId: tool.parentId }),
      ...(tool.childRef === undefined ? {} : { childRef: tool.childRef }),
      ...(tool.detail === undefined ? {} : { detail: tool.detail }),
      ...(tool.durationMs === undefined ? {} : { durationMs: tool.durationMs }),
      ...(tool.outputRef === undefined ? {} : { outputRef: tool.outputRef }),
      startedAt,
    })
    nextItemId += 1
  }
  // 已回答记录是本地摘要，快照不携带；重连时保留在消息流里。
  for (const item of state.items) {
    if (item.kind !== 'answered') continue
    items.push({ ...item, id: `answered-${nextItemId}` })
    nextItemId += 1
  }
  for (const promo of v3.promotions ?? []) {
    items.push({
      kind: 'workspace_promotion_req',
      id: `ws-promo-req-${nextItemId}`,
      requestId: promo.requestId,
      targetMode: promo.targetMode,
      reason: promo.reason,
      ...(promo.baseRef === undefined ? {} : { baseRef: promo.baseRef }),
      ...(promo.branch === undefined ? {} : { branch: promo.branch }),
      ...(promo.suggestedMessage === undefined ? {} : { suggestedMessage: promo.suggestedMessage }),
      requestedAt: promo.requestedAt,
      status: 'pending',
    })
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
    promotions: v3.promotions,
    revert: v3.revert,
    plan: v3.plan,
    historyBeforeSeq,
  }
  if (event.truncated) next = helpers.appendCodedNotice(next, 'info', 'historyTruncated')
  if (event.draft?.truncated === true) next = helpers.appendCodedNotice(next, 'warn', 'draftTruncated')
  return next
}
