import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  DEFAULT_ENGINE,
  MISSION_STAGE_WORKSPACE_TARGETS,
  type MissionStageInput,
} from '@starhive/protocol'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { patchMissionLedger, readMissionLedger } from '../chat/storage/missionStore.js'
import { PLAN_MISSION_TOOLS } from '../chat/taskMcpPlanTools.js'
import { botUiWorkspacePathFor } from '../hostAgent/botUiWorkspaceAuth.js'
import { deviceWorkspacePathFor } from '../hostAgent/deviceWorkspace.js'
import { BrokerRequestError } from '../shared/errors.js'
import { MissionRunner } from './missionRunner.js'
import { MissionService } from './missionService.js'
import { resolveMissionStagesTargets } from './workspaceTargetResolver.js'

const NOW = '2026-12-27T06:00:00.000Z'

function makeMeta(chatId: string, projectPath: string, overrides: Partial<ChatMeta> = {}): ChatMeta {
  return {
    chatId,
    engine: DEFAULT_ENGINE,
    cwd: projectPath,
    mode: 'bypassPermissions',
    title: `Task ${chatId}`,
    kind: 'task',
    taskKind: 'execution',
    taskIntent: 'plan',
    recyclePolicy: 'on_idle_grace',
    projectPath,
    workspace: { mode: 'inplace', rootPath: projectPath, vcsKind: 'git-remote', readonly: true },
    createdAt: NOW,
    updatedAt: NOW,
    configRev: 0,
    baseSeq: 0,
    hostInstances: [],
    pendingNativeConfirms: [],
    ...overrides,
  }
}

describe('Mission workspaceTarget 4A 安全解析、Plan MCP 与动态改图', () => {
  let baseDir: string
  let brokerRoot: string
  let safeProject: string
  let missionSeq = 0
  let activeBots: Set<string>
  let runner: MissionRunner
  let service: MissionService

  beforeEach(async () => {
    baseDir = await mkdtemp(join(tmpdir(), 'starhive-ws-target-'))
    brokerRoot = join(baseDir, 'broker')
    safeProject = join(baseDir, 'repo-app')
    await mkdir(join(brokerRoot, 'state', 'device-workspace'), { recursive: true })
    await mkdir(join(brokerRoot, 'bot-workspaces', 'bot-alpha'), { recursive: true })
    await mkdir(safeProject, { recursive: true })

    missionSeq = 0
    activeBots = new Set(['bot-alpha'])

    const fakeChat = {
      dispatch: vi.fn(async (op: string, body: unknown) => {
        if (op === 'task.create') {
          const req = body as { projectPath: string; title?: string }
          missionSeq += 1
          const chatId = `miss${String(missionSeq).padStart(8, '0')}`
          await writeChatMeta(
            brokerRoot,
            makeMeta(chatId, req.projectPath, {
              title: req.title ?? 'Mission',
              taskKind: 'orchestrator',
              taskIntent: undefined,
              recyclePolicy: undefined,
            }),
          )
          return { chatId }
        }
        throw new Error(`unexpected op: ${op}`)
      }),
      invalidateChatSummary: vi.fn(),
    } as unknown as ChatManager

    runner = new MissionRunner({
      brokerRoot,
      createStageTask: async input => ({ chatId: `st_${input.stageId}` }),
      getTaskDetail: async () => null,
      now: () => new Date(NOW),
    })

    service = new MissionService({
      brokerRoot,
      selfDeviceId: 'dev-local',
      runner,
      getChat: () => fakeChat,
      listManagedProjects: () => [safeProject],
      isActiveHostedBot: botId => activeBots.has(botId),
      now: () => new Date(NOW),
    })
  })

  afterEach(async () => {
    await rm(baseDir, { recursive: true, force: true })
  })

  it('exposes workspaceTarget enum in Plan MCP tools and removes projectPath from required', () => {
    for (const toolName of ['propose_mission', 'update_mission_stages'] as const) {
      const tool = PLAN_MISSION_TOOLS.find(t => t.name === toolName)
      expect(tool).toBeDefined()
      const stageItems = (tool!.inputSchema.properties as Record<string, unknown>).stages as {
        items: { required: readonly string[]; properties: Record<string, { enum?: readonly string[] }> }
      }
      expect(stageItems.items.required).not.toContain('projectPath')
      expect(stageItems.items.properties.workspaceTarget?.enum).toEqual([
        ...MISSION_STAGE_WORKSPACE_TARGETS,
      ])
    }
  })

  it('hard-blocks hand-passed broker state, bot-workspaces, traversal, NUL, and symlink escapes in project mode', async () => {
    const symToState = join(baseDir, 'link-state')
    const symToBotWs = join(baseDir, 'link-bot-ws')
    await symlink(join(brokerRoot, 'state'), symToState)
    await symlink(join(brokerRoot, 'bot-workspaces', 'bot-alpha'), symToBotWs)

    const forbiddenPaths = [
      join(brokerRoot, 'state'),
      join(brokerRoot, 'state', 'device-workspace'),
      join(brokerRoot, 'state', 'secrets'),
      join(brokerRoot, 'bot-workspaces'),
      join(brokerRoot, 'bot-workspaces', 'bot-alpha'),
      `${safeProject}/../broker/state`,
      `${safeProject}\0evil`,
      symToState,
      join(symToState, 'future-sub'),
      symToBotWs,
    ]

    for (const badPath of forbiddenPaths) {
      expect(() =>
        resolveMissionStagesTargets(
          [{ id: 's1', title: '恶意路径', prompt: 'p', projectPath: badPath }],
          {
            brokerRoot,
            selfDeviceId: 'dev-local',
            ownerBotId: 'bot-alpha',
            listManagedProjects: () => [safeProject, badPath],
          },
        ),
      ).toThrowError(BrokerRequestError)
    }
  })

  it('resolves device_workspace and bot_ui securely, enforces ownerBotId isolation, and detects symlink escape', async () => {
    const resolved = resolveMissionStagesTargets(
      [
        { id: 'ops', title: '设备脚本', prompt: '更新巡检脚本', workspaceTarget: 'device_workspace' },
        { id: 'ui', title: 'Bot UI', prompt: '更新页面', workspaceTarget: 'bot_ui', dependsOn: ['ops'] },
      ],
      {
        brokerRoot,
        selfDeviceId: 'dev-local',
        ownerBotId: 'bot-alpha',
        isActiveHostedBot: botId => activeBots.has(botId),
      },
    )
    expect(resolved[0]?.projectPath).toBe(deviceWorkspacePathFor(brokerRoot))
    expect(resolved[0]?.advanceOn).toBe('completed')
    expect(resolved[0]?.workspaceMode).toBe('inplace')
    expect(resolved[1]?.projectPath).toBe(botUiWorkspacePathFor(brokerRoot, 'bot-alpha'))
    expect(resolved[1]?.advanceOn).toBe('completed')
    expect(resolved[1]?.workspaceMode).toBe('inplace')

    // 缺失或非活跃本机托管 ownerBotId 时拒绝 bot_ui
    for (const badOwner of [undefined, '', 'bot-archived']) {
      expect(() =>
        resolveMissionStagesTargets(
          [{ id: 'ui', title: 'Bot UI', prompt: 'p', workspaceTarget: 'bot_ui' }],
          {
            brokerRoot,
            selfDeviceId: 'dev-local',
            ...(badOwner !== undefined ? { ownerBotId: badOwner } : {}),
            isActiveHostedBot: botId => activeBots.has(botId),
          },
        ),
      ).toThrowError(/ownerBotId|归属 Bot/)
    }

    // 禁止跨设备 deviceId
    for (const target of ['device_workspace', 'bot_ui'] as const) {
      expect(() =>
        resolveMissionStagesTargets(
          [{ id: 's1', title: '跨设备', prompt: 'p', workspaceTarget: target, deviceId: 'dev-remote' }],
          {
            brokerRoot,
            selfDeviceId: 'dev-local',
            ownerBotId: 'bot-alpha',
            isActiveHostedBot: botId => activeBots.has(botId),
          },
        ),
      ).toThrowError(/仅允许本机阶段/)
    }

    // bot-workspaces/<safeBotId> 符号链接逃逸检测
    const escapeDir = join(baseDir, 'escaped-bot-ui')
    await mkdir(escapeDir, { recursive: true })
    await symlink(escapeDir, botUiWorkspacePathFor(brokerRoot, 'bot-sym'))
    activeBots.add('bot-sym')
    expect(() =>
      resolveMissionStagesTargets(
        [{ id: 'ui-sym', title: '逃逸', prompt: 'p', workspaceTarget: 'bot_ui' }],
        {
          brokerRoot,
          selfDeviceId: 'dev-local',
          ownerBotId: 'bot-sym',
          isActiveHostedBot: botId => activeBots.has(botId),
        },
      ),
    ).toThrowError(/符号链接逃逸/)

    // state/device-workspace 符号链接逃逸检测
    await rm(deviceWorkspacePathFor(brokerRoot), { recursive: true, force: true })
    await symlink(escapeDir, deviceWorkspacePathFor(brokerRoot))
    expect(() =>
      resolveMissionStagesTargets(
        [{ id: 'dw-sym', title: '逃逸', prompt: 'p', workspaceTarget: 'device_workspace' }],
        {
          brokerRoot,
          selfDeviceId: 'dev-local',
          ownerBotId: 'bot-alpha',
        },
      ),
    ).toThrowError(/符号链接逃逸/)
  })

  it('prefers project stage for primaryProjectPath and supports updateMissionStages without false CONFLICT on immutable bot_ui/device_workspace stages', async () => {
    const created = await service.createMission({
      goal: '跨工作区编排',
      ownerBotId: 'bot-alpha',
      autoStart: false,
      verificationPolicy: { mode: 'skip', skipReason: '测试验证' },
      stages: [
        { id: 's-ui', title: '更新 UI', prompt: '写页面', workspaceTarget: 'bot_ui' },
        {
          id: 's-proj',
          title: '更新后端',
          prompt: '改接口',
          workspaceTarget: 'project',
          projectPath: safeProject,
          dependsOn: ['s-ui'],
        },
        {
          id: 's-ops',
          title: '设备收尾',
          prompt: '执行巡检',
          workspaceTarget: 'device_workspace',
          dependsOn: ['s-proj'],
        },
      ],
    })

    const mission = await service.getMission(created.chatId)
    expect(mission?.projectPath).toBe(safeProject)
    expect(mission?.ledger.stages?.[0]?.workspaceTarget).toBe('bot_ui')
    expect(mission?.ledger.stages?.[0]?.projectPath).toBe(botUiWorkspacePathFor(brokerRoot, 'bot-alpha'))
    expect(mission?.ledger.stages?.[2]?.workspaceTarget).toBe('device_workspace')
    expect(mission?.ledger.stages?.[2]?.projectPath).toBe(deviceWorkspacePathFor(brokerRoot))

    // 将 s-ui 置为不可变 completed 态并切到 paused，验证动态改图时不传 projectPath 不会误报 CONFLICT
    await patchMissionLedger(brokerRoot, created.chatId, prev => ({
      ...prev,
      phase: 'paused',
      stages: prev.stages?.map(s => (s.id === 's-ui' ? { ...s, status: 'completed' } : s)),
    }))

    const updatedStages: MissionStageInput[] = [
      { id: 's-ui', title: '更新 UI', prompt: '写页面', workspaceTarget: 'bot_ui' },
      {
        id: 's-proj',
        title: '更新后端',
        prompt: '改接口 v2',
        workspaceTarget: 'project',
        projectPath: safeProject,
        dependsOn: ['s-ui'],
      },
      {
        id: 's-ops',
        title: '设备收尾',
        prompt: '执行巡检',
        workspaceTarget: 'device_workspace',
        dependsOn: ['s-proj'],
      },
    ]
    const updated = await service.updateMissionStages({
      chatId: created.chatId,
      stages: updatedStages,
    })
    expect(updated.updatedStageIds).toEqual(['s-proj'])
    const refreshed = await readMissionLedger(brokerRoot, created.chatId)
    expect(refreshed?.stages?.[0]?.status).toBe('completed')
    expect(refreshed?.stages?.[1]?.prompt).toBe('改接口 v2')

    // 动态改图同样拦截手传敏感物理路径
    await expect(
      service.updateMissionStages({
        chatId: created.chatId,
        stages: [
          ...updatedStages.slice(0, 2),
          {
            id: 's-ops',
            title: '绕过',
            prompt: '尝试手传 state 路径',
            projectPath: join(brokerRoot, 'state', 'device-workspace'),
            dependsOn: ['s-proj'],
          },
        ],
      }),
    ).rejects.toThrowError(/workspaceTarget: "device_workspace"/)

    // 纯非 project Mission 时 primaryProjectPath 回落到首个已解析工作区路径
    const pureOps = await service.createMission({
      goal: '纯设备工作区编排',
      autoStart: false,
      verificationPolicy: { mode: 'skip', skipReason: '测试验证' },
      stages: [
        { id: 'ops-only', title: '设备任务', prompt: '执行巡检', workspaceTarget: 'device_workspace' },
      ],
    })
    const pureOpsDetail = await service.getMission(pureOps.chatId)
    expect(pureOpsDetail?.projectPath).toBe(deviceWorkspacePathFor(brokerRoot))
  })
})
