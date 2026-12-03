import { mkdir, mkdtemp, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ChatStreamEvent } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { AdapterEvent } from '../../contracts.js'
import { isValidAgyConversationId, resolveAgyBrainDir } from '../../shared/planEnv.js'
import {
  clearAgyChildHistoryCache,
  parseAgyTranscriptEntries,
  readAgyChildHistory,
} from './childHistory.js'
import {
  enrichAgySubagentEvents,
  readChildTranscriptTailAsync,
  readSingleSubagentDescriptorSync,
} from './subagentDisk.js'
import { AgyToolTracker, type AgyToolUpdateCallbacks } from './tools.js'

const PARENT_ID = 'a197f71d-87cf-4d5d-9bb6-a31157d4c291'
const CHILD_A = '1f86db8f-a5f3-4884-bb0f-97f5e0165b41'
const CHILD_B = '2b93dd17-297a-43b3-a652-fb71c5574b12'

const tempDirs: string[] = []
const trackers: AgyToolTracker[] = []
let savedBrainRoot: string | undefined
let brainRootOverridden = false

async function setupBrainRoot(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'agy-subagent-sec-'))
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
  meta: { typeName: string; role: string; state?: string; spawnStepIndex?: number; mtimeMs?: number },
): Promise<void> {
  const filePath = join(brainRoot, PARENT_ID, '.system_generated', 'subagents', `${childId}.json`)
  await writeFile(
    filePath,
    JSON.stringify({
      conversationId: childId,
      subagentDescriptor: { typeName: meta.typeName, role: meta.role },
      state: meta.state ?? 'SUBAGENT_STATE_ALIVE',
      spawnStepIndex: meta.spawnStepIndex ?? 10,
    }),
    'utf8',
  )
  if (meta.mtimeMs !== undefined) {
    const sec = meta.mtimeMs / 1000
    await utimes(filePath, sec, sec)
  }
}

async function writeChildTranscript(
  brainRoot: string,
  childId: string,
  lines: Record<string, unknown>[],
): Promise<string> {
  const dir = join(brainRoot, childId, '.system_generated', 'logs')
  await mkdir(dir, { recursive: true })
  const filePath = join(dir, 'transcript.jsonl')
  await writeFile(filePath, lines.map(item => JSON.stringify(item)).join('\n') + '\n', 'utf8')
  return filePath
}

function makeCallbacks(
  events: AdapterEvent[],
  onFirstSeen = vi.fn(),
): AgyToolUpdateCallbacks {
  return {
    sessionId: PARENT_ID,
    redact: text => text,
    redactDetail: detail => detail,
    onFirstSeen,
    onTodo: () => undefined,
    onQuestion: () => undefined,
    emit: event => events.push(event),
  }
}

afterEach(async () => {
  clearAgyChildHistoryCache()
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

describe('agy subagents security, anti-stuck lifecycle, tail IO & pagination enrichment', () => {
  it('rejects path traversal IDs and symlinks in resolveAgyBrainDir, readSingleSubagentDescriptorSync and readAgyChildHistory', async () => {
    const brainRoot = await setupBrainRoot()
    for (const badId of ['', '../etc', 'a/b', 'a\\b', '-leading', '.hidden', 'a'.repeat(129), 'foo bar']) {
      expect(isValidAgyConversationId(badId)).toBe(false)
      expect(resolveAgyBrainDir(badId)).toBeUndefined()
      expect(readSingleSubagentDescriptorSync(PARENT_ID, badId)).toBeUndefined()
    }

    // 符号链接 descriptor 必须被拒绝
    const outsideDir = await mkdtemp(join(tmpdir(), 'agy-outside-'))
    tempDirs.push(outsideDir)
    const outsideJson = join(outsideDir, 'secret.json')
    await writeFile(
      outsideJson,
      JSON.stringify({ conversationId: CHILD_A, subagentDescriptor: { role: 'Secret' } }),
      'utf8',
    )
    await symlink(
      outsideJson,
      join(brainRoot, PARENT_ID, '.system_generated', 'subagents', `${CHILD_A}.json`),
    )
    expect(readSingleSubagentDescriptorSync(PARENT_ID, CHILD_A)).toBeUndefined()

    // 符号链接 transcript.jsonl 必须被拒绝
    const outsideTranscript = join(outsideDir, 'transcript.jsonl')
    await writeFile(
      outsideTranscript,
      JSON.stringify({ id: 'u1', role: 'user', text: 'secret', timestamp: '2026-01-01T00:00:00Z' }) + '\n',
      'utf8',
    )
    await mkdir(join(brainRoot, CHILD_B, '.system_generated', 'logs'), { recursive: true })
    await symlink(
      outsideTranscript,
      join(brainRoot, CHILD_B, '.system_generated', 'logs', 'transcript.jsonl'),
    )
    expect(await readAgyChildHistory({ childRef: CHILD_B })).toEqual({ messages: [] })
  })

  it('binds early child tool to matching unbound invoke_subagent instead of creating duplicate synthetic card', async () => {
    await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = makeCallbacks(events)

    // 先注册 invoke_subagent（磁盘 descriptor 尚未落盘）
    tracker.handleUpdate(
      {
        toolCallId: 'call_spawn_early',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Role: 'Auditor', TypeName: 'self' },
      },
      cb,
    )

    // 子工具抢先到达：唯一未绑定 invoke_subagent 应直接接管，绝不合成 agy-subagent-<childId>
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_read_1`,
        name: 'read_file',
        kind: 'read',
        status: 'in_progress',
        rawInput: { Path: '/w/a.ts' },
      },
      cb,
    )

    const syntheticEvents = events.filter(
      e => e.type === 'tool_call' && e.id.startsWith('agy-subagent-'),
    )
    expect(syntheticEvents).toHaveLength(0)

    const childTool = events.find(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === `${CHILD_A}:call_read_1`,
    )
    expect(childTool?.parentId).toBe('call_spawn_early')

    const parentUpdate = events
      .filter(
        (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
          e.type === 'tool_call' && e.id === 'call_spawn_early',
      )
      .at(-1)
    expect(parentUpdate?.childRef).toBe(CHILD_A)
  })

  it('merges prior synthetic record on bindChild, ignores duplicate completed updates, and emits initial running for direct-completed spawn', async () => {
    const brainRoot = await setupBrainRoot()
    const tracker = new AgyToolTracker(60_000)
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const onFirstSeen = vi.fn()
    const cb = makeCallbacks(events, onFirstSeen)

    // 1. 孤立早到子工具先创建 synthetic 记录
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_early_read`,
        name: 'read_file',
        kind: 'read',
        status: 'completed',
      },
      cb,
    )
    expect(events.some(e => e.type === 'tool_call' && e.id === `agy-subagent-${CHILD_A}`)).toBe(true)

    // 2. 随后真实 invoke_subagent 直达 completed 且带出 childRef：必须合并清理旧 synthetic 并发出初始 running 事件
    tracker.handleUpdate(
      {
        toolCallId: 'call_direct_done',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { Role: 'Fast Worker' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    const directEvents = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.id === 'call_direct_done',
    )
    expect(directEvents).toHaveLength(1)
    expect(directEvents[0]).toMatchObject({ status: 'running', childRef: CHILD_A })

    // 3. 重复 completed 更新必须被忽略（不再触发 onFirstSeen，也不再发新事件）
    const countBefore = events.length
    const seenBefore = onFirstSeen.mock.calls.length
    tracker.handleUpdate(
      {
        toolCallId: 'call_direct_done',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    expect(events.length).toBe(countBefore)
    expect(onFirstSeen.mock.calls.length).toBe(seenBefore)

    // 4. 写入 transcript 终态后，旧 synthetic 已被清理，仅真实卡片收敛为 succeeded（不会出现重复终态事件）
    await writeChildTranscript(brainRoot, CHILD_A, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '合并后完成' },
    ])
    await tracker.pollSubagentsOnce()
    const finalSucceeded = events.filter(
      (e): e is Extract<AdapterEvent, { type: 'tool_call' }> =>
        e.type === 'tool_call' && e.status === 'succeeded' && e.childRef === CHILD_A,
    )
    expect(finalSucceeded).toHaveLength(1)
    expect(finalSucceeded[0]?.id).toBe('call_direct_done')
  })

  it('prevents stuck running via activeChildTools stale timeout, descriptor IDLE/COMPLETED fallback, unbound timeout, and send_message first-seen baseline', async () => {
    const brainRoot = await setupBrainRoot()
    let clockMs = Date.parse('2026-06-01T10:00:00.000Z')
    const tracker = new AgyToolTracker({
      pollIntervalMs: 60_000,
      activeChildToolStaleMs: 5_000,
      unboundTimeoutMs: 10_000,
      descriptorIdleGraceMs: 2_000,
      now: () => clockMs,
    })
    trackers.push(tracker)
    const events: AdapterEvent[] = []
    const cb = makeCallbacks(events)

    // A. 未绑定超时收敛
    tracker.handleUpdate(
      {
        toolCallId: 'call_unbound',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Role: 'Ghost Worker' },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: 'call_unbound',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
      },
      cb,
    )
    clockMs += 15_000
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_unbound').at(-1),
    ).toMatchObject({ status: 'failed' })

    // B. 活跃子工具卡死超过 stale 宽限后，允许正常按 transcript 结算
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'self',
      role: 'Stuck Tool Worker',
      state: 'SUBAGENT_STATE_ALIVE',
      mtimeMs: clockMs,
    })
    tracker.handleUpdate(
      {
        toolCallId: 'call_stuck_tool',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Role: 'Stuck Tool Worker' },
        rawOutput: { conversationId: CHILD_A },
      },
      cb,
    )
    tracker.handleUpdate(
      {
        toolCallId: `${CHILD_A}:call_hung_cmd`,
        name: 'run_command',
        kind: 'execute',
        status: 'in_progress',
      },
      cb,
    )
    await writeChildTranscript(brainRoot, CHILD_A, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '已结束但子工具丢了终态事件' },
    ])
    // 宽限期内不结算
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_stuck_tool').at(-1),
    ).toMatchObject({ status: 'running' })

    // 超过 activeChildToolStaleMs 后自动清理僵尸子工具并结算
    clockMs += 6_000
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_stuck_tool').at(-1),
    ).toMatchObject({ status: 'succeeded', output: '已结束但子工具丢了终态事件' })

    // C. descriptor 进入终态 SUBAGENT_STATE_IDLE 时即使没有新 transcript 也能兜底收敛
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'self',
      role: 'Idle Worker',
      state: 'SUBAGENT_STATE_IDLE',
      mtimeMs: clockMs,
    })
    tracker.handleUpdate(
      {
        toolCallId: 'call_idle_worker',
        name: 'invoke_subagent',
        kind: 'other',
        status: 'completed',
        rawInput: { Role: 'Idle Worker' },
        rawOutput: { conversationId: CHILD_B },
      },
      cb,
    )
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_idle_worker').at(-1),
    ).toMatchObject({ status: 'succeeded', childRef: CHILD_B })

    // D. send_message 仅在首次出现时记录基线，completed 到达时不会把新写出的完成行误作旧基线
    tracker.handleUpdate(
      {
        toolCallId: 'call_send_1',
        name: 'send_message',
        kind: 'other',
        status: 'in_progress',
        rawInput: { Recipient: CHILD_A, Message: '继续' },
      },
      cb,
    )
    await writeChildTranscript(brainRoot, CHILD_A, [
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', content: '已结束但子工具丢了终态事件' },
      { step_index: 2, type: 'PLANNER_RESPONSE', status: 'DONE', content: '第二轮立刻完成' },
    ])
    tracker.handleUpdate(
      {
        toolCallId: 'call_send_1',
        name: 'send_message',
        kind: 'other',
        status: 'completed',
        rawInput: { Recipient: CHILD_A, Message: '继续' },
      },
      cb,
    )
    await tracker.pollSubagentsOnce()
    expect(
      events.filter(e => e.type === 'tool_call' && e.id === 'call_stuck_tool').at(-1),
    ).toMatchObject({ status: 'succeeded', output: '第二轮立刻完成' })
  })

  it('reads large transcript tail via bounded async window, caches childHistory by (mtimeMs, size), and marks CANCELLED as failed', async () => {
    const brainRoot = await setupBrainRoot()
    const bigLines: Record<string, unknown>[] = []
    for (let i = 0; i < 60; i += 1) {
      bigLines.push({
        step_index: i,
        type: 'USER_INPUT',
        content: `padding-${i}-${'z'.repeat(3000)}`,
        created_at: '2026-06-01T10:00:00Z',
      })
    }
    bigLines.push({
      step_index: 99,
      type: 'PLANNER_RESPONSE',
      status: 'CANCELLED',
      tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 99' } }],
      content: '已取消执行',
      created_at: '2026-06-01T10:05:00Z',
    })
    const transcriptPath = await writeChildTranscript(brainRoot, CHILD_A, bigLines)

    // 1. 超过 128 KiB 的 transcript 通过尾部窗口异步读取准确解析最后一行
    const tailRes = await readChildTranscriptTailAsync(CHILD_A, { windowBytes: 16 * 1024 })
    expect(tailRes.kind).toBe('read')
    if (tailRes.kind === 'read') {
      expect(tailRes.tail?.last.step_index).toBe(99)
      expect(tailRes.tail?.last.status).toBe('CANCELLED')

      // 相同 mtimeMs & size 直接命中 unchanged（零读盘）
      const unchanged = await readChildTranscriptTailAsync(CHILD_A, {
        knownMtimeMs: tailRes.mtimeMs,
        knownSize: tailRes.size,
      })
      expect(unchanged.kind).toBe('unchanged')
    }

    // 2. parseAgyTranscriptEntries 将 CANCELLED 标记为 failed
    const parsedCancelled = parseAgyTranscriptEntries(
      JSON.stringify({
        step_index: 99,
        type: 'PLANNER_RESPONSE',
        status: 'CANCELLED',
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'sleep 99' } }],
      }),
    )
    const toolEv = parsedCancelled[0]?.events.find(e => e.type === 'tool_call')
    expect(toolEv && toolEv.type === 'tool_call' ? toolEv.status : undefined).toBe('failed')

    // 3. readAgyChildHistory 体积上限保护（仅保留尾部窗口内条目）及短时缓存复用/失效
    const bounded = await readAgyChildHistory({ childRef: CHILD_A, maxBytes: 16 * 1024 })
    expect(bounded.messages.length).toBeLessThan(10)
    expect(bounded.messages.at(-1)?.text).toBe('已取消执行')

    const cachedAgain = await readAgyChildHistory({ childRef: CHILD_A, maxBytes: 16 * 1024 })
    expect(cachedAgain.messages).toEqual(bounded.messages)

    // 更新文件内容与 mtime 后缓存自动失效
    await writeFile(
      transcriptPath,
      JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'fresh turn' }) + '\n',
      'utf8',
    )
    const nextSec = Date.now() / 1000 + 5
    await utimes(transcriptPath, nextSec, nextSec)
    const refreshed = await readAgyChildHistory({ childRef: CHILD_A, maxBytes: 16 * 1024 })
    expect(refreshed.messages.map(m => m.text)).toEqual(['fresh turn'])
  })

  it('enrichAgySubagentEvents avoids cross-page misbinding of same-role subagents using globalEntries and timestamps', async () => {
    const brainRoot = await setupBrainRoot()
    const t1 = Date.parse('2026-06-01T08:00:00.000Z')
    const t2 = Date.parse('2026-06-01T09:00:00.000Z')
    await writeSubagentMeta(brainRoot, CHILD_A, {
      typeName: 'phase-reviewer',
      role: 'Code Reviewer',
      spawnStepIndex: 10,
      mtimeMs: t1,
    })
    await writeSubagentMeta(brainRoot, CHILD_B, {
      typeName: 'phase-reviewer',
      role: 'Code Reviewer',
      spawnStepIndex: 40,
      mtimeMs: t2,
    })

    const page1: Array<{ seq: number; event: ChatStreamEvent }> = [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { id: 'u1', role: 'user', text: 'first review', at: '2026-06-01T08:00:00.000Z' },
        },
      },
      {
        seq: 2,
        event: {
          type: 'tool_call',
          id: 'call_rev_1',
          name: 'invoke_subagent',
          status: 'succeeded',
          summary: '委派子任务 Code Reviewer',
          kind: 'task',
          detail: { description: 'Code Reviewer', subagentType: 'phase-reviewer' },
        },
      },
    ]
    const page2: Array<{ seq: number; event: ChatStreamEvent }> = [
      {
        seq: 10,
        event: {
          type: 'message',
          message: { id: 'u2', role: 'user', text: 'second review', at: '2026-06-01T09:00:00.000Z' },
        },
      },
      {
        seq: 11,
        event: {
          type: 'tool_call',
          id: 'call_rev_2',
          name: 'invoke_subagent',
          status: 'succeeded',
          summary: '委派子任务 Code Reviewer',
          kind: 'task',
          detail: { description: 'Code Reviewer', subagentType: 'phase-reviewer' },
        },
      },
    ]

    // 1. 通过 globalEntries 全局分配：page2 精准绑定 CHILD_B，绝不错绑到旧 CHILD_A
    const enrichedWithGlobal = enrichAgySubagentEvents(PARENT_ID, page2, {
      globalEntries: [...page1, ...page2],
    })
    const toolWithGlobal = enrichedWithGlobal.find(e => e.event.type === 'tool_call')?.event
    expect(toolWithGlobal?.type === 'tool_call' ? toolWithGlobal.childRef : undefined).toBe(CHILD_B)

    // 2. 即使不传 globalEntries，仅凭 page2 邻近消息时间（09:00）也能匹配更接近的 CHILD_B
    const enrichedByTime = enrichAgySubagentEvents(PARENT_ID, page2)
    const toolByTime = enrichedByTime.find(e => e.event.type === 'tool_call')?.event
    expect(toolByTime?.type === 'tool_call' ? toolByTime.childRef : undefined).toBe(CHILD_B)

    // 3. 传入 claimedChildIds 同样跳过已被前页占用的 CHILD_A
    const enrichedByClaimed = enrichAgySubagentEvents(
      PARENT_ID,
      [page2[1]!],
      { claimedChildIds: new Set([CHILD_A]) },
    )
    const toolByClaimed = enrichedByClaimed[0]?.event
    expect(toolByClaimed?.type === 'tool_call' ? toolByClaimed.childRef : undefined).toBe(CHILD_B)
  })
})
