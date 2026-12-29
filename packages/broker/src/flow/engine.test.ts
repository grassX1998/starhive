import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BotDefinition, ScenarioFlowUpsertInput } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { captureFlowRunDigest } from '../telemetry/sessionDigest.js'
import { extractFindingsWithStatus } from './findingProtocol.js'
import { HostAgentManager } from '../hostAgent/manager.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import { buildFlowControlTools } from '../hostAgent/toolsFlow.js'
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
  hostDeviceId: 'dev-1',
  attentionPolicy: { notifyMinSeverity: 'medium', autoHandleRoutine: true },
  createdAt: 1_000,
  updatedAt: 1_000,
}

function makeScheduleFlowInput(
  expr: string,
  overrides: Partial<ScenarioFlowUpsertInput> = {},
): ScenarioFlowUpsertInput {
  return {
    name: '定时巡检',
    enabled: true,
    sourceTrust: 'trusted',
    trigger: { kind: 'schedule', expr, timezone: 'UTC' },
    steps: [
      {
        id: 'task1',
        kind: 'dispatch_task',
        target: { deviceId: 'dev-1' },
        mode: 'readonly_scout',
        engine: 'agy',
        promptTemplate: 'check status',
      },
    ],
    guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 60_000 },
    ...overrides,
  }
}

function createEngineFixture(
  startIso = '2026-01-01T00:00:00.000Z',
  overrides: Partial<ConstructorParameters<typeof ScenarioFlowEngine>[0]> = {},
) {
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
    listKnownDeviceIds: () => ['dev-1'],
    listDeviceProjects: () => ['/srv/app'],
    dispatchTask,
    now: () => nowMs,
    ...overrides,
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
          engine: 'agy',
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

    const findingText = [
      '发现一个高优先级缺陷：',
      '```json-findings',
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

    let planSeq = 0
    const onFindingToPlanTask = vi.fn(async () => ({ chatId: `plan_${++planSeq}`, reused: false }))
    const onAutoDispatchFinding = vi.fn(async () => ({ taskChatId: 'worktree_chat_1' }))

    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
        listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/app'],
      dispatchTask: async () => ({ chatId: 'scout_chat_1' }),
      waitForTaskCompletion: async () => ({
        finalAssistantText: findingText,
        timedOut: false,
        aborted: false,
      }),
      onFindingToPlanTask,
      onAutoDispatchFinding,
      now: () => nowMs,
    })

    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: '自动分诊',
      enabled: true,
      trigger: { kind: 'event', on: 'ci_failed' },
      inputGuard: { allowAutoWriteOnUntrusted: false },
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
          engine: 'agy',
          promptTemplate: 'triage',
          awaitCompletion: true,
          autoRecycleWorktree: true,
        },
      ],
    })

    // 1. 外部不可信来源（untrusted + taintSources）：生成只读 Plan Task，确定性降级人工审批，绝不自动派发
    const taintedRun = await engine.executeFlow(TEST_BOT.id, flow.id, 'github_issue', {
      sourceTrust: 'untrusted',
      taintSources: ['issue:#99:@stranger'],
    })
    expect(onFindingToPlanTask).toHaveBeenCalledTimes(2)
    expect(taintedRun.createdPlanTaskIds).toEqual(['plan_1', 'plan_2'])
    expect(onAutoDispatchFinding).not.toHaveBeenCalled()
    expect(taintedRun.downgradedReason).toContain('untrusted')

    // 2. trusted 受信任来源：受 maxAutoDispatchesPerDay=1 限制，仅自动派发第 1 条，第 2 条降级只读 Plan Task
    const trustedRun = await engine.executeFlow(TEST_BOT.id, flow.id, 'github_issue', {
      sourceTrust: 'trusted',
    })
    expect(onAutoDispatchFinding).toHaveBeenCalledTimes(1)
    expect(trustedRun.autoDispatchedTaskIds).toEqual(['worktree_chat_1'])
    expect(trustedRun.createdPlanTaskIds).toEqual(['plan_3'])
    expect(trustedRun.downgradedReason).toContain('每日自动派发上限')

    // 3. report_only 模式：不创建 Plan Task
    const reportFlow = await store.upsertFlow(TEST_BOT.id, {
      name: '只读报告',
      enabled: true,
      trigger: { kind: 'event', on: 'manual' },
      approvalPolicy: { mode: 'report_only' },
      steps: flow.steps,
    })
    const reportRun = await engine.runFlowNow(TEST_BOT.id, reportFlow.id)
    expect(reportRun.createdPlanTaskIds).toBeUndefined()
    expect(onFindingToPlanTask).toHaveBeenCalledTimes(3)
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
          engine: 'agy',
          promptTemplate: 'inspect',
          awaitCompletion: true,
        },
      ],
      attentionGate: {
        notifyWhen: 'on_anomaly_or_finding',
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
          engine: 'agy',
          promptTemplate: 'check',
          awaitCompletion: true,
        },
      ],
    })

    const flowTools = buildFlowControlTools({
      executeFlowTool: (toolName: BotFlowToolName, args: Record<string, unknown>, opts?: { isEventTurn?: boolean }) =>
        executeBotFlowTool(
          { botId: TEST_BOT.id, store, engine, ...(opts?.isEventTurn === true ? { isEventTurn: true } : {}) },
          toolName,
          args,
        ),
    } as never)
    const runFlowTool = flowTools.find(t => t.name === 'run_flow_now')
    expect(runFlowTool?.allowInEventTurn).toBe(false)
    expect(runFlowTool?.description).toContain('禁止轮询')

    let turnCount = 0
    const seenPayloads: string[] = []
    const hostAgent = new HostAgentManager({
      brokerRoot: root,
      botContext: {
        id: TEST_BOT.id,
        kind: 'scenario',
        name: TEST_BOT.name,
        description: TEST_BOT.description,
        personaPrompt: TEST_BOT.personaPrompt,
      },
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
      getFlowToolsContext: () => ({ botId: TEST_BOT.id, store, engine }),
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

describe('ScenarioFlowEngine shutdown abort, concurrent failures, notify resilience & metric dispatch', () => {
  it('aborts in-flight tasks on stop() and unrefs execution timeout timer', async () => {
    let observedSignal: AbortSignal | undefined
    let releaseWait!: () => void
    const waitStarted = new Promise<void>(resolve => {
      releaseWait = resolve
    })
    const { store, engine } = createEngineFixture('2026-06-01T00:00:00.000Z', {
      waitForTaskCompletion: async ({ signal }) => {
        observedSignal = signal
        releaseWait()
        await new Promise<void>(resolve => {
          if (signal.aborted) return resolve()
          signal.addEventListener('abort', () => resolve(), { once: true })
        })
        return { finalAssistantText: '', timedOut: false, aborted: true }
      },
    })

    const flow = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        name: '长耗时巡检',
        steps: [
          {
            id: 'scout',
            kind: 'dispatch_task',
            target: { deviceId: 'dev-1', projectPath: '/srv/app' },
            mode: 'readonly_scout',
            engine: 'agy',
            promptTemplate: 'long task',
            awaitCompletion: true,
          },
        ],
      }),
    )

    const origSetTimeout = globalThis.setTimeout
    let unrefCalled = false
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...args: unknown[]
    ) => {
      const handle = origSetTimeout(fn, ms, ...args)
      if (ms === 60_000) {
        const origUnref = handle.unref.bind(handle)
        handle.unref = () => {
          unrefCalled = true
          return origUnref()
        }
      }
      return handle
    }) as typeof setTimeout)

    try {
      const runPromise = engine.executeFlow(TEST_BOT.id, flow.id, 'manual')
      await waitStarted
      expect(observedSignal?.aborted).toBe(false)
      expect(unrefCalled).toBe(true)

      engine.stop()
      expect(observedSignal?.aborted).toBe(true)
      expect((await runPromise).status).toBe('failed')
    } finally {
      setTimeoutSpy.mockRestore()
    }
  })

  it('accumulates consecutiveFailures atomically across concurrent failures and trips circuit breaker', async () => {
    const { store, engine, dispatchTask } = createEngineFixture('2026-06-01T00:00:00.000Z')
    const flow = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        guardrails: { maxConcurrent: 2, maxConsecutiveFailures: 2, timeoutMs: 60_000 },
      }),
    )

    let started = 0
    let releaseBoth!: () => void
    const bothEntered = new Promise<void>(resolve => {
      releaseBoth = resolve
    })
    dispatchTask.mockImplementation(async () => {
      started += 1
      if (started === 2) releaseBoth()
      await bothEntered
      throw new Error('simulated failure')
    })

    const [r1, r2] = await Promise.all([
      engine.executeFlow(TEST_BOT.id, flow.id, 'manual'),
      engine.executeFlow(TEST_BOT.id, flow.id, 'manual'),
    ])
    expect([r1.status, r2.status]).toEqual(['failed', 'failed'])

    const updated = store.getFlow(TEST_BOT.id, flow.id)
    expect(updated?.consecutiveFailures).toBe(2)
    expect(updated?.enabled).toBe(false)
    expect(updated?.pausedReason).toContain('连续失败 2 次')
    expect(store.listRecentRuns(TEST_BOT.id, 10, flow.id)).toHaveLength(2)
  })

  it('still records run stats and appends run when onNotify throws in catch block', async () => {
    const onNotify = vi.fn(async () => {
      throw new Error('notify transport down')
    })
    const { store, engine, dispatchTask } = createEngineFixture('2026-06-01T00:00:00.000Z', {
      onNotify,
    })
    dispatchTask.mockImplementationOnce(async () => {
      engine.stop()
      return { chatId: 'chat_1' }
    })

    const stepBase = {
      kind: 'dispatch_task' as const,
      target: { deviceId: 'dev-1' },
      mode: 'readonly_scout' as const,
      engine: 'agy' as const,
    }
    const flow = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        steps: [
          { id: 'step1', ...stepBase, promptTemplate: 'step 1' },
          { id: 'step2', ...stepBase, promptTemplate: 'step 2' },
        ],
      }),
    )
    const record = await engine.executeFlow(TEST_BOT.id, flow.id, 'manual')

    expect(record.status).toBe('failed')
    expect(record.error).toContain('aborted')
    expect(onNotify).toHaveBeenCalledTimes(1)
    expect(store.getFlow(TEST_BOT.id, flow.id)?.consecutiveFailures).toBe(1)
    expect(store.getFlow(TEST_BOT.id, flow.id)?.lastStatus).toBe('failed')
    expect(store.listRecentRuns(TEST_BOT.id, 10, flow.id).map(r => r.runId)).toEqual([record.runId])
  })

  it('dispatches emitEvent concurrently and prunes stale metricHighSince on flow delete/reload', async () => {
    const { store, engine, dispatchTask, setNow } = createEngineFixture('2026-06-01T00:00:00.000Z')
    const f1 = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', { name: 'evt-1', trigger: { kind: 'event', on: 'ci_failed' } }),
    )
    const f2 = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', { name: 'evt-2', trigger: { kind: 'event', on: 'ci_failed' } }),
    )

    let releaseFirst!: () => void
    const firstGate = new Promise<void>(resolve => {
      releaseFirst = resolve
    })
    dispatchTask
      .mockImplementationOnce(async () => {
        await firstGate
        return { chatId: 'chat_1' }
      })
      .mockImplementationOnce(async () => {
        releaseFirst()
        return { chatId: 'chat_2' }
      })

    const eventRuns = await engine.emitEvent('ci_failed', { deviceId: 'dev-1' })
    expect(eventRuns.map(r => r.flowId)).toEqual([f1.id, f2.id])

    const metricFlow = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        name: 'cpu-watch',
        trigger: { kind: 'metric_threshold', metric: 'cpu', op: '>', value: 80, durationSec: 60 },
      }),
    )

    // 00:00:00Z 首次超阈值，记录 high-since
    expect(await engine.reportMetric('dev-1', 'cpu', 90)).toHaveLength(0)

    // 删除并清理后，00:01:10Z 同 ID 重建不应沿用旧 high-since 立刻误触发
    expect(await store.deleteFlow(TEST_BOT.id, metricFlow.id)).toBe(true)
    engine.pruneMetricStates(TEST_BOT.id, store.listFlows(TEST_BOT.id))
    await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        id: metricFlow.id,
        name: 'cpu-watch',
        trigger: { kind: 'metric_threshold', metric: 'cpu', op: '>', value: 80, durationSec: 60 },
      }),
    )
    setNow('2026-06-01T00:01:10.000Z')
    expect(await engine.reportMetric('dev-1', 'cpu', 90)).toHaveLength(0)

    // 持续 60s 到 00:02:10Z 才正常触发
    setNow('2026-06-01T00:02:10.000Z')
    const metricRuns = await engine.reportMetric('dev-1', 'cpu', 90)
    expect(metricRuns).toHaveLength(1)
    expect(metricRuns[0]?.flowId).toBe(metricFlow.id)
  })
})

describe('Unified Flow readonly_scout Finding protocol, parse-failure anomaly & AttentionGate', () => {
  it.each([
    ['空白回复', '   \n  ', 'empty_text', 0],
    ['明确空数组', '巡检正常。\n```json-findings\n[]\n```', 'parsed', 0],
    ['明确空 findings 对象', '```json-findings\n{"findings": []}\n```', 'parsed', 0],
    [
      '合法发现数组',
      '报告完成。\n```json-findings\n[{"title":"修复泄漏","summary":"句柄未关闭","severity":"critical"}]\n```',
      'parsed',
      1,
    ],
    [
      '内嵌 ```ts 代码围栏与括号/转义引号',
      [
        '```json-findings',
        JSON.stringify([
          {
            title: '修复解析截断',
            summary: '字段含代码块与转义引号',
            proposedPlan:
              '修改如下：\n```ts\nconst arr = [{ k: "v", raw: "\\\\\\"" }];\n```\n结束',
          },
        ]),
        '```',
      ].join('\n'),
      'parsed',
      1,
    ],
    [
      '四反引号外层围栏内嵌三反引号',
      '````json-findings\n[{"title":"长围栏","summary":"兼容四反引号","proposedPlan":"```bash\\necho ok\\n```"}]\n````',
      'parsed',
      1,
    ],
    [
      '多代码块共存且倒序命中末尾合法块',
      [
        '参考代码：\n```ts\nconst a = 1\n```',
        '前段不完整示例：\n```json-findings\n[{"title":"broken"\n```',
        '正式输出：\n```json-findings\n[{"title":"最终结论","summary":"命中末尾合法块"}]\n```',
        '附注：\n```bash\npnpm test\n```',
      ].join('\n\n'),
      'parsed',
      1,
    ],
    [
      '字符串内嵌 ```json-findings``` 仍完整提取外层',
      `\`\`\`json-findings\n${JSON.stringify([
        {
          title: '协议示例字段',
          summary: '不被字符串内同名围栏劫持',
          proposedPlan: '请输出：\n```json-findings\n[]\n```',
        },
      ])}\n\`\`\``,
      'parsed',
      1,
    ],
    ['旧 json-proposals 不再兼容解析（3B 拍板）', '```json-proposals\n[{"title":"旧提案","summary":"摘要"}]\n```', 'missing_block', 0],
    ['自由文本报告缺少 json-findings', '发现 3 项 P0 问题，详见 plan.md。', 'missing_block', 0],
    ['行内提及 ```json-findings``` 无实际块', '未在回复中附带 ```json-findings``` 代码块。', 'missing_block', 0],
    ['仅含普通 JSON 块', '配置示例：\n```json\n{"foo": 1}\n```', 'missing_block', 0],
    ['损坏 json-findings 语法', '```json-findings\n[{bad json\n```', 'invalid_json', 0],
    ['括号错配', '```json-findings\n[{"title":"a","summary":"b"}}\n```', 'invalid_json', 0],
    ['闭合数组后存在非法尾随文本', '```json-findings\n[{"title":"a","summary":"b"}] trailing\n```', 'invalid_json', 0],
    ['条目缺少必填 title/summary', '```json-findings\n[{"severity":"high"}]\n```', 'invalid_json', 0],
  ] as const)('extractFindingsWithStatus handles %s', (_label, text, expectedStatus, expectedLen) => {
    const res = extractFindingsWithStatus(text)
    expect(res.status).toBe(expectedStatus)
    expect(res.findings).toHaveLength(expectedLen)
  })

  it('preserves embedded fenced code block content inside json-findings fields', () => {
    const embeddedPlan = '步骤：\n```ts\nconst cfg = { list: [1, 2], quote: "a\\\\" };\n```\n验证通过。'
    const reply = `巡检完成。\n\`\`\`json-findings\n${JSON.stringify([
      {
        title: '加固解析器',
        summary: '保留内嵌代码围栏内容',
        proposedPlan: embeddedPlan,
      },
    ])}\n\`\`\``
    const res = extractFindingsWithStatus(reply)
    expect(res.status).toBe('parsed')
    expect(res.findings[0]?.proposedPlan).toBe(embeddedPlan)
  })

  it('injects finding protocol for cron_migration readonly_scout, materializes Plan Task & penetrates quietHours on critical', async () => {
    const root = makeTempRoot()
    // 凌晨 04:00 Asia/Shanghai（20:00 UTC），处于 23:00-08:00 静默期内
    const nowMs = Date.parse('2026-12-14T20:00:05.000Z')
    const botWithQuietHours: BotDefinition = {
      ...TEST_BOT,
      attentionPolicy: {
        notifyMinSeverity: 'medium',
        autoHandleRoutine: true,
        quietHours: { start: '23:00', end: '08:00', timezone: 'Asia/Shanghai' },
      },
    }
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      now: () => nowMs,
    })

    let assistantReply = ''
    let planSeq = 0
    const dispatchTask = vi.fn(async (_input: { prompt: string }) => ({ chatId: 'scout_znb9p5kbaoiv' }))
    const onFindingToPlanTask = vi.fn(async () => ({ chatId: `plan_${++planSeq}`, reused: false }))
    const onNotify = vi.fn()
    const onSilentDigest = vi.fn()

    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [botWithQuietHours],
      getBot: id => (id === botWithQuietHours.id ? botWithQuietHours : undefined),
        listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/starhive'],
      dispatchTask,
      waitForTaskCompletion: async () => ({
        finalAssistantText: assistantReply,
        timedOut: false,
        aborted: false,
      }),
      onFindingToPlanTask,
      onNotify,
      onSilentDigest,
      now: () => nowMs,
    })

    const migratedFlow = await store.upsertFlow(botWithQuietHours.id, {
      id: 'cron_cron-58995071',
      name: 'Starhive 每日全量 Code Review 巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 4 * * *', timezone: 'Asia/Shanghai' },
      steps: [
        {
          id: 'step-1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: '请对仓库做全量 Code Review 并列出高优先级问题',
          awaitCompletion: true,
          autoRecycleWorktree: true,
        },
      ],
      approvalPolicy: { mode: 'manual' },
      attentionGate: {
        notifyWhen: 'on_anomaly_or_finding',
        minSeverity: 'medium',
        dedupeCooldownMinutes: 60,
        recordDigestOnSilent: true,
      },
      createdBy: 'cron_migration',
    })

    // 1. 成功沉淀 P0(critical) 发现：自动注入 json-findings 协议、落盘 Plan Task、提升 severity 穿透静默期并唤醒 Bot
    assistantReply = [
      '完成全量审查，发现 1 项 P0 缺陷：',
      '```json-findings',
      JSON.stringify([
        {
          title: '修复权限绕过漏洞',
          category: 'security',
          severity: 'critical',
          fingerprint: 'sec:auth-bypass:src/auth.ts',
          summary: '未校验设备角色导致越权',
          context: 'src/auth.ts:42',
          proposedPlan: '补齐角色校验并加单测',
          affectedFiles: ['src/auth.ts'],
        },
      ]),
      '```',
    ].join('\n')

    const propRun = await engine.executeFlow(botWithQuietHours.id, migratedFlow.id, 'schedule')
    expect(dispatchTask).toHaveBeenCalledTimes(1)
    expect(dispatchTask.mock.calls[0]![0].prompt).toContain('```json-findings')
    expect(onFindingToPlanTask).toHaveBeenCalledTimes(1)
    expect(propRun.createdPlanTaskIds).toEqual(['plan_1'])
    expect(propRun.severity).toBe('critical')
    expect(propRun.attentionOutcome).toBe('notify')
    expect(propRun.status).toBe('notified')
    expect(propRun.summary).toContain('产出 1 条待审发现')
    expect(onNotify).toHaveBeenCalledTimes(1)
    expect(onSilentDigest).not.toHaveBeenCalled()

    // 2. 巡检产出非空报告但缺少 json-findings（解析失败）：标记为 anomaly 且不静默吞通知
    const activeEngine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
        listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/starhive'],
      dispatchTask,
      waitForTaskCompletion: async () => ({
        finalAssistantText: assistantReply,
        timedOut: false,
        aborted: false,
      }),
      onFindingToPlanTask,
      onNotify,
      onSilentDigest,
      now: () => nowMs + 1_000,
    })

    assistantReply = '审查完成：发现 3 项 P0 问题与 6 个 Batch，完整报告已写入 plan/proposal.md。'
    const parseFailRun = await activeEngine.executeFlow(TEST_BOT.id, migratedFlow.id, 'schedule')
    expect(parseFailRun.anomalyDetected).toBe(true)
    expect(parseFailRun.severity).toBe('medium')
    expect(parseFailRun.attentionOutcome).toBe('notify')
    expect(parseFailRun.status).toBe('notified')
    expect(parseFailRun.summary).toContain('未能解析结构化 json-findings')
    expect(parseFailRun.summary).toContain('scout_znb9p5kbaoiv')
    expect(onNotify).toHaveBeenCalledTimes(2)
    expect(onFindingToPlanTask).toHaveBeenCalledTimes(1)

    // 3. 无问题时明确返回空数组 []：正常静默归档，零打扰
    assistantReply = '今日代码无明显缺陷。\n```json-findings\n[]\n```'
    const cleanRun = await activeEngine.executeFlow(TEST_BOT.id, migratedFlow.id, 'schedule')
    expect(cleanRun.anomalyDetected).toBe(false)
    expect(cleanRun.severity).toBe('low')
    expect(cleanRun.attentionOutcome).toBe('silent')
    expect(cleanRun.status).toBe('silent')
    expect(onNotify).toHaveBeenCalledTimes(2)
    expect(onSilentDigest).toHaveBeenCalledTimes(1)

    // 4. report_only 模式不注入 json-findings 协议，也不因纯文本报告误报解析失败
    const reportFlow = await store.upsertFlow(TEST_BOT.id, {
      name: '每日纯报告',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 9 * * *' },
      steps: migratedFlow.steps,
      approvalPolicy: { mode: 'report_only' },
      attentionGate: {
        notifyWhen: 'always',
        minSeverity: 'low',
        dedupeCooldownMinutes: 0,
        recordDigestOnSilent: true,
      },
    })
    assistantReply = '系统运行平稳，无异常。'
    const reportRun = await activeEngine.executeFlow(TEST_BOT.id, reportFlow.id, 'schedule')
    const lastDispatchPrompt = dispatchTask.mock.calls.at(-1)![0].prompt
    expect(lastDispatchPrompt).not.toContain('```json-findings')
    expect(reportRun.anomalyDetected).toBe(false)
    expect(reportRun.attentionOutcome).toBe('notify')
  })

  it('forwards taskIntent and auto-tags recyclePolicy on dispatch_task steps', async () => {
    const dir = makeTempRoot()
    const store = new ScenarioFlowStore({
      brokerRoot: dir,
      getBotStateDir: botId => join(dir, 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
    })
    const dispatched: Array<{ taskIntent?: string; recyclePolicy?: string; autoRecycleWorktree?: boolean }> = []
    const engine = new ScenarioFlowEngine({
      selfDeviceId: 'dev-1',
      store,
      listHostedBots: () => [TEST_BOT],
      getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
        listKnownDeviceIds: () => ['dev-1'],
      listDeviceProjects: () => ['/srv/starhive'],
      dispatchTask: async input => {
        dispatched.push({
          ...(input.taskIntent !== undefined ? { taskIntent: input.taskIntent } : {}),
          ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
          ...(input.autoRecycleWorktree !== undefined ? { autoRecycleWorktree: input.autoRecycleWorktree } : {}),
        })
        return { chatId: `c-${dispatched.length}` }
      },
      waitForTaskCompletion: async () => ({
        finalAssistantText: 'ok\n```json-findings\n[]\n```',
        timedOut: false,
        aborted: false,
      }),
      now: () => 1_700_000_000_000,
    })

    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: 'taskIntent 透传验证',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      steps: [
        {
          id: 'scout-await',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: '巡检并提取产物',
          awaitCompletion: true,
        },
        {
          id: 'ops-fire',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
          mode: 'readonly_scout',
          taskIntent: 'ops',
          engine: 'agy',
          promptTemplate: '后台设备巡检',
          awaitCompletion: false,
        },
        {
          id: 'manual-optout',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-1', projectPath: '/srv/starhive' },
          mode: 'readonly_scout',
          taskIntent: 'plan',
          engine: 'agy',
          promptTemplate: '人工保留方案',
          autoRecycleWorktree: false,
        },
      ],
      approvalPolicy: { mode: 'report_only' },
    })

    await engine.executeFlow(TEST_BOT.id, flow.id, 'manual')
    expect(dispatched).toEqual([
      { taskIntent: 'explore', recyclePolicy: 'on_stage_done', autoRecycleWorktree: true },
      { taskIntent: 'ops', recyclePolicy: 'on_idle_grace', autoRecycleWorktree: true },
      { taskIntent: 'plan', recyclePolicy: 'manual' },
    ])
  })

  it.each(['broker_updating', 'broker_restarting'] as const)(
    'graceful stop (%s) during dispatch_task wait skips silently without notify, breaker increment or flowFailedCount',
    async stopReason => {
      const root = makeTempRoot()
      const store = new ScenarioFlowStore({
        brokerRoot: root,
        getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      })
      const onNotify = vi.fn(async () => undefined)
      const capturedDigests: Array<ReturnType<typeof captureFlowRunDigest>> = []
      let releaseWait: (() => void) | undefined
      const engine = new ScenarioFlowEngine({
        selfDeviceId: 'dev-1',
        store,
        listHostedBots: () => [TEST_BOT],
        getBot: id => (id === TEST_BOT.id ? TEST_BOT : undefined),
            listKnownDeviceIds: () => ['dev-1'],
        dispatchTask: async () => ({ chatId: 'sub_chat_1' }),
        waitForTaskCompletion: async ({ signal }) =>
          await new Promise(resolve => {
            const onAbort = () => resolve({ finalAssistantText: '', timedOut: false, aborted: true })
            if (signal?.aborted) return onAbort()
            signal?.addEventListener('abort', onAbort, { once: true })
            releaseWait = () => resolve({ finalAssistantText: 'done', timedOut: false, aborted: false })
          }),
        onNotify,
        onRunCompleted: ({ run }) => {
          capturedDigests.push(captureFlowRunDigest(root, run))
        },
      })

      const flow = await store.upsertFlow(
        TEST_BOT.id,
        makeScheduleFlowInput('0 * * * *', {
          steps: [
            {
              id: 'step-1',
              kind: 'dispatch_task',
              target: { deviceId: 'dev-1', projectPath: '/srv/app' },
              mode: 'readonly_scout',
              engine: 'agy',
              promptTemplate: 'check',
              awaitCompletion: true,
            },
          ],
          guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 2, timeoutMs: 30_000 },
        }),
      )
      // 预置 1 次历史失败，验证优雅停机既不递增也不触发熔断
      store.recordRunStats(TEST_BOT.id, flow.id, { status: 'failed', summary: 'prev fail', failed: true, silent: false })

      const runPromise = engine.executeFlow(TEST_BOT.id, flow.id, 'schedule')
      await new Promise(r => setTimeout(r, 10))
      engine.stop(stopReason)
      const record = await runPromise
      releaseWait?.()

      expect(record.status).toBe('skipped')
      expect(record.attentionOutcome).toBe('silent')
      expect(record.anomalyDetected).toBe(false)
      expect(onNotify).not.toHaveBeenCalled()
      const updated = store.getFlow(TEST_BOT.id, flow.id)!
      expect(updated.consecutiveFailures).toBe(1)
      expect(updated.enabled).toBe(true)
      expect(capturedDigests).toHaveLength(1)
      expect(capturedDigests[0]).toMatchObject({
        terminalOutcome: 'completed',
        selfHealed: true,
        metrics: { flowFailedCount: 0, flowTimedOutCount: 0 },
      })
    },
  )

  it('graceful stop between multi-step flow skips silently while real timeout still records timed_out', async () => {
    const onNotify = vi.fn(async () => undefined)
    let stepCalls = 0
    let stopBetweenSteps: (() => void) | undefined
    const { store, engine } = createEngineFixture('2026-01-01T00:00:00.000Z', {
      dispatchTask: async () => {
        stepCalls += 1
        if (stepCalls === 1) stopBetweenSteps?.()
        return { chatId: `chat_${stepCalls}` }
      },
      onNotify,
    })
    stopBetweenSteps = () => engine.stop('broker_restarting')

    const multiStepFlow = await store.upsertFlow(
      TEST_BOT.id,
      makeScheduleFlowInput('0 * * * *', {
        steps: [
          { id: 's1', kind: 'dispatch_task', target: { deviceId: 'dev-1' }, mode: 'readonly_scout', engine: 'agy', promptTemplate: 'p1', awaitCompletion: false },
          { id: 's2', kind: 'dispatch_task', target: { deviceId: 'dev-1' }, mode: 'readonly_scout', engine: 'agy', promptTemplate: 'p2', awaitCompletion: false },
        ],
      }),
    )
    const skippedRun = await engine.executeFlow(TEST_BOT.id, multiStepFlow.id, 'schedule')
    expect(skippedRun.status).toBe('skipped')
    expect(skippedRun.attentionOutcome).toBe('silent')
    expect(stepCalls).toBe(1)
    expect(onNotify).not.toHaveBeenCalled()

    // 真实超时仍准确记录 timed_out、累加 consecutiveFailures 并触发告警
    vi.useFakeTimers()
    try {
      const timeoutNotify = vi.fn(async () => undefined)
      const timeoutFixture = createEngineFixture('2026-01-01T00:00:00.000Z', {
        dispatchTask: async () => ({ chatId: 'slow_chat_1' }),
        waitForTaskCompletion: async ({ signal }) =>
          await new Promise((_, reject) => {
            signal?.addEventListener('abort', () => reject(new Error('slow step aborted')), { once: true })
          }),
        onNotify: timeoutNotify,
      })
      const timeoutFlow = await timeoutFixture.store.upsertFlow(
        TEST_BOT.id,
        makeScheduleFlowInput('0 * * * *', {
          steps: [
            { id: 'slow-1', kind: 'dispatch_task', target: { deviceId: 'dev-1' }, mode: 'readonly_scout', engine: 'agy', promptTemplate: 'slow', awaitCompletion: true },
          ],
          guardrails: { maxConcurrent: 1, maxConsecutiveFailures: 3, timeoutMs: 10_000 },
        }),
      )
      const runP = timeoutFixture.engine.executeFlow(TEST_BOT.id, timeoutFlow.id, 'schedule')
      await vi.advanceTimersByTimeAsync(10_050)
      const timedOutRun = await runP
      expect(timedOutRun.status).toBe('timed_out')
      expect(timeoutFixture.store.getFlow(TEST_BOT.id, timeoutFlow.id)?.consecutiveFailures).toBe(1)
      expect(timeoutNotify).toHaveBeenCalledTimes(1)
    } finally {
      vi.useRealTimers()
    }
  })

  it('matches event flows by explicit target without BotScope and supports all_devices preflight target', async () => {
    const remoteChecks: string[] = []
    const fx = createEngineFixture('2026-01-01T00:00:00.000Z', {
      listKnownDeviceIds: () => ['dev-1', 'dev-2'],
      runRemoteCheck: async deviceId => {
        remoteChecks.push(deviceId)
        return { exitCode: 1, stdout: '', stderr: 'alert', durationMs: 5 }
      },
    })

    // 显式指定 dev-2 / /srv/api 的事件 Flow
    const explicitFlow = await fx.store.upsertFlow(TEST_BOT.id, {
      name: '显式目标事件流',
      enabled: true,
      sourceTrust: 'trusted',
      trigger: { kind: 'event', on: 'git_push' },
      steps: [
        {
          id: 's1',
          kind: 'dispatch_task',
          target: { deviceId: 'dev-2', projectPath: '/srv/api' },
          mode: 'readonly_scout',
          engine: 'agy',
          promptTemplate: 'check api',
        },
      ],
    })

    // 含 all_devices 的预检 Flow
    const legacyTargetFlow = await fx.store.upsertFlow(TEST_BOT.id, {
      name: '全设备预检流',
      enabled: true,
      sourceTrust: 'trusted',
      trigger: { kind: 'event', on: 'git_push' },
      preflight: {
        target: 'all_devices',
        command: 'exit 1',
        commandTriggerOn: 'non_zero',
      },
      steps: [
        {
          id: 's1',
          kind: 'remote_check',
          target: 'all_devices',
          command: 'echo ok',
        },
      ],
    })
    expect(legacyTargetFlow.preflight?.target).toBe('all_devices')

    // 事件发生在 dev-1:/srv/other：explicitFlow 不命中，legacyTargetFlow（通配）命中并在 dev-1 与 dev-2 上执行
    const runs1 = await fx.engine.emitEvent('git_push', { deviceId: 'dev-1', projectPath: '/srv/other' })
    expect(runs1.map(r => r.flowId)).toEqual([legacyTargetFlow.id])
    expect(remoteChecks).toContain('dev-2')

    // 事件发生在 dev-2:/srv/api：两个 Flow 均命中
    const runs2 = await fx.engine.emitEvent('git_push', { deviceId: 'dev-2', projectPath: '/srv/api' })
    expect(runs2.map(r => r.flowId).sort()).toEqual([explicitFlow.id, legacyTargetFlow.id].sort())
  })

  it('triggers onFlowsChanged on recordRunStats and appendRun so overview stays in sync', async () => {
    const root = makeTempRoot()
    const onFlowsChanged = vi.fn()
    const store = new ScenarioFlowStore({
      brokerRoot: root,
      getBotStateDir: botId => join(root, 'state', 'bots', botId.replace(/[^a-zA-Z0-9_-]/g, '_')),
      onFlowsChanged,
    })
    const flow = await store.upsertFlow(TEST_BOT.id, {
      name: '实时同步巡检',
      enabled: true,
      trigger: { kind: 'schedule', expr: '0 * * * *' },
      steps: [{ id: 's1', kind: 'remote_check', target: 'all_devices', command: 'echo ok' }],
    })
    onFlowsChanged.mockClear()

    store.recordRunStats(TEST_BOT.id, flow.id, {
      status: 'completed',
      summary: '全部正常',
      failed: false,
      silent: false,
    })
    expect(onFlowsChanged).toHaveBeenCalledTimes(1)
    expect(onFlowsChanged.mock.calls[0]?.[1]?.[0]?.lastStatus).toBe('completed')

    store.appendRun(TEST_BOT.id, {
      runId: 'run-sync-1',
      flowId: flow.id,
      botId: TEST_BOT.id,
      triggerSource: 'manual',
      status: 'completed',
      startedAt: '2026-12-28T00:00:00.000Z',
      finishedAt: '2026-12-28T00:00:01.000Z',
      durationMs: 1000,
      summary: '全部正常',
      stepResults: [],
    })
    expect(onFlowsChanged).toHaveBeenCalledTimes(2)
  })
})
