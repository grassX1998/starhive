import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { HostProposal } from '@starhive/protocol'

import { filterActionableTelemetryProposals } from '../cron/scoutRunner.js'
import { ProposalStore } from '../hostAgent/proposalStore.js'
import { MAX_LIVE_BOARD_PENDING_PROPOSALS, renderLayer2LiveStateBoard } from '../hostAgent/stateProjection.js'
import { DEVICE_HOST_ID } from '../hostAgent/storeHelpers.js'
import { HierarchicalMemoryStore } from '../memory/store.js'
import {
  evaluateAdoptedProposalEffects,
  evaluateSignalGate,
  evaluateTelemetryClusteringWakeup,
  normalizeThreePartFingerprint,
} from './clusterGate.js'
import {
  MAX_DIGEST_BYTES,
  capDigestBytes,
  captureChatSessionDigest,
  captureFlowRunDigest,
  digestsPath,
  isAllowedTelemetryPath,
  summarizeHostTranscriptEntries,
} from './sessionDigest.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-telemetry-v2-'))
  tempDirs.push(dir)
  return dir
}

function writeJson(filePath: string, value: unknown): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${JSON.stringify(value)}\n`, 'utf8')
}

function writeJsonl(filePath: string, items: readonly unknown[]): void {
  mkdirSync(join(filePath, '..'), { recursive: true })
  writeFileSync(filePath, `${items.map(i => JSON.stringify(i)).join('\n')}\n`, 'utf8')
}

afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true })
})

describe('轻量遥测与聚类闭环 v2（含 4 类历史噪音硬过滤 + Dreaming 分层记忆出口）', () => {
  it('物理白名单阻断密钥目录与 symlink 逃逸，且单条摘要严格 <=1.5KB', () => {
    const root = makeTempRoot()
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SECRET', 'utf8')
    const chatDir = join(root, 'state', 'chats', 'c1')
    mkdirSync(chatDir, { recursive: true })
    const escapeLink = join(chatDir, 'events.jsonl')
    symlinkSync(secretFile, escapeLink)

    expect(isAllowedTelemetryPath(root, join(chatDir, 'meta.json'))).toBe(true)
    expect(isAllowedTelemetryPath(root, join(chatDir, 'remote-status.json'))).toBe(true)
    expect(isAllowedTelemetryPath(root, secretFile)).toBe(false)
    expect(isAllowedTelemetryPath(root, escapeLink)).toBe(false)

    const capped = capDigestBytes({
      title: 'T'.repeat(300),
      snippets: Array.from({ length: 20 }, (_, i) => `snip-${i}-${'x'.repeat(200)}`),
    })
    expect(Buffer.byteLength(JSON.stringify(capped), 'utf8')).toBeLessThanOrEqual(MAX_DIGEST_BYTES)
  })

  it.each([
    { label: 'version_recycle', exitReason: 'version_recycle', expectRestart: false },
    { label: 'proxy_recycle', exitReason: 'proxy_recycle', expectRestart: false },
    { label: 'graceful_close', exitReason: 'graceful_close', expectRestart: false },
    { label: 'workspace_promote', exitReason: 'workspace_promote', expectRestart: false },
    { label: '异常 crash 仍命中', exitReason: 'crash', expectRestart: true },
  ])('噪音 1 过滤：$label -> expectRestart=$expectRestart', ({ exitReason, expectRestart }) => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    writeJson(join(root, 'state', 'chats', 'rec01', 'meta.json'), {
      chatId: 'rec01',
      engine: 'claude',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'agent',
      updatedAt: '2026-12-16T09:00:00.000Z',
      closedAt: '2026-12-16T09:00:00.000Z',
      hostInstances: [
        { instance: 'i1', startedAt: '2026-12-16T08:00:00.000Z', endedAt: '2026-12-16T08:30:00.000Z', exitReason },
        { instance: 'i2', startedAt: '2026-12-16T08:31:00.000Z', endedAt: '2026-12-16T09:00:00.000Z', exitReason: 'graceful_close' },
      ],
    })
    writeJsonl(join(root, 'state', 'chats', 'rec01', 'events.jsonl'), [
      { seq: 1, event: { type: 'user_message', text: '继续' } },
      { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 2000, cacheReadTokens: 1500 } } },
    ])

    const digest = captureChatSessionDigest(root, 'rec01', { now })
    expect(digest).not.toBeNull()
    expect(existsSync(digestsPath(root))).toBe(true)
    expect(Buffer.byteLength(JSON.stringify(digest), 'utf8')).toBeLessThanOrEqual(MAX_DIGEST_BYTES)
    const gate = evaluateSignalGate(digest!)
    expect(gate.signals.some(s => s.kind === 'host_restart')).toBe(expectRestart)
    expect(gate.passed).toBe(expectRestart)
  })

  it('噪音 2 过滤：Host 自省工具读旧 [REDACTED] 不触发自指递归，非自省工具仍命中', () => {
    const safe = summarizeHostTranscriptEntries([
      {
        seq: 1,
        kind: 'assistant',
        text: '查到旧提案包含 [REDACTED] 污染描述',
        toolCalls: [
          { name: 'get_proposal', outputText: 'context: path=/[REDACTED]/worktrees' },
          { name: 'read_history', outputText: 'err: [REDACTED]' },
          { name: 'explore_memory', outputText: '[REDACTED] note' },
        ],
      },
    ])
    expect(safe.metrics.redactedCount).toBe(0)

    const polluted = summarizeHostTranscriptEntries([
      {
        seq: 2,
        kind: 'assistant',
        text: '派发完成',
        toolCalls: [{ name: 'dispatch_task', outputText: 'cwd=/[REDACTED]/repo' }],
      },
    ])
    expect(polluted.metrics.redactedCount).toBe(1)
  })

  it.each([
    { label: 'archiveReason=merged', metaPatch: { archiveReason: 'merged' } },
    { label: 'archiveReason=completed', metaPatch: { archiveReason: 'completed' } },
    { label: 'mergedLocallyAt', metaPatch: { workspace: { mode: 'worktree', mergedLocallyAt: '2026-12-16T09:20:00.000Z' } } },
    { label: 'remote-status PR merged', metaPatch: {}, prMerged: true },
  ])('噪音 3 过滤：过程失败但终态自愈 ($label) 0 误报', ({ metaPatch, prMerged }) => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    writeJson(join(root, 'state', 'chats', 'heal01', 'meta.json'), {
      chatId: 'heal01',
      engine: 'claude',
      cwd: '/workspace/starhive',
      projectPath: '/workspace/starhive',
      mode: 'agent',
      updatedAt: '2026-12-16T09:00:00.000Z',
      closedAt: '2026-12-16T09:00:00.000Z',
      hostInstances: [
        { instance: 'i1', startedAt: '2026-12-16T08:00:00.000Z' },
        { instance: 'i2', startedAt: '2026-12-16T08:10:00.000Z' },
      ],
      ...metaPatch,
    })
    if (prMerged) {
      writeJson(join(root, 'state', 'chats', 'heal01', 'remote-status.json'), {
        pr: { number: 333, state: 'merged' },
      })
    }
    writeJsonl(join(root, 'state', 'chats', 'heal01', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', message: 'transient CI error' } },
      { seq: 2, event: { type: 'tool_call', status: 'failed' } },
      { seq: 3, event: { type: 'tool_call', status: 'failed' } },
      { seq: 4, event: { type: 'tool_call', status: 'succeeded' } },
    ])

    const digest = captureChatSessionDigest(root, 'heal01', { now })
    expect(digest?.selfHealed).toBe(true)
    expect(evaluateSignalGate(digest!).passed).toBe(false)
  })

  it('噪音 4 与完整闭环：digests.jsonl 聚类、Dreaming 记忆分流、0-Token 跳过、作用域收敛、Top-3 预算与复验', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-16T10:00:00.000Z')
    const projectPath = '/workspace/starhive'

    for (const [idx, id] of ['c-dup-1', 'c-dup-2'].entries()) {
      writeJson(join(root, 'state', 'chats', id, 'meta.json'), {
        chatId: id,
        engine: 'codex',
        cwd: projectPath,
        projectPath,
        mode: 'agent',
        updatedAt: `2026-12-16T09:0${idx}:00.000Z`,
        closedAt: `2026-12-16T09:0${idx}:00.000Z`,
        hostInstances: [{ instance: 'i1', startedAt: '2026-12-16T08:50:00.000Z' }],
      })
      writeJsonl(join(root, 'state', 'chats', id, 'events.jsonl'), [
        { seq: 1, event: { type: 'user_message', text: '不对，重新来' } },
        { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 6000, cacheReadTokens: 0 } } },
        { seq: 3, event: { type: 'user_message', text: '别这样处理，错了' } },
        { seq: 4, event: { type: 'turn_end', usage: { inputTokens: 7000, cacheReadTokens: 0 } } },
      ])
      captureChatSessionDigest(root, id, { now })
    }
    captureFlowRunDigest(root, {
      runId: 'run_abc123',
      flowId: 'flow-daily',
      botId: 'bot:host:dev1',
      triggerSource: 'schedule',
      status: 'silent',
      startedAt: '2026-12-16T09:05:00.000Z',
      finishedAt: '2026-12-16T09:05:01.000Z',
      durationMs: 1000,
      stepResults: [],
    })
    expect(readFileSync(digestsPath(root), 'utf8').trim().split('\n')).toHaveLength(3)

    // 阶段 2 聚类唤醒 + Dreaming 分层记忆 Inbox 出口
    const memoryStore = new HierarchicalMemoryStore(root)
    const wake1 = evaluateTelemetryClusteringWakeup({ brokerRoot: root, now, memoryStore })
    expect(wake1.shouldWake).toBe(true)
    expect(wake1.routedMemoryCount).toBe(1)
    expect(wake1.context).toContain('dcp_memory:zero_cache_hit:starhive')
    expect(wake1.context).toContain('occ=2')
    expect(wake1.context).toContain('scope=project:/workspace/starhive')
    const inboxEntries = memoryStore.readInboxEntries({ kind: 'project', projectPath })
    expect(inboxEntries).toHaveLength(1)
    expect(inboxEntries[0]?.content).toContain('prompt_skill:high_correction:starhive')

    // 无新摘要时 0-Token 跳过
    const wake2 = evaluateTelemetryClusteringWakeup({ brokerRoot: root, now, memoryStore })
    expect(wake2.shouldWake).toBe(false)
    expect(wake2.clusters).toHaveLength(0)

    // 准入门禁：拦截 review:chat:* 与空 affectedFiles 代码提案，保留 append_memory 并三段式聚重
    const gated = filterActionableTelemetryProposals([
      {
        title: '机械单会话模板',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'review:chat:c-dup-1',
        summary: '机械模板',
        context: 'ctx',
        proposedPlan: 'plan',
        affectedFiles: [],
      },
      {
        title: '空文件代码提案',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'engine_adapter:error_or_crash:codex',
        summary: '空文件',
        context: 'ctx',
        proposedPlan: 'plan',
        affectedFiles: [],
        applyAction: 'dispatch_task',
      },
      {
        title: '固化巡检 Flow 提案',
        category: 'ux_attention',
        severity: 'medium',
        fingerprint: 'ux_attention:flow_automation:starhive:seq-1-20',
        summary: '自动化巡检',
        context: 'ctx',
        proposedPlan: '创建只读巡检 Flow',
        affectedFiles: [],
        applyAction: 'upsert_flow',
      },
      {
        title: '修复 Cache 失效 A',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-1',
        summary: 's1',
        context: 'c1',
        proposedPlan: 'p1',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        applyAction: 'dispatch_task',
        evidenceRefs: ['chat:c-dup-1'],
      },
      {
        title: '修复 Cache 失效 B',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-2',
        summary: 's2',
        context: 'c2',
        proposedPlan: 'p2',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        applyAction: 'dispatch_task',
        evidenceRefs: ['chat:c-dup-2'],
      },
    ])
    expect(gated).toHaveLength(2)
    expect(gated[0]?.fingerprint).toBe('dcp_memory:zero_cache_hit:starhive')
    expect(gated[0]?.occurrenceCount).toBe(2)
    expect(gated[0]?.evidenceRefs).toEqual(['chat:c-dup-1', 'chat:c-dup-2'])
    expect(normalizeThreePartFingerprint('dcp_memory:zero_cache_hit:starhive:seq-1-50', 'dcp_memory')).toBe(
      'dcp_memory:zero_cache_hit:starhive',
    )

    // ProposalStore 自动收敛 device -> project 作用域 & stateProjection Top-3 注意力预算
    const store = new ProposalStore(root)
    const pA = store.createOrAccumulate(
      {
        scope: { kind: 'device' },
        title: 'P1',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-1',
        summary: 's',
        context: 'c',
        proposedPlan: 'p',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        evidenceRefs: ['chat:c-dup-1'],
      },
      '2026-12-16T10:00:00.000Z',
    )
    expect(pA?.proposal.scope).toEqual({ kind: 'project', projectPath })
    const pB = store.createOrAccumulate(
      {
        scope: { kind: 'device' },
        title: 'P1 dup',
        category: 'dcp_memory',
        severity: 'high',
        fingerprint: 'dcp_memory:zero_cache_hit:starhive:chat:c-dup-2',
        summary: 's',
        context: 'c',
        proposedPlan: 'p',
        affectedFiles: ['packages/broker/src/hostAgent/stateProjection.ts'],
        evidenceRefs: ['chat:c-dup-2'],
      },
      '2026-12-16T10:05:00.000Z',
    )
    expect(pB?.created).toBe(false)
    expect(pB?.proposal.occurrenceCount).toBe(2)

    for (const [idx, severity] of (['low', 'medium', 'critical', 'high'] as const).entries()) {
      store.create(
        {
          scope: { kind: 'device' },
          title: `Extra-${severity}`,
          category: 'ux_attention',
          severity,
          fingerprint: `ux_attention:sig-${idx}:target`,
          summary: `summary-${severity}`,
          context: 'c',
          proposedPlan: 'p',
          affectedFiles: ['a.ts'],
        },
        `2026-12-16T10:1${idx}:00.000Z`,
      )
    }
    const boardText = renderLayer2LiveStateBoard({
      board: {
        generatedAt: '2026-12-16T10:20:00.000Z',
        scope: { kind: 'device' },
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 5,
        enabledCronsCount: 0,
      },
      pendingProposals: store.list(DEVICE_HOST_ID),
      crons: [],
    })
    expect(MAX_LIVE_BOARD_PENDING_PROPOSALS).toBe(3)
    expect(boardText).toContain('Extra-critical')
    expect(boardText).toContain('P1')
    expect(boardText).toContain('x2')
    expect(boardText).toContain('其余 2 条低优先级待确认提案省略')
    expect(boardText).not.toContain('Extra-low')

    // Phase C adoptedAt 前后收敛复验
    const reports = evaluateAdoptedProposalEffects(
      [{ ...pA!.proposal, adoptedAt: '2026-12-16T10:00:00.000Z' } as HostProposal],
      [
        { at: '2026-12-16T09:00:00.000Z', counts: { zero_cache_hit: 5 }, scannedCount: 6 },
        { at: '2026-12-16T12:00:00.000Z', counts: { zero_cache_hit: 1 }, scannedCount: 6 },
      ],
    )
    expect(reports[0]).toMatchObject({ beforeCount: 5, afterCount: 1, delta: -4, status: 'improved' })
  })
})
