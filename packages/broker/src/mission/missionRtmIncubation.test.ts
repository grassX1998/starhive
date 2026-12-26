import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { MissionAcceptanceCriterionInput, MissionStageInput } from '@starhive/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { createSubtaskIpcServer, type SubtaskIpcServer } from '../chat/subtaskIpc.js'
import { callSubtaskIpc, visibleTaskMcpTools } from '../chat/taskMcpServer.js'
import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { MissionRunner } from './missionRunner.js'
import { MissionService, dispatchMissionRpc } from './missionService.js'
import type { CreateMissionStageTaskInput } from './types.js'

const NOW = '2026-12-25T12:00:00.000Z'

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

function makeStage(id: string, overrides: Partial<MissionStageInput> = {}): MissionStageInput {
  return {
    id,
    title: `阶段 ${id}`,
    prompt: `完成阶段 ${id}`,
    projectPath: '/repo/starhive',
    ...overrides,
  }
}

function makeAc(
  id: string,
  ownerStageId: string,
  overrides: Partial<MissionAcceptanceCriterionInput> = {},
): MissionAcceptanceCriterionInput {
  return {
    id,
    summary: `验证 ${id} 交付契约`,
    ownerStageId,
    verifyKind: 'unit',
    ...overrides,
  }
}

describe('Mission RTM incubation, stage-update guards, prompt injection & MCP passthrough', () => {
  let root: string
  let stageSeq = 0
  let missionSeq = 0
  let createdStageInputs: CreateMissionStageTaskInput[]
  let runner: MissionRunner
  let service: MissionService
  let ipc: SubtaskIpcServer | null = null

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'starhive-rtm-inc-'))
    stageSeq = 0
    missionSeq = 0
    createdStageInputs = []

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
      getTaskDetail: async () => null,
      now: () => new Date(NOW),
    })

    service = new MissionService({
      brokerRoot: root,
      selfDeviceId: 'dev-local',
      runner,
      getChat: () => fakeChat,
      listManagedProjects: () => ['/repo/starhive'],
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

  it('exposes acceptanceCriteria schema in propose_mission and update_mission_stages MCP tools', () => {
    const tools = visibleTaskMcpTools({ STARHIVE_TASK_INTENT: 'plan' })
    const propose = tools.find(t => t.name === 'propose_mission')
    const update = tools.find(t => t.name === 'update_mission_stages')
    expect(propose?.inputSchema.properties).toHaveProperty('acceptanceCriteria')
    expect(update?.inputSchema.properties).toHaveProperty('acceptanceCriteria')
  })

  it('rejects duplicate AC ID, dangling ownerStageId and verify stage ownership on create / RPC', async () => {
    const stages = [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })]

    await expect(
      dispatchMissionRpc(service, 'mission.create', {
        goal: '重复 ID',
        stages,
        acceptanceCriteria: [makeAc('AC-1', 's1'), makeAc('AC-1', 's2')],
      }),
    ).rejects.toThrow(/重复的验收标准 ID：AC-1/)

    await expect(
      service.createMission({
        goal: '悬空认领',
        stages,
        acceptanceCriteria: [makeAc('AC-1', 'ghost')],
      }),
    ).rejects.toThrow(/不存在的认领阶段：ghost/)

    await expect(
      service.createMission({
        goal: 'verify 阶段认领',
        stages,
        acceptanceCriteria: [makeAc('AC-1', '__verify__')],
      }),
    ).rejects.toThrow(/不得由终态验收阶段.*__verify__/)
  })

  it('supports Plan MCP propose_mission / update_mission_stages RTM guards (dangling reject, planning flexibility, paused tamper-resistance)', async () => {
    const planChatId = 'plan00000201'
    await writeChatMeta(root, makeMeta(planChatId))

    ipc = createSubtaskIpcServer({
      root,
      local: { dispatch: vi.fn(), attachSubtaskLink: vi.fn() },
      transport: { selfNodeId: 'dev-local', listClusterProjects: async () => [], callNode: vi.fn() },
      getMissionService: () => service,
    })
    await ipc.start()
    const token = ipc.issueToken(planChatId)

    // 1. propose_mission 透传 acceptanceCriteria 并标准化 mandatory=true
    const proposed = (await callSubtaskIpc(ipc.socketPath, token, 'propose_mission', {
      goal: 'RTM 孵化与改图守卫',
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] })],
      acceptanceCriteria: [
        makeAc('AC-1', 's1'),
        makeAc('AC-2', 's2', { verifyKind: 'cutover', mandatory: false }),
      ],
    })) as { missionChatId: string }

    const ledger1 = await readMissionLedger(root, proposed.missionChatId)
    expect(ledger1?.acceptanceCriteria).toEqual([
      { id: 'AC-1', summary: '验证 AC-1 交付契约', ownerStageId: 's1', verifyKind: 'unit', mandatory: true },
      { id: 'AC-2', summary: '验证 AC-2 交付契约', ownerStageId: 's2', verifyKind: 'cutover', mandatory: false },
    ])

    // 2. 删除被认领阶段 s2 且未同步修订 acceptanceCriteria -> 拒判并提示同步修订
    await expect(
      callSubtaskIpc(ipc.socketPath, token, 'update_mission_stages', {
        stages: [makeStage('s1')],
      }),
    ).rejects.toThrow(/不存在的认领阶段：s2.*请同步传入修订后的 acceptanceCriteria/)

    // 3. planning 态允许自由增删改 acceptanceCriteria（包含删除 mandatory AC 或重分配）
    await callSubtaskIpc(ipc.socketPath, token, 'update_mission_stages', {
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] }), makeStage('s3', { dependsOn: ['s2'] })],
      acceptanceCriteria: [
        makeAc('AC-1', 's1'),
        makeAc('AC-3', 's3', { verifyKind: 'ui_e2e', mandatory: false }),
      ],
    })
    expect((await readMissionLedger(root, proposed.missionChatId))?.acceptanceCriteria?.map(a => a.id)).toEqual([
      'AC-1',
      'AC-3',
    ])

    // 4. 启动后暂停，验证 paused 态防篡改：禁止删除或降级已有 mandatory=true AC
    await runner.startMission(proposed.missionChatId)
    await runner.pauseMission(proposed.missionChatId, '人工暂停核查')

    await expect(
      callSubtaskIpc(ipc.socketPath, token, 'update_mission_stages', {
        stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] }), makeStage('s3', { dependsOn: ['s2'] })],
        acceptanceCriteria: [makeAc('AC-3', 's3', { verifyKind: 'ui_e2e', mandatory: false })],
      }),
    ).rejects.toThrow(/paused 态禁止删除已有必达验收标准.*AC-1/)

    await expect(
      callSubtaskIpc(ipc.socketPath, token, 'update_mission_stages', {
        stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] }), makeStage('s3', { dependsOn: ['s2'] })],
        acceptanceCriteria: [
          makeAc('AC-1', 's1', { mandatory: false }),
          makeAc('AC-3', 's3', { verifyKind: 'ui_e2e', mandatory: false }),
        ],
      }),
    ).rejects.toThrow(/paused 态禁止将已有必达验收标准.*降级为可选.*AC-1/)

    // 5. paused 态允许重分配 ownerStageId、新增 AC 及移除可选（mandatory=false）AC
    await callSubtaskIpc(ipc.socketPath, token, 'update_mission_stages', {
      stages: [makeStage('s1'), makeStage('s2', { dependsOn: ['s1'] }), makeStage('s3', { dependsOn: ['s2'] })],
      acceptanceCriteria: [
        makeAc('AC-1', 's2', { mandatory: true }),
        makeAc('AC-4', 's3', { verifyKind: 'runtime_e2e', mandatory: true }),
      ],
    })
    const ledgerAfterPaused = await readMissionLedger(root, proposed.missionChatId)
    expect(ledgerAfterPaused?.acceptanceCriteria?.map(a => `${a.id}:${a.ownerStageId}`)).toEqual([
      'AC-1:s2',
      'AC-4:s3',
    ])
  })

  it('injects owned RTM ACs at the top of execute stage prompts and enforces startMission fallback check', async () => {
    const created = await service.createMission({
      goal: 'Prompt 注入验证',
      stages: [
        makeStage('s1', { prompt: '实现阶段 1 正文' }),
        makeStage('s2', { dependsOn: ['s1'], prompt: '实现阶段 2 正文' }),
        makeStage('s3', { dependsOn: ['s2'], prompt: '实现阶段 3 正文' }),
      ],
      acceptanceCriteria: [
        makeAc('AC-1', 's1', { summary: 's1 单测全绿', verifyKind: 'unit', mandatory: true }),
        makeAc('AC-2', 's2', { summary: 's2 可选冒烟', verifyKind: 'cutover', mandatory: false }),
      ],
      autoStart: false,
    })

    await runner.startMission(created.chatId)
    // 入口阶段 s1（dependsOn=[]）顶部注入认领的 AC-1
    expect(createdStageInputs[0]?.stageId).toBe('s1')
    expect(createdStageInputs[0]?.prompt.startsWith('【本阶段认领的验收标准（RTM）】')).toBe(true)
    expect(createdStageInputs[0]?.prompt).toContain('- [AC-1] (unit · 必达) s1 单测全绿')
    expect(createdStageInputs[0]?.prompt).not.toContain('AC-2')
    expect(createdStageInputs[0]?.prompt).toContain('实现阶段 1 正文')

    // s1 合并后派发 s2：顶部同时含本阶段认领 AC-2 与上游上下文
    const s1ChatId = (await readMissionLedger(root, created.chatId))!.stages![0]!.chatId!
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'pr_merged' })
    expect(createdStageInputs[1]?.stageId).toBe('s2')
    expect(createdStageInputs[1]?.prompt.startsWith('【本阶段认领的验收标准（RTM）】')).toBe(true)
    expect(createdStageInputs[1]?.prompt).toContain('- [AC-2] (cutover · 可选) s2 可选冒烟')
    expect(createdStageInputs[1]?.prompt).toContain('【上游阶段产出上下文')

    // s2 合并后派发 s3（未认领任何 AC）：不注入 RTM 区块
    const s2ChatId = (await readMissionLedger(root, created.chatId))!.stages![1]!.chatId!
    await runner.onTaskSignal({ chatId: s2ChatId, event: 'pr_merged' })
    expect(createdStageInputs[2]?.stageId).toBe('s3')
    expect(createdStageInputs[2]?.prompt).not.toContain('【本阶段认领的验收标准（RTM）】')

    // startMission 兜底校验：若账本被手工改坏出现悬空 AC，启动直接拒绝
    const corrupted = await service.createMission({
      goal: '启动兜底校验',
      stages: [makeStage('s1')],
      autoStart: false,
    })
    await patchMissionLedger(root, corrupted.chatId, prev => ({
      ...prev,
      acceptanceCriteria: [
        { id: 'AC-BAD', summary: '悬空', ownerStageId: 'missing', verifyKind: 'unit', mandatory: true },
      ],
    }))
    await expect(runner.startMission(corrupted.chatId)).rejects.toThrow(/不存在的认领阶段：missing/)
  })
})
