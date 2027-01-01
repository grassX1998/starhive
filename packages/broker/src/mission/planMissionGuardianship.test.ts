import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { MissionStageInput } from '@starhive/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { createSubtaskIpcServer, type SubtaskIpcServer } from '../chat/subtaskIpc.js'
import { callSubtaskIpc, visibleTaskMcpTools } from '../chat/taskMcpServer.js'
import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE } from '../hostAgent/store.js'
import { buildMissionControlTools } from '../hostAgent/toolsMission.js'
import { BrokerRequestError } from '../shared/errors.js'
import { MissionRunner } from './missionRunner.js'
import { MissionService, dispatchMissionRpc } from './missionService.js'
import { routeMissionNotification } from './ownerPlanNotify.js'
import type { CreateMissionStageTaskInput, MissionRunnerNotification } from './types.js'

const NOW = '2026-12-15T12:00:00.000Z'

function makeMeta(chatId: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: 'agy',
    cwd: '/repo/starhive',
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    kind: 'task',
    taskKind: 'execution',
    taskIntent: 'plan',
    recyclePolicy: 'on_idle_grace',
    projectPath: '/repo/starhive',
    workspace: { mode: 'inplace', rootPath: '/repo/starhive', vcsKind: 'git-remote', readonly: true },
    createdAt: NOW,
    updatedAt: NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

function makeStage(
  id: string,
  overrides: Partial<MissionStageInput> = {},
): MissionStageInput {
  return {
    id,
    title: `阶段 ${id}`,
    prompt: `完成阶段 ${id}`,
    projectPath: '/repo/starhive',
    ...overrides,
  }
}

describe('PR 3 · Plan Task 监护闭环、通知去重与动态改图', () => {
  let root: string
  let stageSeq = 0
  let missionSeq = 0
  let createdStageInputs: CreateMissionStageTaskInput[]
  let stageDetails: Map<string, Record<string, unknown>>
  let notifications: MissionRunnerNotification[]
  let planNotices: Array<{ planChatId: string; text: string }>
  let hostNotices: Array<{ ownerBotId?: string; summary: string; dedupeKey: string; chatId: string }>
  let escalations: Array<{ missionChatId: string; planChatId: string; ownerBotId?: string; summary: string }>
  let runner: MissionRunner
  let service: MissionService
  let ipc: SubtaskIpcServer | null = null

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'starhive-plan-guard-'))
    stageSeq = 0
    missionSeq = 0
    createdStageInputs = []
    stageDetails = new Map()
    notifications = []
    planNotices = []
    hostNotices = []
    escalations = []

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
        createdStageInputs.push(input)
        stageSeq += 1
        const chatId = `stgt${String(stageSeq).padStart(8, '0')}`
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
      getTaskDetail: async chatId => stageDetails.get(chatId) ?? null,
      notifyMissionEvent: ev => {
        notifications.push(ev)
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
      onPlanDecisionEscalated: payload => {
        escalations.push(payload)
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

  it('routes mission_paused to ownerPlanChatId with structured context and deduplicates HostAgent; notifies HostAgent on terminal states & fallback', async () => {
    const planChatId = 'plan00000101'
    await writeChatMeta(root, makeMeta(planChatId))

    const created = await service.createMission({
      goal: 'Plan 托管多阶段监护闭环',
      ownerPlanChatId: planChatId,
      ownerBotId: 'bot-main',
      maxStageFailures: 1,
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
      autoStart: false,
    })

    await runner.startMission(created.chatId)
    const s1ChatId = (await readMissionLedger(root, created.chatId))!.stages![0]!.chatId!
    stageDetails.set(s1ChatId, {
      chatId: s1ChatId,
      branch: 'task/s1',
      changedFiles: ['packages/broker/src/mission/missionRunner.ts'],
      lastAssistantText: 'CI 在类型检查阶段失败',
      remoteStatus: {
        pr: { number: 401, state: 'open', url: 'https://github.com/org/repo/pull/401', draft: false },
      },
    })

    // 1. Stage 失败熔断触发 mission_paused -> 定向唤醒 ownerPlanChatId，HostAgent 去重静默
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'ci_failed', reason: 'typecheck 失败' })
    const pausedEv = notifications.find(n => n.kind === 'mission_paused')
    expect(pausedEv).toBeDefined()
    expect(pausedEv?.ownerPlanChatId).toBe(planChatId)

    const pausedRoute = await routeMissionNotification(pausedEv!, {
      brokerRoot: root,
      deliverToOwnerPlan: async (id, text) => {
        planNotices.push({ planChatId: id, text })
        return true
      },
      deliverToHostAgent: payload => {
        hostNotices.push(payload)
      },
    })
    expect(pausedRoute).toEqual({
      notifiedOwnerPlan: true,
      notifiedHostAgent: false,
      fallbackToHostAgent: false,
    })
    expect(planNotices).toHaveLength(1)
    expect(planNotices[0]!.text).toContain('[Starhive Mission 监护通知 · 已暂停待介入]')
    expect(planNotices[0]!.text).toContain('PR：#401 (open)')
    expect(planNotices[0]!.text).toContain('packages/broker/src/mission/missionRunner.ts')
    expect(planNotices[0]!.text).toContain('CI 在类型检查阶段失败')
    expect(hostNotices).toHaveLength(0)

    // 2. 当 Owner Plan Task 已归档不可用时，mission_paused 自动兜底转交 HostAgent
    await writeChatMeta(root, makeMeta(planChatId, { archived: true }))
    const fallbackRoute = await routeMissionNotification(pausedEv!, {
      brokerRoot: root,
      deliverToOwnerPlan: async () => true,
      deliverToHostAgent: payload => {
        hostNotices.push(payload)
      },
    })
    expect(fallbackRoute).toEqual({
      notifiedOwnerPlan: false,
      notifiedHostAgent: true,
      fallbackToHostAgent: true,
    })
    expect(hostNotices).toHaveLength(1)
    expect(hostNotices[0]!.summary).toContain('兜底转交 HostAgent')

    // 恢复 Plan Task 活跃态，验证 mission_completed 同时唤醒 Plan 验收并向 HostAgent 发终态摘要
    await writeChatMeta(root, makeMeta(planChatId, { archived: false }))
    planNotices = []
    hostNotices = []

    await runner.skipStage(created.chatId, 's1', '测试跳过')
    await runner.resumeMission(created.chatId)
    const s2ChatId = (await readMissionLedger(root, created.chatId))!.stages![1]!.chatId!
    stageDetails.set(s2ChatId, {
      chatId: s2ChatId,
      branch: 'task/s2',
      changedFiles: ['packages/broker/src/mission/ownerPlanNotify.ts'],
      lastAssistantText: '已完成全部验收交付',
      remoteStatus: {
        pr: { number: 402, state: 'merged', url: 'https://github.com/org/repo/pull/402', draft: false },
      },
    })
    await runner.onTaskSignal({ chatId: s2ChatId, event: 'pr_merged' })
    const verifyStage = (await readMissionLedger(root, created.chatId))!.stages!.find(
      s => s.id === '__verify__',
    )!
    expect(verifyStage.chatId).toBeDefined()
    stageDetails.set(verifyStage.chatId!, {
      chatId: verifyStage.chatId!,
      turnState: 'idle',
      lastAssistantText: [
        '验收通过。',
        '```starhive-verify-verdict',
        JSON.stringify({
          verdict: 'pass',
          tier: 'L2',
          summary: '全量构建与契约核验通过',
          checks: [{ name: 'pnpm verify', status: 'pass', evidence: 'ok' }],
          findings: [],
        }),
        '```',
      ].join('\n'),
    })
    await runner.onTaskSignal({ chatId: verifyStage.chatId!, event: 'completed' })
    const completedEv = notifications.find(n => n.kind === 'mission_completed')
    expect(completedEv).toBeDefined()

    const completedRoute = await routeMissionNotification(completedEv!, {
      brokerRoot: root,
      deliverToOwnerPlan: async (id, text) => {
        planNotices.push({ planChatId: id, text })
        return true
      },
      deliverToHostAgent: payload => {
        hostNotices.push(payload)
      },
    })
    // s1 跳过但 s2 merged 且终态 __verify__ PASS：走 0-Token 自动安全回收（方案 A 延迟收口汇报，不唤醒 Plan 烧 Token）
    expect(completedRoute).toEqual({
      notifiedOwnerPlan: false,
      notifiedHostAgent: false,
      fallbackToHostAgent: false,
      deferredToAutoRecycle: true,
    })
    expect(planNotices).toHaveLength(0)
    expect(hostNotices).toHaveLength(0)

    // 未通过自动回收资格的 completed（如显式跳过自动验收 verificationPolicy.mode === 'skip'）：立即唤醒 Plan 验收并通知 HostAgent 人工复核
    const manualReviewEv = {
      ...completedEv!,
      ledger: {
        ...completedEv!.ledger!,
        verificationPolicy: { mode: 'skip' as const, skipReason: '需人工复核跳过项' },
      },
    }
    const manualRoute = await routeMissionNotification(manualReviewEv, {
      brokerRoot: root,
      deliverToOwnerPlan: async (id, text) => {
        planNotices.push({ planChatId: id, text })
        return true
      },
      deliverToHostAgent: payload => {
        hostNotices.push(payload)
      },
    })
    expect(manualRoute).toEqual({
      notifiedOwnerPlan: true,
      notifiedHostAgent: true,
      fallbackToHostAgent: false,
    })
    expect(planNotices[0]!.text).toContain('[Starhive Mission 监护通知 · 全部阶段已完成待验收]')
    expect(planNotices[0]!.text).toContain('PR：#402 (merged)')
    expect(hostNotices).toHaveLength(1)
    expect(hostNotices[0]!.summary).toContain('含跳过/未启用自动归档，请人工复核后再决定是否归档')

    // 3. 无 ownerPlanChatId 的普通 Mission 暂停仍直达 HostAgent，且 HostAgent 拥有全局列表与 pause/cancel 总控权
    const botMission = await service.createMission({
      goal: '普通 Bot Mission',
      ownerBotId: 'bot-main',
      stages: [makeStage('b1')],
      autoStart: true,
    })
    await runner.pauseMission(botMission.chatId, 'HostAgent 总控暂停')
    const botPausedEv = notifications.find(
      n => n.missionChatId === botMission.chatId && n.kind === 'mission_paused',
    )
    const botRoute = await routeMissionNotification(botPausedEv!, {
      brokerRoot: root,
      deliverToOwnerPlan: async () => true,
      deliverToHostAgent: payload => {
        hostNotices.push(payload)
      },
    })
    expect(botRoute).toEqual({
      notifiedOwnerPlan: false,
      notifiedHostAgent: true,
      fallbackToHostAgent: false,
    })
    const listed = await service.listMissions({ phase: 'all' })
    expect(listed.missions.map(m => m.chatId)).toEqual(
      expect.arrayContaining([created.chatId, botMission.chatId]),
    )
    const cancelled = await service.controlMission({
      chatId: botMission.chatId,
      action: 'cancel',
      reason: 'HostAgent 取消',
    })
    expect(cancelled.ledger.phase).toBe('cancelled')
  })

  it('enforces update_mission_stages guards: allows mutating pending/failed in planning/paused, resets failed stage, and blocks immutable stages or running phase', async () => {
    const planChatId = 'plan00000102'
    await writeChatMeta(root, makeMeta(planChatId))

    const created = await service.createMission({
      goal: '动态改图守卫验证',
      ownerPlanChatId: planChatId,
      maxStageFailures: 1,
      stages: [
        makeStage('s1'),
        makeStage('s2', { dependsOn: ['s1'] }),
        makeStage('s3', { dependsOn: ['s2'] }),
      ],
      autoStart: false,
    })

    // 1. planning 态允许修改 pending 阶段、增删阶段
    const planningEdit = (await dispatchMissionRpc(service, 'mission.updateStages', {
      chatId: created.chatId,
      stages: [
        makeStage('s1', { prompt: '更新后的阶段 s1 说明' }),
        makeStage('s2', { dependsOn: ['s1'] }),
        makeStage('s4', { dependsOn: ['s2'], title: '新增阶段 s4' }),
      ],
    })) as {
      updatedStageIds: string[]
      addedStageIds: string[]
      removedStageIds: string[]
      ledger: { stages?: Array<{ id: string; dependsOn: string[] }> }
    }
    expect(planningEdit.updatedStageIds).toEqual(['s1', '__verify__'])
    expect(planningEdit.addedStageIds).toEqual(['s4'])
    expect(planningEdit.removedStageIds).toEqual(['s3'])
    expect(planningEdit.ledger.stages?.find(s => s.id === '__verify__')?.dependsOn).toEqual(['s4'])

    // 2. 启动后处于 running 态：严禁调用 update_mission_stages
    await runner.startMission(created.chatId)
    await expect(
      service.updateMissionStages({
        chatId: created.chatId,
        stages: [
          makeStage('s1', { prompt: '更新后的阶段 s1 说明' }),
          makeStage('s2', { dependsOn: ['s1'], prompt: '运行态尝试偷改' }),
          makeStage('s4', { dependsOn: ['s2'], title: '新增阶段 s4' }),
        ],
      }),
    ).rejects.toThrow(/仅允许在 planning 或 paused 状态/)

    // 3. s1 合并 -> s2 派发并失败熔断进入 paused 态
    const s1ChatId = (await readMissionLedger(root, created.chatId))!.stages![0]!.chatId!
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'pr_merged' })
    const s2ChatId = (await readMissionLedger(root, created.chatId))!.stages![1]!.chatId!
    await runner.onTaskSignal({ chatId: s2ChatId, event: 'error', reason: '实现方案需拆分' })
    expect((await readMissionLedger(root, created.chatId))?.phase).toBe('paused')

    // 4. paused 态严禁修改或删除已合并阶段 s1
    await expect(
      service.updateMissionStages({
        chatId: created.chatId,
        stages: [
          makeStage('s1', { prompt: '篡改已合并阶段' }),
          makeStage('s2', { dependsOn: ['s1'] }),
          makeStage('s4', { dependsOn: ['s2'], title: '新增阶段 s4' }),
        ],
      }),
    ).rejects.toThrow(/严禁修改不可变阶段/)

    await expect(
      service.updateMissionStages({
        chatId: created.chatId,
        stages: [
          makeStage('s2', { dependsOn: [] }),
          makeStage('s4', { dependsOn: ['s2'], title: '新增阶段 s4' }),
        ],
      }),
    ).rejects.toThrow(/严禁删除不可变阶段/)

    // 5. paused 态修改 failed 阶段 s2 并新增 s2b -> s2 自动重置为 pending 且解绑旧 chatId，resume 按新 prompt 重跑
    const pausedEdit = await service.updateMissionStages({
      chatId: created.chatId,
      expectedOwnerPlanChatId: planChatId,
      stages: [
        makeStage('s1', { prompt: '更新后的阶段 s1 说明' }),
        makeStage('s2', { dependsOn: ['s1'], prompt: '修订后的 s2 拆分方案' }),
        makeStage('s2b', { dependsOn: ['s2'], prompt: '补丁阶段 s2b' }),
        makeStage('s4', { dependsOn: ['s2b'], title: '新增阶段 s4' }),
      ],
    })
    expect(pausedEdit.updatedStageIds).toEqual(['s2', 's4'])
    expect(pausedEdit.addedStageIds).toEqual(['s2b'])
    const updatedS2 = pausedEdit.ledger.stages!.find(s => s.id === 's2')!
    expect(updatedS2.status).toBe('pending')
    expect(updatedS2.failureCount).toBe(0)
    expect(updatedS2.chatId).toBeUndefined()

    await runner.resumeMission(created.chatId)
    const dispatchedForNewS2 = createdStageInputs[createdStageInputs.length - 1]!
    expect(dispatchedForNewS2.stageId).toBe('s2')
    expect(dispatchedForNewS2.prompt).toContain('修订后的 s2 拆分方案')
  })

  it.each(['running', 'pr_open', 'merged', 'completed', 'paused', 'skipped'] as const)(
    'rejects mutating immutable stage with status=%s in paused mission',
    async immutableStatus => {
      const planChatId = `plan_imm_${immutableStatus}`
      await writeChatMeta(root, makeMeta(planChatId))
      const created = await service.createMission({
        goal: `不可变阶段守卫 ${immutableStatus}`,
        ownerPlanChatId: planChatId,
        stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
        autoStart: false,
      })
      await patchMissionLedger(root, created.chatId, prev => ({
        ...prev,
        phase: 'paused',
        stages: prev.stages!.map(s => (s.id === 's1' ? { ...s, status: immutableStatus } : s)),
      }))
      await expect(
        service.updateMissionStages({
          chatId: created.chatId,
          stages: [makeStage('s1', { title: '试图改标题' }), makeStage('s2', { dependsOn: ['s1'] })],
        }),
      ).rejects.toThrow(/严禁修改不可变阶段/)
    },
  )

  it('exposes update_mission_stages & controlled control_mission over IPC/MCP with strict ownership and action guards', async () => {
    const ownerPlanId = 'plan00000103'
    const otherPlanId = 'plan00000104'
    await writeChatMeta(
      root,
      makeMeta(ownerPlanId, {
        orchestrator: {
          deviceId: 'dev-local',
          hostId: 'bot-restricted',
          botId: 'bot-restricted',
          boundAt: NOW,
        },
      }),
    )
    await writeChatMeta(root, makeMeta(otherPlanId))

    ipc = createSubtaskIpcServer({
      root,
      local: { dispatch: vi.fn(), attachSubtaskLink: vi.fn() },
      transport: { selfNodeId: 'dev-local', listClusterProjects: async () => [], callNode: vi.fn() },
      getMissionService: () => service,
    })
    await ipc.start()
    const ownerToken = ipc.issueToken(ownerPlanId)
    const otherToken = ipc.issueToken(otherPlanId)

    // 1. 支持热切换的顶层 Task 暴露 update_mission_stages / control_mission，受限上下文严格隐藏
    expect(visibleTaskMcpTools({ STARHIVE_TASK_INTENT: 'plan' }).map(t => t.name)).toEqual(
      expect.arrayContaining(['update_mission_stages', 'control_mission']),
    )
    expect(
      visibleTaskMcpTools({ STARHIVE_TASK_INTENT: 'plan', STARHIVE_MISSION_ID: 'miss01' }).map(
        t => t.name,
      ),
    ).not.toContain('update_mission_stages')

    // 2. Owner Plan Task 提议草案
    const proposed = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'propose_mission', {
      goal: 'MCP 监护与受控操作',
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
    })) as { missionChatId: string }

    // 3. 严禁 Plan Task 私自 start / cancel 或在 planning 态借 resume 绕过审批
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', { action: 'start' }),
    ).rejects.toThrow(/禁止直接启动/)
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', { action: 'cancel' }),
    ).rejects.toThrow(/禁止直接取消/)
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', { action: 'resume' }),
    ).rejects.toThrow(/仅允许在 paused 或 waiting_trigger 态/)

    // 4. 跨 Plan Task 越权改图与越权控制被拦截
    await expect(
      callSubtaskIpc(ipc.socketPath, otherToken, 'update_mission_stages', {
        missionChatId: proposed.missionChatId,
        stages: [makeStage('s1', { prompt: '越权篡改' })],
      }),
    ).rejects.toThrow(/尚未绑定|越权/)

    // 5. 改图时同样校验 Bot 领地与项目白名单
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'update_mission_stages', {
        stages: [makeStage('s1', { projectPath: '/repo/extra' })],
      }),
    ).rejects.toThrow(/无权访问/)

    // 6. 用户启动 Mission -> Owner Plan Task 可安全 pause、改图、skip_stage、escalate、resume
    await runner.startMission(proposed.missionChatId)
    const paused = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'pause',
      reason: '发现契约偏差，先暂停修订',
    })) as { ok: boolean; phase: string }
    expect(paused.ok).toBe(true)
    expect(paused.phase).toBe('paused')

    // 显式上报「需人工决策」摘要到 HostAgent / Bot
    const escalated = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'escalate',
      stageId: 's1',
      reason: 's1 命中高危鉴权路径需要人工确认',
      recommendation: '确认后继续 resume 或调整阶段范围',
    })) as { ok: boolean; summary: string }
    expect(escalated.ok).toBe(true)
    expect(escalations).toHaveLength(1)
    expect(escalations[0]!.summary).toContain('[Plan Task 上报 · 需人工决策]')
    expect(escalations[0]!.summary).toContain('s1 命中高危鉴权路径需要人工确认')
    expect((await readMissionLedger(root, proposed.missionChatId))?.waitingReason).toContain(
      '需人工决策',
    )

    // 暂停态可跳过待执行阶段 s2 并 resume
    const skipped = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'skip_stage',
      stageId: 's2',
      reason: '已合并入 s1',
    })) as { ok: boolean; stageId: string }
    expect(skipped.ok).toBe(true)
    expect(skipped.stageId).toBe('s2')

    const resumed = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'resume',
    })) as { ok: boolean; phase: string }
    expect(resumed.ok).toBe(true)
    expect(resumed.phase).toBe('running')

    // 7. running 态下 Owner Plan Task 可调用 rerun_verify 原子重置验收阶段
    const rerun = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'rerun_verify',
      reason: '外部修复 PR 已合入，重跑验收',
    })) as { ok: boolean; action: string; phase: string }
    expect(rerun.ok).toBe(true)
    expect(rerun.action).toBe('rerun_verify')
    expect(rerun.phase).toBe('running')

    // 8. waiting_trigger 态下放行 Owner Plan Task 调用 resume（仍拦截 skip_stage）
    await patchMissionLedger(root, proposed.missionChatId, prev => ({
      ...prev,
      phase: 'waiting_trigger',
      waitingReason: '等待远端基线同步',
    }))
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
        action: 'skip_stage',
        stageId: '__verify__',
      }),
    ).rejects.toThrow(/仅允许在 paused 态/)
    const resumedFromWait = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'resume',
    })) as { ok: boolean; action: string; phase: string }
    expect(resumedFromWait.ok).toBe(true)
    expect(resumedFromWait.action).toBe('resume')
    expect(resumedFromWait.phase).toBe('running')
  })

  it('skips waking ownerPlanChatId on fully-completed auto-recyclable mission (0-Token) while still notifying HostAgent', async () => {
    const planChatId = 'plan00000109'
    await writeChatMeta(root, makeMeta(planChatId))
    const created = await service.createMission({
      goal: '全阶段合入免唤醒 Plan',
      ownerPlanChatId: planChatId,
      ownerBotId: 'bot-main',
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
      autoStart: false,
    })
    await runner.startMission(created.chatId)

    const s1ChatId = (await readMissionLedger(root, created.chatId))!.stages![0]!.chatId!
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'pr_merged' })
    const s2ChatId = (await readMissionLedger(root, created.chatId))!.stages![1]!.chatId!
    await runner.onTaskSignal({ chatId: s2ChatId, event: 'pr_merged' })
    const verifyChatId = (await readMissionLedger(root, created.chatId))!.stages!.find(
      s => s.id === '__verify__',
    )!.chatId!
    stageDetails.set(verifyChatId, {
      chatId: verifyChatId,
      turnState: 'idle',
      lastAssistantText: [
        '验收通过。',
        '```starhive-verify-verdict',
        JSON.stringify({
          verdict: 'pass',
          tier: 'L1',
          summary: 'L1 基线测试全绿',
          checks: [{ name: 'test', status: 'pass', evidence: 'ok' }],
          findings: [],
        }),
        '```',
      ].join('\n'),
    })
    await runner.onTaskSignal({ chatId: verifyChatId, event: 'completed' })

    const completedEv = notifications.find(
      n => n.missionChatId === created.chatId && n.kind === 'mission_completed',
    )
    expect(completedEv).toBeDefined()

    const deliverToOwnerPlan = vi.fn(async () => true)
    const deliverToHostAgent = vi.fn()
    const route = await routeMissionNotification(completedEv!, {
      brokerRoot: root,
      deliverToOwnerPlan,
      deliverToHostAgent,
    })
    // 方案 A：合格自动回收的完成 Mission T+0s 静默进入宽限期队列，由 onAutoArchived 收口后统一汇报 1 次
    expect(route).toEqual({
      notifiedOwnerPlan: false,
      notifiedHostAgent: false,
      fallbackToHostAgent: false,
      deferredToAutoRecycle: true,
    })
    expect(deliverToOwnerPlan).not.toHaveBeenCalled()
    expect(deliverToHostAgent).not.toHaveBeenCalled()
  })

  it('enforces controlled monotonic maxChildTasks expansion across Web RPC, HostAgent user/event turns, and Owner Plan bounded steps', async () => {
    const planChatId = 'plan00000110'
    await writeChatMeta(root, makeMeta(planChatId))
    ipc = createSubtaskIpcServer({
      root,
      local: { dispatch: vi.fn(), attachSubtaskLink: vi.fn() },
      transport: { selfNodeId: 'dev-local', listClusterProjects: async () => [], callNode: vi.fn() },
      getMissionService: () => service,
    })
    await ipc.start()
    const ownerToken = ipc.issueToken(planChatId)

    const proposed = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'propose_mission', {
      goal: '测试 maxChildTasks 受控原子扩容',
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
    })) as { missionChatId: string }
    const missionChatId = proposed.missionChatId
    await runner.startMission(missionChatId)
    await service.controlMission({ chatId: missionChatId, action: 'pause', reason: '测试暂停' })

    // 1. 非 resume/rerun_verify 传 maxChildTasks 拒绝
    await expect(
      service.controlMission({ chatId: missionChatId, action: 'pause', maxChildTasks: 16 }),
    ).rejects.toThrow(/仅允许在 resume 或 rerun_verify/)

    // 2. Plan Task 扩容：缺 reason / 单次 > +4 / 缩容 均拒绝
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
        action: 'resume',
        maxChildTasks: 14,
      }),
    ).rejects.toThrow(/必须提供非空 reason/)
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
        action: 'resume',
        reason: '一次多扩',
        maxChildTasks: 17, // current=12, +5 > +4
      }),
    ).rejects.toThrow(/不能超过 \+4.*escalate/)
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
        action: 'resume',
        reason: '试图缩容',
        maxChildTasks: 10,
      }),
    ).rejects.toThrow(/不允许缩容/)

    // 3. Plan Task 合法小步扩容：12 -> 16 (<= +4) -> 20 (= baseline 12 + 8)，再扩至 21 超总上限引导 escalate
    const step1 = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'resume',
      reason: '补充修复与复验槽位',
      maxChildTasks: 16,
    })) as { ok: boolean }
    expect(step1.ok).toBe(true)
    const afterStep1 = await readMissionLedger(root, missionChatId)
    expect(afterStep1?.budget.maxChildTasks).toBe(16)
    const createdBefore = afterStep1!.budget.childTasksCreated

    // 幂等 = current (16) 不报错且不改 childTasksCreated
    const idemp = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'rerun_verify',
      reason: '幂等核验',
      maxChildTasks: 16,
    })) as { ok: boolean }
    expect(idemp.ok).toBe(true)
    expect((await readMissionLedger(root, missionChatId))?.budget.maxChildTasks).toBe(16)

    // 扩至上限 20 (12 + 8) 成功
    const step2 = (await callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
      action: 'rerun_verify',
      reason: '再补 4 槽重验',
      maxChildTasks: 20,
    })) as { ok: boolean }
    expect(step2.ok).toBe(true)
    const afterStep2 = await readMissionLedger(root, missionChatId)
    expect(afterStep2?.budget.maxChildTasks).toBe(20)
    expect(afterStep2!.budget.childTasksCreated).toBeGreaterThanOrEqual(createdBefore)

    // 再扩至 21 超 Plan 上限 20 -> 拒绝并引导 escalate
    await expect(
      callSubtaskIpc(ipc.socketPath, ownerToken, 'control_mission', {
        action: 'rerun_verify',
        reason: '继续扩容',
        maxChildTasks: 21,
      }),
    ).rejects.toThrow(/超出托管上限.*escalate/)

    // 4. Web RPC & HostAgent user 轮可直扩至 64；HostAgent event 轮严禁扩容（即使搭配 pause）
    const missionTools = buildMissionControlTools({
      missions: {
        getMission: (id: string) => service.getMission(id),
        listMissions: (f?: Parameters<MissionService['listMissions']>[0]) => service.listMissions(f),
        controlMission: (body: Parameters<MissionService['controlMission']>[0]) => service.controlMission(body),
      },
    } as never)
    const ctrlTool = missionTools.find(t => t.name === 'control_mission')!

    const eventBlocked = await ctrlTool.execute(
      { chatId: missionChatId, action: 'pause', maxChildTasks: 30 },
      { hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'event', signal: new AbortController().signal },
    )
    expect(eventBlocked.isError).toBe(true)
    expect(eventBlocked.text).toContain('严禁扩容 maxChildTasks')

    await service.controlMission({ chatId: missionChatId, action: 'pause', reason: '准备人工直扩' })
    const userExpanded = await ctrlTool.execute(
      { chatId: missionChatId, action: 'resume', maxChildTasks: 64, reason: '人工授权直扩至 64' },
      { hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', signal: new AbortController().signal },
    )
    expect(userExpanded.isError).toBeUndefined()
    expect((await readMissionLedger(root, missionChatId))?.budget.maxChildTasks).toBe(64)
  })
})
