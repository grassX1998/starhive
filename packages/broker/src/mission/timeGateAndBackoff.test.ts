import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { createInitialMissionLedger, readMissionLedger, writeMissionLedger } from '../chat/storage/missionStore.js'
import { TaskTriggerEngine } from '../hostAgent/triggerEngine.js'
import { TaskTriggerStore } from '../hostAgent/triggerStore.js'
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
})
