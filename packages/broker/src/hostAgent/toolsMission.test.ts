import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { afterEach, describe, expect, it, vi } from 'vitest'

import { writeChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { MissionRunner } from '../mission/missionRunner.js'
import { MissionService } from '../mission/missionService.js'
import { buildLayer0SystemPrefix } from './stateProjection.js'
import { buildMissionControlTools } from './toolsMission.js'
import type { HostMissionToolsBridge, HostToolsBackend } from './toolsShared.js'

const tempDirs: string[] = []

afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map(d => rm(d, { recursive: true, force: true })))
})

async function createFixture() {
  const root = await mkdtemp(join(tmpdir(), 'starhive-mission-tools-'))
  tempDirs.push(root)
  let seq = 0
  const createdStageTasks: Array<{ stageId: string; title: string; chatId: string }> = []
  const now = () => new Date('2026-12-14T12:00:00.000Z')

  const chat = {
    dispatch: vi.fn(async (op: string, body: Record<string, unknown>) => {
      if (op === 'task.create') {
        seq += 1
        const chatId = `mission0000${seq}`
        await writeChatMeta(root, {
          chatId,
          engine: 'claude',
          cwd: root,
          mode: 'auto',
          title: String(body.title ?? 'Mission'),
          kind: 'task',
          taskKind: 'orchestrator',
          projectPath: String(body.projectPath ?? '/repo/app'),
          workspace: { mode: 'none', rootPath: root, vcsKind: 'non-git', readonly: true },
          createdAt: now().toISOString(),
          updatedAt: now().toISOString(),
          configRev: 0,
          baseSeq: 0,
          hostInstances: [],
          pendingNativeConfirms: [],
        })
        return { chatId }
      }
      return {}
    }),
    invalidateChatSummary: vi.fn(),
  } as unknown as ChatManager

  const runner = new MissionRunner({
    brokerRoot: root,
    now,
    createStageTask: async input => {
      seq += 1
      const chatId = `stage00000${seq}`
      createdStageTasks.push({ stageId: input.stageId, title: input.title, chatId })
      return { chatId, branch: `task/${input.stageId}` }
    },
    getTaskDetail: async () => null,
  })

  const service = new MissionService({
    brokerRoot: root,
    runner,
    getChat: () => chat,
    now,
  })

  const missions: HostMissionToolsBridge = {
    createMission: input => service.createMission(input),
    getMission: chatId => service.getMission(chatId),
    listMissions: filter => service.listMissions(filter),
    controlMission: input => service.controlMission(input),
  }
  const backend = { missions } as unknown as HostToolsBackend

  return { root, runner, service, backend, createdStageTasks }
}

describe('Bot Mission MCP tools & prompt guidance', () => {
  it('exposes create/get/list/control mission tools with strict Origin Gate permissions', async () => {
    const { backend } = await createFixture()
    const tools = buildMissionControlTools(backend)
    const byName = new Map(tools.map(t => [t.name, t]))

    expect([...byName.keys()]).toEqual([
      'create_mission',
      'get_mission',
      'list_missions',
      'control_mission',
    ])
    expect(byName.get('create_mission')?.allowInEventTurn).toBe(false)
    expect(byName.get('control_mission')?.allowInEventTurn).toBe(false)
    expect(byName.get('get_mission')?.allowInEventTurn).toBe(true)
    expect(byName.get('list_missions')?.allowInEventTurn).toBe(true)
  })

  it('creates, lists, inspects, pauses, resumes from failed stage, skips and cancels a mission', async () => {
    const { backend, runner, createdStageTasks } = await createFixture()
    const tools = new Map(buildMissionControlTools(backend).map(t => [t.name, t]))
    const ctx = {
      hostId: 'device',
      origin: 'user' as const,
      scope: { kind: 'device' as const },
      signal: new AbortController().signal,
    }

    const createdRes = await tools.get('create_mission')!.execute(
      {
        goal: '端到端多阶段发布',
        stages: [
          {
            id: 's1',
            title: '阶段1 底座',
            description: '完成协议与存储层底座实现',
            prompt: '实现底座',
            projectPath: '/repo/app',
          },
          {
            id: 's2',
            title: '阶段2 UI',
            prompt: '实现前端',
            projectPath: '/repo/app',
            dependsOn: ['s1'],
          },
        ],
      },
      ctx,
    )
    expect(createdRes.isError).toBeUndefined()
    const created = JSON.parse(createdRes.text) as {
      ok: boolean
      chatId: string
      ledger: { stages: Array<{ id: string; description?: string }> }
    }
    expect(created.ok).toBe(true)
    expect(created.ledger.stages.find(s => s.id === 's1')?.description).toBe(
      '完成协议与存储层底座实现',
    )
    expect(created.ledger.stages.find(s => s.id === 's2')?.description).toBeUndefined()
    expect(createdStageTasks).toHaveLength(1)
    expect(createdStageTasks[0]?.stageId).toBe('s1')

    const listRes = await tools.get('list_missions')!.execute({ phase: 'active' }, ctx)
    const listData = JSON.parse(listRes.text) as { missions: Array<{ chatId: string }> }
    expect(listData.missions.map(m => m.chatId)).toContain(created.chatId)

    // 模拟 s1 连续失败两次触发熔断暂停
    const s1ChatId = createdStageTasks[0]!.chatId
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'error', reason: 'build failed 1' })
    await runner.onTaskSignal({ chatId: s1ChatId, event: 'error', reason: 'build failed 2' })

    const getPaused = JSON.parse(
      (await tools.get('get_mission')!.execute({ chatId: created.chatId }, ctx)).text,
    ) as { ledger: { phase: string }; progress: { failedStages?: number } }
    expect(getPaused.ledger.phase).toBe('paused')
    expect(getPaused.progress.failedStages).toBe(1)

    // 从失败阶段续跑
    const resumed = JSON.parse(
      (
        await tools.get('control_mission')!.execute(
          { chatId: created.chatId, action: 'resume', retryFailedStages: true },
          ctx,
        )
      ).text,
    ) as { ok: boolean; ledger: { phase: string } }
    expect(resumed.ok).toBe(true)
    expect(resumed.ledger.phase).toBe('running')
    expect(createdStageTasks).toHaveLength(2)

    // 跳过 s1 -> 自动推进 s2
    const skipped = JSON.parse(
      (
        await tools.get('control_mission')!.execute(
          { chatId: created.chatId, action: 'skip_stage', stageId: 's1', reason: '已手动合入' },
          ctx,
        )
      ).text,
    ) as { ok: boolean; ledger: { stages: Array<{ id: string; status: string }> } }
    expect(skipped.ledger.stages.find(s => s.id === 's1')?.status).toBe('skipped')
    expect(skipped.ledger.stages.find(s => s.id === 's2')?.status).toBe('running')

    // 取消 Mission
    const cancelled = JSON.parse(
      (
        await tools.get('control_mission')!.execute(
          { chatId: created.chatId, action: 'cancel', reason: '测试收口' },
          ctx,
        )
      ).text,
    ) as { ok: boolean; ledger: { phase: string } }
    expect(cancelled.ledger.phase).toBe('cancelled')
  })

  it('includes create_mission orchestration preference in CORE_RULES_PROMPT', () => {
    const prefix = buildLayer0SystemPrefix({ scope: { kind: 'device' }, memory: '' })
    expect(prefix).toContain('create_mission')
    expect(prefix).toContain('control_mission')
    expect(prefix).toContain('upsert_task_trigger')
  })
})
