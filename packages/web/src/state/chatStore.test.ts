import type { ChatStreamEvent, ChatSummary } from '@starhive/protocol'
import { describe, expect, it } from 'vitest'

import { CHAT_UI } from '../copy'
import {
  chatReducer,
  chatTitle,
  createChatState,
  pendingApprovals,
  pendingPlans,
  pendingProposals,
  pendingQuestions,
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

function apply(state: ReturnType<typeof initial>, seq: number, event: ChatStreamEvent) {
  return chatReducer(state, { type: 'event', seq, event } as ChatAction)
}

function textDelta(text: string): ChatStreamEvent {
  return { type: 'text_delta', text }
}

function approvalRequest(
  requestId: string,
  choices: Array<'once' | 'session' | 'reject'>,
): ChatStreamEvent {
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

describe('chatStore：chat.v3 状态', () => {
  it('tool_call 的 v3 字段透传；tool_output 按 cursor 去重后追加', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'tool_call',
      id: 'tool-1',
      name: 'Bash',
      status: 'running',
      summary: '运行命令 pnpm test',
      kind: 'shell',
      detail: { command: 'pnpm test', cwd: '/r/project' },
      durationMs: 1200,
      outputRef: { blobId: 'blob-1', bytes: 20, sha256: 'a'.repeat(64), mime: 'text/plain' },
    })
    let tool = state.items.find(item => item.kind === 'tool')
    expect(tool).toMatchObject({
      toolKind: 'shell',
      detail: { command: 'pnpm test' },
      durationMs: 1200,
      outputRef: { blobId: 'blob-1' },
    })

    state = apply(state, 2, { type: 'tool_output', id: 'tool-1', cursor: 0, text: 'ok\n' })
    state = apply(state, 3, { type: 'tool_output', id: 'tool-1', cursor: 3, text: 'done' })
    // 重放同一段：cursor 已应用，跳过。
    state = apply(state, 4, { type: 'tool_output', id: 'tool-1', cursor: 3, text: 'done' })
    tool = state.items.find(item => item.kind === 'tool')
    expect(tool).toMatchObject({ streamOutput: 'ok\ndone', outputCursor: 7 })
  })

  it('子代理 parentId 透传，供消息流缩进渲染', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'tool_call',
      id: 'parent',
      name: 'Task',
      status: 'running',
      summary: '子代理 explorer · 定位白屏',
      kind: 'task',
      detail: { description: '定位白屏', subagentType: 'explorer' },
    })
    state = apply(state, 2, {
      type: 'tool_call',
      id: 'child',
      name: 'Read',
      status: 'succeeded',
      summary: '读取 Router.tsx',
      kind: 'read',
      parentId: 'parent',
      detail: { path: '/r/Router.tsx' },
    })
    const child = state.items.find(item => item.kind === 'tool' && item.toolId === 'child')
    expect(child).toMatchObject({ parentId: 'parent', toolKind: 'read' })
  })

  it('reasoning blockId 分组，reasoning_end 写入真实时长', () => {
    let state = initial()
    state = apply(state, 1, { type: 'reasoning_delta', text: '先看', blockId: 'b1' })
    state = apply(state, 2, { type: 'reasoning_delta', text: '刷新', blockId: 'b1' })
    state = apply(state, 3, { type: 'reasoning_delta', text: '第二个块', blockId: 'b2' })
    expect(state.items.filter(item => item.kind === 'reasoning')).toHaveLength(2)
    state = apply(state, 4, { type: 'reasoning_end', blockId: 'b1', durationMs: 6200 })
    const first = state.items.find(item => item.kind === 'reasoning' && item.blockId === 'b1')
    expect(first).toMatchObject({ text: '先看刷新', draft: false, durationMs: 6200 })
    expect(state.items.find(item => item.kind === 'reasoning' && item.blockId === 'b2')).toMatchObject({
      draft: true,
    })
  })

  it('新工具调用、正文输出与消息到达时自动结束此前的思考草稿，不跨过工具卡回写旧思考块', () => {
    let state = initial()
    state = apply(state, 1, { type: 'reasoning_delta', text: '第一步思考' })
    expect(state.items[0]).toMatchObject({ kind: 'reasoning', draft: true })

    // 新工具调用开始后，前面的思考草稿立即结束（不再一直显示「正在思考…」）。
    state = apply(state, 2, {
      type: 'tool_call',
      id: 't-1',
      name: 'run_command',
      status: 'running',
      summary: '运行命令 ls',
    })
    expect(state.items[0]).toMatchObject({ kind: 'reasoning', text: '第一步思考', draft: false })

    // 工具后的新一轮思考不会回写进第一块，而是新建独立思考块；正文到达后自动结束。
    state = apply(state, 3, { type: 'reasoning_delta', text: '第二步思考' })
    expect(state.items.filter(item => item.kind === 'reasoning')).toHaveLength(2)
    expect(state.items[2]).toMatchObject({ kind: 'reasoning', text: '第二步思考', draft: true })

    // 旧工具的状态更新不会打断当前思考草稿。
    state = apply(state, 4, {
      type: 'tool_call',
      id: 't-1',
      name: 'run_command',
      status: 'succeeded',
      summary: '运行命令 ls',
    })
    expect(state.items[2]).toMatchObject({ kind: 'reasoning', draft: true })

    state = apply(state, 5, { type: 'text_delta', text: '完成' })
    expect(state.items[2]).toMatchObject({ kind: 'reasoning', draft: false })
  })

  it('尾部边界快照记录 historyBeforeSeq，prepend-history 按顺序前置更早完整事件（保留工具卡与改动）', () => {
    let state = initial()
    state = chatReducer(state, {
      type: 'batch-events',
      events: [
        {
          seq: 10,
          event: {
            type: 'snapshot',
            baseSeq: 10,
            messages: [],
            pending: [],
            turnState: 'idle',
            mode: 'default',
            truncated: false,
            usage: { context: { usedTokens: 1200, limitTokens: 10000 } },
          },
        },
        {
          seq: 11,
          event: {
            type: 'message',
            message: { id: 'u-2', role: 'user', text: '最新提问', at: '2026-11-23T00:00:02.000Z' },
          },
        },
        {
          seq: 12,
          event: {
            type: 'tool_call',
            id: 't-new',
            name: 'Read',
            status: 'succeeded',
            summary: '读取 new.ts',
          },
        },
      ],
    })
    expect(state.historyBeforeSeq).toBe(11)
    expect(state.usage?.context?.usedTokens).toBe(1200)
    expect(state.items).toHaveLength(2)

    state = chatReducer(state, {
      type: 'prepend-history',
      events: [
        {
          seq: 1,
          event: {
            type: 'message',
            message: { id: 'u-1', role: 'user', text: '更早提问', at: '2026-11-23T00:00:01.000Z' },
          },
        },
        {
          seq: 2,
          event: {
            type: 'tool_call',
            id: 't-old',
            name: 'Edit',
            status: 'succeeded',
            summary: '修改 old.ts',
          },
        },
        {
          seq: 3,
          event: {
            type: 'file_diff',
            path: 'old.ts',
            added: 2,
            removed: 1,
            patch: '-a\n+b\n+c\n',
          },
        },
      ],
      hasMore: false,
    })

    expect(state.historyBeforeSeq).toBeUndefined()
    expect(state.items.map(item => item.kind)).toEqual(['user', 'tool', 'diff', 'user', 'tool'])
    expect(new Set(state.items.map(item => item.id)).size).toBe(5)
  })

  it('v3 snapshot 恢复 runningTools 并保留计时起点，prepend-history 按 toolId 去重不回退终态', () => {
    let state = initial()
    state = chatReducer(state, {
      type: 'batch-events',
      events: [
        {
          seq: 20,
          event: {
            type: 'snapshot',
            baseSeq: 20,
            messages: [],
            pending: [],
            turnState: 'idle',
            mode: 'orchestrator',
            truncated: false,
            runningTools: [
              {
                type: 'tool_call',
                id: 'sub-fixer-1',
                name: 'subagent',
                kind: 'task',
                status: 'running',
                summary: 'fixer：修复测试',
                detail: { description: '修复测试', subagentType: 'fixer' },
                childRef: 'ses_fixer_1',
                durationMs: 45_000,
              },
            ],
          },
        },
        {
          seq: 21,
          event: {
            type: 'tool_call',
            id: 'sub-done-2',
            name: 'subagent',
            kind: 'task',
            status: 'succeeded',
            summary: 'explorer：扫描仓库',
            childRef: 'ses_exp_2',
            durationMs: 12_000,
          },
        },
      ],
    })
    const restoredFixer = state.items.find(
      item => item.kind === 'tool' && item.toolId === 'sub-fixer-1',
    )
    expect(restoredFixer).toMatchObject({
      kind: 'tool',
      status: 'running',
      childRef: 'ses_fixer_1',
      durationMs: 45_000,
    })
    if (restoredFixer?.kind === 'tool') {
      expect(restoredFixer.startedAt).toBeDefined()
    }

    // 向上翻页拿到早先的 sub-fixer-1（带完整 input）与 sub-done-2（旧 running 状态）：不重复前置且不覆盖终态。
    state = chatReducer(state, {
      type: 'prepend-history',
      events: [
        {
          seq: 5,
          event: {
            type: 'tool_call',
            id: 'sub-fixer-1',
            name: 'subagent',
            kind: 'task',
            status: 'started',
            summary: 'fixer：修复测试',
            input: '{"agent":"fixer","description":"修复测试"}',
            childRef: 'ses_fixer_1',
          },
        },
        {
          seq: 6,
          event: {
            type: 'tool_call',
            id: 'sub-done-2',
            name: 'subagent',
            kind: 'task',
            status: 'running',
            summary: 'explorer：扫描仓库',
            input: '{"agent":"explorer"}',
            childRef: 'ses_exp_2',
          },
        },
      ],
      hasMore: false,
    })
    const fixerItems = state.items.filter(
      item => item.kind === 'tool' && item.toolId === 'sub-fixer-1',
    )
    const expItems = state.items.filter(
      item => item.kind === 'tool' && item.toolId === 'sub-done-2',
    )
    expect(fixerItems).toHaveLength(1)
    expect(fixerItems[0]).toMatchObject({
      status: 'running',
      input: '{"agent":"fixer","description":"修复测试"}',
    })
    expect(expItems).toHaveLength(1)
    expect(expItems[0]).toMatchObject({
      status: 'succeeded',
      input: '{"agent":"explorer"}',
    })
  })

  it('todo / usage / model_changed 全量替换状态；context 上限保留', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'todo',
      items: [
        { text: '复现', status: 'completed' },
        { text: '修复', status: 'in_progress' },
      ],
    })
    state = apply(state, 2, {
      type: 'usage',
      context: { usedTokens: 52000, limitTokens: 200000 },
      turn: { inputTokens: 1200, outputTokens: 300 },
      costUsd: 0.42,
    })
    state = apply(state, 3, { type: 'model_changed', model: 'claude-sonnet', effort: 'high' })
    expect(state.todo?.items).toHaveLength(2)
    expect(state.usage?.context).toEqual({ usedTokens: 52000, limitTokens: 200000 })
    expect(state.usage?.costUsd).toBe(0.42)
    expect(state.model).toEqual({ model: 'claude-sonnet', effort: 'high' })
  })

  it('compaction started → completed 更新同一条分隔线；failed 显示失败', () => {
    let state = initial()
    state = apply(state, 1, { type: 'compaction', phase: 'started', trigger: 'auto', preTokens: 80000 })
    state = apply(state, 2, { type: 'compaction', phase: 'completed', trigger: 'auto' })
    let lines = state.items.filter(item => item.kind === 'compaction')
    expect(lines).toHaveLength(1)
    expect(lines[0]).toMatchObject({ phase: 'completed', trigger: 'auto', preTokens: 80000 })

    state = apply(state, 3, { type: 'compaction', phase: 'started', trigger: 'manual' })
    state = apply(state, 4, { type: 'compaction', phase: 'failed', trigger: 'manual' })
    lines = state.items.filter(item => item.kind === 'compaction')
    expect(lines).toHaveLength(2)
    expect(lines[1]).toMatchObject({ phase: 'failed', trigger: 'manual' })
  })

  it('notice 进入消息流；catalog_changed 不改变消息', () => {
    let state = initial()
    state = apply(state, 1, { type: 'notice', level: 'warn', code: 'x', message: '请检查模型配置' })
    state = apply(state, 2, { type: 'catalog_changed' })
    expect(state.items).toMatchObject([{ kind: 'notice', tone: 'warn', text: '请检查模型配置' }])
  })

  it('v3 snapshot 恢复 todo/usage/model；edit pending 进入提案卡，plan 仍只提示', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'snapshot',
      baseSeq: 10,
      messages: [{ role: 'user', text: '你好', at: '2026-11-21T10:00:00.000Z' }],
      pending: [
        {
          type: 'approval_req',
          requestId: 'edit-1',
          kind: 'edit',
          tool: 'Edit',
          summary: '修改文件',
          choices: ['once', 'reject'],
          proposal: {
            proposalId: 'p-1',
            path: '/r/a.ts',
            added: 1,
            removed: 0,
            preview: '+x',
            baseState: 'present',
            editable: true,
          },
        },
      ],
      turnState: 'running',
      mode: 'plan',
      truncated: false,
      todo: { items: [{ text: '执行计划', status: 'pending' }] },
      usage: { context: { usedTokens: 1200 } },
      model: { model: 'claude-sonnet' },
    })
    expect(state.todo?.items[0]?.text).toBe('执行计划')
    expect(state.usage?.context?.usedTokens).toBe(1200)
    expect(state.model?.model).toBe('claude-sonnet')
    expect(pendingApprovals(state).filter(entry => entry.request.kind !== 'edit')).toHaveLength(0)
    expect(pendingProposals(state)).toHaveLength(1)
    expect(pendingQuestions(state)).toHaveLength(0)
    expect(
      state.items.some(item => item.kind === 'notice' && item.code === 'unsupportedInteraction'),
    ).toBe(false)
  })

  it('v3 快照里的 question 进入问题卡，不进入通用审批条', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'snapshot',
      baseSeq: 5,
      messages: [],
      pending: [],
      questions: [
        {
          type: 'question_req',
          requestId: 'q-1',
          ownerRef: 'owner-1',
          questions: [
            { key: 'scope', question: '修复范围？', multiSelect: false, allowOther: false, required: true, options: [{ value: 'a', label: 'A' }] },
          ],
        },
      ],
      turnState: 'running',
      mode: 'plan',
      truncated: false,
    })
    expect(pendingApprovals(state)).toHaveLength(0)
    expect(pendingQuestions(state)).toHaveLength(1)
    expect(
      state.items.filter(item => item.kind === 'notice' && item.code === 'unsupportedInteraction'),
    ).toHaveLength(0)
  })

  it('edit approval_req 进入提案卡，question_req 进入问题卡，plan 进入计划审阅卡', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'approval_req',
      requestId: 'edit-1',
      kind: 'edit',
      tool: 'Edit',
      summary: '修改文件',
      choices: ['once', 'reject'],
      proposal: {
        proposalId: 'p-1',
        path: '/r/a.ts',
        added: 1,
        removed: 0,
        preview: '+x',
        baseState: 'present',
        editable: true,
      },
    })
    state = apply(state, 2, {
      type: 'question_req',
      requestId: 'q-1',
      ownerRef: 'owner-1',
      questions: [
        { key: 'scope', question: '修复范围？', multiSelect: false, allowOther: false, required: true, options: [{ value: 'a', label: 'A' }] },
      ],
    })
    state = apply(state, 3, {
      type: 'approval_req',
      requestId: 'plan-1',
      kind: 'plan',
      tool: 'ExitPlanMode',
      summary: '计划待审阅',
      choices: ['once', 'reject'],
      plan: { text: '计划正文', editable: false },
    })
    expect(pendingProposals(state)).toHaveLength(1)
    expect(pendingQuestions(state)).toHaveLength(1)
    expect(pendingPlans(state)).toHaveLength(1)
    expect(
      state.items.filter(item => item.kind === 'notice' && item.code === 'unsupportedInteraction'),
    ).toHaveLength(0)
  })

  it('question_res 把问题转为已回答记录并保留摘要', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'question_req',
      requestId: 'q-1',
      ownerRef: 'owner-1',
      questions: [
        {
          key: 'scope',
          header: '范围',
          question: '修复哪些页面？',
          multiSelect: true,
          allowOther: true,
          required: true,
          options: [{ value: 'login', label: '登录页' }],
        },
      ],
    })
    state = apply(state, 2, {
      type: 'question_res',
      requestId: 'q-1',
      status: 'answered',
      by: 'user',
      summary: '登录页',
    })
    expect(pendingQuestions(state)).toHaveLength(0)
    expect(state.questions?.[0]).toMatchObject({ status: 'answered', summary: '登录页' })
    expect(state.items.at(-1)).toMatchObject({
      kind: 'answered',
      status: 'answered',
      summary: '登录页',
      questions: [{ header: '范围', question: '修复哪些页面？' }],
    })
  })

  it('queue 事件每次全量替换队列', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'queue',
      items: [
        { clientMessageId: 'c1', preview: '继续查', delivery: 'queue', state: 'queued', version: 1, actions: ['cancel'] },
      ],
    })
    expect(state.queue).toHaveLength(1)
    state = apply(state, 2, {
      type: 'queue',
      items: [
        { clientMessageId: 'c1', preview: '继续查', delivery: 'queue', state: 'delivered', version: 2, actions: [] },
        { clientMessageId: 'c2', preview: '补充测试', delivery: 'steer', state: 'sending', version: 1, actions: ['steer'] },
      ],
    })
    expect(state.queue?.map(item => item.clientMessageId)).toEqual(['c1', 'c2'])
    expect(state.queue?.[0]?.state).toBe('delivered')
  })

  it('approval_res 带「文件已变化」时留下提示并保留 note', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'approval_req',
      requestId: 'edit-1',
      kind: 'edit',
      tool: 'Edit',
      summary: '修改文件',
      choices: ['once', 'reject'],
      proposal: {
        proposalId: 'p-1',
        path: '/r/a.ts',
        added: 1,
        removed: 0,
        preview: '+x',
        baseState: 'present',
        editable: true,
      },
    })
    state = apply(state, 2, {
      type: 'approval_res',
      requestId: 'edit-1',
      status: 'expired',
      by: 'host',
      note: '文件已变化',
    })
    expect(state.approvals[0]).toMatchObject({ status: 'expired', note: '文件已变化' })
    expect(state.items.at(-1)).toMatchObject({ kind: 'notice', code: 'proposalFileChanged' })
  })
})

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
    expect(state.items.some(item => item.kind === 'notice' && item.code === 'turnRejected')).toBe(true)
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
      state.items.filter(item => item.kind === 'notice' && item.code === 'unsupportedEvent'),
    ).toHaveLength(1)

    state = apply(state, 2, { type: 'gap', fromSeq: 2, toSeq: 2, reason: 'unsupported_event' })
    expect(
      state.items.filter(item => item.kind === 'notice' && item.code === 'unsupportedEvent'),
    ).toHaveLength(1)
    expect(state.gap).toBe(false)

    state = apply(state, 3, { type: 'gap', fromSeq: 3, toSeq: 4, reason: '断线' })
    expect(state.gap).toBe(true)
    expect(
      state.items.some(item => item.kind === 'notice' && item.code === 'eventGap'),
    ).toBe(true)
  })

  it('标题优先摘要，其次首条用户消息，最后回退「新对话」', () => {
    expect(chatTitle(initial(makeSummary({ title: '标题' })))).toBe('标题')
    let state = initial(makeSummary({ title: undefined }))
    state = chatReducer(state, { type: 'send', text: '第一行\n第二行' })
    expect(chatTitle(state)).toBe('第一行')
    expect(chatTitle(initial(makeSummary({ title: undefined })))).toBe(CHAT_UI.untitled)
  })

  it('用户消息在后续轮次收到锚点或代际失效时原地更新 actions，不产生重复消息', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'message',
      message: {
        role: 'user',
        id: 'm1',
        clientMessageId: 'c1',
        text: 'PONG',
        at: '2026-11-22T00:00:01.000Z',
      },
    })
    state = apply(state, 2, textDelta('PONG'))
    state = apply(state, 3, {
      type: 'message',
      message: {
        role: 'user',
        id: 'm1',
        clientMessageId: 'c1',
        text: 'PONG',
        at: '2026-11-22T00:00:01.000Z',
        actions: ['fork', 'revert'],
      },
    })
    const users = state.items.filter(item => item.kind === 'user')
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({ id: 'm1', actions: ['fork', 'revert'] })

    // 压缩后代际递增：收到不带 actions 的同 id 更新时清除旧 actions。
    state = apply(state, 4, {
      type: 'message',
      message: {
        role: 'user',
        id: 'm1',
        clientMessageId: 'c1',
        text: 'PONG',
        at: '2026-11-22T00:00:01.000Z',
      },
    })
    const usersAfterCompact = state.items.filter(item => item.kind === 'user')
    expect(usersAfterCompact).toHaveLength(1)
    expect((usersAfterCompact[0] as { actions?: unknown }).actions).toBeUndefined()
  })

  it('新轮次开始（turn_state=running）时清除历史遗留的 error 状态', () => {
    let state = initial()
    state = apply(state, 1, { type: 'error', kind: 'auth', message: '缺少模型服务密钥' })
    expect(state.error).toEqual({ kind: 'auth', message: '缺少模型服务密钥' })
    state = apply(state, 2, { type: 'turn_state', state: 'running', turnId: 't-1' })
    expect(state.error).toBeUndefined()
  })

  it('rollback-send 只撤回对应的乐观用户消息，不影响已确认消息', () => {
    let state = initial()
    state = apply(state, 1, {
      type: 'message',
      message: { role: 'user', id: 'm1', clientMessageId: 'ok-1', text: '已发送', at: '2026-11-24T00:00:01.000Z' },
    })
    state = chatReducer(state, { type: 'send', text: '失败消息', clientMessageId: 'fail-1' })
    expect(state.items).toHaveLength(2)

    state = chatReducer(state, { type: 'rollback-send', clientMessageId: 'fail-1' })
    expect(state.items).toHaveLength(1)
    expect(state.items[0]).toMatchObject({ kind: 'user', id: 'm1', text: '已发送' })

    // 对已确认消息调用 rollback-send 不应删除。
    state = chatReducer(state, { type: 'rollback-send', clientMessageId: 'ok-1' })
    expect(state.items).toHaveLength(1)
  })
})
