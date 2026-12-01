import type { ChatStreamEvent } from '@starhive/protocol'

import { coalesceStreamEvents } from './coalesce'
import type { ChatAction, ChatInit, ChatItem, ChatState, ChatToolItem } from './types'

type PrependHistoryAction = Extract<ChatAction, { type: 'prepend-history' }>

export interface ChatHistoryFoldDeps {
  createState: (init: ChatInit) => ChatState
  applyEventBody: (state: ChatState, event: ChatStreamEvent, receivedAt?: string) => ChatState
  finalizeDrafts: (state: ChatState) => ChatState
}

/** 向前分页加载历史页：合并跨页重复 toolId 静态字段并生成无冲突 item id。 */
export function applyPrependHistory(
  state: ChatState,
  action: PrependHistoryAction,
  deps: ChatHistoryFoldDeps,
): ChatState {
  const nextBefore = action.hasMore ? action.nextBeforeSeq : undefined
  if (action.events.length === 0) {
    return { ...state, historyBeforeSeq: nextBefore }
  }
  let pageState = deps.createState({
    deviceId: state.deviceId,
    chatId: state.chatId,
    engine: state.engine,
    mode: state.mode,
  })
  for (const entry of coalesceStreamEvents(action.events)) {
    pageState = deps.applyEventBody(pageState, entry.event)
  }
  pageState = deps.finalizeDrafts(pageState)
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
