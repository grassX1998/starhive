import { appendFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

import { describe, expect, it } from 'vitest'

import {
  MAX_HOST_MEMORY_CHARS,
  type HostAgentStateBoard,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  RECENT_FULL_COMPRESSED_SPANS,
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  estimateTokens,
  mergeCompressionSpan,
  searchTranscriptHistory,
  summarizeDetailToolOutput,
} from './contextPruner.js'
import {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import { HostAgentStore, hostIdForScope } from './store.js'
import { useTempRoots } from './testFixtures.js'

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
          engine: 'claude',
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
    const boardText = renderLayer2LiveStateBoard({ board, crons: [] })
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
    const manyTools = Array.from({ length: 80 }, (_, idx) => ({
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
      expect(entry.toolCalls).toHaveLength(64)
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
})
