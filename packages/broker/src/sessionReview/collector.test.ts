import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob, HostAgentTranscriptEntry } from '@starhive/protocol'

import { runCronGate } from '../cron/gateRunner.js'
import { reviewSessionTranscript } from '../flow/sessionReviewer.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { ProposalStore } from '../hostAgent/proposalStore.js'
import { collectSessionTelemetry, readSessionReviewWatermark, watermarkPath } from './collector.js'
import { BrokerDiagRingBuffer, sanitizeDiagCode } from './diagBuffer.js'
import {
  syncHighSignalDigestsToProposalStore,
  syncReviewSuggestionsToProposalStore,
} from './proposalSync.js'
import { isAllowedReviewPath } from './sanitizer.js'
import { evaluateSignalGate, type ReviewSignalKind } from './signalGate.js'
import {
  isSystemInjectedUserMessage,
  summarizeCompressionSpans,
  summarizeHostTranscriptEntries,
} from './transcriptMetrics.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-collector-schema-'))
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
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('sessionReview/collector 真实事件 Schema 解析与新信号触发', () => {
  const now = new Date('2026-12-11T10:00:00.000Z')

  it.each([
    {
      name: '嵌套 message + turn_state(interrupted) 准确统计 userTurn/correction/turn/interrupted',
      meta: {
        chatId: 'realmsg00001',
        engineExt: { agy: { sessionId: 's-1' } },
        updatedAt: '2026-12-11T09:00:00.000Z',
        closedAt: '2026-12-11T09:00:00.000Z',
      },
      events: [
        {
          seq: 1,
          event: {
            type: 'message',
            message: { role: 'user', text: '不对，重新来，你改错文件了', at: '2026-12-11T08:50:00.000Z' },
          },
        },
        { seq: 2, event: { type: 'turn_state', state: 'running', turnId: 't1' } },
        { seq: 3, event: { type: 'turn_state', state: 'interrupted', reason: 'user_interrupt', turnId: 't1' } },
        {
          seq: 4,
          event: {
            type: 'message',
            message: { role: 'user', text: '不是这样，请撤回刚才的改动', at: '2026-12-11T08:52:00.000Z' },
          },
        },
        { seq: 5, event: { type: 'turn_state', state: 'idle', turnId: 't2' } },
      ],
      expectedEngine: 'agy',
      expectedMetrics: { userTurnCount: 2, correctionCount: 2, turnCount: 2, interruptedCount: 1 },
      expectedSignals: ['high_correction'] as ReviewSignalKind[],
    },
    {
      name: 'tool_call failed/running/succeeded 枚举准确计算 maxConsecutiveFailures',
      meta: {
        chatId: 'realtool0001',
        engineExt: 'agy',
        updatedAt: '2026-12-11T09:00:00.000Z',
        closedAt: '2026-12-11T09:00:00.000Z',
      },
      events: [
        { seq: 1, event: { type: 'tool_call', id: 'c1', name: 'bash', status: 'running', summary: 'run' } },
        { seq: 2, event: { type: 'tool_call', id: 'c1', name: 'bash', status: 'failed', summary: 'err1' } },
        { seq: 3, event: { type: 'tool_call', id: 'c2', name: 'bash', status: 'failed', summary: 'err2' } },
        { seq: 4, event: { type: 'tool_call', id: 'c3', name: 'bash', status: 'failed', summary: 'err3' } },
        { seq: 5, event: { type: 'tool_call', id: 'c4', name: 'bash', status: 'failed', summary: 'err4' } },
        { seq: 6, event: { type: 'tool_call', id: 'c5', name: 'bash', status: 'succeeded', summary: 'ok' } },
        { seq: 7, event: { type: 'tool_call', id: 'c6', name: 'bash', status: 'failed', summary: 'err5' } },
      ],
      expectedEngine: 'agy',
      expectedMetrics: { maxConsecutiveFailures: 4 },
      expectedSignals: ['consecutive_failures'] as ReviewSignalKind[],
    },
    {
      name: 'usage 事件准确触发 zero_cache_hit 与 context_pressure',
      meta: {
        chatId: 'realuse00001',
        engine: 'claude',
        updatedAt: '2026-12-11T09:00:00.000Z',
        closedAt: '2026-12-11T09:00:00.000Z',
      },
      events: [
        {
          seq: 1,
          event: {
            type: 'usage',
            turn: { inputTokens: 4500, cacheReadTokens: 0 },
            context: { usedTokens: 176_000, limitTokens: 200_000 },
          },
        },
        {
          seq: 2,
          event: {
            type: 'usage',
            turn: { inputTokens: 4500, cacheReadTokens: 0 },
            context: { usedTokens: 180_000, limitTokens: 200_000 },
          },
        },
        {
          seq: 3,
          event: {
            type: 'usage',
            turn: { inputTokens: 4500, cacheReadTokens: 0 },
            context: { usedTokens: 182_000, limitTokens: 200_000 },
          },
        },
        {
          seq: 4,
          event: {
            type: 'usage',
            turn: { inputTokens: 4500, cacheReadTokens: 0 },
            context: { usedTokens: 184_000, limitTokens: 200_000 },
          },
        },
      ],
      expectedEngine: 'claude',
      expectedMetrics: { cacheEligibleTurns: 4, totalInputTokens: 18_000, totalCacheReadTokens: 0 },
      expectedSignals: ['zero_cache_hit', 'context_pressure'] as ReviewSignalKind[],
    },
    {
      name: '同签名 OpenCode 启动失败风暴 >=5 次触发 retry_storm',
      meta: {
        chatId: 'storm0000001',
        engine: 'opencode',
        updatedAt: '2026-12-11T09:00:00.000Z',
        closedAt: '2026-12-11T09:00:00.000Z',
      },
      events: Array.from({ length: 7 }, (_, i) => ({
        seq: i + 1,
        event: {
          type: 'error',
          kind: 'engine',
          message: `OpenCode server failed to start on port ${41000 + i} (attempt ${i + 1})`,
        },
      })),
      expectedEngine: 'opencode',
      expectedMetrics: { errorCount: 7, maxRepeatedErrorCount: 7 },
      expectedSignals: ['retry_storm', 'error_or_crash'] as ReviewSignalKind[],
    },
    {
      name: 'Cron 关联会话存在未决/过期 approval_req 触发 cron_approval_blocked',
      meta: {
        chatId: 'cronblk00001',
        engine: 'claude',
        cronJobId: 'job-nightly',
        updatedAt: '2026-12-11T09:00:00.000Z',
        closedAt: '2026-12-11T09:00:00.000Z',
      },
      events: [
        { seq: 1, event: { type: 'approval_req', requestId: 'a1b2c3d4-1', kind: 'command', tool: 'bash' } },
        { seq: 2, event: { type: 'approval_res', requestId: 'a1b2c3d4-1', status: 'expired', by: 'host' } },
      ],
      expectedEngine: 'claude',
      expectedMetrics: { cronApprovalBlockedCount: 1 },
      expectedSignals: ['cron_approval_blocked'] as ReviewSignalKind[],
    },
  ])('$name', ({ meta, events, expectedEngine, expectedMetrics, expectedSignals }) => {
    const root = makeTempRoot()
    const chatId = meta.chatId
    writeJson(join(root, 'state', 'chats', chatId, 'meta.json'), meta)
    writeJsonl(join(root, 'state', 'chats', chatId, 'events.jsonl'), events)

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res.scannedDigests).toHaveLength(1)
    const digest = res.scannedDigests[0]!
    expect(digest.engine).toBe(expectedEngine)
    expect(digest.metrics).toMatchObject(expectedMetrics)
    expect(res.highSignal).toHaveLength(1)
    const kinds = res.highSignal[0]!.gate.signals.map(s => s.kind)
    expect(kinds).toEqual(expect.arrayContaining(expectedSignals))
  })

  it('compressions.json 微碎片（<=4 seq）触发 dcp_fragmentation 且遵循白名单', () => {
    const root = makeTempRoot()
    const hostDir = join(root, 'state', 'host-agents', 'device-self')
    const compPath = join(hostDir, 'compressions.json')
    expect(isAllowedReviewPath(root, compPath)).toBe(true)

    writeJsonl(join(hostDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'user', text: '查看状态', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'assistant', text: '一切正常', at: '2026-12-11T08:01:00.000Z' },
    ])
    // 16 个 <=4 seq 微碎片 + 2 个正常跨度
    const spans = [
      ...Array.from({ length: 16 }, (_, i) => ({
        startSeq: i * 4 + 1,
        endSeq: i * 4 + 3,
        summary: `s-${i}`,
      })),
      { startSeq: 100, endSeq: 130, summary: 'normal-1' },
      { startSeq: 131, endSeq: 160, summary: 'normal-2' },
    ]
    writeJson(compPath, spans)

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res.highSignal).toHaveLength(1)
    expect(res.highSignal[0]!.digest.metrics.compressionSpanCount).toBe(18)
    expect(res.highSignal[0]!.digest.metrics.microCompressionSpanCount).toBe(16)
    expect(res.highSignal[0]!.gate.signals.some(s => s.kind === 'dcp_fragmentation')).toBe(true)
  })

  it('BrokerDiagRingBuffer 严格脱敏并通过水位线增量采集（二次扫描不重复）', () => {
    const root = makeTempRoot()
    const diag = new BrokerDiagRingBuffer(64)

    // 校验非法自由文本、IP 与路径均被清洗为 unknown
    expect(sanitizeDiagCode('100.64.0.12')).toBe('unknown')
    expect(sanitizeDiagCode('host=prod-01 /etc/passwd')).toBe('unknown')
    expect(sanitizeDiagCode('OPENCODE_SPAWN_EADDRINUSE')).toBe('OPENCODE_SPAWN_EADDRINUSE')

    for (let i = 0; i < 6; i += 1) {
      diag.record('engine_spawn_failed', 'OPENCODE_SPAWN_TIMEOUT', now.getTime() - 1000 + i)
    }
    diag.record('cron_approval_blocked', 'CRON_WAIT_APPROVAL', now.getTime())

    const res1 = collectSessionTelemetry({ brokerRoot: root, now, diagBuffer: diag })
    const diagHit = res1.highSignal.find(item => item.digest.sourceKind === 'broker_diag')
    expect(diagHit).toBeDefined()
    expect(diagHit!.digest.metrics.brokerDiagErrorCount).toBe(7)
    expect(diagHit!.digest.metrics.maxRepeatedErrorCount).toBe(6)
    expect(diagHit!.digest.metrics.cronApprovalBlockedCount).toBe(1)
    expect(diagHit!.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['retry_storm', 'cron_approval_blocked', 'error_or_crash']),
    )

    const wm = readSessionReviewWatermark(root)
    expect(wm.brokerDiagSeq).toBe(7)

    // 二次扫描无新增诊断事件，0-Token 静默跳过
    const res2 = collectSessionTelemetry({ brokerRoot: root, now, diagBuffer: diag })
    expect(res2.scannedDigests).toHaveLength(0)
    expect(res2.highSignal).toHaveLength(0)
  })

  it('flow/sessionReviewer 收敛至统一 sessionReview SignalGate 管线', () => {
    const entries: HostAgentTranscriptEntry[] = [
      { seq: 1, kind: 'user', text: '记住以后发布前先跑 verify', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'user', text: '不对，你搞错了目录，重新来', at: '2026-12-11T08:01:00.000Z' },
      { seq: 3, kind: 'user', text: '不是这样，别这样处理', at: '2026-12-11T08:02:00.000Z' },
      { seq: 4, kind: 'error', message: 'engine crashed: code 137', at: '2026-12-11T08:03:00.000Z' },
    ]
    const res = reviewSessionTranscript({
      botId: 'bot:ops',
      hostDeviceId: 'dev-1',
      entries,
      currentMemory: '',
    })
    expect(res.reviewedUpToSeq).toBe(4)
    expect(res.suggestions.some(s => s.kind === 'memory_update')).toBe(true)
    expect(res.digest).toBeDefined()
    expect(res.signalGate?.passed).toBe(true)
    expect(res.signalGate?.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['high_correction', 'error_or_crash']),
    )
    // 与直接调用 evaluateSignalGate 结果完全一致
    expect(evaluateSignalGate(res.digest!)).toEqual(res.signalGate)
  })

  it('扫描 state/bots/*/agent/ 与 meta.cronScout===true，并触发 dcp_llm_fallback / stale_decision_nag / memory_underutilized 信号', () => {
    const root = makeTempRoot()
    // 1. cronScout chat 应被识别为 cron chat，挂起的 approval_req 触发 cron_approval_blocked
    const chatDir = join(root, 'state', 'chats', 'c-scout-1')
    writeJson(join(chatDir, 'meta.json'), {
      updatedAt: '2026-12-11T08:00:00.000Z',
      closedAt: '2026-12-11T08:05:00.000Z',
      cronScout: true,
      title: '巡检报告',
    })
    writeJsonl(join(chatDir, 'events.jsonl'), [
      { event: { type: 'approval_req', requestId: 'req-scout-1' } },
    ])

    // 2. state/bots/<botDir>/agent/device-self 应通过物理白名单并被采集
    const botAgentDir = join(root, 'state', 'bots', 'bot_starhive-12345678', 'agent', 'device-self')
    expect(isAllowedReviewPath(root, join(botAgentDir, 'transcript.jsonl'))).toBe(true)
    expect(isAllowedReviewPath(root, join(botAgentDir, 'memory.md'))).toBe(true)
    writeJson(join(botAgentDir, 'meta.json'), { lastSeq: 120 })
    writeJsonl(join(botAgentDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'system_event', source: 'decision_needed', chatId: 'task-9', summary: '任务待确认', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'system_event', source: 'decision_needed', chatId: 'task-9', summary: '任务待确认', at: '2026-12-11T08:01:00.000Z' },
      { seq: 3, kind: 'system_event', source: 'decision_needed', chatId: 'task-9', summary: '任务待确认', at: '2026-12-11T08:02:00.000Z' },
    ])
    writeJson(join(botAgentDir, 'compressions.json'), [
      { startSeq: 1, endSeq: 20, summary: '用户诉求/决策：[#1] 测试降级摘要', source: 'deterministic' },
      {
        startSeq: 21,
        endSeq: 40,
        summary: '执行与结论：[#25] 第二次降级摘要',
        source: 'deterministic',
        fallbackReason: 'timeout',
      },
      {
        startSeq: 41,
        endSeq: 50,
        summary: '执行与结论：[#41] 第三次降级摘要',
        source: 'deterministic',
        fallbackReason: 'timeout',
      },
      { startSeq: 51, endSeq: 60, summary: '用户诉求/决策：[#51] 旧版本遗留无 source 字段摘要' },
      { startSeq: 61, endSeq: 80, summary: 'LLM 正常摘要', source: 'llm' },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const chatHit = res.highSignal.find(item => item.digest.refId === 'c-scout-1')
    expect(chatHit).toBeDefined()
    expect(chatHit!.gate.signals.some(s => s.kind === 'cron_approval_blocked')).toBe(true)

    const botHit = res.highSignal.find(item => item.digest.refId.startsWith('bot/bot_starhive-12345678/'))
    expect(botHit).toBeDefined()
    const kinds = botHit!.gate.signals.map(s => s.kind)
    expect(kinds).toEqual(
      expect.arrayContaining(['dcp_llm_fallback', 'stale_decision_nag', 'memory_underutilized']),
    )
    expect(botHit!.digest.metrics.dcpLlmFallbackCount).toBe(3)
    expect(botHit!.digest.metrics.staleDecisionNagCount).toBe(3)
    expect(botHit!.digest.metrics.memoryBytes).toBe(0)
    expect(botHit!.digest.metrics.totalTranscriptSeq).toBe(120)
  })

  it('检出 orphan_task_error_wakeup 信号并在空闲窗口自动落盘 watermark.json', async () => {
    const root = makeTempRoot()
    const botDir = 'bot_orphan-99887766'
    const agentDir = join(root, 'state', 'bots', botDir, 'agent', 'device-self')
    writeJsonl(join(agentDir, 'transcript.jsonl'), [
      {
        seq: 1,
        kind: 'system_event',
        source: 'task.error',
        summary: '孤儿任务异常',
        at: '2026-12-11T08:00:00.000Z',
      },
      {
        seq: 2,
        kind: 'assistant',
        origin: 'event',
        text: '未找到该任务，可能已归档',
        at: '2026-12-11T08:01:00.000Z',
      },
    ])

    let extraReviewCalls = 0
    const manager = new HostAgentManager({
      brokerRoot: root,
      now: () => now,
      getChat: () => null,
      listManagedProjects: () => [],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: false, reason: 'no route' }),
      publishEvent: () => true,
      idleCompression: { idleAfterMs: 15, minEntries: 50, minTokens: 50_000 },
      onIdleReview: () => {
        extraReviewCalls += 1
      },
    })
    try {
      await manager.sendUserMessageAndWait({ kind: 'device' }, 'ping')
      const deadline = Date.now() + 1500
      while (Date.now() < deadline && !existsSync(watermarkPath(root))) {
        await new Promise(resolve => setTimeout(resolve, 15))
      }
      expect(existsSync(watermarkPath(root))).toBe(true)
      expect(extraReviewCalls).toBe(1)
      const wm = readSessionReviewWatermark(root)
      expect(wm.signalHistory.length).toBeGreaterThanOrEqual(1)
      expect(wm.signalHistory.at(-1)?.counts.orphan_task_error_wakeup).toBe(1)
    } finally {
      manager.stop()
    }
  })

  it('cron/gateRunner 叠加模式：Git 与 sessionReview 协同工作且仅高信号时附加脱敏摘要', async () => {
    const root = makeTempRoot()
    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    execFileSync('git', ['init', '-b', 'main'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, stdio: 'ignore' })
    writeFileSync(join(repoDir, 'a.txt'), 'v1\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repoDir, encoding: 'utf8' }).trim()

    const baseJob: CronJob = {
      id: 'cron-overlay',
      scope: { kind: 'project', projectPath: repoDir },
      name: 'Overlay Review',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      gate: { sessionReview: true, requireGitChangesSinceLastRun: true },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'review' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      consecutiveFailures: 0,
    }

    // 1. 有代码变更 + 无高信号 -> 放行、带 headSha/recentChanges、不附加 sessionReviewContext
    const res1 = await runCronGate(baseJob, { brokerRoot: root, now })
    expect(res1.pass).toBe(true)
    expect(res1.headSha).toBe(headSha)
    expect(res1.recentChanges).toContain('init')
    expect(res1.sessionReviewContext).toBeUndefined()

    // 2. 无代码变更 + 无高信号 -> 0-Token 跳过
    const res2 = await runCronGate({ ...baseJob, lastHeadSha: headSha }, { brokerRoot: root, now })
    expect(res2.pass).toBe(false)
    expect(res2.headSha).toBe(headSha)
    expect(res2.reason).toContain('0 Token')

    // 3. 无代码变更 + 有高信号 -> 放行并附加脱敏摘要
    writeJson(join(root, 'state', 'chats', 'c-proj-err', 'meta.json'), {
      chatId: 'c-proj-err',
      engine: 'claude',
      projectPath: repoDir,
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'c-proj-err', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', kind: 'engine', message: 'boom' } },
    ])
    const res3 = await runCronGate({ ...baseJob, lastHeadSha: headSha }, { brokerRoot: root, now })
    expect(res3.pass).toBe(true)
    expect(res3.headSha).toBe(headSha)
    expect(res3.sessionReviewContext).toContain('c-proj-err')
  })

  it('state/bots/*/agent/device-self/* 严格拦截 symlink 逃逸，且已 compact 截断的 chat 回退解析 snapshot.json', () => {
    const root = makeTempRoot()
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SUPER_SECRET', 'utf8')
    const botAgentDir = join(root, 'state', 'bots', 'bot_ops-1234abcd', 'agent', 'device-self')
    mkdirSync(botAgentDir, { recursive: true })
    const escapedPath = join(botAgentDir, 'meta.json')
    symlinkSync(secretFile, escapedPath)
    expect(isAllowedReviewPath(root, escapedPath)).toBe(false)

    const chatDir = join(root, 'state', 'chats', 'compact00001')
    writeJson(join(chatDir, 'meta.json'), {
      chatId: 'compact00001',
      engine: 'claude',
      baseSeq: 12,
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeFileSync(join(chatDir, 'events.jsonl'), '', 'utf8')
    writeJson(join(chatDir, 'snapshot.json'), {
      type: 'snapshot',
      baseSeq: 12,
      turnState: 'interrupted',
      mode: 'agent',
      truncated: false,
      pending: [],
      messages: [
        { role: 'user', text: '不对，改错目录了，重新来' },
        { role: 'assistant', text: '讨论 `[REDACTED]` 与 [REDACTED] 规则不应误报' },
        { role: 'user', text: '不是这样，请撤回' },
      ],
      runningTools: [
        {
          type: 'tool_call',
          id: 'tc-snap-1',
          name: 'bash',
          summary: 'ls',
          status: 'running',
          output: Array.from({ length: 5 }, (_, i) => `path=/[REDACTED]/worktrees/task-${i}`).join('\n'),
        },
      ],
      usage: {
        turn: { inputTokens: 8000, cacheReadTokens: 0 },
        context: { usedTokens: 180_000, limitTokens: 200_000 },
      },
    })

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res.highSignal).toHaveLength(1)
    const digest = res.highSignal[0]!.digest
    expect(digest.metrics.userTurnCount).toBe(2)
    expect(digest.metrics.correctionCount).toBe(2)
    expect(digest.metrics.interruptedCount).toBe(1)
    expect(digest.metrics.redactedCount).toBe(5)
    expect(digest.metrics.maxContextRatio).toBeCloseTo(0.9, 5)
    expect(res.highSignal[0]!.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['high_correction', 'redacted_pollution', 'context_pressure']),
    )
  })

  it('HostAgent 自省工具 get_proposal 返回历史提案 JSON 不触发 redacted_pollution，非自省工具真实污染仍检出', () => {
    const proposalPayload = JSON.stringify({
      id: 'prop-b37f8a3b',
      title: '检测到 [REDACTED] 输出污染 2 处',
      summary: '检测到 [REDACTED] 输出污染 2 处，需排查脱敏误伤',
      context: 'seq 1620..1667 检测到 [REDACTED] 输出污染 2 处',
      proposedPlan: '针对 检测到 [REDACTED] 输出污染 2 处 增加白名单过滤',
    })

    // 1. 直接验证 summarizeHostTranscriptEntries：自省工具（含未包装的原始 [REDACTED]）均跳过计数
    const introspectionRes = summarizeHostTranscriptEntries([
      {
        seq: 1638,
        kind: 'assistant',
        text: '已读取提案详情，确认属于 redacted_pollution 历史复盘。',
        toolCalls: [
          { name: 'get_proposal', inputJson: '{"proposalId":"prop-b37f8a3b"}', outputText: proposalPayload },
          { name: 'read_history', inputJson: '{"query":"[REDACTED]"}', outputText: 'history: path=/home/u/[REDACTED]/app' },
        ],
      },
    ])
    expect(introspectionRes.metrics.redactedCount).toBe(0)

    // 2. 端到端 collectSessionTelemetry：仅含 get_proposal 返回 prop-b37f8a3b 不触发 redacted_pollution
    const root = makeTempRoot()
    const hostDir = join(root, 'state', 'host-agents', 'device-self')
    writeJsonl(join(hostDir, 'transcript.jsonl'), [
      { seq: 1637, kind: 'user', text: '查看提案 prop-b37f8a3b', at: '2026-12-11T08:00:00.000Z' },
      {
        seq: 1638,
        kind: 'assistant',
        text: '已核对「[REDACTED]」相关提案内容。',
        at: '2026-12-11T08:01:00.000Z',
        toolCalls: [
          { name: 'get_proposal', inputJson: '{"proposalId":"prop-b37f8a3b"}', outputText: proposalPayload },
        ],
      },
    ])
    const cleanTelemetry = collectSessionTelemetry({ brokerRoot: root, now })
    const hostCleanHit = cleanTelemetry.highSignal.find(item => item.digest.refId === 'device-self')
    expect(hostCleanHit?.gate.signals.some(s => s.kind === 'redacted_pollution') ?? false).toBe(false)

    // 3. 正例：非自省工具返回真实脱敏污染路径时，必须正常计入并触发 redacted_pollution
    const pollutedRes = summarizeHostTranscriptEntries([
      {
        seq: 1639,
        kind: 'assistant',
        text: '命令执行完成',
        toolCalls: [
          { name: 'run_shell', inputJson: '{}', outputText: 'Command output: /home/alice/[REDACTED]/worktree' },
        ],
      },
    ])
    expect(pollutedRes.metrics.redactedCount).toBe(1)
  })

  it('summarizeCompressionSpans 仅统计明确 source=deterministic 的降级，不误报历史遗留无 source 确定性摘要', () => {
    const legacyOnlyJson = JSON.stringify([
      { startSeq: 1, endSeq: 15, summary: '用户诉求/决策：[#1] 旧版无 source 字段摘要' },
      { startSeq: 16, endSeq: 30, summary: '执行与结论：[#16] 旧版无 source 字段摘要' },
      { startSeq: 31, endSeq: 45, summary: 'LLM 摘要', source: 'llm' },
    ])
    expect(summarizeCompressionSpans(legacyOnlyJson)).toEqual({
      total: 3,
      micro: 0,
      deterministicFallback: 0,
    })

    const mixedJson = JSON.stringify([
      { startSeq: 1, endSeq: 10, summary: '用户诉求/决策：[#1] 旧版无 source 字段摘要' },
      { startSeq: 11, endSeq: 20, summary: '真实降级无 reason', source: 'deterministic' },
      {
        startSeq: 21,
        endSeq: 30,
        summary: '真实降级带 reason',
        source: 'deterministic',
        fallbackReason: 'timeout',
      },
      { startSeq: 31, endSeq: 40, summary: '正常 LLM 摘要', source: 'llm' },
    ])
    expect(summarizeCompressionSpans(mixedJson)).toEqual({
      total: 4,
      micro: 0,
      deterministicFallback: 2,
    })

    // 端到端确认：仅存在历史遗留无 source 确定性摘要时，不触发 dcp_llm_fallback 告警
    const root = makeTempRoot()
    const hostDir = join(root, 'state', 'host-agents', 'device-self')
    writeJson(join(hostDir, 'meta.json'), { lastSeq: 30 })
    writeJsonl(join(hostDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'user', text: '查看状态', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'assistant', text: '一切正常', at: '2026-12-11T08:01:00.000Z' },
    ])
    writeFileSync(join(hostDir, 'compressions.json'), legacyOnlyJson, 'utf8')
    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const hostHit = res.highSignal.find(item => item.digest.refId === 'device-self')
    expect(hostHit?.gate.signals.some(s => s.kind === 'dcp_llm_fallback') ?? false).toBe(false)
  })

  it('用户/助手对话正文与代码字面量提及 [REDACTED] 不误报 redacted_pollution', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-15T13:00:00.000Z')
    const chatDir = join(root, 'state', 'chats', 'c-redacted-fp')
    writeJson(join(chatDir, 'meta.json'), {
      chatId: 'c-redacted-fp',
      engine: 'agy',
      cwd: '/home/alice/repo',
      updatedAt: '2026-12-15T12:58:00.000Z',
      closedAt: '2026-12-15T12:58:00.000Z',
    })
    writeJsonl(join(chatDir, 'events.jsonl'), [
      {
        seq: 1,
        event: {
          type: 'message',
          message: { role: 'user', text: '排查日志出现 2 处 `[REDACTED]` 为何标高危' },
        },
      },
      {
        seq: 2,
        event: {
          type: 'tool_output',
          text: `packages/broker/src/chat/adapters/shared/redactor.ts:160: result.split(secret).join('[REDACTED]')`,
        },
      },
      {
        seq: 3,
        event: {
          type: 'message',
          message: {
            role: 'assistant',
            text: '出现 2 处 `[REDACTED]` 即 high；无差别统计字面量 [REDACTED] 导致误报。',
          },
        },
      },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res.scannedDigests).toHaveLength(1)
    expect(res.scannedDigests[0]!.metrics.redactedCount).toBe(0)
    expect(res.highSignal).toHaveLength(0)
  })

  it('剔除 exit 75 热更新窗口（±5s）与 exitReason=hot_update 的计划内重启，仅保留真实异常重启', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-11T10:00:00.000Z')
    mkdirSync(join(root, 'state'), { recursive: true })
    writeFileSync(
      join(root, 'state', 'update-log.jsonl'),
      `${JSON.stringify({ ts: '2026-12-11T09:00:00.000Z', event: 'exit75', pid: 100, gen: 1 })}\n`,
      'utf8',
    )

    // 1. 仅命中 exit75 窗口（±5s）或显式 exitReason=hot_update -> hostRestartCount=0
    const plannedChat = join(root, 'state', 'chats', 'planned00001')
    writeJson(join(plannedChat, 'meta.json'), {
      chatId: 'planned00001',
      engine: 'claude',
      updatedAt: '2026-12-11T09:10:00.000Z',
      closedAt: '2026-12-11T09:10:00.000Z',
      hostInstances: [
        { instance: 'i1', startedAt: '2026-12-11T08:50:00.000Z', endedAt: '2026-12-11T08:59:58.000Z' },
        { instance: 'i2', startedAt: '2026-12-11T09:00:03.000Z', endedAt: '2026-12-11T09:05:00.000Z', exitReason: 'hot_update' },
        { instance: 'i3', startedAt: '2026-12-11T09:05:02.000Z' },
      ],
    })
    writeFileSync(join(plannedChat, 'events.jsonl'), '', 'utf8')

    // 2. 窗口外（超过 ±5s）且无热更新标记 -> 计入 1 次异常重启
    const crashChat = join(root, 'state', 'chats', 'crash0000001')
    writeJson(join(crashChat, 'meta.json'), {
      chatId: 'crash0000001',
      engine: 'claude',
      updatedAt: '2026-12-11T09:20:00.000Z',
      closedAt: '2026-12-11T09:20:00.000Z',
      hostInstances: [
        { instance: 'c1', startedAt: '2026-12-11T09:05:00.000Z', endedAt: '2026-12-11T09:15:00.000Z' },
        { instance: 'c2', startedAt: '2026-12-11T09:15:01.000Z' },
      ],
    })
    writeFileSync(join(crashChat, 'events.jsonl'), '', 'utf8')

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const plannedDigest = res.scannedDigests.find(d => d.refId === 'planned00001')
    const crashDigest = res.scannedDigests.find(d => d.refId === 'crash0000001')
    expect(plannedDigest?.metrics.hostRestartCount).toBe(0)
    expect(crashDigest?.metrics.hostRestartCount).toBe(1)
    expect(res.highSignal.map(h => h.digest.refId)).toEqual(['crash0000001'])
  })

  it('chats/ 按 meta.json mtime 倒序优先扫描最新会话，避免字典序饿死新会话', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-11T10:00:00.000Z')
    const oldDir = join(root, 'state', 'chats', 'aaa-old-chat')
    const newDir = join(root, 'state', 'chats', 'zzz-new-chat')
    writeJson(join(oldDir, 'meta.json'), {
      chatId: 'aaa-old-chat',
      engine: 'claude',
      updatedAt: '2026-12-10T08:00:00.000Z',
      closedAt: '2026-12-10T08:00:00.000Z',
    })
    writeJson(join(newDir, 'meta.json'), {
      chatId: 'zzz-new-chat',
      engine: 'claude',
      updatedAt: '2026-12-11T09:30:00.000Z',
      closedAt: '2026-12-11T09:30:00.000Z',
    })
    utimesSync(join(oldDir, 'meta.json'), new Date('2026-12-10T08:00:00.000Z'), new Date('2026-12-10T08:00:00.000Z'))
    utimesSync(join(newDir, 'meta.json'), new Date('2026-12-11T09:30:00.000Z'), new Date('2026-12-11T09:30:00.000Z'))

    const res = collectSessionTelemetry({ brokerRoot: root, now, maxDigests: 1 })
    expect(res.scannedDigests.map(d => d.refId)).toEqual(['zzz-new-chat'])
  })

  it('增量采集 state/bots/*/flow-runs.jsonl 并将 sessionReview / sessionReviewer 统一同步至 ProposalStore', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-11T10:00:00.000Z')
    const botDir = join(root, 'state', 'bots', 'bot_ops-1234abcd')
    mkdirSync(botDir, { recursive: true })
    writeFileSync(
      join(botDir, 'flow-runs.jsonl'),
      [
        JSON.stringify({
          runId: 'run-1',
          flowId: 'flow_cert',
          botId: 'bot:ops',
          triggerSource: 'schedule',
          status: 'failed',
          startedAt: '2026-12-11T08:00:00.000Z',
          error: 'cert check failed: expired',
        }),
        JSON.stringify({
          runId: 'run-2',
          flowId: 'flow_cert',
          botId: 'bot:ops',
          triggerSource: 'schedule',
          status: 'timed_out',
          startedAt: '2026-12-11T09:00:00.000Z',
          summary: 'waiting approval timeout',
        }),
      ].join('\n') + '\n',
      'utf8',
    )

    const res1 = collectSessionTelemetry({ brokerRoot: root, now })
    const flowDigest = res1.highSignal.find(h => h.digest.sourceKind === 'flow_runs')
    expect(flowDigest).toBeDefined()
    expect(flowDigest?.digest.evidenceRef).toBe('flow:bot_ops-1234abcd:flow_cert')
    expect(flowDigest?.digest.metrics.cronFailedCount).toBe(1)
    expect(flowDigest?.digest.metrics.cronTimedOutCount).toBe(1)
    expect(flowDigest?.digest.metrics.maxConsecutiveFailures).toBe(2)

    // 二次采集不重复扫描已过 watermark 的 flow-runs
    const res2 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res2.scannedDigests.filter(d => d.sourceKind === 'flow_runs')).toHaveLength(0)

    // 统一写入 ProposalStore：稳定指纹去重 + 支持 append_memory 与 upsert_flow
    const proposals = new ProposalStore(root)
    const syncedDigests = syncHighSignalDigestsToProposalStore(proposals, res1.highSignal, now.toISOString())
    expect(syncedDigests).toHaveLength(1)
    const syncedAgain = syncHighSignalDigestsToProposalStore(proposals, res1.highSignal, now.toISOString())
    expect(syncedAgain[0]?.occurrenceCount).toBe(2)

    const reviewRes = reviewSessionTranscript({
      botId: 'bot:ops',
      hostDeviceId: 'dev-1',
      currentMemory: '',
      entries: [
        { seq: 1, at: '2026-12-11T08:00:00.000Z', kind: 'user', text: '记住：以后检查 TLS 证书必须先确认链完整' },
        { seq: 2, at: '2026-12-11T08:10:00.000Z', kind: 'user', text: '帮我再检查一下线上 TLS 证书到期时间' },
      ],
    })
    const syncedSuggestions = syncReviewSuggestionsToProposalStore(proposals, {
      botId: 'bot:ops',
      suggestions: reviewRes.suggestions,
      nowIso: now.toISOString(),
    })
    expect(syncedSuggestions.some(p => p.applyAction === 'append_memory')).toBe(true)
    expect(syncedSuggestions.some(p => p.applyAction === 'upsert_flow' && p.draftFlow !== undefined)).toBe(true)
  })

  it('collectFlowRunDigests 跳过超 72h 陈旧记录与已删除孤儿 Flow，但仍推进水位并保留 72h 内熔断暂停 Flow 告警', () => {
    const root = makeTempRoot()
    const now = new Date('2026-12-15T10:00:00.000Z')
    const botDirName = 'bot_host_88314a98'
    const botDir = join(root, 'state', 'bots', botDirName)
    writeJson(join(botDir, 'flows.json'), {
      flows: [{ id: 'flow_tripped', enabled: false }],
    })
    writeJsonl(join(botDir, 'flow-runs.jsonl'), [
      { runId: 'r1', flowId: 'flow_tripped', status: 'failed', startedAt: '2026-12-10T09:00:00.000Z', error: 'stale-1' },
      { runId: 'r2', flowId: 'flow_tripped', status: 'failed', startedAt: '2026-12-10T10:00:00.000Z', error: 'stale-2' },
      { runId: 'r3', flowId: 'flow_deleted', status: 'failed', startedAt: '2026-12-15T08:00:00.000Z', error: 'orphan-1' },
      { runId: 'r4', flowId: 'flow_deleted', status: 'failed', startedAt: '2026-12-15T08:30:00.000Z', error: 'orphan-2' },
      { runId: 'r5', flowId: 'flow_tripped', status: 'failed', startedAt: '2026-12-15T09:00:00.000Z', error: 'recent-1' },
      { runId: 'r6', flowId: 'flow_tripped', status: 'failed', startedAt: '2026-12-15T09:30:00.000Z', error: 'recent-2' },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const flowHits = res.highSignal.filter(h => h.digest.sourceKind === 'flow_runs')
    expect(flowHits).toHaveLength(1)
    expect(flowHits[0]?.digest.evidenceRef).toBe(`flow:${botDirName}:flow_tripped`)
    expect(flowHits[0]?.digest.metrics.cronFailedCount).toBe(2)
    expect(flowHits[0]?.digest.metrics.maxConsecutiveFailures).toBe(2)

    const staleBot = 'bot_stale_only'
    writeJsonl(join(root, 'state', 'bots', staleBot, 'flow-runs.jsonl'), [
      { runId: 's1', flowId: 'flow_old', status: 'failed', startedAt: '2026-12-09T08:00:00.000Z', error: 'old-1' },
      { runId: 's2', flowId: 'flow_old', status: 'failed', startedAt: '2026-12-10T08:00:00.000Z', error: 'old-2' },
    ])
    const res2 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res2.scannedDigests.filter(d => d.sourceKind === 'flow_runs')).toHaveLength(0)
    expect(readSessionReviewWatermark(root).botFlowRunAt?.[staleBot]).toBe('2026-12-10T08:00:00.000Z')
  })

  it('summarizeCompressionSpans(rawJson, sinceSeq) 仅统计 endSeq > lastSeq 新增 span，消除全量历史重复告警', () => {
    const raw = JSON.stringify([
      { startSeq: 1, endSeq: 4, summary: 'old-micro-1', source: 'deterministic' },
      { startSeq: 5, endSeq: 8, summary: 'old-micro-2', source: 'deterministic' },
      { startSeq: 9, endSeq: 12, summary: 'old-micro-3', source: 'deterministic' },
      { startSeq: 13, endSeq: 30, summary: 'new-span', source: 'deterministic' },
    ])
    expect(summarizeCompressionSpans(raw, 0)).toEqual({ total: 4, micro: 3, deterministicFallback: 4 })
    expect(summarizeCompressionSpans(raw, 12)).toEqual({ total: 1, micro: 0, deterministicFallback: 1 })
    expect(summarizeCompressionSpans(raw, 30)).toEqual({ total: 0, micro: 0, deterministicFallback: 0 })

    // 端到端增量扫描：首次扫描触发 dcp_llm_fallback，后续新增正常 seq 时历史压缩不再重复触发
    const root = makeTempRoot()
    const hostDir = join(root, 'state', 'host-agents', 'device-self')
    writeJson(join(hostDir, 'meta.json'), { lastSeq: 30 })
    writeJson(join(hostDir, 'compressions.json'), [
      { startSeq: 1, endSeq: 10, summary: 'fb-1', source: 'deterministic' },
      { startSeq: 11, endSeq: 20, summary: 'fb-2', source: 'deterministic' },
      { startSeq: 21, endSeq: 30, summary: 'fb-3', source: 'deterministic' },
    ])
    writeJsonl(join(hostDir, 'transcript.jsonl'), [
      { seq: 29, kind: 'user', text: '查看状态', at: '2026-12-11T08:00:00.000Z' },
      { seq: 30, kind: 'assistant', text: '正常', at: '2026-12-11T08:01:00.000Z' },
    ])

    const first = collectSessionTelemetry({ brokerRoot: root, now })
    expect(first.highSignal).toHaveLength(1)
    expect(first.highSignal[0]!.digest.metrics.dcpLlmFallbackCount).toBe(3)
    expect(first.highSignal[0]!.gate.signals.some(s => s.kind === 'dcp_llm_fallback')).toBe(true)

    // 新增两条正常对话（seq 31..32），compressions.json 仍保留历史 3 条 <= 30 的记录 -> 不得重复告警
    writeJson(join(hostDir, 'meta.json'), { lastSeq: 32 })
    writeJsonl(join(hostDir, 'transcript.jsonl'), [
      { seq: 29, kind: 'user', text: '查看状态', at: '2026-12-11T08:00:00.000Z' },
      { seq: 30, kind: 'assistant', text: '正常', at: '2026-12-11T08:01:00.000Z' },
      { seq: 31, kind: 'user', text: '继续', at: '2026-12-11T08:10:00.000Z' },
      { seq: 32, kind: 'assistant', text: '已完成', at: '2026-12-11T08:11:00.000Z' },
    ])
    const second = collectSessionTelemetry({ brokerRoot: root, now })
    expect(second.scannedDigests).toHaveLength(1)
    expect(second.scannedDigests[0]!.metrics.dcpLlmFallbackCount).toBe(0)
    expect(second.highSignal).toHaveLength(0)
  })

  it('已归档/已合并且末轮正常收敛的任务自动豁免过程性 consecutive_failures 与 error_or_crash，未自愈任务仍告警', () => {
    const root = makeTempRoot()
    // 1. 已归档且末轮恢复成功（4 次连续失败 + 1 次过程错误，但最终工具成功并 turn_state=idle）
    const healedDir = join(root, 'state', 'chats', 'healed00001')
    writeJson(join(healedDir, 'meta.json'), {
      chatId: 'healed00001',
      engine: 'claude',
      archived: true,
      archiveReason: 'merged',
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeJsonl(join(healedDir, 'events.jsonl'), [
      { seq: 1, event: { type: 'message', message: { role: 'user', text: '修复单测' } } },
      { seq: 2, event: { type: 'error', kind: 'engine', message: 'transient timeout' } },
      { seq: 3, event: { type: 'message', message: { role: 'user', text: '继续' } } },
      { seq: 4, event: { type: 'tool_call', id: 't1', status: 'failed' } },
      { seq: 5, event: { type: 'tool_call', id: 't2', status: 'failed' } },
      { seq: 6, event: { type: 'tool_call', id: 't3', status: 'failed' } },
      { seq: 7, event: { type: 'tool_call', id: 't4', status: 'failed' } },
      { seq: 8, event: { type: 'tool_call', id: 't5', status: 'succeeded' } },
      { seq: 9, event: { type: 'message', message: { role: 'assistant', text: '已全部通过' } } },
      { seq: 10, event: { type: 'turn_state', state: 'idle' } },
    ])

    // 2. 通过 remote-status.json 识别已合并但末轮仍报错未恢复的任务 -> 仍须告警
    const unhealedDir = join(root, 'state', 'chats', 'unhealed001')
    writeJson(join(unhealedDir, 'meta.json'), {
      chatId: 'unhealed001',
      engine: 'claude',
      archived: true,
      updatedAt: '2026-12-11T09:05:00.000Z',
      closedAt: '2026-12-11T09:05:00.000Z',
    })
    writeJson(join(unhealedDir, 'remote-status.json'), {
      pr: { number: 300, state: 'merged' },
      mergedIntoBase: true,
    })
    writeJsonl(join(unhealedDir, 'events.jsonl'), [
      { seq: 1, event: { type: 'tool_call', id: 'u1', status: 'failed' } },
      { seq: 2, event: { type: 'tool_call', id: 'u2', status: 'failed' } },
      { seq: 3, event: { type: 'tool_call', id: 'u3', status: 'failed' } },
      { seq: 4, event: { type: 'tool_call', id: 'u4', status: 'failed' } },
      { seq: 5, event: { type: 'error', kind: 'engine', message: 'fatal crash' } },
    ])

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const healedDigest = res.scannedDigests.find(d => d.refId === 'healed00001')
    expect(healedDigest?.archived).toBe(true)
    expect(healedDigest?.taskMerged).toBe(true)
    expect(healedDigest?.metrics.recoveredAtEnd).toBe(true)
    expect(res.highSignal.some(h => h.digest.refId === 'healed00001')).toBe(false)

    const unhealedHit = res.highSignal.find(h => h.digest.refId === 'unhealed001')
    expect(unhealedHit).toBeDefined()
    expect(unhealedHit!.digest.metrics.recoveredAtEnd).toBe(false)
    expect(unhealedHit!.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['consecutive_failures', 'error_or_crash']),
    )
  })

  it.each([
    ['[Starhive 自唤醒通知 · 节点版本已更新]\n- 目标节点：本机节点\n\n请核查是否误判或需要回滚', true],
    ['  \n[Starhive 自唤醒通知 · 节点版本等待超时]\n请重新来', true],
    ['[Starhive 自唤醒通知 · 触发器已超时]\nwrong state', true],
    ['[Starhive 自唤醒通知 · 定时到期（第 1/5 次预算）]\n回滚检查', true],
    ['[Starhive 自动托管 · CI 失败修复 第 1/3 轮]\nerror: wrong assertion', true],
    ['[Starhive 自动托管 · 代码冲突解决 第 1/2 轮]\nrevert conflict', true],
    ['[Starhive Subtask 生命周期通知 · 终态]\n请核查', true],
    ['[Starhive Subtask 生命周期通知 · 需介入/关注]\n若可自主纠偏', true],
    ['[Starhive Subtask 约束] 当前为跨项目只读 Subtask\n\n修复误判问题', true],
    ['[Starhive 任务意图热切换：plan → execute]\n请重新来验证', true],
    ['[Spec-Loop PLAN · Fresh Context · Iteration 1]\nwrong item', true],
    ['[Spec-Loop BUILD · Fresh Context · Iteration 2 · Item a]\nundo change', true],
    ['不对，改错目录了，重新来', false],
    ['wrong file, please revert this commit', false],
    ['不对，刚才那个 [Starhive 自唤醒通知 · 节点版本已更新] 触发错了，请撤回', false],
    ['   ', false],
  ])('isSystemInjectedUserMessage 精准区分系统注入与真实用户消息: %s', (text, expected) => {
    expect(isSystemInjectedUserMessage(text)).toBe(expected)
  })

  it('过滤 chat events.jsonl / snapshot.json 中的系统自动注入通知，不误触发 high_correction 且保留真实用户纠偏', () => {
    const root = makeTempRoot()
    // 1. 仅含正常用户轮次 + 含纠偏词的系统自唤醒/托管通知 -> 0 纠偏、不触发 high_correction
    writeJson(join(root, 'state', 'chats', 'wakeonly0001', 'meta.json'), {
      chatId: 'wakeonly0001',
      engine: 'claude',
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'wakeonly0001', 'events.jsonl'), [
      { seq: 1, event: { type: 'message', message: { role: 'user', text: '请帮我排查 HostAgent DCP fallback' } } },
      {
        seq: 2,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: '[Starhive 自唤醒通知 · 节点版本已更新]\n- 目标节点：本机节点\n\n检查 PR 发版后是否存在误判或需要回滚',
          },
        },
      },
      {
        seq: 3,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: '[Starhive 自唤醒通知 · 节点版本已更新]\n- 目标节点：本机节点\n\n验证 wrong fallback 是否已修复',
          },
        },
      },
      {
        seq: 4,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: '[Starhive 自动托管 · CI 失败修复 第 1/3 轮]\nAssertionError: wrong value, please revert',
          },
        },
      },
      {
        seq: 5,
        event: {
          type: 'message',
          message: {
            role: 'user',
            text: '[Starhive Subtask 生命周期通知 · 需介入/关注]\n子任务发生误判，请核查',
          },
        },
      },
      { seq: 6, event: { type: 'message', message: { role: 'user', text: '好的，确认通过' } } },
    ])

    // 2. snapshot.json 混合系统通知与真实中英文纠偏 -> 仅真实用户计入 userTurnCount / correctionCount
    const snapDir = join(root, 'state', 'chats', 'wakemix00001')
    writeJson(join(snapDir, 'meta.json'), {
      chatId: 'wakemix00001',
      engine: 'claude',
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeFileSync(join(snapDir, 'events.jsonl'), '', 'utf8')
    writeJson(join(snapDir, 'snapshot.json'), {
      type: 'snapshot',
      turnState: 'idle',
      pending: [],
      messages: [
        { role: 'user', text: '[Starhive 自唤醒通知 · 节点版本已更新]\n检查是否误判或撤回' },
        { role: 'user', text: '不对，你改错文件了' },
        { role: 'assistant', text: '抱歉，我马上调整' },
        { role: 'user', text: 'wrong branch, please revert and retry' },
      ],
    })

    const res = collectSessionTelemetry({ brokerRoot: root, now })
    const wakeOnly = res.scannedDigests.find(d => d.refId === 'wakeonly0001')
    expect(wakeOnly?.metrics.userTurnCount).toBe(2)
    expect(wakeOnly?.metrics.correctionCount).toBe(0)
    expect(wakeOnly?.snippets).toEqual([])
    expect(res.highSignal.some(h => h.digest.refId === 'wakeonly0001')).toBe(false)

    const wakeMix = res.highSignal.find(h => h.digest.refId === 'wakemix00001')
    expect(wakeMix).toBeDefined()
    expect(wakeMix!.digest.metrics.userTurnCount).toBe(2)
    expect(wakeMix!.digest.metrics.correctionCount).toBe(2)
    expect(wakeMix!.digest.snippets.every(s => !s.includes('[Starhive 自唤醒通知'))).toBe(true)
    expect(wakeMix!.gate.signals.some(s => s.kind === 'high_correction')).toBe(true)
  })

  it('host_transcript / flow/sessionReviewer 过滤系统自动注入消息，不误计纠偏也不误产 memory_update', () => {
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'user',
        text: '[Starhive 自唤醒通知 · 节点版本已更新]\n记住以后注意避免误判，不要再回滚',
        at: '2026-12-11T08:00:00.000Z',
      },
      {
        seq: 2,
        kind: 'user',
        text: '[Starhive Subtask 生命周期通知 · 终态]\n记住检查是否误派并撤回',
        at: '2026-12-11T08:01:00.000Z',
      },
      { seq: 3, kind: 'user', text: '帮我看一下当前状态', at: '2026-12-11T08:02:00.000Z' },
    ]
    const res = reviewSessionTranscript({
      botId: 'bot:ops',
      hostDeviceId: 'dev-1',
      entries,
      currentMemory: '',
    })
    expect(res.digest?.metrics.userTurnCount).toBe(1)
    expect(res.digest?.metrics.correctionCount).toBe(0)
    expect(res.signalGate?.passed).toBe(false)
    expect(res.suggestions).toEqual([])
  })
})
