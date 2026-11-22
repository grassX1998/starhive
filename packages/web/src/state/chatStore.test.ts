import type { ChatEvent, ChatSummary } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { CHAT_UI } from '../copy'
import {
  chatReducer,
  chatTitle,
  createChatState,
  pendingApprovals,
  recentlyExpiredApproval,
  type ChatAction,
} from './chatStore'

function makeSummary(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    chatId: 'abc123def456',
    engine: 'claude',
    cwd: '/r/project',
    mode: 'bypassPermissions',
    turnState: 'idle',
    pendingApprovals: 0,
    createdAt: '2026-11-21T10:00:00.000Z',
    updatedAt: '2026-11-21T10:00:00.000Z',
    lastSeq: 0,
    ...overrides,
  }
}

function initial(summary: ChatSummary = makeSummary()) {
  return createChatState({
    deviceId: 'd-1',
    chatId: summary.chatId,
    engine: summary.engine,
    summary,
  })
}

function apply(state: ReturnType<typeof initial>, seq: number, event: ChatEvent) {
  return chatReducer(state, { type: 'event', seq, event } as ChatAction)
}

function textDelta(text: string): ChatEvent {
  return { type: 'text_delta', text }
}

function approvalRequest(
  requestId: string,
  choices: Array<'once' | 'session' | 'reject'>,
): ChatEvent {
  return {
    type: 'approval_req' as const,
    requestId,
    kind: 'command' as const,
    tool: 'Bash',
    summary: '运行测试',
    command: 'pnpm test',
    choices,
  }
}

describe('chatStore：事件折叠', () => {
  it('text_delta 累积草稿，assistant message 用最终全文替换而不是追加', () => {
    let state = initial()
    state = apply(state, 1, textDelta('正在'))
    state = apply(state, 2, textDelta('处理'))
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ kind: 'assistant', text: '正在处理', draft: true })

    state = apply(state, 3, {
      type: 'message',
      message: { role: 'assistant', text: '正在处理完成', at: '2026-11-21T10:00:01.000Z' },
    })
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ kind: 'assistant', text: '正在处理完成', draft: false })
    expect(state.lastSeq).toBe(3)
  })

  it('重复与旧 seq 丢弃，不重复渲染', () => {
    let state = initial()
    state = apply(state, 1, textDelta('一'))
    state = apply(state, 2, textDelta('二'))
    state = apply(state, 2, textDelta('二'))
    state = apply(state, 1, textDelta('一'))
    expect(state.items[0]).toMatchObject({ kind: 'assistant', text: '一二' })
    expect(state.lastSeq).toBe(2)
  })

  it('snapshot 替换历史并恢复 draft；比当前进度旧的快照被丢弃', () => {
    let state = initial()
    state = apply(state, 1, textDelta('旧草稿'))
    state = apply(state, 2, {
      type: 'snapshot',
      baseSeq: 10,
      messages: [
        { role: 'user', text: '你好', at: '2026-11-21T10:00:00.000Z' },
        { role: 'assistant', text: '在的', at: '2026-11-21T10:00:01.000Z' },
      ],
      pending: [],
      turnState: 'running',
      mode: 'plan',
      truncated: true,
      draft: { turnId: 't-1', text: '正在写', truncated: false },
    })
    expect(state.lastSeq).toBe(10)
    expect(state.items.map(item => item.kind)).toEqual(['user', 'assistant', 'assistant', 'notice'])
    expect(state.items[2]).toMatchObject({ kind: 'assistant', text: '正在写', draft: true })
    expect(state.mode).toBe('plan')
    expect(state.truncated).toBe(true)

    const older = apply(state, 3, {
      type: 'snapshot',
      baseSeq: 3,
      messages: [],
      pending: [],
      turnState: 'idle',
      mode: 'plan',
      truncated: false,
    })
    expect(older).toBe(state)
  })

  it('审批：request 进入待确认，decided 移除；expired 标记为已失效并提示（不是拒绝）', () => {
    let state = initial()
    state = apply(state, 1, approvalRequest('host1234-1', ['once', 'session', 'reject']))
    expect(pendingApprovals(state)).toHaveLength(1)

    state = apply(state, 2, {
      type: 'approval_res',
      requestId: 'host1234-1',
      status: 'decided',
      decision: 'once',
      by: 'user',
    })
    expect(pendingApprovals(state)).toHaveLength(0)

    state = apply(state, 3, approvalRequest('host1234-2', ['once', 'reject']))
    state = apply(state, 4, {
      type: 'approval_res',
      requestId: 'host1234-2',
      status: 'expired',
      by: 'host',
    })
    expect(pendingApprovals(state)).toHaveLength(0)
    const expired = recentlyExpiredApproval(state)
    expect(expired?.status).toBe('expired')
    expect(expired?.decision).toBeUndefined()
  })

  it('工具卡按 id 更新而不是重复插入；文件 diff 按路径合并', () => {
    let state = initial()
    // 先插入一条普通文本，确保列表内部自增 id 与引擎工具 id 错开（回归：曾按内部 id 匹配导致重复卡片）。
    state = apply(state, 1, textDelta('先看看'))
    state = apply(state, 2, {
      type: 'tool_call',
      id: 'tool-1',
      name: 'Bash',
      status: 'running',
      summary: '运行命令 pnpm test',
    })
    state = apply(state, 3, {
      type: 'tool_call',
      id: 'tool-1',
      name: 'Bash',
      status: 'succeeded',
      summary: '运行命令 pnpm test',
      output: 'ok',
    })
    const tools = state.items.filter(item => item.kind === 'tool')
    expect(tools).toHaveLength(1)
    expect(tools[0]).toMatchObject({
      kind: 'tool',
      toolId: 'tool-1',
      status: 'succeeded',
      output: 'ok',
    })

    state = apply(state, 4, { type: 'file_diff', path: '/r/project/a.ts', added: 2, removed: 1 })
    state = apply(state, 5, { type: 'file_diff', path: '/r/project/a.ts', added: 5, removed: 2 })
    const diffs = state.items.filter(item => item.kind === 'diff')
    expect(diffs).toHaveLength(1)
    expect(diffs[0]).toMatchObject({ kind: 'diff', added: 5, removed: 2 })
  })

  it('turn_state rejected 显示「已拒绝，本轮已停止」，并结束草稿', () => {
    let state = initial()
    state = apply(state, 1, textDelta('思考中'))
    state = apply(state, 2, { type: 'turn_state', state: 'interrupted', reason: 'rejected' })
    expect(state.turnState).toBe('interrupted')
    expect(state.turnReason).toBe('rejected')
    expect(state.items[0]).toMatchObject({ kind: 'assistant', draft: false })
    expect(state.items.some(item => item.kind === 'notice' && item.text === CHAT_UI.turnRejected)).toBe(true)
  })

  it('本地乐观用户消息会被随后同文事件转成最终态，不重复', () => {
    let state = initial()
    state = chatReducer(state, { type: 'send', text: '你好' })
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ kind: 'user', optimistic: true })

    state = apply(state, 1, {
      type: 'message',
      message: { role: 'user', text: '你好', at: '2026-11-21T10:00:02.000Z' },
    })
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ kind: 'user', at: '2026-11-21T10:00:02.000Z' })
    expect((state.items[0] as { optimistic?: boolean }).optimistic).toBe(false)
  })

  it('gap(unsupported_event) 只提示一次且不置告警态；其他 reason 维持告警', () => {
    let state = initial()
    state = apply(state, 1, { type: 'gap', fromSeq: 1, toSeq: 1, reason: 'unsupported_event' })
    expect(state.gap).toBe(false)
    expect(
      state.items.filter(item => item.kind === 'notice' && item.text === CHAT_UI.unsupportedEvent),
    ).toHaveLength(1)

    state = apply(state, 2, { type: 'gap', fromSeq: 2, toSeq: 2, reason: 'unsupported_event' })
    expect(
      state.items.filter(item => item.kind === 'notice' && item.text === CHAT_UI.unsupportedEvent),
    ).toHaveLength(1)
    expect(state.gap).toBe(false)

    state = apply(state, 3, { type: 'gap', fromSeq: 3, toSeq: 4, reason: '断线' })
    expect(state.gap).toBe(true)
    expect(
      state.items.some(item => item.kind === 'notice' && item.text === CHAT_UI.eventGap),
    ).toBe(true)
  })

  it('标题优先摘要，其次首条用户消息，最后回退「新对话」', () => {
    expect(chatTitle(initial(makeSummary({ title: '标题' })))).toBe('标题')
    let state = initial(makeSummary({ title: undefined }))
    state = chatReducer(state, { type: 'send', text: '第一行\n第二行' })
    expect(chatTitle(state)).toBe('第一行')
    expect(chatTitle(initial(makeSummary({ title: undefined })))).toBe(CHAT_UI.untitled)
  })
})
