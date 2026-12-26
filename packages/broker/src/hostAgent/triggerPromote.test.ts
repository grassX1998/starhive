import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { TaskTriggerAction } from '@starhive/protocol'

import { ChatOpError } from '../chat/errors.js'
import { ensureChatDir, writeChatMeta } from '../chat/log.js'
import { DEVICE_HOST_SCOPE } from './storeHelpers.js'
import type { HostToolsBackend } from './toolsShared.js'
import { TaskTriggerEngine, type TaskTriggerWakeEvent } from './triggerEngine.js'
import { listScopedTriggers } from './triggerRpc.js'
import { TaskTriggerStore, triggerInvolvesChatId } from './triggerStore.js'
import { executeDirectTriggerAction } from './triggerWiring.js'

const tempDirs: string[] = []

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true })
  }
})

function makeBackendStub(overrides: Partial<HostToolsBackend> = {}): HostToolsBackend {
  return {
    listManagedProjects: () => ['/repo/app'],
    getStateBoard: vi.fn(async () => ({
      generatedAt: '2026-12-16T00:00:00.000Z',
      scope: DEVICE_HOST_SCOPE,
      activeTasks: [],
      pendingDecisions: [],
      enabledCronsCount: 0,
    })),
    getTaskDetail: vi.fn(async () => ({})),
    createTask: vi.fn(async () => ({ chatId: 'new-1', projectPath: '/repo/app' })),
    sendToTask: vi.fn(async () => ({ ok: true })),
    promoteTaskWorkspace: vi.fn(async () => ({
      ok: true as const,
      promoted: true as const,
      chatId: 'plan-1',
      worktree: {
        branch: 'task/plan-1',
        baseBranch: 'master',
        repoRoot: '/repo/app',
        path: '/repo/worktrees/plan-1',
      },
      workspace: {
        mode: 'worktree' as const,
        vcsKind: 'git-remote' as const,
        rootPath: '/repo/worktrees/plan-1',
        readonly: false,
      },
      taskIntent: 'execute' as const,
      deliveryMode: 'pr' as const,
      effectiveDeliveryMode: 'autopilot' as const,
    })),
    stopTask: vi.fn(async () => ({ ok: true })),
    archiveTask: vi.fn(async () => ({ ok: true })),
    answerDecision: vi.fn(async () => ({ ok: true })),
    resumeTaskDelivery: vi.fn(async () => ({
      ok: true,
      resumed: true,
      chatId: 'c1',
      delivery: { phase: 'idle' } as never,
    })),
    setTaskConfirmationState: vi.fn(async () => ({ ok: true, state: 'resolved' })),
    listCrons: () => ({ jobs: [], recentRuns: [] }),
    compressHistory: () => ({ spans: 0 }),
    ...overrides,
  }
}

describe('TaskTrigger promote_task & 3A safeguards', () => {
  it('enforces user-only creation and execution-time createdOrigin check for promote_task', async () => {
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-perm-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const promoteSpy = vi.fn()
    const backend = makeBackendStub({
      getTaskDetail: vi.fn(async () => ({ chatId: 'plan-1', workspaceMode: 'inplace' })),
      promoteTaskWorkspace: promoteSpy,
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: (chatId, deviceId) => backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
      executeDirectAction: (action, rendered, meta) =>
        executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    await expect(
      engine.upsertTrigger(
        {
          name: '非法 event 创建晋升',
          when: { kind: 'task_event', target: { chatId: 'up-1' }, on: ['pr_merged'] },
          then: {
            kind: 'promote_task',
            target: { chatId: 'plan-1' },
            fetchRemote: true,
            includeSourceContext: true,
          },
        },
        { origin: 'event' },
      ),
    ).rejects.toThrow(/权限拒绝/)

    // 模拟绕过落盘的 tampered event-origin promote_task 记录，执行期必须二次拦截 + wake_bot
    store.save({
      id: 'trg_tampered',
      name: '篡改来源晋升',
      status: 'pending',
      when: { kind: 'task_event', target: { chatId: 'up-1' }, on: ['pr_merged'] },
      then: {
        kind: 'promote_task',
        target: { chatId: 'plan-1' },
        fetchRemote: true,
        includeSourceContext: true,
      },
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      onExpire: 'wake_bot',
      chainId: 'chn_t',
      chainDepth: 0,
      createdOrigin: 'event',
    })

    await engine.onTaskSignal({ chatId: 'up-1', event: 'pr_merged' })
    expect(promoteSpy).not.toHaveBeenCalled()
    expect(store.get('trg_tampered')?.status).toBe('failed')
    expect(store.get('trg_tampered')?.lastError).toContain('权限拒绝')
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.severity).toBe('high')
  })

  it('executes promote_task on pr_merged with 0-Token origin=user, fetchRemote=true, interpolation, and lightweight report', async () => {
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-promote-ok-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const promoteSpy = vi.fn(async () => ({
      ok: true as const,
      promoted: true as const,
      chatId: 'plan-1',
      worktree: {
        branch: 'task/plan-1',
        baseBranch: 'master',
        repoRoot: '/repo/app',
        path: '/repo/worktrees/plan-1',
      },
      workspace: {
        mode: 'worktree' as const,
        vcsKind: 'git-remote' as const,
        rootPath: '/repo/worktrees/plan-1',
        readonly: false,
      },
      taskIntent: 'execute' as const,
      deliveryMode: 'pr' as const,
      effectiveDeliveryMode: 'autopilot' as const,
    }))
    const details: Record<string, Record<string, unknown>> = {
      'up-1': {
        title: '上游协议 PR',
        branch: 'feat/proto',
        remoteStatus: { pr: { number: 345, state: 'open', url: 'https://github.com/org/repo/pull/345' } },
        lastAssistantText: '已完成协议扩展',
      },
      'plan-1': { title: '下游前端任务', workspaceMode: 'inplace', archived: false },
    }
    const backend = makeBackendStub({
      getTaskDetail: vi.fn(async chatId => details[chatId] ?? {}),
      promoteTaskWorkspace: promoteSpy,
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: (chatId, deviceId) => backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
      executeDirectAction: (action, rendered, meta) =>
        executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '上游合入后自动晋升下游',
        when: { kind: 'task_event', target: { chatId: 'up-1' }, on: ['pr_merged'] },
        then: {
          kind: 'promote_task',
          target: { chatId: 'plan-1' },
          baseRef: 'origin/master',
          fetchRemote: true,
          handoffNotes: '上游「{{source.title}}」({{source.prUrl}}) 已合入',
          message: '基于 {{source.branch}} 合入后的最新 master 立即开工',
          includeSourceContext: true,
        },
      },
      { origin: 'user' },
    )

    details['up-1'] = {
      ...details['up-1'],
      remoteStatus: { pr: { number: 345, state: 'merged', url: 'https://github.com/org/repo/pull/345' } },
    }
    await engine.onTaskSignal({ chatId: 'up-1', event: 'pr_merged' })

    expect(promoteSpy).toHaveBeenCalledTimes(1)
    expect(promoteSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'plan-1',
        origin: 'user',
        fetchRemote: true,
        baseRef: 'origin/master',
        handoffNotes: '上游「上游协议 PR」(https://github.com/org/repo/pull/345) 已合入',
        message: '基于 feat/proto 合入后的最新 master 立即开工',
      }),
    )
    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.severity).toBe('low')
    expect(wakeEvents[0]?.summary).toContain('上游已合入')
    expect(wakeEvents[0]?.instruction).toContain('无需请求二次确认')
  })

  it('handles idempotency (already worktree), archived/missing target, and promoted:false blocked', async () => {
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-edge-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const sendSpy = vi.fn(async () => ({ ok: true }))
    const promoteSpy = vi.fn(async () => ({
      ok: true as const,
      promoted: false as const,
      chatId: 'dirty-1',
      blocked: {
        reason: 'dirty_workspace' as const,
        dirtyFiles: 3,
        samplePaths: ['a.ts'],
        message: '主目录存在未提交改动',
      },
    }))
    const details: Record<string, Record<string, unknown>> = {
      'wt-1': { title: '已在 worktree', workspaceMode: 'worktree', archived: false },
      'arch-1': { title: '已归档', workspaceMode: 'inplace', archived: true },
      'dirty-1': { title: '脏工作区', workspaceMode: 'inplace', archived: false },
    }
    const backend = makeBackendStub({
      getTaskDetail: vi.fn(async chatId => {
        if (chatId === 'missing-1') throw new Error('NOT_FOUND')
        return details[chatId] ?? {}
      }),
      sendToTask: sendSpy,
      promoteTaskWorkspace: promoteSpy,
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: (chatId, deviceId) => backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
      executeDirectAction: (action, rendered, meta) =>
        executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    // 1) 目标已是 worktree -> 跳过晋升，补发 message，标 fired + 轻量汇报
    const { trigger: tWt } = await engine.upsertTrigger(
      {
        name: '已晋升幂等',
        when: { kind: 'task_event', target: { chatId: 'up-wt' }, on: ['pr_merged'] },
        then: {
          kind: 'promote_task',
          target: { chatId: 'wt-1' },
          message: '补发开工指令',
          fetchRemote: true,
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 'up-wt', event: 'pr_merged' })
    expect(promoteSpy).not.toHaveBeenCalled()
    expect(sendSpy).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'wt-1', text: '补发开工指令' }))
    expect(store.get(tWt.id)?.status).toBe('fired')
    expect(store.listRecentRuns(5)[0]?.summary).toContain('跳过重复晋升')

    // 2) 目标已归档 -> failed + wake_bot
    const { trigger: tArch } = await engine.upsertTrigger(
      {
        name: '已归档目标',
        when: { kind: 'task_event', target: { chatId: 'up-arch' }, on: ['pr_merged'] },
        then: { kind: 'promote_task', target: { chatId: 'arch-1' }, fetchRemote: true, includeSourceContext: false },
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 'up-arch', event: 'pr_merged' })
    expect(store.get(tArch.id)?.status).toBe('failed')
    expect(wakeEvents.at(-1)?.severity).toBe('high')
    expect(wakeEvents.at(-1)?.summary).toContain('已归档')

    // 3) 目标不存在 -> failed + wake_bot
    const { trigger: tMiss } = await engine.upsertTrigger(
      {
        name: '不存在目标',
        when: { kind: 'task_event', target: { chatId: 'up-miss' }, on: ['pr_merged'] },
        then: { kind: 'promote_task', target: { chatId: 'missing-1' }, fetchRemote: true, includeSourceContext: false },
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 'up-miss', event: 'pr_merged' })
    expect(store.get(tMiss.id)?.status).toBe('failed')
    expect(wakeEvents.at(-1)?.severity).toBe('high')

    // 4) promoted:false (dirty_workspace) -> 不得视为成功 -> failed + wake_bot
    const { trigger: tDirty } = await engine.upsertTrigger(
      {
        name: '脏工作区阻断',
        when: { kind: 'task_event', target: { chatId: 'up-dirty' }, on: ['pr_merged'] },
        then: { kind: 'promote_task', target: { chatId: 'dirty-1' }, fetchRemote: true, includeSourceContext: false },
      },
      { origin: 'user' },
    )
    await engine.onTaskSignal({ chatId: 'up-dirty', event: 'pr_merged' })
    expect(promoteSpy).toHaveBeenCalledTimes(1)
    expect(store.get(tDirty.id)?.status).toBe('failed')
    expect(store.get(tDirty.id)?.lastError).toContain('dirty_workspace')
    expect(wakeEvents.at(-1)?.severity).toBe('high')
  })

  it('retries CHAT_BUSY with 30s backoff up to 3 times and fails with wake_bot when exhausted', async () => {
    let nowMs = Date.parse('2026-12-16T02:00:00.000Z')
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-busy-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const promoteSpy = vi.fn(async () => {
      throw new ChatOpError('CHAT_BUSY', '任务正在执行，请待空闲后再晋升')
    })
    const backend = makeBackendStub({
      getTaskDetail: vi.fn(async () => ({ workspaceMode: 'inplace', archived: false })),
      promoteTaskWorkspace: promoteSpy,
    })

    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: (chatId, deviceId) => backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
      executeDirectAction: (action, rendered, meta) =>
        executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '繁忙退避重试',
        when: { kind: 'task_event', target: { chatId: 'up-busy' }, on: ['pr_merged'] },
        then: { kind: 'promote_task', target: { chatId: 'plan-busy' }, fetchRemote: true, includeSourceContext: false },
      },
      { origin: 'user' },
    )

    // 首次触发 -> delayed (retryCount=1)
    await engine.onTaskSignal({ chatId: 'up-busy', event: 'pr_merged' })
    expect(store.get(trigger.id)?.status).toBe('delayed')
    expect(store.get(trigger.id)?.retryCount).toBe(1)
    expect(wakeEvents).toHaveLength(0)

    // 第 2、3 次退避重试 -> 仍 delayed
    nowMs += 31_000
    await engine.tick()
    expect(store.get(trigger.id)?.status).toBe('delayed')
    expect(store.get(trigger.id)?.retryCount).toBe(2)

    nowMs += 31_000
    await engine.tick()
    expect(store.get(trigger.id)?.status).toBe('delayed')
    expect(store.get(trigger.id)?.retryCount).toBe(3)
    expect(wakeEvents).toHaveLength(0)

    // 第 4 次仍忙 -> 超限 failed + wake_bot
    nowMs += 31_000
    await engine.tick()
    expect(promoteSpy).toHaveBeenCalledTimes(4)
    expect(store.get(trigger.id)?.status).toBe('failed')
    expect(store.get(trigger.id)?.lastError).toContain('已重试 3 次')
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.severity).toBe('high')
  })

  it.each<TaskTriggerAction>([
    { kind: 'send_to_task', target: { chatId: 'c1' }, text: 'hi', delivery: 'queue', includeSourceContext: false },
    { kind: 'create_task', projectPath: '/repo/app', title: 't', prompt: 'p', includeSourceContext: false },
    { kind: 'stop_task', target: { chatId: 'c1' } },
    { kind: 'restart_task', target: { chatId: 'c1' }, delivery: 'queue', includeSourceContext: false },
    { kind: 'archive_task', target: { chatId: 'c1' } },
    { kind: 'promote_task', target: { chatId: 'c1' }, fetchRemote: true, includeSourceContext: false },
  ])('3A① direct action failure ($kind) wakes bot instead of failing silently', async action => {
    let nowMs = Date.parse('2026-12-16T03:00:00.000Z')
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-fail-wake-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const engine = new TaskTriggerEngine({
      store,
      now: () => new Date(nowMs),
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => {
        throw new Error(`simulated ${action.kind} failure`)
      },
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      { name: `fail-${action.kind}`, when: { kind: 'timer', delaySeconds: 10 }, then: action },
      { origin: 'user' },
    )
    nowMs += 15_000
    await engine.tick()

    expect(store.get(trigger.id)?.status).toBe('failed')
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.severity).toBe('high')
    expect(wakeEvents[0]?.summary).toContain(action.kind)
  })

  it('3A② terminates pr_merged trigger early with wake_bot when upstream PR becomes closed without merge', async () => {
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-closed-pr-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    let upstreamDetail: Record<string, unknown> = {
      title: '上游特性 PR',
      remoteStatus: { pr: { number: 401, state: 'open' } },
    }
    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => upstreamDetail,
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '等 PR 401 合入后晋升',
        when: { kind: 'task_event', target: { chatId: 'up-401' }, on: ['pr_merged'] },
        then: { kind: 'promote_task', target: { chatId: 'plan-401' }, fetchRemote: true, includeSourceContext: true },
      },
      { origin: 'user' },
    )

    upstreamDetail = {
      title: '上游特性 PR',
      remoteStatus: { pr: { number: 401, state: 'closed' } },
    }
    await engine.reconcilePendingEventTriggers()

    const updated = store.get(trigger.id)
    expect(updated?.status).toBe('cancelled')
    expect(updated?.cancelReason).toContain('PR #401')
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.summary).toContain('提前终止')
  })

  it('includes promote_task target in triggerInvolvesChatId and project-scoped listScopedTriggers', async () => {
    const brokerRoot = makeTempDir('starhive-trg-rpc-')
    const store = new TaskTriggerStore(join(brokerRoot, 'triggers'))
    await ensureChatDir(brokerRoot, 'plan-proj-a')
    await writeChatMeta(brokerRoot, {
      chatId: 'plan-proj-a',
      title: 'Project A Plan',
      cwd: '/workspace/proj-a',
      projectPath: '/workspace/proj-a',
      engine: 'claude',
      mode: 'default',
      kind: 'task',
      createdAt: '2026-12-16T00:00:00.000Z',
      updatedAt: '2026-12-16T00:00:00.000Z',
      configRev: 1,
      baseSeq: 0,
      pendingNativeConfirms: [],
      hostInstances: [],
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: async () => ({}),
      executeDirectAction: async () => ({ summary: 'ok' }),
      publishWakeEvent: () => undefined,
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '定时晋升 Project A',
        when: { kind: 'timer', delaySeconds: 60 },
        then: { kind: 'promote_task', target: { chatId: 'plan-proj-a' }, fetchRemote: true, includeSourceContext: true },
      },
      { origin: 'user' },
    )

    expect(triggerInvolvesChatId(trigger, 'plan-proj-a')).toBe(true)

    const listed = await listScopedTriggers(
      { brokerRoot, triggers: engine, assertManagedScope: s => s },
      { scope: { kind: 'project', projectPath: '/workspace/proj-a' } },
    )
    expect(listed.triggers.map(t => t.id)).toContain(trigger.id)
    expect(listed.taskMeta?.['plan-proj-a']?.title).toBe('Project A Plan')
  })

  it('forwards create_task trigger fields (ideaId/taskIntent/notifyOn/deliveryOverride/recyclePolicy), marks idea promoted, and emits lightweight notifyBot', async () => {
    const store = new TaskTriggerStore(makeTempDir('starhive-trg-create-'))
    const wakeEvents: TaskTriggerWakeEvent[] = []
    const createSpy = vi.fn(async () => ({
      chatId: 'downstream-1',
      projectPath: '/repo/app',
      branch: 'task/downstream-1',
      deviceId: 'dev-2',
    }))
    const markPromotedSpy = vi.fn(async () => null)
    const backend = makeBackendStub({
      createTask: createSpy,
      ideas: {
        list: () => ({ ideas: [], updatedAt: 0 }),
        get: () => undefined,
        upsert: vi.fn(),
        delete: vi.fn(),
        markPromoted: markPromotedSpy,
        getHourlyEventCreateCount: () => 0,
        recordEventCreate: () => undefined,
      },
    })

    const engine = new TaskTriggerEngine({
      store,
      getTaskDetail: (chatId, deviceId) => backend.getTaskDetail(chatId, DEVICE_HOST_SCOPE, deviceId),
      executeDirectAction: (action, rendered, meta) =>
        executeDirectTriggerAction(backend, action, rendered, meta),
      publishWakeEvent: ev => wakeEvents.push(ev),
    })

    const { trigger } = await engine.upsertTrigger(
      {
        name: '双 PR 合入后自动建下游任务',
        when: {
          kind: 'task_barrier',
          targets: [{ chatId: 'up-a' }, { chatId: 'up-b' }],
          on: ['pr_merged'],
          mode: 'all',
        },
        then: {
          kind: 'create_task',
          projectPath: '/repo/app',
          title: '合入后联调验证',
          prompt: '执行联调验证',
          taskIntent: 'execute',
          notifyOn: 'every_turn',
          deliveryOverride: { mode: 'autopilot', autoMerge: true },
          recyclePolicy: 'on_merged',
          ideaId: 'idea_follow_up_1',
          includeSourceContext: false,
        },
      },
      { origin: 'user' },
    )

    await engine.onTaskSignal({ chatId: 'up-a', event: 'pr_merged' })
    expect(createSpy).not.toHaveBeenCalled()
    await engine.onTaskSignal({ chatId: 'up-b', event: 'pr_merged' })

    expect(store.get(trigger.id)?.status).toBe('fired')
    expect(createSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        projectPath: '/repo/app',
        title: '合入后联调验证',
        taskIntent: 'execute',
        notifyOn: 'every_turn',
        deliveryOverride: { mode: 'autopilot', autoMerge: true },
        recyclePolicy: 'on_merged',
      }),
    )
    expect(markPromotedSpy).toHaveBeenCalledWith('idea_follow_up_1', {
      chatId: 'downstream-1',
      deviceId: 'dev-2',
    })
    expect(wakeEvents).toHaveLength(1)
    expect(wakeEvents[0]?.severity).toBe('low')
    expect(wakeEvents[0]?.summary).toContain('downstream-1')
    expect(wakeEvents[0]?.summary).toContain('task/downstream-1')
  })

  it('forwards notifyOn through promote_task trigger action', async () => {
    const promoteSpy = vi.fn(async () => ({
      ok: true as const,
      promoted: true as const,
      chatId: 'plan-1',
      worktree: {
        branch: 'task/plan-1',
        baseBranch: 'master',
        repoRoot: '/repo/app',
        path: '/repo/worktrees/plan-1',
      },
      workspace: {
        mode: 'worktree' as const,
        vcsKind: 'git-remote' as const,
        rootPath: '/repo/worktrees/plan-1',
        readonly: false,
      },
      taskIntent: 'execute' as const,
      deliveryMode: 'pr' as const,
      effectiveDeliveryMode: 'autopilot' as const,
    }))
    const backend = makeBackendStub({
      getTaskDetail: vi.fn(async () => ({ chatId: 'plan-1', workspaceMode: 'inplace' })),
      promoteTaskWorkspace: promoteSpy,
    })

    const res = await executeDirectTriggerAction(
      backend,
      {
        kind: 'promote_task',
        target: { chatId: 'plan-1' },
        fetchRemote: true,
        notifyOn: 'every_turn',
        includeSourceContext: true,
      },
      '',
      { triggerId: 'trg_promote_notify', triggerName: 'promote-notify', createdOrigin: 'user', snapshots: [] },
    )

    expect(res.affectedChatId).toBe('plan-1')
    expect(promoteSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        chatId: 'plan-1',
        notifyOn: 'every_turn',
      }),
    )
  })
})
