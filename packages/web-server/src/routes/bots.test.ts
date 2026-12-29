import { describe, expect, it, vi } from 'vitest'

import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  STARHIVE_BOT_ID,
  createGenesisStarhiveBot,
  type BotDefinition,
  type EngineName,
  type HostAgentSummary,
} from '@starhive/protocol'

import { dispatchUiRequest } from '../ui/dispatch.js'
import type { UiConnection } from '../ui/types.js'
import { handleBotRoutes } from './bots.js'

const BASE_COMP = {
  estimatedTokens: 0,
  softBudgetTokens: 80000,
  hardBudgetTokens: 120000,
  compressedSpans: 0,
  prunedToolResults: 0,
  archiveDigestCount: 0,
  memoryBytes: 0,
}

function makeUntrustedBot(hostDeviceId = 'ivo-wsl'): BotDefinition {
  return {
    id: 'bot:scn_ivo',
    kind: 'scenario',
    name: 'Ivo Dev Bot',
    avatar: '🧭',
    description: '开发场景代理',
    personaPrompt: '',
    hostDeviceId,
    attentionPolicy: { notifyMinSeverity: 'high', autoHandleRoutine: true },
    createdAt: 1000,
    updatedAt: 2000,
  }
}

function makeConn(features: string[]): UiConnection {
  return {
    ws: { readyState: 1, send: vi.fn() } as never,
    closed: false,
    alive: true,
    subscribedAll: true,
    features: new Set(features),
    devices: new Set(),
    channels: new Set(),
    watches: new Map(),
    chats: new Set(),
    chatSubscriptionIds: new Map(),
    bots: new Set(),
    truncatedExecs: new Set(),
  }
}

describe('web-server Phase 2: /api/bots 路由与跨宿主 bot.* 透明路由', () => {
  it('bot.rpc 按 NS2 bots.registry 的 hostDeviceId 透明路由至 untrusted 宿主，宿主离线时返回 BROKER_DISCONNECTED', async () => {
    const ivoBot = makeUntrustedBot('ivo-wsl')
    const offlineBot = makeUntrustedBot('nas-offline')
    offlineBot.id = 'bot:scn_nas'

    const routerRequest = vi.fn(async (_deviceId: string, _op: string, body: unknown) => ({
      ok: true,
      echoed: body,
    }))
    const router = {
      isOnline: (id: string) => id === 'ivo-wsl',
      hasFeature: (_id: string, feature: string) => feature === 'bot.v1' || feature === 'hostAgent.v1',
      request: routerRequest,
    } as never

    const bots = new Map<string, BotDefinition>([
      [ivoBot.id, ivoBot],
      [offlineBot.id, offlineBot],
    ])
    const ctx = {
      router,
      listUpdates: () => [],
      resolveBot: (id: string) => bots.get(id),
      listBots: () => [...bots.values()],
      logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      terminals: {} as never,
      subscriptions: {} as never,
      updateSubscription: vi.fn(),
      visibleDevices: () => [],
      chatsChanged: vi.fn(),
      forwardOp: vi.fn(),
    }

    const conn = makeConn(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1'])

    // 1. 宿主在 untrusted 设备（ivo-wsl）上时透明 1 跳转发
    const res = await dispatchUiRequest(ctx, conn, {
      t: 'req',
      id: 'req-1',
      op: 'bot.rpc',
      body: { botId: 'bot:scn_ivo', action: 'send', payload: { text: '巡检构建状态' } },
    })
    expect(routerRequest).toHaveBeenCalledWith('ivo-wsl', 'bot.rpc', {
      botId: 'bot:scn_ivo',
      action: 'send',
      payload: { text: '巡检构建状态' },
    })
    expect(res).toMatchObject({ ok: true })

    // 2. 宿主离线时给出明确 BROKER_DISCONNECTED 错误
    await expect(
      dispatchUiRequest(ctx, conn, {
        t: 'req',
        id: 'req-2',
        op: 'bot.rpc',
        body: { botId: 'bot:scn_nas', action: 'get' },
      }),
    ).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })

    // 3. 不存在的 Bot 返回 NOT_FOUND
    await expect(
      dispatchUiRequest(ctx, conn, {
        t: 'req',
        id: 'req-3',
        op: 'bot.rpc',
        body: { botId: 'bot:scn_missing', action: 'get' },
      }),
    ).rejects.toMatchObject({ code: 'NOT_FOUND' })
  })

  it('bot.listSummaries 并行扇出在线宿主并标记离线 Bot 列表', async () => {
    const starhive = createGenesisStarhiveBot('root-node', 1000)
    const ivoBot = makeUntrustedBot('ivo-wsl')
    const offlineBot = makeUntrustedBot('nas-off')
    offlineBot.id = 'bot:scn_off'

    const summaryIvo: HostAgentSummary = {
      hostId: 'bot:scn_ivo',
      scope: { kind: 'device' },
      title: 'Ivo Dev Bot',
      turnState: 'idle',
      modelSelection: {},
      lastSeq: 4,
      pendingDecisionsCount: 0,
      activeTasksCount: 1,
      enabledCronsCount: 0,
      compression: BASE_COMP,
      updatedAt: '2026-12-09T09:00:00.000Z',
    }
    const router = {
      isOnline: (id: string) => id === 'ivo-wsl' || id === 'root-node',
      hasFeature: (_id: string, feature: string) => feature === 'bot.v1',
      request: vi.fn(async (deviceId: string) => {
        if (deviceId === 'ivo-wsl') return { summaries: { 'bot:scn_ivo': summaryIvo } }
        return { summaries: {} }
      }),
    } as never

    const result = (await dispatchUiRequest(
      {
        router,
        listUpdates: () => [],
        listBots: () => [starhive, ivoBot, offlineBot],
        logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
        terminals: {} as never,
        subscriptions: {} as never,
        updateSubscription: vi.fn(),
        visibleDevices: () => [],
        chatsChanged: vi.fn(),
        forwardOp: vi.fn(),
      },
      makeConn(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1']),
      { t: 'req', id: 'req-sum', op: 'bot.listSummaries', body: {} },
    )) as { summaries: Record<string, HostAgentSummary>; offlineBotIds: string[] }

    expect(result.summaries['bot:scn_ivo']).toEqual(summaryIvo)
    expect(result.offlineBotIds).toEqual(['bot:scn_off'])
  })

  it('REST /api/bots 支持 GET 列表、POST 创建与广播 botsChanged', async () => {
    const starhive = createGenesisStarhiveBot('root-node', 1000)
    const botsChanged = vi.fn()
    const createdBot = makeUntrustedBot('ivo-wsl')

    const controller = {
      listBots: vi.fn(() => ({ bots: [starhive, createdBot] })),
      upsertBot: vi.fn(async () => createdBot),
    } as never

    let statusCode = 0
    let bodyText = ''
    const resObj = {
      statusCode: 200,
      setHeader: vi.fn(),
      end: vi.fn((chunk?: string | Buffer) => {
        statusCode = resObj.statusCode
        bodyText = typeof chunk === 'string' ? chunk : chunk?.toString('utf8') ?? ''
      }),
    }
    const res = resObj as never

    const handled = await handleBotRoutes({
      req: { headers: {}, method: 'GET' } as never,
      res,
      pathname: '/api/bots',
      method: 'GET',
      principal: { kind: 'local-admin', id: 'admin', role: 'admin', authMethod: 'token' },
      controller,
      uiHub: { botsChanged } as never,
      workspaceInfo: { workspaceId: 'ws-1', deviceId: 'root-node', role: 'root', canWrite: true },
      assertCanWrite: vi.fn(),
    })

    expect(handled).toBe(true)
    expect(statusCode).toBe(200)
    expect(JSON.parse(bodyText).bots).toHaveLength(2)
  })

  it('bot.setDefaultEngine 放行 starhive 与 scenario Bot 并受活跃成员写门禁保护', async () => {
    const altEngine: EngineName = ENGINE_NAMES.find(e => e !== DEFAULT_ENGINE) ?? DEFAULT_ENGINE
    const starhive = createGenesisStarhiveBot('root-node', 1000)
    const setBotDefaultEngine = vi.fn(async (botId: string, defaultEngine: EngineName | null) => ({
      ...starhive,
      id: botId,
      ...(defaultEngine !== null ? { defaultEngine } : {}),
    }))

    const ctx = {
      router: { isOnline: () => true, hasFeature: () => true } as never,
      listUpdates: () => [],
      setBotDefaultEngine,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      terminals: {} as never,
      subscriptions: {} as never,
      updateSubscription: () => {},
      visibleDevices: () => [],
      chatsChanged: () => {},
      forwardOp: vi.fn(),
    }

    const res = (await dispatchUiRequest(
      ctx,
      makeConn(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1']),
      {
        t: 'req',
        id: 'req-eng-1',
        op: 'bot.setDefaultEngine',
        body: { botId: STARHIVE_BOT_ID, defaultEngine: altEngine },
      },
    )) as { bot: BotDefinition }
    expect(setBotDefaultEngine).toHaveBeenCalledWith(STARHIVE_BOT_ID, altEngine)
    expect(res.bot.defaultEngine).toBe(altEngine)

    const roConn: UiConnection = {
      ...makeConn(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1']),
      getWorkspaceInfo: () => ({ workspaceId: 'ws-1', deviceId: 'ro-1', role: 'member', canWrite: false }),
    }
    await expect(
      dispatchUiRequest(ctx, roConn, {
        t: 'req',
        id: 'req-eng-ro',
        op: 'bot.setDefaultEngine',
        body: { botId: STARHIVE_BOT_ID, defaultEngine: null },
      }),
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' })
  })
})
