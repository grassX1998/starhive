import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { describe, expect, it, vi } from 'vitest'

import { STARHIVE_BOT_ID, type BrokerEvtBody, type TaskRemoteStatus } from '@starhive/protocol'

import { appendChatEvents, ensureChatDir, writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { createCopyWorkspace, saveCopyBaseManifest } from '../chat/storage/copyWorkspace.js'
import { writeMissionLedger } from '../chat/storage/missionStore.js'
import { writeTaskDeliveryState } from '../scm/deliveryStore.js'
import { writeTaskRemoteStatus } from '../scm/remoteStatusStore.js'
import { HostAgentManager } from './manager.js'
import { buildLayer0SystemPrefix, renderLayer2LiveStateBoard } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from './store.js'
import {
  TaskAutoRecycler,
  findHostedBotIdsWithPendingRecycles,
  matchesAutoRecycleOwner,
  resolveTaskAutoRecyclePolicy,
} from './taskAutoRecycle.js'
import { silentLogger } from '../log.js'
import { evaluateEventArchiveNonWorktreeGate } from './taskBridgeHelpers.js'
import { HostTaskBridge } from './taskBridge.js'
import { evaluateEventTurnApplyCopyGate } from './taskWorkspaceBridge.js'
import { buildScopedControlTools } from './toolsScoped.js'
import type { HostToolsBackend } from './toolsShared.js'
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
    ['interactive explore intent -> null', { taskIntent: 'explore' as const }, null],
    ['interactive plan intent -> null', { taskIntent: 'plan' as const }, null],
    ['explore explicit on_idle_grace (pipeline)', { taskIntent: 'explore' as const, recyclePolicy: 'on_idle_grace' as const }, 'on_idle_grace'],
    ['plan explicit on_stage_done (Mission/Flow override)', { taskIntent: 'plan' as const, recyclePolicy: 'on_stage_done' as const }, 'on_stage_done'],
    ['explicit on_idle_grace', { taskIntent: 'execute' as const, recyclePolicy: 'on_idle_grace' as const }, 'on_idle_grace'],
    ['explicit on_stage_done', { taskIntent: 'execute' as const, recyclePolicy: 'on_stage_done' as const }, 'on_stage_done'],
    ['cronScout proposal -> on_idle_grace', { cronScout: true, cronActionMode: 'plan' as const }, 'on_idle_grace'],
    ['cronScout task mode -> null', { cronScout: true, cronActionMode: 'task' as const }, null],
    ['manual policy locks ops task', { taskIntent: 'ops' as const, recyclePolicy: 'manual' as const }, null],
    ['manual policy locks cronScout', { cronScout: true, cronActionMode: 'plan' as const, recyclePolicy: 'manual' as const }, null],
    ['execute default -> null', { taskIntent: 'execute' as const }, null],
    ['orchestrator mission -> null', { taskKind: 'orchestrator' as const, recyclePolicy: 'on_stage_done' as const }, null],
  ])('resolves effective recycle policy (%s)', (_label, overrides, expected) => {
    expect(resolveTaskAutoRecyclePolicy(makeMeta('t-1', '/repo/app', overrides))).toBe(expected)
  })

  it.each([
    ['non-worktree ops + force=false -> allowed', { taskIntent: 'ops' as const }, false, true],
    ['non-worktree interactive explore -> blocked', { taskIntent: 'explore' as const }, false, false],
    ['non-worktree interactive plan -> blocked', { taskIntent: 'plan' as const }, false, false],
    ['non-worktree manual policy -> blocked', { taskIntent: 'ops' as const, recyclePolicy: 'manual' as const }, false, false],
    ['non-worktree pipeline explore (on_stage_done) -> allowed', { taskIntent: 'explore' as const, recyclePolicy: 'on_stage_done' as const }, false, true],
    ['non-worktree pipeline plan (cronScout) -> allowed', { taskIntent: 'plan' as const, cronScout: true }, false, true],
    ['non-worktree pipeline explore (missionId) -> allowed', { taskIntent: 'explore' as const, missionId: 'm-1' }, false, true],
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

    // 归属判定：Meta-Bot 统一兜底无主任务，Scenario Bot 仅回收自身显式任务
    expect(matchesAutoRecycleOwner(makeMeta('a', projectPath), { botId: STARHIVE_BOT_ID, botKind: 'starhive' })).toBe(true)
    expect(matchesAutoRecycleOwner(makeMeta('a', projectPath), { botId: scenarioBotId, botKind: 'scenario' })).toBe(false)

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
      await waitFor(() => starhiveArchives.length >= 2)
      await new Promise(resolve => setTimeout(resolve, 60))
      expect([...starhiveArchives].sort()).toEqual(['t-device', 't-starhive'])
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
      taskIntent: 'ops',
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

  it('blocks auto-recycle for unconfirmed planFiles, active subtasks, active triggers, and awaiting_confirmation while allowing explicit on_stage_done', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'
    await seedIdleTask(root, 't-plan-files', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
      planFiles: ['/workspace/starhive/implementation_plan.md'],
    })
    await seedIdleTask(root, 't-stage-plan-files', projectPath, {
      taskIntent: 'plan',
      recyclePolicy: 'on_stage_done',
      planFiles: ['/workspace/starhive/implementation_plan.md'],
    })
    await seedIdleTask(root, 't-sub-edge', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
      subtasks: [
        {
          linkId: 'lnk-1',
          target: { nodeId: 'nodeb', chatId: 'subremote001', projectPath: '/workspace/other' },
          relation: 'subtask',
          goal: '远端活跃子任务',
          idempotencyKey: 'idem-sub-1',
          createdAt: '2026-12-15T10:00:00.000Z',
          snapshot: { archived: false, updatedAt: '2026-12-15T10:00:00.000Z' },
        },
      ],
    })
    await seedIdleTask(root, 'tsublocalp01', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
    })
    await seedIdleTask(root, 'tsublocalc01', projectPath, {
      taskIntent: 'explore',
      parentTask: {
        linkId: 'lnk-2',
        parent: { nodeId: 'local', chatId: 'tsublocalp01', projectPath },
        ancestors: [],
        depth: 1,
        relation: 'subtask',
        goal: '本地子任务',
        idempotencyKey: 'idem-sub-2',
        createdAt: '2026-12-15T10:00:00.000Z',
      },
    })
    await seedIdleTask(root, 't-trigger-bound', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
    })
    await seedIdleTask(root, 't-confirm-wait', projectPath, {
      taskIntent: 'ops',
      recyclePolicy: 'on_idle_grace',
    })
    await seedIdleTask(root, 't-interactive-explore', projectPath, {
      taskIntent: 'explore',
      recyclePolicy: 'manual',
    })

    const archiveCalls: string[] = []
    let activeMissionVerify = true
    await seedIdleTask(root, 't-verify-bound', projectPath, {
      taskIntent: 'explore',
      recyclePolicy: 'on_stage_done',
    })
    const recycler = new TaskAutoRecycler({
      brokerRoot: root,
      store: {
        appendArchiveDigest: vi.fn(),
        appendTranscriptEntry: vi.fn((_m: unknown, e: unknown) => e),
      } as unknown as import('./store.js').HostAgentStore,
      confirmations: {
        getByChatId: (cid: string) =>
          cid === 't-confirm-wait' ? { chatId: cid, state: 'awaiting_confirmation' } : null,
        resolve: vi.fn(),
      } as unknown as import('./confirmationStore.js').TaskConfirmationStore,
      ensureMeta: () => ({ id: DEVICE_HOST_ID } as unknown as import('./store.js').HostAgentMetaRecord),
      isManagedProject: () => true,
      hasActiveTriggers: cid => cid === 't-trigger-bound',
      isActiveMissionStageTask: cid => activeMissionVerify && cid === 't-verify-bound',
      isStopped: () => false,
      isDraining: () => false,
      isTaskActivelyRunning: async () => false,
      archiveTask: async chatId => {
        archiveCalls.push(chatId)
        return { ok: true, projectPath }
      },
      buildStateBoard: async () => ({} as unknown as import('@starhive/protocol').HostAgentStateBoard),
      buildSummary: async () => ({} as unknown as import('@starhive/protocol').HostAgentSummary),
      emit: vi.fn(),
      now: () => new Date('2026-12-15T12:00:00.000Z'),
      logger: silentLogger,
    })

    try {
      expect(await recycler.tryRecycle('t-confirm-wait')).toEqual({ archived: false, reason: 'awaiting_confirmation' })
      expect(await recycler.tryRecycle('t-plan-files')).toEqual({ archived: false, reason: 'has_unconfirmed_plan' })
      expect(await recycler.tryRecycle('t-sub-edge')).toEqual({ archived: false, reason: 'has_active_subtasks' })
      expect(await recycler.tryRecycle('tsublocalp01')).toEqual({ archived: false, reason: 'has_active_subtasks' })
      expect(await recycler.tryRecycle('t-trigger-bound')).toEqual({ archived: false, reason: 'has_active_triggers' })
      expect(await recycler.tryRecycle('t-interactive-explore')).toEqual({ archived: false, reason: 'manual_policy' })
      expect(await recycler.tryRecycle('t-verify-bound')).toEqual({ archived: false, reason: 'mission_stage_active' })
      recycler.schedule('t-verify-bound', 0)
      expect(recycler.hasPending('t-verify-bound')).toBe(false)
      activeMissionVerify = false
      expect(await recycler.tryRecycle('t-verify-bound')).toEqual({ archived: true })
      expect(await recycler.tryRecycle('t-stage-plan-files')).toEqual({ archived: true })
      expect(archiveCalls).toEqual(['t-verify-bound', 't-stage-plan-files'])
    } finally {
      recycler.stop()
    }
  })

  it.each([
    ['event Turn blocks interactive explore', 'event' as const, { taskIntent: 'explore' }, true],
    ['event Turn blocks interactive plan', 'event' as const, { taskIntent: 'plan', recyclePolicy: 'manual' }, true],
    ['user Turn allows interactive explore', 'user' as const, { taskIntent: 'explore' }, false],
    ['user Turn allows interactive plan', 'user' as const, { taskIntent: 'plan' }, false],
    ['event Turn allows cronScout explore', 'event' as const, { taskIntent: 'explore', cronScout: true }, false],
    ['event Turn allows mission stage plan', 'event' as const, { taskIntent: 'plan', missionId: 'm-1' }, false],
    ['event Turn allows on_stage_done explore', 'event' as const, { taskIntent: 'explore', recyclePolicy: 'on_stage_done' }, false],
    ['event Turn allows flow triggerOrigin explore', 'event' as const, { taskIntent: 'explore', triggerOrigin: { kind: 'flow' } }, false],
    ['event Turn allows ops task', 'event' as const, { taskIntent: 'ops' }, false],
    ['event Turn allows execute task', 'event' as const, { taskIntent: 'execute' }, false],
  ])('toolsScoped archive_task hard guard (%s)', async (_label, origin, detail, expectBlocked) => {
    const archiveTask = vi.fn(async () => ({ ok: true }))
    const backend = {
      listManagedProjects: () => ['/workspace/starhive'],
      getStateBoard: vi.fn(),
      getTaskDetail: vi.fn(async () => detail),
      createTask: vi.fn(),
      sendToTask: vi.fn(),
      stopTask: vi.fn(),
      archiveTask,
      answerDecision: vi.fn(),
      resumeTaskDelivery: vi.fn(),
      setTaskConfirmationState: vi.fn(),
    } as unknown as HostToolsBackend

    const tools = buildScopedControlTools(DEVICE_HOST_SCOPE, backend)
    const archiveTool = tools.find(t => t.name === 'archive_task')!
    const res = await archiveTool.execute(
      { chatId: 't-guard-1' },
      { hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin, signal: new AbortController().signal },
    )
    if (expectBlocked) {
      expect(res.isError).toBe(true)
      expect(res.text).toContain('explore / plan')
      expect(archiveTask).not.toHaveBeenCalled()
    } else {
      expect(res.isError).toBeUndefined()
      expect(archiveTask).toHaveBeenCalledTimes(1)
    }
  })

  it('Layer 0 CORE_RULES_PROMPT embeds slimmed event-turn rules forbidding interactive explore/plan auto-archive and review_result noise on auto-recycled missions', () => {
    const prompt = buildLayer0SystemPrefix({ scope: DEVICE_HOST_SCOPE })
    expect(prompt).not.toContain('提前收口')
    expect(prompt).not.toContain('event Turn 专属归档与 L0 自主约束随事件轮次注入')
    expect(prompt).toContain('交互型 explore/plan 禁自动 archive_task')
    expect(prompt).toContain('自动安全回收的完成 Mission')
    expect(prompt).toContain('awaiting_confirmation(review_result)')
  })

  it.each<
    [
      string,
      'completed' | 'cancelled' | 'running' | null,
      Array<{
        status: 'merged' | 'completed' | 'skipped' | 'running'
        kind?: 'verify'
        verdict?: 'pass' | 'fail'
      }>,
      { skipVerifyPolicy?: boolean },
      boolean,
    ]
  >([
    ['bound to all-merged completed mission (bypasses manual) -> allowed', 'completed', [{ status: 'merged' }, { status: 'completed' }], {}, true],
    ['bound to completed mission with skipped stage + verify PASS -> allowed', 'completed', [{ status: 'merged' }, { status: 'skipped' }, { status: 'completed', kind: 'verify', verdict: 'pass' }], {}, true],
    ['bound to completed mission with skipped stage without verify -> blocked', 'completed', [{ status: 'merged' }, { status: 'skipped' }], {}, false],
    ['bound to completed mission with skipped verify stage -> blocked', 'completed', [{ status: 'merged' }, { status: 'skipped', kind: 'verify' }], {}, false],
    ['bound to completed mission with verificationPolicy=skip -> blocked', 'completed', [{ status: 'merged' }], { skipVerifyPolicy: true }, false],
    ['bound to cancelled mission -> blocked', 'cancelled', [{ status: 'merged' }], {}, false],
    ['bound to running mission -> blocked', 'running', [{ status: 'running' }], {}, false],
    ['unbound interactive plan task -> blocked', null, [], {}, false],
  ])('evaluates non-worktree event archive gate for Mission owner Plan Task (%s)', async (_label, phase, stageDefs, opts, expected) => {
    const root = makeRoot()
    const proj = '/repo/app'
    const planChatId = 't-plan-gate'
    const missionChatId = 'm-gate-1'
    if (phase !== null) {
      await ensureChatDir(root, missionChatId)
      await writeMissionLedger(root, missionChatId, {
        schemaVersion: 1,
        goal: '测试门禁',
        phase,
        ownerPlanChatId: planChatId,
        ...(opts.skipVerifyPolicy === true
          ? { verificationPolicy: { mode: 'skip' as const, skipReason: '跳过验收' } }
          : {}),
        milestones: [],
        stages: stageDefs.map((def, idx) => ({
          id: def.kind === 'verify' ? '__verify__' : `s${idx + 1}`,
          title: `Stage ${idx + 1}`,
          prompt: 'run',
          projectPath: proj,
          dependsOn: [],
          ...(def.kind !== undefined ? { kind: def.kind } : {}),
          status: def.status,
          advanceOn: def.kind === 'verify' ? 'completed' : 'pr_merged',
          ...(def.verdict !== undefined
            ? {
                artifacts: {
                  verifyResult: {
                    verdict: def.verdict,
                    tier: 'L2' as const,
                    summary: def.verdict === 'pass' ? '验收通过' : '验收失败',
                    checks: [],
                    findings: [],
                  },
                },
              }
            : {}),
          failureCount: 0,
          updatedAt: '2026-12-16T00:00:00.000Z',
        })),
        budget: { maxAutoTurns: 4, autoTurnsUsed: 0, maxChildTasks: 4, childTasksCreated: stageDefs.length, autoAdvanceEnabled: true },
        updatedAt: '2026-12-16T00:00:00.000Z',
      })
    }
    const planMeta = makeMeta(planChatId, proj, {
      taskIntent: 'plan',
      recyclePolicy: 'manual',
      ...(phase !== null ? { managedMissionId: missionChatId } : {}),
    })
    const res = await evaluateEventArchiveNonWorktreeGate(root, planMeta, false)
    expect(res.allowed).toBe(expected)
  })

  it('delegated tasks are only auto-recycled by executor bot and remote archived tasks project into recentAutoArchived', () => {
    const delegatedMeta = makeMeta('t-delegated-1', '/state/device-workspace', {
      title: 'Windows 节点巡检',
      orchestrator: {
        deviceId: 'win-node',
        hostId: 'bot:scn_win',
        botId: 'bot:scn_win',
        botName: 'win-node Ops',
        delegatedFromBotId: STARHIVE_BOT_ID,
        delegatedFromBotName: 'Starhive',
        delegationId: 'dlg_1',
        boundAt: '2026-12-16T00:00:00.000Z',
      },
    })
    // 执行方负责自动回收，委托方不负责自动回收
    expect(matchesAutoRecycleOwner(delegatedMeta, { botId: 'bot:scn_win', botKind: 'scenario' })).toBe(true)
    expect(matchesAutoRecycleOwner(delegatedMeta, { botId: STARHIVE_BOT_ID, botKind: 'starhive' })).toBe(false)
    expect(matchesAutoRecycleOwner(delegatedMeta, { botId: 'bot:scn_infra', botKind: 'scenario' })).toBe(false)
  })

  it('unlocks non-Git recycle deadlock, generalizes applied copy terminal state, and enforces HostAgent non-Git tools', async () => {
    const root = makeRoot()
    const proj = join(root, 'proj-nongit')
    const wtDir = join(root, 'worktrees')
    await mkdir(proj, { recursive: true })
    await writeFile(join(proj, 'index.txt'), 'hello\n')

    // 1. Non-Git execute inplace with explicit on_stage_done / on_idle_grace is allowed
    const inplaceStage = makeMeta('t-ng-stage', proj, {
      taskIntent: 'execute',
      recyclePolicy: 'on_stage_done',
      workspace: { mode: 'inplace', rootPath: proj, vcsKind: 'non-git' },
    })
    expect((await evaluateEventArchiveNonWorktreeGate(root, inplaceStage, false)).allowed).toBe(true)
    const inplaceDefault = makeMeta('t-ng-def', proj, {
      taskIntent: 'execute',
      workspace: { mode: 'inplace', rootPath: proj, vcsKind: 'non-git' },
    })
    expect((await evaluateEventArchiveNonWorktreeGate(root, inplaceDefault, false)).allowed).toBe(false)

    // 2. Copy task with unapplied changes is HARD BLOCKED even with on_stage_done
    const dirtyCopy = await createCopyWorkspace(wtDir, proj)
    await ensureChatDir(root, 't-copy-dirty')
    await saveCopyBaseManifest(root, 't-copy-dirty', dirtyCopy.manifest)
    await writeFile(join(dirtyCopy.copyPath, 'index.txt'), 'dirty\n')
    const dirtyCopyMeta = makeMeta('t-copy-dirty', proj, {
      taskIntent: 'execute',
      recyclePolicy: 'on_stage_done',
      workspace: {
        mode: 'copy',
        rootPath: dirtyCopy.copyPath,
        vcsKind: 'non-git',
        appliedCopyAt: '2026-12-16T01:00:00.000Z',
      },
    })
    expect((await evaluateEventArchiveNonWorktreeGate(root, dirtyCopyMeta, false)).allowed).toBe(false)

    // 3. Copy task with appliedCopyAt and 0 pending diff is allowed & auto-recycled via on_merged generalization
    const cleanCopy = await createCopyWorkspace(wtDir, proj)
    await ensureChatDir(root, 't-copy-clean')
    await saveCopyBaseManifest(root, 't-copy-clean', cleanCopy.manifest)
    await seedIdleTask(root, 't-copy-clean', proj, {
      taskIntent: 'execute',
      recyclePolicy: 'on_merged',
      workspace: {
        mode: 'copy',
        rootPath: cleanCopy.copyPath,
        vcsKind: 'non-git',
        appliedCopyAt: '2026-12-16T01:00:00.000Z',
      },
    })
    const cleanCopyMeta = makeMeta('t-copy-clean', proj, {
      taskIntent: 'execute',
      recyclePolicy: 'on_merged',
      workspace: {
        mode: 'copy',
        rootPath: cleanCopy.copyPath,
        vcsKind: 'non-git',
        appliedCopyAt: '2026-12-16T01:00:00.000Z',
      },
    })
    expect(resolveTaskAutoRecyclePolicy(cleanCopyMeta)).toBe('on_stage_done')
    expect((await evaluateEventArchiveNonWorktreeGate(root, cleanCopyMeta, false)).allowed).toBe(true)

    // 4. HostAgentTaskDigest projects deliveryMode, appliedCopyAt, hasUnappliedCopyChanges
    await seedIdleTask(root, 't-copy-dirty', proj, {
      taskIntent: 'execute',
      workspace: {
        mode: 'copy',
        rootPath: dirtyCopy.copyPath,
        vcsKind: 'non-git',
        appliedCopyAt: '2026-12-16T01:00:00.000Z',
      },
    })
    const dispatch = vi.fn(async (op: string, body: unknown) => {
      if (op === 'task.diff') return { mode: 'copy', vcsKind: 'non-git', files: [], patch: '', totalAdded: 0, totalRemoved: 0 }
      if (op === 'task.applyCopy') return { applied: true, written: ['index.txt'], deleted: [], conflicts: [], body }
      if (op === 'task.rollback') return { restored: ['index.txt'], removed: [], skippedConflicts: [] }
      return {}
    })
    const bridge = new HostTaskBridge({
      brokerRoot: root,
      getChat: () => ({ dispatch } as unknown as ChatManager),
      listManagedProjects: () => [proj],
    })
    const board = await bridge.buildStateBoard(DEVICE_HOST_SCOPE)
    const dirtyDigest = board.activeTasks.find(t => t.chatId === 't-copy-dirty')
    const cleanDigest = board.activeTasks.find(t => t.chatId === 't-copy-clean')
    expect(dirtyDigest?.deliveryMode).toBe('apply-copy')
    expect(dirtyDigest?.appliedCopyAt).toBe('2026-12-16T01:00:00.000Z')
    expect(dirtyDigest?.hasUnappliedCopyChanges).toBe(true)
    expect(cleanDigest?.hasUnappliedCopyChanges).toBe(false)

    // 5. HostAgent non-Git tools & event gate
    expect(evaluateEventTurnApplyCopyGate({ meta: dirtyCopyMeta, origin: 'event' }).allowed).toBe(false)
    const autoCopyMeta = { ...dirtyCopyMeta, workspace: { ...dirtyCopyMeta.workspace!, autoApplyCopy: true } }
    expect(evaluateEventTurnApplyCopyGate({ meta: autoCopyMeta, origin: 'event' }).allowed).toBe(true)
    expect(evaluateEventTurnApplyCopyGate({ meta: autoCopyMeta, origin: 'event', overwriteConflicts: true }).allowed).toBe(false)
    expect(
      evaluateEventTurnApplyCopyGate({ meta: autoCopyMeta, origin: 'event', taintSources: ['ci_failed'] }).allowed,
    ).toBe(false)
    expect(
      evaluateEventTurnApplyCopyGate({
        meta: { ...autoCopyMeta, sourceTrust: 'untrusted' },
        origin: 'event',
      }).allowed,
    ).toBe(false)
    expect(
      evaluateEventTurnApplyCopyGate({
        meta: { ...autoCopyMeta, taintSources: ['webhook:external'] },
        origin: 'event',
      }).allowed,
    ).toBe(false)
    expect(
      evaluateEventTurnApplyCopyGate({
        meta: { ...autoCopyMeta, sourceTrust: 'untrusted' },
        origin: 'user',
        taintSources: ['ci_failed'],
      }).allowed,
    ).toBe(true)

    // 纵深验证：经 bridge.applyTaskCopy 传入受污 event Turn 或命中受污目标任务时返回 policy_denied 且不派发 task.applyCopy
    await seedIdleTask(root, 't-copy-tainted', proj, {
      taskIntent: 'execute',
      sourceTrust: 'untrusted',
      workspace: {
        mode: 'copy',
        rootPath: dirtyCopy.copyPath,
        vcsKind: 'non-git',
        autoApplyCopy: true,
      },
    })
    dispatch.mockClear()
    const taintedTargetRes = await bridge.applyTaskCopy({
      chatId: 't-copy-tainted',
      scope: DEVICE_HOST_SCOPE,
      origin: 'event',
    })
    expect(taintedTargetRes.applied).toBe(false)
    expect(taintedTargetRes.blockedReason).toBe('policy_denied')
    const taintedTurnRes = await bridge.applyTaskCopy({
      chatId: 't-copy-dirty',
      scope: DEVICE_HOST_SCOPE,
      origin: 'event',
      taintSources: ['github_pr_comment'],
    })
    expect(taintedTurnRes.applied).toBe(false)
    expect(taintedTurnRes.blockedReason).toBe('policy_denied')
    expect(dispatch).not.toHaveBeenCalled()

    const tools = buildScopedControlTools(DEVICE_HOST_SCOPE, {
      listManagedProjects: () => [proj],
      getStateBoard: async () => board,
      getTaskDetail: async () => ({}),
      createTask: async () => ({ chatId: 'x', projectPath: proj }),
      sendToTask: async () => ({ ok: true }),
      stopTask: async () => ({ ok: true }),
      archiveTask: async () => ({ ok: true }),
      answerDecision: async () => ({ ok: true }),
      resumeTaskDelivery: async () => ({ ok: true, resumed: false, chatId: 'x' }),
      setTaskConfirmationState: async () => ({ ok: true, state: 'resolved' }),
      compressHistory: () => ({ spans: 0 }),
      getTaskDiff: input => bridge.getTaskDiff(input),
      applyTaskCopy: input => bridge.applyTaskCopy(input),
      rollbackTaskChanges: input => bridge.rollbackTaskChanges(input),
    } as HostToolsBackend)
    const toolNames = tools.map(t => t.name)
    expect(toolNames).toEqual(expect.arrayContaining(['get_task_diff', 'apply_task_copy', 'rollback_task_changes']))
    const rollbackEventRes = await bridge.rollbackTaskChanges({ chatId: 't-copy-clean', scope: DEVICE_HOST_SCOPE, origin: 'event' })
    expect('reason' in rollbackEventRes && rollbackEventRes.reason).toBe('policy_denied')
    const diffRes = await bridge.getTaskDiff({ chatId: 't-copy-clean', scope: DEVICE_HOST_SCOPE })
    expect(diffRes.mode).toBe('copy')
  })

  it('T9：35 次 schedule 正常结束后准时自动归档；合法后台任务滞后归零后 onChatEvent 自动补挂定时器并安全归档', async () => {
    const root = makeRoot()
    const projectPath = '/workspace/starhive'

    // (a) 35 次 schedule 全部正常 succeeded 后进入 idle，宽限期满准时归档
    const scheduleEvents: Array<Parameters<typeof appendChatEvents>[2][number]> = []
    let seq = 4
    for (let i = 1; i <= 35; i += 1) {
      scheduleEvents.push(
        { seq: seq++, event: { type: 'tool_call', id: `sch-${i}`, name: 'schedule', kind: 'schedule', status: 'running', summary: '定时任务 60s' } },
        { seq: seq++, event: { type: 'tool_call', id: `sch-${i}`, name: 'schedule', kind: 'schedule', status: 'succeeded', summary: '定时任务 60s' } },
      )
    }
    await seedIdleTask(root, 't-35-schedules', projectPath, { taskIntent: 'ops', recyclePolicy: 'on_idle_grace' }, scheduleEvents)

    // (b) 携带仍在运行的合法后台任务进入 idle：先被 actively_running 保护，待后台任务发出终态 tool_call 归零后自动补挂定时器并归档
    await seedIdleTask(
      root,
      't-bg-then-done',
      projectPath,
      { taskIntent: 'ops', recyclePolicy: 'on_idle_grace' },
      [
        {
          seq: 4,
          event: {
            type: 'tool_call',
            id: 'bg-dev',
            name: 'run_command',
            kind: 'shell',
            status: 'running',
            summary: '运行命令 pnpm dev',
            input: JSON.stringify({ CommandLine: 'pnpm dev', IsDaemon: true }),
          },
        },
      ],
    )

    const archived: string[] = []
    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
        if (op === 'task.archive') {
          archived.push(String(body.chatId))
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
      cronAutoRecycleGraceMs: 45,
      streamImpl: vi.fn(),
    })

    try {
      manager.onChatEvent({ chatId: 't-35-schedules', seq: seq - 1, event: { type: 'turn_state', state: 'idle' } })
      manager.onChatEvent({ chatId: 't-bg-then-done', seq: 4, event: { type: 'turn_state', state: 'idle' } })

      // (a) 准时归档；(b) 宽限期满后仍受 runningBgTasks 保护不提前回收
      await waitFor(() => archived.includes('t-35-schedules'))
      await new Promise(resolve => setTimeout(resolve, 90))
      expect(archived).toEqual(['t-35-schedules'])

      // (b) 合法后台任务结束并落盘终态 tool_call，随后经 onChatEvent 通知回收器重调度
      const settledEv = {
        type: 'tool_call' as const,
        id: 'bg-dev',
        name: 'run_command',
        kind: 'shell',
        status: 'succeeded' as const,
        summary: '运行命令 pnpm dev',
      }
      await appendChatEvents(root, 't-bg-then-done', [{ seq: 5, event: settledEv }])
      manager.onChatEvent({ chatId: 't-bg-then-done', seq: 5, event: settledEv })

      await waitFor(() => archived.includes('t-bg-then-done'))
      expect(archived).toEqual(['t-35-schedules', 't-bg-then-done'])
    } finally {
      manager.stop()
    }
  })
})
