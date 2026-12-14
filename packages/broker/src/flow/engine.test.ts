import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { BotDefinition, BotTagsRecord, ScenarioFlowUpsertInput } from '@starhive/protocol'
import { afterEach, describe, expect, it, vi } from 'vitest'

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
