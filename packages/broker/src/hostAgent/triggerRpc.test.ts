import { describe, expect, it } from 'vitest'

import {
  createGenesisStarhiveBot,
  type BotDefinition,
  type BrokerEvtBody,
  type HostAgentGetResponse,
  type HostAgentStreamEvent,
  type HostAgentTriggersCancelResponse,
  type HostAgentTriggersListResponse,
} from '@starhive/protocol'

import { BotManager } from '../bot/manager.js'
import type { WorkspaceBotRegistryService } from '../bot/registry.js'
import { ensureChatDir, writeChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import { BrokerRequestError } from '../shared/errors.js'
import { DeviceRuntimeServices } from './deviceRuntimeServices.js'
import { HostAgentManager } from './manager.js'
import { MOCK_HOST_ROUTE, makeFakeHostChat, useTempRoots } from './testFixtures.js'

const makeRoot = useTempRoots('starhive-trigger-rpc-')

async function writeChatMetaFile(
  brokerRoot: string,
  chatId: string,
  cwd: string,
  archived = false,
): Promise<void> {
  await ensureChatDir(brokerRoot, chatId)
  await writeChatMeta(brokerRoot, {
    chatId,
    engine: 'claude',
    cwd,
    mode: 'default',
    title: `Task ${chatId}`,
    ...(archived ? { archived: true } : {}),
    createdAt: '2026-12-14T08:00:00.000Z',
    updatedAt: '2026-12-14T08:00:00.000Z',
    configRev: 1,
    baseSeq: 0,
    pendingNativeConfirms: [],
    hostInstances: [],
  })
}

function makeHostManager(
  root: string,
  events: BrokerEvtBody<'hostAgent.event'>[],
  stateDir?: string,
): HostAgentManager {
  return new HostAgentManager({
    brokerRoot: root,
    ...(stateDir !== undefined ? { stateDir } : {}),
    hostname: 'dev-box',
    getChat: () => makeFakeHostChat([]),
    listManagedProjects: () => ['/workspace/app-a', '/workspace/app-b'],
    listLlmModels: () => [],
    resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
    publishEvent: body => {
      events.push(body)
      return true
    },
    streamImpl: async () => ({
      text: 'ok',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
  })
}

describe('TaskTrigger RPC routing, scope isolation, broadcasts and state board count', () => {
  it('lists/cancels triggers via hostAgent.triggers.*, enforces scope/owner isolation, updates activeTriggersCount and broadcasts triggers_changed', async () => {
    const root = makeRoot()
    await writeChatMetaFile(root, 'chat-a', '/workspace/app-a', true)
    await writeChatMetaFile(root, 'chat-b', '/workspace/app-b')
    const events: BrokerEvtBody<'hostAgent.event'>[] = []
    const manager = makeHostManager(root, events)

    try {
      const { trigger: trgA } = await manager.triggers.upsertTrigger(
        {
          name: '项目 A 联动',
          ownerChatId: 'chat-a',
          when: { kind: 'task_event', target: { chatId: 'chat-a' }, on: ['completed'] },
          then: { kind: 'wake_bot', instruction: 'done A', includeSourceContext: false, severity: 'medium' },
        },
        { origin: 'user' },
      )
      const { trigger: trgB } = await manager.triggers.upsertTrigger(
        {
          name: '项目 B 联动',
          ownerChatId: 'chat-b',
          when: { kind: 'task_event', target: { chatId: 'chat-b' }, on: ['completed'] },
          then: { kind: 'wake_bot', instruction: 'done B', includeSourceContext: false, severity: 'medium' },
        },
        { origin: 'user' },
      )

      // 1) 创建触发器后自动广播 triggers_changed 且状态板 activeTriggersCount === 2
      const triggerEvents = events.filter(e => e.event.type === 'triggers_changed')
      expect(triggerEvents).toHaveLength(2)
      const getRes = (await manager.dispatch('hostAgent.get', {
        scope: { kind: 'device' },
      })) as HostAgentGetResponse
      expect(getRes.board.activeTriggersCount).toBe(2)

      // 2) project scope 仅返回归属本项目的触发器，并附带 taskMeta（含标题、项目短名、归档态）
      const listA = (await manager.dispatch('hostAgent.triggers.list', {
        scope: { kind: 'project', projectPath: '/workspace/app-a' },
      })) as HostAgentTriggersListResponse
      expect(listA.triggers.map(t => t.id)).toEqual([trgA.id])
      expect(listA.taskMeta).toEqual({
        'chat-a': { title: 'Task chat-a', projectName: 'app-a', archived: true },
      })

      // 3) 跨项目/跨 ownerChatId 取消触发器必须拒绝，空过滤条件必须返回 BAD_REQUEST
      await expect(
        manager.dispatch('hostAgent.triggers.cancel', {
          scope: { kind: 'project', projectPath: '/workspace/app-a' },
          triggerId: trgB.id,
        }),
      ).rejects.toThrow(/权限拒绝/)
      await expect(
        manager.dispatch('hostAgent.triggers.cancel', {
          ownerChatId: 'chat-a',
          triggerId: trgB.id,
        }),
      ).rejects.toThrow(/权限拒绝/)
      await expect(manager.dispatch('hostAgent.triggers.cancel', {})).rejects.toThrow(/至少指定/)

      // 4) 合法作用域取消成功 -> 广播 triggers_changed 且 activeTriggersCount 递减
      const cancelRes = (await manager.dispatch('hostAgent.triggers.cancel', {
        scope: { kind: 'project', projectPath: '/workspace/app-a' },
        triggerId: trgA.id,
        reason: '用户手动取消',
      })) as HostAgentTriggersCancelResponse
      expect(cancelRes.cancelledIds).toEqual([trgA.id])
      expect(events.filter(e => e.event.type === 'triggers_changed').length).toBe(3)

      const afterGet = (await manager.dispatch('hostAgent.get', {
        scope: { kind: 'device' },
      })) as HostAgentGetResponse
      expect(afterGet.board.activeTriggersCount).toBe(1)

      // project A 仅能看到属于 A 的 recentRuns，看不到 B
      const listAAfter = (await manager.dispatch('hostAgent.triggers.list', {
        scope: { kind: 'project', projectPath: '/workspace/app-a' },
      })) as HostAgentTriggersListResponse
      expect(listAAfter.recentRuns.map(r => r.triggerId)).toEqual([trgA.id])
    } finally {
      manager.stop()
    }
  })

  it('routes bot.rpc triggers.{list,cancel} to isolated Scenario Bot runtime and emits triggers_changed', async () => {
    const root = makeRoot()
    const deviceEvents: BrokerEvtBody<'hostAgent.event'>[] = []
    const botEvents: Array<{ botId: string; event: HostAgentStreamEvent }> = []
    const deviceHost = makeHostManager(root, deviceEvents)

    const hostBot = createGenesisStarhiveBot('dev-1', 1_000)
    const scenarioBot: BotDefinition = {
      id: 'bot:scn_ops',
      kind: 'scenario',
      name: '运维值守 Bot',
      description: '场景机器人',
      personaPrompt: '',
      hostDeviceId: 'dev-1',
      attentionPolicy: { ...hostBot.attentionPolicy },
      createdAt: 1_000,
      updatedAt: 1_000,
    }
    const bots = new Map<string, BotDefinition>([
      [hostBot.id, hostBot],
      [scenarioBot.id, scenarioBot],
    ])
    const fakeRegistry = {
      getBot: (id: string) => bots.get(id),
      listBots: () => [...bots.values()],
      canWrite: () => false,
      readMemorySnapshot: () => undefined,
      readTagsRecord: () => ({ devices: {}, projects: {} }),
    } as unknown as WorkspaceBotRegistryService

    const botManager = new BotManager({
      brokerRoot: root,
      selfDeviceId: 'dev-1',
      hostname: 'dev-box',
      registry: fakeRegistry,
      getLocalTaskBridge: () => deviceHost.getTaskBridge(),
      getLocalTriggers: () => deviceHost.triggers,
      getPeerPool: () => null,
      publishBotEvent: (botId, event) => {
        botEvents.push({ botId, event })
        return true
      },
      createBotHostAgent: (_bot, stateDir, publishBotEvent) =>
        new HostAgentManager({
          brokerRoot: root,
          stateDir,
          hostname: 'dev-box',
          getChat: () => makeFakeHostChat([]),
          listManagedProjects: () => ['/workspace/app-a'],
          listLlmModels: () => [],
          resolveLlmRoute: () => ({ ok: true, route: MOCK_HOST_ROUTE }),
          publishEvent: body => publishBotEvent(body.event),
          streamImpl: async () => ({
      text: 'ok',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: { inputTokens: 0, outputTokens: 0 },
    }),
        }),
    })

    try {
      const { trigger: hostTrg } = await deviceHost.triggers.upsertTrigger(
        {
          name: 'Host 触发器',
          when: { kind: 'timer', delaySeconds: 60 },
          then: { kind: 'wake_bot', instruction: 'host', includeSourceContext: false, severity: 'low' },
        },
        { origin: 'user' },
      )
      const botRuntime = botManager.getOrCreateRuntime(scenarioBot.id)
      const { trigger: botTrg } = await botRuntime.triggers.upsertTrigger(
        {
          name: 'Bot 触发器',
          when: { kind: 'timer', delaySeconds: 60 },
          then: { kind: 'wake_bot', instruction: 'bot', includeSourceContext: false, severity: 'low' },
        },
        { origin: 'user' },
      )

      // Scenario Bot 与 Device Host 触发器完全隔离
      const botList = (await botManager.dispatchBotRpc(
        scenarioBot.id,
        'triggers.list',
        {},
      )) as HostAgentTriggersListResponse
      expect(botList.triggers.map(t => t.id)).toEqual([botTrg.id])
      expect(botEvents.some(e => e.botId === scenarioBot.id && e.event.type === 'triggers_changed')).toBe(true)

      // 尝试在 Scenario Bot 中取消 Host 触发器不会越权取消
      const crossCancel = (await botManager.dispatchBotRpc(scenarioBot.id, 'triggers.cancel', {
        triggerId: hostTrg.id,
      })) as HostAgentTriggersCancelResponse
      expect(crossCancel.cancelledIds).toEqual([])
      expect(deviceHost.triggers.store.get(hostTrg.id)?.status).toBe('pending')

      // 取消 Scenario Bot 自己的触发器成功
      const botCancel = (await botManager.dispatchBotRpc(scenarioBot.id, 'triggers.cancel', {
        triggerId: botTrg.id,
      })) as HostAgentTriggersCancelResponse
      expect(botCancel.cancelledIds).toEqual([botTrg.id])
      expect(botRuntime.triggers.store.get(botTrg.id)?.status).toBe('cancelled')
    } finally {
      botManager.dispose()
      deviceHost.stop()
    }
  })

  it('rejects retired hostAgent.triggers.* in DeviceRuntimeServices.dispatch while keeping hostAgent.memory.inspect', async () => {
    const root = makeRoot()
    const runtime = new DeviceRuntimeServices({
      brokerRoot: root,
      hostname: 'dev-box',
      getChat: () => makeFakeHostChat([]),
      git: {} as GitManager,
    })

    try {
      for (const op of ['hostAgent.triggers.list', 'hostAgent.triggers.cancel'] as const) {
        await expect(runtime.dispatch(op, {})).rejects.toSatisfy(
          (err: unknown) => err instanceof BrokerRequestError && err.code === 'UNSUPPORTED_BY_DEVICE',
        )
      }
      const mem = await runtime.dispatch('hostAgent.memory.inspect', {})
      expect(mem).toBeDefined()
    } finally {
      runtime.stop()
    }
  })
})
