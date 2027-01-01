import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { ensureChatDir, readChatMeta, writeChatMeta } from '../chat/log.js'
import {
  createInitialMissionLedger,
  readMissionLedger,
  writeMissionLedger,
} from '../chat/storage/missionStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import {
  MissionRunner,
  MissionService,
  type CreateMissionStageTaskInput,
  type MissionRunnerNotification,
} from './index.js'
import { decideStageAfterReconcile, extractReconcileSignal } from './reconcile.js'
import { buildVerifyStagePrompt } from './verifyStageBuilder.js'

const tempDirs: string[] = []

function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-mission-runner-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('MissionRunner deterministic DAG engine', () => {
  it('auto-advances serial stages with fetchRemote=true, upstream context injection and deliveryOverride inheritance', async () => {
    const root = makeTempRoot()
    const nowIso = '2026-12-14T10:00:00.000Z'
    const missionId = 'mission-serial-1'

    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '双阶段串行自动交付',
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
        ownerBotId: 'bot:dev',
        stages: [
          {
            id: 's1',
            title: '阶段 1：协议层',
            prompt: '实现协议定义',
            projectPath: '/repo/starhive',
          },
          {
            id: 's2',
            title: '阶段 2：引擎层',
            prompt: '基于协议层实现引擎',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            deliveryOverride: { autoFixCi: true },
          },
        ],
        nowIso,
      }),
    )

    const createdInputs: CreateMissionStageTaskInput[] = []
    const notifications: MissionRunnerNotification[] = []
    let seq = 0
    const details = new Map<string, Record<string, unknown>>()

    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        createdInputs.push(input)
        seq += 1
        return { chatId: `task-s${seq}`, branch: `task/s${seq}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      notifyMissionEvent: ev => notifications.push(ev),
      now: () => new Date('2026-12-14T10:05:00.000Z'),
    })

    // 启动 Mission：派发入口阶段 s1
    const started = await runner.startMission(missionId)
    expect(started.phase).toBe('running')
    expect(createdInputs).toHaveLength(1)
    expect(createdInputs[0]?.stageId).toBe('s1')
    expect(createdInputs[0]?.fetchRemote).toBe(true)
    expect(createdInputs[0]?.deliveryOverride).toEqual({ mode: 'autopilot', autoMerge: true })

    // s1 打开 PR -> 阶段状态变为 pr_open
    details.set('task-s1', {
      chatId: 'task-s1',
      branch: 'task/s1',
      changedFiles: ['packages/protocol/src/mission.ts'],
      lastAssistantText: '已完成 Stage DAG 协议定义并通过单测',
      remoteStatus: {
        pr: { number: 301, state: 'open', url: 'https://github.com/org/repo/pull/301', draft: false },
      },
    })
    await runner.onTaskSignal({ chatId: 'task-s1', event: 'pr_open' })
    let mid = await readMissionLedger(root, missionId)
    expect(mid?.stages?.[0]?.status).toBe('pr_open')

    // s1 PR 合并 -> 自动派发 s2，注入上游产出上下文且合并 Stage 级 deliveryOverride
    details.set('task-s1', {
      chatId: 'task-s1',
      branch: 'task/s1',
      changedFiles: ['packages/protocol/src/mission.ts', 'packages/protocol/src/mission.test.ts'],
      lastAssistantText: 'PR #301 已合入 master',
      remoteStatus: {
        pr: { number: 301, state: 'merged', url: 'https://github.com/org/repo/pull/301', draft: false },
      },
    })
    await runner.onTaskSignal({ chatId: 'task-s1', event: 'pr_merged' })

    expect(createdInputs).toHaveLength(2)
    const s2Req = createdInputs[1]!
    expect(s2Req.stageId).toBe('s2')
    expect(s2Req.fetchRemote).toBe(true)
    expect(s2Req.deliveryOverride).toEqual({ mode: 'autopilot', autoMerge: true, autoFixCi: true })
    expect(s2Req.prompt).toContain('【上游阶段产出上下文')
    expect(s2Req.prompt).toContain('阶段 1：协议层')
    expect(s2Req.prompt).toContain('PR：#301 (merged) https://github.com/org/repo/pull/301')
    expect(s2Req.prompt).toContain('packages/protocol/src/mission.ts')
    expect(s2Req.prompt).toContain('PR #301 已合入 master')

    // s2 PR 合并 -> Mission 自动收口为 completed
    details.set('task-s2', {
      chatId: 'task-s2',
      branch: 'task/s2',
      lastAssistantText: '引擎层已合入',
      remoteStatus: {
        pr: { number: 302, state: 'merged', url: 'https://github.com/org/repo/pull/302', draft: false },
      },
    })
    await runner.onTaskSignal({ chatId: 'task-s2', event: 'pr_merged' })

    const done = await readMissionLedger(root, missionId)
    expect(done?.phase).toBe('completed')
    expect(done?.finalSummary?.outcome).toBe('succeeded')
    expect(done?.finalSummary?.deliverables).toHaveLength(2)
    expect(await runner.getMissionProgress(missionId)).toMatchObject({
      phase: 'completed',
      doneStages: 2,
      totalStages: 2,
      runningStages: 0,
    })
    expect(notifications.some(n => n.kind === 'mission_completed' && n.ownerBotId === 'bot:dev')).toBe(true)
  })

  it('supports fan-out parallel stages and fan-in join stage', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-fanout-1'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '扇出并行与扇入汇聚',
        stages: [
          { id: 'base', title: '底座', prompt: 'p0', projectPath: '/repo/a', advanceOn: 'completed' },
          { id: 'left', title: '左分支', prompt: 'p1', projectPath: '/repo/a', dependsOn: ['base'], advanceOn: 'completed' },
          { id: 'right', title: '右分支', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['base'], advanceOn: 'completed' },
          { id: 'join', title: '汇聚', prompt: 'p3', projectPath: '/repo/a', dependsOn: ['left', 'right'], advanceOn: 'completed' },
        ],
        nowIso: '2026-12-14T10:00:00.000Z',
      }),
    )

    const dispatched: string[] = []
    let seq = 0
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        dispatched.push(input.stageId)
        seq += 1
        return { chatId: `c-${seq}` }
      },
      getTaskDetail: async chatId => ({ chatId, turnState: 'idle', lastAssistantText: `done ${chatId}` }),
    })

    await runner.startMission(missionId)
    expect(dispatched).toEqual(['base'])

    await runner.onTaskSignal({ chatId: 'c-1', event: 'completed' })
    expect(dispatched).toEqual(['base', 'left', 'right'])

    // 仅 left 完成时还不应派发 join
    await runner.onTaskSignal({ chatId: 'c-2', event: 'completed' })
    expect(dispatched).toEqual(['base', 'left', 'right'])

    // right 也完成后立即派发 join
    await runner.onTaskSignal({ chatId: 'c-3', event: 'completed' })
    expect(dispatched).toEqual(['base', 'left', 'right', 'join'])

    await runner.onTaskSignal({ chatId: 'c-4', event: 'completed' })
    const final = await readMissionLedger(root, missionId)
    expect(final?.phase).toBe('completed')
  })

  it('circuit-breaks on draft downgrade, delivery_paused, and repeated failures, then resumes cleanly', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-guard-1'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '熔断护栏与断点续跑验证',
        maxStageFailures: 2,
        stages: [
          { id: 's1', title: '高危改动阶段', prompt: '改 workflow', projectPath: '/repo/a' },
          { id: 's2', title: '后续阶段', prompt: '收尾', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso: '2026-12-14T10:00:00.000Z',
      }),
    )

    const notifications: MissionRunnerNotification[] = []
    let seq = 0
    const details = new Map<string, Record<string, unknown>>()
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `guard-t-${++seq}` }),
      getTaskDetail: async chatId => details.get(chatId) ?? { chatId, lastAssistantText: 'ok' },
      notifyMissionEvent: ev => notifications.push(ev),
    })

    await runner.startMission(missionId)
    expect(seq).toBe(1)

    // 1) 命中高危降级 Draft -> 立即熔断暂停，不推进下游
    const draftStatus = {
      provider: 'github' as const,
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'task/s1',
      baseBranch: 'master',
      pr: { number: 10, title: 't', url: 'https://github.com/org/repo/pull/10', state: 'open' as const, draft: true },
      ci: { state: 'none' as const, total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false,
      delivery: {
        phase: 'paused' as const,
        policy: {
          autoMerge: false,
          mergeMethod: 'squash' as const,
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge' as const,
          maxCiFixRounds: 2,
          maxConflictRounds: 2,
        },
        ciFixRounds: 0,
        conflictRounds: 0,
        downgradeReason: '命中高危路径（.github/workflows/ci.yml），已降级为 Draft PR',
        highRiskMatchedPaths: ['.github/workflows/ci.yml'],
        updatedAt: '2026-12-14T10:02:00.000Z',
      },
      syncedAt: '2026-12-14T10:02:00.000Z',
    }
    details.set('guard-t-1', { chatId: 'guard-t-1', remoteStatus: draftStatus, delivery: draftStatus.delivery })
    await runner.onTaskRemoteStatus('guard-t-1', draftStatus)

    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.pausedReason).toContain('命中高危路径')
    expect(ledger?.stages?.[0]?.status).toBe('paused')
    expect(notifications.some(n => n.kind === 'mission_paused')).toBe(true)

    // 2a) 未解除 Draft 降级时续跑 -> 拒绝重复建 PR，保持 paused 且保留原 chatId
    await runner.resumeMission(missionId)
    expect(seq).toBe(1)
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.chatId).toBe('guard-t-1')

    // 2b) 用户解除 Draft 并恢复托管后再次续跑 -> 恢复为 pr_open 继续监听原任务，绝不重复派发
    details.set('guard-t-1', {
      chatId: 'guard-t-1',
      remoteStatus: {
        ...draftStatus,
        pr: { ...draftStatus.pr, draft: false },
        delivery: { ...draftStatus.delivery, phase: 'watching', downgradeReason: undefined, highRiskMatchedPaths: undefined },
      },
      delivery: { ...draftStatus.delivery, phase: 'watching', downgradeReason: undefined, highRiskMatchedPaths: undefined },
    })
    await runner.resumeMission(missionId)
    expect(seq).toBe(1)
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('running')
    expect(ledger?.stages?.[0]?.status).toBe('pr_open')
    expect(ledger?.stages?.[0]?.chatId).toBe('guard-t-1')

    // 3) 连续失败达到阈值（2次）-> 熔断暂停，不无限重试
    await runner.onTaskSignal({ chatId: 'guard-t-1', event: 'error', reason: '单测超时' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('running')
    expect(ledger?.stages?.[0]?.failureCount).toBe(1)

    await runner.onTaskSignal({ chatId: 'guard-t-1', event: 'error', reason: '再次失败' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.status).toBe('failed')
    expect(ledger?.stages?.[0]?.failureCount).toBe(2)

    // 4) 跳过 s1 并续跑 -> 直接派发 s2
    await runner.skipStage(missionId, 's1', '人工确认跳过')
    await runner.resumeMission(missionId)
    expect(seq).toBe(2)
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('skipped')
    expect(ledger?.stages?.[1]?.status).toBe('running')

    // 5) cancelMission 停止活跃任务并收口 cancelled
    const stopTask = vi.fn(async () => undefined)
    const runnerWithStop = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `guard-t-${++seq}` }),
      getTaskDetail: async () => null,
      stopTask,
    })
    await runnerWithStop.start()
    const cancelled = await runnerWithStop.cancelMission(missionId, '需求变更')
    expect(cancelled.phase).toBe('cancelled')
    expect(stopTask).toHaveBeenCalledWith('guard-t-2', undefined)
  })

  it('skipStage stops active running task to release lock and advances ready downstream stage', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-skip-stops-active'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '跳过运行中阶段必须停任务释锁',
        stages: [
          { id: 's1', title: '阶段1', prompt: 'p1', projectPath: '/repo/a' },
          { id: 's2', title: '阶段2', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso: '2026-12-14T10:00:00.000Z',
      }),
    )

    let seq = 0
    const stopTask = vi.fn(async () => undefined)
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `skip-t-${++seq}` }),
      getTaskDetail: async () => null,
      stopTask,
    })

    await runner.startMission(missionId)
    expect(runner.isStageTask('skip-t-1')).toBe(true)

    const afterSkip = await runner.skipStage(missionId, 's1', '释放卡死任务')
    expect(stopTask).toHaveBeenCalledWith('skip-t-1', undefined)
    expect(runner.isStageTask('skip-t-1')).toBe(false)
    expect(afterSkip.stages?.find(s => s.id === 's1')?.status).toBe('skipped')
    expect(afterSkip.stages?.find(s => s.id === 's2')?.status).toBe('running')
    expect(afterSkip.stages?.find(s => s.id === 's2')?.chatId).toBe('skip-t-2')
  })

  it('recovers unfinished missions across broker restarts and reconciles offline pr_merged', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-restart-1'
    const nowIso = '2026-12-14T10:00:00.000Z'

    // 模拟停机前状态：s1 处于 running (chatId=offline-t1)，s2 处于 pending
    await writeMissionLedger(root, missionId, {
      ...createInitialMissionLedger({
        goal: 'Broker 重启恢复测试',
        stages: [
          { id: 's1', title: '阶段 1', prompt: 'p1', projectPath: '/repo/a' },
          { id: 's2', title: '阶段 2', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso,
      }),
      phase: 'running',
      stages: [
        {
          id: 's1',
          title: '阶段 1',
          prompt: 'p1',
          projectPath: '/repo/a',
          dependsOn: [],
          status: 'running',
          advanceOn: 'pr_merged',
          chatId: 'offline-t1',
          failureCount: 0,
          startedAt: nowIso,
          updatedAt: nowIso,
        },
        {
          id: 's2',
          title: '阶段 2',
          prompt: 'p2',
          projectPath: '/repo/a',
          dependsOn: ['s1'],
          status: 'pending',
          advanceOn: 'pr_merged',
          failureCount: 0,
          updatedAt: nowIso,
        },
      ],
    })

    // 模拟 Broker 重启后新实例启动：停机期间 offline-t1 的 PR 已合并
    const createdOnRestart: CreateMissionStageTaskInput[] = []
    const restartedRunner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        createdOnRestart.push(input)
        return { chatId: 'recovered-t2', branch: 'task/s2' }
      },
      getTaskDetail: async chatId =>
        chatId === 'offline-t1'
          ? {
              chatId: 'offline-t1',
              branch: 'task/s1',
              changedFiles: ['src/core.ts'],
              lastAssistantText: '停机期间已完成合并',
              remoteStatus: {
                pr: { number: 401, state: 'merged', url: 'https://github.com/org/repo/pull/401', draft: false },
              },
            }
          : null,
    })

    const recoveredCount = await restartedRunner.recoverOnStart()
    expect(recoveredCount).toBe(1)
    expect(createdOnRestart).toHaveLength(1)
    expect(createdOnRestart[0]?.stageId).toBe('s2')
    expect(createdOnRestart[0]?.fetchRemote).toBe(true)
    expect(createdOnRestart[0]?.prompt).toContain('PR：#401 (merged)')

    const after = await readMissionLedger(root, missionId)
    expect(after?.stages?.[0]?.status).toBe('merged')
    expect(after?.stages?.[1]?.status).toBe('running')
    expect(after?.stages?.[1]?.chatId).toBe('recovered-t2')
  })

  it('tracks pr_merged while paused, reconciles archived PR via remote refresh on resume, and never re-dispatches merged stage', async () => {
    const root = makeTempRoot()
    const nowIso = '2026-12-14T11:00:00.000Z'

    // 场景 A：paused 期间收到 pr_merged（且 delivery 残留旧 downgradeReason），记账 merged 但不自动派发下游，resume 后直接派发下游
    const m1 = 'mission-paused-merge-1'
    await writeMissionLedger(
      root,
      m1,
      createInitialMissionLedger({
        goal: 'Paused 期间 PR 合并防重跑验证',
        stages: [
          { id: 's1', title: '阶段 1', prompt: 'p1', projectPath: '/repo/a' },
          { id: 's2', title: '阶段 2', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso,
      }),
    )
    const created1: string[] = []
    const details1 = new Map<string, Record<string, unknown>>()
    const runner1 = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        created1.push(input.stageId)
        return { chatId: `m1-${created1.length}`, branch: `task/${input.stageId}` }
      },
      getTaskDetail: async chatId => details1.get(chatId) ?? null,
    })
    await runner1.startMission(m1)
    await runner1.pauseMission(m1, '人工暂停检查')

    details1.set('m1-1', {
      chatId: 'm1-1',
      remoteStatus: {
        pr: { number: 256, state: 'merged', url: 'https://github.com/org/repo/pull/256', draft: false },
        mergedIntoBase: true,
      },
      // 模拟残留旧 downgradeReason（如手动网页合并）
      delivery: { phase: 'paused', downgradeReason: '历史高危降级残留' },
    })
    await runner1.onTaskSignal({ chatId: 'm1-1', event: 'pr_merged' })
    let l1 = await readMissionLedger(root, m1)
    expect(l1?.phase).toBe('paused')
    expect(l1?.stages?.[0]?.status).toBe('merged')
    expect(l1?.stages?.[0]?.artifacts?.prState).toBe('merged')
    expect(created1).toEqual(['s1'])

    await runner1.resumeMission(m1)
    l1 = await readMissionLedger(root, m1)
    expect(created1).toEqual(['s1', 's2'])
    expect(l1?.stages?.[0]?.status).toBe('merged')
    expect(l1?.stages?.[1]?.status).toBe('running')

    // 场景 B：paused 期间错过事件且子任务已归档，resume 主动刷新远端识别已合并，直接推进下游
    const m2 = 'mission-paused-refresh-2'
    await writeMissionLedger(
      root,
      m2,
      createInitialMissionLedger({
        goal: 'Paused 归档后 resume 远端对账',
        stages: [
          { id: 's1', title: '阶段 1', prompt: 'p1', projectPath: '/repo/a' },
          { id: 's2', title: '阶段 2', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso,
      }),
    )
    const created2: string[] = []
    const runner2 = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        created2.push(input.stageId)
        return { chatId: `m2-${created2.length}` }
      },
      getTaskDetail: async chatId => ({
        chatId,
        archived: true,
        remoteStatus: { pr: { number: 259, state: 'open', draft: true } },
      }),
      refreshTaskRemoteStatus: async () => ({
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'task/s1',
        baseBranch: 'master',
        pr: { number: 259, title: 'p', url: 'https://github.com/org/repo/pull/259', state: 'merged', draft: false },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
        syncedAt: '2026-12-14T11:10:00.000Z',
      }),
    })
    await runner2.startMission(m2)
    await runner2.pauseMission(m2, '命中高危路径')
    await runner2.resumeMission(m2)
    const l2 = await readMissionLedger(root, m2)
    expect(created2).toEqual(['s1', 's2'])
    expect(l2?.stages?.[0]?.status).toBe('merged')
    expect(l2?.stages?.[0]?.artifacts?.prState).toBe('merged')
    expect(l2?.stages?.[1]?.status).toBe('running')
  })

  it('prevents running-with-0-active stall, clears stale artifacts on full reset, and projects live remoteStatus in MissionService.getMission', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-stall-sync-1'
    const nowIso = '2026-12-14T12:00:00.000Z'

    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '防空转与快照同步验证',
        maxStageFailures: 1,
        stages: [
          { id: 's1', title: '阶段 1', prompt: 'p1', projectPath: '/repo/a' },
          { id: 's2', title: '阶段 2', prompt: 'p2', projectPath: '/repo/a', dependsOn: ['s1'] },
        ],
        nowIso,
      }),
    )

    let seq = 0
    const details = new Map<string, Record<string, unknown>>()
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `st-${++seq}`, branch: `task/st-${seq}` }),
      getTaskDetail: async chatId => details.get(chatId) ?? null,
    })

    await runner.startMission(missionId)
    details.set('st-1', {
      chatId: 'st-1',
      remoteStatus: { pr: { number: 265, state: 'closed', url: 'https://github.com/org/repo/pull/265', draft: false } },
    })
    await runner.onTaskSignal({ chatId: 'st-1', event: 'error', reason: '构建失败' })

    // 1) retryFailedStages=false 时不会进入 phase=running + runningStages=0 的空转态，而是明确回退 paused
    const stalled = await runner.resumeMission(missionId, { retryFailedStages: false })
    expect(stalled.phase).toBe('paused')
    expect(stalled.pausedReason).toContain('失败阶段')

    // 2) retryFailedStages=true 时旧 PR 已 closed -> 彻底重置并清理旧 PR #265 artifacts 后重新派发 st-2
    const retried = await runner.resumeMission(missionId, { retryFailedStages: true })
    expect(retried.phase).toBe('running')
    expect(retried.stages?.[0]?.chatId).toBe('st-2')
    expect(retried.stages?.[0]?.artifacts?.prNumber).toBeUndefined()

    // 3) MissionService.getMission 读时投影最新本地 remoteStatus.json，避免 PR 状态陈旧
    await writeTaskRemoteStatus(root, 'st-2', {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'task/st-2',
      baseBranch: 'master',
      pr: { number: 266, title: 'p2', url: 'https://github.com/org/repo/pull/266', state: 'merged', draft: false },
      ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: true,
      syncedAt: '2026-12-14T12:05:00.000Z',
    })
    const svc = new MissionService({ brokerRoot: root, runner, getChat: () => null })
    const fetched = await svc.getMission(missionId)
    expect(fetched?.ledger.stages?.[0]?.artifacts?.prNumber).toBe(266)
    expect(fetched?.ledger.stages?.[0]?.artifacts?.prState).toBe('merged')
  })

  it('marks non-PR advanceOn=completed stage tasks as on_stage_done and schedules recycle without touching manual or PR-merged stages', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-stage-recycle'
    const nowIso = '2026-12-15T02:00:00.000Z'
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '调研并交付 PR',
        ownerBotId: 'bot:starhive',
        stages: [
          { id: 'research', title: '只读调研', prompt: '调研架构', projectPath: '/repo/a', advanceOn: 'completed' },
          { id: 'manual-stage', title: '手工保留调研', prompt: '保留现场', projectPath: '/repo/a', advanceOn: 'completed' },
          { id: 'impl', title: '实现 PR', prompt: '提交 PR', projectPath: '/repo/a', dependsOn: ['research', 'manual-stage'], advanceOn: 'pr_merged' },
        ],
        nowIso,
      }),
    )

    const scheduled: Array<{ chatId: string; ownerBotId?: string }> = []
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        const chatId = `stage-${input.stageId}`
        await ensureChatDir(root, chatId)
        await writeChatMeta(root, {
          chatId,
          engine: 'agy',
          cwd: input.projectPath,
          mode: 'bypassPermissions',
          kind: 'task',
          projectPath: input.projectPath,
          title: input.title,
          recyclePolicy: input.stageId === 'manual-stage' ? 'manual' : 'on_merged',
          createdAt: nowIso,
          updatedAt: nowIso,
          configRev: 0,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
        })
        return { chatId }
      },
      getTaskDetail: async chatId => ({
        chatId,
        lastAssistantText: `${chatId} 产出已整理完毕`,
      }),
      scheduleStageTaskRecycle: info => {
        scheduled.push({ chatId: info.chatId, ...(info.ownerBotId !== undefined ? { ownerBotId: info.ownerBotId } : {}) })
      },
    })

    await runner.startMission(missionId)
    await runner.onTaskSignal({ chatId: 'stage-research', event: 'completed' })
    await runner.onTaskSignal({ chatId: 'stage-manual-stage', event: 'completed' })

    const researchMeta = await readChatMeta(root, 'stage-research')
    const manualMeta = await readChatMeta(root, 'stage-manual-stage')
    expect(researchMeta?.recyclePolicy).toBe('on_stage_done')
    expect(manualMeta?.recyclePolicy).toBe('manual')
    expect(scheduled).toEqual([
      { chatId: 'stage-research', ownerBotId: 'bot:starhive' },
      { chatId: 'stage-manual-stage', ownerBotId: 'bot:starhive' },
    ])

    // PR-merged stage does NOT trigger on_stage_done recycle scheduling
    await runner.onTaskSignal({
      chatId: 'stage-impl',
      event: 'pr_merged',
      remoteStatus: {
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/a',
        branch: 'task/impl',
        baseBranch: 'master',
        pr: { number: 305, title: 'impl', url: 'https://github.com/org/a/pull/305', state: 'merged', draft: false },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
        syncedAt: nowIso,
      },
    })
    expect(scheduled).toHaveLength(2)
    const implMeta = await readChatMeta(root, 'stage-impl')
    expect(implMeta?.recyclePolicy).toBe('on_merged')
  })

  it('enforces Fail-Closed verify stage gate: pauses on FAIL with P0/P1 findings and completes + schedules recycle on PASS', async () => {
    const root = makeTempRoot()
    const nowIso = '2026-12-17T10:00:00.000Z'
    const missionId = 'mission-verify-gate-1'

    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验收门禁闭环测试',
        ownerBotId: 'bot:qa',
        stages: [
          {
            id: 's1',
            title: '实施阶段',
            prompt: '完成编码',
            projectPath: '/repo/starhive',
          },
          {
            id: '__verify__',
            kind: 'verify',
            title: '自动测试与方案验收',
            prompt: '执行验收',
            projectPath: '/repo/starhive',
            dependsOn: ['s1'],
            advanceOn: 'completed',
            workspaceMode: 'auto',
          },
        ],
        nowIso,
      }),
    )

    const createdInputs: CreateMissionStageTaskInput[] = []
    const notifications: MissionRunnerNotification[] = []
    const scheduledRecycles: string[] = []
    const details = new Map<string, Record<string, unknown>>()
    let seq = 0

    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        createdInputs.push(input)
        seq += 1
        const chatId = `vtask-${seq}`
        await ensureChatDir(root, chatId)
        await writeChatMeta(root, {
          chatId,
          engine: 'agy',
          mode: 'bypassPermissions',
          kind: 'task',
          cwd: '/repo/starhive',
          projectPath: '/repo/starhive',
          createdAt: nowIso,
          updatedAt: nowIso,
          configRev: 0,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
        })
        return { chatId }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      notifyMissionEvent: ev => notifications.push(ev),
      scheduleStageTaskRecycle: ({ chatId }) => {
        scheduledRecycles.push(chatId)
      },
      now: () => new Date('2026-12-17T10:05:00.000Z'),
    })

    await runner.startMission(missionId)
    // s1 合并 -> 自动派发 __verify__（携带 stageKind: 'verify', workspaceMode: 'auto', fetchRemote: true）
    details.set('vtask-1', {
      chatId: 'vtask-1',
      changedFiles: ['packages/web/src/App.tsx'],
      remoteStatus: { pr: { number: 410, state: 'merged', url: 'https://github.com/org/repo/pull/410' } },
    })
    await runner.onTaskSignal({ chatId: 'vtask-1', event: 'pr_merged' })

    expect(createdInputs).toHaveLength(2)
    expect(createdInputs[1]?.stageKind).toBe('verify')
    expect(createdInputs[1]?.workspaceMode).toBe('auto')
    expect(createdInputs[1]?.fetchRemote).toBe(true)
    expect(createdInputs[1]?.prompt).toContain('等级：L3')

    // 首次验收发现 P1 缺陷 -> 判 FAIL，stage 标为 failed，Mission 暂停
    details.set('vtask-2', {
      chatId: 'vtask-2',
      turnState: 'idle',
      lastAssistantText: [
        '发现回归缺陷。',
        '```starhive-verify-verdict',
        JSON.stringify({
          verdict: 'fail',
          tier: 'L3',
          summary: 'E2E 交互回归失败',
          checks: [{ name: 'playwright', status: 'fail', evidence: 'button click timeout' }],
          findings: [{ severity: 'P1', title: '按钮无响应', detail: '点击提交未触发请求', file: 'packages/web/src/App.tsx' }],
        }),
        '```',
      ].join('\n'),
    })
    await runner.onTaskSignal({ chatId: 'vtask-2', event: 'completed' })

    const pausedLedger = await readMissionLedger(root, missionId)
    expect(pausedLedger?.phase).toBe('paused')
    const failedVerify = pausedLedger?.stages?.find(s => s.id === '__verify__')
    expect(failedVerify?.status).toBe('failed')
    expect(failedVerify?.artifacts?.verifyResult?.verdict).toBe('fail')
    expect(failedVerify?.artifacts?.verifyResult?.findings[0]?.severity).toBe('P1')
    expect(notifications.some(n => n.kind === 'mission_paused')).toBe(true)

    // 人工/Plan 修复后 resume -> 重跑 __verify__，本次 PASS -> Mission completed + 调度回收验收子任务
    await runner.resumeMission(missionId, { retryFailedStages: true })
    expect(createdInputs).toHaveLength(3)
    details.set('vtask-3', {
      chatId: 'vtask-3',
      turnState: 'idle',
      lastAssistantText: [
        '复验全部通过。',
        '```starhive-verify-verdict',
        JSON.stringify({
          verdict: 'pass',
          tier: 'L3',
          summary: 'L1/L2/L3 验收全部通过',
          checks: [{ name: 'playwright', status: 'pass', evidence: 'all passed' }],
          findings: [{ severity: 'P2', title: '文案微调', detail: '建议优化提示文案' }],
        }),
        '```',
      ].join('\n'),
    })
    await runner.onTaskSignal({ chatId: 'vtask-3', event: 'completed' })

    const doneLedger = await readMissionLedger(root, missionId)
    expect(doneLedger?.phase).toBe('completed')
    expect(doneLedger?.finalSummary?.summary).toContain('验收 L3 PASS')
    expect(doneLedger?.finalSummary?.deliverables.some(d => d.includes('PR #410'))).toBe(true)
    expect(scheduledRecycles).toContain('vtask-3')
  })

  it('handles interrupted turn_state Fail-Closed in reconcile, releases INPLACE_LOCKED waiters, pauses mission, and surfaces stage_stalled without killing task', async () => {
    const root = makeTempRoot()
    const missionId = 'mission-interrupted-1'
    const nowIso = '2026-12-27T08:00:00.000Z'

    // 1. reconcile.ts: isTaskActive only recognizes running; interrupted fails closed (never passes verify via draftText)
    const verifyStage = {
      id: '__verify__',
      kind: 'verify' as const,
      title: '自动验收',
      prompt: 'verify',
      projectPath: '/repo/demo',
      dependsOn: [],
      advanceOn: 'completed' as const,
      status: 'running' as const,
      chatId: 'task-verify-1',
      failureCount: 0,
      updatedAt: nowIso,
    }
    const interruptedDetail = {
      chatId: 'task-verify-1',
      turnState: 'interrupted',
      lastAssistantText: '```starhive-verify-verdict\n{"verdict":"pass","tier":"L3","summary":"draft only","checks":[{"name":"e2e","status":"pass","evidence":"ok"}],"findings":[]}\n```',
    }
    expect(extractReconcileSignal(verifyStage, interruptedDetail)).toEqual({
      chatId: 'task-verify-1',
      event: 'error',
      reason: '阶段子任务已中断（interrupted），未正常完成',
      terminal: true,
    })
    const decidedNoRetry = decideStageAfterReconcile({
      stage: verifyStage,
      detail: interruptedDetail,
      retryFailed: false,
      nowIso,
    })
    expect(decidedNoRetry.stage.status).toBe('failed')
    expect(decidedNoRetry.blockingPauseReason).toContain('interrupted')
    const decidedRetry = decideStageAfterReconcile({
      stage: verifyStage,
      detail: interruptedDetail,
      retryFailed: true,
      nowIso,
    })
    expect(decidedRetry.stage.status).toBe('pending')
    expect(decidedRetry.stage.chatId).toBeUndefined()

    // 2. MissionRunner: onTaskStalled emits stage_stalled without killing/failing stage; onChatEvent(interrupted) pauses mission and releases INPLACE_LOCKED waiter
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证 interrupted 与 stall 旁路告警',
        maxStageFailures: 3,
        stages: [
          { id: 's1', title: '阶段一', prompt: 'p1', projectPath: '/repo/demo', advanceOn: 'completed' },
          { id: 's2', title: '阶段二', prompt: 'p2', projectPath: '/repo/demo', advanceOn: 'completed' },
        ],
        nowIso,
      }),
    )
    const notifications: MissionRunnerNotification[] = []
    const stopTask = vi.fn(async () => undefined)
    let createCalls = 0
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        createCalls += 1
        if (input.stageId === 's2' && createCalls === 2) {
          throw new Error('INPLACE_LOCKED:holder-chat-9:占用任务')
        }
        return { chatId: `task-${input.stageId}-${createCalls}` }
      },
      getTaskDetail: async chatId => ({ chatId, turnState: 'running' }),
      stopTask,
      notifyMissionEvent: ev => notifications.push(ev),
      now: () => new Date('2026-12-27T08:05:00.000Z'),
    })

    await runner.startMission(missionId)
    // s1 running (task-s1-1), s2 waiting on INPLACE_LOCKED holder-chat-9
    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('running')
    expect(ledger?.stages?.[1]?.waitingHolderChatId).toBe('holder-chat-9')

    // onTaskStalled surfaces stage_stalled without killing or failing s1
    await runner.onTaskStalled({
      chatId: 'task-s1-1',
      turnId: 't1',
      title: '阶段一',
      engine: 'agy',
      projectPath: '/repo/demo',
      runningSince: '2026-12-27T07:30:00.000Z',
      lastActivityAt: '2026-12-27T07:43:00.000Z',
      stalledSince: '2026-12-27T08:03:00.000Z',
      silentMs: 20 * 60_000,
      activeToolSummary: 'run_command: npx playwright --version',
    })
    expect(stopTask).not.toHaveBeenCalled()
    expect(notifications.some(n => n.kind === 'stage_stalled' && n.stageId === 's1' && n.summary.includes('npx playwright --version'))).toBe(true)
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('running')

    // holder-chat-9 emits turn_state: interrupted -> releases INPLACE_LOCKED waiter and dispatches s2
    await runner.onChatEvent({ chatId: 'holder-chat-9', seq: 5, event: { type: 'turn_state', state: 'interrupted', reason: 'host_restart' } })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[1]?.status).toBe('running')
    expect(ledger?.stages?.[1]?.chatId).toBe('task-s2-3')

    // task-s1-1 emits turn_state: interrupted -> immediately marks s1 failed & pauses mission despite maxStageFailures=3
    await runner.onChatEvent({ chatId: 'task-s1-1', seq: 9, event: { type: 'turn_state', state: 'interrupted', reason: 'host_restart' } })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.status).toBe('failed')
    expect(ledger?.stages?.[0]?.errorReason).toContain('host_restart')
    expect(notifications.some(n => n.kind === 'mission_paused' && n.stageId === 's1')).toBe(true)
  })

  it('有效空闲门控：后台任务活跃期间 idle 不提前终结或释放锁，tool_call 终态归零后自动推进，且恢复对账透传 RTM 门禁', async () => {
    const root = makeTempRoot()
    const missionId = 'miss-effective-idle'
    const nowIso = '2026-12-28T10:00:00.000Z'
    const acList = [
      { id: 'AC-1', summary: '必达验收项', ownerStageId: 's1', verifyKind: 'unit' as const, mandatory: true },
    ]
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证有效空闲门控与恢复对账 RTM',
        acceptanceCriteria: acList,
        stages: [
          { id: 's1', title: '阶段一', prompt: 'p1', projectPath: '/repo/demo', advanceOn: 'completed' },
          { id: 's2', title: '阶段二', prompt: 'p2', projectPath: '/repo/demo', advanceOn: 'completed' },
        ],
        nowIso,
      }),
    )

    let s1Bg = 1
    let holderBg = 1
    let createCalls = 0
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        createCalls += 1
        if (input.stageId === 's2' && createCalls === 2) {
          throw new Error('INPLACE_LOCKED:holder-bg:后台占用任务')
        }
        return { chatId: `task-${input.stageId}-${createCalls}` }
      },
      getTaskDetail: async chatId => {
        if (chatId === 'holder-bg') return { chatId, turnState: 'idle', runningBgTasks: holderBg }
        return { chatId, turnState: 'idle', runningSubagents: s1Bg, lastAssistantText: 'done' }
      },
      now: () => new Date(nowIso),
    })

    await runner.startMission(missionId)
    // 1) holder-bg 发 idle 但仍有后台任务 -> 不释放 INPLACE_LOCKED；tool_call 终态归零后才释放并派发 s2
    await runner.onChatEvent({ chatId: 'holder-bg', seq: 1, event: { type: 'turn_state', state: 'idle' } })
    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[1]?.waitingHolderChatId).toBe('holder-bg')
    holderBg = 0
    await runner.onChatEvent({
      chatId: 'holder-bg',
      seq: 2,
      event: { type: 'tool_call', id: 'bg-1', name: 'run_command', status: 'succeeded', summary: '后台命令完成' },
    })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[1]?.status).toBe('running')

    // 2) task-s1-1 发 idle 但仍有 runningSubagents=1 -> 入口直接拦截不派发 onTaskSignal(completed)；tool_call 终态归零后自动补发 completed
    const signalSpy = vi.spyOn(runner, 'onTaskSignal')
    await runner.onChatEvent({ chatId: 'task-s1-1', seq: 3, event: { type: 'turn_state', state: 'idle' } })
    expect(signalSpy).not.toHaveBeenCalled()
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('running')
    s1Bg = 0
    await runner.onChatEvent({
      chatId: 'task-s1-1',
      seq: 4,
      event: { type: 'tool_call', id: 'sub-1', name: 'invoke_subagent', status: 'succeeded', summary: '子代理完成' },
    })
    expect(signalSpy).toHaveBeenCalledWith({ chatId: 'task-s1-1', event: 'completed' })
    signalSpy.mockRestore()
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('completed')

    // 3) 恢复对账：有后台任务时不误判 completed；verify 对账透传 acceptanceCriteria 严格执行 RTM Fail-Closed
    const verifyStage = {
      id: '__verify__',
      kind: 'verify' as const,
      title: '终态验收',
      prompt: 'verify',
      projectPath: '/repo/demo',
      dependsOn: ['s1'],
      advanceOn: 'completed' as const,
      status: 'running' as const,
      chatId: 'task-v-1',
      failureCount: 0,
      updatedAt: nowIso,
    }
    expect(extractReconcileSignal(verifyStage, { chatId: 'task-v-1', turnState: 'idle', runningSubagents: 1 })).toBeNull()
    const stillActive = decideStageAfterReconcile({
      stage: verifyStage,
      detail: { chatId: 'task-v-1', turnState: 'idle', runningSubagents: 1 },
      retryFailed: false,
      acceptanceCriteria: acList,
      nowIso,
    })
    expect(stillActive.stage.status).toBe('running')

    const missingRtmVerdict = decideStageAfterReconcile({
      stage: verifyStage,
      detail: {
        chatId: 'task-v-1',
        turnState: 'idle',
        lastAssistantText: '```starhive-verify-verdict\n{"verdict":"pass","tier":"L2","summary":"ok","checks":[{"name":"test","status":"pass","evidence":"ok"}],"findings":[]}\n```',
      },
      retryFailed: false,
      acceptanceCriteria: acList,
      nowIso,
    })
    expect(missingRtmVerdict.stage.status).toBe('failed')
    expect(missingRtmVerdict.blockingPauseReason).toContain('criteriaResults')

    // 4) verifyStageBuilder 提示词包含同步执行与末尾紧凑 JSON 护栏
    const prompt = buildVerifyStagePrompt({ ledger: ledger!, stage: verifyStage })
    expect(prompt).toContain('同步执行全部验收命令')
    expect(prompt).toContain('紧凑 JSON')
  })

  it('blocks premature __verify__ on open PR even if advanceOn=completed, and backs off on remote base replication lag without consuming budget', async () => {
    const root = makeTempRoot()
    let nowMs = Date.parse('2026-12-20T10:00:00.000Z')
    const missionId = 'mission-defect-a'

    // 1) 即便前置阶段误配 advanceOn='completed'，存在 open PR 时绝不提前放行 __verify__
    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '验证 Defect A 门禁与基线对齐',
        stages: [
          { id: 'w1', title: 'Wave 1', prompt: 'p1', projectPath: '/repo/demo', advanceOn: 'completed', baseRef: 'release/v2' },
          { id: '__verify__', kind: 'verify', title: '终态验收', prompt: 'verify', projectPath: '/repo/demo', dependsOn: ['w1'], advanceOn: 'completed' },
        ],
        nowIso: new Date(nowMs).toISOString(),
      }),
    )

    const dispatched: CreateMissionStageTaskInput[] = []
    const details = new Map<string, Record<string, unknown>>()
    const notifications: MissionRunnerNotification[] = []
    let alignAttempts = 0
    let alignShouldSucceed = false
    let seq = 0

    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        dispatched.push(input)
        seq += 1
        return { chatId: `da-task-${seq}`, branch: `task/${input.stageId}` }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      inspectProject: async () => ({ vcsKind: 'git-remote' as const, defaultBranch: 'main' }),
      verifyRemoteBaseAlignment: async req => {
        alignAttempts += 1
        if (alignShouldSucceed) return { aligned: true, resolvedHeadSha: req.requiredShas[0] ?? 'head' }
        return { aligned: false, missingShas: [...req.requiredShas] }
      },
      notifyMissionEvent: ev => notifications.push(ev),
      now: () => new Date(nowMs),
    })

    // startMission 对 git-remote + worktree + advanceOn='completed' 直接 BAD_REQUEST 拒单
    await expect(runner.startMission(missionId)).rejects.toThrow(/advanceOn="completed"/)

    // 模拟历史账本中已有运行中阶段（advanceOn='completed' 但存在 open PR）
    const manualLedger = await readMissionLedger(root, missionId)
    manualLedger!.phase = 'running'
    manualLedger!.stages![0] = { ...manualLedger!.stages![0]!, status: 'running', chatId: 'da-task-1' }
    await writeMissionLedger(root, missionId, manualLedger!)
    await runner.recoverOnStart()

    // open PR 收到 idle/completed 信号 -> 转 pr_open，严禁提前派发 __verify__
    details.set('da-task-1', {
      turnState: 'idle',
      remoteStatus: { baseBranch: 'release/v2', pr: { number: 801, state: 'open', draft: false }, ci: { state: 'pending', total: 1, passed: 0, failed: 0, pending: 1, checks: [] }, mergedIntoBase: false },
    })
    await runner.onTaskSignal({ chatId: 'da-task-1', event: 'completed' })
    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('pr_open')
    expect(dispatched).toHaveLength(0)

    // PR 真正合并并携带 mergeCommitSha -> 首次基线未对齐（replication lag）：不建子任务、不扣预算、进入 waiting_trigger
    details.set('da-task-1', {
      turnState: 'idle',
      remoteStatus: {
        baseBranch: 'release/v2',
        pr: { number: 801, state: 'merged', draft: false, mergeCommitSha: 'abcdef1234567890' },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
      },
    })
    await runner.onTaskSignal({ chatId: 'da-task-1', event: 'pr_merged' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.stages?.[0]?.status).toBe('merged')
    expect(ledger?.stages?.[0]?.artifacts?.mergeCommitSha).toBe('abcdef1234567890')
    expect(ledger?.phase).toBe('waiting_trigger')
    expect(ledger?.budget.childTasksCreated).toBe(0)
    expect(dispatched).toHaveLength(0)
    expect(alignAttempts).toBe(1)

    // 第 2 次唤醒后远端基线已对齐 -> 成功派发 __verify__，继承 baseRef='release/v2' 且 strictFetch=true
    alignShouldSucceed = true
    nowMs += 6_000
    await runner.handleMissionWakeup(missionId, '__verify__', '远端基线同步退避重试')
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]).toMatchObject({ stageId: '__verify__', baseRef: 'release/v2', fetchRemote: true, strictFetch: true })

    // 2) 连续 3 次基线未对齐超限 -> Fail-Closed 暂停，0 子任务消耗
    const failId = 'mission-defect-a-lag-fail'
    await writeMissionLedger(
      root,
      failId,
      {
        ...createInitialMissionLedger({
          goal: '基线超限熔断',
          stages: [
            { id: 'w1', title: 'Wave 1', prompt: 'p1', projectPath: '/repo/demo', advanceOn: 'pr_merged', baseRef: 'main' },
            { id: '__verify__', kind: 'verify', title: '终态验收', prompt: 'verify', projectPath: '/repo/demo', dependsOn: ['w1'], advanceOn: 'completed' },
          ],
          nowIso: new Date(nowMs).toISOString(),
        }),
        phase: 'running',
        stages: [
          {
            id: 'w1', title: 'Wave 1', prompt: 'p1', projectPath: '/repo/demo', dependsOn: [], status: 'merged', advanceOn: 'pr_merged', baseRef: 'main',
            artifacts: { prNumber: 802, prState: 'merged', mergeCommitSha: '1122334455667788' }, failureCount: 0, updatedAt: new Date(nowMs).toISOString(),
          },
          {
            id: '__verify__', kind: 'verify', title: '终态验收', prompt: 'verify', projectPath: '/repo/demo', dependsOn: ['w1'], status: 'pending', advanceOn: 'completed', failureCount: 0, updatedAt: new Date(nowMs).toISOString(),
          },
        ],
      },
    )
    alignShouldSucceed = false
    const failRunner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => { dispatched.push(input); return { chatId: 'never' } },
      getTaskDetail: async () => null,
      inspectProject: async () => ({ vcsKind: 'git-remote' as const, defaultBranch: 'main' }),
      verifyRemoteBaseAlignment: async req => ({ aligned: false, missingShas: [...req.requiredShas] }),
      notifyMissionEvent: ev => notifications.push(ev),
      now: () => new Date(nowMs),
    })
    await failRunner.recoverOnStart() // attempt 1 -> wait
    await failRunner.handleMissionWakeup(failId, '__verify__') // attempt 2 -> wait
    await failRunner.handleMissionWakeup(failId, '__verify__') // attempt 3 -> wait
    await failRunner.handleMissionWakeup(failId, '__verify__') // attempt 4 -> pause Fail-Closed
    const failLedger = await readMissionLedger(root, failId)
    expect(failLedger?.phase).toBe('paused')
    expect(failLedger?.pausedReason).toContain('连续 3 次重试后仍未对齐')
    expect(failLedger?.budget.childTasksCreated).toBe(0)
    expect(notifications.some(n => n.missionChatId === failId && n.kind === 'mission_paused')).toBe(true)
    runner.stop()
    failRunner.stop()
  })

  it.each([
    {
      name: 'B1: verify-fix-1 True No-op (dirtyFiles=0, aheadOfBase=0, isAncestorOfBase=true) -> skipped + noOp + recycle + rerun __verify__',
      stageId: 'verify-fix-1',
      snapshot: { dirtyFiles: 0, aheadOfBase: 0, isAncestorOfBase: true, unpushedCommits: 0 },
      expectedStageStatus: 'skipped' as const,
      expectedPhase: 'running' as const,
      expectVerifyRerun: true,
    },
    {
      name: 'B2: verify-fix-1 dirtyFiles=2 without PR -> Fail-Closed pause',
      stageId: 'verify-fix-1',
      snapshot: { dirtyFiles: 2, aheadOfBase: 0, isAncestorOfBase: true, unpushedCommits: 0 },
      expectedStageStatus: 'paused' as const,
      expectedPhase: 'paused' as const,
      expectVerifyRerun: false,
    },
    {
      name: 'B2: verify-fix-1 aheadOfBase=1 without PR -> Fail-Closed pause',
      stageId: 'verify-fix-1',
      snapshot: { dirtyFiles: 0, aheadOfBase: 1, isAncestorOfBase: false, unpushedCommits: 1 },
      expectedStageStatus: 'paused' as const,
      expectedPhase: 'paused' as const,
      expectVerifyRerun: false,
    },
    {
      name: 'B3: normal execute pr_merged zero-diff without PR -> Fail-Closed pause',
      stageId: 'w1',
      snapshot: { dirtyFiles: 0, aheadOfBase: 0, isAncestorOfBase: true, unpushedCommits: 0 },
      expectedStageStatus: 'paused' as const,
      expectedPhase: 'paused' as const,
      expectVerifyRerun: false,
    },
    {
      name: 'B3: normal execute pr_merged dirty changes without PR -> Fail-Closed pause',
      stageId: 'w1',
      snapshot: { dirtyFiles: 1, aheadOfBase: 1, isAncestorOfBase: false, unpushedCommits: 1 },
      expectedStageStatus: 'paused' as const,
      expectedPhase: 'paused' as const,
      expectVerifyRerun: false,
    },
  ])('$name', async ({ stageId, snapshot, expectedStageStatus, expectedPhase, expectVerifyRerun }) => {
    const root = makeTempRoot()
    const nowIso = '2026-12-20T11:00:00.000Z'
    const missionId = `mission-b-${stageId}-${snapshot.dirtyFiles}-${snapshot.aheadOfBase}`
    const stageChatId = `chat-${stageId}`

    await ensureChatDir(root, stageChatId)
    await writeChatMeta(root, {
      chatId: stageChatId,
      engine: 'agy',
      cwd: '/wt/demo',
      mode: 'bypassPermissions',
      kind: 'task',
      projectPath: '/repo/demo',
      recyclePolicy: 'on_merged',
      createdAt: nowIso,
      updatedAt: nowIso,
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })

    const ledgerInit = createInitialMissionLedger({
      goal: '验证 Defect B 三分叉状态机',
      verificationPolicy: { mode: 'auto', onFail: 'auto_fix', maxFixRounds: 2 },
      stages: [
        { id: stageId, title: `阶段 ${stageId}`, prompt: 'p', projectPath: '/repo/demo', advanceOn: 'pr_merged' },
        { id: '__verify__', kind: 'verify', title: '终态验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: [stageId], advanceOn: 'completed' },
      ],
      nowIso,
    })
    ledgerInit.phase = 'running'
    ledgerInit.stages![0] = { ...ledgerInit.stages![0]!, status: 'running', chatId: stageChatId }
    await writeMissionLedger(root, missionId, ledgerInit)

    const dispatched: CreateMissionStageTaskInput[] = []
    const recycled: string[] = []
    const notifications: MissionRunnerNotification[] = []
    const details = new Map<string, Record<string, unknown>>([
      [stageChatId, { chatId: stageChatId, turnState: 'idle', gitDeliverySnapshot: snapshot }],
    ])

    const runner = new MissionRunner({
      brokerRoot: root,
      idleNoPrDebounceMs: 0,
      createStageTask: async input => {
        dispatched.push(input)
        return { chatId: 'rerun-verify-chat' }
      },
      getTaskDetail: async chatId => details.get(chatId) ?? null,
      refreshTaskRemoteStatus: async () => null,
      scheduleStageTaskRecycle: ({ chatId }) => { recycled.push(chatId) },
      notifyMissionEvent: ev => notifications.push(ev),
      now: () => new Date(nowIso),
    })

    await runner.recoverOnStart() // 顺带验证重启对账立刻解除死锁，不再死等 pr_merged
    const updated = await readMissionLedger(root, missionId)
    expect(updated?.stages?.[0]?.status).toBe(expectedStageStatus)
    expect(updated?.phase).toBe(expectedPhase)

    if (expectVerifyRerun) {
      expect(updated?.stages?.[0]?.artifacts?.noOp).toBe(true)
      expect(dispatched.map(d => d.stageId)).toEqual(['__verify__'])
      expect(recycled).toContain(stageChatId)
      expect((await readChatMeta(root, stageChatId))?.recyclePolicy).toBe('on_stage_done')

      // 重跑 __verify__ 再次失败 -> 命中 noOp 反循环保护，直接 pause 禁止派生 verify-fix-2
      details.set('rerun-verify-chat', {
        turnState: 'idle',
        lastAssistantText: '```starhive-verify-verdict\n{"verdict":"fail","tier":"L2","summary":"仍失败","checks":[{"name":"test","status":"fail","evidence":"err"}],"findings":[{"severity":"P1","title":"bug","detail":"still failing"}]}\n```',
      })
      await runner.onTaskSignal({ chatId: 'rerun-verify-chat', event: 'completed' })
      const afterLoopGuard = await readMissionLedger(root, missionId)
      expect(afterLoopGuard?.phase).toBe('paused')
      expect(afterLoopGuard?.pausedReason).toContain('反循环保护')
      expect(afterLoopGuard?.stages?.some(s => s.id === 'verify-fix-2')).toBe(false)
    } else {
      expect(dispatched).toHaveLength(0)
      expect(notifications.some(n => n.kind === 'mission_paused')).toBe(true)
    }
    runner.stop()
  })

  it('handles idle-then-open-PR race, SCM rate limit retry, periodic Watchdog tick, and resumeMission reconciliation without false pause', async () => {
    const root = makeTempRoot()
    let nowMs = Date.parse('2026-12-20T12:00:00.000Z')
    const missionId = 'mission-watchdog-race'
    const baseLedger = createInitialMissionLedger({
      goal: '验证竞态、限流与看门狗兜底',
      stages: [
        { id: 'verify-fix-1', title: '修复 1', prompt: 'p', projectPath: '/repo/demo', advanceOn: 'pr_merged' },
        { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['verify-fix-1'], advanceOn: 'completed' },
      ],
      nowIso: new Date(nowMs).toISOString(),
    })
    baseLedger.phase = 'running'
    baseLedger.stages![0] = { ...baseLedger.stages![0]!, status: 'running', chatId: 'race-chat-1' }
    await writeMissionLedger(root, missionId, baseLedger)

    let remoteOverride: Record<string, unknown> | null = {
      provider: 'github', host: 'github.com', ownerRepo: 'o/r', branch: 'b', baseBranch: 'main',
      pr: { number: 901, title: 'PR', url: 'https://github.com/o/r/pull/901', state: 'open', draft: false },
      ci: { state: 'pending', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false, syncedAt: new Date(nowMs).toISOString(),
    }
    const details = new Map<string, Record<string, unknown>>([
      ['race-chat-1', { chatId: 'race-chat-1', turnState: 'idle', gitDeliverySnapshot: { dirtyFiles: 0, aheadOfBase: 0, isAncestorOfBase: true, unpushedCommits: 0 } }],
    ])
    const dispatched: CreateMissionStageTaskInput[] = []

    const runner = new MissionRunner({
      brokerRoot: root,
      idleNoPrDebounceMs: 20_000,
      idleNoPrWatchdogGraceMs: 60_000,
      createStageTask: async input => { dispatched.push(input); return { chatId: 'v-after-wd' } },
      getTaskDetail: async id => details.get(id) ?? null,
      refreshTaskRemoteStatus: async () => remoteOverride as never,
      now: () => new Date(nowMs),
    })

    // 1) idle 后远端刷新发现 open PR -> 转 pr_open 不误暂停
    await runner.recoverOnStart()
    expect((await readMissionLedger(root, missionId))?.stages?.[0]?.status).toBe('pr_open')

    // 2) 重置为 running + 无 PR 且命中 rateLimitedUntil -> 延后复检不误暂停
    const rlLedger = (await readMissionLedger(root, missionId))!
    rlLedger.stages![0] = { ...rlLedger.stages![0]!, status: 'running', artifacts: undefined }
    await writeMissionLedger(root, missionId, rlLedger)
    remoteOverride = {
      provider: 'github', host: 'github.com', ownerRepo: 'o/r', branch: 'b', baseBranch: 'main',
      ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false, syncedAt: new Date(nowMs).toISOString(),
      rateLimitedUntil: new Date(nowMs + 120_000).toISOString(),
    }
    await runner.onTaskSignal({ chatId: 'race-chat-1', event: 'completed', skipDebounce: true })
    expect((await readMissionLedger(root, missionId))?.phase).toBe('running')
    expect((await readMissionLedger(root, missionId))?.stages?.[0]?.status).toBe('running')

    // 3) 限流解除后，通过 0-Token 周期 Watchdog（宽限期 60s）自动解锁 no-op 并重跑 __verify__
    remoteOverride = null
    await runner.runIdleNoPrWatchdogTick() // t=0 首次观测 idle
    expect((await readMissionLedger(root, missionId))?.stages?.[0]?.status).toBe('running')
    nowMs += 61_000
    await runner.runIdleNoPrWatchdogTick() // t=61s 超宽限期触发复检 -> B1 skipped + 派发 __verify__
    const afterWd = await readMissionLedger(root, missionId)
    expect(afterWd?.stages?.[0]?.status).toBe('skipped')
    expect(afterWd?.stages?.[0]?.artifacts?.noOp).toBe(true)
    expect(dispatched.map(d => d.stageId)).toEqual(['__verify__'])

    // 4) resumeMission 对账同样识别 stuck running + idle no-op 并解锁
    const resId = 'mission-resume-noop'
    const resLedger = createInitialMissionLedger({
      goal: 'resumeMission 对账解锁 no-op',
      stages: [
        { id: 'verify-fix-1', title: '修复 1', prompt: 'p', projectPath: '/repo/demo', advanceOn: 'pr_merged' },
        { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['verify-fix-1'], advanceOn: 'completed' },
      ],
      nowIso: new Date(nowMs).toISOString(),
    })
    resLedger.phase = 'paused'
    resLedger.stages![0] = { ...resLedger.stages![0]!, status: 'running', chatId: 'race-chat-1' }
    await writeMissionLedger(root, resId, resLedger)
    const resumed = await runner.resumeMission(resId)
    expect(resumed.stages?.[0]?.status).toBe('skipped')
    expect(resumed.stages?.[0]?.artifacts?.noOp).toBe(true)
    expect(resumed.stages?.[1]?.status).toBe('running')
    runner.stop()
  })
})
