import { DEFAULT_ENGINE, hasImageAttachment } from '@starhive/protocol'
import type { ChatStreamEvent } from '@starhive/protocol'

import { coalesceStreamEvents } from './chat/coalesce'
import { applyPrependHistory } from './chat/history'
import { applyMessageEvent, applySnapshotEvent, type ChatItemHelpers } from './chat/snapshot'
import {
  applyCompactionEvent,
  applyToolOutputEvent,
  resolveQuestionEvent,
  upsertDiffEvent,
  upsertQuestionEvent,
  upsertToolEvent,
} from './chat/tools'
import type {
  ChatAction,
  ChatApprovalRequest,
  ChatApprovalState,
  ChatInit,
  ChatItem,
  ChatNoticeCode,
  ChatNoticeItem,
  ChatState,
} from './chat/types'

export * from './chat/types'
export * from './chat/selectors'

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
  return upsertToolEvent(state, event, itemHelpers, receivedAt)
}

function applyToolOutput(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'tool_output' }>,
): ChatState {
  return applyToolOutputEvent(state, event)
}

function upsertDiff(state: ChatState, event: Extract<ChatStreamEvent, { type: 'file_diff' }>): ChatState {
  return upsertDiffEvent(state, event, itemHelpers)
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
      return applyCompactionEvent(state, event, itemHelpers)
    case 'question_req':
      return upsertQuestionEvent(state, event)
    case 'question_res':
      return resolveQuestionEvent(state, event, itemHelpers)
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
    case 'workspace_promoted': {
      const next = finalizeDrafts(state)
      const { id, next: nextItemId } = itemId(next, 'ws-promo')
      const resolvedItems = next.items.map(item =>
        item.kind === 'workspace_promotion_req' && item.status === 'pending'
          ? { ...item, status: 'promoted' as const, respondedAt: event.promotedAt }
          : item,
      )
      return {
        ...next,
        nextItemId,
        promotions: [],
        items: [
          ...resolvedItems,
          {
            kind: 'workspace_promoted',
            id,
            fromMode: event.fromMode,
            toMode: event.toMode,
            ...(event.previousIntent === undefined ? {} : { previousIntent: event.previousIntent }),
            taskIntent: event.taskIntent,
            cwd: event.cwd,
            ...(event.branch === undefined ? {} : { branch: event.branch }),
            ...(event.baseBranch === undefined ? {} : { baseBranch: event.baseBranch }),
            deliveryMode: event.deliveryMode,
            ...(event.effectiveDeliveryMode === undefined
              ? {}
              : { effectiveDeliveryMode: event.effectiveDeliveryMode }),
            ...(event.carriedUncommitted === undefined
              ? {}
              : { carriedUncommitted: event.carriedUncommitted }),
            promotedAt: event.promotedAt,
          },
        ],
      }
    }
    case 'workspace_promotion_req': {
      const next = finalizeDrafts(state)
      const existingPromos = (next.promotions ?? []).filter(p => p.requestId !== event.requestId)
      const existingIdx = next.items.findIndex(
        item => item.kind === 'workspace_promotion_req' && item.requestId === event.requestId,
      )
      const promoFields = {
        requestId: event.requestId,
        targetMode: event.targetMode,
        reason: event.reason,
        ...(event.baseRef === undefined ? {} : { baseRef: event.baseRef }),
        ...(event.branch === undefined ? {} : { branch: event.branch }),
        ...(event.suggestedMessage === undefined ? {} : { suggestedMessage: event.suggestedMessage }),
        requestedAt: event.requestedAt,
        status: 'pending' as const,
      }
      if (existingIdx >= 0) {
        const items = next.items.map((item, idx) =>
          idx === existingIdx && item.kind === 'workspace_promotion_req'
            ? { ...item, ...promoFields }
            : item,
        )
        return { ...next, promotions: [...existingPromos, event], items }
      }
      const { id, next: nextItemId } = itemId(next, 'ws-promo-req')
      return {
        ...next,
        nextItemId,
        promotions: [...existingPromos, event],
        items: [...next.items, { kind: 'workspace_promotion_req', id, ...promoFields }],
      }
    }
    case 'workspace_promotion_res': {
      const nextPromotions = (state.promotions ?? []).filter(p => p.requestId !== event.requestId)
      const nextStatus = event.action === 'reject' ? ('rejected' as const) : ('dismissed' as const)
      const items = state.items.map(item =>
        item.kind === 'workspace_promotion_req' && item.requestId === event.requestId
          ? {
              ...item,
              status: nextStatus,
              ...(event.note === undefined ? {} : { responseNote: event.note }),
              respondedAt: event.respondedAt,
            }
          : item,
      )
      return { ...state, promotions: nextPromotions, items }
    }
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
  engine: ChatInit['engine'] = DEFAULT_ENGINE,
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
    case 'prepend-history':
      return applyPrependHistory(state, action, {
        createState: createChatState,
        applyEventBody,
        finalizeDrafts,
      })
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
