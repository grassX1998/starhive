import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  createBuiltinHostBot,
  hostBotIdForDevice,
  type BotDefinition,
  type BotTagsRecord,
  type CronJob,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import {
  AttentionGateEvaluator,
  ScenarioFlowEngine,
  ScenarioFlowStore,
  executeBotFlowTool,
  reviewSessionTranscript,
} from './index.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-flow-test-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('AttentionGateEvaluator', () => {
  it('suppresses normal patrol (zero disturbance) and dedupes repeated anomalies within cooldown', () => {
    const gate = new AttentionGateEvaluator()

    const silent = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_proposal', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: false,
      hasProposals: false,
      severity: 'low',
      nowMs: 1_000_000,
    })
    expect(silent.outcome).toBe('silent')
    expect(silent.shouldNotify).toBe(false)

    const firstAlert = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_proposal', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasProposals: false,
      severity: 'high',
      fingerprint: 'cert-expiring-jp',
      nowMs: 1_000_000,
    })
    expect(firstAlert.outcome).toBe('notify')
    expect(firstAlert.shouldNotify).toBe(true)

    const suppressed = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_proposal', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasProposals: false,
      severity: 'high',
      fingerprint: 'cert-expiring-jp',
      nowMs: 1_000_000 + 10 * 60_000,
    })
    expect(suppressed.outcome).toBe('suppressed_cooldown')
    expect(suppressed.shouldNotify).toBe(false)

    const afterCooldown = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_proposal', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasProposals: false,
      severity: 'high',
      fingerprint: 'cert-expiring-jp',
      nowMs: 1_000_000 + 61 * 60_000,
    })
    expect(afterCooldown.outcome).toBe('notify')
    expect(afterCooldown.shouldNotify).toBe(true)
  })

  it('defers non-critical alerts during quietHours but notifies critical alerts', () => {
    const gate = new AttentionGateEvaluator()
    // 2026-01-01T02:00:00Z is inside 23:00-08:00 UTC
    const nightMs = Date.parse('2026-01-01T02:00:00Z')
    const botPolicy = {
      notifyMinSeverity: 'medium' as const,
      autoHandleRoutine: true,
      quietHours: { start: '23:00', end: '08:00', timezone: 'UTC' },
    }

    const deferred = gate.evaluate({
      flowId: 'f2',
      botId: 'bot:scn_ops',
      botPolicy,
      failed: false,
      anomalyDetected: true,
      hasProposals: false,
      severity: 'high',
      nowMs: nightMs,
    })
    expect(deferred.outcome).toBe('deferred_quiet_hours')
    expect(deferred.shouldNotify).toBe(false)

    const critical = gate.evaluate({
      flowId: 'f2',
      botId: 'bot:scn_ops',
      botPolicy,
      failed: false,
      anomalyDetected: true,
      hasProposals: false,
      severity: 'critical',
      nowMs: nightMs,
    })
    expect(critical.outcome).toBe('notify')
    expect(critical.shouldNotify).toBe(true)
  })
})

describe('ScenarioFlowStore legacy Cron migration', () => {
  it('migrates legacy state/cron/jobs.json idempotently into bot:host:<deviceId>', async () => {
    const root = makeTempRoot()
    const cronDir = join(root, 'state', 'cron')
    mkdirSync(cronDir, { recursive: true })
    const legacyJob: CronJob = {
      id: 'job_nightly',
      scope: { kind: 'project', projectPath: '/srv/app' },
      name: '每晚代码巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 2 * * *' },
      gate: { requireGitChangesSinceLastRun: true },
      action: { mode: 'proposal', engine: 'claude', promptTemplate: '检查潜在 bug' },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
      consecutiveFailures: 0,
    }
    atomicWriteJsonSync(join(cronDir, 'jobs.json'), { version: 1, jobs: [legacyJob] })

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })

    const first = await store.migrateLegacyCronJobs('dev-root')
    expect(first.migratedCount).toBe(1)
    expect(first.flowIds).toEqual(['cron_job_nightly'])

    const hostBotId = hostBotIdForDevice('dev-root')
    const flows = store.listFlows(hostBotId)
    expect(flows).toHaveLength(1)
    expect(flows[0]!.name).toBe('每晚代码巡检')
    expect(flows[0]!.createdBy).toBe('cron_migration')
    expect(flows[0]!.steps[0]!.kind).toBe('dispatch_task')

    // 第二次迁移幂等，不产生重复条目，且源 jobs.json 对应任务已自动停用防双跑
    const second = await store.migrateLegacyCronJobs('dev-root')
    expect(second.migratedCount).toBe(0)
    expect(store.listFlows(hostBotId)).toHaveLength(1)
    const afterJobs = JSON.parse(readFileSync(join(cronDir, 'jobs.json'), 'utf8')) as {
      jobs: CronJob[]
    }
    expect(afterJobs.jobs[0]!.enabled).toBe(false)
    expect(afterJobs.jobs[0]!.pausedReason).toBe('migrated_to_unified_flow')

    // 删除迁移后的 Flow 再重启迁移：受墓碑保护，绝不复活
    expect(await store.deleteFlow(hostBotId, 'cron_job_nightly')).toBe(true)
    expect(store.listFlows(hostBotId)).toHaveLength(0)
    const third = await store.migrateLegacyCronJobs('dev-root')
    expect(third.migratedCount).toBe(0)
    expect(store.listFlows(hostBotId)).toHaveLength(0)
  })

  it('skips bot-owned CronJobs and auto-disables host duplicates superseded by active Scenario Bot flows', async () => {
    const root = makeTempRoot()
    const cronDir = join(root, 'state', 'cron')
    mkdirSync(cronDir, { recursive: true })
    const jobs: CronJob[] = [
      {
        id: 'cron-dup',
        scope: { kind: 'project', projectPath: '/srv/trade' },
        name: '交易盘后复盘',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 16 * * 1-5' },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: '盘后复盘' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
      {
        id: 'cron-bot-owned',
        botId: 'bot:scn_trade',
        scope: { kind: 'project', projectPath: '/srv/trade' },
        name: '场景专属任务',
        enabled: true,
        trigger: { kind: 'schedule', expr: '0 9 * * 1-5' },
        action: { mode: 'report_only', engine: 'claude', promptTemplate: '开盘巡检' },
        guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 900_000 },
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        consecutiveFailures: 0,
      },
    ]
    atomicWriteJsonSync(join(cronDir, 'jobs.json'), jobs)

    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    await store.upsertFlow('bot:scn_trade', {
      name: '交易盘后复盘',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 16 * * 1-5' },
      steps: [
        {
          id: 's1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-root', projectPath: '/srv/trade' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: '盘后复盘',
        },
      ],
    })

    const res = await store.migrateLegacyCronJobs('dev-root', {
      otherActiveBotIds: ['bot:scn_trade'],
    })
    const hostBotId = hostBotIdForDevice('dev-root')
    // bot-owned CronJob 按归属迁入 bot:scn_trade（不混入 bot:host）；同源重复副本在 bot:host 侧自动停用
    expect(res.flowIds).toEqual(['cron_cron-dup', 'cron_cron-bot-owned'])
    expect(res.supersededFlowIds).toEqual(['cron_cron-dup'])
    expect(res.disabledLegacyJobIds).toEqual(['cron-dup', 'cron-bot-owned'])
    expect(store.listFlows('bot:scn_trade').map(f => f.id)).toContain('cron_cron-bot-owned')

    const hostFlows = store.listFlows(hostBotId)
    expect(hostFlows).toHaveLength(1)
    expect(hostFlows[0]!.id).toBe('cron_cron-dup')
    expect(hostFlows[0]!.enabled).toBe(false)
    expect(hostFlows[0]!.pausedReason).toBe('superseded_by_scenario_bot:bot:scn_trade')

    // 源 jobs.json 保持数组格式：已迁移旧记录均置为 disabled 防双跑
    const persistedJobs = JSON.parse(readFileSync(join(cronDir, 'jobs.json'), 'utf8')) as CronJob[]
    expect(persistedJobs.find(j => j.id === 'cron-dup')?.enabled).toBe(false)
    expect(persistedJobs.find(j => j.id === 'cron-bot-owned')?.enabled).toBe(false)
  })
})

describe('ScenarioFlowEngine multi-node pipeline & conversational tools', () => {
  it('runs cross-node remote_check -> parallel dispatch_task -> bot_synthesize with silent vs notify gate', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })

    const bot: BotDefinition = {
      id: 'bot:scn_proxy',
      kind: 'scenario',
      name: 'Proxy Ops',
      description: '跨机代理运维',
      personaPrompt: '',
      scope: { mode: 'scoped', deviceIds: ['hk-gw', 'jp-gw'] },
      hostDeviceId: 'hk-gw',
      attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 1000,
    }
    const tags: BotTagsRecord = {
      version: 1,
      deviceTags: { 'hk-gw': ['role:proxy'], 'jp-gw': ['role:proxy'] },
      projectTags: {},
    }

    const remoteCheckSpy = vi.fn().mockResolvedValue({
      exitCode: 0,
      stdout: 'cert ok (45d)',
      stderr: '',
      durationMs: 12,
    })
    const dispatchTaskSpy = vi.fn().mockImplementation(async input => ({
      chatId: `chat_${input.targetDeviceId}`,
    }))
    const onNotifySpy = vi.fn()
    let anomalyFlag = false

    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'hk-gw',
      store,
      listHostedBots: () => [bot],
      getBot: id => (id === bot.id ? bot : undefined),
      getTags: () => tags,
      listKnownDeviceIds: () => ['hk-gw', 'jp-gw'],
      listDeviceProjects: devId => [`/srv/${devId}/proxy`],
      dispatchTask: dispatchTaskSpy,
      runRemoteCheck: remoteCheckSpy,
      synthesize: async ({ prompt }) => ({
        summary: anomalyFlag ? `异常: ${prompt}` : `正常: ${prompt}`,
        anomalyDetected: anomalyFlag,
        severity: anomalyFlag ? 'high' : 'low',
        fingerprint: 'proxy-cert-fp',
      }),
      onNotify: onNotifySpy,
    })

    const flow = await store.upsertFlow(bot.id, {
      name: '跨机证书与配置巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      steps: [
        {
          id: 'check',
          kind: 'remote_check',
          target: { tag: 'role:proxy' },
          command: 'echo ok',
        },
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { tag: 'role:proxy' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: '核查前序输出: {{prev.check.summary}}',
          parallel: true,
        },
        {
          id: 'synth',
          kind: 'bot_synthesize',
          promptTemplate: '汇总 {{prev.scout.summary}}',
          outputSchema: 'report',
        },
      ],
      attentionGate: {
        notifyWhen: 'on_anomaly_or_proposal',
        minSeverity: 'medium',
        dedupeCooldownMinutes: 60,
        recordDigestOnSilent: true,
      },
    })

    // 1. 正常巡检 → 静默归档，不打扰用户
    const normalRun = await engine.runFlowNow(bot.id, flow.id)
    expect(normalRun.status).toBe('silent')
    expect(normalRun.attentionOutcome).toBe('silent')
    expect(remoteCheckSpy).toHaveBeenCalledTimes(1) // jp-gw 走远端，hk-gw 走本机
    expect(dispatchTaskSpy).toHaveBeenCalledTimes(2)
    expect(onNotifySpy).not.toHaveBeenCalled()
    expect(store.getFlow(bot.id, flow.id)?.silentCount).toBe(1)

    // 2. 命中异常 → 推送通知；同指纹再次运行 → 冷却期抑制防刷屏
    anomalyFlag = true
    const alertRun = await engine.runFlowNow(bot.id, flow.id)
    expect(alertRun.status).toBe('notified')
    expect(alertRun.attentionOutcome).toBe('notify')
    expect(onNotifySpy).toHaveBeenCalledTimes(1)

    const dedupedRun = await engine.runFlowNow(bot.id, flow.id)
    expect(dedupedRun.attentionOutcome).toBe('suppressed_cooldown')
    expect(onNotifySpy).toHaveBeenCalledTimes(1)

    // 3. 对话式工具：draft_flow 输出预览卡，事件轮次 upsert_flow 含 shell 命令被 Origin Gate 拦截
    const draft = (await executeBotFlowTool(
      { botId: bot.id, store, engine, isEventTurn: false },
      'draft_flow',
      {
        name: '对话草案',
        trigger: { kind: 'schedule', expr: '0 4 * * *' },
        steps: [{ id: 'c1', kind: 'remote_check', target: { deviceId: 'hk-gw' }, command: 'df -h' }],
      },
    )) as { __starhiveCard: string; requiresConfirmation: boolean }
    expect(draft.__starhiveCard).toBe('flow_draft')
    expect(draft.requiresConfirmation).toBe(true)

    const blocked = (await executeBotFlowTool(
      { botId: bot.id, store, engine, isEventTurn: true },
      'upsert_flow',
      {
        name: '后台非法写入',
        trigger: { kind: 'schedule', expr: '0 4 * * *' },
        steps: [{ id: 'c1', kind: 'remote_check', target: { deviceId: 'hk-gw' }, command: 'rm -rf /tmp/x' }],
      },
    )) as { ok: boolean; blockedByOriginGate?: boolean }
    expect(blocked.ok).toBe(false)
    expect(blocked.blockedByOriginGate).toBe(true)
  })
})

describe('SessionReviewer', () => {
  it('extracts memory_update and repeated flow_proposal suggestions from transcript', () => {
    const bot = createBuiltinHostBot('dev-1', 'dev-1')
    const entries: HostAgentTranscriptEntry[] = [
      {
        seq: 1,
        kind: 'user',
        text: '记住以后修改 caddy 配置前必须先执行 caddy validate，不要直接 reload',
        at: '2026-01-01T00:00:00Z',
      },
      {
        seq: 2,
        kind: 'user',
        text: '帮我检查一下香港节点的 TLS 证书到期时间',
        at: '2026-01-01T01:00:00Z',
      },
      {
        seq: 3,
        kind: 'user',
        text: '再查一下东京节点的 ssl 证书是不是快到期了',
        at: '2026-01-01T02:00:00Z',
      },
    ]

    const res = reviewSessionTranscript({
      botId: bot.id,
      hostDeviceId: 'dev-1',
      entries,
      currentMemory: '',
    })

    expect(res.reviewedUpToSeq).toBe(3)
    expect(res.suggestions.some(s => s.kind === 'memory_update')).toBe(true)
    const flowProp = res.suggestions.find(s => s.kind === 'flow_proposal')
    expect(flowProp).toBeDefined()
    if (flowProp?.kind === 'flow_proposal') {
      expect(flowProp.draftFlow.createdBy).toBe('session_review')
      expect(flowProp.draftFlow.attentionGate?.notifyWhen).toBe('on_anomaly_or_proposal')
    }
  })

  it('invalidates nextRunCache immediately when flow schedule changes and prunes deleted flows', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const bot = createBuiltinHostBot('dev-1', 'dev-1')
    let nowMs = Date.parse('2026-06-01T10:00:00.000Z')
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [bot],
      getBot: id => (id === bot.id ? bot : undefined),
      getTags: () => ({ version: 1, deviceTags: {}, projectTags: {} }),
      listKnownDeviceIds: () => ['dev-1'],
      dispatchTask: vi.fn().mockResolvedValue({ chatId: 'c1' }),
      now: () => nowMs,
    })

    const baseInput = {
      name: '周期巡检',
      enabled: true,
      steps: [
        {
          id: 's1',
          kind: 'bot_synthesize' as const,
          promptTemplate: 'summarize',
          outputSchema: 'report' as const,
        },
      ],
      attentionGate: { notifyWhen: 'always' as const, minSeverity: 'low' as const, dedupeCooldownMinutes: 0 },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
      createdBy: 'user' as const,
    }
    const flow = await store.upsertFlow(bot.id, {
      ...baseInput,
      trigger: { kind: 'schedule', expr: '0 0 * * *', timezone: 'UTC' },
    })

    // 首次 tick 缓存了次日 00:00，当前 10:00 不触发
    expect(await engine.tickSchedule()).toBe(0)

    // 修改周期为每分钟触发后，当次 tick 立即失效旧缓存并按 nowMs 重算为 10:06，到达 10:06 立刻触发
    nowMs = Date.parse('2026-06-01T10:05:00.000Z')
    await store.upsertFlow(bot.id, {
      ...baseInput,
      id: flow.id,
      trigger: { kind: 'schedule', expr: '* * * * *', timezone: 'UTC' },
    })
    expect(await engine.tickSchedule()).toBe(0)
    nowMs = Date.parse('2026-06-01T10:06:00.000Z')
    expect(await engine.tickSchedule()).toBe(1)

    // 删除 Flow 后 tickSchedule 清理缓存键且不再触发
    await store.deleteFlow(bot.id, flow.id)
    nowMs = Date.parse('2026-06-01T10:07:00.000Z')
    expect(await engine.tickSchedule()).toBe(0)
  })
})
