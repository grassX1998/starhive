import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BotDefinition, BotTagsRecord, ScenarioFlowUpsertInput } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { buildFlowControlTools } from '../hostAgent/toolsFlow.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { executeBotFlowTool, type BotFlowToolName } from './botFlowTools.js'
import { ScenarioFlowEngine } from './engine.js'
import { ScenarioFlowStore } from './store.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-flow-engine-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

const TEST_BOT: BotDefinition = {
  id: 'bot:scn_sched',
  kind: 'scenario',
  name: 'Schedule Ops',
  description: '调度契约测试',
  personaPrompt: '',
  scope: { mode: 'scoped', deviceIds: ['dev-1'] },
  hostDeviceId: 'dev-1',
  attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
  createdAt: 1_000,
  updatedAt: 1_000,
}

const TEST_TAGS: BotTagsRecord = {
  version: 1,
  deviceTags: { 'dev-1': ['role:ops'] },
  projectTags: {},
}

function makeScheduleFlowInput(
  expr: string,
  overrides: Partial<ScenarioFlowUpsertInput> = {},
): ScenarioFlowUpsertInput {
  return {
    name: '定时巡检',
    enabled: true,
    trigger: { kind: 'schedule', expr, timezone: 'UTC' },
    steps: [
      {
        id: 'task1',
        kind: 'dispatch_task',
        target: { deviceId: 'dev-1' },
        mode: 'readonly_scout',
        engine: 'claude',
        promptTemplate: 'check status',
      },
    ],
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
    ...overrides,
  }
}

function createEngineFixture(startIso = '2026-01-01T00:00:00.000Z') {
  const root = makeTempRoot()
  let nowMs = Date.parse(startIso)
  const store = new ScenarioFlowStore({
    brokerRoot: root,
    getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    now: () => nowMs,
  })
  const dispatchTask = vi.fn(async () => ({ chatId: `chat_${nowMs}` }))
  const engine = new ScenarioFlowEngine({
    selfDeviceId: 'dev-1',
    store,
    listHostedBots: () => [TEST_BOT],
    getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
    getTags: () => TEST_TAGS,
    listKnownDeviceIds: () => ['dev-1'],
    listDeviceProjects: () => ['/srv/app'],
    dispatchTask,
    now: () => nowMs,
  })

  return {
    store,
    engine,
    dispatchTask,
    setNow: (iso: string) => {
      nowMs = Date.parse(iso)
    },
  }
}

describe('ScenarioFlowEngine schedule hot-reload, cleanup & concurrency', () => {
  it('recomputes nextDue immediately when schedule expression is hot-updated', async () => {
    const { store, engine, dispatchTask, setNow } = createEngineFixture('2026-01-01T00:00:00.000Z')
    const flow = await store.upsertFlow(TEST_BOT.id, makeScheduleFlowInput('0 3 * * *'))

    // 首次 tick 缓存 03:00:00Z，当前 00:00:00Z 不触发
    expect(await engine.tickSchedule()).toBe(0)
    expect(dispatchTask).not.toHaveBeenCalled()

    // 00:01:00Z 热更新为每 5 分钟执行一次
    setNow('2026-01-01T00:01:00.000Z')
    await store.upsertFlow(TEST_BOT.id, makeScheduleFlowInput('*/5 * * * *', { id: flow.id }))

    // 更新后立即重算下一次为 00:05:00Z，不误触发
    expect(await engine.tickSchedule()).toBe(0)

    // 推进至 00:05:00Z，按新表达式立刻触发（无需等到旧缓存 03:00:00Z）
    setNow('2026-01-01T00:05:00.000Z')
    expect(await engine.tickSchedule()).toBe(1)
    await vi.waitFor(() => expect(dispatchTask).toHaveBeenCalledTimes(1))
  })

  it('prunes cached schedule entry on delete and toggle off without reviving stale due time', async () => {
    const { store, engine, dispatchTask, setNow } = createEngineFixture('2026-01-01T00:00:00.000Z')
    const flow = await store.upsertFlow(TEST_BOT.id, makeScheduleFlowInput('* * * * *'))

    // 00:00:00Z 触发并缓存 00:01:00Z
    expect(await engine.tickSchedule()).toBe(1)
    await vi.waitFor(() => expect(dispatchTask).toHaveBeenCalledTimes(1))

    // 删除后 00:01:00Z 不再触发，且旧缓存被清理
    expect(await store.deleteFlow(TEST_BOT.id, flow.id)).toBe(true)
    setNow('2026-01-01T00:01:00.000Z')
    expect(await engine.tickSchedule()).toBe(0)

    // 同 ID 重建为 06:00:00Z 调度，不应沿用旧的 00:01:00Z 缓存立刻误触发
    await store.upsertFlow(TEST_BOT.id, makeScheduleFlowInput('0 6 * * *', { id: flow.id }))
    setNow('2026-01-01T00:02:00.000Z')
    expect(await engine.tickSchedule()).toBe(0)

    // 禁用后同样清理缓存
    await store.toggleFlow(TEST_BOT.id, flow.id, false)
    setNow('2026-01-01T06:00:00.000Z')
    expect(await engine.tickSchedule()).toBe(0)
    expect(dispatchTask).toHaveBeenCalledTimes(1)
  })

  it('deduplicates concurrent tickSchedule calls and persists skipped runs under maxConcurrent lock', async () => {
    const { store, engine, dispatchTask, setNow } = createEngineFixture('2026-01-01T00:05:00.000Z')
    const flow = await store.upsertFlow(TEST_BOT.id, makeScheduleFlowInput('*/5 * * * *'))

    let releaseFirstRun!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirstRun = resolve
    })
    dispatchTask.mockImplementationOnce(async () => {
      await firstGate
      return { chatId: 'chat_first' }
    })

    // 同一时间点并发两次 tickSchedule，只应触发 1 次
    const [t1, t2] = await Promise.all([engine.tickSchedule(), engine.tickSchedule()])
    expect(t1 + t2).toBe(1)
    await vi.waitFor(() => expect(dispatchTask).toHaveBeenCalledTimes(1))

    // 第一次仍占锁时，下一周期 00:10:00Z 到达：触发进入 executeFlow 但被 maxConcurrent=1 跳过并落盘
    setNow('2026-01-01T00:10:00.000Z')
    expect(await engine.tickSchedule()).toBe(1)
    await vi.waitFor(() => {
      const runs = store.listRecentRuns(TEST_BOT.id, 10, flow.id)
      expect(runs.some(r => r.status === 'skipped')).toBe(true)
    })

    // 释放第一次执行后，正常落盘统计并释放锁
    releaseFirstRun()
    await vi.waitFor(() => {
      const runs = store.listRecentRuns(TEST_BOT.id, 10, flow.id)
      expect(runs).toHaveLength(2)
      expect(runs.map(r => r.status).sort()).toEqual(['silent', 'skipped'])
    })
    expect(store.getFlow(TEST_BOT.id, flow.id)?.silentCount).toBe(1)

    // 锁释放后，下一周期 00:15:00Z 正常执行
    setNow('2026-01-01T00:15:00.000Z')
    expect(await engine.tickSchedule()).toBe(1)
    await vi.waitFor(() => expect(dispatchTask).toHaveBeenCalledTimes(2))
  })
})

describe('Unified Flow preflight, awaitCompletion -> Proposal, approvalPolicy & tools', () => {
  it('enforces requireGitChangesSinceLastRun 0-Token skip and allows manual override', async () => {
    const root = makeTempRoot()
    const repoDir = join(root, 'repo')
    mkdirSync(repoDir, { recursive: true })
    let headSha = 'sha_v1'
    const onFlowsChanged = vi.fn()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      onFlowsChanged,
    })
    const dispatchTask = vi.fn(async () => ({ chatId: 'chat_1' }))
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
      getTags: () => TEST_TAGS,
      listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => [repoDir],
      dispatchTask,
      resolveGitBaseline: async () => ({ headSha, baselineRef: 'origin/main' }),
    })

    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: 'Git 变更巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      preflight: { target: { deviceId: 'dev-1' }, requireGitChangesSinceLastRun: true },
      steps: [
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: repoDir },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: 'inspect changes',
        },
      ],
    })
    expect(onFlowsChanged).toHaveBeenCalledTimes(1)

    // 首次运行：无 lastHeadSha，放行并记录 sha_v1
    const r1 = await engine.executeFlow(TEST_BOT.id, flow.id, 'schedule')
    expect(r1.status).not.toBe('skipped')
    expect(dispatchTask).toHaveBeenCalledTimes(1)
    expect(store.getFlow(TEST_BOT.id, flow.id)?.lastHeadSha).toBe('sha_v1')

    // 第二次运行：SHA 未变化 → 0-Token 跳过
    const r2 = await engine.executeFlow(TEST_BOT.id, flow.id, 'schedule')
    expect(r2.status).toBe('skipped')
    expect(dispatchTask).toHaveBeenCalledTimes(1)

    // manual 触发强制放行
    const r3 = await engine.runFlowNow(TEST_BOT.id, flow.id)
    expect(r3.status).not.toBe('skipped')
    expect(dispatchTask).toHaveBeenCalledTimes(2)

    // 提交新 SHA → 正常放行并更新基线
    headSha = 'sha_v2'
    const r4 = await engine.executeFlow(TEST_BOT.id, flow.id, 'schedule')
    expect(r4.status).not.toBe('skipped')
    expect(store.getFlow(TEST_BOT.id, flow.id)?.lastHeadSha).toBe('sha_v2')
  })

  it('extracts proposals on awaitCompletion and enforces approvalPolicy (manual / auto_if_trusted / taint downgrade / daily quota)', async () => {
    const root = makeTempRoot()
    let nowMs = Date.parse('2026-06-01T10:00:00.000Z')
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      now: () => nowMs,
    })

    const proposalText = [
      '发现一个高优先级缺陷：',
      '```json-proposals',
      JSON.stringify([
        {
          title: '修复空指针',
          category: 'bug',
          severity: 'high',
          fingerprint: 'bug:npe:src/a.ts',
          summary: '空指针崩溃',
          context: 'src/a.ts:10',
          proposedPlan: '判空处理',
          affectedFiles: ['src/a.ts'],
        },
        {
          title: '补充边界单测',
          category: 'test',
          severity: 'medium',
          fingerprint: 'test:edge:src/a.ts',
          summary: '缺少边界测试',
          context: 'src/a.test.ts',
          proposedPlan: '补单测',
          affectedFiles: ['src/a.test.ts'],
        },
      ]),
      '```',
    ].join('\n')

    let propSeq = 0
    const onProposals = vi.fn(async ({ proposals }) =>
      proposals.map(() => ({ proposalId: `prop_${++propSeq}` })),
    )
    const autoApproveProposal = vi.fn(async () => ({ taskChatId: 'worktree_chat_1' }))

    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
      getTags: () => TEST_TAGS,
      listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/app'],
      dispatchTask: async () => ({ chatId: 'scout_chat_1' }),
      waitForTaskCompletion: async () => ({
        finalAssistantText: proposalText,
        timedOut: false,
        aborted: false,
      }),
      onProposals,
      autoApproveProposal,
      now: () => nowMs,
    })

    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: '自动分诊',
      enabled: true,
      trigger: { kind: 'event', on: 'ci_failed' },
      inputGuard: { minAuthorTier: 'any_with_taint', allowAutoWriteOnUntrusted: false },
      approvalPolicy: {
        mode: 'auto_if_trusted',
        maxAutoDispatchesPerDay: 1,
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
        publicWriteMode: 'draft_for_approval',
      },
      steps: [
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/app' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: 'triage',
          awaitCompletion: true,
          autoRecycleWorktree: true,
        },
      ],
    })

    // 1. 外部不可信来源（T2 + taintSources）：生成 pending 提案，但确定性降级人工审批，绝不自动派发
    const taintedRun = await engine.executeFlow(TEST_BOT.id, flow.id, 'github_issue', {
      trustTier: 'T2',
      taintSources: ['issue:#99:@stranger'],
    })
    expect(onProposals).toHaveBeenCalledTimes(1)
    expect(taintedRun.proposalIds).toEqual(['prop_1', 'prop_2'])
    expect(autoApproveProposal).not.toHaveBeenCalled()
    expect(taintedRun.downgradedReason).toContain('Taint')

    // 2. T0 受信任来源：受 maxAutoDispatchesPerDay=1 限制，仅自动批准第 1 条，第 2 条降级人工审批
    const trustedRun = await engine.executeFlow(TEST_BOT.id, flow.id, 'github_issue', {
      trustTier: 'T0',
    })
    expect(autoApproveProposal).toHaveBeenCalledTimes(1)
    expect(trustedRun.autoDispatchedProposalIds).toEqual(['prop_3'])
    expect(trustedRun.downgradedReason).toContain('每日自动派发上限')

    // 3. report_only 模式：不写入 ProposalStore
    const reportFlow = await store.upsertFlow(TEST_BOT.id, {
      name: '只读报告',
      enabled: true,
      trigger: { kind: 'event', on: 'manual' },
      approvalPolicy: { mode: 'report_only' },
      steps: flow.steps,
    })
    const reportRun = await engine.runFlowNow(TEST_BOT.id, reportFlow.id)
    expect(reportRun.proposalIds).toBeUndefined()
    expect(onProposals).toHaveBeenCalledTimes(2)
  })

  it('supports unified botFlowTools (get/list/runs/toggle/delete) and blocks all writes on event turns', async () => {
    const { store, engine } = createEngineFixture('2026-06-01T00:00:00.000Z')
    const saved = (await executeBotFlowTool(
      { botId: TEST_BOT.id, store, engine, isEventTurn: false },
      'upsert_flow',
      makeScheduleFlowInput('0 3 * * *') as unknown as Record<string, unknown>,
    )) as { ok: boolean; flow: { id: string } }
    expect(saved.ok).toBe(true)

    const fetched = (await executeBotFlowTool(
      { botId: TEST_BOT.id, store, engine, isEventTurn: true },
      'get_flow',
      { flowId: saved.flow.id },
    )) as { ok: boolean; flow: { id: string } }
    expect(fetched.ok).toBe(true)
    expect(fetched.flow.id).toBe(saved.flow.id)

    for (const writeTool of ['upsert_flow', 'toggle_flow', 'delete_flow', 'run_flow_now'] as const) {
      const blocked = (await executeBotFlowTool(
        { botId: TEST_BOT.id, store, engine, isEventTurn: true },
        writeTool,
        { flowId: saved.flow.id, enabled: false },
      )) as { ok: boolean; blockedByOriginGate?: boolean }
      expect(blocked.ok).toBe(false)
      expect(blocked.blockedByOriginGate).toBe(true)
    }

    const toggled = (await executeBotFlowTool(
      { botId: TEST_BOT.id, store, engine, isEventTurn: false },
      'toggle_flow',
      { flowId: saved.flow.id, enabled: false },
    )) as { ok: boolean; flow: { enabled: boolean } }
    expect(toggled.ok).toBe(true)
    expect(toggled.flow.enabled).toBe(false)

    const runs = (await executeBotFlowTool(
      { botId: TEST_BOT.id, store, engine, isEventTurn: true },
      'list_flow_runs',
      { flowId: saved.flow.id, limit: 10 },
    )) as { runs: unknown[] }
    expect(Array.isArray(runs.runs)).toBe(true)

    const deleted = (await executeBotFlowTool(
      { botId: TEST_BOT.id, store, engine, isEventTurn: false },
      'delete_flow',
      { flowId: saved.flow.id },
    )) as { ok: boolean; deleted: boolean }
    expect(deleted.ok).toBe(true)
    expect(deleted.deleted).toBe(true)
  })

  it('startFlowNow returns immediately, enforces concurrency lock, deduplicates running->terminal runs, and forces notify through AttentionGate', async () => {
    const root = makeTempRoot()
    const nowMs = Date.parse('2026-06-01T23:30:00.000Z') // 命中 23:00-08:00 静默期
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      now: () => nowMs,
    })
    const quietBot: BotDefinition = {
      ...TEST_BOT,
      attentionPolicy: {
        quietHours: { start: '23:00', end: '08:00', timezone: 'UTC' },
        notifyMinSeverity: 'high',
        autoHandleRoutine: true,
      },
    }

    let releaseTask!: (res: { finalAssistantText: string; timedOut: boolean; aborted: boolean }) => void
    const onNotify = vi.fn()
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [quietBot],
      getBot: id => (id === quietBot.id ? quietBot : undefined),
      getTags: () => TEST_TAGS,
      listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/app'],
      dispatchTask: async () => ({ chatId: 'scout_async_1' }),
      waitForTaskCompletion: () =>
        new Promise(resolve => {
          releaseTask = resolve
        }),
      onNotify,
      now: () => nowMs,
    })

    const flow = await store.upsertFlow(quietBot.id, {
      name: '长耗时代码巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 3 * * *' },
      steps: [
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/app' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: 'inspect',
          awaitCompletion: true,
        },
      ],
      attentionGate: {
        notifyWhen: 'on_anomaly_or_proposal',
        minSeverity: 'high',
        dedupeCooldownMinutes: 60,
        recordDigestOnSilent: true,
      },
      guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 900_000 },
    })

    // 1. 不存在的 bot/flow 快速失败
    expect(() => engine.startFlowNow('missing-bot', flow.id)).toThrow('bot not found')
    expect(() => engine.startFlowNow(quietBot.id, 'missing-flow')).toThrow('flow not found')

    // 2. 异步启动立即返回 running，不阻塞等待子任务
    const started = engine.startFlowNow(quietBot.id, flow.id, { forceNotify: true })
    expect(started.accepted).toBe(true)
    expect(started.run.status).toBe('running')
    expect(started.willNotifyOnComplete).toBe(true)
    expect(store.listRecentRuns(quietBot.id, 10, flow.id)[0]?.status).toBe('running')

    // 3. 并发冲突快速返回 skipped
    const conflict = engine.startFlowNow(quietBot.id, flow.id)
    expect(conflict.accepted).toBe(false)
    expect(conflict.run.status).toBe('skipped')

    // 4. 后台完成后释放锁、强制穿透 AttentionGate 通知、且 listRecentRuns 同 runId 去重
    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'), { timeout: 1000 })
    releaseTask({ finalAssistantText: '全部正常，无异常发现', timedOut: false, aborted: false })
    const finished = await started.completion!
    expect(finished.status).toBe('notified')
    expect(finished.attentionOutcome).toBe('notify')
    expect(onNotify).toHaveBeenCalledTimes(1)
    const runsForFirst = store
      .listRecentRuns(quietBot.id, 10, flow.id)
      .filter(r => r.runId === started.run.runId)
    expect(runsForFirst).toHaveLength(1)
    expect(runsForFirst[0]?.status).toBe('notified')

    // 5. 锁已释放，再次触发可正常启动；run_flow_now 对 awaitCompletion=true 强制降级异步
    releaseTask = undefined as unknown as typeof releaseTask
    const toolRes = (await executeBotFlowTool(
      { botId: quietBot.id, store, engine, isEventTurn: false },
      'run_flow_now',
      { flowId: flow.id, wait: true },
    )) as {
      ok: boolean
      accepted: boolean
      async: boolean
      waitDowngraded?: boolean
      status: string
      message: string
    }
    expect(toolRes.ok).toBe(true)
    expect(toolRes.accepted).toBe(true)
    expect(toolRes.async).toBe(true)
    expect(toolRes.waitDowngraded).toBe(true)
    expect(toolRes.status).toBe('running')
    expect(toolRes.message).toContain('禁止轮询')

    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'), { timeout: 1000 })
    releaseTask({ finalAssistantText: '第二次巡检完成', timedOut: false, aborted: false })
    engine.stop()
  })

  it('registers run_flow_now in HostAgent tools without blocking user turns and wakes Bot on async completion', async () => {
    const root = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    let releaseTask!: (res: { finalAssistantText: string; timedOut: boolean; aborted: boolean }) => void
    let hostAgentRef: HostAgentManager | null = null

    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
      getTags: () => TEST_TAGS,
      listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/app'],
      dispatchTask: async () => ({ chatId: 'scout_wake_1' }),
      waitForTaskCompletion: () =>
        new Promise(resolve => {
          releaseTask = resolve
        }),
      onNotify: ({ flow, run }) => {
        hostAgentRef?.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: 'cron.reported',
          summary: `[手动触发] ${run.summary ?? flow.name}`,
          dedupeKey: `flow:${flow.id}:${run.runId}`,
          at: run.finishedAt ?? new Date().toISOString(),
        })
      },
    })

    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: '异步唤醒巡检',
      enabled: true,
      trigger: { kind: 'event', on: 'manual' },
      steps: [
        {
          id: 'scout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/app' },
          mode: 'readonly_scout',
          engine: 'claude',
          promptTemplate: 'check',
          awaitCompletion: true,
        },
      ],
    })

    const flowTools = buildFlowControlTools({
      executeBotFlowTool: (toolName: BotFlowToolName, args: Record<string, unknown>, isEventTurn: boolean) =>
        executeBotFlowTool({ botId: TEST_BOT.id, store, engine, isEventTurn }, toolName, args),
    } as never)
    const runFlowTool = flowTools.find(t => t.name === 'run_flow_now')
    expect(runFlowTool?.allowInEventTurn).toBe(false)
    expect(runFlowTool?.description).toContain('禁止轮询')

    let turnCount = 0
    const seenPayloads: string[] = []
    const hostAgent = new HostAgentManager({
      brokerRoot: root,
      getChat: () => null,
      listManagedProjects: () => ['/srv/app'],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({
        ok: true,
        route: {
          providerId: 'mock',
          providerName: 'mock',
          model: 'mock-model',
          protocol: 'anthropic-messages',
          endpointUrl: 'http://127.0.0.1:9/v1/messages',
          apiKey: 'test',
        },
      }),
      publishEvent: () => true,
      eventCoalesceWindowMs: 20,
      executeBotFlowTool: (toolName, args, isEventTurn) =>
        executeBotFlowTool({ botId: TEST_BOT.id, store, engine, isEventTurn }, toolName, args),
      streamImpl: async (_route, req) => {
        turnCount += 1
        const lastMsg = req.messages[req.messages.length - 1]
        const lastText =
          lastMsg !== undefined && 'text' in lastMsg && typeof lastMsg.text === 'string'
            ? lastMsg.text
            : JSON.stringify(lastMsg ?? '')
        seenPayloads.push(lastText)
        if (turnCount === 1) {
          return {
            text: '',
            toolCalls: [
              {
                callId: 'tc-1',
                name: 'run_flow_now',
                input: { flowId: flow.id },
                rawInputJson: JSON.stringify({ flowId: flow.id }),
              },
            ],
            stopReason: 'tool_use',
            usage: { inputTokens: 10, outputTokens: 10 },
          }
        }
        if (turnCount === 2) {
          return {
            text: '已在后台启动巡检，完成后会自动汇报。',
            toolCalls: [],
            stopReason: 'end_turn',
            usage: { inputTokens: 10, outputTokens: 10 },
          }
        }
        return {
          text: turnCount === 3 ? '收到你的插话消息！' : '巡检已完成，结果正常。',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: { inputTokens: 10, outputTokens: 10 },
        }
      },
    })
    hostAgentRef = hostAgent

    // 1. 用户触发巡检 → 首轮立刻完成不阻塞
    await hostAgent.sendUserMessage(DEVICE_HOST_SCOPE, '触发巡检')
    await vi.waitFor(() => expect(turnCount).toBe(2), { timeout: 2000 })
    // 2. 后台任务仍在挂起期间，用户插话立刻被消费
    await hostAgent.sendUserMessage(DEVICE_HOST_SCOPE, '顺便问下别的事')
    await vi.waitFor(() => expect(turnCount).toBe(3), { timeout: 2000 })

    // 3. 后台 Flow 完成 → 自动通过 HostEventBus 唤醒 Bot 汇报
    await vi.waitFor(() => expect(releaseTask).toBeTypeOf('function'), { timeout: 1000 })
    releaseTask({ finalAssistantText: '巡检无异常', timedOut: false, aborted: false })
    await vi.waitFor(() => expect(turnCount).toBe(4), { timeout: 2000 })
    expect(seenPayloads[3]).toContain('[手动触发]')

    hostAgent.stop()
    engine.stop()
  })
})
