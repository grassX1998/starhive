import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { filterActionableTelemetryFindings } from '../cron/scoutRunner.js'
import { HierarchicalMemoryStore } from '../memory/store.js'
import { classifyTelemetryDomain } from './botRouter.js'
import { telemetryClusterToFinding } from './phase2Runner.js'
import {
  classifyClusterDispatchTier,
  clusterHighSignalDigests,
  deduplicateLatestDigests,
  evaluateAdoptedFindingEffects,
  evaluateSignalGate,
  evaluateTelemetryClusteringWakeup,
  normalizeThreePartFingerprint,
} from './clusterGate.js'
import {
  DIGEST_COLLECTOR_VERSION,
  MAX_DIGEST_BYTES,
  appendSessionDigest,
  capDigestBytes,
  captureChatSessionDigest,
  captureFlowRunDigest,
  countPollutionRedactedMarkers,
  digestsPath,
  emptyTelemetryMetrics,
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
        text: '查到自省工具包含 [REDACTED] 污染描述',
        toolCalls: [
          { name: 'list_flows', outputText: 'context: path=/[REDACTED]/worktrees' },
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
    expect(wake1.context).toContain('dcp_memory:zero_cache_hit:codex')
    expect(wake1.context).toContain('occ=2')
    expect(wake1.context).toContain('scope=device')
    const inboxEntries = memoryStore.readInboxEntries({ kind: 'project', projectPath })
    expect(inboxEntries).toHaveLength(1)
    expect(inboxEntries[0]?.content).toContain('prompt_skill:high_correction:starhive')

    // 无新摘要时 0-Token 跳过
    const wake2 = evaluateTelemetryClusteringWakeup({ brokerRoot: root, now, memoryStore })
    expect(wake2.shouldWake).toBe(false)
    expect(wake2.clusters).toHaveLength(0)

    // 准入门禁：拦截 review:chat:* 与空 affectedFiles 缺陷项，三段式聚重
    const gated = filterActionableTelemetryFindings([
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
        title: '空文件代码缺陷',
        category: 'engine_adapter',
        severity: 'high',
        fingerprint: 'engine_adapter:error_or_crash:codex',
        summary: '空文件',
        context: 'ctx',
        proposedPlan: 'plan',
        affectedFiles: [],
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
        evidenceRefs: ['chat:c-dup-2'],
      },
    ])
    expect(gated).toHaveLength(1)
    expect(gated[0]?.fingerprint).toBe('dcp_memory:zero_cache_hit:starhive')
    expect(gated[0]?.occurrenceCount).toBe(2)
    expect(gated[0]?.evidenceRefs).toEqual(['chat:c-dup-1', 'chat:c-dup-2'])
    expect(normalizeThreePartFingerprint('dcp_memory:zero_cache_hit:starhive:seq-1-50', 'dcp_memory')).toBe(
      'dcp_memory:zero_cache_hit:starhive',
    )

    // Phase C adoptedAt 前后收敛复验
    const reports = evaluateAdoptedFindingEffects(
      [
        {
          chatId: 'plan-adopted-1',
          title: 'P1',
          findingMeta: {
            fingerprint: 'dcp_memory:zero_cache_hit:starhive',
            category: 'dcp_memory',
            severity: 'high',
            occurrenceCount: 2,
            adoptedAt: '2026-12-16T10:00:00.000Z',
          },
        },
      ],
      [
        { at: '2026-12-16T09:00:00.000Z', counts: { zero_cache_hit: 5 }, scannedCount: 6 },
        { at: '2026-12-16T12:00:00.000Z', counts: { zero_cache_hit: 1 }, scannedCount: 6 },
      ],
    )
    expect(reports[0]).toMatchObject({ beforeCount: 5, afterCount: 1, delta: -4, status: 'improved' })
  })

  it.each([
    {
      label: 'kind=read 读源码含 [REDACTED] 字面量',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'read', detail: { path: 'packages/broker/src/telemetry/telemetry.test.ts' }, output: "expect(x).toContain('[REDACTED]')\n// `[REDACTED]`" } },
      ],
      expectCount: 0,
    },
    {
      label: 'kind=shell 执行 git grep 检索源码',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'shell', detail: { command: 'git grep -n REDACTED packages/broker' }, output: 'sessionDigest.ts:140: if (!text.includes("[REDACTED]")) return 0' } },
      ],
      expectCount: 0,
    },
    {
      label: 'user/assistant 自然语言讨论 [REDACTED]',
      events: [
        { seq: 1, event: { type: 'user_message', text: '排查 `[REDACTED]` 误报问题' } },
        { seq: 2, event: { type: 'message', role: 'assistant', text: '本次并非真实 [REDACTED] 脱敏污染' } },
      ],
      expectCount: 0,
    },
    {
      label: 'tool_call detail.path 被误脱敏',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'read', summary: '读取文件 /[REDACTED]/repo/a.ts', detail: { path: '/[REDACTED]/repo/a.ts' }, output: 'ok' } },
      ],
      expectCount: 1,
    },
    {
      label: 'tool_call detail.command 被误脱敏',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'shell', summary: '运行命令 ls -la [REDACTED]', detail: { command: 'ls -la [REDACTED]' }, output: 'ok' } },
      ],
      expectCount: 1,
    },
    {
      label: '普通命令输出与 error 含真实脱敏污染',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'shell', detail: { command: 'node script.mjs' }, output: 'cwd=/[REDACTED]/repo\nconst s = "[REDACTED]"' } },
        { seq: 2, event: { type: 'error', message: 'failed to open workspace=[REDACTED]' } },
      ],
      expectCount: 2,
    },
    {
      label: 'detail.url 合法查询密钥脱敏不误报',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'web', detail: { url: 'https://example.com?token=[REDACTED]' }, output: 'ok' } },
      ],
      expectCount: 0,
    },
    {
      label: 'detail.url 域名被误脱敏仍命中',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'web', detail: { url: 'https://[REDACTED].corp/api' }, output: 'ok' } },
      ],
      expectCount: 1,
    },
  ])('redacted_pollution 口径回归：$label -> count=$expectCount', ({ events, expectCount }) => {
    const root = makeTempRoot()
    writeJson(join(root, 'state', 'chats', 'red01', 'meta.json'), {
      chatId: 'red01',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'red01', 'events.jsonl'), events)
    const digest = captureChatSessionDigest(root, 'red01')
    expect(digest?.metrics.redactedCount).toBe(expectCount)
    if (expectCount > 0) {
      expect(digest?.snippets.some(s => s.startsWith('redacted:'))).toBe(true)
    }
  })

  it.each([
    {
      label: 'manage_task(kill) 清理守护进程 exitCode=-1',
      events: [
        { seq: 1, event: { type: 'tool_call', id: 'd1', kind: 'shell', status: 'failed', detail: { command: 'pnpm dev', exitCode: -1 }, output: 'Command was terminated by signal or canceled.' } },
        { seq: 2, event: { type: 'tool_call', id: 'd2', kind: 'shell', status: 'failed', detail: { command: 'vite', exitCode: -1 }, output: 'Command was terminated by signal or canceled.' } },
      ],
      expectMaxConsecutive: 0,
    },
    {
      label: 'read_file 只读探测不存在路径',
      events: [
        { seq: 1, event: { type: 'tool_call', id: 'r1', kind: 'read', status: 'failed', detail: { path: '/repo/a.json' }, output: 'Error: file does not exist' } },
        { seq: 2, event: { type: 'tool_call', id: 'r2', kind: 'read', status: 'failed', detail: { path: '/repo/b.json' }, output: 'ENOENT: no such file or directory' } },
        { seq: 3, event: { type: 'tool_call', id: 'r3', name: 'read_file', status: 'failed', output: 'path does not exist' } },
      ],
      expectMaxConsecutive: 0,
    },
    {
      label: '同一 tool_call id 重复推送失败仅计 1 次',
      events: [
        { seq: 1, event: { type: 'tool_call', id: 'dup-fail', kind: 'shell', status: 'failed', detail: { command: 'pnpm test', exitCode: 1 }, output: 'test failed' } },
        { seq: 2, event: { type: 'tool_call', id: 'dup-fail', kind: 'shell', status: 'failed', detail: { command: 'pnpm test', exitCode: 1 }, output: 'test failed' } },
      ],
      expectMaxConsecutive: 1,
    },
    {
      label: '真实不同工具连续失败仍命中',
      events: [
        { seq: 1, event: { type: 'tool_call', id: 'f1', kind: 'shell', status: 'failed', detail: { command: 'pnpm build', exitCode: 2 }, output: 'compile error' } },
        { seq: 2, event: { type: 'tool_call', id: 'f2', kind: 'read', status: 'failed', detail: { path: '/etc/shadow' }, output: 'EACCES: permission denied' } },
      ],
      expectMaxConsecutive: 2,
    },
  ])('连续失败噪声过滤：$label -> maxConsecutiveFailures=$expectMaxConsecutive', ({ events, expectMaxConsecutive }) => {
    const root = makeTempRoot()
    writeJson(join(root, 'state', 'chats', 'cf01', 'meta.json'), {
      chatId: 'cf01',
      engine: 'agy',
      projectPath: '/workspace/spservice',
      updatedAt: '2026-12-16T10:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'cf01', 'events.jsonl'), events)
    const digest = captureChatSessionDigest(root, 'cf01')
    expect(digest?.metrics.maxConsecutiveFailures).toBe(expectMaxConsecutive)
  })

  it('evidenceRef 折叠去重：onChatClosed + onChatArchived 双写仅取最新终态快照，不翻倍且不绕过自愈抑制', () => {
    const root = makeTempRoot()
    const baseMetrics = { ...emptyTelemetryMetrics(), maxConsecutiveFailures: 3 }
    // 同一会话先写 open/selfHealed=false，55ms 后写 completed/selfHealed=true
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dual-heal',
      evidenceRef: 'chat:dual-heal',
      engine: 'agy',
      projectPath: '/workspace/spservice',
      updatedAt: '2026-12-16T10:00:00.000Z',
      closed: true,
      terminalOutcome: 'open',
      selfHealed: false,
      metrics: baseMetrics,
      snippets: [],
    })
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dual-heal',
      evidenceRef: 'chat:dual-heal',
      engine: 'agy',
      projectPath: '/workspace/spservice',
      updatedAt: '2026-12-16T10:00:00.055Z',
      closed: true,
      terminalOutcome: 'completed',
      selfHealed: true,
      metrics: baseMetrics,
      snippets: [],
    })
    // 另一会话双写同一 redacted_pollution 信号，仅应计 1 次
    const redMetrics = { ...emptyTelemetryMetrics(), redactedCount: 2 }
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dual-red',
      evidenceRef: 'chat:dual-red',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:01:00.000Z',
      closed: true,
      terminalOutcome: 'open',
      selfHealed: false,
      metrics: redMetrics,
      snippets: ['redacted:cwd=/[REDACTED]/repo'],
    })
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dual-red',
      evidenceRef: 'chat:dual-red',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:01:00.055Z',
      closed: true,
      terminalOutcome: 'completed',
      selfHealed: true,
      metrics: redMetrics,
      snippets: ['redacted:cwd=/[REDACTED]/repo'],
    })

    const wake = evaluateTelemetryClusteringWakeup({ brokerRoot: root, now: new Date('2026-12-16T10:05:00.000Z') })
    expect(wake.scannedCount).toBe(4)
    expect(wake.clusters).toHaveLength(1)
    expect(wake.clusters[0]?.signalKind).toBe('redacted_pollution')
    expect(wake.clusters[0]?.occurrenceCount).toBe(1)
    expect(wake.clusters[0]?.evidenceRefs).toEqual(['chat:dual-red'])
    expect(deduplicateLatestDigests([
      { sourceKind: 'chat', refId: 'a', evidenceRef: 'chat:a', updatedAt: '2026-12-16T10:00:00.000Z', closed: true, terminalOutcome: 'open', selfHealed: false, metrics: emptyTelemetryMetrics(), snippets: [] },
      { sourceKind: 'chat', refId: 'a', evidenceRef: 'chat:a', updatedAt: '2026-12-16T10:00:00.000Z', closed: true, terminalOutcome: 'merged', selfHealed: true, metrics: emptyTelemetryMetrics(), snippets: [] },
    ])[0]?.terminalOutcome).toBe('merged')
  })

  it('作用域归因：engine_adapter 平台级信号按引擎聚合至 device 作用域，不归因到业务仓或 device-workspace', () => {
    const mkEval = (id: string, projectPath: string, engine: string, metricsPatch: Partial<ReturnType<typeof emptyTelemetryMetrics>>) => {
      const digest = {
        sourceKind: 'chat' as const,
        refId: id,
        evidenceRef: `chat:${id}`,
        projectPath,
        engine,
        updatedAt: '2026-12-16T10:00:00.000Z',
        closed: true,
        terminalOutcome: 'open' as const,
        selfHealed: false,
        metrics: { ...emptyTelemetryMetrics(), ...metricsPatch },
        snippets: [],
      }
      return { digest, gate: evaluateSignalGate(digest) }
    }

    const clusters = clusterHighSignalDigests([
      mkEval('c1', '/workspace/spservice', 'agy', { maxConsecutiveFailures: 3 }),
      mkEval('c2', '/home/user/.local/share/starhive-broker2/state/device-workspace', 'agy', { maxConsecutiveFailures: 2 }),
      mkEval('c3', '/home/user/.local/share/starhive-broker2/state/device-workspace', 'agy', { correctionCount: 3, userTurnCount: 4 }),
    ])
    const adapterCluster = clusters.find(c => c.category === 'engine_adapter')
    expect(adapterCluster).toMatchObject({
      fingerprint: 'engine_adapter:consecutive_failures:agy',
      targetKey: 'agy',
      occurrenceCount: 2,
      convergedScope: { kind: 'device' },
    })
    const dwPrefCluster = clusters.find(c => c.category === 'prompt_skill')
    expect(dwPrefCluster?.convergedScope).toEqual({ kind: 'device' })
    expect(dwPrefCluster?.targetKey).not.toBe('device-workspace')
  })

  it('防自指与上下文补全：跳过 findingMeta/cronScout 会话，正常会话提取 ownerBotId 与 deviceId', () => {
    const root = makeTempRoot()
    writeJson(join(root, 'state', 'chats', 'self-finding', 'meta.json'), {
      chatId: 'self-finding',
      engine: 'claude',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:00:00.000Z',
      findingMeta: { fingerprint: 'engine_adapter:error_or_crash:claude', category: 'engine_adapter', severity: 'high', occurrenceCount: 2 },
    })
    writeJson(join(root, 'state', 'chats', 'self-scout', 'meta.json'), {
      chatId: 'self-scout',
      engine: 'claude',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:00:00.000Z',
      cronScout: true,
    })
    writeJson(join(root, 'state', 'chats', 'normal-bot', 'meta.json'), {
      chatId: 'normal-bot',
      engine: 'codex',
      projectPath: '/workspace/app',
      updatedAt: '2026-12-16T10:00:00.000Z',
      orchestrator: { deviceId: 'dev-a', hostId: 'bot:scn_app', botId: 'bot:scn_app', boundAt: '2026-12-16T09:00:00.000Z' },
    })

    expect(captureChatSessionDigest(root, 'self-finding', { deviceId: 'dev-a' })).toBeNull()
    expect(captureChatSessionDigest(root, 'self-scout', { deviceId: 'dev-a' })).toBeNull()
    const normal = captureChatSessionDigest(root, 'normal-bot', { deviceId: 'dev-local' })
    expect(normal).toMatchObject({ ownerBotId: 'bot:scn_app', deviceId: 'dev-local' })
    expect(readFileSync(digestsPath(root), 'utf8').trim().split('\n')).toHaveLength(1)
  })

  it('dcp_memory 指纹按 engine/category 归一化至 device 作用域，且中低危单次工程缺陷仅保留 Tier 1 观测', () => {
    const mkEval = (id: string, projectPath: string, engine: string | undefined, metricsPatch: Partial<ReturnType<typeof emptyTelemetryMetrics>>) => {
      const digest = {
        sourceKind: 'chat' as const,
        refId: id,
        evidenceRef: `chat:${id}`,
        projectPath,
        ...(engine !== undefined ? { engine } : {}),
        updatedAt: '2026-12-16T10:00:00.000Z',
        closed: true,
        terminalOutcome: 'open' as const,
        selfHealed: false,
        metrics: { ...emptyTelemetryMetrics(), ...metricsPatch },
        snippets: [],
      }
      return { digest, gate: evaluateSignalGate(digest) }
    }

    const clusters = clusterHighSignalDigests([
      mkEval('d1', '/workspace/proj-a', 'claude', { cacheEligibleTurns: 3, totalInputTokens: 9000, totalCacheReadTokens: 0 }),
      mkEval('d2', '/workspace/proj-b', 'claude', { cacheEligibleTurns: 2, totalInputTokens: 6000, totalCacheReadTokens: 0 }),
      mkEval('d3', '/workspace/proj-c', undefined, { cacheEligibleTurns: 2, totalInputTokens: 5000, totalCacheReadTokens: 0 }),
      mkEval('m1', '/workspace/proj-a', 'agy', { errorCount: 1 }),
    ])
    expect(clusters.find(c => c.fingerprint === 'dcp_memory:zero_cache_hit:claude')).toMatchObject({
      occurrenceCount: 2,
      convergedScope: { kind: 'device' },
    })
    expect(clusters.find(c => c.fingerprint === 'dcp_memory:zero_cache_hit:dcp_memory')).toMatchObject({
      occurrenceCount: 1,
      convergedScope: { kind: 'device' },
    })
    const singleMedium = clusters.find(c => c.fingerprint === 'engine_adapter:error_or_crash:agy')!
    expect(singleMedium.severity).toBe('medium')
    expect(classifyClusterDispatchTier(singleMedium)).toBe('tier1_observe')
    expect(classifyClusterDispatchTier({ ...singleMedium, occurrenceCount: 2 })).toBe('tier2_plan_task')
  })

  it('残余缺陷回归：tool_call 引号字面量不误报、同 id 双推送不双计、engineExt 归因与旧版无版本号 Digest 防回魂', () => {
    const root = makeTempRoot()

    // 1. detail.command / summary 引号字面量 + running/succeeded 双推送 -> 0；真实 path 污染同 id 双推送 -> 1
    writeJson(join(root, 'state', 'chats', 'meta-dedup', 'meta.json'), {
      chatId: 'meta-dedup',
      engineExt: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T03:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'meta-dedup', 'events.jsonl'), [
      { seq: 1, event: { type: 'tool_call', id: 'cmd-rg', kind: 'shell', status: 'running', summary: '运行 rg "[REDACTED]"', detail: { command: 'rg "[REDACTED]" packages/broker' } } },
      { seq: 2, event: { type: 'tool_call', id: 'cmd-rg', kind: 'shell', status: 'succeeded', summary: '运行 rg "[REDACTED]"', detail: { command: 'rg "[REDACTED]" packages/broker' }, output: 'sessionDigest.ts:1: "[REDACTED]"' } },
      { seq: 3, event: { type: 'tool_call', id: 'cmd-py', kind: 'shell', status: 'running', summary: 'python3 -c \'if "[REDACTED]" in s:\'', detail: { command: 'python3 -c \'if "[REDACTED]" in s: pass\'' } } },
      { seq: 4, event: { type: 'tool_call', id: 'cmd-py', kind: 'shell', status: 'succeeded', summary: 'python3 -c \'if "[REDACTED]" in s:\'', detail: { command: 'python3 -c \'if "[REDACTED]" in s: pass\'' }, output: 'ok' } },
      { seq: 5, event: { type: 'tool_call', id: 'path-real', kind: 'read', status: 'running', summary: '读取 /home/[REDACTED]/app', detail: { path: '/home/[REDACTED]/app' } } },
      { seq: 6, event: { type: 'tool_call', id: 'path-real', kind: 'read', status: 'succeeded', summary: '读取 /home/[REDACTED]/app', detail: { path: '/home/[REDACTED]/app' }, output: 'ok' } },
    ])
    const metaDedup = captureChatSessionDigest(root, 'meta-dedup')
    expect(metaDedup).not.toBeNull()
    expect(metaDedup?.collectorVersion).toBe(DIGEST_COLLECTOR_VERSION)
    expect(metaDedup?.engine).toBe('agy')
    expect(metaDedup?.metrics.redactedCount).toBe(1)
    expect(metaDedup?.snippets.some(s => s.startsWith('redacted:'))).toBe(true)

    const agyClusters = clusterHighSignalDigests([{ digest: metaDedup!, gate: evaluateSignalGate(metaDedup!) }])
    expect(agyClusters[0]).toMatchObject({
      fingerprint: 'engine_adapter:redacted_pollution:agy',
      targetKey: 'agy',
      convergedScope: { kind: 'device' },
    })

    // 2. findingMeta.fingerprint 含 redacted_pollution 的治理任务即使含裸 [REDACTED] 也完全跳过采集
    writeJson(join(root, 'state', 'chats', 'gov-red', 'meta.json'), {
      chatId: 'gov-red',
      engineExt: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T03:05:00.000Z',
      findingMeta: {
        fingerprint: 'engine_adapter:redacted_pollution:agy',
        category: 'engine_adapter',
        severity: 'high',
        occurrenceCount: 1,
      },
    })
    writeJsonl(join(root, 'state', 'chats', 'gov-red', 'events.jsonl'), [
      { seq: 1, event: { type: 'tool_call', id: 't1', kind: 'shell', detail: { command: 'ls [REDACTED]' }, output: 'cwd=/[REDACTED]/repo' } },
    ])
    expect(captureChatSessionDigest(root, 'gov-red')).toBeNull()

    // 3. 完整回放 q5aav7c3nyjr 形态（user 消息 2 处 [REDACTED] + git grep + engineExt=agy）-> redactedCount=0
    writeJson(join(root, 'state', 'chats', 'replay-q5', 'meta.json'), {
      chatId: 'replay-q5',
      engineExt: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T03:10:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'replay-q5', 'events.jsonl'), [
      { seq: 1, event: { type: 'message', role: 'user', text: '排查 [REDACTED] 告警：历史记录出现 [REDACTED] 2 处' } },
      { seq: 2, event: { type: 'tool_call', id: 'gg1', kind: 'shell', status: 'running', detail: { command: 'git grep "[REDACTED]" packages/broker' } } },
      { seq: 3, event: { type: 'tool_call', id: 'gg1', kind: 'shell', status: 'succeeded', detail: { command: 'git grep "[REDACTED]" packages/broker' }, output: 'sessionDigest.ts:1: "[REDACTED]"' } },
    ])
    const replay = captureChatSessionDigest(root, 'replay-q5')
    expect(replay?.engine).toBe('agy')
    expect(replay?.collectorVersion).toBe(DIGEST_COLLECTOR_VERSION)
    expect(replay?.metrics.redactedCount).toBe(0)
    expect(evaluateSignalGate(replay!).passed).toBe(false)

    // 4. 旧版无 collectorVersion 且无 redacted: snippet 的历史误报 Digest 不回魂；新版或带 snippet 仍命中
    const legacyFalsePositive = {
      sourceKind: 'chat' as const,
      refId: 'legacy-q5',
      evidenceRef: 'chat:legacy-q5',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T02:36:53.000Z',
      closed: true,
      terminalOutcome: 'completed' as const,
      selfHealed: true,
      metrics: { ...emptyTelemetryMetrics(), redactedCount: 2 },
      snippets: [],
    }
    expect(evaluateSignalGate(legacyFalsePositive).passed).toBe(false)
    expect(evaluateSignalGate({ ...legacyFalsePositive, collectorVersion: 1 }).passed).toBe(false)
    expect(evaluateSignalGate({ ...legacyFalsePositive, collectorVersion: DIGEST_COLLECTOR_VERSION }).passed).toBe(true)
    expect(evaluateSignalGate({ ...legacyFalsePositive, snippets: ['redacted:cwd=/[REDACTED]/repo'] }).passed).toBe(true)
  })

  it('flow_run 归因与 skipped 静默：skipped 不触发信号；真实 flow_run 失败归因至 ux_attention/project_domain 而非 engine_adapter', () => {
    const root = makeTempRoot()
    const skippedDigest = captureFlowRunDigest(root, {
      runId: 'run_skip1',
      flowId: 'flow_cicd',
      botId: 'bot:scn_cicd',
      triggerSource: 'schedule',
      status: 'skipped',
      startedAt: '2026-12-17T02:56:35.000Z',
      finishedAt: '2026-12-17T02:57:23.000Z',
      durationMs: 48_000,
      preflightReason: 'Broker 优雅重启/自更新中止（子任务继续后台运行）',
      stepResults: [],
    })
    expect(skippedDigest.terminalOutcome).toBe('completed')
    expect(skippedDigest.selfHealed).toBe(true)
    expect(skippedDigest.metrics.flowFailedCount).toBe(0)
    expect(evaluateSignalGate(skippedDigest).passed).toBe(false)

    const failedDigest = captureFlowRunDigest(root, {
      runId: 'run_fail1',
      flowId: 'flow_cicd',
      botId: 'bot:scn_cicd',
      triggerSource: 'schedule',
      status: 'failed',
      startedAt: '2026-12-17T03:00:00.000Z',
      finishedAt: '2026-12-17T03:01:00.000Z',
      durationMs: 60_000,
      error: 'CI script exited with 1',
      stepResults: [],
    })
    const gate = evaluateSignalGate(failedDigest)
    expect(gate.passed).toBe(true)
    expect(gate.signals).toHaveLength(1)
    expect(gate.signals[0]?.kind).toBe('error_or_crash')
    expect(gate.signals[0]?.category).toBe('ux_attention')
    expect(gate.suggestedCategory).toBe('ux_attention')

    const clusters = clusterHighSignalDigests([{ digest: failedDigest, gate }])
    expect(clusters[0]?.fingerprint).toBe('ux_attention:error_or_crash:flow_run')
    expect(clusters[0]?.category).toBe('ux_attention')
    expect(classifyTelemetryDomain(clusters[0]!)).toBe('project_domain')
  })

  it('收敛复验按 signalKind 精准统计：无关 error_or_crash 不再将 redacted_pollution 误判为 regressed，且复验上下文不跨信号混入', () => {
    const reports = evaluateAdoptedFindingEffects(
      [
        {
          chatId: 'tjof6eo1qp83',
          title: '修复 redacted_pollution',
          findingMeta: {
            fingerprint: 'engine_adapter:redacted_pollution:starhive',
            category: 'engine_adapter',
            severity: 'high',
            occurrenceCount: 4,
            adoptedAt: '2026-12-17T02:00:00.000Z',
          },
        },
        {
          chatId: 'legacy-no-kind',
          title: '旧格式回退按 category',
          findingMeta: {
            fingerprint: 'engine_adapter:custom-legacy:starhive',
            category: 'engine_adapter',
            severity: 'medium',
            occurrenceCount: 2,
            adoptedAt: '2026-12-17T02:00:00.000Z',
          },
        },
      ],
      [
        { at: '2026-12-17T01:00:00.000Z', counts: { redacted_pollution: 4 }, scannedCount: 10 },
        { at: '2026-12-17T03:00:00.000Z', counts: { redacted_pollution: 4, error_or_crash: 2 }, scannedCount: 10 },
      ],
    )
    expect(reports[0]).toMatchObject({
      taskChatId: 'tjof6eo1qp83',
      signalKind: 'redacted_pollution',
      beforeCount: 4,
      afterCount: 4,
      delta: 0,
      status: 'unchanged',
    })
    expect(reports[1]).toMatchObject({
      taskChatId: 'legacy-no-kind',
      beforeCount: 4,
      afterCount: 6,
      delta: 2,
      status: 'regressed',
    })
    expect(reports[1]?.signalKind).toBeUndefined()

    // phase2Runner 上下文仅附带同 signalKind 的收敛复验，不把 redacted_pollution 混入 error_or_crash 聚类
    const errFinding = telemetryClusterToFinding(
      {
        fingerprint: 'engine_adapter:error_or_crash:agy',
        category: 'engine_adapter',
        signalKind: 'error_or_crash',
        targetKey: 'agy',
        severity: 'high',
        score: 60,
        occurrenceCount: 2,
        evidenceRefs: ['chat:c1', 'chat:c2'],
        projectPaths: [],
        convergedScope: { kind: 'device' },
        details: ['异常/失败累计 3 次'],
        snippets: [],
      },
      reports,
    )
    expect(errFinding.context).not.toContain('tjof6eo1qp83')
    expect(errFinding.context).toContain('legacy-no-kind')
  })

  it.each([
    { label: 'STARHIVE_SUDO_BRIDGE_TOKEN', text: 'STARHIVE_SUDO_BRIDGE_TOKEN=[REDACTED]', expectCount: 0 },
    { label: 'STARHIVE_TASK_TOKEN', text: 'STARHIVE_TASK_TOKEN=[REDACTED]', expectCount: 0 },
    { label: 'STARHIVE_TASK_BRIDGE_TOKEN', text: 'STARHIVE_TASK_BRIDGE_TOKEN=[REDACTED]', expectCount: 0 },
    { label: 'OPENAI_API_KEY 引号赋值', text: 'OPENAI_API_KEY="[REDACTED]"', expectCount: 0 },
    { label: 'HTTPS_PROXY 凭据 URL', text: 'HTTPS_PROXY=[REDACTED]', expectCount: 0 },
    { label: 'DATABASE_URL 连接串', text: 'DATABASE_URL=[REDACTED]', expectCount: 0 },
    { label: 'JSON 密钥字段', text: '{"accessToken": "[REDACTED]", "x-api-key": "[REDACTED]"}', expectCount: 0 },
    { label: 'HTTP Bearer 鉴权头', text: 'Authorization: Bearer [REDACTED]', expectCount: 0 },
    { label: 'URL 内嵌凭据与 query token', text: 'https://alice:[REDACTED]@proxy.corp:8080/api?token=[REDACTED]&ok=1', expectCount: 0 },
    { label: 'tmux -e 环境变量脱敏', text: 'tmux new-session -e STARHIVE_TASK_BRIDGE_TOKEN=[REDACTED]', expectCount: 0 },
    { label: '自指告警文案', text: '检测到 [REDACTED] 输出污染 2 处', expectCount: 0 },
    { label: '自指信号名同行引用', text: '排查 redacted_pollution 误报，示例 [REDACTED]', expectCount: 0 },
    { label: '中文引号字面量', text: '「[REDACTED]」', expectCount: 0 },
    { label: '真实路径污染', text: 'path=/[REDACTED]/worktrees/task-1', expectCount: 1 },
    { label: '真实 output 污染', text: 'output=[REDACTED]', expectCount: 1 },
    { label: '非敏感 Starhive 环境变量污染', text: 'STARHIVE_TASK_WORKSPACE_MODE=[REDACTED]', expectCount: 1 },
    { label: '非密钥 _path 后缀污染', text: 'token_path=[REDACTED]', expectCount: 1 },
    { label: '普通词 worktree 污染', text: 'worktree=[REDACTED]', expectCount: 1 },
  ])('countPollutionRedactedMarkers 矩阵：$label -> $expectCount', ({ text, expectCount }) => {
    expect(countPollutionRedactedMarkers(text)).toBe(expectCount)
  })

  it('chat:nte8w81czx8n 端到端回归与 v2->v3 历史 Digest 兼容过滤', () => {
    const root = makeTempRoot()
    writeJson(join(root, 'state', 'chats', 'nte8w81czx8n', 'meta.json'), {
      chatId: 'nte8w81czx8n',
      engineExt: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T08:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'nte8w81czx8n', 'events.jsonl'), [
      {
        seq: 14,
        event: {
          type: 'tool_call',
          id: 'cmd-env',
          kind: 'shell',
          status: 'succeeded',
          detail: { command: 'env | grep -iE "STARHIVE|BROKER|DEVICE"' },
          output: 'STARHIVE_SUDO_BRIDGE_TOKEN=[REDACTED]\nSTARHIVE_TASK_TOKEN=[REDACTED]\nSTARHIVE_TASK_MODE=1',
        },
      },
    ])
    const digest = captureChatSessionDigest(root, 'nte8w81czx8n')
    expect(digest?.collectorVersion).toBe(3)
    expect(digest?.metrics.redactedCount).toBe(0)
    expect(evaluateSignalGate(digest!).passed).toBe(false)

    // v2 历史 Digest 仅含合法密钥脱敏 snippet 时被静默抑制；含真实污染 snippet 时仍正常告警
    const baseV2 = {
      collectorVersion: 2,
      sourceKind: 'chat' as const,
      refId: 'v2-compat',
      evidenceRef: 'chat:v2-compat',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T08:00:00.000Z',
      closed: true,
      terminalOutcome: 'completed' as const,
      selfHealed: true,
      metrics: { ...emptyTelemetryMetrics(), redactedCount: 2 },
    }
    expect(
      evaluateSignalGate({ ...baseV2, snippets: ['redacted:STARHIVE_SUDO_BRIDGE_TOKEN=[REDACTED]'] }).passed,
    ).toBe(false)
    expect(
      evaluateSignalGate({ ...baseV2, snippets: ['redacted:path=/[REDACTED]/worktrees/task-1'] }).passed,
    ).toBe(true)
  })
})
