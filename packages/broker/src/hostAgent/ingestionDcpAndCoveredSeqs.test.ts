import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { HostAgentTranscriptEntry } from '@starhive/protocol'
import { afterEach, describe, expect, it } from 'vitest'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import { silentLogger } from '../log.js'
import { buildPrunedLlmMessages } from './contextPruner.js'
import { selectIdleCompressionRanges } from './idleCompression.js'
import { runHostAgentLoop } from './loop.js'
import { HostAgentManager } from './manager.js'
import { extractCompactLiveBoardSnapshot } from './stateDelta.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './store.js'
import {
  ActiveWindowToolIndex,
  DETAIL_INGESTION_MAX_CHARS,
  ERROR_INGESTION_MAX_CHARS,
  SNAPSHOT_INGESTION_MAX_CHARS,
  compactErroredToolCallInput,
  ingestToolResult,
} from './toolResultIngestion.js'
import type { HostToolDefinition, LlmMessage, LlmStreamResponse, LlmToolCall } from './types.js'
import {
  appendWireTurnToFile,
  buildWireTurnSeqOwnership,
  materializeWireTurns,
  pruneWireJournalForCompressionsInFile,
  readWireJournalFromFile,
  type HostWireTurnRecord,
  type MaterializedWireTurn,
} from './wireJournal.js'

const MOCK_ROUTE: ResolvedHostLlmRoute = {
  providerId: 'mock',
  providerName: 'mock',
  protocol: 'anthropic-messages',
  endpointUrl: 'http://127.0.0.1:9999/v1/messages',
  apiKey: 'test-key',
  model: 'claude-test',
  contextWindow: 200_000,
}

const EMPTY_BOARD_SNAPSHOT = extractCompactLiveBoardSnapshot({
  generatedAt: '2026-12-31T10:00:00.000Z',
  scope: { kind: 'device' },
  activeTasks: [],
  pendingDecisions: [],
  enabledCronsCount: 0,
})

const tempDirs: string[] = []
function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeCall(callId: string, name: string, input: Record<string, unknown>): LlmToolCall {
  return { callId, name, input, rawInputJson: JSON.stringify(input) }
}

describe('Phase 1 AC-P1-1: 写入前确定性工具瘦身（Ingestion-time DCP）', () => {
  it('对 snapshot / detail / error 执行按类型结构化瘦身、外置回溯提示与报错大入参精简', () => {
    // 1. snapshot 超大数组：剥离空字段与 generatedAt，保留完整前 N 项 + 明确过滤指引
    const bigSnapshot = Array.from({ length: 40 }, (_, i) => ({
      chatId: `task-${i}`,
      hostId: 'device',
      projectPath: `/repo/proj-${i}`,
      title: `任务标题 ${i} - 实现模块改造与回归验证`,
      turnState: 'running',
      generatedAt: '2026-12-31T10:00:00.000Z',
      blockedSummary: '',
      pendingQuestions: [],
      error: null,
      extra: {},
    }))
    const snapRes = ingestToolResult({
      call: makeCall('c-snap', 'get_state_snapshot', { section: 'tasks' }),
      rawText: JSON.stringify(bigSnapshot, null, 2),
      isError: false,
    })
    expect(snapRes.pruned).toBe(true)
    expect(snapRes.content.length).toBeLessThanOrEqual(SNAPSHOT_INGESTION_MAX_CHARS)
    expect(snapRes.content).toContain('已结构化收敛：共 40 项')
    expect(snapRes.content).toContain('projectPath/deviceId')
    expect(snapRes.content).not.toContain('"generatedAt"')
    expect(snapRes.content).not.toContain('"pendingQuestions"')

    // 2. detail 超大 JSON：复用 summarizeDetailToolOutput 提取关键字段头 + 头尾收敛 + textOffset 续读提示
    const bigDetail = {
      chatId: 't-detail-1',
      title: '排查缓存命中率',
      turnState: 'idle',
      pr: { number: 662, state: 'merged', ciState: 'passed' },
      pendingQuestions: [],
      lastAssistantText: `HEAD_MARKER_${'详情日志正文内容'.repeat(900)}_TAIL_MARKER`,
    }
    const detailRes = ingestToolResult({
      call: makeCall('c-det', 'get_task_detail', { chatId: 't-detail-1' }),
      rawText: JSON.stringify(bigDetail, null, 2),
      isError: false,
    })
    expect(detailRes.pruned).toBe(true)
    expect(detailRes.content.length).toBeLessThanOrEqual(DETAIL_INGESTION_MAX_CHARS)
    expect(detailRes.content).toContain('[关键字段摘要]')
    expect(detailRes.content).toContain('chatId=t-detail-1')
    expect(detailRes.content).toContain('PR#662(merged,CI:passed)')
    expect(detailRes.content).toContain('HEAD_MARKER_')
    expect(detailRes.content).toContain('_TAIL_MARKER')
    expect(detailRes.content).toContain('textOffset')

    // 3. 报错输出收敛 + 报错大入参精简
    const bigErr = `Error: validation failed\n\n\n\n${'at stackFrame (file.ts:1:1)\n'.repeat(120)}ROOT_CAUSE_TAIL`
    const errRes = ingestToolResult({
      call: makeCall('c-err', 'upsert_flow', { name: 'big-flow' }),
      rawText: bigErr,
      isError: true,
    })
    expect(errRes.pruned).toBe(true)
    expect(errRes.content.length).toBeLessThanOrEqual(ERROR_INGESTION_MAX_CHARS)
    expect(errRes.content).toContain('Error: validation failed')
    expect(errRes.content).toContain('ROOT_CAUSE_TAIL')
    expect(errRes.content).toContain('报错输出已收敛')

    const largeInputCall = makeCall('c-err-in', 'upsert_flow', {
      name: 'nightly',
      chatId: 't-99',
      body: 'X'.repeat(2_000),
    })
    const slimInput = compactErroredToolCallInput(largeInputCall)
    expect(slimInput).not.toBeNull()
    expect(slimInput!.rawInputJson.length).toBeLessThan(400)
    expect(slimInput!.input._prunedErrorInput).toBe(true)
    expect(slimInput!.rawInputJson).toContain('t-99')
  })

  it('在活跃窗口与当轮内对同参只读调用去重（忽略挥发 generatedAt）并返回轻量引用，同时报错大入参在入窗前精简且不改写历史前缀', async () => {
    const payloadA = JSON.stringify({
      generatedAt: '2026-12-31T10:00:00.000Z',
      activeTasksCount: 2,
      projectOverviews: [
        { projectPath: '/repo/alpha', vcsKind: 'git-remote', activeTasks: 2, hostId: 'device', extra: '' },
        { projectPath: '/repo/beta', vcsKind: 'git-local', activeTasks: 0, hostId: 'device', extra: null },
      ],
    })
    const payloadB = JSON.stringify({
      generatedAt: '2026-12-31T10:05:00.000Z',
      activeTasksCount: 2,
      projectOverviews: [
        { projectPath: '/repo/alpha', vcsKind: 'git-remote', activeTasks: 2, hostId: 'device', extra: '' },
        { projectPath: '/repo/beta', vcsKind: 'git-local', activeTasks: 0, hostId: 'device', extra: null },
      ],
    })

    // 模拟 Turn 1 已落入活跃窗口的工具轨迹（含状态基线）
    const firstSlim = ingestToolResult({
      call: makeCall('prev-snap', 'get_state_snapshot', { section: 'overview' }),
      rawText: payloadA,
      isError: false,
    })
    const initialMessages: LlmMessage[] = [
      { role: 'user', content: '【状态基线】\n活跃任务: 2\n\n第一轮查询' },
      {
        role: 'assistant',
        text: '',
        toolCalls: [makeCall('prev-snap', 'get_state_snapshot', { section: 'overview' })],
      },
      {
        role: 'user_tool_results',
        results: [{ callId: 'prev-snap', name: 'get_state_snapshot', content: firstSlim.content }],
      },
      { role: 'assistant', text: '第一轮完成', toolCalls: [] },
      { role: 'user', content: '第二轮再查一次并尝试写操作' },
    ]
    const initialSnapshot = JSON.stringify(initialMessages)

    let step = 0
    const capturedSteps: LlmMessage[][] = []
    const tools: HostToolDefinition[] = [
      {
        name: 'get_state_snapshot',
        description: 'snapshot',
        inputSchema: { type: 'object' },
        resultKind: 'snapshot',
        allowInEventTurn: true,
        execute: async () => ({ text: payloadB }),
      },
      {
        name: 'upsert_flow',
        description: 'mutate',
        inputSchema: { type: 'object' },
        resultKind: 'mutation',
        allowInEventTurn: false,
        execute: async () => ({ text: `校验失败：${'细节栈帧 '.repeat(350)}`, isError: true }),
      },
    ]

    const res = await runHostAgentLoop({
      hostId: 'device',
      scope: DEVICE_HOST_SCOPE,
      origin: 'user',
      route: MOCK_ROUTE,
      systemPrefix: 'SYS',
      initialMessages,
      tools,
      signal: new AbortController().signal,
      streamImpl: async (_route, req): Promise<LlmStreamResponse> => {
        capturedSteps.push(structuredClone(req.messages))
        step += 1
        if (step === 1) {
          return {
            text: '',
            toolCalls: [
              makeCall('c-dup', 'get_state_snapshot', { section: 'overview' }),
              makeCall('c-fail', 'upsert_flow', { name: 'nightly', script: 'S'.repeat(1_500) }),
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 300, outputTokens: 40 },
          }
        }
        return {
          text: '已复用前文快照并处理报错。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 400, outputTokens: 30 },
        }
      },
    })

    // 1. 历史前缀字节 100% 不可变
    expect(JSON.stringify(capturedSteps[0])).toBe(initialSnapshot)
    expect(JSON.stringify(capturedSteps[1]!.slice(0, initialMessages.length))).toBe(initialSnapshot)

    // 2. 同参只读去重命中前文 prev-snap + 报错大入参和报错输出在入窗前精简
    const step2Msgs = capturedSteps[1]!
    const newAssistant = step2Msgs[initialMessages.length]
    expect(newAssistant?.role).toBe('assistant')
    if (newAssistant?.role === 'assistant') {
      const failCall = newAssistant.toolCalls.find(c => c.callId === 'c-fail')
      expect(failCall?.rawInputJson.length).toBeLessThan(400)
      expect(failCall?.input._prunedErrorInput).toBe(true)
    }
    const newToolResults = step2Msgs[initialMessages.length + 1]
    expect(newToolResults?.role).toBe('user_tool_results')
    if (newToolResults?.role === 'user_tool_results') {
      const dupRes = newToolResults.results.find(r => r.callId === 'c-dup')
      expect(dupRes?.content).toContain('同参只读结果未变化')
      expect(dupRes?.content).toContain('callId=prev-snap')
      expect(dupRes?.content).toContain('最新状态基线/变更')
      const errRes = newToolResults.results.find(r => r.callId === 'c-fail')
      expect(errRes?.content.length).toBeLessThanOrEqual(ERROR_INGESTION_MAX_CHARS)
      expect(errRes?.content).toContain('报错输出已收敛')
    }
    // 3. prunedToolResults 准确计入（1 次去重 + 1 次报错裁剪）
    expect(res.prunedToolResults).toBe(2)

    // 4. 活跃窗口索引在被压缩移出后自动失效（不会引用不存在的 callId）
    const emptyIdx = new ActiveWindowToolIndex([{ role: 'user', content: '新窗口' }])
    const freshRes = ingestToolResult({
      call: makeCall('c-fresh', 'get_state_snapshot', { section: 'overview' }),
      rawText: payloadB,
      isError: false,
      activeIndex: emptyIdx,
    })
    expect(freshRes.deduped).toBe(false)
    expect(freshRes.content).toContain('activeTasksCount')
  })

  it('端到端 wireTurns 模式下 prunedToolResults 持久化并准确透出到 meta.compression，且跨轮前缀 100% 字节不变', async () => {
    const brokerRoot = makeTempDir('starhive-p1-e2e-dcp-')
    const captured: LlmMessage[][] = []
    let callIdx = 0

    const manager = new HostAgentManager({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => ['/repo/alpha', '/repo/beta'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      idleCompression: { enabled: false },
      turnRetry: { retryDelaysMs: [] },
      logger: silentLogger,
      streamImpl: async (_route, req) => {
        captured.push(structuredClone(req.messages))
        callIdx += 1
        // Turn 1 Step 1 & Turn 2 Step 1 均调用 get_state_snapshot(overview)
        if (callIdx === 1 || callIdx === 3) {
          return {
            text: '',
            toolCalls: [makeCall(`snap-${callIdx}`, 'get_state_snapshot', { section: 'overview' })],
            stopReason: 'tool_use',
            usage: { inputTokens: 300, outputTokens: 30 },
          }
        }
        return {
          text: `完成第 ${callIdx} 步`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 400, outputTokens: 20, cacheReadTokens: 200 },
        }
      },
    })

    try {
      const t1 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '查看概览 1')
      expect(t1.ok).toBe(true)
      const afterTurn1: LlmMessage[] = [
        ...captured[1]!,
        { role: 'assistant', text: '完成第 2 步', toolCalls: [] },
      ]

      const t2 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '再次查看概览 2')
      expect(t2.ok).toBe(true)

      // Turn 2 首步前缀与 Turn 1 结束时 100% 字节一致
      expect(captured[2]!.slice(0, afterTurn1.length)).toEqual(afterTurn1)

      // Turn 2 第二步应命中同参只读去重（引用 Turn 1 的 snap-1）
      const turn2ToolMsg = captured[3]!.findLast(m => m.role === 'user_tool_results')
      expect(turn2ToolMsg?.role).toBe('user_tool_results')
      if (turn2ToolMsg?.role === 'user_tool_results') {
        expect(turn2ToolMsg.results[0]?.content).toContain('同参只读结果未变化')
        expect(turn2ToolMsg.results[0]?.content).toContain('callId=snap-1')
      }

      // wire-journal.jsonl 持久化 prunedToolResults 与 coveredSeqs，且 buildPrunedLlmMessages 准确统计非零 prunedToolResults
      const wireTurns = manager.store.readWireJournal(DEVICE_HOST_ID)
      expect(wireTurns).toHaveLength(2)
      expect(wireTurns[0]!.coveredSeqs).toEqual([wireTurns[0]!.turnSeq, wireTurns[0]!.endSeq])
      expect(wireTurns[1]!.coveredSeqs).toEqual([wireTurns[1]!.turnSeq, wireTurns[1]!.endSeq])
      expect((wireTurns[0]!.prunedToolResults ?? 0) + (wireTurns[1]!.prunedToolResults ?? 0)).toBeGreaterThanOrEqual(2)

      const meta = manager.store.readMeta(DEVICE_HOST_ID)
      expect(meta?.compression.prunedToolResults).toBeGreaterThanOrEqual(2)
    } finally {
      manager.stop()
    }
  })
})

describe('Phase 1 AC-P1-2: wireTurn 精确覆盖 coveredSeqs 与并发 system_event 防吞噬', () => {
  it('并发穿插的 task.decision_resolved / task.auto_archived / host.zero_cache_alert 绝不被 [turnSeq..endSeq] 吞噬', () => {
    const transcript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-31T10:00:00.000Z', kind: 'user', text: '启动长耗时巡检' },
      { seq: 2, at: '2026-12-31T10:00:01.000Z', kind: 'system_event', source: 'task.decision_resolved', summary: '任务 t-1 决策已由用户确认解决' },
      { seq: 3, at: '2026-12-31T10:00:02.000Z', kind: 'system_event', source: 'task.auto_archived', summary: '任务 t-2 合并完成已自动归档' },
      { seq: 4, at: '2026-12-31T10:00:03.000Z', kind: 'system_event', source: 'host.zero_cache_alert', summary: 'Prompt Cache 连续 0 命中告警' },
      { seq: 5, at: '2026-12-31T10:00:04.000Z', kind: 'assistant', text: '巡检已完成。', origin: 'user' },
    ]
    const wireTurns: MaterializedWireTurn[] = [
      {
        turnSeq: 1,
        endSeq: 5,
        coveredSeqs: [1, 5],
        prunedToolResults: 2,
        epoch: 1,
        isBaseline: true,
        boardSnapshot: EMPTY_BOARD_SNAPSHOT,
        messages: [
          { role: 'user', content: '启动长耗时巡检' },
          { role: 'assistant', text: '巡检已完成。', toolCalls: [] },
        ],
      },
    ]

    const pruned = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript,
      compressions: [],
      wireTurns,
      liveTailMessage: '后续追问',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })

    const serialized = JSON.stringify(pruned.messages)
    expect(serialized).toContain('启动长耗时巡检')
    expect(serialized).toContain('巡检已完成。')
    expect(serialized).toContain('[seq:2][系统事件:task.decision_resolved]')
    expect(serialized).toContain('[seq:3][系统事件:task.auto_archived]')
    expect(serialized).toContain('[seq:4][系统事件:host.zero_cache_alert]')
    expect(pruned.stats.prunedToolResults).toBe(2)

    // idleCompression 同样不吞噬并发 system_event，将其 token 计入估算
    const wireRecs: HostWireTurnRecord[] = [
      {
        turnSeq: 1,
        endSeq: 5,
        coveredSeqs: [1, 5],
        epoch: 1,
        at: '2026-12-31T10:00:04.000Z',
        isBaseline: true,
        boardSnapshot: EMPTY_BOARD_SNAPSHOT,
        messages: [
          { role: 'user', content: '启动长耗时巡检' },
          { role: 'assistant', text: '巡检已完成。', toolCalls: [] },
        ],
      },
    ]
    const idleWithEvents = selectIdleCompressionRanges(
      [
        ...transcript,
        { seq: 6, at: '2026-12-31T10:01:00.000Z', kind: 'user', text: '尾消息' },
        { seq: 7, at: '2026-12-31T10:01:05.000Z', kind: 'assistant', text: '尾回复', origin: 'user' },
      ],
      [],
      { minEntries: 1, minTokens: 0, keepTailEntries: 2, keepTailUserTurns: 1, wireTurns: wireRecs },
    )
    const idleWithoutEvents = selectIdleCompressionRanges(
      [
        transcript[0]!,
        transcript[4]!,
        { seq: 6, at: '2026-12-31T10:01:00.000Z', kind: 'user', text: '尾消息' },
        { seq: 7, at: '2026-12-31T10:01:05.000Z', kind: 'assistant', text: '尾回复', origin: 'user' },
      ],
      [],
      { minEntries: 1, minTokens: 0, keepTailEntries: 2, keepTailUserTurns: 1, wireTurns: wireRecs },
    )
    expect(idleWithEvents.estimatedTokens).toBeGreaterThan(idleWithoutEvents.estimatedTokens)
  })

  it('重叠 wireTurns（含精确 coveredSeqs 与 3 天过渡旧记录）绝不重复虚高 entryCount，且按 coveredSeqs 精准落盘与裁剪', async () => {
    // 1. 重叠精确覆盖：Turn A [1, 4] 与 Turn B [2, 3]，总计 4 条 transcript
    const exactOwnership = buildWireTurnSeqOwnership(
      [1, 2, 3, 4],
      [
        { turnSeq: 1, endSeq: 4, coveredSeqs: [1, 4] },
        { turnSeq: 2, endSeq: 3, coveredSeqs: [2, 3] },
      ],
    )
    expect(exactOwnership.ownedCountByTurnSeq.get(1)).toBe(2)
    expect(exactOwnership.ownedCountByTurnSeq.get(2)).toBe(2)

    // 2. 重叠旧记录（无 coveredSeqs 向后兼容）：Turn A [1..4] 与 Turn B [3..6]，总计 6 条绝不虚高为 8
    const legacyOwnership = buildWireTurnSeqOwnership(
      [1, 2, 3, 4, 5, 6],
      [
        { turnSeq: 1, endSeq: 4 },
        { turnSeq: 3, endSeq: 6 },
      ],
    )
    expect(legacyOwnership.ownedCountByTurnSeq.get(1)).toBe(4)
    expect(legacyOwnership.ownedCountByTurnSeq.get(3)).toBe(2)
    expect(
      (legacyOwnership.ownedCountByTurnSeq.get(1) ?? 0) +
        (legacyOwnership.ownedCountByTurnSeq.get(3) ?? 0),
    ).toBe(6)

    // 3. 验证重叠轮次不会因虚高 entryCount 提前触发 MIN_AUTO_COMPRESS_ENTRIES=6
    const overlappingTranscript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-31T10:00:00.000Z', kind: 'user', text: 'A 问' },
      { seq: 2, at: '2026-12-31T10:00:01.000Z', kind: 'user', text: 'B 问' },
      { seq: 3, at: '2026-12-31T10:00:02.000Z', kind: 'assistant', text: 'B 答', origin: 'user' },
      { seq: 4, at: '2026-12-31T10:00:03.000Z', kind: 'assistant', text: 'A 答', origin: 'user' },
      { seq: 5, at: '2026-12-31T10:00:04.000Z', kind: 'user', text: 'C 问' },
      { seq: 6, at: '2026-12-31T10:00:05.000Z', kind: 'assistant', text: 'C 答', origin: 'user' },
      { seq: 7, at: '2026-12-31T10:00:06.000Z', kind: 'user', text: 'D 问' },
      { seq: 8, at: '2026-12-31T10:00:07.000Z', kind: 'assistant', text: 'D 答', origin: 'user' },
    ]
    const overlapPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: overlappingTranscript,
      compressions: [],
      wireTurns: [
        {
          turnSeq: 1,
          endSeq: 4,
          coveredSeqs: [1, 4],
          epoch: 1,
          isBaseline: true,
          boardSnapshot: EMPTY_BOARD_SNAPSHOT,
          messages: [
            { role: 'user', content: 'A 问' },
            { role: 'assistant', text: 'A 答', toolCalls: [] },
          ],
        },
        {
          turnSeq: 2,
          endSeq: 3,
          coveredSeqs: [2, 3],
          epoch: 1,
          isBaseline: false,
          boardSnapshot: EMPTY_BOARD_SNAPSHOT,
          messages: [
            { role: 'user', content: 'B 问' },
            { role: 'assistant', text: 'B 答', toolCalls: [] },
          ],
        },
        {
          turnSeq: 5,
          endSeq: 6,
          coveredSeqs: [5, 6],
          epoch: 1,
          isBaseline: false,
          boardSnapshot: EMPTY_BOARD_SNAPSHOT,
          messages: [
            { role: 'user', content: 'C 问' },
            { role: 'assistant', text: 'C 答', toolCalls: [] },
          ],
        },
        {
          turnSeq: 7,
          endSeq: 8,
          coveredSeqs: [7, 8],
          epoch: 1,
          isBaseline: false,
          boardSnapshot: EMPTY_BOARD_SNAPSHOT,
          messages: [
            { role: 'user', content: 'D 问' },
            { role: 'assistant', text: 'D 答', toolCalls: [] },
          ],
        },
      ],
      liveTailMessage: 'E 问',
      softBudgetTokens: 10,
      hardBudgetTokens: 20_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    // 前 2 轮 [1,4] + [2,3] 仅 4 条真实条目（< MIN_AUTO_COMPRESS_ENTRIES=6 且低 token），不得因虚高 entryCount 误触压缩
    expect(overlapPruned.shouldAutoCompress).toBe(false)

    // 4. wire-journal.jsonl 读写 round-trip 与按 coveredSeqs 裁剪
    const dir = makeTempDir('starhive-wire-covered-')
    const journalPath = join(dir, 'wire-journal.jsonl')
    appendWireTurnToFile(journalPath, {
      turnSeq: 1,
      endSeq: 5,
      coveredSeqs: [5, 1, 3, 1],
      prunedToolResults: 3,
      epoch: 1,
      at: '2026-12-31T10:00:00.000Z',
      isBaseline: true,
      boardSnapshot: EMPTY_BOARD_SNAPSHOT,
      messages: [
        { role: 'user', content: 'u1' },
        { role: 'assistant', text: 'a1', toolCalls: [] },
      ],
    })
    const loaded = readWireJournalFromFile(journalPath)
    expect(loaded).toHaveLength(1)
    expect(loaded[0]!.coveredSeqs).toEqual([1, 3, 5])
    expect(loaded[0]!.prunedToolResults).toBe(3)

    const materialized = await materializeWireTurns(loaded)
    expect(materialized.turns[0]!.coveredSeqs).toEqual([1, 3, 5])
    expect(materialized.turns[0]!.prunedToolResults).toBe(3)

    // 仅覆盖 [1..3] 未覆盖 5 -> 保留；覆盖 [1..5] -> 裁剪
    expect(
      pruneWireJournalForCompressionsInFile(journalPath, [
        { startSeq: 1, endSeq: 3, summary: 'partial', createdAt: '2026-12-31T10:01:00.000Z' },
      ]),
    ).toEqual({ removed: 0, remaining: 1 })
    expect(
      pruneWireJournalForCompressionsInFile(journalPath, [
        { startSeq: 1, endSeq: 5, summary: 'full', createdAt: '2026-12-31T10:02:00.000Z' },
      ]),
    ).toEqual({ removed: 1, remaining: 0 })
  })

  it('端到端：运行中并发写入 task.auto_archived 且发生 Steer 插话时，coveredSeqs 精确包含 Steer/分段 seq 且下轮完整可见并发事件', async () => {
    const brokerRoot = makeTempDir('starhive-p1-steer-interleave-')
    const captured: LlmMessage[][] = []
    let step = 0
    let autoArchivedSeq = -1

    const manager = new HostAgentManager({
      brokerRoot,
      getChat: () => null,
      listManagedProjects: () => ['/repo/alpha'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      idleCompression: { enabled: false },
      turnRetry: { retryDelaysMs: [] },
      logger: silentLogger,
      streamImpl: async (_route, req) => {
        captured.push(structuredClone(req.messages))
        step += 1
        if (step === 1) {
          // Turn 1 执行期间并发写入独立 system_event（task.auto_archived），并注入一条 Steer 插话
          const meta = manager.store.ensureMeta(DEVICE_HOST_SCOPE, '2026-12-31T10:00:01.000Z')
          const ev = manager.store.appendTranscriptEntry(meta, {
            at: '2026-12-31T10:00:01.000Z',
            kind: 'system_event',
            source: 'task.auto_archived',
            summary: '任务 chat-bg-99 已自动回收归档',
            chatId: 'chat-bg-99',
          })
          autoArchivedSeq = ev.seq
          await manager.dispatch('hostAgent.send', {
            scope: DEVICE_HOST_SCOPE,
            text: '顺便确认一下归档',
            delivery: 'steer',
            clientMessageId: 'steer-1',
          })
          return {
            text: '第一段进度汇报',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 200, outputTokens: 20 },
          }
        }
        return {
          text: `第 ${step} 步完成`,
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 250, outputTokens: 20 },
        }
      },
    })

    try {
      const t1 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '开始第一轮')
      expect(t1.ok).toBe(true)
      expect(autoArchivedSeq).toBeGreaterThan(1)

      const wireTurns = manager.store.readWireJournal(DEVICE_HOST_ID)
      expect(wireTurns).toHaveLength(1)
      const wt = wireTurns[0]!
      // coveredSeqs 必须包含 turnSeq、分段 assistant seq、steer user seq、最终 assistant seq，但绝不包含并发 task.auto_archived seq
      expect(wt.coveredSeqs).toBeDefined()
      expect(wt.coveredSeqs).toContain(wt.turnSeq)
      expect(wt.coveredSeqs).toContain(wt.endSeq)
      expect(wt.coveredSeqs!.length).toBe(4)
      expect(wt.coveredSeqs).not.toContain(autoArchivedSeq)

      // Turn 2 必须能看到并发穿插的 task.auto_archived，而非被 [turnSeq..endSeq] 吞噬
      const t2 = await manager.sendUserMessageAndWait(DEVICE_HOST_SCOPE, '总结一下刚才发生的系统事件')
      expect(t2.ok).toBe(true)
      const turn2Payload = JSON.stringify(captured[2])
      expect(turn2Payload).toContain(`[seq:${autoArchivedSeq}][系统事件:task.auto_archived]`)
      expect(turn2Payload).toContain('任务 chat-bg-99 已自动回收归档')
    } finally {
      manager.stop()
    }
  })
})
