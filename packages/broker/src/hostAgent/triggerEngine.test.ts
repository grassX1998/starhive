import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'

import { appendChatEvent, ensureChatDir, writeChatMeta } from '../chat/log.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { BrokerRequestError } from '../shared/errors.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './storeHelpers.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { TaskBridgeEventTranslator } from './taskBridgeEvents.js'
import { buildTriggerControlTools } from './toolsTriggers.js'
import {
  TaskTriggerEngine,
  renderTriggerText,
  type TaskTriggerWakeEvent,
} from './triggerEngine.js'
import { detectReconciledEvent } from './triggerHelpers.js'
import { TERMINAL_TRIGGER_RETENTION_MS, TaskTriggerStore, isExpiredTerminalTrigger } from './triggerStore.js'
import type { HostControlEvent } from './eventBus.js'
import {
  createTriggerEngineForManager,
  createTriggerToolsBridge,
  executeDirectTriggerAction,
  notifyTriggersFromControlEvent,
} from './triggerWiring.js'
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
      name: 'skip_and_notify 正常到点（含 tick 抖动）必触发',
      misfirePolicy: 'skip_and_notify' as const,
      advanceSec: 15,
      expectStatus: 'fired',
      expectDirect: 1,
      expectWake: 0,
    },
    {
      name: 'skip_and_notify 超出窗口真超期跳过',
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
        enabledCronsCount: 0,
      },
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

  it('tick() 具备互斥重入锁，慢 RPC 期间并发 tick 不会重入或重复执行', async () => {
    let nowMs = Date.parse('2026-12-11T00:00:00.000Z')
    const store = makeStore()
    let resolveRpc!: () => void
    let directCount = 0

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => {
        directCount += 1
        await new Promise<void>(resolve => {
          resolveRpc = resolve
        })
        return { summary: 'slow-ok' }
      },
      publishWakeEvent: () => undefined,
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '慢 RPC 定时触发',
        when: { kind: 'timer', delaySeconds: 30 },
        then: {
          kind: 'send_to_task',
          target: { chatId: 'task-slow' },
          text: 'go',
          delivery: 'queue',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )

    nowMs += 35_000
    const firstTick = engine.tick()
    // 慢 RPC 阻塞期间再次并发进入 tick()，应直接被 tickInFlight 互斥守卫跳过
    const secondTickCount = await engine.tick()
    expect(secondTickCount).toBe(0)
    expect(store.get(trigger.id)?.status).toBe('firing')
    expect(directCount).toBe(1)

    resolveRpc()
    expect(await firstTick).toBe(1)
    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(directCount).toBe(1)
  })

  it('markExpired 与 handleEventMatch 强校验前置状态，绝不将 firing/fired 回退为 expired/delayed 或重复触发副作用', async () => {
    let nowMs = Date.parse('2026-12-11T01:00:00.000Z')
    const store = makeStore()
    const wakeEvents: TaskTriggerWakeEvent[] = []
    let releaseCapture!: () => void
    let captureCount = 0

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      maxFiresPerMinute: 1,
      getTaskDetail: async () => {
        captureCount += 1
        if (captureCount === 2) {
          await new Promise<void>(resolve => {
            releaseCapture = resolve
          })
        }
        return { title: 'Race Task' }
      },
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    // 1) afterDelay > 0 的事件触发器：若在 captureSnapshot 等待期间已被并发标记为 firing/fired，handleEventMatch 不可倒退为 delayed
    const { trigger: delayTrg } = await engine.upsertTrigger(
      {
        name: '防状态倒退测试',
        when: { kind: 'task_event', target: { chatId: 'race-1' }, on: ['completed'], afterDelaySeconds: 60 },
        then: { kind: 'wake_bot', instruction: 'hi', includeSourceContext: false, severity: 'medium' },
      },
      { origin: 'user' },
    )
    const slowSignal = engine.onTaskSignal({ chatId: 'race-1', event: 'completed' })
    // 模拟在 slowSignal 等待 captureSnapshot 期间状态已推进到 fired
    store.update(delayTrg.id, prev => ({ ...prev, status: 'fired', firedAt: new Date(nowMs).toISOString() }))
    releaseCapture()
    await slowSignal
    expect(store.get(delayTrg.id)?.status).toBe('fired')

    // 2) markExpired 遇到 firing/fired 状态不得覆写为 expired，也不得重复 recordRun / publishWakeEvent
    const { trigger: expTrg } = await engine.upsertTrigger(
      {
        name: '防过期回退测试',
        when: { kind: 'timer', delaySeconds: 60 },
        then: { kind: 'wake_bot', instruction: 'hi', includeSourceContext: false, severity: 'medium' },
        expiresInSeconds: 120,
        onExpire: 'wake_bot',
      },
      { origin: 'user' },
    )
    store.update(expTrg.id, prev => ({ ...prev, status: 'firing' }))
    nowMs += 200_000
    // 直接调用内部 markExpired 模拟 tick 列表快照滞后于并发状态迁移的竞态
    ;(engine as unknown as { markExpired: (item: unknown, nowIso: string, reason: string) => void }).markExpired(
      expTrg,
      new Date(nowMs).toISOString(),
      '等待超时已过期',
    )
    expect(store.get(expTrg.id)?.status).toBe('firing')
    expect(wakeEvents).toHaveLength(0)
    expect(store.countRuns({ outcomes: ['expired'] })).toBe(0)
  })

  it('自动合并/CI 运行中子任务进入 idle 不被 translateChatEvent 截断，显式 task_event(completed) Trigger 稳定触发 wake_bot', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-trigger-automerge-'))
    tempDirs.push(root)
    const chatId = 't-auto-trg'
    await ensureChatDir(root, chatId)
    await writeChatMeta(root, {
      chatId, engine: 'agy', cwd: '/repo/app', projectPath: '/repo/app', mode: 'bypassPermissions', kind: 'task', title: '自动合并子任务',
      worktree: { path: '/repo/app/.wt/t-auto-trg', branch: 'task/t-auto-trg', baseBranch: 'master', managed: true },
      createdAt: '2026-12-10T01:00:00.000Z', updatedAt: '2026-12-10T01:00:00.000Z', configRev: 0, baseSeq: 0, hostInstances: [], pendingNativeConfirms: [],
    })
    await writeTaskRemoteStatus(root, chatId, {
      provider: 'github', host: 'github.com', ownerRepo: 'org/app', branch: 'task/t-auto-trg', baseBranch: 'master',
      pr: { number: 77, title: 'auto', url: 'https://example/pr/77', state: 'open', draft: false, autoMergeEnabled: true },
      ci: { state: 'running', total: 1, passed: 0, failed: 0, pending: 1, checks: [] }, mergedIntoBase: false, syncedAt: '2026-12-10T01:01:00.000Z',
    })
    await writeTaskDeliveryState(root, chatId, {
      phase: 'watching',
      policy: { autoMerge: true, mergeMethod: 'squash', autoFixCi: true, autoResolveConflict: true, conflictStrategy: 'merge', maxCiFixRounds: 3, maxConflictRounds: 2 },
      ciFixRounds: 0, conflictRounds: 0, updatedAt: '2026-12-10T01:01:00.000Z',
    })

    const store = makeStore()
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const engine = new TaskTriggerEngine({
      store, getTaskDetail: async () => ({ title: '自动合并子任务', turnState: 'running', lastSeq: 1 }),
      executeDirectAction: async () => ({ summary: 'ok' }), publishWakeEvent: ev => wakeEvents.push(ev),
    })
    const { trigger } = await engine.upsertTrigger(
      {
        name: '读取 Dry-Run 清单',
        when: { kind: 'task_event', target: { chatId }, on: ['completed'] },
        then: { kind: 'wake_bot', instruction: '汇报 Dry-Run 清单', includeSourceContext: false, severity: 'medium' },
      },
      { origin: 'user' },
    )

    const translator = new TaskBridgeEventTranslator({ brokerRoot: root, now: () => new Date('2026-12-10T01:02:00.000Z') })
    const ctrlEv = await translator.translateChatEvent({ chatId, seq: 2, event: { type: 'turn_state', state: 'idle' } })
    expect(ctrlEv).toMatchObject({ source: 'task.completed', autoHandledByDeliveryOrCi: true })

    notifyTriggersFromControlEvent(engine, ctrlEv!)
    await vi.waitFor(() => expect(wakeEvents).toHaveLength(1), { timeout: 1_500, interval: 15 })
    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(wakeEvents[0]?.instruction).toContain('汇报 Dry-Run 清单')
  })

  it('onChanged 在创建、更新、延迟、触发、失败、取消、过期时稳定回调且异常隔离', async () => {
    let nowMs = Date.parse('2026-12-14T08:00:00.000Z')
    const store = makeStore()
    const snapshots: Array<Array<{ id: string; status: string }>> = []
    let throwNext = false
    let failDirect = false

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({ title: 'Task' }),
      executeDirectAction: async () => {
        if (failDirect) throw new Error('boom')
        return { summary: 'ok' }
      },
      publishWakeEvent: () => undefined,
      onChanged: triggers => {
        if (throwNext) {
          throwNext = false
          throw new Error('listener error')
        }
        snapshots.push(triggers.map(t => ({ id: t.id, status: t.status })))
      },
    })

    // 1) 创建 + 幂等复用（幂等命中不重复通知）
    const { trigger: t1 } = await engine.upsertTrigger(
      {
        name: '事件触发',
        idempotencyKey: 'k1',
        when: { kind: 'task_event', target: { chatId: 'c1' }, on: ['completed'], afterDelaySeconds: 30 },
        then: { kind: 'wake_bot', instruction: 'go', includeSourceContext: false, severity: 'low' },
      },
      { origin: 'user' },
    )
    await engine.upsertTrigger(
      {
        name: '事件触发',
        idempotencyKey: 'k1',
        when: { kind: 'task_event', target: { chatId: 'c1' }, on: ['completed'] },
        then: { kind: 'wake_bot', instruction: 'go', includeSourceContext: false, severity: 'low' },
      },
      { origin: 'user' },
    )
    expect(snapshots).toHaveLength(1)
    expect(snapshots[0]?.[0]).toEqual({ id: t1.id, status: 'pending' })

    // 2) 命中后进入 delayed -> 到点后 firing -> fired
    await engine.onTaskSignal({ chatId: 'c1', event: 'completed' })
    expect(snapshots.at(-1)?.find(x => x.id === t1.id)?.status).toBe('delayed')
    nowMs += 31_000
    await engine.tick()
    expect(snapshots.some(s => s.some(x => x.id === t1.id && x.status === 'firing'))).toBe(true)
    expect(snapshots.at(-1)?.find(x => x.id === t1.id)?.status).toBe('fired')

    // 3) 回调抛异常不影响后续执行 + 取消 + 过期 + 失败
    throwNext = true
    const { trigger: t2 } = await engine.upsertTrigger(
      {
        name: '待取消',
        when: { kind: 'timer', delaySeconds: 120 },
        then: { kind: 'wake_bot', instruction: 'cancel me', includeSourceContext: false, severity: 'low' },
      },
      { origin: 'user' },
    )
    engine.cancelTriggers({ triggerId: t2.id })
    expect(snapshots.at(-1)?.find(x => x.id === t2.id)?.status).toBe('cancelled')

    const { trigger: t3 } = await engine.upsertTrigger(
      {
        name: '会过期',
        when: { kind: 'task_event', target: { chatId: 'c3' }, on: ['completed'] },
        then: { kind: 'wake_bot', instruction: 'exp', includeSourceContext: false, severity: 'low' },
        expiresInSeconds: 10,
        onExpire: 'silent',
      },
      { origin: 'user' },
    )
    nowMs += 15_000
    await engine.tick()
    expect(snapshots.at(-1)?.find(x => x.id === t3.id)?.status).toBe('expired')

    failDirect = true
    const { trigger: t4 } = await engine.upsertTrigger(
      {
        name: '会失败',
        when: { kind: 'timer', delaySeconds: 10 },
        then: { kind: 'send_to_task', target: { chatId: 'c4' }, text: 'hi', delivery: 'queue', includeSourceContext: false },
      },
      { origin: 'user' },
    )
    nowMs += 15_000
    await engine.tick()
    expect(snapshots.at(-1)?.find(x => x.id === t4.id)?.status).toBe('failed')
  })

  it('auto-tracks remote targets on upsert, records poll errors instead of swallowing them, and fires archived on NOT_FOUND', async () => {
    const store = makeStore()
    let nowMs = Date.parse('2026-12-16T08:00:00.000Z')
    const tracked: Array<{ deviceId: string; chatId: string; projectPath?: string; title?: string }> = []
    const warnings: string[] = []
    const wakes: Array<{ triggerId: string; summary: string }> = []
    let detailMode: 'unauthorized' | 'not_found' = 'unauthorized'

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      logger: { debug: () => undefined, info: () => undefined, warn: msg => { warnings.push(msg) }, error: () => undefined },
      onRemoteTargetReferenced: target => { tracked.push(target) },
      getTaskDetail: async () => {
        if (detailMode === 'unauthorized') throw new Error('UNAUTHORIZED: 路径不在白名单')
        const err = new Error('NOT_FOUND: 目标节点未找到任务') as Error & { code: string }
        err.code = 'NOT_FOUND'
        throw err
      },
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => { wakes.push({ triggerId: ev.triggerId, summary: ev.summary }) },
    })

    const { trigger, warning } = await engine.upsertTrigger(
      {
        name: '监听远端任务',
        when: { kind: 'task_event', target: { deviceId: 'ivo-win', chatId: 'rem-9gd60' }, on: ['completed', 'archived'] },
        then: { kind: 'wake_bot', severity: 'medium', instruction: '汇报结果', includeSourceContext: false },
      },
      { origin: 'user' },
    )
    expect(tracked).toEqual([{ deviceId: 'ivo-win', chatId: 'rem-9gd60' }])
    expect(warning).toContain('UNAUTHORIZED')
    expect(warnings.some(w => w.includes('rem-9gd60'))).toBe(true)

    // 轮询失败写 lastError 而非静默吞错
    await engine.reconcilePendingEventTriggers()
    expect(store.get(trigger.id)?.lastError).toContain('UNAUTHORIZED')
    expect(store.get(trigger.id)?.status).toBe('pending')

    // 远端任务被归档（NOT_FOUND）时触发 archived 事件
    detailMode = 'not_found'
    nowMs += 60_000
    await engine.reconcilePendingEventTriggers()
    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(wakes).toHaveLength(1)
  })

  it('prunes all terminal triggers older than 72h on save, reconcileOnStart and 60s tick while preserving active and recent ones', async () => {
    const baseMs = Date.parse('2026-12-17T00:00:00.000Z')
    let nowMs = baseMs
    const store = makeStore()
    const snapshots: Array<Array<{ id: string; status: string }>> = []

    const makeRecord = (
      id: string,
      status: 'pending' | 'delayed' | 'firing' | 'fired' | 'cancelled' | 'expired' | 'failed',
      ageMs: number,
      extra?: { firedAt?: string },
    ) => {
      const ts = new Date(baseMs - ageMs).toISOString()
      return {
        id,
        name: id,
        status,
        when: { kind: 'timer' as const, fireAt: new Date(baseMs + 3_600_000).toISOString(), misfirePolicy: 'fire_immediately' as const, graceSeconds: 600 },
        then: { kind: 'wake_bot' as const, severity: 'low' as const, instruction: 'hi', includeSourceContext: false },
        createdAt: ts,
        updatedAt: ts,
        ...(extra?.firedAt !== undefined ? { firedAt: extra.firedAt } : {}),
        onExpire: 'wake_bot' as const,
        category: 'host' as const,
        chainId: 'chn_test',
        chainDepth: 0,
        createdOrigin: 'user' as const,
      }
    }

    const oldAge = TERMINAL_TRIGGER_RETENTION_MS + 60_000
    const recentAge = TERMINAL_TRIGGER_RETENTION_MS - 60_000

    // 1. 写入早期历史数据时使用当时时间，确保先完整落盘
    const seedMs = baseMs - oldAge
    store.save(makeRecord('trg_old_fired', 'fired', oldAge, { firedAt: new Date(baseMs - oldAge).toISOString() }), seedMs)
    store.save(makeRecord('trg_old_cancelled', 'cancelled', oldAge), seedMs)
    store.save(makeRecord('trg_old_expired', 'expired', oldAge), seedMs)
    store.save(makeRecord('trg_old_failed', 'failed', oldAge), seedMs)
    store.save(makeRecord('trg_recent_fired', 'fired', recentAge, { firedAt: new Date(baseMs - recentAge).toISOString() }), seedMs)
    store.save(makeRecord('trg_old_pending', 'pending', oldAge * 2), seedMs)
    store.save(makeRecord('trg_old_delayed', 'delayed', oldAge * 2), seedMs)

    expect(isExpiredTerminalTrigger(store.get('trg_old_fired')!, baseMs)).toBe(true)
    expect(isExpiredTerminalTrigger(store.get('trg_old_cancelled')!, baseMs)).toBe(true)
    expect(isExpiredTerminalTrigger(store.get('trg_recent_fired')!, baseMs)).toBe(false)
    expect(isExpiredTerminalTrigger(store.get('trg_old_pending')!, baseMs)).toBe(false)
    expect(isExpiredTerminalTrigger(store.get('trg_old_delayed')!, baseMs)).toBe(false)

    // 2. reconcileOnStart 自动清理超期终态并触发 onChanged
    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: () => undefined,
      onChanged: items => { snapshots.push(items.map(i => ({ id: i.id, status: i.status }))) },
    })

    await engine.reconcileOnStart()
    const afterStartIds = store.listAll().map(t => t.id).sort()
    expect(afterStartIds).toEqual(['trg_old_delayed', 'trg_old_pending', 'trg_recent_fired'])
    expect(snapshots.length).toBeGreaterThanOrEqual(1)

    // 3. 推进时间超过 72h，60s 巡检窗口在 tick() 中自动清理 trg_recent_fired 并通知客户端
    const prevSnapshotCount = snapshots.length
    nowMs = baseMs + 120_000
    await engine.tick()
    expect(store.listAll().map(t => t.id).sort()).toEqual(['trg_old_delayed', 'trg_old_pending'])
    expect(snapshots.length).toBeGreaterThan(prevSnapshotCount)

    // 4. save() 写入新记录时顺带剔除已过期的终态（firedAt 缺失时回落 updatedAt）
    store.save(makeRecord('trg_stale_no_firedAt', 'fired', 0), baseMs)
    expect(store.get('trg_stale_no_firedAt')).not.toBeNull()
    nowMs = baseMs + TERMINAL_TRIGGER_RETENTION_MS + 10_000
    store.save(makeRecord('trg_fresh_pending', 'pending', 0), nowMs)
    expect(store.get('trg_stale_no_firedAt')).toBeNull()
    expect(store.get('trg_fresh_pending')).not.toBeNull()
  })

  it('有效空闲门控：后台子代理活跃期间 idle 不误触发 completed，tool_call 终态归零后补发且 60s 对账同步拦截', async () => {
    const root = mkdtempSync(join(tmpdir(), 'starhive-trigger-bg-idle-'))
    tempDirs.push(root)
    const chatId = 't-bg-idle'
    await ensureChatDir(root, chatId)
    await writeChatMeta(root, {
      chatId,
      engine: 'agy',
      cwd: '/repo/app',
      projectPath: '/repo/app',
      mode: 'bypassPermissions',
      kind: 'task',
      title: '后台子代理任务',
      createdAt: '2026-12-28T01:00:00.000Z',
      updatedAt: '2026-12-28T01:00:00.000Z',
      configRev: 0,
      baseSeq: 0,
      hostInstances: [],
      pendingNativeConfirms: [],
    })
    await appendChatEvent(root, chatId, 1, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      status: 'running',
      summary: '运行子代理',
    })
    await appendChatEvent(root, chatId, 2, { type: 'turn_state', state: 'idle' })

    const translator = new TaskBridgeEventTranslator({
      brokerRoot: root,
      now: () => new Date('2026-12-28T01:02:00.000Z'),
    })
    expect(
      await translator.translateChatEvent({ chatId, seq: 2, event: { type: 'turn_state', state: 'idle' } }),
    ).toBeNull()

    const baseline = { lastSeq: 1, turnState: 'running', capturedAt: '2026-12-28T01:00:00.000Z' }
    expect(
      detectReconciledEvent(['completed'], { turnState: 'idle', lastSeq: 2, runningSubagents: 1 }, baseline),
    ).toBeNull()
    expect(
      detectReconciledEvent(['completed'], { turnState: 'idle', lastSeq: 2, hasPendingDecision: true }, baseline),
    ).toBeNull()
    expect(
      detectReconciledEvent(['completed'], { turnState: 'idle', lastSeq: 3, runningSubagents: 0 }, baseline),
    ).toBe('completed')

    await appendChatEvent(root, chatId, 3, {
      type: 'tool_call',
      id: 'sub-1',
      name: 'invoke_subagent',
      status: 'succeeded',
      summary: '子代理完成',
    })
    const completedEv = await translator.translateChatEvent({
      chatId,
      seq: 3,
      event: { type: 'tool_call', id: 'sub-1', name: 'invoke_subagent', status: 'succeeded', summary: '子代理完成' },
    })
    expect(completedEv).toMatchObject({ source: 'task.completed', chatId })
  })

  it('upsert_task_trigger 的 inputSchema 通过严格白名单校验器（对所有 properties 对象强制 additionalProperties: false）', async () => {
    const fixedNowMs = Date.parse('2026-12-30T00:00:00.000Z')
    const store = makeStore()
    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(fixedNowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: () => undefined,
    })
    const backend = { triggers: createTriggerToolsBridge(engine) } as unknown as HostToolsBackend
    const upsertTool = buildTriggerControlTools(backend).find(t => t.name === 'upsert_task_trigger')!

    const validateStrict = (schema: Record<string, unknown>, value: unknown, path = ''): string[] => {
      const errors: string[] = []
      const expectedType = schema.type
      if (expectedType === 'object') {
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
          return [`${path || '/'}: expected object`]
        }
        const obj = value as Record<string, unknown>
        const required = Array.isArray(schema.required) ? (schema.required as string[]) : []
        for (const req of required) {
          if (!(req in obj)) errors.push(`${path || '/'}: missing required "${req}"`)
        }
        const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>
        for (const [k, v] of Object.entries(obj)) {
          if (!(k in props)) {
            errors.push(`${path}/${k}: additional property not allowed in strict mode`)
          } else {
            errors.push(...validateStrict(props[k]!, v, `${path}/${k}`))
          }
        }
      } else if (expectedType === 'array') {
        if (!Array.isArray(value)) return [`${path || '/'}: expected array`]
        const itemSchema = schema.items as Record<string, unknown> | undefined
        if (itemSchema) {
          value.forEach((item, idx) => errors.push(...validateStrict(itemSchema, item, `${path}/${idx}`)))
        }
      } else if (expectedType === 'string' && typeof value !== 'string') {
        errors.push(`${path}: expected string`)
      } else if (expectedType === 'number' && typeof value !== 'number') {
        errors.push(`${path}: expected number`)
      } else if (expectedType === 'boolean' && typeof value !== 'boolean') {
        errors.push(`${path}: expected boolean`)
      }
      if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
        errors.push(`${path}: value "${String(value)}" not in enum`)
      }
      return errors
    }

    const cases: Array<Record<string, unknown>> = [
      {
        name: 'PR 合入后晋升任务',
        when: { kind: 'task_event', target: { chatId: 't-1', deviceId: 'dev-a' }, on: ['pr_merged'], afterDelaySeconds: 10 },
        then: {
          kind: 'promote_task',
          target: { chatId: 't-2', deviceId: 'dev-a' },
          targetMode: 'worktree',
          baseRef: 'master',
          branch: 'feat/next',
          fetchRemote: true,
          deliveryOverride: { mode: 'autopilot', autoMerge: true, autoFixCi: true, autoFixConflict: true, draft: false },
          notifyOn: 'terminal',
          carryUncommitted: 'patch',
          handoffNotes: '继续执行',
          message: '请开始落地',
          includeSourceContext: true,
        },
        expiresInHours: 48,
        onExpire: 'wake_bot',
        idempotencyKey: 'idem-promote',
      },
      {
        name: 'PR 合入后发消息',
        when: { kind: 'task_event', target: { chatId: 't-1' }, on: ['pr_merged', 'ci_passed'] },
        then: { kind: 'send_to_task', target: { chatId: 't-2' }, text: '可以联调了', delivery: 'steer', includeSourceContext: true },
      },
      {
        name: '多任务汇聚后创建新任务',
        when: { kind: 'task_barrier', targets: [{ chatId: 'fe-1' }, { chatId: 'be-1', deviceId: 'dev-b' }], on: ['pr_merged'], mode: 'all', afterDelaySeconds: 5 },
        then: {
          kind: 'create_task',
          deviceId: 'dev-a',
          projectPath: '/repo/app',
          title: '端到端联调',
          prompt: '执行联调验证',
          baseRef: 'master',
          branch: 'feat/e2e',
          engine: 'codex',
          model: 'gpt-5',
          workspaceMode: 'worktree',
          taskIntent: 'execute',
          notifyOn: 'terminal',
          deliveryOverride: { mode: 'prompt', draft: true },
          recyclePolicy: 'on_stage_done',
          ideaId: 'idea-1',
          includeSourceContext: true,
        },
      },
      {
        name: '定时唤醒 Bot',
        when: { kind: 'timer', delaySeconds: 60, misfirePolicy: 'fire_if_within_grace', graceSeconds: 600 },
        then: { kind: 'wake_bot', instruction: '检查发布状态', severity: 'high', includeSourceContext: false },
      },
      {
        name: '绝对时间重启任务',
        when: { kind: 'timer', at: new Date(fixedNowMs + 12 * 3_600_000).toISOString(), delayMinutes: 5 },
        then: { kind: 'restart_task', target: { chatId: 't-3' }, prompt: '重试构建', delivery: 'queue', includeSourceContext: true },
      },
      {
        name: '异常时停止任务',
        when: { kind: 'task_event', target: { chatId: 't-4' }, on: ['error'] },
        then: { kind: 'stop_task', target: { chatId: 't-5' } },
      },
      {
        name: '完成后归档',
        when: { kind: 'task_event', target: { chatId: 't-6' }, on: ['completed'] },
        then: { kind: 'archive_task', target: { chatId: 't-6' } },
      },
    ]

    const ctx = {
      hostId: DEVICE_HOST_ID,
      scope: DEVICE_HOST_SCOPE,
      origin: 'user' as const,
      signal: new AbortController().signal,
    }
    let lastCreatedId = ''
    for (const payload of cases) {
      expect(validateStrict(upsertTool.inputSchema, payload)).toEqual([])
      const res = await upsertTool.execute(payload, ctx)
      expect(res.isError, `payload "${String(payload.name)}" failed: ${res.text}`).toBeUndefined()
      lastCreatedId = (JSON.parse(res.text) as { trigger: { id: string } }).trigger.id
    }
    const updatePayload = {
      triggerId: lastCreatedId,
      name: '完成后归档（已更新）',
      when: { kind: 'task_event', target: { chatId: 't-6' }, on: ['completed'] },
      then: { kind: 'archive_task', target: { chatId: 't-6' } },
    }
    expect(validateStrict(upsertTool.inputSchema, updatePayload)).toEqual([])
    const updateRes = await upsertTool.execute(updatePayload, ctx)
    expect(updateRes.isError, `update failed: ${updateRes.text}`).toBeUndefined()
  })

  it('瞬断退避重试（复现现场 B）：timer create_task 首次断连转 delayed，15s 后重试成功并透传确定性 idempotencyKey', async () => {
    const store = makeStore()
    let nowMs = Date.parse('2026-12-30T00:00:00.000Z')
    const wakes: TaskTriggerWakeEvent[] = []
    const seenCreateInputs: Array<{ idempotencyKey?: string; deviceId?: string }> = []
    let createAttempts = 0

    const backend = {
      createTask: vi.fn(async (input: { idempotencyKey?: string; deviceId?: string; projectPath: string }) => {
        createAttempts += 1
        seenCreateInputs.push({
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
          ...(input.deviceId !== undefined ? { deviceId: input.deviceId } : {}),
        })
        if (createAttempts === 1) {
          throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-remote disconnected')
        }
        return { chatId: 'chat_created_1', deviceId: input.deviceId, projectPath: input.projectPath }
      }),
    } as unknown as HostToolsBackend

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: (action, rendered, meta) => executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakes.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '定时远端建单',
        when: { kind: 'timer', delaySeconds: 60 },
        then: {
          kind: 'create_task',
          deviceId: 'dev-remote',
          projectPath: '/repo/app',
          title: '定时巡检',
          prompt: '开始巡检',
          includeSourceContext: true,
        },
      },
      { origin: 'user' },
    )

    nowMs += 60_000
    await engine.tick()

    const delayed = store.get(trigger.id)
    expect(delayed?.status).toBe('delayed')
    expect(delayed?.retryCount).toBe(1)
    expect(delayed?.delayedUntil).toBe(new Date(nowMs + 15_000).toISOString())
    expect(delayed?.lastError).toContain('[瞬断重试 1/4，15s 后重试]')
    expect(store.listRecentRuns(10)).toHaveLength(0)
    expect(wakes).toHaveLength(0)

    nowMs += 10_000
    await engine.tick()
    expect(createAttempts).toBe(1)

    nowMs += 5_000
    await engine.tick()
    expect(createAttempts).toBe(2)

    const fired = store.get(trigger.id)
    expect(fired?.status).toBe('fired')
    expect(fired?.lastError).toBeUndefined()
    expect(fired?.delayedUntil).toBeUndefined()
    expect(seenCreateInputs).toEqual([
      { idempotencyKey: `trigger:${trigger.id}`, deviceId: 'dev-remote' },
      { idempotencyKey: `trigger:${trigger.id}`, deviceId: 'dev-remote' },
    ])
    expect(store.listRecentRuns(10).map(r => r.outcome)).toEqual(['fired'])
  })

  it('TIMEOUT 动作幂等分级：send_to_task 遇 TIMEOUT 立即失败不重放，create_task 与 promote_task 详情超时可重试', async () => {
    const store = makeStore()
    let nowMs = Date.parse('2026-12-30T01:00:00.000Z')
    const wakes: TaskTriggerWakeEvent[] = []
    let sendCalls = 0
    let createCalls = 0
    let promoteDetailCalls = 0

    const backend = {
      getTaskDetail: vi.fn(async () => {
        promoteDetailCalls += 1
        if (promoteDetailCalls === 1) {
          throw new BrokerRequestError('TIMEOUT', 'peer hostAgent.remote.taskDetail timed out after 10000ms')
        }
        return { workspaceMode: 'worktree', title: '已隔离任务' }
      }),
      sendToTask: vi.fn(async () => {
        sendCalls += 1
        throw new BrokerRequestError('TIMEOUT', 'peer hostAgent.remote.taskSend timed out after 30000ms')
      }),
      createTask: vi.fn(async (input: { projectPath: string }) => {
        createCalls += 1
        if (createCalls === 1) {
          throw new BrokerRequestError('TIMEOUT', 'peer hostAgent.remote.taskCreate timed out after 180000ms')
        }
        return { chatId: 't-after-timeout', projectPath: input.projectPath }
      }),
      promoteTaskWorkspace: vi.fn(async () => ({ promoted: true })),
    } as unknown as HostToolsBackend

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: (action, rendered, meta) => executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakes.push(ev),
    })

    const { trigger: sendTrigger } = await engine.upsertTrigger(
      {
        name: '发送指令遇超时不重放',
        when: { kind: 'timer', delaySeconds: 30 },
        then: {
          kind: 'send_to_task',
          target: { chatId: 't-1', deviceId: 'dev-a' },
          text: '继续执行',
          delivery: 'queue',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )
    const { trigger: createTrigger } = await engine.upsertTrigger(
      {
        name: '建单遇超时可退避重试',
        when: { kind: 'timer', delaySeconds: 30 },
        then: {
          kind: 'create_task',
          deviceId: 'dev-a',
          projectPath: '/repo/app',
          title: '超时重试建单',
          prompt: '执行',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )
    const { trigger: promoteTrigger } = await engine.upsertTrigger(
      {
        name: '晋升详情超时保留 cause 可重试',
        when: { kind: 'timer', delaySeconds: 30 },
        then: {
          kind: 'promote_task',
          target: { chatId: 't-plan', deviceId: 'dev-a' },
          fetchRemote: true,
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )

    nowMs += 30_000
    await engine.tick()

    expect(sendCalls).toBe(1)
    expect(store.get(sendTrigger.id)?.status).toBe('failed')
    expect(wakes.some(w => w.triggerId === sendTrigger.id)).toBe(true)

    expect(createCalls).toBe(1)
    expect(store.get(createTrigger.id)?.status).toBe('delayed')
    expect(promoteDetailCalls).toBe(1)
    expect(store.get(promoteTrigger.id)?.status).toBe('delayed')

    nowMs += 15_000
    await engine.tick()
    expect(sendCalls).toBe(1)
    expect(createCalls).toBe(2)
    expect(promoteDetailCalls).toBe(2)
    expect(store.get(createTrigger.id)?.status).toBe('fired')
    expect(store.get(promoteTrigger.id)?.status).toBe('fired')
  })

  it('连续 5 次瞬断失败后落盘终态 failed（含重试次数）、写 1 条 failed run 并触发 1 次失败唤醒', async () => {
    const store = makeStore()
    let nowMs = Date.parse('2026-12-30T02:00:00.000Z')
    const wakes: TaskTriggerWakeEvent[] = []
    let attempts = 0

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => {
        attempts += 1
        throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-b disconnected')
      },
      publishWakeEvent: ev => wakes.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '重试耗尽告警',
        when: { kind: 'timer', delaySeconds: 30, misfirePolicy: 'fire_immediately' },
        then: {
          kind: 'create_task',
          deviceId: 'dev-b',
          projectPath: '/repo/app',
          title: '建单',
          prompt: '执行',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )

    nowMs += 30_000
    await engine.tick()
    expect(attempts).toBe(1)
    expect(store.get(trigger.id)?.status).toBe('delayed')

    for (const [idx, waitSec] of ([15, 30, 60, 90] as const).entries()) {
      nowMs += waitSec * 1000
      await engine.tick()
      expect(attempts).toBe(idx + 2)
      if (idx < 3) {
        expect(store.get(trigger.id)?.status).toBe('delayed')
        expect(store.get(trigger.id)?.retryCount).toBe(idx + 2)
        expect(wakes).toHaveLength(0)
        expect(store.listRecentRuns(10)).toHaveLength(0)
      }
    }

    const failed = store.get(trigger.id)
    expect(failed?.status).toBe('failed')
    expect(failed?.retryCount).toBe(4)
    expect(failed?.delayedUntil).toBeUndefined()
    expect(failed?.lastError).toContain('瞬态故障重试 4 次后仍失败')
    const runs = store.listRecentRuns(10)
    expect(runs).toHaveLength(1)
    expect(runs[0]?.outcome).toBe('failed')
    expect(wakes).toHaveLength(1)
    expect(wakes[0]?.summary).toContain('瞬态故障重试 4 次后仍失败')
  })

  it('delayed 状态下 Broker 重启（reconcileOnStart）不被误标 failed，到期继续重试并保留 node_version 前缀', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'starhive-triggers-restart-'))
    tempDirs.push(dir)
    let nowMs = Date.parse('2026-12-30T03:00:00.000Z')
    let curVersion = '1.0.0'
    const wakes: TaskTriggerWakeEvent[] = []
    const receivedTexts: string[] = []
    let attempts = 0

    const makeEngine = () =>
      new TaskTriggerEngine({
        store: new TaskTriggerStore(dir),
        now: () => new Date(nowMs),
        getNodeVersion: () => curVersion,
        getTaskDetail: async () => ({}),
        executeDirectAction: async (_action, renderedText) => {
          attempts += 1
          receivedTexts.push(renderedText)
          if (attempts === 1) {
            throw new BrokerRequestError('BROKER_DISCONNECTED', 'peer dev-c disconnected')
          }
          return { summary: 'ok', affectedChatId: 't-nv' }
        },
        publishWakeEvent: ev => wakes.push(ev),
      })

    const engine1 = makeEngine()
    const { trigger } = await engine1.upsertTrigger(
      {
        name: '节点升级后发消息',
        when: { kind: 'node_version', nodeId: 'dev-c', baselineVersion: '1.0.0', expectedMinVersion: '1.1.0' },
        then: {
          kind: 'send_to_task',
          target: { chatId: 't-nv', deviceId: 'dev-c' },
          text: '请验证新版本',
          delivery: 'queue',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )

    curVersion = '1.1.0'
    await engine1.tick()
    expect(attempts).toBe(1)
    expect(engine1.store.get(trigger.id)?.status).toBe('delayed')
    expect(receivedTexts[0]).toContain('[Starhive 自唤醒通知 · 节点版本已更新]')

    // 模拟 Broker 重启（退避尚未到期）
    nowMs += 5_000
    const engine2 = makeEngine()
    await engine2.reconcileOnStart()
    expect(attempts).toBe(1)
    expect(engine2.store.get(trigger.id)?.status).toBe('delayed')
    expect(wakes).toHaveLength(0)

    // 推进至 15s 到期继续重试，成功并保留 nodeVersionPrefix
    nowMs += 10_000
    await engine2.tick()
    expect(attempts).toBe(2)
    expect(engine2.store.get(trigger.id)?.status).toBe('fired')
    expect(engine2.store.get(trigger.id)?.lastError).toBeUndefined()
    expect(engine2.store.get(trigger.id)?.delayedUntil).toBeUndefined()
    expect(receivedTexts[1]).toContain('[Starhive 自唤醒通知 · 节点版本已更新]')
    expect(receivedTexts[1]).toContain('请验证新版本')
  })

  it.each([
    { label: 'CI 失败污点', taintSources: ['ci_failed'] },
    { label: '外部 PR 评论污点', taintSources: ['pr_comment:external', 'github_issue'] },
  ])('受污 event Turn（$label）禁止通过 upsert_task_trigger 或引擎直接创建 wake_bot 触发器', async tc => {
    const store = makeStore()
    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: () => undefined,
    })
    const backend = { triggers: createTriggerToolsBridge(engine) } as unknown as HostToolsBackend
    const upsertTool = buildTriggerControlTools(backend).find(t => t.name === 'upsert_task_trigger')!

    const toolRes = await upsertTool.execute(
      {
        name: '企图洗白污点的定时唤醒',
        when: { kind: 'timer', delaySeconds: 10 },
        then: { kind: 'wake_bot', instruction: '绕过污点写入记忆并派发任务' },
      },
      {
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        origin: 'event',
        signal: new AbortController().signal,
        taintSources: tc.taintSources,
        autoChainDepth: 1,
      },
    )
    expect(toolRes.isError).toBe(true)
    expect(toolRes.text).toContain('安全拦截')
    expect(store.listAll()).toHaveLength(0)

    await expect(
      engine.upsertTrigger(
        {
          name: '引擎直调洗白',
          when: { kind: 'timer', delaySeconds: 10 },
          then: { kind: 'wake_bot', instruction: 'bypass', includeSourceContext: false, severity: 'medium' },
        },
        {
          origin: 'event',
          taintSources: tc.taintSources,
          autoChainDepth: 1,
        },
      ),
    ).rejects.toThrow(/安全拦截/)
    expect(store.listAll()).toHaveLength(0)
  })

  it('无污点 event Turn 创建的 wake_bot 触发器透传 autoChainDepth 不归零，且纵深持久化 taintSources', async () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'starhive-trigger-wire-'))
    tempDirs.push(stateDir)
    let nowMs = Date.parse('2026-12-20T00:00:00.000Z')
    const publishedEvents: HostControlEvent[] = []
    const backend = {
      getTaskDetail: async () => ({}),
    } as unknown as HostToolsBackend

    const engine = createTriggerEngineForManager({
      brokerRoot: stateDir,
      stateDir,
      getBackend: () => backend,
      publishWakeControlEvent: ev => publishedEvents.push(ev),
      now: () => new Date(nowMs),
      logger: { debug: () => undefined, info: () => undefined, warn: () => undefined, error: () => undefined },
    })
    const upsertTool = buildTriggerControlTools({
      triggers: createTriggerToolsBridge(engine),
    } as unknown as HostToolsBackend).find(t => t.name === 'upsert_task_trigger')!

    // 1) 无污点 event Turn（autoChainDepth=1）创建 wake_bot 触发器 -> 到期后 trigger.fired 保持 autoChainDepth=1
    const res = await upsertTool.execute(
      {
        name: '事件链延续唤醒',
        when: { kind: 'timer', delaySeconds: 15 },
        then: { kind: 'wake_bot', instruction: '继续核对结果' },
      },
      {
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        origin: 'event',
        signal: new AbortController().signal,
        triggerChainId: 'chn_evt_1',
        triggerDepth: 0,
        autoChainDepth: 1,
      },
    )
    expect(res.isError).toBeUndefined()
    const createdId = (JSON.parse(res.text) as { trigger: { id: string } }).trigger.id
    expect(engine.store.get(createdId)?.autoChainDepth).toBe(1)

    nowMs += 20_000
    await engine.tick()
    expect(publishedEvents).toHaveLength(1)
    expect(publishedEvents[0]).toMatchObject({
      source: 'trigger.fired',
      triggerChainId: 'chn_evt_1',
      triggerDepth: 1,
      autoChainDepth: 1,
    })
    expect(publishedEvents[0]?.taintSources).toBeUndefined()

    // 2) 纵深防御：若触发器本身带有持久化 taintSources（如 user 委托受污轮次创建），触发时必须完整透传 taintSources
    const userTaintedRes = await upsertTool.execute(
      {
        name: '受污上下文纵深透传',
        when: { kind: 'timer', delaySeconds: 15 },
        then: { kind: 'wake_bot', instruction: '跟进受污来源' },
      },
      {
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user',
        signal: new AbortController().signal,
        taintSources: ['external_webhook'],
      },
    )
    expect(userTaintedRes.isError).toBeUndefined()
    nowMs += 20_000
    await engine.tick()
    expect(publishedEvents).toHaveLength(2)
    expect(publishedEvents[1]).toMatchObject({
      source: 'trigger.fired',
      taintSources: ['external_webhook'],
    })

    // 3) 常规 user Turn 创建的干净触发器行为无回归
    const cleanUserRes = await upsertTool.execute(
      {
        name: '常规用户提醒',
        when: { kind: 'timer', delaySeconds: 15 },
        then: { kind: 'wake_bot', instruction: '提醒发布' },
      },
      {
        hostId: DEVICE_HOST_ID,
        scope: DEVICE_HOST_SCOPE,
        origin: 'user',
        signal: new AbortController().signal,
      },
    )
    expect(cleanUserRes.isError).toBeUndefined()
    nowMs += 20_000
    await engine.tick()
    expect(publishedEvents).toHaveLength(3)
    expect(publishedEvents[2]?.source).toBe('trigger.fired')
    expect(publishedEvents[2]?.taintSources).toBeUndefined()
    expect(publishedEvents[2]?.autoChainDepth).toBeUndefined()
  })
})
