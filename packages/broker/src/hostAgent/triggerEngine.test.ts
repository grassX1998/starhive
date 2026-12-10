import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { buildTriggerControlTools } from './toolsTriggers.js'
import {
  TaskTriggerEngine,
  renderTriggerText,
  type TaskTriggerWakeEvent,
} from './triggerEngine.js'
import { TaskTriggerStore } from './triggerStore.js'
import { createTriggerToolsBridge } from './triggerWiring.js'
import type { HostToolsBackend } from './toolsShared.js'

const tempDirs: string[] = []

function makeStore(): TaskTriggerStore {
  const dir = mkdtempSync(join(tmpdir(), 'starhive-triggers-'))
  tempDirs.push(dir)
  return new TaskTriggerStore(dir)
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

describe('TaskTriggerEngine', () => {
  it.each([
    {
      name: '宽限期内补发',
      misfirePolicy: 'fire_if_within_grace' as const,
      advanceSec: 600,
      expectStatus: 'fired',
      expectDirect: 1,
      expectWake: 0,
    },
    {
      name: '超出宽限期标过期并通知',
      misfirePolicy: 'fire_if_within_grace' as const,
      advanceSec: 3600,
      expectStatus: 'expired',
      expectDirect: 0,
      expectWake: 1,
    },
    {
      name: 'fire_immediately 超期仍补发',
      misfirePolicy: 'fire_immediately' as const,
      advanceSec: 7200,
      expectStatus: 'fired',
      expectDirect: 1,
      expectWake: 0,
    },
    {
      name: 'skip_and_notify 错过即跳过',
      misfirePolicy: 'skip_and_notify' as const,
      advanceSec: 120,
      expectStatus: 'expired',
      expectDirect: 0,
      expectWake: 1,
    },
  ])('timer 定时与 misfire 策略：$name', async tc => {
    let nowMs = Date.parse('2026-12-10T00:00:00.000Z')
    const store = makeStore()
    const directCalls: Array<{ kind: string; text: string }> = []
    const wakeEvents: TaskTriggerWakeEvent[] = []

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async (action, rendered) => {
        directCalls.push({ kind: action.kind, text: rendered })
        return { summary: 'ok' }
      },
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '2分钟后重启任务',
        when: {
          kind: 'timer',
          delaySeconds: 60,
          misfirePolicy: tc.misfirePolicy,
          graceSeconds: 1800,
        },
        then: {
          kind: 'restart_task',
          target: { chatId: 'task-1' },
          prompt: '请重试构建',
          delivery: 'queue',
          includeSourceContext: true,
        },
      },
      { origin: 'user' },
    )

    nowMs += (60 + tc.advanceSec) * 1000
    await engine.tick()

    expect(store.get(trigger.id)?.status).toBe(tc.expectStatus)
    expect(directCalls).toHaveLength(tc.expectDirect)
    expect(wakeEvents).toHaveLength(tc.expectWake)
  })

  it('task_event 支持基线防误触、停机重启状态对账补触发与上下文自动注入', async () => {
    let nowMs = Date.parse('2026-12-10T01:00:00.000Z')
    const store = makeStore()
    let task1Detail: Record<string, unknown> = {
      title: '实现登录接口',
      branch: 'task/login',
      turnState: 'idle',
      lastSeq: 5,
      remoteStatus: { pr: { number: 42, state: 'open', url: 'https://example.com/pr/42' } },
      lastAssistantText: '已完成登录接口开发',
    }
    const directCalls: Array<{ text: string }> = []

    const createEngine = () =>
      new TaskTriggerEngine({
        store,
        now: () => new Date(nowMs),
        getTaskDetail: async () => task1Detail,
        executeDirectAction: async (_action, rendered) => {
          directCalls.push({ text: rendered })
          return { affectedChatId: 'task-2', summary: 'sent' }
        },
        publishWakeEvent: () => undefined,
      })

    const engine1 = createEngine()
    const { trigger } = await engine1.upsertTrigger(
      {
        name: 'task1 合入后通知 task2',
        when: { kind: 'task_event', target: { chatId: 'task-1' }, on: ['pr_merged', 'completed'] },
        then: {
          kind: 'send_to_task',
          target: { chatId: 'task-2' },
          text: '上游已合入，请开始联调',
          delivery: 'queue',
          includeSourceContext: true,
        },
      },
      { origin: 'user' },
    )

    // 基线已是 idle 且 PR 未合入，首次对账不应误触发
    await engine1.reconcilePendingEventTriggers()
    expect(directCalls).toHaveLength(0)
    expect(store.get(trigger.id)?.status).toBe('pending')

    // 模拟 Broker 停机期间 task1 的 PR 已合入，新实例启动对账应自动补触发
    nowMs += 30_000
    task1Detail = {
      ...task1Detail,
      remoteStatus: { pr: { number: 42, state: 'merged', url: 'https://example.com/pr/42' } },
      changedFiles: ['src/auth.ts'],
    }
    const engine2 = createEngine()
    await engine2.reconcileOnStart()

    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(directCalls).toHaveLength(1)
    expect(directCalls[0]!.text).toContain('【上游任务联动上下文】')
    expect(directCalls[0]!.text).toContain('https://example.com/pr/42')
    expect(directCalls[0]!.text).toContain('上游已合入，请开始联调')
  })

  it('task_barrier(all) 跨重启保留已满足进度并在全部命中后汇聚触发', async () => {
    const store = makeStore()
    const directCalls: string[] = []
    const makeEngine = () =>
      new TaskTriggerEngine({
        store,
        getTaskDetail: async chatId => ({ title: `Title-${chatId}`, lastAssistantText: `Done ${chatId}` }),
        executeDirectAction: async (_action, rendered) => {
          directCalls.push(rendered)
          return { affectedChatId: 'task-3', summary: 'created' }
        },
        publishWakeEvent: () => undefined,
      })

    const engine1 = makeEngine()
    const { trigger } = await engine1.upsertTrigger(
      {
        name: '前后端合入后创建联调任务',
        when: {
          kind: 'task_barrier',
          targets: [{ chatId: 'fe-1' }, { chatId: 'be-1' }],
          on: ['pr_merged'],
          mode: 'all',
        },
        then: {
          kind: 'create_task',
          projectPath: '/repo/app',
          title: '集成联调',
          prompt: '汇总结果：\n{{sources.all}}',
          includeSourceContext: true,
        },
      },
      { origin: 'user' },
    )

    await engine1.onTaskSignal({ chatId: 'fe-1', event: 'pr_merged' })
    expect(directCalls).toHaveLength(0)

    // 模拟重启后第二个任务合入
    const engine2 = makeEngine()
    await engine2.onTaskSignal({ chatId: 'be-1', event: 'pr_merged' })
    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(directCalls).toHaveLength(1)
    expect(directCalls[0]).toContain('Title-fe-1')
    expect(directCalls[0]).toContain('Title-be-1')
  })

  it.each([
    { origin: 'event' as const, depth: 0, actionKind: 'wake_bot' as const, shouldAllow: true },
    { origin: 'event' as const, depth: 1, actionKind: 'wake_bot' as const, shouldAllow: true },
    { origin: 'event' as const, depth: 2, actionKind: 'wake_bot' as const, shouldAllow: false },
    { origin: 'event' as const, depth: 0, actionKind: 'send_to_task' as const, shouldAllow: false },
    { origin: 'user' as const, depth: 2, actionKind: 'send_to_task' as const, shouldAllow: true },
  ])(
    '事件轮次防环门禁：origin=$origin depth=$depth action=$actionKind -> allow=$shouldAllow',
    async tc => {
      const store = makeStore()
      const engine = new TaskTriggerEngine({
        store,
        getTaskDetail: async () => ({}),
        executeDirectAction: async () => ({ summary: 'ok' }),
        publishWakeEvent: () => undefined,
      })
      const then =
        tc.actionKind === 'wake_bot'
          ? {
              kind: 'wake_bot' as const,
              instruction: '继续跟进',
              includeSourceContext: true,
              severity: 'medium' as const,
            }
          : {
              kind: 'send_to_task' as const,
              target: { chatId: 't2' },
              text: 'go',
              delivery: 'queue' as const,
              includeSourceContext: true,
            }

      const promise = engine.upsertTrigger(
        {
          name: '门禁测试',
          when: { kind: 'timer', delaySeconds: 30 },
          then,
        },
        { origin: tc.origin, triggerChainId: 'chn_root', triggerDepth: tc.depth },
      )
      if (tc.shouldAllow) {
        const res = await promise
        expect(res.trigger.chainDepth).toBe(tc.origin === 'event' ? tc.depth + 1 : 0)
      } else {
        await expect(promise).rejects.toThrow()
      }
    },
  )

  it('Broker 重启时处于 firing 的触发器标记为 failed 并通知，绝不自动重放', async () => {
    const store = makeStore()
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const directSpy = vi.fn(async () => ({ summary: 'should not run' }))
    store.save({
      id: 'trg_crash',
      name: '崩溃中断触发器',
      status: 'firing',
      when: {
        kind: 'timer',
        fireAt: '2026-12-10T00:00:00.000Z',
        misfirePolicy: 'fire_if_within_grace',
        graceSeconds: 1800,
      },
      then: {
        kind: 'send_to_task',
        target: { chatId: 'task-9' },
        text: 'do not replay',
        delivery: 'queue',
        includeSourceContext: true,
      },
      createdAt: '2026-12-10T00:00:00.000Z',
      updatedAt: '2026-12-10T00:00:00.000Z',
      onExpire: 'wake_bot',
      chainId: 'chn_crash',
      chainDepth: 0,
      createdOrigin: 'user',
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => ({}),
      executeDirectAction: directSpy,
      publishWakeEvent: ev => wakeEvents.push(ev),
    })
    await engine.reconcileOnStart()

    expect(store.get('trg_crash')?.status).toBe('failed')
    expect(directSpy).not.toHaveBeenCalled()
    expect(wakeEvents).toHaveLength(1)
  })

  it('控制面 Tool CRUD 与 Layer 2 State Board 渲染闭环', async () => {
    const store = makeStore()
    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: () => undefined,
    })
    const backend = { triggers: createTriggerToolsBridge(engine) } as unknown as HostToolsBackend
    const tools = buildTriggerControlTools(backend)
    const upsertTool = tools.find(t => t.name === 'upsert_task_trigger')!
    const listTool = tools.find(t => t.name === 'list_task_triggers')!
    const cancelTool = tools.find(t => t.name === 'cancel_task_trigger')!
    const ctx = {
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }

    const createRes = await upsertTool.execute(
      {
        name: '10分钟后提醒',
        when: { kind: 'timer', delayMinutes: 10 },
        then: { kind: 'wake_bot', instruction: '检查部署状态' },
      },
      ctx,
    )
    expect(createRes.isError).toBeUndefined()
    const createdId = (JSON.parse(createRes.text) as { trigger: { id: string } }).trigger.id

    const boardText = renderLayer2LiveStateBoard({
      board: {
        scope: DEVICE_HOST_SCOPE,
        generatedAt: '2026-12-10T00:00:00.000Z',
        activeTasks: [],
        pendingDecisions: [],
        pendingProposalsCount: 0,
        enabledCronsCount: 0,
      },
      pendingProposals: [],
      crons: [],
      pendingTriggers: store.listPending(),
    })
    expect(boardText).toContain('待触发任务联动与定时 (1)')
    expect(boardText).toContain(createdId)

    const cancelRes = await cancelTool.execute({ triggerId: createdId, reason: '不再需要' }, ctx)
    expect(JSON.parse(cancelRes.text)).toMatchObject({ ok: true, cancelledIds: [createdId] })

    const listRes = await listTool.execute({ status: 'pending' }, ctx)
    expect((JSON.parse(listRes.text) as { triggers: unknown[] }).triggers).toHaveLength(0)

    expect(
      renderTriggerText(
        '分支 {{source.branch}} 结论 {{source.summary}}',
        [{ chatId: 'c1', title: 'T1', branch: 'feat/x', event: 'completed', lastAssistantText: 'OK' }],
        true,
      ),
    ).toBe('分支 feat/x 结论 OK')
  })

  it('node_version 触发器支持升级重启精确唤醒、超时 send_to_task 兜底，以及 subtask_terminal 自动清理 subtask_alert', async () => {
    const store = makeStore()
    let nowMs = Date.parse('2026-12-10T10:00:00.000Z')
    let currentVersion = '0.50.0'
    const sentTexts: Array<{ chatId: string; text: string }> = []

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getNodeVersion: () => currentVersion,
      getTaskDetail: async chatId => ({
        title: '子修复任务',
        branch: 'task/fix',
        remoteStatus: { pr: { number: 190, state: 'merged', url: 'https://example/pr/190' }, ci: { state: 'passed' } },
        delivery: { phase: 'paused', pausedReason: '冲突超限', conflictRounds: 3, ciFixRounds: 1 },
        lastAssistantText: `detail-${chatId}`,
      }),
      executeDirectAction: async (action, text) => {
        if (action.kind === 'send_to_task') sentTexts.push({ chatId: action.target.chatId, text })
        return { affectedChatId: action.kind === 'send_to_task' ? action.target.chatId : undefined, summary: 'ok' }
      },
      publishWakeEvent: () => undefined,
    })

    // 1) node_version 升级后经 reconcileOnStart 精确唤醒 1 次
    const { trigger: nvTrigger } = await engine.upsertTrigger(
      {
        name: '等待发版',
        when: { kind: 'node_version', expectedMinVersion: '0.51.0' },
        then: { kind: 'send_to_task', target: { chatId: 'parent-1' }, text: '开始生产复验', delivery: 'queue', includeSourceContext: false },
        expiresInSeconds: 600,
        onExpire: 'send_to_task',
        ownerChatId: 'parent-1',
        category: 'self_wakeup',
      },
      { origin: 'user' },
    )
    expect(nvTrigger.when).toMatchObject({ kind: 'node_version', baselineVersion: '0.50.0' })
    expect(await engine.tick()).toBe(0)
    currentVersion = '0.51.0'
    await engine.reconcileOnStart()
    expect(store.get(nvTrigger.id)?.status).toBe('fired')
    expect(sentTexts[0]?.text).toContain('节点版本已更新')
    expect(sentTexts[0]?.text).toContain('0.51.0')
    expect(store.countRuns({ ownerChatId: 'parent-1', category: 'self_wakeup', outcomes: ['fired'] })).toBe(1)

    // 2) node_version 未升级且超时 -> onExpire='send_to_task' 兜底唤醒
    const { trigger: nvTimeout } = await engine.upsertTrigger(
      {
        name: '等待远端发版超时',
        when: { kind: 'node_version', nodeId: 'dev-remote', baselineVersion: '0.51.0' },
        then: { kind: 'send_to_task', target: { chatId: 'parent-1' }, text: '检查发布流水线', delivery: 'queue', includeSourceContext: false },
        expiresInSeconds: 120,
        onExpire: 'send_to_task',
        ownerChatId: 'parent-1',
        category: 'self_wakeup',
      },
      { origin: 'user' },
    )
    nowMs += 130_000
    await engine.tick()
    expect(store.get(nvTimeout.id)?.status).toBe('expired')
    expect(sentTexts[1]?.text).toContain('节点版本等待超时')

    // 3) subtask_terminal 命中时注入 delivery 快照并自动清理同 linkId 的 subtask_alert
    const { trigger: termTrg } = await engine.upsertTrigger(
      {
        name: 'Subtask终态',
        when: { kind: 'task_event', target: { chatId: 'child-1' }, on: ['pr_merged'] },
        then: { kind: 'send_to_task', target: { chatId: 'parent-1' }, text: '合并了', delivery: 'queue', includeSourceContext: true },
        ownerChatId: 'parent-1',
        category: 'subtask_terminal',
        subtaskLinkId: 'sub_1',
      },
      { origin: 'user' },
    )
    const { trigger: alertTrg } = await engine.upsertTrigger(
      {
        name: 'Subtask告警',
        when: { kind: 'task_event', target: { chatId: 'child-1' }, on: ['delivery_paused'] },
        then: { kind: 'send_to_task', target: { chatId: 'parent-1' }, text: '暂停了', delivery: 'queue', includeSourceContext: true },
        ownerChatId: 'parent-1',
        category: 'subtask_alert',
        subtaskLinkId: 'sub_1',
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 'child-1', event: 'pr_merged' })
    expect(store.get(termTrg.id)?.status).toBe('fired')
    expect(store.get(alertTrg.id)?.status).toBe('cancelled')
    expect(sentTexts[2]?.text).toContain('交付托管：paused (conflictRounds=3, ciFixRounds=1) — 冲突超限')
  })
})
