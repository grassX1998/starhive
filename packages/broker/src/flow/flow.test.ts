import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  STARHIVE_BOT_ID,
  createGenesisStarhiveBot,
  type BotDefinition,
  type CronJob,
} from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { BotManager } from '../bot/manager.js'
import type { WorkspaceBotRegistryService } from '../bot/registry.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import {
  AttentionGateEvaluator,
  ScenarioFlowEngine,
  ScenarioFlowStore,
  executeBotFlowTool,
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
      gate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: false,
      hasFindings: false,
      severity: 'low',
      nowMs: 1_000_000,
    })
    expect(silent.outcome).toBe('silent')
    expect(silent.shouldNotify).toBe(false)

    const firstAlert = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasFindings: false,
      severity: 'high',
      fingerprint: 'cert-expiring-jp',
      nowMs: 1_000_000,
    })
    expect(firstAlert.outcome).toBe('notify')
    expect(firstAlert.shouldNotify).toBe(true)

    const suppressed = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasFindings: false,
      severity: 'high',
      fingerprint: 'cert-expiring-jp',
      nowMs: 1_000_000 + 10 * 60_000,
    })
    expect(suppressed.outcome).toBe('suppressed_cooldown')
    expect(suppressed.shouldNotify).toBe(false)

    const afterCooldown = gate.evaluate({
      flowId: 'f1',
      botId: 'bot:scn_ops',
      gate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'medium', dedupeCooldownMinutes: 60 },
      failed: false,
      anomalyDetected: true,
      hasFindings: false,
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
      hasFindings: false,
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
      hasFindings: false,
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
      action: { mode: 'plan', engine: 'claude', promptTemplate: '检查潜在 bug' },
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

    const hostBotId = STARHIVE_BOT_ID
    const flows = store.listFlows(hostBotId)
    expect(flows).toHaveLength(1)
    expect(flows[0]!.name).toBe('每晚代码巡检')
    expect(flows[0]!.createdBy).toBe('cron_migration')
    expect(flows[0]!.steps[0]!.kind).toBe('dispatch_task')

    // 第二次迁移幂等，不产生重复条目
    const second = await store.migrateLegacyCronJobs('dev-root')
    expect(second.migratedCount).toBe(0)
    expect(store.listFlows(hostBotId)).toHaveLength(1)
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
      hostDeviceId: 'hk-gw',
      attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
      createdAt: 1000,
      updatedAt: 1000,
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
          target: 'all_devices',
          command: 'echo ok',
        },
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: 'all_devices',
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
        notifyWhen: 'on_anomaly_or_finding',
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

describe('ScenarioFlowEngine schedule cache', () => {
  it('invalidates nextRunCache immediately when flow schedule changes and prunes deleted flows', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const bot = createGenesisStarhiveBot('dev-1')
    let nowMs = Date.parse('2026-06-01T10:00:00.000Z')
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [bot],
      getBot: id => (id === bot.id ? bot : undefined),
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

  it('bot.rpc flow.runNow honors wait: true synchronously, defaults to async, downgrades awaitCompletion flows, and validates wait type', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const remoteBot: BotDefinition = {
      id: 'bot:scn_remote_flow',
      kind: 'scenario',
      name: 'Remote Flow Bot',
      description: '远端 Flow 测试 Bot',
      personaPrompt: '',
      hostDeviceId: 'dev-remote',
      attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
      pinned: false,
      createdAt: 1,
      updatedAt: 1,
    }
    let releaseTask!: (res: { finalAssistantText: string; timedOut: boolean; aborted: boolean }) => void
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-remote',
      store,
      listHostedBots: () => [remoteBot],
      getBot: id => (id === remoteBot.id ? remoteBot : undefined),
      listKnownDeviceIds: () => ['dev-remote'],
      listDeviceProjects: () => ['/srv/app'],
      dispatchTask: async () => ({ chatId: 'chat-flow-1' }),
      waitForTaskCompletion: () =>
        new Promise(resolve => {
          releaseTask = resolve
        }),
      synthesize: async () => ({
        summary: '巡检完成',
        anomalyDetected: false,
        severity: 'low',
        fingerprint: 'fp-ok',
      }),
    })

    const quickFlow = await store.upsertFlow(remoteBot.id, {
      name: '快速汇总',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      steps: [{ id: 's1', kind: 'bot_synthesize', promptTemplate: 'check', outputSchema: 'report' }],
      attentionGate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'high', dedupeCooldownMinutes: 0 },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
      createdBy: 'user',
    })
    const longFlow = await store.upsertFlow(remoteBot.id, {
      name: '长耗时任务',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 4 * * *' },
      steps: [
        {
          id: 't1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-remote' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: 'inspect',
          awaitCompletion: true,
        },
      ],
      attentionGate: { notifyWhen: 'on_anomaly_or_finding', minSeverity: 'high', dedupeCooldownMinutes: 0 },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
      createdBy: 'user',
    })

    const fakeRegistry = {
      getBot: (id: string) => (id === remoteBot.id ? remoteBot : undefined),
      listBots: () => [remoteBot],
    } as unknown as WorkspaceBotRegistryService
    const botManager = new BotManager({
      brokerRoot: root,
      selfDeviceId: 'dev-remote',
      hostname: 'remote-box',
      registry: fakeRegistry,
      getLocalTaskBridge: () => null,
      getPeerPool: () => null,
      flowStore: store,
      flowEngine: engine,
    })

    // 1. wait: true on quick flow waits synchronously and returns terminal run
    const syncRes = (await botManager.dispatchBotRpc(remoteBot.id, 'flow.runNow', {
      flowId: quickFlow.id,
      wait: true,
    })) as { async: boolean; accepted: boolean; run: { status: string } }
    expect(syncRes.async).toBe(false)
    expect(syncRes.accepted).toBe(true)
    expect(syncRes.run.status).toBe('silent')

    // 2. Remote executeBotFlowTool('run_flow_now', { wait: true }) forwards wait: true and gets sync result
    const genesisBot = createGenesisStarhiveBot('dev-root')
    const toolRes = (await executeBotFlowTool(
      {
        botId: genesisBot.id,
        botKind: 'starhive',
        isTrustedNode: true,
        store,
        engine,
        selfDeviceId: 'dev-root',
        listAllBots: () => [genesisBot, remoteBot],
        dispatchRemoteFlowRpc: (targetBot, action, payload) =>
          botManager.dispatchBotRpc(targetBot.id, action, payload),
        isEventTurn: false,
      },
      'run_flow_now',
      { targetBotId: remoteBot.id, flowId: quickFlow.id, wait: true },
    )) as { ok: boolean; async: boolean; botId: string; run: { status: string } }
    expect(toolRes.ok).toBe(true)
    expect(toolRes.async).toBe(false)
    expect(toolRes.botId).toBe(remoteBot.id)
    expect(toolRes.run.status).toBe('silent')

    // 3. Default (no wait) returns immediately in async running state
    const asyncRes = (await botManager.dispatchBotRpc(remoteBot.id, 'flow.runNow', {
      flowId: longFlow.id,
    })) as { async: boolean; accepted: boolean; waitDowngraded?: boolean; run: { status: string } }
    expect(asyncRes.async).toBe(true)
    expect(asyncRes.accepted).toBe(true)
    expect(asyncRes.waitDowngraded).toBeUndefined()
    expect(asyncRes.run.status).toBe('running')
    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'), { timeout: 1_000 })
    releaseTask({ finalAssistantText: 'done', timedOut: false, aborted: false })
    await vi.waitFor(
      () => expect(store.listRecentRuns(remoteBot.id, 5, longFlow.id)[0]?.status).not.toBe('running'),
      { timeout: 1_000 },
    )

    // 4. wait: true on awaitCompletion=true flow downgrades safely to async with waitDowngraded: true
    releaseTask = undefined as unknown as typeof releaseTask
    const downgradedRes = (await botManager.dispatchBotRpc(remoteBot.id, 'flow.runNow', {
      flowId: longFlow.id,
      wait: true,
    })) as { async: boolean; accepted: boolean; waitDowngraded?: boolean; run: { status: string } }
    expect(downgradedRes.async).toBe(true)
    expect(downgradedRes.accepted).toBe(true)
    expect(downgradedRes.waitDowngraded).toBe(true)
    expect(downgradedRes.run.status).toBe('running')
    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'), { timeout: 1_000 })
    releaseTask({ finalAssistantText: 'done 2', timedOut: false, aborted: false })

    // 5. Invalid wait type or unknown flow fails cleanly
    await expect(
      botManager.dispatchBotRpc(remoteBot.id, 'flow.runNow', { flowId: quickFlow.id, wait: 'yes' }),
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' })
    await expect(
      botManager.dispatchBotRpc(remoteBot.id, 'flow.runNow', { flowId: 'missing-flow', wait: true }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
    engine.stop()
  })
})
