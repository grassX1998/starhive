import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  MAX_HOST_MEMORY_CHARS,
  type HostAgentStateBoard,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  IMAGE_TOKENS_ESTIMATE,
  MAX_ACTIVE_COMPRESSED_SPANS,
  MAX_ACTIVE_COMPRESSED_TOKENS,
  RECENT_FULL_COMPRESSED_SPANS,
  TARGET_ACTIVE_COMPRESSED_SPANS,
  TARGET_ACTIVE_COMPRESSED_TOKENS,
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  computeContextBudgets,
  computeNextActiveSpanStartSeq,
  estimateLlmMessageTokens,
  estimateTokens,
  formatColdArchiveAnchor,
  mergeCompressionSpan,
  searchTranscriptHistory,
  summarizeDetailToolOutput,
} from './contextPruner.js'
import { extractCompactLiveBoardSnapshot } from './stateDelta.js'
import {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import { HostAgentStore, hostIdForScope } from './store.js'
import { useTempRoots } from './testFixtures.js'
import type { MaterializedWireTurn } from './wireJournal.js'

const makeRoot = useTempRoots('starhive-host-agent-r2-')

describe('HostAgentStore & StateProjection & DcpPruner (Round 2)', () => {
  it('persists meta, memory, archive digest, transcript and compressions atomically and recovers seq monotonically', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const scope = { kind: 'project' as const, projectPath: '/repo/alpha/' }
    const meta = store.ensureMeta(scope, '2026-12-02T01:00:00.000Z')
    expect(meta.hostId).toBe(hostIdForScope({ kind: 'project', projectPath: '/repo/alpha' }))

    const oversized = 'A'.repeat(MAX_HOST_MEMORY_CHARS + 50)
    const writtenMem = store.writeMemory(meta.hostId, oversized)
    expect(writtenMem.length).toBe(MAX_HOST_MEMORY_CHARS)
    expect(store.readMemory(meta.hostId)).toBe(writtenMem)

    store.writeCompressions(meta.hostId, [
      { startSeq: 1, endSeq: 4, summary: '阶段一', createdAt: '2026-12-02T01:05:00.000Z' },
    ])
    expect(store.readCompressions(meta.hostId)).toHaveLength(1)

    store.appendArchiveDigest(meta.hostId, {
      at: '2026-12-02T01:10:00.000Z',
      kind: 'task',
      refId: 'task-1',
      line: '修复鉴权竞态并已合入 PR#42',
    })
    store.appendTranscriptEntry(meta, {
      at: '2026-12-02T01:11:00.000Z',
      kind: 'user',
      text: '目前什么进度？',
    })
    store.appendTranscriptEntry(meta, {
      at: '2026-12-02T01:11:05.000Z',
      kind: 'assistant',
      text: '当前没有阻塞任务。',
      origin: 'user',
    })

    // 模拟崩溃：meta.json 损坏且 transcript.jsonl 尾部残留无换行半行残片
    const dir = store.dirFor(meta.hostId)
    writeFileSync(join(dir, 'meta.json'), '{corrupted', 'utf8')
    appendFileSync(join(dir, 'transcript.jsonl'), '{"seq":999,"broken":true', 'utf8')

    const recovered = store.ensureMeta(scope, '2026-12-02T01:12:00.000Z')
    expect(recovered.lastSeq).toBe(2)

    const nextEntry = store.appendTranscriptEntry(recovered, {
      at: '2026-12-02T01:12:10.000Z',
      kind: 'user',
      text: '恢复后的新消息',
    })
    expect(nextEntry.seq).toBe(3)
    expect(store.readAllTranscript(recovered.hostId).map(e => e.seq)).toEqual([1, 2, 3])
    expect(store.readTranscriptPage(recovered.hostId, { afterSeq: 1, limit: 1 }).entries.map(e => e.seq)).toEqual([2])
  })

  it('keeps Layer 0 prefix byte-stable across turns while projecting fresh Layer 2 state board', () => {
    const scope = { kind: 'project' as const, projectPath: '/repo/alpha' }
    const prefixA = buildLayer0SystemPrefix({ scope, memory: '规则 A' })
    const prefixB = buildLayer0SystemPrefix({ scope, memory: '规则 A' })
    expect(prefixA).toBe(prefixB)

    const board: HostAgentStateBoard = {
      generatedAt: '2026-12-02T08:00:00.000Z',
      scope,
      activeTasks: [
        {
          chatId: 't-active',
          title: '实现支付重试\n带换行',
          engine: 'agy',
          projectPath: '/repo/alpha',
          turnState: 'running',
          branch: 'task/retry',
          prNumber: 88,
          prState: 'open',
          ciState: 'failing',
          blockedKind: 'question',
          blockedSummary: '重试退避上限选 30s 还是 60s？',
          updatedAt: '2026-12-02T07:59:00.000Z',
        },
      ],
      pendingDecisions: [
        {
          chatId: 't-active',
          taskTitle: '实现支付重试',
          projectPath: '/repo/alpha',
          kind: 'question',
          requestId: 'q-1',
          summary: '重试退避上限选 30s 还是 60s？',
          options: ['30s', '60s'],
          createdAt: '2026-12-02T07:59:00.000Z',
        },
      ],
      enabledCronsCount: 1,
    }
    const boardText = renderLayer2LiveStateBoard({ board })
    const tail = attachLiveBoardToPayload(boardText, '请帮我回复选 60s')
    expect(tail).toContain('实现支付重试 带换行')
    expect(tail).toContain('PR#88(open)')
    expect(tail).toContain('CI:failing')
    expect(tail).toContain('请帮我回复选 60s')
  })

  it('keeps adjacent spans independent, preserves newest summary on overlapping merge, and prunes stale snapshots', () => {
    // 相邻段保持独立，避免摘要滚雪球超限
    const s1 = mergeCompressionSpan([], {
      startSeq: 1,
      endSeq: 20,
      summary: 'A'.repeat(3500),
      createdAt: '2026-12-02T01:00:00.000Z',
    })
    const s2 = mergeCompressionSpan(s1, {
      startSeq: 21,
      endSeq: 40,
      summary: 'NEW_PHASE_SUMMARY',
      createdAt: '2026-12-02T02:00:00.000Z',
    })
    expect(s2).toHaveLength(2)
    expect(s2[1]?.summary).toBe('NEW_PHASE_SUMMARY')

    // 真正重叠且总长超 4000 时，必须完整保留最新摘要而不是截断丢弃
    const overlap = mergeCompressionSpan(s1, {
      startSeq: 10,
      endSeq: 30,
      summary: 'LATEST_CRITICAL_SUMMARY',
      createdAt: '2026-12-02T03:00:00.000Z',
    })
    expect(overlap).toHaveLength(1)
    expect(overlap[0]?.summary).toContain('LATEST_CRITICAL_SUMMARY')

    const transcript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-02T01:00:00.000Z', kind: 'user', text: '第1轮查状态' },
      {
        seq: 2,
        at: '2026-12-02T01:00:02.000Z',
        kind: 'assistant',
        text: '第1轮答复',
        origin: 'user',
        toolCalls: [
          {
            callId: 'c1',
            name: 'list_tasks',
            inputJson: '{}',
            outputText: 'SUPER_OLD_SNAPSHOT_PAYLOAD_123456',
          },
        ],
      },
      { seq: 3, at: '2026-12-02T01:01:00.000Z', kind: 'user', text: '最新本轮输入' },
    ]

    const pruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript,
      compressions: [],
      excludeSeq: 3,
      liveTailMessage: '最新本轮输入\n---\n最新实时状态板',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })

    expect(pruned.stats.prunedToolResults).toBeGreaterThanOrEqual(1)
    const serialized = JSON.stringify(pruned.messages)
    expect(serialized).not.toContain('SUPER_OLD_SNAPSHOT_PAYLOAD_123456')
    expect(serialized.split('最新本轮输入').length - 1).toBe(1)
  })

  it('preserves strict chronological order and hard token budget across 120 turns and giant messages', () => {
    const transcript: HostAgentTranscriptEntry[] = []
    let seq = 0
    for (let turn = 1; turn <= 120; turn += 1) {
      transcript.push({
        seq: ++seq,
        at: '2026-12-02T01:00:00.000Z',
        kind: 'user',
        text: `第 ${turn} 轮需求：排查模块 mod-${turn} ` + 'x'.repeat(240),
      })
      transcript.push({
        seq: ++seq,
        at: '2026-12-02T01:00:05.000Z',
        kind: 'assistant',
        text: `第 ${turn} 轮汇报：已跟进 mod-${turn} ` + 'y'.repeat(240),
        origin: 'user',
        toolCalls: [
          {
            callId: `call-${turn}`,
            name: 'list_tasks',
            inputJson: '{}',
            outputText: `BIG_TASK_LIST_${turn}_` + 'z'.repeat(1500),
          },
        ],
      })
    }

    const pruned = buildPrunedLlmMessages({
      systemPrefix: buildLayer0SystemPrefix({
        scope: { kind: 'project', projectPath: '/repo/alpha' },
        memory: '记住所有规则',
      }),
      transcript,
      compressions: [
        {
          startSeq: 1,
          endSeq: 100,
          summary: buildDeterministicSpanSummary(transcript, 1, 100),
          createdAt: '2026-12-02T02:00:00.000Z',
        },
      ],
      liveTailMessage: '现在什么情况？\n---\n【实时状态板】活跃任务: 2',
      softBudgetTokens: 8_000,
      hardBudgetTokens: 10_000,
      archiveDigestCount: 5,
      memoryBytes: 18,
    })

    expect(pruned.stats.estimatedTokens).toBeLessThanOrEqual(10_000)
    expect(pruned.messages[0]?.role).toBe('user')
    for (let i = 1; i < pruned.messages.length; i += 1) {
      expect(pruned.messages[i]!.role).not.toBe(pruned.messages[i - 1]!.role)
    }
    // 验证时间线顺序未倒挂：若 1-100 与 101- 均在，1-100 必在 101- 之前
    const fullStr = pruned.messages.map(m => (m.role === 'user' ? m.content : '')).join('\n')
    const idx1 = fullStr.indexOf('seq:1-100')
    const idx2 = fullStr.indexOf('seq:101-')
    if (idx1 !== -1 && idx2 !== -1) {
      expect(idx1).toBeLessThan(idx2)
    }

    expect(searchTranscriptHistory(transcript, '', 0)).toEqual([])
    const recalled = searchTranscriptHistory(transcript, 'mod-17')
    expect(recalled[0]?.seq).toBe(33)
  })

  it('calibrates Chinese liveTailMessage within hard budget, protects UTF-16 surrogates, and suggests compression when <=8 turns exceed soft budget', () => {
    const hasLoneSurrogate = (str: string): boolean => {
      for (let i = 0; i < str.length; i += 1) {
        const c = str.charCodeAt(i)
        if (c >= 0xd800 && c <= 0xdbff) {
          const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
          if (next < 0xdc00 || next > 0xdfff) return true
          i += 1
        } else if (c >= 0xdc00 && c <= 0xdfff) {
          return true
        }
      }
      return false
    }
    const emojiPair = '🚀' // UTF-16 surrogate pair
    const giantChineseTail = `${emojiPair.repeat(500)}${'架构检查与并发状态板输出内容'.repeat(600)}`
    const shortTranscript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-02T01:00:00.000Z', kind: 'user', text: '轮1 ' + '中'.repeat(1500) },
      { seq: 2, at: '2026-12-02T01:00:05.000Z', kind: 'assistant', text: '答1 ' + '文'.repeat(1500), origin: 'user' },
      { seq: 3, at: '2026-12-02T01:01:00.000Z', kind: 'user', text: '轮2 ' + '中'.repeat(1500) },
      { seq: 4, at: '2026-12-02T01:01:05.000Z', kind: 'assistant', text: '答2 ' + '文'.repeat(1500), origin: 'user' },
      { seq: 5, at: '2026-12-02T01:01:30.000Z', kind: 'user', text: '轮3 ' + '中'.repeat(600) },
      { seq: 6, at: '2026-12-02T01:01:35.000Z', kind: 'assistant', text: '答3 ' + '文'.repeat(600), origin: 'user' },
      { seq: 7, at: '2026-12-02T01:02:00.000Z', kind: 'user', text: '轮4' },
      { seq: 8, at: '2026-12-02T01:02:05.000Z', kind: 'assistant', text: '答4', origin: 'user' },
      { seq: 9, at: '2026-12-02T01:03:00.000Z', kind: 'user', text: '轮5' },
      { seq: 10, at: '2026-12-02T01:03:05.000Z', kind: 'assistant', text: '答5', origin: 'user' },
    ]

    // 1. All-Chinese liveTailMessage stays strictly within hardBudget without lone surrogates
    const tailPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: [],
      compressions: [],
      liveTailMessage: giantChineseTail,
      softBudgetTokens: 1_000,
      hardBudgetTokens: 1_500,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(tailPruned.stats.estimatedTokens).toBeLessThanOrEqual(1_500)
    const tailContent = tailPruned.messages[0]?.role === 'user' ? tailPruned.messages[0].content : ''
    expect(hasLoneSurrogate(tailContent)).toBe(false)

    // 2. <=8 turns but >2 turns exceeding softBudget triggers suggestedCompressRange
    const softPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript: shortTranscript,
      compressions: [],
      liveTailMessage: '当前状态',
      softBudgetTokens: 2_000,
      hardBudgetTokens: 20_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(softPruned.shouldAutoCompress).toBe(true)
    expect(softPruned.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 6 })

    // 3. excludeSeqs excludes queued pending user seq without dropping higher-seq assistant reply
    const concurrentTranscript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-02T01:00:00.000Z', kind: 'user', text: 'msg1' },
      { seq: 2, at: '2026-12-02T01:00:01.000Z', kind: 'user', text: 'msg2-queued' },
      { seq: 3, at: '2026-12-02T01:00:02.000Z', kind: 'assistant', text: 'reply-to-msg1', origin: 'user' },
    ]
    const concurrentPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: concurrentTranscript,
      compressions: [],
      excludeSeqs: new Set([2]),
      liveTailMessage: 'msg2-queued',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const serialized = JSON.stringify(concurrentPruned.messages)
    expect(serialized).toContain('reply-to-msg1')
    expect(serialized.split('msg2-queued').length - 1).toBe(1)
  })

  it('truncates oversized transcript entries safely in HostAgentStore without breaking surrogate pairs', () => {
    const root = makeRoot()
    const store = new HostAgentStore(root)
    const meta = store.ensureMeta({ kind: 'device' }, '2026-12-02T00:00:00.000Z')
    const manyTools = Array.from({ length: 150 }, (_, idx) => ({
      callId: `c-${idx}`,
      name: 'list_tasks',
      inputJson: '{}',
      outputText: 'ok',
    }))
    const entry = store.appendTranscriptEntry(meta, {
      at: '2026-12-02T00:01:00.000Z',
      kind: 'assistant',
      text: '🚀'.repeat(40_000),
      toolCalls: manyTools,
      origin: 'user',
    })
    expect(entry.kind).toBe('assistant')
    if (entry.kind === 'assistant') {
      expect(entry.text.length).toBeLessThanOrEqual(64_000)
      const lastCode = entry.text.charCodeAt(entry.text.length - 1)
      expect(lastCode >= 0xd800 && lastCode <= 0xdbff).toBe(false)
      expect(entry.toolCalls).toHaveLength(128)
    }

    const sysEntry = store.appendTranscriptEntry(meta, {
      at: '2026-12-02T00:02:00.000Z',
      kind: 'system_event',
      source: 'task.completed',
      summary: 'A'.repeat(12_000),
    })
    expect(sysEntry.kind).toBe('system_event')
    if (sysEntry.kind === 'system_event') {
      expect(sysEntry.summary.length).toBe(8_000)
    }
  })

  it('prevents <6-entry micro-fragment compression and marks cacheBreakpoint at end of compressed spans', () => {
    // 1. 已有压缩段 [1..12] 后新增 4 轮（仅 4 条未压缩条目在保留窗口外，<6 条）且夹杂高频事件，绝不产生微碎片
    const transcript: HostAgentTranscriptEntry[] = []
    let seq = 0
    for (let turn = 1; turn <= 10; turn += 1) {
      transcript.push({
        seq: ++seq,
        at: '2026-12-10T01:00:00.000Z',
        kind: 'user',
        text: `第 ${turn} 轮需求：` + '详细上下文说明'.repeat(180),
      })
      transcript.push({
        seq: ++seq,
        at: '2026-12-10T01:00:02.000Z',
        kind: 'assistant',
        text: `第 ${turn} 轮回复：` + '执行结论'.repeat(120),
        origin: 'user',
      })
    }
    const microPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript,
      compressions: [
        { startSeq: 1, endSeq: 12, summary: '前 6 轮已完成压缩', createdAt: '2026-12-10T01:05:00.000Z' },
      ],
      liveTailMessage: '继续',
      softBudgetTokens: 1_500,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    // 保留最近 2 轮（seq 17..20）后，剩余未压缩区间仅 seq 13..16（4 条 < 6），不可触发微碎片压缩
    expect(microPruned.shouldAutoCompress).toBe(false)
    expect(JSON.stringify(microPruned.messages)).not.toContain('早期对话确定性摘要')

    // 2. 存在已压缩段时，在最后一条压缩段消息上标注 cacheBreakpoint: true
    const bpMessages = microPruned.messages.filter(m => m.role !== 'user_tool_results' && m.cacheBreakpoint === true)
    expect(bpMessages).toHaveLength(1)
    expect(bpMessages[0]?.role).toBe('assistant')
  })

  it('keeps multi-turn history prefix byte-identical, counts only user turns in ACTIVE_WINDOW_TURNS, and avoids head-truncation on overlap merge', () => {
    // 1. 重叠合并超长时：完整保留最新摘要，旧摘要从开头保留并在句末/换行边界收口，绝不从头部截断产出残句
    const oldSummary =
      '阶段一结论：完成了认证网关重构与单测验收。\n' +
      '阶段一细节：'.concat('记录大量背景排查过程与历史日志。').repeat(180)
    const newSummary = '最新关键结论：PR#512 已合并并验证通过。'
    const merged = mergeCompressionSpan(
      [{ startSeq: 1, endSeq: 20, summary: oldSummary, createdAt: '2026-12-10T01:00:00.000Z' }],
      { startSeq: 10, endSeq: 30, summary: newSummary, createdAt: '2026-12-10T02:00:00.000Z' },
    )
    expect(merged).toHaveLength(1)
    const mergedText = merged[0]!.summary
    expect(mergedText.length).toBeLessThanOrEqual(4_000)
    expect(mergedText.startsWith('阶段一结论：完成了认证网关重构与单测验收。')).toBe(true)
    expect(mergedText.startsWith('…')).toBe(false)
    expect(mergedText).toContain(newSummary)
    expect(mergedText).toContain('…\n' + newSummary)

    // 2. 连续多轮 append-only 前缀字节恒定 + 高频 system_event 不挤占 ACTIVE_WINDOW_TURNS=8
    const systemPrefix = buildLayer0SystemPrefix({
      scope: { kind: 'device' },
      memory: '全局规范：严格遵守 6 包 DAG',
    })
    const baseEntries: HostAgentTranscriptEntry[] = []
    let seq = 0
    for (let u = 1; u <= 4; u += 1) {
      baseEntries.push({ seq: ++seq, at: '2026-12-10T01:00:00.000Z', kind: 'user', text: `用户诉求 #${u}` })
      baseEntries.push({ seq: ++seq, at: '2026-12-10T01:00:01.000Z', kind: 'assistant', text: `助手答复 #${u}`, origin: 'user' })
      // 插入大量后台事件，总数远超 8 条，但真实 user 轮次仅 4 轮 <= ACTIVE_WINDOW_TURNS
      for (let e = 1; e <= 3; e += 1) {
        baseEntries.push({
          seq: ++seq,
          at: '2026-12-10T01:00:02.000Z',
          kind: 'system_event',
          source: 'task.completed',
          summary: `事件 ${u}-${e} ` + '详情'.repeat(40),
        })
      }
    }
    const turn1 = buildPrunedLlmMessages({
      systemPrefix,
      transcript: baseEntries,
      compressions: [],
      liveTailMessage: '本轮输入 A\n---\n状态板 A',
      softBudgetTokens: 20_000,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 30,
    })
    const nextEntries: HostAgentTranscriptEntry[] = [
      ...baseEntries,
      { seq: ++seq, at: '2026-12-10T01:05:00.000Z', kind: 'user', text: '本轮输入 A' },
      { seq: ++seq, at: '2026-12-10T01:05:05.000Z', kind: 'assistant', text: '助手答复 A', origin: 'user' },
    ]
    const turn2 = buildPrunedLlmMessages({
      systemPrefix,
      transcript: nextEntries,
      compressions: [],
      liveTailMessage: '本轮输入 B\n---\n状态板 B',
      softBudgetTokens: 20_000,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 30,
    })
    // turn1 的历史前缀（不含最后一条 liveTailMessage）与 turn2 对应前缀字节级完全一致
    const prefixLen = turn1.messages.length - 1
    expect(prefixLen).toBeGreaterThan(0)
    expect(JSON.stringify(turn2.messages.slice(0, prefixLen))).toBe(
      JSON.stringify(turn1.messages.slice(0, prefixLen)),
    )
    // 即使触发软水位，真实 user 轮次仅 5 <= ACTIVE_WINDOW_TURNS，不被后台事件顶出活跃窗口
    const softCheck = buildPrunedLlmMessages({
      systemPrefix,
      transcript: nextEntries,
      compressions: [],
      liveTailMessage: '状态',
      softBudgetTokens: 1_500,
      hardBudgetTokens: 40_000,
      archiveDigestCount: 0,
      memoryBytes: 30,
    })
    expect(JSON.stringify(softCheck.messages)).toContain('用户诉求 #1')
    expect(JSON.stringify(softCheck.messages)).not.toContain('早期对话确定性摘要')
  })

  it('prunes get_mission/get_flow detail payloads and list_missions/list_flows/list_bots snapshots', () => {
    const giantMissionTail = 'M'.repeat(18_000) + 'MISSION_TAIL_SECRET_'
    const giantFlowTail = 'F'.repeat(5_000) + 'FLOW_TAIL_SECRET_'
    const transcript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-15T01:00:00.000Z', kind: 'user', text: '巡检所有 mission、flow 和 bot 状态' },
      {
        seq: 2,
        at: '2026-12-15T01:00:05.000Z',
        kind: 'assistant',
        text: '已完成巡检。',
        origin: 'user',
        toolCalls: [
          {
            callId: 'c-gm',
            name: 'get_mission',
            inputJson: JSON.stringify({ chatId: 'm-101' }),
            outputText: 'MISSION_HEAD_INFO ' + giantMissionTail,
          },
          {
            callId: 'c-gf',
            name: 'get_flow',
            inputJson: JSON.stringify({ name: 'nightly-review' }),
            outputText: 'FLOW_HEAD_INFO ' + giantFlowTail,
          },
          {
            callId: 'c-lm',
            name: 'list_missions',
            inputJson: '{}',
            outputText: 'OLD_MISSIONS_SNAPSHOT_PAYLOAD',
          },
          {
            callId: 'c-lf',
            name: 'list_flows',
            inputJson: '{}',
            outputText: 'OLD_FLOWS_SNAPSHOT_PAYLOAD',
          },
          {
            callId: 'c-lb',
            name: 'list_bots',
            inputJson: '{}',
            outputText: 'OLD_BOTS_SNAPSHOT_PAYLOAD',
          },
        ],
      },
      { seq: 3, at: '2026-12-15T01:01:00.000Z', kind: 'user', text: '继续下一步' },
    ]

    const pruned = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript,
      compressions: [],
      excludeSeq: 3,
      liveTailMessage: '继续下一步',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })

    expect(pruned.stats.prunedToolResults).toBe(5)
    const serialized = JSON.stringify(pruned.messages)
    expect(serialized).toContain('get_mission(chatId=m-101) 详情摘要: MISSION_HEAD_INFO')
    expect(serialized).toContain('get_flow(name=nightly-review) 详情摘要: FLOW_HEAD_INFO')
    expect(serialized).not.toContain('MISSION_TAIL_SECRET_')
    expect(serialized).not.toContain('FLOW_TAIL_SECRET_')
    expect(serialized).not.toContain('OLD_MISSIONS_SNAPSHOT_PAYLOAD')
    expect(serialized).not.toContain('OLD_FLOWS_SNAPSHOT_PAYLOAD')
    expect(serialized).not.toContain('OLD_BOTS_SNAPSHOT_PAYLOAD')
    expect(serialized).toContain('list_missions 历史快照已过期裁剪')
    expect(serialized).toContain('list_flows 历史快照已过期裁剪')
    expect(serialized).toContain('list_bots 历史快照已过期裁剪')
  })

  it('folds older compressed spans into compact cold milestone index while keeping recent spans full and prefix byte-stable', () => {
    const spans = Array.from({ length: 18 }, (_, i) => ({
      startSeq: i * 10 + 1,
      endSeq: (i + 1) * 10,
      summary: `阶段 #${i + 1} 里程碑结论：完成模块 M${i + 1} 改造与单测验收。\n` + '背景排查与过程记录。'.repeat(90),
      createdAt: `2026-12-${String(i + 1).padStart(2, '0')}T08:00:00.000Z`,
    }))
    const transcript: HostAgentTranscriptEntry[] = [
      { seq: 181, at: '2026-12-19T01:00:00.000Z', kind: 'user', text: '当前进展如何？' },
      { seq: 182, at: '2026-12-19T01:00:05.000Z', kind: 'assistant', text: '全部绿灯。', origin: 'user' },
    ]
    const fullColdChars = spans.slice(0, 18 - RECENT_FULL_COMPRESSED_SPANS).reduce((s, x) => s + x.summary.length, 0)

    const turnA = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript,
      compressions: spans,
      liveTailMessage: '下一轮请求 A',
      softBudgetTokens: 80_000,
      hardBudgetTokens: 160_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const turnB = buildPrunedLlmMessages({
      systemPrefix: 'SYSTEM',
      transcript,
      compressions: spans,
      liveTailMessage: '下一轮请求 B',
      softBudgetTokens: 80_000,
      hardBudgetTokens: 160_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })

    const serializedA = JSON.stringify(turnA.messages)
    expect(serializedA).toContain('历史里程碑冷索引 seq:1-100，共 10 段')
    expect(serializedA).toContain('阶段 #1 里程碑结论')
    expect(serializedA).toContain('阶段 #18 里程碑结论')
    // 冷索引体积远小于 10 段完整摘要原文
    const coldMsg = turnA.messages.find(m => m.role === 'user' && m.content.includes('历史里程碑冷索引'))
    expect(coldMsg?.role === 'user' ? coldMsg.content.length : fullColdChars).toBeLessThan(fullColdChars * 0.25)
    // 跨轮次 Layer 1 前缀字节恒定以保证 Prompt Cache 命中
    expect(JSON.stringify(turnB.messages.slice(0, -1))).toBe(JSON.stringify(turnA.messages.slice(0, -1)))
  })

  it('calibrates CJK token estimation to ~1.2/char and extracts structured fields from detail tool JSON outputs', () => {
    const pureChinese = '中文上下文估算校准测试文本，包含全角标点。'.repeat(10) // 200 CJK + fullwidth chars
    expect(estimateTokens(pureChinese)).toBeGreaterThanOrEqual(240)
    expect(estimateTokens('a'.repeat(100))).toBe(34)

    const verboseTaskDetail = JSON.stringify(
      {
        projectPath: '/very/long/workspace/path/that/would/otherwise/consume/the/first/two/hundred/chars/of/json/metadata/header/starhive',
        engine: 'agy',
        createdAt: '2026-12-28T00:00:00.000Z',
        updatedAt: '2026-12-28T01:00:00.000Z',
        chatId: 'task-dcp-42',
        turnState: 'idle',
        archived: false,
        remoteStatus: {
          pr: { number: 318, state: 'merged', ciState: 'passed' },
          delivery: { phase: 'merged', mode: 'pr' },
        },
        lastAssistantText: '已完成二级冷摘要与尾段减负改造，pnpm verify 全绿。',
      },
      null,
      2,
    )
    const structured = summarizeDetailToolOutput('get_task_detail', verboseTaskDetail)
    expect(structured).toContain('chatId=task-dcp-42')
    expect(structured).toContain('turnState=idle')
    expect(structured).toContain('archived=false')
    expect(structured).toContain('pr=PR#318(merged,CI:passed)')
    expect(structured).toContain('delivery=merged/pr')
    expect(structured).toContain('已完成二级冷摘要与尾段减负改造')
    // 非 JSON 纯文本安全回退
    expect(summarizeDetailToolOutput('get_flow', 'plain text output')).toBe('plain text output')
  })

  it('caps active compressed spans with sawtooth batch archiving and keeps messages[0] byte-identical between archives', () => {
    // 1. 超过 16 段触发一次性批次归档，回落至 <=8 段；区间内不触发
    const smallSpans = Array.from({ length: 17 }, (_, i) => ({
      startSeq: i * 4 + 1,
      endSeq: i * 4 + 4,
      summary: `阶段 ${i + 1}：已完成模块 ${i + 1} 校验并合入 PR#${i + 1}。`,
      createdAt: '2026-12-28T01:00:00.000Z',
    }))
    const withinLimit = computeNextActiveSpanStartSeq(smallSpans.slice(0, MAX_ACTIVE_COMPRESSED_SPANS), 0)
    expect(withinLimit.advanced).toBe(false)

    const byCount = computeNextActiveSpanStartSeq(smallSpans, 0)
    expect(byCount.advanced).toBe(true)
    expect(byCount.activeSpanCount).toBeLessThanOrEqual(TARGET_ACTIVE_COMPRESSED_SPANS)
    expect(byCount.activeTokens).toBeLessThanOrEqual(TARGET_ACTIVE_COMPRESSED_TOKENS)
    expect(byCount.nextActiveSpanStartSeq).toBe(smallSpans[17 - byCount.activeSpanCount]!.startSeq)

    // 2. 段数 <=16 但总 Token >10k 时同样触发批次归档回落至 <=5k tok
    const heavySpans = Array.from({ length: 12 }, (_, i) => ({
      startSeq: i * 6 + 1,
      endSeq: i * 6 + 6,
      summary: `重型阶段 ${i + 1}：` + '中文高密度架构结论与回归验证记录'.repeat(38),
      createdAt: '2026-12-28T01:00:00.000Z',
    }))
    const byTokens = computeNextActiveSpanStartSeq(heavySpans, 0)
    expect(byTokens.advanced).toBe(true)
    expect(byTokens.activeTokens).toBeLessThanOrEqual(TARGET_ACTIVE_COMPRESSED_TOKENS)
    expect(byTokens.activeTokens).toBeLessThan(MAX_ACTIVE_COMPRESSED_TOKENS)

    // 3. 头部固定 1 行冷归档锚点，两次批次归档之间追加新段与新轮次时 messages[0] 字节级 100% 恒定
    const transcript: HostAgentTranscriptEntry[] = Array.from({ length: 80 }, (_, idx) => {
      const seq = idx + 1
      const at = '2026-12-28T01:00:00.000Z'
      return seq % 2 === 1
        ? { seq, at, kind: 'user', text: `历史消息关键字-SEQ-${seq}` }
        : { seq, at, kind: 'assistant', text: `助手回复-SEQ-${seq}`, origin: 'user' }
    })
    const activeStart = byCount.nextActiveSpanStartSeq
    const expectedAnchor = formatColdArchiveAnchor(1, activeStart - 1)
    const runA = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript,
      compressions: smallSpans,
      activeSpanStartSeq: activeStart,
      liveTailMessage: '本轮 A',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const runB = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: [
        ...transcript,
        { seq: 81, at: '2026-12-28T01:10:00.000Z', kind: 'user', text: '新增轮次用户消息' },
        { seq: 82, at: '2026-12-28T01:10:05.000Z', kind: 'assistant', text: '新增轮次回复', origin: 'user' },
      ],
      compressions: [
        ...smallSpans,
        { startSeq: 69, endSeq: 72, summary: '新增活跃压缩段 18', createdAt: '2026-12-28T01:09:00.000Z' },
      ],
      activeSpanStartSeq: activeStart,
      liveTailMessage: '本轮 B',
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(runA.messages[0]).toEqual({ role: 'user', content: expectedAnchor })
    expect(JSON.stringify(runB.messages[0])).toBe(JSON.stringify(runA.messages[0]))
    expect(JSON.stringify(runA.messages)).not.toContain('阶段 1：')
    expect(JSON.stringify(runA.messages)).toContain('阶段 17：')
    // transcript 完整保留，searchTranscriptHistory 仍可回溯早期冷归档记录
    expect(searchTranscriptHistory(transcript, '关键字-SEQ-1')[0]?.seq).toBe(1)
  })

  it('calibrates CJK/mixed estimateTokens, caps steady-state budgets, folds high-frequency event floods, and limits archive digests', () => {
    // 1. CJK 估算校准：消除 1.5x-1.8x 低估并保持单调稳定
    const zh100 = '中'.repeat(100)
    const en100 = 'a'.repeat(100)
    const mixed = '中文架构排查：PR#516（已合并）🚀 status=ok'
    expect(estimateTokens('')).toBe(0)
    expect(estimateTokens(zh100)).toBeGreaterThanOrEqual(150)
    expect(estimateTokens(zh100)).toBeLessThanOrEqual(185)
    expect(estimateTokens(en100)).toBe(34)
    expect(estimateTokens(mixed)).toBeGreaterThan(estimateTokens('中文架构排查'))
    expect(estimateTokens(mixed + '，补充说明。')).toBeGreaterThan(estimateTokens(mixed))

    // 2. 控制面稳态水位封顶（200k+ 封顶 80k/128k，128k 缩放 57.6k/92.16k，未知窗口兜底 64k/100k；支持 env 覆盖与安全 clamp）
    expect(MAX_ACTIVE_COMPRESSED_TOKENS).toBe(5_000)
    expect(MAX_ACTIVE_COMPRESSED_SPANS).toBe(10)
    expect(TARGET_ACTIVE_COMPRESSED_TOKENS).toBe(2_500)
    expect(TARGET_ACTIVE_COMPRESSED_SPANS).toBe(5)
    expect(computeContextBudgets(undefined, {})).toEqual({
      softBudgetTokens: 64_000,
      hardBudgetTokens: 100_000,
    })
    expect(computeContextBudgets(32_000, {})).toEqual({
      softBudgetTokens: 14_400,
      hardBudgetTokens: 23_040,
    })
    expect(computeContextBudgets(64_000, {})).toEqual({
      softBudgetTokens: 28_800,
      hardBudgetTokens: 46_080,
    })
    expect(computeContextBudgets(128_000, {})).toEqual({
      softBudgetTokens: 57_600,
      hardBudgetTokens: 92_160,
    })
    expect(computeContextBudgets(200_000, {})).toEqual({
      softBudgetTokens: 80_000,
      hardBudgetTokens: 128_000,
    })
    expect(computeContextBudgets(1_000_000, {})).toEqual({
      softBudgetTokens: 80_000,
      hardBudgetTokens: 128_000,
    })
    // 环境变量覆盖及安全 clamp（严守 <= min(win - reserve, 180_000) 且 soft <= hard - 256）
    expect(
      computeContextBudgets(200_000, {
        STARHIVE_HOST_AGENT_SOFT_BUDGET_TOKENS: '96000',
        STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS: '150000',
      }),
    ).toEqual({ softBudgetTokens: 96_000, hardBudgetTokens: 150_000 })
    expect(
      computeContextBudgets(200_000, {
        STARHIVE_HOST_AGENT_SOFT_BUDGET_TOKENS: '220000',
        STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS: '260000',
      }),
    ).toEqual({ softBudgetTokens: 179_744, hardBudgetTokens: 180_000 })
    expect(
      computeContextBudgets(128_000, {
        STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS: '160000',
      }),
    ).toEqual({ softBudgetTokens: 57_600, hardBudgetTokens: 119_808 })
    expect(
      computeContextBudgets(undefined, {
        STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS: '40000',
      }),
    ).toEqual({ softBudgetTokens: 39_744, hardBudgetTokens: 40_000 })
    expect(IMAGE_TOKENS_ESTIMATE).toBe(1_200)
    expect(
      estimateLlmMessageTokens({
        role: 'user',
        content: '看图',
        images: [
          { mimeType: 'image/png', base64Data: 'a' },
          { mimeType: 'image/png', base64Data: 'b' },
        ],
      }),
    ).toBe(estimateTokens('看图') + 2_400)

    // 3. 高频后台 event Turn 折叠护栏：同一 userTurn 下未压缩条目 >32 时保留尾部 8 条并原地折叠
    const eventFlood: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-28T01:00:00.000Z', kind: 'user', text: '盯一下流水线' },
    ]
    for (let i = 0; i < 20; i += 1) {
      eventFlood.push({
        seq: eventFlood.length + 1,
        at: '2026-12-28T01:01:00.000Z',
        kind: 'system_event',
        source: 'task.status',
        summary: `后台事件批次 #${i + 1} ` + '状态推进详情'.repeat(18),
      })
      eventFlood.push({
        seq: eventFlood.length + 1,
        at: '2026-12-28T01:01:05.000Z',
        kind: 'assistant',
        text: `事件响应 #${i + 1}：继续观察。`,
        origin: 'event',
      })
    }
    const floodPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: eventFlood,
      compressions: [],
      liveTailMessage: '最新事件',
      softBudgetTokens: 2_000,
      hardBudgetTokens: 48_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(floodPruned.shouldAutoCompress).toBe(true)
    expect(floodPruned.suggestedCompressRange).toBeDefined()
    const floodStr = JSON.stringify(floodPruned.messages)
    // 软水位超限当轮不做内存临时确定性折叠（保住热缓存，消除双重击穿），仅给出建议压缩区间
    expect(floodStr).not.toContain('早期对话确定性摘要')
    expect(floodStr).toContain('事件响应 #20')

    // 4. 实时状态板 archiveDigests 降至 10 条且单条截断 <=140 chars
    const manyDigests = Array.from({ length: 15 }, (_, idx) => ({
      at: `2026-12-28T01:${String(idx).padStart(2, '0')}:00.000Z`,
      kind: 'task' as const,
      refId: `task-${idx + 1}`,
      line: `归档里程碑-${idx + 1}-` + '超长摘要正文内容'.repeat(30),
    }))
    const boardText = renderLayer2LiveStateBoard({
      board: {
        generatedAt: '2026-12-28T02:00:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        enabledCronsCount: 0,
      },
      archiveDigests: manyDigests,
    })
    expect(boardText).toContain('### 已归档里程碑 (最近 8 条')
    const digestLines = boardText.split('\n').filter(l => l.startsWith('- [2026-12-28][task:'))
    expect(digestLines).toHaveLength(8)
    expect(digestLines[0]).toContain('task-8')
    for (const line of digestLines) {
      const body = line.split('] ').slice(1).join('] ')
      expect(body.length).toBeLessThanOrEqual(140)
    }
  })

  it('triggers shouldAutoCompress for large wireTurn chunks exceeding softBudget without mutating low-water prefix', () => {
    const transcript: HostAgentTranscriptEntry[] = []
    const wireTurns: MaterializedWireTurn[] = []

    const emptyBoard = extractCompactLiveBoardSnapshot({
      generatedAt: '2026-12-28T01:00:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })

    // 6 个大体积 wireTurn（每个仅 1 个 RenderedChunk，但覆盖 2 seq 且携带大体积 tool_result，总计 > 28K）
    for (let t = 1; t <= 6; t += 1) {
      const uSeq = (t - 1) * 2 + 1
      const aSeq = uSeq + 1
      transcript.push(
        { seq: uSeq, at: '2026-12-28T01:00:00.000Z', kind: 'user', text: `排查批次 ${t}` },
        { seq: aSeq, at: '2026-12-28T01:00:05.000Z', kind: 'assistant', text: `已完成批次 ${t}`, origin: 'user' },
      )
      wireTurns.push({
        turnSeq: uSeq,
        endSeq: aSeq,
        epoch: 1,
        isBaseline: t === 1,
        boardSnapshot: emptyBoard,
        messages: [
          { role: 'user', content: `排查批次 ${t}` },
          {
            role: 'assistant',
            text: '',
            toolCalls: [{ callId: `c-${t}`, name: 'get_task_detail', input: { chatId: `t-${t}` }, rawInputJson: `{"chatId":"t-${t}"}` }],
          },
          {
            role: 'user_tool_results',
            results: [{ callId: `c-${t}`, name: 'get_task_detail', content: `批次${t}详情：${'架构排查日志与构建输出明细'.repeat(300)}` }],
          },
          { role: 'assistant', text: `已完成批次 ${t}`, toolCalls: [] },
        ],
      })
    }

    // 1. 超过 softBudget(28K) 时，虽然仅 4 个旧 wireTurn chunks（<6 chunks），但覆盖 8 seq 且 >20K tokens，必须触发自动压缩
    const overSoft = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript,
      compressions: [],
      wireTurns,
      liveTailMessage: '继续',
      softBudgetTokens: 28_000,
      hardBudgetTokens: 48_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(overSoft.shouldAutoCompress).toBe(true)
    expect(overSoft.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 8 })

    // 2. 低水位时（前 2 个 wireTurn < softBudget），不触发折叠且活跃窗口前缀字节级保持不变
    const lowA = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: transcript.slice(0, 2),
      compressions: [],
      wireTurns: wireTurns.slice(0, 1),
      liveTailMessage: '下一轮',
      softBudgetTokens: 28_000,
      hardBudgetTokens: 48_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const lowB = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: transcript.slice(0, 4),
      compressions: [],
      wireTurns: wireTurns.slice(0, 2),
      liveTailMessage: '再下一轮',
      softBudgetTokens: 28_000,
      hardBudgetTokens: 48_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(lowA.shouldAutoCompress).toBe(false)
    expect(lowB.shouldAutoCompress).toBe(false)
    // lowB 的前 N 条消息与 lowA 的历史前缀完全字节级一致（Append-Only）
    expect(JSON.stringify(lowB.messages.slice(0, lowA.messages.length - 1))).toBe(
      JSON.stringify(lowA.messages.slice(0, lowA.messages.length - 1)),
    )

    // 3. 单条中等体积 wireTurn（~7K–9K，低于 12K 单段阈值）即使越过软水位也不触发 2-seq 微碎片抖动压缩
    const twoMediumTurns = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: transcript.slice(0, 4),
      compressions: [],
      wireTurns: wireTurns.slice(0, 2),
      liveTailMessage: '继续排查',
      softBudgetTokens: 8_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(twoMediumTurns.shouldAutoCompress).toBe(false)

    // 4. 单条超大 wireTurn（>= 12K tokens）越过软水位时允许单段触发兜底压缩
    const giantTurn: MaterializedWireTurn = {
      ...wireTurns[0]!,
      messages: [
        wireTurns[0]!.messages[0]!,
        wireTurns[0]!.messages[1]!,
        {
          role: 'user_tool_results',
          results: [{ callId: 'c-1', name: 'get_task_detail', content: '架构排查详情日志'.repeat(1_200) }],
        },
        wireTurns[0]!.messages[3]!,
      ],
    }
    const overGiant = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: transcript.slice(0, 4),
      compressions: [],
      wireTurns: [giantTurn, wireTurns[1]!],
      liveTailMessage: '继续排查',
      softBudgetTokens: 10_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(overGiant.shouldAutoCompress).toBe(true)
    expect(overGiant.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 2 })
  })

  it('does not fold active window when totalUserTurns === 0 (pure system_event wireTurns) and keeps latest turn intact', () => {
    const emptyBoard = extractCompactLiveBoardSnapshot({
      generatedAt: '2026-12-30T11:11:00.000Z',
      scope: { kind: 'device' },
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })
    const makeEventTurns = (count: number, payloadRepeat: number): {
      transcript: HostAgentTranscriptEntry[]
      wireTurns: MaterializedWireTurn[]
    } => {
      const transcript: HostAgentTranscriptEntry[] = []
      const wireTurns: MaterializedWireTurn[] = []
      for (let t = 1; t <= count; t += 1) {
        const eSeq = (t - 1) * 2 + 1
        const aSeq = eSeq + 1
        transcript.push(
          { seq: eSeq, at: '2026-12-30T11:11:00.000Z', kind: 'system_event', source: 'task.completed', summary: `后台事件轮次 #${t}` },
          { seq: aSeq, at: '2026-12-30T11:11:05.000Z', kind: 'assistant', text: `事件处理结论 #${t}`, origin: 'event' },
        )
        wireTurns.push({
          turnSeq: eSeq,
          endSeq: aSeq,
          epoch: 1,
          isBaseline: t === 1,
          boardSnapshot: emptyBoard,
          messages: [
            { role: 'user', content: `【后台事件轮次】事件 #${t}` },
            { role: 'assistant', text: '', toolCalls: [{ callId: `ev-${t}`, name: 'get_task_detail', input: { chatId: `t-${t}` }, rawInputJson: `{"chatId":"t-${t}"}` }] },
            { role: 'user_tool_results', results: [{ callId: `ev-${t}`, name: 'get_task_detail', content: `事件${t}详情：${'巡检日志输出与验证明细'.repeat(payloadRepeat)}` }] },
            { role: 'assistant', text: `事件处理结论 #${t}`, toolCalls: [] },
          ],
        })
      }
      return { transcript, wireTurns }
    }

    // 1. 4 轮大体积纯事件 wireTurns 触达 softBudget：严禁折叠全窗口，仅通过 fallback 建议压缩前 2 轮 [1..4]，尾部 2 轮完整保留
    const fourEvents = makeEventTurns(4, 240)
    const pruned4 = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: fourEvents.transcript,
      compressions: [],
      wireTurns: fourEvents.wireTurns,
      liveTailMessage: '',
      softBudgetTokens: 12_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const serialized4 = JSON.stringify(pruned4.messages)
    expect(serialized4).not.toContain('早期对话确定性摘要')
    expect(serialized4).toContain('事件处理结论 #1')
    expect(serialized4).toContain('事件处理结论 #4')
    expect(pruned4.shouldAutoCompress).toBe(true)
    expect(pruned4.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 4 })
    expect(pruned4.stats.estimatedTokens).toBeGreaterThan(15_000)

    // 2. 2 轮纯事件：首轮中等 (<12K) 不触发微碎片；首轮超大 (>=12K) 仅建议首轮 [1..2]，绝不包含最后 1 轮
    const twoMedium = makeEventTurns(2, 240)
    const pruned2Medium = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: twoMedium.transcript,
      compressions: [],
      wireTurns: twoMedium.wireTurns,
      liveTailMessage: '',
      softBudgetTokens: 6_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(pruned2Medium.shouldAutoCompress).toBe(false)
    expect(JSON.stringify(pruned2Medium.messages)).not.toContain('早期对话确定性摘要')

    const twoGiant = makeEventTurns(2, 950)
    const pruned2Giant = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: twoGiant.transcript,
      compressions: [],
      wireTurns: twoGiant.wireTurns,
      liveTailMessage: '',
      softBudgetTokens: 10_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(pruned2Giant.shouldAutoCompress).toBe(true)
    expect(pruned2Giant.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 2 })
    expect(JSON.stringify(pruned2Giant.messages)).toContain('事件处理结论 #2')

    // 3. 仅 1 轮超大纯事件越过 softBudget：不触发压缩且完整保留原文
    const oneGiant = makeEventTurns(1, 950)
    const pruned1Giant = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: oneGiant.transcript,
      compressions: [],
      wireTurns: oneGiant.wireTurns,
      liveTailMessage: '',
      softBudgetTokens: 10_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(pruned1Giant.shouldAutoCompress).toBe(false)
    expect(JSON.stringify(pruned1Giant.messages)).toContain('事件处理结论 #1')
    expect(JSON.stringify(pruned1Giant.messages)).not.toContain('早期对话确定性摘要')
  })

  it('handles leading system_event across <=8 vs >8 user turns and preserves exact stats with skipEphemeralPrune', () => {
    const buildWithLeadingEvents = (userTurns: number): HostAgentTranscriptEntry[] => {
      const entries: HostAgentTranscriptEntry[] = [
        { seq: 1, at: '2026-12-30T11:00:00.000Z', kind: 'system_event', source: 'cron', summary: '前置巡检事件一：' + '巡检详情'.repeat(40) },
        { seq: 2, at: '2026-12-30T11:00:05.000Z', kind: 'assistant', text: '前置巡检响应一：' + '详细状态'.repeat(120), origin: 'event' },
      ]
      let seq = 2
      for (let u = 1; u <= userTurns; u += 1) {
        entries.push(
          { seq: ++seq, at: '2026-12-30T11:01:00.000Z', kind: 'user', text: `用户轮次 #${u}：` + '需求上下文'.repeat(120) },
          { seq: ++seq, at: '2026-12-30T11:01:05.000Z', kind: 'assistant', text: `助手回复 #${u}：` + '执行结果'.repeat(120), origin: 'user' },
        )
      }
      return entries
    }

    // 1. totalUserTurns = 3 (<=8) 含前置 system_event：activeCutoffUserTurn===0，跳过首段折叠，前置事件不被误折
    const shortLead = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: buildWithLeadingEvents(3),
      compressions: [],
      liveTailMessage: '继续',
      softBudgetTokens: 2_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const shortStr = JSON.stringify(shortLead.messages)
    expect(shortStr).not.toContain('早期对话确定性摘要')
    expect(shortStr).toContain('前置巡检事件一')

    // 2. totalUserTurns = 10 (>8) 含前置 system_event：按低水位滞回一次性批量压回低水位，且当轮不做内存临时折叠以保住热缓存
    const longEntries = buildWithLeadingEvents(10)
    const longLead = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: longEntries,
      compressions: [],
      liveTailMessage: '继续',
      softBudgetTokens: 4_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(longLead.shouldAutoCompress).toBe(true)
    expect(longLead.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 18 })
    const longStr = JSON.stringify(longLead.messages)
    expect(longStr).not.toContain('早期对话确定性摘要')
    expect(longStr).toContain('用户轮次 #1')
    expect(longStr).toContain('用户轮次 #10')

    // 2b. 滞回低水位验证：单次建议区间一次性压回 softBudget * 0.6，避免仅压 1-2 轮微碎片抖动
    const hysteresisEntries = buildWithLeadingEvents(10)
    const hysteresisPruned = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: hysteresisEntries,
      compressions: [],
      liveTailMessage: '继续',
      softBudgetTokens: 8_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(hysteresisPruned.shouldAutoCompress).toBe(true)
    // 10 轮总计约 9.8k tokens，softBudget=8k -> 低水位目标 4.8k，需一次性卸掉 >=5k（多轮批次而非仅 2 轮）
    expect(hysteresisPruned.suggestedCompressRange!.startSeq).toBe(1)
    expect(hysteresisPruned.suggestedCompressRange!.endSeq).toBeGreaterThanOrEqual(12)
    expect(hysteresisPruned.suggestedCompressRange!.endSeq).toBeLessThanOrEqual(18)
    expect(JSON.stringify(hysteresisPruned.messages)).not.toContain('早期对话确定性摘要')

    // 3. skipEphemeralPrune: true 跳过内存临时折叠与硬水位裁剪，如实反映未持久压缩窗口的真实 Token 体积
    const hardCapped = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: longEntries,
      compressions: [],
      liveTailMessage: '继续',
      softBudgetTokens: 2_000,
      hardBudgetTokens: 3_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    const persistedStatsOnly = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: longEntries,
      compressions: [],
      liveTailMessage: '继续',
      skipEphemeralPrune: true,
      softBudgetTokens: 2_000,
      hardBudgetTokens: 3_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(hardCapped.stats.estimatedTokens).toBeLessThanOrEqual(3_000)
    expect(persistedStatsOnly.shouldAutoCompress).toBe(false)
    expect(persistedStatsOnly.stats.estimatedTokens).toBeGreaterThan(hardCapped.stats.estimatedTokens * 2)
    expect(JSON.stringify(persistedStatsOnly.messages)).not.toContain('早期对话确定性摘要')
    expect(JSON.stringify(persistedStatsOnly.messages)).not.toContain('硬水位自动裁剪')

    // 4. 硬水位紧急压缩：当 rawEstimatedTokens >= hardBudget 且保留 2 轮不足以回落至 hardBudget 以下时，临时放宽尾部保留至 1 轮
    const giantTurnTranscript: HostAgentTranscriptEntry[] = [
      { seq: 1, at: '2026-12-28T01:00:00.000Z', kind: 'user', text: '第 1 轮超胖轨迹：' + '架构排查细节'.repeat(900) },
      { seq: 2, at: '2026-12-28T01:00:10.000Z', kind: 'assistant', text: '第 1 轮结论：' + '验证日志输出'.repeat(900), origin: 'user' },
      { seq: 3, at: '2026-12-28T01:01:00.000Z', kind: 'user', text: '第 2 轮超胖轨迹：' + '第二轮排查详情'.repeat(900) },
      { seq: 4, at: '2026-12-28T01:01:10.000Z', kind: 'assistant', text: '第 2 轮结论：' + '第二轮回归结果'.repeat(900), origin: 'user' },
      { seq: 5, at: '2026-12-28T01:02:00.000Z', kind: 'user', text: '第 3 轮简短追问' },
      { seq: 6, at: '2026-12-28T01:02:10.000Z', kind: 'assistant', text: '第 3 轮简短回复', origin: 'user' },
    ]
    // 仅超软水位未超硬水位时，严格保留最近 2 轮（仅建议压缩第 1 轮 seq:1-2）
    const softOnlyKeepTwo = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: giantTurnTranscript,
      compressions: [],
      liveTailMessage: '继续',
      softBudgetTokens: 10_000,
      hardBudgetTokens: 60_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(softOnlyKeepTwo.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 2 })
    // 跨过硬水位（保留第 2+3 轮仍 >= hardBudget=16_000）且启用 keepSuggestedRangeWhenSkipEphemeral 时，放宽尾部保留至 1 轮（压缩 seq:1-4）
    const hardRelaxKeepOne = buildPrunedLlmMessages({
      systemPrefix: 'SYS',
      transcript: giantTurnTranscript,
      compressions: [],
      liveTailMessage: '',
      skipEphemeralPrune: true,
      keepSuggestedRangeWhenSkipEphemeral: true,
      softBudgetTokens: 10_000,
      hardBudgetTokens: 16_000,
      archiveDigestCount: 0,
      memoryBytes: 0,
    })
    expect(hardRelaxKeepOne.shouldAutoCompress).toBe(true)
    expect(hardRelaxKeepOne.suggestedCompressRange).toEqual({ startSeq: 1, endSeq: 4 })
    expect(hardRelaxKeepOne.stats.estimatedTokens).toBeGreaterThanOrEqual(16_000)
  })
})
