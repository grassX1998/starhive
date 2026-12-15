import { describe, expect, it, vi } from 'vitest'

import { STARHIVE_BOT_ID, type BrokerEvtBody, type TaskRemoteStatus } from '@starhive/protocol'

import { appendChatEvents, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { HostAgentManager } from './manager.js'
import { renderLayer2LiveStateBoard } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './store.js'
import {
  DEFAULT_PLAN_IDLE_GRACE_MS,
  MAX_SAFE_TIMEOUT_MS,
  TaskAutoRecycler,
  findHostedBotIdsWithPendingRecycles,
  isRecycleStalledTaskMeta,
  matchesAutoRecycleOwner,
  resolveTaskAutoRecyclePolicy,
} from './taskAutoRecycle.js'
import { silentLogger } from '../log.js'
import { evaluateEventArchiveNonWorktreeGate } from './taskBridgeHelpers.js'
import { useTempRoots } from './testFixtures.js'

const makeRoot = useTempRoots('starhive-task-recycle-')

const MOCK_ROUTE = {
  providerId: 'mock',
  providerName: 'Mock',
  model: 'mock-1',
  protocol: 'anthropic-messages' as const,
  endpointUrl: 'http://127.0.0.1:1/v1/messages',
  apiKey: 'sk-test',
}

function makeMeta(chatId: string, projectPath: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'agy',
    cwd: projectPath,
    mode: 'bypassPermissions',
    kind: 'task',
    projectPath,
    title: `任务 ${chatId}`,
    createdAt: '2026-12-15T01:00:00.000Z',
    updatedAt: '2026-12-15T01:00:00.000Z',
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

async function seedIdleTask(
  root: string,
  chatId: string,
  projectPath: string,
  overrides: Partial<ChatMeta> = {},
  extraEvents: Parameters<typeof appendChatEvents>[2] = [],
): Promise<void> {
  await ensureChatDir(root, chatId)
  await writeChatMeta(root, makeMeta(chatId, projectPath, overrides))
  await appendChatEvents(root, chatId, [
    {
      seq: 1,
      event: {
        type: 'message',
        message: { id: 'u1', role: 'user', text: '请执行检查', at: '2026-12-15T01:00:01.000Z' },
      },
    },
    {
      seq: 2,
      event: {
        type: 'message',
        message: { id: 'a1', role: 'assistant', text: '检查完成，结论已整理。', at: '2026-12-15T01:00:10.000Z' },
      },
    },
    { seq: 3, event: { type: 'turn_state', state: 'idle' } },
    ...extraEvents,
  ])
}

async function waitFor(predicate: () => boolean, timeoutMs = 1500): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise(resolve => setTimeout(resolve, 15))
  }
}

describe('TaskAutoRecycler unified 0-Token recycling & safety boundaries', () => {
  it.each([
    ['ops intent -> on_idle_grace', { taskIntent: 'ops' as const }, 'on_idle_grace'],
    ['explore intent -> on_idle_grace', { taskIntent: 'explore' as const }, 'on_idle_grace'],
    ['plan intent -> on_idle_grace', { taskIntent: 'plan' as const }, 'on_idle_grace'],
    ['plan explicit on_stage_done (Mission/Flow override)', { taskIntent: 'plan' as const, recyclePolicy: 'on_stage_done' as const }, 'on_stage_done'],
    ['explicit on_idle_grace', { taskIntent: 'execute' as const, recyclePolicy: 'on_idle_grace' as const }, 'on_idle_grace'],
    ['explicit on_stage_done', { taskIntent: 'execute' as const, recyclePolicy: 'on_stage_done' as const }, 'on_stage_done'],
    ['cronScout proposal -> on_idle_grace', { cronScout: true, cronActionMode: 'proposal' as const }, 'on_idle_grace'],
    ['cronScout task mode -> null', { cronScout: true, cronActionMode: 'task' as const }, null],
    ['manual policy locks ops task', { taskIntent: 'ops' as const, recyclePolicy: 'manual' as const }, null],
    ['manual policy locks cronScout', { cronScout: true, cronActionMode: 'proposal' as const, recyclePolicy: 'manual' as const }, null],
    ['execute default -> null', { taskIntent: 'execute' as const }, null],
    ['orchestrator mission -> null', { taskKind: 'orchestrator' as const, recyclePolicy: 'on_stage_done' as const }, null],
  ])('resolves effective recycle policy (%s)', (_label, overrides, expected) => {
    expect(resolveTaskAutoRecyclePolicy(makeMeta('t-1', '/repo/app', overrides))).toBe(expected)
  })

  it.each([
    ['non-worktree ops + force=false -> allowed', { taskIntent: 'ops' as const }, false, true],
    ['non-worktree explore + force=false -> allowed', { taskIntent: 'explore' as const }, false, true],
    ['non-worktree plan + force=false -> allowed', { taskIntent: 'plan' as const }, false, true],
    ['non-worktree readonly + force=false -> allowed', { workspace: { mode: 'inplace' as const, rootPath: '/repo/app', vcsKind: 'git-remote' as const, readonly: true } }, false, true],
    ['non-worktree ops + force=true -> blocked', { taskIntent: 'ops' as const }, true, false],
    ['non-worktree execute write task -> blocked', { taskIntent: 'execute' as const }, false, false],
    ['non-worktree default task -> blocked', {}, false, false],
  ])('evaluates non-worktree event archive gate (%s)', async (_label, overrides, force, expected) => {
    const root = makeRoot()
    const res = await evaluateEventArchiveNonWorktreeGate(
      root,
      makeMeta('t-gate', '/repo/app', overrides),
      force,
    )
    expect(res.allowed).toBe(expected)
  })

  it('applies distinct grace periods for on_stage_done vs on_idle_grace and recycles non-worktree ops/explore tasks with 0 LLM calls', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedIdleTask(root, 't-stage', projectPath, {
      title: '阶段调研',
      taskIntent: 'plan',
      recyclePolicy: 'on_stage_done',
    })
    await seedIdleTask(root, 't-ops', projectPath, {
      title: '设备巡检运维',
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
    })

    const archiveCalls: Array<{ chatId: string; force: boolean }> = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archiveCalls.push({ chatId: String(body.chatId), force: Boolean(body.force) })
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const streamImpl = vi.fn()
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: body => {
        events.push(body)
        return true
      },
      cronAutoRecycleGraceMs: 140,
      taskAutoRecycleStageDoneGraceMs: 25,
      streamImpl,
    })

    try {
      manager.onChatEvent({ chatId: 't-stage', seq: 3, event: { type: 'turn_state', state: 'idle' } })
      manager.onChatEvent({ chatId: 't-ops', seq: 3, event: { type: 'turn_state', state: 'idle' } })

      // on_stage_done 先于 on_idle_grace 触发
      await waitFor(() => archiveCalls.some(c => c.chatId === 't-stage'))
      expect(archiveCalls.some(c => c.chatId === 't-ops')).toBe(false)

      // 等待 on_idle_grace 到期并完成系统事件落盘
      await waitFor(
        () =>
          events.filter(
            e =>
              e.event.type === 'entry_appended' &&
              e.event.entry.kind === 'system_event' &&
              e.event.entry.source === 'task.auto_archived',
          ).length >= 2,
      )
      expect(archiveCalls).toEqual([
        { chatId: 't-stage', force: false },
        { chatId: 't-ops', force: false },
      ])
      expect(streamImpl).toHaveBeenCalledTimes(0)
      const autoArchived = events.filter(
        e => e.event.type === 'entry_appended' && e.event.entry.kind === 'system_event' && e.event.entry.source === 'task.auto_archived',
      )
      expect(autoArchived).toHaveLength(2)
      expect(manager.store.readArchiveDigests(DEVICE_HOST_ID).map(d => d.refId)).toEqual(['t-stage', 't-ops'])
    } finally {
      manager.stop()
    }
  })

  it('circuit-breaks on closed unmerged PR, delivery autopilot, manual policy, interrupted, latest-turn error, no assistant reply, running bg tool, and replied confirmation', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'

    // 1. prState === 'closed' (unmerged)
    await seedIdleTask(root, 't-pr-closed', projectPath, { taskIntent: 'explore', recyclePolicy: 'on_stage_done' })
    const closedPr: TaskRemoteStatus = {
      provider: 'github',
      host: 'github.com',
      ownerRepo: 'org/starhive',
      branch: 'task/t-pr-closed',
      baseBranch: 'master',
      pr: { number: 77, title: 'closed', url: 'https://github.com/org/starhive/pull/77', state: 'closed', draft: false, autoMergeEnabled: false },
      ci: { state: 'none', total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      mergedIntoBase: false,
      syncedAt: '2026-12-15T01:01:00.000Z',
    }
    await writeTaskRemoteStatus(root, 't-pr-closed', closedPr)

    // 2. DeliveryAutopilot active
    await seedIdleTask(root, 't-delivery', projectPath, { taskIntent: 'explore', recyclePolicy: 'on_stage_done' })
    await writeTaskDeliveryState(root, 't-delivery', {
      phase: 'watching',
      policy: {
        autoMerge: true,
        mergeMethod: 'squash',
        autoFixCi: true,
        autoResolveConflict: false,
        conflictStrategy: 'rebase',
        maxCiFixRounds: 2,
        maxConflictRounds: 1,
      },
      ciFixRounds: 0,
      conflictRounds: 0,
      updatedAt: '2026-12-15T01:01:00.000Z',
    })

    // 3. manual policy
    await seedIdleTask(root, 't-manual', projectPath, { taskIntent: 'ops', recyclePolicy: 'manual' })

    // 4. interrupted turn
    await ensureChatDir(root, 't-interrupted')
    await writeChatMeta(root, makeMeta('t-interrupted', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_stage_done' }))
    await appendChatEvents(root, 't-interrupted', [
      { seq: 1, event: { type: 'message', message: { id: 'a1', role: 'assistant', text: '部分输出', at: '2026-12-15T01:00:05.000Z' } } },
      { seq: 2, event: { type: 'turn_state', state: 'interrupted', reason: 'user_interrupt' } },
    ])

    // 5. latest turn has error (even with assistant message)
    await seedIdleTask(root, 't-err', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_stage_done' }, [
      { seq: 4, event: { type: 'error', kind: 'engine', message: 'rate limit exceeded' } },
      { seq: 5, event: { type: 'turn_state', state: 'idle' } },
    ])

    // 6. no valid assistant reply after latest user message
    await ensureChatDir(root, 't-noreply')
    await writeChatMeta(root, makeMeta('t-noreply', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_stage_done' }))
    await appendChatEvents(root, 't-noreply', [
      { seq: 1, event: { type: 'message', message: { id: 'u1', role: 'user', text: '请排查', at: '2026-12-15T01:00:01.000Z' } } },
      { seq: 2, event: { type: 'turn_state', state: 'idle' } },
    ])

    // 7. running background tool
    await seedIdleTask(root, 't-bg', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_stage_done' }, [
      { seq: 4, event: { type: 'tool_call', id: 'tc-1', name: 'run_command', status: 'running', summary: 'tail -f' } },
    ])

    // 8. confirmation in 'replied' state (non-resolved)
    await seedIdleTask(root, 't-replied', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_stage_done' })

    const archiveCalls: string[] = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archiveCalls.push(String(body.chatId))
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      cronAutoRecycleGraceMs: 25,
      taskAutoRecycleStageDoneGraceMs: 25,
    })

    try {
      manager.confirmations.upsertPending(
        { taskRef: { chatId: 't-replied', title: '已回复待收口', projectPath }, category: 'review_result', summary: '等待结果' },
        '2026-12-15T01:01:00.000Z',
      )
      manager.confirmations.markReplied('t-replied', 5, '2026-12-15T01:01:10.000Z')

      const allIds = ['t-pr-closed', 't-delivery', 't-manual', 't-interrupted', 't-err', 't-noreply', 't-bg', 't-replied']
      for (const cid of allIds) {
        manager.scheduleTaskAutoRecycle(cid, 10)
      }
      await new Promise(resolve => setTimeout(resolve, 100))
      expect(archiveCalls).toEqual([])
    } finally {
      manager.stop()
    }
  })

  it('mounts TaskAutoRecycler on Meta-Bot & Scenario Bot runtimes with strict ownership isolation and restart anti-entropy scan', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    const scenarioBotId = 'bot:scenario:ops'

    await seedIdleTask(root, 't-starhive', projectPath, {
      taskIntent: 'explore',
      recyclePolicy: 'on_idle_grace',
      updatedAt: '2026-12-15T00:00:00.000Z',
      orchestrator: { deviceId: 'dev-1', hostId: STARHIVE_BOT_ID, botId: STARHIVE_BOT_ID, botName: 'Starhive', boundAt: '2026-12-15T00:00:00.000Z' },
    })
    await seedIdleTask(root, 't-scenario', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
      updatedAt: '2026-12-15T00:00:00.000Z',
      orchestrator: { deviceId: 'dev-1', hostId: scenarioBotId, botId: scenarioBotId, botName: 'Ops Bot', boundAt: '2026-12-15T00:00:00.000Z' },
    })
    await seedIdleTask(root, 't-device', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
      updatedAt: '2026-12-15T00:00:00.000Z',
    })

    // findHostedBotIdsWithPendingRecycles 精准找出有待回收任务的非 Host 托管 Bot
    const pendingBots = await findHostedBotIdsWithPendingRecycles(root, new Set([STARHIVE_BOT_ID, scenarioBotId, 'bot:scenario:empty']))
    expect([...pendingBots].sort()).toEqual([scenarioBotId, STARHIVE_BOT_ID].sort())

    // 归属判定：Meta-Bot 不抢占 deviceHost 或 Scenario Bot 任务
    expect(matchesAutoRecycleOwner(makeMeta('a', projectPath), { botId: STARHIVE_BOT_ID, botKind: 'starhive' })).toBe(false)
    expect(matchesAutoRecycleOwner(makeMeta('a', projectPath), { botId: 'bot:host:dev-1', botKind: 'host' })).toBe(true)

    const starhiveArchives: string[] = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          starhiveArchives.push(String(body.chatId))
          return { archived: true }
        }
        return {}
      }),
    } as unknown as ChatManager

    const starhiveRuntime = new HostAgentManager({
      brokerRoot: root,
      botContext: { id: STARHIVE_BOT_ID, kind: 'starhive', name: 'Starhive', description: 'Meta-Bot', personaPrompt: '' },
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      now: () => new Date('2026-12-15T01:00:00.000Z'),
      cronAutoRecycleGraceMs: 10 * 60 * 1000,
    })

    try {
      starhiveRuntime.start()
      await waitFor(() => starhiveArchives.length >= 1)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect(starhiveArchives).toEqual(['t-starhive'])
    } finally {
      starhiveRuntime.stop()
    }
  })

  it('exposes autoRecycleAt, recycleStalled (>24h), recentAutoArchived (<=5 within 24h) without inflating active counts, and cancels countdown on manual lock', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    const nowIso = '2026-12-15T12:00:00.000Z'

    await seedIdleTask(root, 't-countdown', projectPath, {
      title: '巡检倒计时任务',
      taskIntent: 'ops',
      updatedAt: '2026-12-15T11:59:00.000Z',
    })
    await seedIdleTask(root, 't-stalled', projectPath, {
      title: '滞留超24h任务',
      taskIntent: 'explore',
      updatedAt: '2026-12-14T10:00:00.000Z',
    })
    await seedIdleTask(root, 't-stalled-manual', projectPath, {
      title: '手动锁定任务',
      taskIntent: 'ops',
      recyclePolicy: 'manual',
      updatedAt: '2026-12-13T10:00:00.000Z',
    })
    await writeChatMeta(root, {
      ...makeMeta('t-arch-1', projectPath, { title: '近期自动回收1', taskIntent: 'ops' }),
      archived: true,
      closedAt: '2026-12-15T11:00:00.000Z',
    })

    const fakeChat = {
      dispatch: vi.fn(async () => ({ archived: true })),
      invalidateChatSummary: vi.fn(),
    } as unknown as ChatManager

    const manager = new HostAgentManager({
      brokerRoot: root,
      getChat: () => fakeChat,
      listManagedProjects: () => [projectPath],
      listLlmModels: () => [],
      resolveLlmRoute: () => ({ ok: true, route: MOCK_ROUTE }),
      publishEvent: () => true,
      cronAutoRecycleGraceMs: 10 * 60_000,
      now: () => new Date(nowIso),
    })

    try {
      for (let i = 1; i <= 6; i += 1) {
        manager.store.appendArchiveDigest(DEVICE_HOST_ID, {
          at: `2026-12-15T11:0${i}:00.000Z`,
          kind: 'task',
          refId: `t-arch-${i}`,
          line: `设备运维完成，自动安全归档任务「近期自动回收${i}」(t-arch-${i})`,
          projectPath,
          autoArchived: true,
        })
      }
      manager.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at: '2026-12-13T09:00:00.000Z',
        kind: 'task',
        refId: 't-arch-old',
        line: '设备运维完成，自动安全归档任务「超24h旧记录」(t-arch-old)',
        projectPath,
        autoArchived: true,
      })
      manager.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at: '2026-12-15T11:30:00.000Z',
        kind: 'task',
        refId: 't-manual-arch',
        line: '用户手动归档任务「开发交付」(t-manual-arch)',
        projectPath,
      })

      manager.scheduleTaskAutoRecycle('t-countdown', 8 * 60_000)
      await new Promise(resolve => setTimeout(resolve, 30))

      const agentRes = await manager.getAgent(DEVICE_HOST_SCOPE)
      const countdownDigest = agentRes.board.activeTasks.find(t => t.chatId === 't-countdown')
      const stalledDigest = agentRes.board.activeTasks.find(t => t.chatId === 't-stalled')
      const manualDigest = agentRes.board.activeTasks.find(t => t.chatId === 't-stalled-manual')

      expect(countdownDigest?.autoRecycleAt).toBe('2026-12-15T12:08:00.000Z')
      expect(countdownDigest?.recycleStalled).toBeUndefined()
      expect(stalledDigest?.recycleStalled).toBe(true)
      expect(manualDigest?.recycleStalled).toBeUndefined()

      expect(agentRes.board.recentAutoArchived).toHaveLength(5)
      expect(agentRes.board.recentAutoArchived?.[0]?.chatId).toBe('t-arch-6')
      expect(agentRes.board.recentAutoArchived?.some(r => r.chatId === 't-arch-old')).toBe(false)
      expect(agentRes.board.recentAutoArchived?.some(r => r.chatId === 't-manual-arch')).toBe(false)
      expect(agentRes.summary.activeTasksCount).toBe(3)

      const boardText = renderLayer2LiveStateBoard({
        board: agentRes.board,
        pendingProposals: [],
        crons: [],
      })
      expect(boardText).toContain('⏳已滞留>24h(需手动处理/归档)')

      manager.onTaskRecyclePolicyChanged('t-countdown', 'manual')
      expect(manager.getTaskAutoRecycleAt('t-countdown')).toBeUndefined()
      const afterLock = await manager.getAgent(DEVICE_HOST_SCOPE)
      expect(afterLock.board.activeTasks.find(t => t.chatId === 't-countdown')?.autoRecycleAt).toBeUndefined()
    } finally {
      manager.stop()
    }
  })

  it('retains standalone plan tasks for 30 days across 32-bit timer chunks, restores remaining grace on restart, and preserves 60s on_stage_done override', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    const baseMs = Date.parse('2026-12-15T00:00:00.000Z')
    const DAY_MS = 24 * 60 * 60 * 1000

    await seedIdleTask(root, 't-plan-standalone', projectPath, {
      title: '独立方案设计',
      taskIntent: 'plan',
      recyclePolicy: 'on_idle_grace',
      updatedAt: new Date(baseMs).toISOString(),
    })
    await seedIdleTask(root, 't-plan-stage', projectPath, {
      title: 'Flow 显式短宽限期方案子任务',
      taskIntent: 'plan',
      recyclePolicy: 'on_stage_done',
      updatedAt: new Date(baseMs).toISOString(),
    })
    await seedIdleTask(root, 't-plan-restart', projectPath, {
      title: '重启恢复的方案任务',
      taskIntent: 'plan',
      updatedAt: new Date(baseMs - 2 * DAY_MS).toISOString(),
    })

    // 独立 plan 任务在 25 小时时不应误报滞留，满 30 天后才进入滞留判定
    const standaloneMeta = makeMeta('t-plan-standalone', projectPath, {
      taskIntent: 'plan',
      recyclePolicy: 'on_idle_grace',
      updatedAt: new Date(baseMs).toISOString(),
    })
    expect(isRecycleStalledTaskMeta(standaloneMeta, baseMs + 25 * 60 * 60 * 1000, false)).toBe(false)
    expect(isRecycleStalledTaskMeta(standaloneMeta, baseMs + DEFAULT_PLAN_IDLE_GRACE_MS, false)).toBe(true)

    const archiveCalls: Array<{ chatId: string; force: boolean; at: number }> = []
    const store = {
      appendArchiveDigest: vi.fn(),
      appendTranscriptEntry: vi.fn((_meta: unknown, entry: unknown) => entry),
    } as unknown as import('./store.js').HostAgentStore
    const confirmations = {
      getByChatId: () => null,
      resolve: vi.fn(),
    } as unknown as import('./confirmationStore.js').TaskConfirmationStore

    const realSetTimeout = globalThis.setTimeout
    const waitUntil = async (predicate: () => boolean, timeoutMs = 1500) => {
      for (let i = 0; i < timeoutMs / 10; i += 1) {
        if (predicate()) return
        await new Promise<void>(resolve => realSetTimeout(resolve, 10))
      }
    }

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] })
    vi.setSystemTime(baseMs)
    const recycler = new TaskAutoRecycler({
      brokerRoot: root,
      store,
      confirmations,
      ensureMeta: () => ({ id: DEVICE_HOST_ID } as unknown as import('./store.js').HostAgentMetaRecord),
      isManagedProject: () => true,
      isStopped: () => false,
      isDraining: () => false,
      isTaskActivelyRunning: async () => false,
      archiveTask: async (chatId, _scope, force) => {
        archiveCalls.push({ chatId, force, at: Date.now() })
        return { ok: true, projectPath }
      },
      buildStateBoard: async () => ({} as unknown as import('@starhive/protocol').HostAgentStateBoard),
      buildSummary: async () => ({} as unknown as import('@starhive/protocol').HostAgentSummary),
      emit: vi.fn(),
      now: () => new Date(Date.now()),
      logger: silentLogger,
    })

    try {
      // 模拟空闲事件触发调度，并执行重启反熵扫描恢复 t-plan-restart（已过 2 天，剩余 28 天）
      recycler.onChatEvent({ chatId: 't-plan-standalone', seq: 3, event: { type: 'turn_state', state: 'idle' } })
      recycler.onChatEvent({ chatId: 't-plan-stage', seq: 3, event: { type: 'turn_state', state: 'idle' } })
      await waitUntil(() => recycler.hasPending('t-plan-standalone') && recycler.hasPending('t-plan-stage'))
      await recycler.scanPendingOnStart()

      expect(recycler.getAutoRecycleAt('t-plan-standalone')).toBe(
        new Date(baseMs + DEFAULT_PLAN_IDLE_GRACE_MS).toISOString(),
      )
      expect(recycler.getAutoRecycleAt('t-plan-restart')).toBe(
        new Date(baseMs + 28 * DAY_MS).toISOString(),
      )

      // 60 秒后：仅显式 on_stage_done 的 t-plan-stage 被回收，独立 plan 绝不误回收
      await vi.advanceTimersByTimeAsync(60 * 1000)
      await waitUntil(() => archiveCalls.length >= 1)
      expect(archiveCalls.map(c => c.chatId)).toEqual(['t-plan-stage'])

      // 推进至 10 分钟、直至跨越 MAX_SAFE_TIMEOUT_MS（24.85 天）第一段唤醒：均不提前触发
      await vi.advanceTimersByTimeAsync(10 * 60 * 1000)
      await new Promise<void>(resolve => realSetTimeout(resolve, 25))
      expect(archiveCalls.map(c => c.chatId)).toEqual(['t-plan-stage'])

      const toFirstChunkMs = MAX_SAFE_TIMEOUT_MS - (60 * 1000 + 10 * 60 * 1000) + 1000
      await vi.advanceTimersByTimeAsync(toFirstChunkMs)
      await new Promise<void>(resolve => realSetTimeout(resolve, 25))
      expect(archiveCalls.map(c => c.chatId)).toEqual(['t-plan-stage'])
      expect(recycler.hasPending('t-plan-standalone')).toBe(true)
      expect(recycler.hasPending('t-plan-restart')).toBe(true)

      // 推进至第 28 天：重启恢复的 t-plan-restart（累计满 30 天）触发回收，t-plan-standalone 仍保留
      await vi.advanceTimersByTimeAsync(baseMs + 28 * DAY_MS - Date.now())
      await waitUntil(() => archiveCalls.length >= 2)
      expect(archiveCalls.map(c => c.chatId)).toEqual(['t-plan-stage', 't-plan-restart'])
      expect(recycler.hasPending('t-plan-standalone')).toBe(true)

      // 推进至满 30 天：t-plan-standalone 安全自动归档（force=false）
      await vi.advanceTimersByTimeAsync(baseMs + DEFAULT_PLAN_IDLE_GRACE_MS - Date.now())
      await waitUntil(() => archiveCalls.length >= 3)
      expect(archiveCalls).toEqual([
        { chatId: 't-plan-stage', force: false, at: baseMs + 60 * 1000 },
        { chatId: 't-plan-restart', force: false, at: baseMs + 28 * DAY_MS },
        { chatId: 't-plan-standalone', force: false, at: baseMs + DEFAULT_PLAN_IDLE_GRACE_MS },
      ])
    } finally {
      recycler.stop()
      vi.useRealTimers()
    }
  })
})
