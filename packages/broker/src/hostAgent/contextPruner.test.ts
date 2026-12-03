import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import {
  MAX_HOST_MEMORY_CHARS,
  type HostAgentStateBoard,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

import {
  buildDeterministicSpanSummary,
  buildPrunedLlmMessages,
  mergeCompressionSpan,
  searchTranscriptHistory,
} from './contextPruner.js'
import {
  attachLiveBoardToPayload,
  buildLayer0SystemPrefix,
  renderLayer2LiveStateBoard,
} from './stateProjection.js'
import { HostAgentStore, hostIdForScope } from './store.js'

const tempDirs: string[] = []
function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-host-agent-r2-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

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
    const digests = [
      { at: '2026-12-01T10:00:00.000Z', kind: 'task' as const, refId: 't1', line: '完成迁移' },
    ]
    const prefixA = buildLayer0SystemPrefix({ scope, memory: '规则 A', archiveDigests: digests })
    const prefixB = buildLayer0SystemPrefix({ scope, memory: '规则 A', archiveDigests: digests })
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
      pendingProposalsCount: 1,
      enabledCronsCount: 1,
    }
    const boardText = renderLayer2LiveStateBoard({ board, pendingProposals: [], crons: [] })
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
        archiveDigests: [],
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
})
