import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob, HostAgentTranscriptEntry } from '@starhive/protocol'

import { runCronGate } from '../cron/gateRunner.js'
import { reviewSessionTranscript } from '../flow/sessionReviewer.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { collectSessionTelemetry, readSessionReviewWatermark, watermarkPath } from './collector.js'
import { BrokerDiagRingBuffer, sanitizeDiagCode } from './diagBuffer.js'
import { isAllowedReviewPath } from './sanitizer.js'
import { evaluateSignalGate, type ReviewSignalKind } from './signalGate.js'
import { isSystemInjectedUserMessage } from './transcriptMetrics.js'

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
        { seq: 5, event: { type: 'tool_call', id: 'c4', name: 'bash', status: 'succeeded', summary: 'ok' } },
        { seq: 6, event: { type: 'tool_call', id: 'c5', name: 'bash', status: 'failed', summary: 'err4' } },
      ],
      expectedEngine: 'agy',
      expectedMetrics: { maxConsecutiveFailures: 3 },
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
            turn: { inputTokens: 6000, cacheReadTokens: 0 },
            context: { usedTokens: 176_000, limitTokens: 200_000 },
          },
        },
        {
          seq: 2,
          event: {
            type: 'usage',
            turn: { inputTokens: 7000, cacheReadTokens: 0 },
            context: { usedTokens: 184_000, limitTokens: 200_000 },
          },
        },
      ],
      expectedEngine: 'claude',
      expectedMetrics: { cacheEligibleTurns: 2, totalInputTokens: 13_000, totalCacheReadTokens: 0 },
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
      { startSeq: 21, endSeq: 40, summary: '执行与结论：[#25] 第二次降级摘要' },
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
    expect(botHit!.digest.metrics.dcpLlmFallbackCount).toBe(2)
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
        { role: 'assistant', text: 'output=[REDACTED]' },
        { role: 'user', text: '不是这样，请撤回' },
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
    expect(digest.metrics.redactedCount).toBe(1)
    expect(digest.metrics.maxContextRatio).toBeCloseTo(0.9, 5)
    expect(res.highSignal[0]!.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['high_correction', 'redacted_pollution', 'context_pressure']),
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
