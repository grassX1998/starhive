import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it } from 'vitest'

import type { CronJob, HostAgentTranscriptEntry } from '@starhive/protocol'

import { runCronGate } from '../cron/gateRunner.js'
import { persistSessionReviewSuggestions, reviewSessionTranscript } from '../flow/sessionReviewer.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { ProposalStore } from '../hostAgent/proposalStore.js'
import { DEVICE_HOST_ID } from '../hostAgent/store.js'
import { collectSessionTelemetry, readSessionReviewWatermark, watermarkPath } from './collector.js'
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

  it('Scenario Bot 物理白名单放行遥测文件、严禁读取凭据并可脱敏增量采集', () => {
    const root = makeTempRoot()
    const botDir = 'bot_ops-a1b2c3d4'
    const agentDir = join(root, 'state', 'bots', botDir, 'agent', 'device-self')
    const secretFile = join(root, 'state', 'keys', 'device.key')
    mkdirSync(join(root, 'state', 'keys'), { recursive: true })
    writeFileSync(secretFile, 'SUPER_SECRET_BOT_KEY', 'utf8')
    mkdirSync(agentDir, { recursive: true })
    const symlinkEscape = join(agentDir, 'cache-diagnostics.json')
    symlinkSync(secretFile, symlinkEscape)

    // 允许 Scenario Bot 白名单遥测文件
    expect(isAllowedReviewPath(root, join(agentDir, 'meta.json'))).toBe(true)
    expect(isAllowedReviewPath(root, join(agentDir, 'transcript.jsonl'))).toBe(true)
    expect(isAllowedReviewPath(root, join(agentDir, 'compressions.json'))).toBe(true)

    // 严禁凭据文件、非白名单文件、symlink 逃逸
    expect(isAllowedReviewPath(root, symlinkEscape)).toBe(false)
    expect(isAllowedReviewPath(root, join(agentDir, 'secrets.json'))).toBe(false)
    expect(isAllowedReviewPath(root, join(root, 'state', 'bots', botDir, 'memory.md'))).toBe(false)
    expect(isAllowedReviewPath(root, join(root, 'state', 'bots', botDir, 'tokens.json'))).toBe(false)
    expect(
      isAllowedReviewPath(root, join(root, 'state', 'bots', botDir, 'agent', 'other', 'transcript.jsonl')),
    ).toBe(false)

    const mockToken = ['sk-ant-api03', 'botsecretvalue1234567890'].join('-')
    writeJsonl(join(agentDir, 'transcript.jsonl'), [
      {
        seq: 1,
        kind: 'system_event',
        source: 'task.decision_needed',
        chatId: 't-dec-1',
        summary: '任务等待决策',
        at: '2026-12-11T08:00:00.000Z',
      },
      {
        seq: 2,
        kind: 'assistant',
        origin: 'event',
        text: `该待决策已解决无需拍板 token=${mockToken} path=/home/alice/repo`,
        at: '2026-12-11T08:01:00.000Z',
      },
      {
        seq: 3,
        kind: 'system_event',
        source: 'task.error',
        summary: '孤儿任务异常',
        at: '2026-12-11T08:02:00.000Z',
      },
      {
        seq: 4,
        kind: 'assistant',
        origin: 'event',
        text: '未找到该任务，可能已归档',
        at: '2026-12-11T08:03:00.000Z',
      },
    ])
    writeJson(join(agentDir, 'compressions.json'), [
      { startSeq: 1, endSeq: 10, summary: 'd1', source: 'deterministic', fallbackReason: 'timeout' },
      { startSeq: 11, endSeq: 20, summary: 'd2', source: 'deterministic', fallbackReason: 'HTTP 400' },
      { startSeq: 21, endSeq: 30, summary: 'ok', source: 'llm' },
    ])

    const res1 = collectSessionTelemetry({ brokerRoot: root, now, homeDir: '/home/alice' })
    expect(res1.highSignal).toHaveLength(1)
    const hit = res1.highSignal[0]!
    expect(hit.digest.evidenceRef).toBe(`bot:${botDir}:seq-1-4`)
    expect(hit.gate.signals.map(s => s.kind)).toEqual(
      expect.arrayContaining([
        'stale_decision_reminder',
        'dcp_deterministic_degradation',
        'orphan_task_error_wakeup',
      ]),
    )
    const serialized = JSON.stringify(hit.digest)
    expect(serialized).not.toContain('botsecretvalue1234567890')
    expect(serialized).not.toContain('/home/alice')
    expect(serialized).not.toContain('SUPER_SECRET_BOT_KEY')

    // 二次采集不重复扫描
    const wm = readSessionReviewWatermark(root)
    expect(wm.hostTranscriptSeq[`bot:${botDir}`]).toBe(4)
    const res2 = collectSessionTelemetry({ brokerRoot: root, now, homeDir: '/home/alice' })
    expect(res2.scannedDigests).toHaveLength(0)
  })

  it('HostIdleCompressor 空闲窗口自动触发 onIdleReview 并落盘 watermark.json', async () => {
    const root = makeTempRoot()
    const botDir = 'bot_idle-99887766'
    const agentDir = join(root, 'state', 'bots', botDir, 'agent', 'device-self')
    writeJsonl(join(agentDir, 'transcript.jsonl'), [
      { seq: 1, kind: 'error', message: 'bot crash', at: '2026-12-11T08:00:00.000Z' },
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
      expect(wm.hostTranscriptSeq[`bot:${botDir}`]).toBe(1)
    } finally {
      manager.stop()
    }
  })

  it('persistSessionReviewSuggestions 经 ProposalStore.createOrAccumulate 去重落盘且最多 Top 3/周期', () => {
    const root = makeTempRoot()
    const proposals = new ProposalStore(root)
    const entries: HostAgentTranscriptEntry[] = [
      { seq: 1, kind: 'user', text: '记住以后所有变更都要跑 pnpm verify', at: '2026-12-11T08:00:00.000Z' },
      { seq: 2, kind: 'user', text: '永远不要在生产节点直接 pkill -f', at: '2026-12-11T08:01:00.000Z' },
      { seq: 3, kind: 'user', text: '帮我检查一下 https 证书到期时间', at: '2026-12-11T08:02:00.000Z' },
      { seq: 4, kind: 'user', text: '再检查一次 tls 证书是否需要续签', at: '2026-12-11T08:03:00.000Z' },
      { seq: 5, kind: 'user', text: '帮我看看磁盘空间 df -h', at: '2026-12-11T08:04:00.000Z' },
      { seq: 6, kind: 'user', text: '再检查一下 docker 容器磁盘占用', at: '2026-12-11T08:05:00.000Z' },
    ]
    const review = reviewSessionTranscript({
      botId: 'bot:ops',
      hostDeviceId: 'dev-1',
      entries,
      currentMemory: '',
    })
    expect(review.suggestions.length).toBeGreaterThanOrEqual(4)

    const first = persistSessionReviewSuggestions(
      proposals,
      { id: 'bot:ops', name: 'Ops Bot' },
      review,
      now.toISOString(),
      3,
    )
    expect(first).toHaveLength(3)
    expect(proposals.list(DEVICE_HOST_ID)).toHaveLength(3)

    // 重复写入同指纹不重复建卡，原地累加 occurrenceCount
    const second = persistSessionReviewSuggestions(
      proposals,
      { id: 'bot:ops', name: 'Ops Bot' },
      review,
      '2026-12-11T11:00:00.000Z',
      3,
    )
    expect(second).toHaveLength(3)
    expect(proposals.list(DEVICE_HOST_ID)).toHaveLength(3)
    expect(proposals.list(DEVICE_HOST_ID).every(p => p.occurrenceCount === 2)).toBe(true)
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
})
