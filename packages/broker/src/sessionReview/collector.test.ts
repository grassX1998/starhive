import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob, HostAgentTranscriptEntry } from '@starhive/protocol'

import { runCronGate } from '../cron/gateRunner.js'
import {
  persistBotSessionReview,
  readBotReviewedWatermarkSeq,
  reviewSessionTranscript,
} from '../flow/sessionReviewer.js'
import { ProposalStore } from '../hostAgent/proposalStore.js'
import { DEVICE_HOST_ID } from '../hostAgent/storeHelpers.js'
import { collectSessionTelemetry, readSessionReviewWatermark } from './collector.js'
import { BrokerDiagRingBuffer, sanitizeDiagCode } from './diagBuffer.js'
import { isAllowedReviewPath } from './sanitizer.js'
import { evaluateSignalGate, type ReviewSignalKind } from './signalGate.js'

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

  it('state/bots/*/agent/device-self/* 白名单放行与 symlink 逃逸拦截，并增量采集 Bot 遥测', () => {
    const root = makeTempRoot()
    const botAgentDir = join(root, 'state', 'bots', 'bot_ops-1234abcd', 'agent', 'device-self')
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SUPER_SECRET', 'utf8')
    mkdirSync(botAgentDir, { recursive: true })

    for (const file of ['meta.json', 'transcript.jsonl', 'compressions.json', 'cache-diagnostics.json']) {
      expect(isAllowedReviewPath(root, join(botAgentDir, file))).toBe(true)
    }
    expect(isAllowedReviewPath(root, join(root, 'state', 'bots', 'bot_ops-1234abcd', 'memory.md'))).toBe(false)
    expect(isAllowedReviewPath(root, join(botAgentDir, 'secrets.json'))).toBe(false)

    // symlink 逃逸到 keys 目录必须被拦截
    const escapedPath = join(botAgentDir, 'meta.json')
    symlinkSync(secretFile, escapedPath)
    expect(isAllowedReviewPath(root, escapedPath)).toBe(false)

    // 写入合法 Bot transcript + cache-diagnostics，验证增量采集与水位去重
    writeJsonl(join(botAgentDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'user', text: '不对，重新来', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'user', text: '不是这样，撤回', at: '2026-12-11T08:01:00.000Z' },
      {
        seq: 3,
        kind: 'assistant',
        text: '已调整',
        at: '2026-12-11T08:02:00.000Z',
        usage: { inputTokens: 6000, cacheReadTokens: 0 },
      },
      {
        seq: 4,
        kind: 'assistant',
        text: '已完成',
        at: '2026-12-11T08:03:00.000Z',
        usage: { inputTokens: 7000, cacheReadTokens: 0 },
      },
    ])
    writeJson(join(botAgentDir, 'cache-diagnostics.json'), {
      eligibleTurns: 2,
      totalInputTokens: 13000,
      totalCacheReadTokens: 0,
      consecutiveZeroCacheTurns: 2,
      consecutiveZeroCacheInputTokens: 13000,
      zeroCacheAlertCount: 1,
      routeProtocol: 'anthropic-messages',
      updatedAt: '2026-12-11T08:03:00.000Z',
    })

    const res1 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res1.highSignal).toHaveLength(1)
    expect(res1.highSignal[0]!.digest.evidenceRef).toBe('bot:bot_ops-1234abcd:seq-1-4')
    expect(res1.highSignal[0]!.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining(['high_correction', 'zero_cache_hit']),
    )
    expect(res1.highSignal[0]!.digest.snippets.some(s => s.startsWith('cache_diag:zero_cache_alerts=1'))).toBe(true)

    const wm = readSessionReviewWatermark(root)
    expect(wm.hostTranscriptSeq['bot:bot_ops-1234abcd']).toBe(4)

    // 二次扫描无新增 seq，0-Token 跳过
    const res2 = collectSessionTelemetry({ brokerRoot: root, now })
    expect(res2.scannedDigests).toHaveLength(0)
  })

  it('已 compact 截断 events.jsonl 的 chat 自动回退解析 snapshot.json', () => {
    const root = makeTempRoot()
    const chatDir = join(root, 'state', 'chats', 'compact00001')
    writeJson(join(chatDir, 'meta.json'), {
      chatId: 'compact00001',
      engine: 'claude',
      baseSeq: 12,
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    // compact 后 events.jsonl 被截断为空文件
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

  it('persistBotSessionReview 持久化统一水位并经 ProposalStore 指纹去重落盘且尊重 dismissed.json', () => {
    const root = makeTempRoot()
    const proposals = new ProposalStore(root)
    const entries: HostAgentTranscriptEntry[] = [
      { seq: 1, kind: 'user', text: '记住以后发布前必须先跑 pnpm verify', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'user', text: '帮我检查一下磁盘空间 df -h', at: '2026-12-11T08:01:00.000Z' },
      { seq: 3, kind: 'user', text: '再看看容器和磁盘空间 df -h', at: '2026-12-11T08:02:00.000Z' },
    ]
    const bot = { id: 'bot:ops', name: '运维助手' }
    const review1 = reviewSessionTranscript({
      botId: bot.id,
      hostDeviceId: 'dev-1',
      entries,
      currentMemory: '',
    })
    expect(review1.suggestions.length).toBeGreaterThanOrEqual(2)

    const p1 = persistBotSessionReview({
      brokerRoot: root,
      bot,
      sinceSeq: 0,
      result: review1,
      proposals,
      nowIso: now.toISOString(),
    })
    expect(p1.created).toHaveLength(review1.suggestions.length)
    expect(readBotReviewedWatermarkSeq(root, bot.id)).toBe(3)
    expect(readSessionReviewWatermark(root).botReviewedSeq?.[bot.id]).toBe(3)

    // 相同建议再次落盘：不重复建卡，原地累加 occurrenceCount
    const p2 = persistBotSessionReview({
      brokerRoot: root,
      bot,
      sinceSeq: 0,
      result: review1,
      proposals,
      nowIso: '2026-12-11T10:05:00.000Z',
    })
    expect(p2.created).toHaveLength(0)
    expect(p2.accumulated).toHaveLength(review1.suggestions.length)
    expect(proposals.list(DEVICE_HOST_ID, 'pending')).toHaveLength(review1.suggestions.length)
    expect(proposals.list(DEVICE_HOST_ID, 'pending')[0]!.occurrenceCount).toBe(2)

    // 永久驳回其中一条后再次落盘：尊重 dismissed.json 不再重生
    const dismissedTarget = p1.created[0]!
    proposals.markRejected(DEVICE_HOST_ID, dismissedTarget.id, '2026-12-11T10:10:00.000Z', {
      reason: '不需要',
      dismissPermanently: true,
    })
    const p3 = persistBotSessionReview({
      brokerRoot: root,
      bot,
      sinceSeq: 0,
      result: review1,
      proposals,
      nowIso: '2026-12-11T10:15:00.000Z',
    })
    expect(p3.created).toHaveLength(0)
    expect(p3.accumulated.some(item => item.fingerprint === dismissedTarget.fingerprint)).toBe(false)
  })

  it('混合 Cron Gate：requireGitChangesSinceLastRun=false 无变更文案准确，Git+sessionReview 无代码变更自动回退并注入上下文', async () => {
    const root = makeTempRoot()
    const repo = join(root, 'repo')
    mkdirSync(repo, { recursive: true })
    execFileSync('git', ['init'], { cwd: repo })
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repo })
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo })
    writeFileSync(join(repo, 'README.md'), 'init\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repo })
    const headSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: repo, encoding: 'utf8' }).trim()

    const baseJob: CronJob = {
      id: 'cron-hybrid',
      scope: { kind: 'project', projectPath: repo },
      name: 'Hybrid Scout',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      gate: { requireGitChangesSinceLastRun: false },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: 'inspect' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      lastHeadSha: headSha,
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      consecutiveFailures: 0,
    }

    // 1. requireGitChangesSinceLastRun=false 且无代码变更时，不得输出误导性「检测到代码变更」
    const noChangePass = await runCronGate(baseJob, { brokerRoot: root, now })
    expect(noChangePass.pass).toBe(true)
    expect(noChangePass.reason).not.toContain('检测到代码变更')
    expect(noChangePass.reason).toContain('仓库无新提交')

    // 2. Git + sessionReview 混合：无代码变更且无高信号会话 -> 0 Token 跳过
    const hybridJob: CronJob = {
      ...baseJob,
      gate: { requireGitChangesSinceLastRun: true, sessionReview: true },
    }
    const skipRes = await runCronGate(hybridJob, { brokerRoot: root, now })
    expect(skipRes.pass).toBe(false)
    expect(skipRes.reason).toContain('0 Token')

    // 3. 写入该项目高信号会话：无代码变更时自动回退 SessionReviewer 放行并注入 sessionReviewContext
    writeJson(join(root, 'state', 'chats', 'hybrid00001', 'meta.json'), {
      chatId: 'hybrid00001',
      engine: 'claude',
      projectPath: repo,
      updatedAt: '2026-12-11T09:00:00.000Z',
      closedAt: '2026-12-11T09:00:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'hybrid00001', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', kind: 'engine', message: 'fatal crash' } },
    ])
    const fallbackRes = await runCronGate(hybridJob, { brokerRoot: root, now })
    expect(fallbackRes.pass).toBe(true)
    expect(fallbackRes.reason).toContain('回退 SessionReviewer')
    expect(fallbackRes.sessionReviewContext).toContain('chat:hybrid00001')

    // 4. 同时有新代码提交与新会话高信号 -> 混合叠加 recentChanges + sessionReviewContext
    writeFileSync(join(repo, 'README.md'), 'changed\n', 'utf8')
    execFileSync('git', ['add', '.'], { cwd: repo })
    execFileSync('git', ['commit', '-m', 'update readme'], { cwd: repo })
    writeJson(join(root, 'state', 'chats', 'hybrid00002', 'meta.json'), {
      chatId: 'hybrid00002',
      engine: 'claude',
      projectPath: repo,
      updatedAt: '2026-12-11T09:10:00.000Z',
      closedAt: '2026-12-11T09:10:00.000Z',
    })
    writeJsonl(join(root, 'state', 'chats', 'hybrid00002', 'events.jsonl'), [
      { seq: 1, event: { type: 'error', kind: 'engine', message: 'second crash' } },
    ])
    const combinedRes = await runCronGate(hybridJob, { brokerRoot: root, now })
    expect(combinedRes.pass).toBe(true)
    expect(combinedRes.reason).toContain('检测到代码变更')
    expect(combinedRes.reason).toContain('SessionReviewer')
    expect(combinedRes.recentChanges).toContain('README.md')
    expect(combinedRes.sessionReviewContext).toContain('chat:hybrid00002')
  })
})
