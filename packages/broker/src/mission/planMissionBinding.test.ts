import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'

import type { ChatStreamEvent, MissionStageInput, TaskRecyclePolicy } from '@starhive/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, readChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { createSubtaskIpcServer, type SubtaskIpcServer } from '../chat/subtaskIpc.js'
import {
  callSubtaskIpc,
  isPlanTaskContext,
  runTaskMcpServer,
  visibleTaskMcpTools,
} from '../chat/taskMcpServer.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { BrokerRequestError } from '../shared/errors.js'
import { MissionRunner } from './missionRunner.js'
import { MissionService, dispatchMissionRpc } from './missionService.js'

const NOW = '2026-12-15T10:00:00.000Z'

function makeMeta(chatId: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'claude',
    cwd: '/repo/starhive',
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    kind: 'task',
    taskKind: 'execution',
    taskIntent: 'plan',
    recyclePolicy: 'on_idle_grace',
    projectPath: '/repo/starhive',
    workspace: {
      mode: 'inplace',
      rootPath: '/repo/starhive',
      vcsKind: 'git-remote',
      readonly: true,
    },
    createdAt: NOW,
    updatedAt: NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeStage(id: string, projectPath = '/repo/starhive'): MissionStageInput {
  return {
    id,
    title: `阶段 ${id}`,
    prompt: `完成阶段 ${id}`,
    projectPath,
  }
}

describe('PR 2 · Plan Task 提议与绑定 Mission（双向绑定 / Draft-First / 安全护栏 / MCP）', () => {
  let root: string
  let seq = 0
  let missionSeq = 0
  let createdStageTasks: Array<{ missionChatId: string; stageId: string; chatId: string }>
  let recyclePolicyEvents: Array<{ chatId: string; policy: TaskRecyclePolicy }>
  let emittedEvents: Array<{ chatId: string; event: ChatStreamEvent }>
  let runner: MissionRunner
  let service: MissionService
  let ipc: SubtaskIpcServer | null = null

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'starhive-plan-mission-'))
    seq = 0
    missionSeq = 0
    createdStageTasks = []
    recyclePolicyEvents = []
    emittedEvents = []

    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        if (op === 'task.create') {
          const req = body as { projectPath: string; title?: string; taskKind?: 'execution' | 'orchestrator' }
          missionSeq += 1
          const chatId = `miss${String(missionSeq).padStart(8, '0')}`
          await writeChatMeta(
            root,
            makeMeta(chatId, {
              title: req.title ?? 'Mission',
              taskKind: req.taskKind ?? 'orchestrator',
              taskIntent: undefined,
              recyclePolicy: undefined,
              projectPath: req.projectPath,
              workspace: { mode: 'none', rootPath: root, vcsKind: 'non-git', readonly: true },
            }),
          )
          return { chatId }
        }
        throw new Error(`unexpected op: ${op}`)
      }),
      invalidateChatSummary: vi.fn(),
    } as unknown as ChatManager

    runner = new MissionRunner({
      brokerRoot: root,
      createStageTask: async input => {
        seq += 1
        const chatId = `stgt${String(seq).padStart(8, '0')}`
        createdStageTasks.push({ missionChatId: input.missionChatId, stageId: input.stageId, chatId })
        await writeChatMeta(
          root,
          makeMeta(chatId, {
            taskIntent: 'execute',
            missionId: input.missionChatId,
            workspace: { mode: 'worktree', rootPath: '/wt', vcsKind: 'git-remote' },
          }),
        )
        return { chatId, branch: `task/${input.stageId}` }
      },
      getTaskDetail: async () => null,
      onOwnerPlanRecycleReleased: (chatId, policy) => {
        recyclePolicyEvents.push({ chatId, policy })
      },
      now: () => new Date(NOW),
    })

    service = new MissionService({
      brokerRoot: root,
      selfDeviceId: 'dev-local',
      runner,
      getChat: () => fakeChat,
      listManagedProjects: () => ['/repo/starhive', '/repo/extra'],
      assertBotTargetAllowed: (botId, _dev, projectPath) => {
        if (botId === 'bot-restricted' && projectPath !== '/repo/starhive') {
          throw new BrokerRequestError('UNAUTHORIZED', `Bot ${botId} 无权访问 ${projectPath}`)
        }
      },
      onPlanRecyclePolicyChanged: (chatId, policy) => {
        recyclePolicyEvents.push({ chatId, policy })
      },
      now: () => new Date(NOW),
    })
  })

  afterEach(async () => {
    if (ipc !== null) {
      await ipc.stop()
      ipc = null
    }
    await rm(root, { recursive: true, force: true })
  })

  it('enforces Draft-First on mission.create RPC and propose_mission, binds bidirectionally, and locks/releases recyclePolicy', async () => {
    const planChatId = 'plan00000001'
    await writeChatMeta(root, makeMeta(planChatId))

    // 1. mission.create RPC 默认 Draft-First（phase: planning），不直接启动 Stage
    const created = (await dispatchMissionRpc(service, 'mission.create', {
      goal: 'Plan 驱动多阶段交付',
      ownerPlanChatId: planChatId,
      stages: [makeStage('s1')],
      autoStart: true, // 即使调用方传 autoStart: true，绑定 Plan Task 仍强制 Draft-First
    })) as { chatId: string; ledger: { phase: string; ownerPlanChatId?: string } }

    expect(created.ledger.phase).toBe('planning')
    expect(created.ledger.ownerPlanChatId).toBe(planChatId)
    expect(createdStageTasks).toHaveLength(0)

    // 2. Plan Task 双向绑定 + recyclePolicy 锁定为 manual
    const lockedPlan = await readChatMeta(root, planChatId)
    expect(lockedPlan?.managedMissionId).toBe(created.chatId)
    expect(lockedPlan?.recyclePolicy).toBe('manual')
    expect(recyclePolicyEvents).toContainEqual({ chatId: planChatId, policy: 'manual' })

    // 3. 活跃期间（planning）禁止再绑定第 2 个 Mission（MAX_ACTIVE_MISSIONS_PER_PLAN = 1）
    await expect(
      service.createMission({
        goal: '第二个并发 Mission',
        ownerPlanChatId: planChatId,
        stages: [makeStage('s2')],
        autoStart: false,
      }),
    ).rejects.toThrow(/最多绑定 1 个活跃 Mission/)

    // 4. 启动并完成后，recyclePolicy 自动释放为 on_idle_grace
    await runner.startMission(created.chatId)
    expect(createdStageTasks).toHaveLength(1)
    const stageChatId = createdStageTasks[0]!.chatId
    const stageMeta = await readChatMeta(root, stageChatId)
    expect(stageMeta?.missionId).toBe(created.chatId)

    await runner.onTaskSignal({ chatId: stageChatId, event: 'pr_merged' })
    const doneLedger = await readMissionLedger(root, created.chatId)
    expect(doneLedger?.phase).toBe('completed')

    const releasedPlan = await readChatMeta(root, planChatId)
    expect(releasedPlan?.recyclePolicy).toBe('on_idle_grace')
    expect(recyclePolicyEvents).toContainEqual({ chatId: planChatId, policy: 'on_idle_grace' })
  })

  it('releases recyclePolicy on mission cancel and allows proposing a new mission afterwards', async () => {
    const planChatId = 'plan00000002'
    await writeChatMeta(root, makeMeta(planChatId))

    const first = await service.createMission({
      goal: '首次草案',
      ownerPlanChatId: planChatId,
      stages: [makeStage('s1')],
      autoStart: false,
    })
    expect((await readChatMeta(root, planChatId))?.recyclePolicy).toBe('manual')

    await runner.cancelMission(first.chatId, '用户调整方案')
    expect((await readChatMeta(root, planChatId))?.recyclePolicy).toBe('on_idle_grace')

    // 取消后允许提议新的 Mission
    const second = await service.createMission({
      goal: '修订后草案',
      ownerPlanChatId: planChatId,
      stages: [makeStage('s1')],
      autoStart: false,
    })
    expect(second.ledger.phase).toBe('planning')
    expect((await readChatMeta(root, planChatId))?.managedMissionId).toBe(second.chatId)
    expect((await readChatMeta(root, planChatId))?.recyclePolicy).toBe('manual')
  })

  it.each([
    ['ordinary session', { kind: 'session' as const }],
    ['execute task', { taskIntent: 'execute' as const }],
    ['explore task', { taskIntent: 'explore' as const }],
    ['ops task', { taskIntent: 'ops' as const }],
    ['orchestrator mission task', { taskKind: 'orchestrator' as const }],
    [
      'subtask with parentTask',
      {
        parentTask: {
          linkId: 'sub_1',
          parent: { nodeId: 'n1', chatId: 'parent000001', projectPath: '/repo/starhive' },
          ancestors: [],
          depth: 1,
          relation: 'subtask' as const,
          goal: 'child',
          idempotencyKey: 'k1',
          createdAt: NOW,
        },
      },
    ],
    ['mission stage child with meta.missionId', { missionId: 'miss00000099' }],
    [
      'mission stage child with orchestrator.parentTaskId',
      {
        orchestrator: {
          deviceId: 'dev-local',
          hostId: 'h1',
          parentTaskId: 'miss00000099',
          boundAt: NOW,
        },
      },
    ],
    ['cron scout task', { cronScout: true }],
  ])('blocks ineligible task (%s) from proposing a Mission', async (_label, patch) => {
    const chatId = 'badt00000001'
    await writeChatMeta(root, makeMeta(chatId, patch))
    await expect(
      service.createMission({
        goal: '越权提议',
        ownerPlanChatId: chatId,
        stages: [makeStage('s1')],
        autoStart: false,
      }),
    ).rejects.toThrow()
  })

  it('enforces project allowlist, Bot territory scope, and budget hard caps', async () => {
    const planChatId = 'plan00000003'
    await writeChatMeta(
      root,
      makeMeta(planChatId, {
        orchestrator: {
          deviceId: 'dev-local',
          hostId: 'bot-restricted',
          botId: 'bot-restricted',
          botName: 'Restricted Bot',
          boundAt: NOW,
        },
      }),
    )

    // 项目白名单校验
    await expect(
      service.createMission({
        goal: '越权项目',
        ownerPlanChatId: planChatId,
        stages: [makeStage('s1', '/repo/unmanaged')],
        autoStart: false,
      }),
    ).rejects.toThrow(/无权访问|白名单/)

    // Bot 领地校验（/repo/extra 在白名单内，但不在 bot-restricted 领地内）
    await expect(
      service.createMission({
        goal: '越权领地',
        ownerPlanChatId: planChatId,
        stages: [makeStage('s1', '/repo/extra')],
        autoStart: false,
      }),
    ).rejects.toThrow(/无权访问/)

    // 预算上限：maxChildTasks > 12
    await expect(
      service.createMission({
        goal: '超子任务预算',
        ownerPlanChatId: planChatId,
        stages: [makeStage('s1')],
        budget: { maxChildTasks: 13 },
        autoStart: false,
      }),
    ).rejects.toThrow(/maxChildTasks/)

    // 预算上限：stages > 32
    const tooManyStages = Array.from({ length: 33 }, (_, i) => makeStage(`s${i + 1}`))
    await expect(
      service.createMission({
        goal: '超阶段上限',
        ownerPlanChatId: planChatId,
        stages: tooManyStages,
        autoStart: false,
      }),
    ).rejects.toThrow(/阶段数量超出上限/)
  })

  it('exposes propose_mission / get_managed_mission / request_workspace_promotion over IPC & MCP only for Plan Tasks', async () => {
    const planChatId = 'plan00000004'
    await writeChatMeta(root, makeMeta(planChatId))

    ipc = createSubtaskIpcServer({
      root,
      local: {
        dispatch: vi.fn(),
        attachSubtaskLink: vi.fn(),
        emitWorkspacePromotionRequest: async (chatId, event) => {
          emittedEvents.push({ chatId, event })
          return emittedEvents.length
        },
      },
      transport: {
        selfNodeId: 'dev-local',
        listClusterProjects: async () => [],
        callNode: vi.fn(),
      },
      getMissionService: () => service,
    })
    await ipc.start()
    const token = ipc.issueToken(planChatId)

    // 1. 申请晋升工作区：仅发确认卡事件，不改 workspace / taskIntent
    const promoRes = (await callSubtaskIpc(ipc.socketPath, token, 'request_workspace_promotion', {
      targetMode: 'worktree',
      reason: '方案已定稿，申请创建隔离分支执行',
      baseRef: 'master',
    })) as { ok: boolean; pendingUserConfirmation: boolean; requestId: string }

    expect(promoRes.ok).toBe(true)
    expect(promoRes.pendingUserConfirmation).toBe(true)
    expect(emittedEvents).toHaveLength(1)
    expect(emittedEvents[0]!.event.type).toBe('workspace_promotion_req')
    const metaAfterPromoReq = await readChatMeta(root, planChatId)
    expect(metaAfterPromoReq?.workspace?.mode).toBe('inplace')
    expect(metaAfterPromoReq?.workspace?.readonly).toBe(true)
    expect(metaAfterPromoReq?.taskIntent).toBe('plan')

    // 2. 未绑定时 get_managed_mission 返回 null
    const emptyManaged = (await callSubtaskIpc(
      ipc.socketPath,
      token,
      'get_managed_mission',
      {},
    )) as { mission: unknown }
    expect(emptyManaged.mission).toBeNull()

    // 3. propose_mission 创建 planning 态草案
    const proposed = (await callSubtaskIpc(ipc.socketPath, token, 'propose_mission', {
      goal: 'MCP 提议多阶段任务',
      stages: [makeStage('s1')],
    })) as { ok: boolean; missionChatId: string; phase: string; pendingUserApproval: boolean }

    expect(proposed.ok).toBe(true)
    expect(proposed.phase).toBe('planning')
    expect(proposed.pendingUserApproval).toBe(true)
    expect(createdStageTasks).toHaveLength(0)

    // 4. get_managed_mission 返回刚绑定的 Mission
    const managed = (await callSubtaskIpc(ipc.socketPath, token, 'get_managed_mission', {})) as {
      mission: { chatId: string; ledger: { ownerPlanChatId?: string; phase: string } }
    }
    expect(managed.mission.chatId).toBe(proposed.missionChatId)
    expect(managed.mission.ledger.ownerPlanChatId).toBe(planChatId)
    expect(managed.mission.ledger.phase).toBe('planning')

    // 5. 绑定活跃 Mission 后再申请晋升工作区被拒绝
    await expect(
      callSubtaskIpc(ipc.socketPath, token, 'request_workspace_promotion', {
        reason: '已有活跃 Mission',
      }),
    ).rejects.toThrow(/已绑定/)

    // 6. MCP 工具可见性与上下文门禁校验
    expect(isPlanTaskContext({ STARHIVE_TASK_INTENT: 'plan' })).toBe(true)
    expect(isPlanTaskContext({ STARHIVE_TASK_INTENT: 'execute' })).toBe(false)
    expect(
      isPlanTaskContext({ STARHIVE_TASK_INTENT: 'plan', STARHIVE_MISSION_ID: 'miss00000001' }),
    ).toBe(false)
    expect(visibleTaskMcpTools({ STARHIVE_TASK_INTENT: 'plan' }).map(t => t.name)).toEqual(
      expect.arrayContaining([
        'propose_mission',
        'get_managed_mission',
        'request_workspace_promotion',
      ]),
    )
    expect(visibleTaskMcpTools({ STARHIVE_TASK_INTENT: 'execute' }).map(t => t.name)).not.toContain(
      'propose_mission',
    )

    // 非 Plan 上下文直接经 MCP JSON-RPC 调用 propose_mission 会被直接拒绝
    const stdin = new PassThrough()
    const chunks: string[] = []
    const serverPromise = runTaskMcpServer(
      {
        STARHIVE_TASK_INTENT: 'execute',
        STARHIVE_TASK_IPC: ipc.socketPath,
        STARHIVE_TASK_TOKEN: token,
      },
      {
        stdin,
        stdout: { write: chunk => chunks.push(chunk) },
      },
    )
    stdin.end(
      `${JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'propose_mission', arguments: { goal: 'x', stages: [makeStage('s1')] } },
      })}\n`,
    )
    await serverPromise
    const mcpReply = JSON.parse(chunks.join('')) as { result?: { isError?: boolean; content?: Array<{ text: string }> } }
    expect(mcpReply.result?.isError).toBe(true)
    expect(mcpReply.result?.content?.[0]?.text).toContain('仅对顶层 Plan Task')
  })
})
