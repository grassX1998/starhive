import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import { safeBotDirName } from '../bot/uiWorkspace.js'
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
  captureHostTranscriptDigest,
  digestsPath,
  emptyTelemetryMetrics,
  isAllowedTelemetryPath,
  readSessionDigests,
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

  it('噪音 2 过滤：Host transcript 中任意工具输出含 [REDACTED] 均不触发文本扫描误报', () => {
    const safe = summarizeHostTranscriptEntries([
      {
        seq: 1,
        kind: 'assistant',
        text: '查到自省工具包含 [REDACTED] 污染描述',
        toolCalls: [
          { name: 'list_flows', outputText: 'context: path=/[REDACTED]/worktrees' },
          { name: 'read_history', outputText: 'err: [REDACTED]' },
          { name: 'dispatch_task', outputText: 'cwd=/[REDACTED]/repo' },
        ],
      },
      { seq: 2, kind: 'error', message: 'auth failed: token=[REDACTED]' },
    ])
    expect(safe.metrics.redactedCount).toBe(0)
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
        { seq: 1, event: { type: 'user_message', text: '请排查构建缓存命中率' } },
        { seq: 2, event: { type: 'turn_end', usage: { inputTokens: 6000, cacheReadTokens: 0 } } },
        { seq: 3, event: { type: 'user_message', text: '不对，重新来' } },
        { seq: 4, event: { type: 'turn_end', usage: { inputTokens: 7000, cacheReadTokens: 0 } } },
        { seq: 5, event: { type: 'user_message', text: '别这样处理，错了' } },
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
      label: 'kind=shell 执行 run_command 输出含 [REDACTED]',
      events: [
        { seq: 1, event: { type: 'tool_call', kind: 'shell', detail: { command: 'node script.mjs' }, output: 'cwd=/[REDACTED]/repo\nconst s = "[REDACTED]"' } },
      ],
      expectCount: 0,
    },
    {
      label: 'tool_output 与 error 含合法脱敏 [REDACTED]',
      events: [
        { seq: 1, event: { type: 'tool_output', id: 't1', cursor: 10, text: 'token=[REDACTED]' } },
        { seq: 2, event: { type: 'error', message: 'auth failed: token=[REDACTED]' } },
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
      label: '源头结构化 notice(code=redaction_anomaly) 精确计数',
      events: [
        { seq: 1, event: { type: 'notice', level: 'warn', code: 'redaction_anomaly', message: '脱敏异常告警（path_field_redacted）：tool_call.detail.path redacted' } },
        { seq: 2, event: { type: 'notice', level: 'warn', code: 'other_notice', message: 'ignored notice' } },
        { seq: 3, event: { type: 'notice', level: 'warn', code: 'redaction_anomaly', message: '脱敏异常告警（suspicious_secret_value）：suspicious_secret_value:common_path_word' } },
      ],
      expectCount: 2,
    },
  ])('redacted_pollution 源头化口径：$label -> count=$expectCount', ({ events, expectCount }) => {
    const root = makeTempRoot()
    writeJson(join(root, 'state', 'chats', 'red01', 'meta.json'), {
      chatId: 'red01',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-16T10:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'red01', 'events.jsonl'), events)
    const digest = captureChatSessionDigest(root, 'red01')
    expect(digest?.collectorVersion).toBe(DIGEST_COLLECTOR_VERSION)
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
      collectorVersion: DIGEST_COLLECTOR_VERSION,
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
      snippets: ['redacted:tool_call.detail.path redacted'],
    })
    appendSessionDigest(root, {
      collectorVersion: DIGEST_COLLECTOR_VERSION,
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
      snippets: ['redacted:tool_call.detail.path redacted'],
    })

    const wake = evaluateTelemetryClusteringWakeup({ brokerRoot: root, now: new Date('2026-12-16T10:05:00.000Z') })
    expect(wake.scannedCount).toBe(2)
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
      mkEval('c1', '/workspace/spservice', 'agy', { maxConsecutiveFailures: 4 }),
      mkEval('c2', '/home/user/.local/share/starhive-broker2/state/device-workspace', 'agy', { maxConsecutiveFailures: 6 }),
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

  it('dcp_memory 引擎白名单与降级、consecutive_failures 新阈值及分层门禁（取消单会话 high 直通 Tier 2）', () => {
    const mkEval = (id: string, projectPath: string, engine: string | undefined, metricsPatch: Partial<ReturnType<typeof emptyTelemetryMetrics>>) => {
      const digest = {
        collectorVersion: DIGEST_COLLECTOR_VERSION,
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

    // 1. zero_cache_hit 仅白名单引擎（claude/agy/codex）命中且降级为 medium；非白名单或空 engine 不误报
    const clusters = clusterHighSignalDigests([
      mkEval('d1', '/workspace/proj-a', 'claude', { cacheEligibleTurns: 3, totalInputTokens: 9000, totalCacheReadTokens: 0 }),
      mkEval('d2', '/workspace/proj-b', 'claude', { cacheEligibleTurns: 2, totalInputTokens: 6000, totalCacheReadTokens: 0 }),
      mkEval('d3', '/workspace/proj-c', undefined, { cacheEligibleTurns: 2, totalInputTokens: 5000, totalCacheReadTokens: 0 }),
      mkEval('d4', '/workspace/proj-d', 'opencode', { cacheEligibleTurns: 3, totalInputTokens: 8000, totalCacheReadTokens: 0 }),
      mkEval('m1', '/workspace/proj-a', 'agy', { errorCount: 3 }),
    ])
    expect(clusters.find(c => c.fingerprint === 'dcp_memory:zero_cache_hit:claude')).toMatchObject({
      occurrenceCount: 2,
      severity: 'medium',
      convergedScope: { kind: 'device' },
    })
    expect(clusters.find(c => c.fingerprint === 'dcp_memory:zero_cache_hit:dcp_memory')).toBeUndefined()
    expect(clusters.find(c => c.fingerprint === 'dcp_memory:zero_cache_hit:opencode')).toBeUndefined()

    // 2. consecutive_failures 新阈值：<4 静默、4~5 medium、>=6 high
    expect(mkEval('cf3', '/workspace/p', 'agy', { maxConsecutiveFailures: 3 }).gate.passed).toBe(false)
    expect(mkEval('cf4', '/workspace/p', 'agy', { maxConsecutiveFailures: 4 }).gate.signals[0]?.severity).toBe('medium')
    expect(mkEval('cf6', '/workspace/p', 'agy', { maxConsecutiveFailures: 6 }).gate.signals[0]?.severity).toBe('high')

    // 3. 分层门禁：单会话 high 进 Tier 1 不直通 Tier 2；high/medium 需 >=3 独立会话；critical 需 >=2 独立会话
    const singleHigh = clusters.find(c => c.fingerprint === 'engine_adapter:error_or_crash:agy')!
    expect(singleHigh.severity).toBe('high')
    expect(classifyClusterDispatchTier(singleHigh)).toBe('tier1_observe')
    expect(classifyClusterDispatchTier({ ...singleHigh, occurrenceCount: 2, evidenceRefs: ['chat:m1', 'chat:m2'] })).toBe('tier1_observe')
    expect(classifyClusterDispatchTier({ ...singleHigh, occurrenceCount: 3, evidenceRefs: ['chat:m1'] })).toBe('tier1_observe')
    expect(classifyClusterDispatchTier({ ...singleHigh, occurrenceCount: 3, evidenceRefs: ['chat:m1', 'chat:m2', 'chat:m3'] })).toBe('tier2_plan_task')
    expect(classifyClusterDispatchTier({ ...singleHigh, severity: 'critical', occurrenceCount: 1, evidenceRefs: ['chat:c1'] })).toBe('tier1_observe')
    expect(classifyClusterDispatchTier({ ...singleHigh, severity: 'critical', occurrenceCount: 2, evidenceRefs: ['chat:c1', 'chat:c2'] })).toBe('tier2_plan_task')
  })

  it('残余缺陷回归：结构化 redaction_anomaly 归因 engineExt、旧版 collectorVersion<3 即使带 snippet 也彻底失效', () => {
    const root = makeTempRoot()

    // 1. 仅源头结构化 redaction_anomaly 计数，合法 [REDACTED] 文本均不计入
    writeJson(join(root, 'state', 'chats', 'meta-dedup', 'meta.json'), {
      chatId: 'meta-dedup',
      engineExt: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T03:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'meta-dedup', 'events.jsonl'), [
      { seq: 1, event: { type: 'tool_call', id: 'cmd-rg', kind: 'shell', status: 'succeeded', summary: '运行 rg "[REDACTED]"', detail: { command: 'rg "[REDACTED]" packages/broker' }, output: 'sessionDigest.ts:1: "[REDACTED]"' } },
      { seq: 2, event: { type: 'notice', level: 'warn', code: 'redaction_anomaly', message: '脱敏异常告警（path_field_redacted）：tool_call.detail.path redacted' } },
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

    // 2. findingMeta.fingerprint 含 redacted_pollution 的治理任务完全跳过采集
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
      { seq: 1, event: { type: 'notice', level: 'warn', code: 'redaction_anomaly', message: 'path redacted' } },
    ])
    expect(captureChatSessionDigest(root, 'gov-red')).toBeNull()

    // 3. 旧版 collectorVersion < 3 的历史 redacted_pollution 快照（无论是否含 redacted: snippet）均彻底失效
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
      snippets: ['redacted:cwd=/[REDACTED]/repo'],
    }
    expect(evaluateSignalGate(legacyFalsePositive).passed).toBe(false)
    expect(evaluateSignalGate({ ...legacyFalsePositive, collectorVersion: 2 }).passed).toBe(false)
    expect(evaluateSignalGate({ ...legacyFalsePositive, collectorVersion: DIGEST_COLLECTOR_VERSION }).passed).toBe(true)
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

  it('chat:nte8w81czx8n 端到端回归与旧版 Digest(v2/v3) 彻底失效', () => {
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
    expect(digest?.collectorVersion).toBe(DIGEST_COLLECTOR_VERSION)
    expect(digest?.metrics.redactedCount).toBe(0)
    expect(evaluateSignalGate(digest!).passed).toBe(false)

    // 旧版 v2/v3（文本扫描器产出）历史 Digest 即使含 redacted: snippet 也彻底失效
    const baseLegacy = {
      sourceKind: 'chat' as const,
      refId: 'v3-legacy',
      evidenceRef: 'chat:v3-legacy',
      engine: 'agy',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-17T08:00:00.000Z',
      closed: true,
      terminalOutcome: 'completed' as const,
      selfHealed: true,
      metrics: { ...emptyTelemetryMetrics(), redactedCount: 2 },
      snippets: ['redacted:path=/[REDACTED]/worktrees/task-1'],
    }
    expect(evaluateSignalGate({ ...baseLegacy, collectorVersion: 2 }).passed).toBe(false)
    expect(evaluateSignalGate({ ...baseLegacy, collectorVersion: 3 }).passed).toBe(false)
    expect(evaluateSignalGate({ ...baseLegacy, collectorVersion: DIGEST_COLLECTOR_VERSION }).passed).toBe(true)
  })

  it('Zero-Hub Bot 路径白名单：放行 state/bots/<dir>/agent/device-self/*，拒绝敏感文件与软链逃逸', () => {
    const root = makeTempRoot()
    const botDir = safeBotDirName('bot:starhive')
    const botAgentDir = join(root, 'state', 'bots', botDir, 'agent', 'device-self')
    mkdirSync(botAgentDir, { recursive: true })
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SECRET', 'utf8')
    const escapeLink = join(botAgentDir, 'transcript.jsonl')
    symlinkSync(secretFile, escapeLink)

    expect(isAllowedTelemetryPath(root, join(botAgentDir, 'meta.json'))).toBe(true)
    expect(isAllowedTelemetryPath(root, join(root, 'state', 'bots', safeBotDirName('bot:scn_ops'), 'agent', 'device-self', 'transcript.jsonl'))).toBe(true)
    expect(isAllowedTelemetryPath(root, escapeLink)).toBe(false)
    expect(isAllowedTelemetryPath(root, join(root, 'state', 'bots', botDir, 'meta.json'))).toBe(false)
    expect(isAllowedTelemetryPath(root, join(root, 'state', 'bots', botDir, 'ideas.json'))).toBe(false)
    expect(isAllowedTelemetryPath(root, join(root, 'state', 'bots', botDir, 'telemetry-inbox.json'))).toBe(false)
    expect(isAllowedTelemetryPath(root, join(root, 'state', 'bots', botDir, 'agent', 'other', 'transcript.jsonl'))).toBe(false)
  })

  it('纠偏防误报：排除 Turn 1 派单、[Starhive ...] 系统注入消息与超长文本，保留 Turn>=2 真实简短纠偏', () => {
    const root = makeTempRoot()
    const longPaste = `错误日志粘贴：请排查回滚失败原因 ${'x'.repeat(520)}`
    writeJson(join(root, 'state', 'chats', 'corr-filter', 'meta.json'), {
      chatId: 'corr-filter',
      engine: 'codex',
      projectPath: '/workspace/starhive',
      updatedAt: '2026-12-26T10:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'corr-filter', 'events.jsonl'), [
      { seq: 1, event: { type: 'user_message', text: '[Starhive 工作区已晋升] 请修复回滚误判' } },
      { seq: 2, event: { type: 'user_message', text: '请修复代码里的回滚与不对判定逻辑' } },
      { seq: 3, event: { type: 'user_message', text: '[Starhive 自动托管 · CI 失败] 需要撤回错误修改' } },
      { seq: 4, event: { type: 'user_message', text: longPaste } },
      { seq: 5, event: { type: 'user_message', text: '不对，这里逻辑错了，重新来' } },
    ])
    const chatDigest = captureChatSessionDigest(root, 'corr-filter')
    expect(chatDigest?.metrics.userTurnCount).toBe(3)
    expect(chatDigest?.metrics.correctionCount).toBe(1)

    const hostSummary = summarizeHostTranscriptEntries([
      { seq: 1, kind: 'user', text: '帮我查一下为什么回滚不对' },
      { seq: 2, kind: 'user', text: '[Starhive 自唤醒通知] 任务误判需要重试' },
      { seq: 3, kind: 'user', text: longPaste },
      { seq: 4, kind: 'user', text: '不是这样，撤回刚才的方案' },
    ])
    expect(hostSummary.metrics.userTurnCount).toBe(3)
    expect(hostSummary.metrics.correctionCount).toBe(1)
  })

  it('写侧按 (sourceKind, refId) 尾部去重合并，且不因乱序旧快照倒退', () => {
    const root = makeTempRoot()
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dedupe-1',
      evidenceRef: 'chat:dedupe-1',
      updatedAt: '2026-12-26T10:00:00.000Z',
      closed: true,
      terminalOutcome: 'open',
      selfHealed: false,
      metrics: emptyTelemetryMetrics(),
      snippets: [],
    })
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dedupe-1',
      evidenceRef: 'chat:dedupe-1',
      updatedAt: '2026-12-26T10:00:00.200Z',
      closed: true,
      terminalOutcome: 'merged',
      selfHealed: true,
      metrics: emptyTelemetryMetrics(),
      snippets: [],
    })
    appendSessionDigest(root, {
      sourceKind: 'chat',
      refId: 'dedupe-1',
      evidenceRef: 'chat:dedupe-1',
      updatedAt: '2026-12-26T09:59:59.000Z',
      closed: true,
      terminalOutcome: 'abandoned',
      selfHealed: false,
      metrics: emptyTelemetryMetrics(),
      snippets: [],
    })
    const rows = readSessionDigests(root)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ refId: 'dedupe-1', terminalOutcome: 'merged', selfHealed: true })
  })

  it('captureHostTranscriptDigest 采集 Zero-Hub Bot transcript 并支持去重合并与 contextStartSeq 分段', () => {
    const root = makeTempRoot()
    const botId = 'bot:starhive'
    const botAgentDir = join(root, 'state', 'bots', safeBotDirName(botId), 'agent', 'device-self')
    writeJson(join(botAgentDir, 'meta.json'), {
      hostId: 'device:self',
      title: 'Starhive Bot',
      updatedAt: '2026-12-26T10:00:00.000Z',
    })
    writeJsonl(join(botAgentDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'user', text: '请检查回滚脚本' },
      { seq: 2, kind: 'assistant', text: '好的', toolCalls: [{ name: 'read', isError: false }] },
      { seq: 3, kind: 'user', text: '不对，重新来' },
      { seq: 4, kind: 'error', message: 'upstream timeout' },
    ])

    const first = captureHostTranscriptDigest(root, { botId, deviceId: 'dev-1' })
    expect(first).toMatchObject({
      sourceKind: 'host_transcript',
      refId: botId,
      evidenceRef: `host:${botId}`,
      ownerBotId: botId,
      deviceId: 'dev-1',
      closed: false,
    })
    expect(first?.metrics.userTurnCount).toBe(2)
    expect(first?.metrics.correctionCount).toBe(1)
    expect(first?.metrics.errorCount).toBe(1)

    // 同一上下文段再次采集：写侧去重合并为最新 1 条
    writeJson(join(botAgentDir, 'meta.json'), {
      hostId: 'device:self',
      title: 'Starhive Bot',
      updatedAt: '2026-12-26T10:01:00.000Z',
    })
    const second = captureHostTranscriptDigest(root, { botId, deviceId: 'dev-1', closed: true })
    expect(second?.closed).toBe(true)
    expect(readSessionDigests(root)).toHaveLength(1)

    // 清空上下文后进入新 contextStartSeq 分段：仅统计新 seq 且独立 refId
    writeJson(join(botAgentDir, 'meta.json'), {
      hostId: 'device:self',
      title: 'Starhive Bot',
      contextStartSeq: 4,
      updatedAt: '2026-12-26T10:05:00.000Z',
    })
    writeJsonl(join(botAgentDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'user', text: '请检查回滚脚本' },
      { seq: 4, kind: 'error', message: 'old error' },
      { seq: 5, kind: 'user', text: '新任务派单' },
      { seq: 6, kind: 'assistant', text: '已完成' },
    ])
    const nextSeg = captureHostTranscriptDigest(root, { botId, deviceId: 'dev-1' })
    expect(nextSeg?.refId).toBe(`${botId}#4`)
    expect(nextSeg?.metrics.errorCount).toBe(0)
    expect(nextSeg?.metrics.userTurnCount).toBe(1)
    expect(readSessionDigests(root)).toHaveLength(2)

    // 越权路径被白名单静默拒绝
    expect(captureHostTranscriptDigest(root, { hostDir: join(root, 'state', 'keys') })).toBeNull()
  })
})
