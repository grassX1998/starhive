import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createInitialMissionLedger, readMissionLedger, writeMissionLedger } from '../chat/storage/missionStore.js'
import { TaskTriggerEngine } from '../hostAgent/triggerEngine.js'
import { TaskTriggerStore } from '../hostAgent/triggerStore.js'
import { extractStageArtifactsFromDetail } from './contextBuilder.js'
import { computeMissionProgress } from './ledgerTransitions.js'
import { MissionRunner } from './missionRunner.js'
import { computeInplaceBackoffMs, computeNextTimeGateDueAt } from './timeGate.js'
import type { CreateMissionStageTaskInput } from './types.js'

describe('computeNextTimeGateDueAt & computeInplaceBackoffMs', () => {
  it.each([
    {
      name: 'notBefore in the past passes immediately',
      timeGate: { notBefore: '2026-12-26T09:00:00.000Z' },
      now: '2026-12-26T10:00:00.000Z',
      expected: null,
    },
    {
      name: 'notBefore in the future returns notBefore ISO',
      timeGate: { notBefore: '2026-12-26T12:30:00.000Z' },
      now: '2026-12-26T10:00:00.000Z',
      expected: '2026-12-26T12:30:00.000Z',
    },
    {
      name: 'same-day allowedWindow inside window passes immediately',
      timeGate: { allowedWindow: { startHour: 9, endHour: 17, timezone: 'UTC' } },
      now: '2026-12-26T11:15:00.000Z',
      expected: null,
    },
    {
      name: 'same-day allowedWindow before window waits until startHour',
      timeGate: { allowedWindow: { startHour: 9, endHour: 17, timezone: 'UTC' } },
      now: '2026-12-26T06:20:00.000Z',
      expected: '2026-12-26T09:00:00.000Z',
    },
    {
      name: 'cross-midnight allowedWindow (22..6 UTC) allows 23:30 and 03:00, waits from 10:00 to 22:00',
      timeGate: { allowedWindow: { startHour: 22, endHour: 6, timezone: 'UTC' } },
      now: '2026-12-26T23:30:00.000Z',
      expected: null,
    },
    {
      name: 'cross-midnight allowedWindow (22..6 UTC) waits from 10:00 to 22:00',
      timeGate: { allowedWindow: { startHour: 22, endHour: 6, timezone: 'UTC' } },
      now: '2026-12-26T10:00:00.000Z',
      expected: '2026-12-26T22:00:00.000Z',
    },
    {
      name: 'respects IANA timezone Asia/Shanghai (+08:00) and daysOfWeek (Mon=1)',
      // 2026-12-26 is Saturday; next Monday in Asia/Shanghai at 09:00 is 2026-12-28T01:00:00.000Z
      timeGate: {
        allowedWindow: { startHour: 9, endHour: 18, timezone: 'Asia/Shanghai', daysOfWeek: [1] },
      },
      now: '2026-12-26T04:00:00.000Z',
      expected: '2026-12-28T01:00:00.000Z',
    },
    {
      name: 'combines notBefore and allowedWindow',
      timeGate: {
        notBefore: '2026-12-26T18:00:00.000Z',
        allowedWindow: { startHour: 22, endHour: 6, timezone: 'UTC' },
      },
      now: '2026-12-26T10:00:00.000Z',
      expected: '2026-12-26T22:00:00.000Z',
    },
  ])('$name', ({ timeGate, now, expected }) => {
    expect(computeNextTimeGateDueAt(timeGate, new Date(now))).toBe(expected)
  })

  it('caps INPLACE_LOCKED backoff between 30s and 300s', () => {
    expect(computeInplaceBackoffMs(1)).toBe(30_000)
    expect(computeInplaceBackoffMs(2)).toBe(60_000)
    expect(computeInplaceBackoffMs(3)).toBe(120_000)
    expect(computeInplaceBackoffMs(4)).toBe(240_000)
    expect(computeInplaceBackoffMs(5)).toBe(300_000)
    expect(computeInplaceBackoffMs(10)).toBe(300_000)
  })
})

describe('MissionRunner runtime E2E: time_gate & INPLACE_LOCKED auto-backoff', () => {
  let root: string

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'starhive-mission-tg-'))
  })

  afterEach(() => {
    rmSync(root, { recursive: true, force: true })
  })

  it('executes time_gate 0-Token with persistent TaskTriggerEngine timer, survives restart, and unlocks downstream stage', async () => {
    let clockMs = Date.parse('2026-12-26T10:00:00.000Z')
    const now = () => new Date(clockMs)
    const missionId = 'mission-tg-1'

    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '夜间窗口定时发布',
        nowIso: now().toISOString(),
        stages: [
          {
            id: 'gate',
            kind: 'time_gate',
            title: '等待 12:00Z 发布窗口',
            projectPath: '/repo/demo',
            timeGate: { notBefore: '2026-12-26T12:00:00.000Z', reason: '等待午间低峰' },
          },
          {
            id: 'deploy',
            title: '执行发布',
            prompt: '执行发布脚本',
            projectPath: '/repo/demo',
            dependsOn: ['gate'],
            advanceOn: 'completed',
          },
        ],
      }),
    )

    const dispatched: CreateMissionStageTaskInput[] = []
    const wakeBotEvents: unknown[] = []
    let activeRunner: MissionRunner | null = null

    const makeTriggerEngine = () =>
      new TaskTriggerEngine({
        store: new TaskTriggerStore(join(root, 'state', 'triggers'), { now }),
        getTaskDetail: async () => ({}),
        executeDirectAction: async action => {
          if (action.kind === 'wake_mission' && activeRunner !== null) {
            await activeRunner.handleMissionWakeup(action.missionChatId, action.stageId, action.reason)
          }
          return { summary: 'ok' }
        },
        publishWakeEvent: ev => {
          wakeBotEvents.push(ev)
        },
        now,
      })

    const makeRunner = (triggers: TaskTriggerEngine) =>
      new MissionRunner({
        brokerRoot: root,
        now,
        createStageTask: async input => {
          dispatched.push(input)
          return { chatId: `stage-task-${dispatched.length}` }
        },
        getTaskDetail: async () => ({ turnState: 'running' }),
        scheduleMissionWakeup: async req => {
          await triggers.upsertTrigger(
            {
              name: `Mission 定时唤醒 (${req.stageId})`,
              when:
                req.kind === 'timer'
                  ? { kind: 'timer', at: req.fireAt, misfirePolicy: 'fire_immediately' }
                  : { kind: 'task_event', target: { chatId: req.targetChatId! }, on: ['completed', 'archived', 'error'] },
              then: { kind: 'wake_mission', missionChatId: req.missionChatId, stageId: req.stageId, ...(req.reason ? { reason: req.reason } : {}) },
              onExpire: 'silent',
              ownerChatId: req.missionChatId,
              category: 'orchestrator',
              ...(req.idempotencyKey ? { idempotencyKey: req.idempotencyKey } : {}),
            },
            { origin: 'user' },
          )
        },
        cancelMissionWakeups: (id, stageId) => {
          for (const item of triggers.store.listPending()) {
            if (item.ownerChatId === id && (stageId === undefined || (item.then.kind === 'wake_mission' && item.then.stageId === stageId))) {
              triggers.cancelTriggers({ triggerId: item.id, reason: 'cleanup' })
            }
          }
        },
      })

    const triggers1 = makeTriggerEngine()
    const runner1 = makeRunner(triggers1)
    activeRunner = runner1

    const started = await runner1.startMission(missionId)
    expect(started.phase).toBe('waiting_trigger')
    expect(started.budget.childTasksCreated).toBe(0)
    expect(computeMissionProgress(started).activeChildCount).toBe(0)
    expect(dispatched).toHaveLength(0)
    const gateStage = started.stages?.find(s => s.id === 'gate')
    expect(gateStage?.status).toBe('running')
    expect(gateStage?.chatId).toBeUndefined()
    expect(gateStage?.waitingUntil).toBe('2026-12-26T12:00:00.000Z')
    expect(triggers1.store.listPending()).toHaveLength(1)

    // 模拟 Broker 重启：重新实例化 TaskTriggerEngine 与 MissionRunner
    runner1.stop()
    const triggers2 = makeTriggerEngine()
    const runner2 = makeRunner(triggers2)
    activeRunner = runner2
    await runner2.recoverOnStart()

    // 未到点前不应拉起任何任务
    clockMs = Date.parse('2026-12-26T11:30:00.000Z')
    await triggers2.tick()
    expect(dispatched).toHaveLength(0)

    // 到点后 0-Token 触发，不唤醒 Bot LLM，完成 gate 并派发 deploy
    clockMs = Date.parse('2026-12-26T12:00:05.000Z')
    await triggers2.tick()

    expect(wakeBotEvents).toHaveLength(0)
    expect(dispatched).toHaveLength(1)
    expect(dispatched[0]?.stageId).toBe('deploy')
    const afterWake = await readMissionLedger(root, missionId)
    expect(afterWake?.phase).toBe('running')
    expect(afterWake?.budget.childTasksCreated).toBe(1)
    expect(afterWake?.stages?.find(s => s.id === 'gate')?.status).toBe('completed')
    expect(afterWake?.stages?.find(s => s.id === 'gate')?.waitingUntil).toBeUndefined()
    expect(afterWake?.stages?.find(s => s.id === 'deploy')?.status).toBe('running')
    expect(computeMissionProgress(afterWake!).activeChildCount).toBe(1)
    runner2.stop()
  })

  it('backs off on INPLACE_LOCKED without marking failed or incrementing failureCount, and retries on holder release', async () => {
    let clockMs = Date.parse('2026-12-26T10:00:00.000Z')
    const now = () => new Date(clockMs)
    const missionId = 'mission-lock-1'

    await writeMissionLedger(
      root,
      missionId,
      createInitialMissionLedger({
        goal: '非 Git 原地任务自动退避',
        nowIso: now().toISOString(),
        stages: [
          {
            id: 's1',
            title: '原地编辑文档',
            prompt: '更新目录内文档',
            projectPath: '/non-git/docs',
            workspaceMode: 'inplace',
            advanceOn: 'completed',
          },
        ],
      }),
    )

    let lockHeld = true
    const scheduledWakeups: Array<{ kind: string; targetChatId?: string; fireAt?: string }> = []
    const createStageTask = vi.fn(async () => {
      if (lockHeld) {
        throw new Error('操作失败：INPLACE_LOCKED:holder-chat-99:另一条 Mission 任务')
      }
      return { chatId: 'stage-task-retried-1' }
    })

    const runner = new MissionRunner({
      brokerRoot: root,
      now,
      createStageTask,
      getTaskDetail: async () => ({ turnState: 'running' }),
      scheduleMissionWakeup: req => {
        scheduledWakeups.push({
          kind: req.kind,
          ...(req.targetChatId !== undefined ? { targetChatId: req.targetChatId } : {}),
          ...(req.fireAt !== undefined ? { fireAt: req.fireAt } : {}),
        })
      },
    })

    const started = await runner.startMission(missionId)
    expect(started.phase).toBe('waiting_trigger')
    expect(started.pausedReason).toBeUndefined()
    const s1 = started.stages?.[0]
    expect(s1?.status).toBe('pending')
    expect(s1?.failureCount).toBe(0)
    expect(s1?.waitingHolderChatId).toBe('holder-chat-99')
    expect(s1?.waitingUntil).toBe('2026-12-26T10:00:30.000Z')
    expect(scheduledWakeups.some(w => w.kind === 'task_event' && w.targetChatId === 'holder-chat-99')).toBe(true)
    expect(scheduledWakeups.some(w => w.kind === 'timer' && w.fireAt === '2026-12-26T10:00:30.000Z')).toBe(true)

    // 持锁任务归档释放写锁 -> 自动唤醒并成功派发
    lockHeld = false
    clockMs = Date.parse('2026-12-26T10:00:10.000Z')
    await runner.onTaskArchived('holder-chat-99')

    expect(createStageTask).toHaveBeenCalledTimes(2)
    const afterRelease = await readMissionLedger(root, missionId)
    expect(afterRelease?.phase).toBe('running')
    expect(afterRelease?.waitingReason).toBeUndefined()
    expect(afterRelease?.stages?.[0]?.status).toBe('running')
    expect(afterRelease?.stages?.[0]?.chatId).toBe('stage-task-retried-1')
    expect(afterRelease?.stages?.[0]?.waitingHolderChatId).toBeUndefined()
    expect(afterRelease?.stages?.[0]?.failureCount).toBe(0)
    runner.stop()
  })

  it('extractStageArtifactsFromDetail never writes or inherits mergeCommitSha outside merged state', () => {
    const openRes = extractStageArtifactsFromDetail({
      remoteStatus: {
        pr: { number: 10, state: 'open', mergeCommitSha: 'stale-open-sha' },
      },
    })
    expect(openRes.artifacts?.prState).toBe('open')
    expect(openRes.artifacts?.mergeCommitSha).toBeUndefined()

    // 即使旧账本在 pr_open 态残留了 mergeCommitSha，转 merged 时若新 detail 无权威 SHA（如 GitLab FF-Rebase）绝不继承脏值
    const mergedWithoutSha = extractStageArtifactsFromDetail(
      { remoteStatus: { pr: { number: 10, state: 'merged' }, mergedIntoBase: true } },
      { prNumber: 10, prState: 'open', mergeCommitSha: 'stale-open-sha' },
    )
    expect(mergedWithoutSha.artifacts?.prState).toBe('merged')
    expect(mergedWithoutSha.artifacts?.mergeCommitSha).toBeUndefined()

    // 已确认 merged 态的权威 SHA 在无 remoteStatus 的后续刷新中保留
    const mergedKept = extractStageArtifactsFromDetail(
      { lastAssistantText: 'done' },
      { prNumber: 10, prState: 'merged', mergeCommitSha: 'real-merged-sha' },
    )
    expect(mergedKept.artifacts?.mergeCommitSha).toBe('real-merged-sha')
  })

  it('self-heals stale upstream mergeCommitSha via 0-Token SCM refresh, persists waitingAttempt across restarts, resamples clock after IO, and falls back to timer when wakeup returns false', async () => {
    let clockMs = Date.parse('2026-12-27T10:00:00.000Z')
    const now = () => new Date(clockMs)

    // 1) 在途脏账本（GitHub open 态测试合并 SHA -> exit=128 errorShas）经 0-Token refreshTaskRemoteStatus 修正后一次自愈放行 __verify__
    const healId = 'mission-self-heal-1'
    await writeMissionLedger(root, healId, {
      ...createInitialMissionLedger({
        goal: '在途脏账本自愈',
        nowIso: now().toISOString(),
        stages: [
          { id: 's1', title: 'S1', prompt: 'p1', projectPath: '/repo/demo', baseRef: 'main' },
          { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['s1'], advanceOn: 'completed' },
        ],
      }),
      phase: 'waiting_trigger',
      waitingReason: '旧基线等待',
      stages: [
        {
          id: 's1', title: 'S1', prompt: 'p1', projectPath: '/repo/demo', dependsOn: [], status: 'merged', advanceOn: 'pr_merged',
          chatId: 's1-chat', baseRef: 'main', artifacts: { prNumber: 101, prState: 'merged', mergeCommitSha: 'poisoned0000' },
          failureCount: 0, updatedAt: now().toISOString(),
        },
        {
          id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['s1'], status: 'pending',
          advanceOn: 'completed', waitingUntil: '2026-12-27T10:05:00.000Z', waitingAttempt: 2, failureCount: 0, updatedAt: now().toISOString(),
        },
      ],
    })

    const dispatched: CreateMissionStageTaskInput[] = []
    const alignCalls: Array<readonly string[]> = []
    const healRunner = new MissionRunner({
      brokerRoot: root,
      selfDeviceId: 'dev-local',
      now,
      createStageTask: async input => {
        dispatched.push(input)
        return { chatId: `heal-v-${dispatched.length}` }
      },
      getTaskDetail: async () => null,
      inspectProject: async () => ({ vcsKind: 'git-remote', defaultBranch: 'main' }),
      verifyRemoteBaseAlignment: async req => {
        alignCalls.push([...req.requiredShas])
        if (req.requiredShas.includes('poisoned0000')) {
          return {
            aligned: false,
            errorShas: ['poisoned0000'],
            transientError: 'git merge-base --is-ancestor 校验异常：exit=128 Not a valid commit name poisoned0000',
            resolvedHeadSha: 'auth99990000',
          }
        }
        return { aligned: true, resolvedHeadSha: 'auth99990000' }
      },
      refreshTaskRemoteStatus: async () => ({
        provider: 'github',
        host: 'github.com',
        ownerRepo: 'org/repo',
        branch: 'feat/s1',
        baseBranch: 'main',
        pr: { number: 101, title: 'S1', url: 'https://github.com/org/repo/pull/101', state: 'merged', draft: false, mergeCommitSha: 'auth99990000' },
        ci: { state: 'passed', total: 1, passed: 1, failed: 0, pending: 0, checks: [] },
        mergedIntoBase: true,
        syncedAt: now().toISOString(),
      }),
    })

    // resumeMission 清理陈旧 waitingUntil / waitingAttempt，触发自愈并一次放行 __verify__（绝不空转）
    const healed = await healRunner.resumeMission(healId)
    expect(healed.phase).toBe('running')
    expect(healed.stages?.[0]?.artifacts?.mergeCommitSha).toBe('auth99990000')
    expect(healed.stages?.[1]?.status).toBe('running')
    expect(healed.stages?.[1]?.waitingUntil).toBeUndefined()
    expect(healed.stages?.[1]?.waitingAttempt).toBeUndefined()
    expect(alignCalls).toEqual([['poisoned0000'], ['auth99990000']])
    expect(dispatched).toHaveLength(1)
    healRunner.stop()

    // 2) 跨设备边界：stage.deviceId !== selfDeviceId 时不误查本机 verifyRemoteBaseAlignment
    const remoteDevId = 'mission-remote-dev-verify'
    await writeMissionLedger(root, remoteDevId, {
      ...createInitialMissionLedger({
        goal: '跨设备 verify 不误查本机',
        nowIso: now().toISOString(),
        stages: [
          { id: 's1', title: 'S1', prompt: 'p', projectPath: '/remote/repo', deviceId: 'dev-remote' },
          { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/remote/repo', deviceId: 'dev-remote', dependsOn: ['s1'], advanceOn: 'completed' },
        ],
      }),
      phase: 'running',
      stages: [
        { id: 's1', title: 'S1', prompt: 'p', projectPath: '/remote/repo', deviceId: 'dev-remote', dependsOn: [], status: 'merged', advanceOn: 'pr_merged', artifacts: { prNumber: 1, prState: 'merged', mergeCommitSha: 'remote-sha' }, failureCount: 0, updatedAt: now().toISOString() },
        { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/remote/repo', deviceId: 'dev-remote', dependsOn: ['s1'], status: 'pending', advanceOn: 'completed', failureCount: 0, updatedAt: now().toISOString() },
      ],
    })
    const verifySpy = vi.fn(async () => ({ aligned: false, transientError: 'must not run locally' }))
    const remoteRunner = new MissionRunner({
      brokerRoot: root,
      selfDeviceId: 'dev-local',
      now,
      createStageTask: async () => ({ chatId: 'remote-verify-chat' }),
      getTaskDetail: async () => null,
      inspectProject: async () => ({ vcsKind: 'git-remote', defaultBranch: 'main' }),
      verifyRemoteBaseAlignment: verifySpy,
    })
    await remoteRunner.recoverOnStart()
    expect(verifySpy).not.toHaveBeenCalled()
    expect((await readMissionLedger(root, remoteDevId))?.stages?.[1]?.status).toBe('running')
    remoteRunner.stop()

    // 3) 后置时钟重采样（verify 耗时 6s -> retryAtIso = afterCheck + 10s）+ waitingAttempt 跨重启 1->2->3->paused + scheduleMissionWakeup=false 降级兜底定时器
    const persistId = 'mission-persist-backoff'
    await writeMissionLedger(root, persistId, {
      ...createInitialMissionLedger({
        goal: '退避重启续接与双保险唤醒',
        nowIso: now().toISOString(),
        stages: [
          { id: 's1', title: 'S1', prompt: 'p', projectPath: '/repo/demo', baseRef: 'main' },
          { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['s1'], advanceOn: 'completed' },
        ],
      }),
      phase: 'running',
      stages: [
        { id: 's1', title: 'S1', prompt: 'p', projectPath: '/repo/demo', dependsOn: [], status: 'merged', advanceOn: 'pr_merged', baseRef: 'main', artifacts: { prNumber: 2, prState: 'merged', mergeCommitSha: 'lag-sha' }, failureCount: 0, updatedAt: now().toISOString() },
        { id: '__verify__', kind: 'verify', title: '验收', prompt: 'v', projectPath: '/repo/demo', dependsOn: ['s1'], status: 'pending', advanceOn: 'completed', failureCount: 0, updatedAt: now().toISOString() },
      ],
    })
    const makePersistRunner = () =>
      new MissionRunner({
        brokerRoot: root,
        now,
        createStageTask: async () => ({ chatId: 'never' }),
        getTaskDetail: async () => null,
        inspectProject: async () => ({ vcsKind: 'git-remote', defaultBranch: 'main' }),
        verifyRemoteBaseAlignment: async () => {
          clockMs += 6_000 // 模拟 git fetch 耗时 6s
          return { aligned: false, missingShas: ['lag-sha'], resolvedHeadSha: 'oldhead00' }
        },
        scheduleMissionWakeup: async () => false, // 模拟持久化触发器引擎不可用 -> 降级内存兜底
      })

    const r1 = makePersistRunner()
    await r1.recoverOnStart() // attempt 1 (10s after check)
    let st = (await readMissionLedger(root, persistId))?.stages?.[1]
    expect(st?.waitingAttempt).toBe(1)
    expect(st?.waitingUntil).toBe(new Date(clockMs + 10_000).toISOString())
    r1.stop()

    // 重启新实例 r2，推进至超期并由健康看门狗自动唤醒 -> attempt 2 (20s)
    const r2 = makePersistRunner()
    await r2.recoverOnStart()
    clockMs += 11_000
    await r2.runIdleNoPrWatchdogTick()
    st = (await readMissionLedger(root, persistId))?.stages?.[1]
    expect(st?.waitingAttempt).toBe(2)
    expect(st?.waitingUntil).toBe(new Date(clockMs + 20_000).toISOString())

    // attempt 3 (40s)
    clockMs += 21_000
    await r2.handleMissionWakeup(persistId, '__verify__')
    st = (await readMissionLedger(root, persistId))?.stages?.[1]
    expect(st?.waitingAttempt).toBe(3)
    expect(st?.waitingUntil).toBe(new Date(clockMs + 40_000).toISOString())

    // attempt 4 -> Fail-Closed paused 且清空 waitingAttempt / waitingUntil
    clockMs += 41_000
    await r2.handleMissionWakeup(persistId, '__verify__')
    const finalPaused = await readMissionLedger(root, persistId)
    expect(finalPaused?.phase).toBe('paused')
    expect(finalPaused?.stages?.[1]?.waitingAttempt).toBeUndefined()
    expect(finalPaused?.stages?.[1]?.waitingUntil).toBeUndefined()
    r2.stop()
  })

  it('converges archived/missing stage tasks on live event, startup reconcile, and resume without leaving stuck running stages', async () => {
    const nowIso = '2026-12-27T11:00:00.000Z'
    const missionId = 'mission-archived-stage'
    await writeMissionLedger(root, missionId, {
      ...createInitialMissionLedger({
        goal: '子任务归档收敛测试',
        nowIso,
        stages: [{ id: 's1', title: 'S1', prompt: 'p', projectPath: '/repo/demo', advanceOn: 'pr_merged' }],
      }),
      phase: 'running',
      stages: [
        {
          id: 's1', title: 'S1', prompt: 'p', projectPath: '/repo/demo', dependsOn: [], status: 'running',
          advanceOn: 'pr_merged', chatId: 'child-arch-1', failureCount: 0, updatedAt: nowIso,
        },
      ],
    })

    const details = new Map<string, Record<string, unknown>>([
      ['child-arch-1', { chatId: 'child-arch-1', turnState: 'idle', archived: true }],
    ])
    const runner = new MissionRunner({
      brokerRoot: root,
      now: () => new Date(nowIso),
      createStageTask: async () => ({ chatId: 'child-arch-retry-2' }),
      getTaskDetail: async id => details.get(id) ?? null,
    })

    // 1) 启动对账命中 archived=true -> Fail-Closed pause 且解绑 taskToStage，绝不僵死 running
    await runner.recoverOnStart()
    let ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.status).toBe('paused')
    expect(ledger?.pausedReason).toContain('已归档')
    expect(runner.isStageTask('child-arch-1')).toBe(false)

    // 2) resumeMission(retryFailedStages=true) 对 detail===null 的残留 running 阶段同样重置重派
    await writeMissionLedger(root, missionId, {
      ...ledger!,
      phase: 'paused',
      stages: [{ ...ledger!.stages![0]!, status: 'running', chatId: 'child-missing-99' }],
    })
    const resumed = await runner.resumeMission(missionId)
    expect(resumed.phase).toBe('running')
    expect(resumed.stages?.[0]?.status).toBe('running')
    expect(resumed.stages?.[0]?.chatId).toBe('child-arch-retry-2')
    expect(runner.isStageTask('child-missing-99')).toBe(false)
    expect(runner.isStageTask('child-arch-retry-2')).toBe(true)

    // 3) 运行中收到实时 onTaskArchived -> 立即暂停并解绑
    details.set('child-arch-retry-2', { chatId: 'child-arch-retry-2', turnState: 'running', archived: true })
    await runner.onTaskArchived('child-arch-retry-2')
    ledger = await readMissionLedger(root, missionId)
    expect(ledger?.phase).toBe('paused')
    expect(ledger?.stages?.[0]?.status).toBe('paused')
    expect(runner.isStageTask('child-arch-retry-2')).toBe(false)
    runner.stop()
  })
})
