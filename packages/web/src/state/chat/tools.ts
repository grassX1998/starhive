import type { ChatQuestionRequestEvent, ChatStreamEvent } from '@starhive/protocol'

import type { ChatItemHelpers } from './snapshot'
import type {
  ChatAnsweredItem,
  ChatDiffItem,
  ChatItem,
  ChatQuestionState,
  ChatState,
  ChatToolItem,
} from './types'

const textEncoder = new TextEncoder()

function utf8Length(text: string): number {
  return textEncoder.encode(text).byteLength
}

export function upsertToolEvent(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'tool_call' }>,
  helpers: Pick<ChatItemHelpers, 'itemId' | 'pushItem' | 'finalizeReasoningDrafts'>,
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
  const base = helpers.finalizeReasoningDrafts(state)
  const { id, next } = helpers.itemId(base, 'tool')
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
  return helpers.pushItem(base, item, next)
}

export function applyToolOutputEvent(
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

export function upsertDiffEvent(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'file_diff' }>,
  helpers: Pick<ChatItemHelpers, 'itemId' | 'pushItem'>,
): ChatState {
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
  const { id, next } = helpers.itemId(state, 'diff')
  return helpers.pushItem(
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

function clearPriorUserActions(items: readonly ChatItem[]): ChatItem[] {
  return items.map(item => {
    if (item.kind === 'user' && item.actions !== undefined) {
      const { actions: _removed, ...rest } = item
      return rest
    }
    return item
  })
}

export function applyCompactionEvent(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'compaction' }>,
  helpers: Pick<ChatItemHelpers, 'itemId' | 'pushItem'>,
): ChatState {
  if (event.phase === 'started') {
    const { id, next } = helpers.itemId(state, 'compaction')
    return helpers.pushItem(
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
  const { id, next } = helpers.itemId(state, 'compaction')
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

export function upsertQuestionEvent(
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

export function resolveQuestionEvent(
  state: ChatState,
  event: Extract<ChatStreamEvent, { type: 'question_res' }>,
  helpers: Pick<ChatItemHelpers, 'itemId'>,
): ChatState {
  const questions = [...(state.questions ?? [])]
  const index = questions.findIndex(entry => entry.request.requestId === event.requestId)
  if (index < 0) {
    // 回放时若 question_req 已被快照裁剪，仍根据 question_res 恢复一条已答摘要记录。
    if (state.items.some(item => item.kind === 'answered' && item.requestId === event.requestId)) {
      return state
    }
    const { id, next } = helpers.itemId(state, 'answered')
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
  const { id, next } = helpers.itemId(state, 'answered')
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
