import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import {
  createInitialMissionLedger,
  readMissionLedger,
  writeMissionLedger,
} from '../chat/storage/missionStore.js'
import {
  MissionRunner,
  type CreateMissionStageTaskInput,
  type MissionRunnerNotification,
} from './index.js'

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
    const runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async () => ({ chatId: `guard-t-${++seq}` }),
      getTaskDetail: async chatId => ({ chatId, lastAssistantText: 'ok' }),
      notifyMissionEvent: ev => notifications.push(ev),
    })

    await runner.startMission(missionId)
    expect(seq).toBe(1)

    // 1) 命中高危降级 Draft -> 立即熔断暂停，不推进下游
    await runner.onTaskRemoteStatus('guard-t-1', {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/repo',
      branch: 'task/s1',
      baseBranch: 'master',
      pr: { number: 10, title: 't', url: 'https://github.com/org/repo/pull/10', state: 'open', draft: true },
      ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false,
      delivery: {
        phase: 'paused',
        policy: {
          autoMerge: false,
          mergeMethod: 'squash',
          autoFixCi: true,
          autoResolveConflict: true,
          conflictStrategy: 'merge',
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
    })

    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.pausedReason).toContain('命中高危路径')
    expect(ledger?.stages?.[0]?.status).toBe('paused')
    expect(notifications.some(n => n.kind === 'mission_paused')).toBe(true)

    // 2) 断点续跑 -> 重置 s1 为 pending 并重新派发
    await runner.resumeMission(missionId)
    expect(seq).toBe(2)

    // 3) 连续失败达到阈值（2次）-> 熔断暂停，不无限重试
    await runner.onTaskSignal({ chatId: 'guard-t-2', event: 'error', reason: '单测超时' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('running')
    expect(ledger?.stages?.[0]?.failureCount).toBe(1)

    await runner.onTaskSignal({ chatId: 'guard-t-2', event: 'error', reason: '再次失败' })
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.status).toBe('failed')
    expect(ledger?.stages?.[0]?.failureCount).toBe(2)

    // 4) 跳过 s1 并续跑 -> 直接派发 s2
    await runner.skipStage(missionId, 's1', '人工确认跳过')
    await runner.resumeMission(missionId)
    expect(seq).toBe(3)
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
    expect(stopTask).toHaveBeenCalledWith('guard-t-3', undefined)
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
})
