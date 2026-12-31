import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { chatChildHistoryResponseSchema, type ChatStreamEvent } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AdapterEvent } from '../../contracts.js'
import { mapCodexItem } from '../codex/items.js'
import { CodexSubagentUsageTracker } from '../codex/subagents.js'
import { parseAgyTranscriptEntries, readAgyChildHistory } from './childHistory.js'
import { extractAgySubagentRef } from './helpers.js'
import { parseAgyPlanEntries, toolPresentation } from './protocol.js'
import {
  applyChatStateEvent,
  countRunningTasks,
  reconstructChat,
} from '../../storage/state-reducer.js'
import { enrichAgySubagentEvents, parseAgyChildToolCallId } from './subagents.js'
import { AgyToolTracker, type AgyToolUpdateCallbacks } from './tools.js'

const PARENT_ID = 'd497f71d-87cf-4d5d-9bb6-a31157d4c297'
const CHILD_A = '9f86db8f-a5f3-4884-bb0f-97f5e0165b48'
const CHILD_B = '4b93dd17-297a-43b3-a652-fb71c5574b17'

const tempDirs: string[] = []
const trackers: AgyToolTracker[] = []
let savedBrainRoot: string | undefined
let brainRootOverridden = false

async function setupBrainRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-subagent-test-'))
  tempDirs.push(dir)
  if (!brainRootOverridden) {
    savedBrainRoot = process.env.STARHIVE_AGY_BRAIN_ROOT
    brainRootOverridden = true
  }
  process.env.STARHIVE_AGY_BRAIN_ROOT = dir
  await mkdir(join(dir, PARENT_ID, '.system_generated', 'subagents'), { recursive: true })
  return dir
}

async function writeSubagentMeta(
  brainRoot: string,
  childId: string,
  meta: { typeName: string; role: string; state?: string; spawnStepIndex?: number },
): Promise<void> {
  const path = join(brainRoot, PARENT_ID, '.system_generated', 'subagents', `${childId}.json`)
  await writeFile(
    path,
    JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: meta.typeName, role: meta.role },
      state: meta.state ?? 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: meta.spawnStepIndex ?? 10,
    }),
    'utf8',
  )
}

async function writeChildTranscript(
  brainRoot: string,
  childId: string,
  lines: Record<string, unknown>[],
): Promise<void> {
  const dir = join(brainRoot, childId, '.system_generated', 'logs')
  await mkdir(dir, { recursive: true })
  await writeFile(
    join(dir, 'transcript.jsonl'),
    lines.map(item => JSON.stringify(item)).join('\n') + '\n',
    'utf8',
  )
}

function createCallbacks(
  events: AdapterEvent[],
  spies: {
    onFirstSeen?: () => void
    onTodo?: () => void
    onQuestion?: () => void
  } = {},
): AgyToolUpdateCallbacks {
  return {
    sessionId: PARENT_ID,
    redact: text => text,
    redactDetail: detail => detail,
    onFirstSeen: spies.onFirstSeen ?? (() => undefined),
    onTodo: spies.onTodo ?? (() => undefined),
    onQuestion: spies.onQuestion ?? (() => undefined),
    emit: event => events.push(event),
  }
}

afterEach(async () => {
  for (const tracker of trackers.splice(0)) tracker.dispose()
  if (brainRootOverridden) {
    if (savedBrainRoot === undefined) delete process.env.STARHIVE_AGY_BRAIN_ROOT
    else process.env.STARHIVE_AGY_BRAIN_ROOT = savedBrainRoot
    brainRootOverridden = false
  }
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('agy 子代理跟踪、工具隔离与子会话历史解析', () => {
  it('extractAgySubagentRef 支持 JSON 引号、键值对、URI 与对象字段', () => {
    expect(extractAgySubagentRef(undefined, `{"conversationId": "${CHILD_A}"}`)).toBe(CHILD_A)
    expect(extractAgySubagentRef(undefined, `conversation_id='${CHILD_B}'`)).toBe(CHILD_B)
    expect(extractAgySubagentRef(undefined, `查看 conversation://${CHILD_A}`)).toBe(CHILD_A)
    expect(extractAgySubagentRef({ conversationId: CHILD_A }, undefined)).toBe(CHILD_A)
  })

  it('parseAgyChildToolCallId 仅匹配非父会话 UUID 前缀', () => {
    expect(parseAgyChildToolCallId(`${CHILD_A}:call_123`, PARENT_ID)).toEqual({
      childConvId: CHILD_A,
      innerToolCallId: 'call_123',
    })
    expect(parseAgyChildToolCallId(`${PARENT_ID}:call_123`, PARENT_ID)).toBeUndefined()
    expect(parseAgyChildToolCallId('call_123', PARENT_ID)).toBeUndefined()
    expect(parseAgyChildToolCallId('mcp:read_file', PARENT_ID)).toBeUndefined()
  })

  it('并行 invoke_subagent 保持 running、绑定 childRef、隔离 <childId>:call_* 工具与 file_diff，并按 transcript 独立收敛终态', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'self',
      role: 'Protocol Refactorer',
      spawnStepIndex: 10,
    })
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'self',
      role: 'Chat Refactorer',
      spawnStepIndex: 11,
    })

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const onFirstSeen = vi.fn()
    const onTodo = vi.fn()
    const onQuestion = vi.fn()
    const cb = createCallbacks(events, { onFirstSeen, onTodo, onQuestion })

    // 1. 启动两个并行子代理；ACP 立刻返回 invoke_subagent completed（但子代理仍在后台跑）
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_a',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'Protocol Refactorer',
        rawInput: { TypeName: 'self', Role: 'Protocol Refactorer', Prompt: '重构 protocol' },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_a',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_b',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'Chat Refactorer',
        rawInput: { TypeName: 'self', Role: 'Chat Refactorer', Prompt: '重构 chat' },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_b',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
      },
      cb,
    )

    // 两个子代理都必须保持 running 且已绑定各自 childRef（绝不误标 succeeded）
    const spawnAEvents = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'call_spawn_a',
    )
    const spawnBEvents = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'call_spawn_b',
    )
    expect(spawnAEvents.at(-1)).toMatchObject({
      status: 'running',
      kind: 'task',
      childRef: CHILD_A,
    })
    expect(spawnBEvents.at(-1)).toMatchObject({
      status: 'running',
      kind: 'task',
      childRef: CHILD_B,
    })
    expect(onFirstSeen).toHaveBeenCalledTimes(2)

    // 2. 子代理 A 执行编辑工具与 update_steps：必须带 parentId，不得打断主思考块、不得写父 todo、不得泄漏顶层 file_diff
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_edit_1`,
        name: 'write_file',
        kind: 'edit',
        status: 'in_progress',
        title: 'a.ts',
        rawInput: { Path: '/w/a.ts', Content: 'hello' },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_todo_1`,
        name: 'update_steps',
        kind: 'other',
        status: 'in_progress',
        rawInput: { steps: [{ title: 'child step', status: 'in_progress' }] },
      },
      cb,
    )
    expect(onFirstSeen).toHaveBeenCalledTimes(2)
    expect(onTodo).not.toHaveBeenCalled()

    // 子工具还在 running 时，即便 transcript 尾部看起来已 DONE 也不提前结算
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:40:00Z',
        content: '子任务 A 已全部完成',
      },
    ])
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_a').at(-1),
    ).toMatchObject({ status: 'running' })

    // 子工具全部完成，且不发顶层 file_diff
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_edit_1`,
        name: 'write_file',
        kind: 'edit',
        status: 'completed',
        content: [{ type: 'diff', path: '/w/a.ts', oldText: 'old\n', newText: 'new\n' }],
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_todo_1`,
        name: 'update_steps',
        kind: 'other',
        status: 'completed',
      },
      cb,
    )
    expect(events.some(e => e.type === 'file_diff')).toBe(false)
    const childEditEvent = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === `${CHILD_A}:call_edit_1` && e.status === 'succeeded',
    )
    expect(childEditEvent).toMatchObject({
      parentId: 'call_spawn_a',
      status: 'succeeded',
    })
    expect(typeof childEditEvent?.durationMs).toBe('number')

    // 3. 再次巡检：A 仍写入了最终无 tool_calls 的 DONE（mtime 变动），仅 A 收敛为 succeeded，B 保持 running
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:40:05Z',
        content: '子任务 A 已全部完成',
      },
    ])
    await tracker.pollSubagentsOnce()
    const finalA = events
      .filter(
        (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
          e.type === 'tool_call' && e.id === 'call_spawn_a',
      )
      .at(-1)
    expect(finalA).toMatchObject({
      status: 'succeeded',
      childRef: CHILD_A,
      output: '子任务 A 已全部完成',
    })
    expect(typeof finalA?.durationMs).toBe('number')
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_b').at(-1),
    ).toMatchObject({ status: 'running' })

    // 4. 子代理 B 被 kill（无异常错误）：巡检后标记为中性 cancelled
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'self',
      role: 'Chat Refactorer',
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 11,
    })
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_b').at(-1),
    ).toMatchObject({ status: 'cancelled', childRef: CHILD_B })

    // 5. 父会话再次 send_message 唤醒 A：A 切回 running，且旧 step_index=2 不会误触发立即完成
    tracker.handleUpdate(
      {
        toolCallId: 'call_msg_1',
        name: 'send_message',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Recipient: CHILD_A, Message: '再补个测试' },
      },
      cb,
    )
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_a').at(-1),
    ).toMatchObject({ status: 'running' })
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_a').at(-1),
    ).toMatchObject({ status: 'running' })

    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:40:05Z',
        content: '子任务 A 已全部完成',
      },
      {
        step_index: 4,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:42:00Z',
        content: '补充测试已完成',
      },
    ])
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_spawn_a').at(-1),
    ).toMatchObject({ status: 'succeeded', output: '补充测试已完成' })
  })

  it('恢复会话后孤立子工具事件自动合成父卡，避免泄漏到主对话流', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'research',
      role: 'Code Auditor',
    })
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_read_9`,
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/w/foo.ts' },
      },
      cb,
    )

    const toolEvents = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call',
    )
    expect(toolEvents[0]).toMatchObject({
      id: `agy-subagent-${CHILD_A}`,
      kind: 'task',
      status: 'running',
      childRef: CHILD_A,
      detail: { description: 'Code Auditor', subagentType: 'research' },
    })
    expect(toolEvents[1]).toMatchObject({
      id: `${CHILD_A}:call_read_9`,
      parentId: `agy-subagent-${CHILD_A}`,
      status: 'running',
    })
  })

  it('恢复会话 seedExistingSubagents 后，新调用同名子代理不会误绑已完成的历史 descriptor', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'phase-reviewer',
      role: 'Code Reviewer',
      spawnStepIndex: 10,
    })
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:00:00Z',
        content: '昨天的审查已完成',
      },
    ])

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    tracker.seedExistingSubagents(PARENT_ID)

    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    // 新一轮发起同名子代理，此时新 descriptor 尚未落盘
    tracker.handleUpdate(
      {
        toolCallId: 'call_new_reviewer',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'Code Reviewer',
        rawInput: { TypeName: 'phase-reviewer', Role: 'Code Reviewer', Prompt: '审查新补丁' },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_new_reviewer',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
      },
      cb,
    )
    await tracker.pollSubagentsOnce()

    // 绝不能错绑到历史 CHILD_A，也不能提前标为 succeeded
    const beforeDisk = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_new_reviewer')
      .at(-1)
    expect(beforeDisk).toMatchObject({ status: 'running' })
    expect(beforeDisk?.childRef).toBeUndefined()

    // 新子代理 CHILD_B 落盘后，巡检应精准绑定 CHILD_B 并等待其完成
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'phase-reviewer',
      role: 'Code Reviewer',
      spawnStepIndex: 42,
    })
    await tracker.pollSubagentsOnce()
    const bound = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_new_reviewer')
      .at(-1)
    expect(bound).toMatchObject({ status: 'running', childRef: CHILD_B })

    await writeChildTranscript(brainRoot, CHILD_B, [
      {
        step_index: 5,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T05:00:00Z',
        content: '新补丁审查通过',
      },
    ])
    await tracker.pollSubagentsOnce()
    expect(
      events
        .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_new_reviewer')
        .at(-1),
    ).toMatchObject({ status: 'succeeded', childRef: CHILD_B, output: '新补丁审查通过' })
  })

  it('恢复会话后通过 send_message 唤醒历史子代理，且即使 step_index 非单调也能正确等待新轮次完成', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'phase-reviewer',
      role: 'M7 Reviewer',
      spawnStepIndex: 20,
    })
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 46,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T04:00:00Z',
        content: '首轮审查完成',
      },
    ])

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    tracker.seedExistingSubagents(PARENT_ID)

    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_wake_old',
        name: 'send_message',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Recipient: CHILD_A, Message: '请复核最新修复' },
      },
      cb,
    )
    await tracker.pollSubagentsOnce()
    expect(
      events
        .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A)
        .at(-1),
    ).toMatchObject({ status: 'running', childRef: CHILD_A })

    // 模拟真实 agy 中出现 step_index 回跳（45 < 46）后再结束（44 < 46）的情况
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 46,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T04:00:00Z',
        content: '首轮审查完成',
      },
      {
        step_index: 45,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T04:05:00Z',
        tool_calls: [{ name: 'send_message', args: {} }],
      },
      {
        step_index: 44,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-02T04:06:00Z',
        content: '二轮复核通过',
      },
    ])
    await tracker.pollSubagentsOnce()
    expect(
      events
        .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A)
        .at(-1),
    ).toMatchObject({ status: 'succeeded', childRef: CHILD_A, output: '二轮复核通过' })
  })

  it('in_progress 后补 rawInput 刷新子代理详情，enrichAgySubagentEvents 可为旧日志缺失 childRef 自动补齐', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'phase-reviewer',
      role: 'M1 Phase Reviewer',
      spawnStepIndex: 10,
    })
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'phase-reviewer',
      role: 'M2 Phase Reviewer',
      spawnStepIndex: 20,
    })

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_lazy_input',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        title: 'invoke_subagent',
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_lazy_input',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { typeName: 'phase-reviewer', role: 'M1 Phase Reviewer' },
      },
      cb,
    )
    const latest = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_lazy_input')
      .at(-1)
    expect(latest).toMatchObject({
      status: 'running',
      childRef: CHILD_A,
      detail: { description: 'M1 Phase Reviewer', subagentType: 'phase-reviewer' },
    })

    const legacyReplay: Array<{ seq: number; event: ChatStreamEvent }> = [
      {
        seq: 1,
        event: {
          type: 'tool_call' as const,
          id: 'old-1',
          name: 'invoke_subagent',
          status: 'running' as const,
          summary: '委派子任务 M1 Phase Reviewer',
          kind: 'task',
          detail: { description: 'M1 Phase Reviewer', subagentType: 'phase-reviewer' },
        },
      },
      {
        seq: 2,
        event: {
          type: 'tool_call' as const,
          id: 'old-1',
          name: 'invoke_subagent',
          status: 'succeeded' as const,
          summary: '委派子任务 M1 Phase Reviewer',
          kind: 'task',
          detail: { description: 'M1 Phase Reviewer', subagentType: 'phase-reviewer' },
        },
      },
      {
        seq: 3,
        event: {
          type: 'tool_call' as const,
          id: 'old-2',
          name: 'invoke_subagent',
          status: 'succeeded' as const,
          summary: '委派子任务 M2 Phase Reviewer',
          kind: 'task',
          detail: { description: 'M2 Phase Reviewer', subagentType: 'phase-reviewer' },
        },
      },
    ]
    const enriched = enrichAgySubagentEvents(PARENT_ID, legacyReplay)
    expect(enriched.map(item => (item.event.type === 'tool_call' ? item.event.childRef : undefined))).toEqual([
      CHILD_A,
      CHILD_A,
      CHILD_B,
    ])
    // 只读补齐不修改原对象
    expect(legacyReplay[0]?.event.type === 'tool_call' ? legacyReplay[0].event.childRef : undefined).toBeUndefined()
  })

  it('parseAgyTranscriptEntries / readAgyChildHistory 完整解析真实 Antigravity transcript.jsonl 并通过协议校验', async () => {
    const brainRoot = await setupBrainRoot()
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 0,
        source: 'SYSTEM',
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-01T08:30:54Z',
        content:
          'The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-01T08:30:54Z sender=parent priority=MESSAGE_PRIORITY_HIGH content=`请审计 protocol 包并输出清单`\n</SYSTEM_MESSAGE>',
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:30:55Z',
        thinking: '先统计行数再读 package.json',
        tool_calls: [
          { name: 'run_command', args: { CommandLine: '"wc -l packages/protocol/src/*.ts"', toolSummary: '"统计行数"' } },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-01T08:30:57Z',
        content: 'Command exited with code 0.\n120 packages/protocol/src/ui.ts',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-01T08:31:00Z',
        content: '审计已完成，无循环依赖。',
      },
    ])

    const history = await readAgyChildHistory({ childRef: CHILD_A })
    expect(chatChildHistoryResponseSchema.safeParse(history).success).toBe(true)
    expect(history.messages.map(m => ({ role: m.role, text: m.text }))).toEqual([
      { role: 'user', text: '请审计 protocol 包并输出清单' },
      { role: 'assistant', text: '审计已完成，无循环依赖。' },
    ])
    const events = history.events ?? []
    expect(events.some(e => e.type === 'reasoning_delta' && e.text.includes('先统计行数'))).toBe(true)
    expect(events.some(e => e.type === 'reasoning_end')).toBe(true)
    const toolCall = events.find(e => e.type === 'tool_call')
    expect(toolCall).toMatchObject({
      name: 'run_command',
      status: 'succeeded',
      summary: 'run_command: 统计行数',
    })
    expect(toolCall && toolCall.type === 'tool_call' ? toolCall.output : '').toContain('Command exited with code 0')

    // 兼容无反引号的真实 SYSTEM_MESSAGE content=... 拆包
    const plainSystem = parseAgyTranscriptEntries(
      JSON.stringify({
        step_index: 0,
        type: 'SYSTEM_MESSAGE',
        status: 'DONE',
        created_at: '2026-12-02T04:44:17Z',
        content:
          'The following is a <SYSTEM_MESSAGE>\n\n<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T04:44:17Z sender=parent priority=MESSAGE_PRIORITY_HIGH content=请对 M7 做最终审查\n</SYSTEM_MESSAGE>',
      }),
    )
    expect(plainSystem).toHaveLength(1)
    expect(plainSystem[0]?.message?.text).toBe('请对 M7 做最终审查')

    // 兼容旧测试格式
    const legacy = parseAgyTranscriptEntries(
      JSON.stringify({ id: 'u1', role: 'user', text: 'hello', timestamp: '2026-12-01T00:00:00Z' }),
    )
    expect(legacy).toHaveLength(1)
    expect(legacy[0]?.message?.text).toBe('hello')
  })

  it('codex collabAgentToolCall 在 agentsStates 仍运行中时保持 running，子线程 turn/completed 后推进 succeeded', () => {
    const emitted: AdapterEvent[] = []
    const tracker = new CodexSubagentUsageTracker({
      getMainThreadId: () => 'thr-main',
      getFallbackModel: () => 'gpt-5',
      isActive: () => true,
      requestThreadRead: async () => ({}),
      emitEvent: event => emitted.push(event),
    })

    const itemParams = {
      item: {
        id: 'collab-spawn-1',
        type: 'collabAgentToolCall',
        tool: 'spawnAgent',
        status: 'completed',
        prompt: '审查前端组件',
        receiverThreadIds: ['thr-child-1'],
        agentsStates: {
          'thr-child-1': { status: 'running' },
        },
      },
    }
    const mapped = mapCodexItem(itemParams, true)
    const card = mapped.events[0]
    expect(card).toMatchObject({
      type: 'tool_call',
      id: 'collab-spawn-1',
      status: 'running',
      childRef: 'thr-child-1',
    })
    expect(card && card.type === 'tool_call' ? card.durationMs : undefined).toBeUndefined()

    if (card?.type === 'tool_call') {
      tracker.trackRunningCollabCard(card, itemParams, Date.now() - 50)
    }
    tracker.handleNotification('thr-child-1', 'turn/completed', {
      turn: { id: 't-1', status: 'completed' },
    })

    const finalCard = emitted.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'collab-spawn-1',
    )
    expect(finalCard).toMatchObject({ status: 'succeeded', childRef: 'thr-child-1' })
    expect(typeof finalCard?.durationMs).toBe('number')
  })

  it('流式 send_message 首次无 rawInput、后续 update 补齐 Recipient 时仍准确唤醒已完成子代理且不重复触发', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'reviewer',
      role: 'Code Reviewer',
      spawnStepIndex: 10,
    })
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 12,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-03T01:00:00Z',
        content: '首轮审查完成',
      },
    ])

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    // 启动并完成子代理首轮
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_stream_wake',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { TypeName: 'reviewer', Role: 'Code Reviewer' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    await tracker.pollSubagentsOnce()
    expect(
      events
        .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A)
        .at(-1)?.status,
    ).toBe('succeeded')

    // 1. 首次 send_message 流式事件 rawInput 为空
    tracker.handleUpdate(
      {
        toolCallId: 'call_send_stream',
        name: 'send_message',
        kind: 'other',
        status: 'in_progress',
        rawInput: {},
      },
      cb,
    )
    expect(
      events
        .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A)
        .at(-1)?.status,
    ).toBe('succeeded')

    // 2. 后续 update 补齐 Recipient，子代理必须被唤醒回 running
    tracker.handleUpdate(
      {
        toolCallId: 'call_send_stream',
        name: 'send_message',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Recipient: CHILD_A, Message: '请复查第二批改动' },
      },
      cb,
    )
    const afterWake = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A,
    )
    expect(afterWake.at(-1)?.status).toBe('running')
    const countAfterWake = afterWake.length

    // 3. 终态 update 不应重复触发 noteMessageToChild
    tracker.handleUpdate(
      {
        toolCallId: 'call_send_stream',
        name: 'send_message',
        kind: 'other',
        status: 'completed',
        rawInput: { Recipient: CHILD_A, Message: '请复查第二批改动' },
      },
      cb,
    )
    const afterDone = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.childRef === CHILD_A,
    )
    expect(afterDone).toHaveLength(countAfterWake)
  })

  it('Swarm Worker 正常产出后被 kill 标为 cancelled 并带权威 stepCount；尾部有 ERROR 时仍标 failed', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'worker',
      role: 'Swarm Worker A',
      state: 'SUBAGENT_STATE_RUNNING',
      spawnStepIndex: 1,
    })
    await writeChildTranscript(brainRoot, CHILD_A, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'read_file' }, { name: 'run_command' }],
      },
      {
        step_index: 2,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [{ name: 'post_board' }],
        content: '已完成调研并发布结论',
      },
    ])

    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_swarm_a',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { TypeName: 'worker', Role: 'Swarm Worker A' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    // 首轮轮询应增量统计到 3 步并推送更新
    await tracker.pollSubagentsOnce()
    const mid = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_swarm_a')
      .at(-1)
    expect(mid?.status).toBe('running')
    expect(mid?.detail && 'stepCount' in mid.detail ? mid.detail.stepCount : undefined).toBe(3)

    // Coordinator 正常 kill 回收
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'worker',
      role: 'Swarm Worker A',
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 1,
    })
    await tracker.pollSubagentsOnce()
    const killedClean = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_swarm_a')
      .at(-1)
    expect(killedClean?.status).toBe('cancelled')
    expect(killedClean?.detail && 'stepCount' in killedClean.detail ? killedClean.detail.stepCount : undefined).toBe(3)

    // 另一子代理 killed 但 transcript 尾部存在 ERROR → 仍定性为 failed
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'worker',
      role: 'Swarm Worker B',
      state: 'SUBAGENT_STATE_KILLED',
      spawnStepIndex: 2,
    })
    await writeChildTranscript(brainRoot, CHILD_B, [
      {
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        status: 'ERROR',
        tool_calls: [{ name: 'run_command' }],
        content: '上游超时错误',
      },
    ])
    tracker.handleUpdate(
      {
        toolCallId: 'call_swarm_b',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { TypeName: 'worker', Role: 'Swarm Worker B' },
        rawOutput: { conversationId: CHILD_B },
      },
      cb,
    )
    await tracker.pollSubagentsOnce()
    const killedErr = events
      .filter((e): e is Extract<AdapterEvent, { type: 'tool_call' }> => e.type === 'tool_call' && e.id === 'call_swarm_b')
      .at(-1)
    expect(killedErr?.status).toBe('failed')
    expect(killedErr?.output).toContain('上游超时错误')
    expect(killedErr?.detail && 'stepCount' in killedErr.detail ? killedErr.detail.stepCount : undefined).toBe(1)

    // 历史回放 enrichAgySubagentEvents 同步补齐权威 stepCount（含已有 childRef）
    const replayed = enrichAgySubagentEvents(PARENT_ID, [
      {
        seq: 1,
        event: {
          type: 'tool_call' as const,
          id: 'replay-a',
          name: 'invoke_subagent',
          status: 'cancelled' as const,
          summary: '委派子任务 Swarm Worker A',
          kind: 'task',
          childRef: CHILD_A,
          detail: { description: 'Swarm Worker A', subagentType: 'worker' },
        },
      },
    ])
    const ev0 = replayed[0]?.event
    expect(ev0?.type === 'tool_call' && ev0.detail && 'stepCount' in ev0.detail ? ev0.detail.stepCount : undefined).toBe(3)
  })

  it('update_steps 映射为 kind: steps 并带进度摘要，parseAgyPlanEntries 不再将 skipped/failed 降级为 pending', () => {
    const pres = toolPresentation(
      {
        name: 'update_steps',
        kind: 'other',
        title: '',
        rawInput: {
          steps: [
            { title: '调研代码', status: 'done' },
            { title: '实现修复', status: 'in_progress' },
            { title: '跳过步骤', status: 'skipped' },
            { title: '失败步骤', status: 'failed' },
          ],
        },
        path: undefined,
        startedAt: 0,
        reported: undefined,
      },
      undefined,
      undefined,
    )
    expect(pres).toEqual({ kind: 'steps', summary: '执行步骤 · 1/4 · 实现修复' })

    const parsed = parseAgyPlanEntries([
      { title: '调研代码', status: 'done' },
      { title: '实现修复', status: 'in_progress' },
      { title: '跳过步骤', status: 'skipped' },
      { title: '失败步骤', status: 'failed' },
      { title: '等待步骤', status: 'pending' },
    ])
    expect(parsed.map(item => item.status)).toEqual([
      'completed',
      'in_progress',
      'cancelled',
      'cancelled',
      'pending',
    ])
  })

  it('迟到终态子工具严禁复活已终态父子代理，但运行中子工具可正常唤醒', async () => {
    const brainRoot = await setupBrainRoot()
    await writeSubagentMeta(brainRoot, CHILD_A, { typeName: 'self', role: 'Auditor' })
    let now = 1_000
    const tracker = new AgyToolTracker({ pollIntervalMs: 60_000, now: () => now })
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_a',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { TypeName: 'self', Role: 'Auditor' },
      },
      cb,
    )
    tracker.handleUpdate({ toolCallId: 'call_a', name: 'invoke_subagent', status: 'completed' }, cb)
    await writeChildTranscript(brainRoot, CHILD_A, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '已完成审计' },
    ])
    await tracker.pollSubagentsOnce()
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_a').at(-1)).toMatchObject({
      status: 'succeeded',
    })

    // 迟到的终态子工具（completed / failed）不得复活 call_a
    const countAfterDone = events.filter(e => e.type === 'tool_call' && e.id === 'call_a').length
    tracker.handleUpdate(
      { toolCallId: `${CHILD_A}:late_send_msg`, name: 'send_message', status: 'completed' },
      cb,
    )
    tracker.handleUpdate(
      { toolCallId: `${CHILD_A}:late_fail_tool`, name: 'run_command', status: 'failed' },
      cb,
    )
    now += 40 * 60_000
    await tracker.pollSubagentsOnce()
    const callAEvents = events.filter(e => e.type === 'tool_call' && e.id === 'call_a')
    expect(callAEvents).toHaveLength(countAfterDone)
    expect(callAEvents.at(-1)).toMatchObject({ status: 'succeeded' })

    // 收到新的 in_progress 子工具则正常唤醒为 running
    tracker.handleUpdate(
      { toolCallId: `${CHILD_A}:new_run`, name: 'read_file', status: 'in_progress' },
      cb,
    )
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_a').at(-1)).toMatchObject({
      status: 'running',
    })
  })

  it('bindChild 替换 synthetic 时补发收敛事件，ReconstructedChat.runningTools 零幽灵残留', async () => {
    const brainRoot = await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const state = reconstructChat(
      {
        chatId: 'chat-bind-sync',
        engine: 'agy',
        cwd: '/repo',
        mode: 'bypassPermissions',
        createdAt: '2026-12-30T00:00:00.000Z',
        updatedAt: '2026-12-30T00:00:00.000Z',
        configRev: 0,
        baseSeq: 0,
        hostInstances: [],
        pendingNativeConfirms: [],
      },
      [],
    )
    const events: AdapterEvent[] = []
    const cb: AgyToolUpdateCallbacks = {
      ...createCallbacks(events),
      emit: event => {
        events.push(event)
        if (event.type === 'tool_call') applyChatStateEvent(state, event as ChatStreamEvent)
      },
    }

    // 1. 早到子工具触发 synthetic 记录
    tracker.handleUpdate(
      { toolCallId: `${CHILD_A}:early_1`, name: 'read_file', kind: 'read', status: 'completed' },
      cb,
    )
    expect(state.runningTools.has(`agy-subagent-${CHILD_A}`)).toBe(true)

    // 2. 真实 invoke_subagent 绑定同 childConvId：旧 synthetic 必须收到终态收敛，runningTools 仅剩真实卡片
    tracker.handleUpdate(
      {
        toolCallId: 'call_real_a',
        name: 'invoke_subagent',
        status: 'completed',
        rawInput: { Role: 'Real Worker' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    expect(state.runningTools.has(`agy-subagent-${CHILD_A}`)).toBe(false)
    expect([...state.runningTools.keys()]).toEqual(['call_real_a'])
    expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
      runningSubagents: 1,
      runningBgTasks: 0,
    })

    // 3. 完成后彻底归零
    await writeChildTranscript(brainRoot, CHILD_A, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: 'done' },
    ])
    await tracker.pollSubagentsOnce()
    expect(state.runningTools.size).toBe(0)
    expect(countRunningTasks(state.runningTools, 'idle')).toEqual({
      runningSubagents: 0,
      runningBgTasks: 0,
    })
  })

  it.each([
    [
      'PLANNER_RESPONSE(finish) + GENERIC(DONE) → succeeded',
      [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [{ name: 'finish', args: { summary: '工作流子代理结果' } }],
        },
        { step_index: 2, type: 'GENERIC', status: 'DONE' },
      ],
      'succeeded',
      '工作流子代理结果',
    ],
    [
      'PLANNER_RESPONSE(CANCELED) 美式拼写 → cancelled',
      [{ step_index: 1, type: 'PLANNER_RESPONSE', status: 'CANCELED', content: '用户取消' }],
      'cancelled',
      '用户取消',
    ],
    [
      'GENERIC(ERROR) → failed',
      [{ step_index: 1, type: 'GENERIC', status: 'ERROR', content: '执行异常' }],
      'failed',
      '执行异常',
    ],
    [
      'GENERIC(CANCELED) → cancelled',
      [{ step_index: 1, type: 'GENERIC', status: 'CANCELED', content: '已中断' }],
      'cancelled',
      '已中断',
    ],
  ] as const)('终态协议对齐：%s', async (_label, transcriptLines, expectedStatus, expectedOutput) => {
    const brainRoot = await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_proto',
        name: 'invoke_subagent',
        status: 'completed',
        rawInput: { Role: 'Proto Worker' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    await writeChildTranscript(brainRoot, CHILD_A, transcriptLines as unknown as Record<string, unknown>[])
    await tracker.pollSubagentsOnce()
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_proto').at(-1)).toMatchObject({
      status: expectedStatus,
      output: expectedOutput,
    })
  })

  it('超过 128 KiB 的超长末行自动扩窗收敛，且半行 tail===undefined 不污染 mtime/size 缓存', async () => {
    const brainRoot = await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    tracker.handleUpdate(
      {
        toolCallId: 'call_big',
        name: 'invoke_subagent',
        status: 'completed',
        rawInput: { Role: 'Big Output Worker' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    const dir = join(brainRoot, CHILD_A, '.system_generated', 'logs')
    await mkdir(dir, { recursive: true })
    const transcriptPath = join(dir, 'transcript.jsonl')
    // 先写入不完整半行：pollOnce 不应把其缓存为 unchanged
    await writeFile(transcriptPath, '{"step_index":1,"type":"PLANNER_RESPONSE"', 'utf8')
    await tracker.pollSubagentsOnce()
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_big').at(-1)).toMatchObject({
      status: 'running',
    })

    // 再写入 >180 KiB 单行 DONE（超越默认 128 KiB 尾窗），必须自动扩窗并收敛为 succeeded
    const longContent = 'A'.repeat(180 * 1024)
    await writeFile(
      transcriptPath,
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: longContent }) + '\n',
      'utf8',
    )
    await tracker.pollSubagentsOnce()
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_big').at(-1)).toMatchObject({
      status: 'succeeded',
    })
  })

  it('pollOnce 惰性回填落盘 descriptor 元数据，且 manage_subagents(kill/kill_all) 主动结算', async () => {
    const brainRoot = await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = createCallbacks(events)

    // 无 descriptor 到达孤立子工具：不生成 "委派子任务 子代理任务"
    tracker.handleUpdate(
      { toolCallId: `${CHILD_A}:step_1`, name: 'read_file', kind: 'read', status: 'in_progress' },
      cb,
    )
    const initialSynthetic = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === `agy-subagent-${CHILD_A}`,
    )
    expect(initialSynthetic?.summary).not.toContain('委派子任务 子代理任务')

    // descriptor 延迟落盘后，pollOnce 惰性回填 role / typeName / summary / detail
    await writeSubagentMeta(brainRoot, CHILD_A, { typeName: 'research', role: '架构排查专家' })
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === `agy-subagent-${CHILD_A}`).at(-1),
    ).toMatchObject({
      status: 'running',
      summary: '架构排查专家',
      detail: { description: '架构排查专家', subagentType: 'research' },
    })

    // 再启动一个子代理 B，测试 manage_subagents(kill) 精准结算 A，再 kill_all 结算 B
    tracker.handleUpdate(
      {
        toolCallId: 'call_b',
        name: 'invoke_subagent',
        status: 'completed',
        rawInput: { Role: 'Worker B' },
        rawOutput: { conversationId: CHILD_B },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'ctrl_kill_a',
        name: 'manage_subagents',
        status: 'completed',
        rawInput: { Action: 'kill', ConversationIds: [CHILD_A] },
      },
      cb,
    )
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === `agy-subagent-${CHILD_A}`).at(-1),
    ).toMatchObject({ status: 'cancelled' })
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_b').at(-1)).toMatchObject({
      status: 'running',
    })

    tracker.handleUpdate(
      {
        toolCallId: 'ctrl_kill_all',
        name: 'manage_subagents',
        status: 'completed',
        rawInput: { Action: 'kill_all' },
      },
      cb,
    )
    expect(events.filter(e => e.type === 'tool_call' && e.id === 'call_b').at(-1)).toMatchObject({
      status: 'cancelled',
    })
  })
})
