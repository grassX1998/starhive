import { EventEmitter } from 'node:events'

import {
  DEFAULT_BOT_ATTENTION_POLICY,
  type BotDefinition,
  type HostAgentStreamEvent,
  type HostAgentSummary,
} from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'

import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from './hub.js'
import { isBroadcastBotEvent } from './subscriptions.js'

class FakeWebSocket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent: Array<{ t: string; op?: string; id?: string; ok?: boolean; body?: unknown; error?: unknown }> = []

  send(data: string | Buffer): void {
    if (typeof data === 'string') {
      this.sent.push(JSON.parse(data) as never)
    }
  }

  close(): void {
    this.readyState = 3
    this.emit('close')
  }

  terminate(): void {
    this.close()
  }

  ping(): void {
    // noop
  }
}

const silentLogger: WebLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
}

function makeBot(id: string, hostDeviceId = 'dev-1'): BotDefinition {
  return {
    id,
    kind: 'scenario',
    name: id,
    avatar: '🤖',
    description: '',
    personaPrompt: '',
    hostDeviceId,
    attentionPolicy: { ...DEFAULT_BOT_ATTENTION_POLICY },
    pinned: false,
    createdAt: 1000,
    updatedAt: 1000,
  }
}

function makeSummary(hostId: string, lastSeq = 1): HostAgentSummary {
  return {
    hostId,
    scope: { kind: 'device' },
    title: hostId,
    turnState: 'idle',
    modelSelection: {},
    activeTasksCount: 0,
    pendingDecisionsCount: 0,
    enabledCronsCount: 0,
    compression: {
      estimatedTokens: 0,
      softBudgetTokens: 10_000,
      hardBudgetTokens: 20_000,
      compressedSpans: 0,
      prunedToolResults: 0,
      archiveDigestCount: 0,
      memoryBytes: 0,
    },
    lastSeq,
    updatedAt: '2026-12-29T00:00:00.000Z',
  }
}

function makeRouter(overrides: Partial<PeerRouter> = {}): PeerRouter {
  return {
    listSummaries: () => [],
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => true,
    hasEnginesV2: () => true,
    currentGen: () => 1,
    request: vi.fn(async () => ({ ok: true })) as PeerRouter['request'],
    sendTerminalFrame: vi.fn(() => true),
    ...overrides,
  } as PeerRouter
}

async function flushAsync(): Promise<void> {
  await new Promise(resolve => setTimeout(resolve, 10))
}

const BOT_FEATURES = ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1'] as const

function botEventsOn(ws: FakeWebSocket): Array<{ botId: string; hostDeviceId: string; event: HostAgentStreamEvent }> {
  return ws.sent
    .filter(m => m.t === 'evt' && m.op === 'bot.event')
    .map(m => m.body as { botId: string; hostDeviceId: string; event: HostAgentStreamEvent })
}

describe('MeshUiHub / UiSubscriptionManager: bot.event 分级订阅过滤', () => {
  it('按事件分级路由：全局摘要类事件全量广播，高频流式与工作区事件仅推送给已订阅该 botId 的连接', async () => {
    const bots = new Map<string, BotDefinition>([
      ['bot:alpha', makeBot('bot:alpha')],
      ['bot:beta', makeBot('bot:beta')],
    ])
    const router = makeRouter()
    const hub = new MeshUiHub({
      router,
      resolveBot: id => bots.get(id),
      logger: silentLogger,
      pingIntervalMs: 0,
    })

    const wsA = new FakeWebSocket()
    const wsB = new FakeWebSocket()
    const wsIdle = new FakeWebSocket()
    const wsNoBotV1 = new FakeWebSocket()
    hub.attach(wsA as unknown as WebSocket, BOT_FEATURES)
    hub.attach(wsB as unknown as WebSocket, BOT_FEATURES)
    hub.attach(wsIdle as unknown as WebSocket, BOT_FEATURES)
    hub.attach(wsNoBotV1 as unknown as WebSocket, ['chat.v2'])

    // wsA 订阅 bot:alpha，wsB 订阅 bot:beta，wsIdle 未订阅任何 Bot
    wsA.emit('message', JSON.stringify({ t: 'req', id: 'sub-a', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    wsB.emit('message', JSON.stringify({ t: 'req', id: 'sub-b', op: 'bot.rpc', body: { botId: 'bot:beta', action: 'subscribe' } }), false)
    await flushAsync()

    // 1. Tier 1 全局低频摘要类事件应广播给全部协商 bot.v1 的连接（含未订阅该 Bot 的 wsB 与 wsIdle）
    const broadcastEvents: HostAgentStreamEvent[] = [
      { type: 'turn_start', origin: 'user' },
      { type: 'summary_updated', summary: makeSummary('bot:alpha', 2) },
      {
        type: 'state_board',
        board: {
          generatedAt: '2026-12-29T00:00:00.000Z',
          scope: { kind: 'device' },
          activeTasks: [],
          pendingDecisions: [],
          enabledCronsCount: 0,
        },
      },
      {
        type: 'turn_end',
        replyPreview: { seq: 3, origin: 'user', text: '后台回复预览' },
      },
      { type: 'context_cleared', contextStartSeq: 2, summary: makeSummary('bot:alpha', 2) },
    ]
    for (const event of broadcastEvents) {
      expect(isBroadcastBotEvent(event)).toBe(true)
      hub.botEvent('dev-1', { botId: 'bot:alpha', event })
    }

    expect(botEventsOn(wsA).map(e => e.event.type)).toEqual(broadcastEvents.map(e => e.type))
    expect(botEventsOn(wsB).map(e => e.event.type)).toEqual(broadcastEvents.map(e => e.type))
    expect(botEventsOn(wsIdle).map(e => e.event.type)).toEqual(broadcastEvents.map(e => e.type))
    // 未订阅任何 Bot 的 mode=bg 连接应收到带 replyPreview 的 turn_end
    const idleTurnEnd = botEventsOn(wsIdle).find(e => e.event.type === 'turn_end')
    expect(idleTurnEnd?.event).toEqual({
      type: 'turn_end',
      replyPreview: { seq: 3, origin: 'user', text: '后台回复预览' },
    })
    expect(botEventsOn(wsNoBotV1)).toEqual([])

    wsA.sent = []
    wsB.sent = []
    wsIdle.sent = []

    // 2. Tier 2 高频流式与单 Bot 工作区事件仅发给已订阅对应 botId 的连接
    const subscribedEvents: HostAgentStreamEvent[] = [
      { type: 'text_delta', delta: 'hello' },
      { type: 'reasoning_delta', delta: 'think' },
      { type: 'tool_start', callId: 'c1', name: 'read', inputJson: '{}' },
      { type: 'tool_end', callId: 'c1', name: 'read', outputText: 'ok' },
      {
        type: 'entry_appended',
        entry: { seq: 3, at: '2026-12-29T00:00:01.000Z', kind: 'assistant', text: 'done', origin: 'user' },
      },
      { type: 'turn_retrying', attempt: 1, maxRetries: 3, delayMs: 1000, message: 'retry', discardChars: 0 },
      { type: 'error', message: 'boom' },
      { type: 'queue', items: [] },
      { type: 'crons_changed', jobs: [] },
      { type: 'flows_changed', flows: [] },
      { type: 'triggers_changed', triggers: [] },
      { type: 'ui_pages_changed', rev: 'r1' },
      { type: 'ui_data_changed', keys: ['k1'], at: '2026-12-29T00:00:02.000Z' },
      { type: 'ideas_changed', ideas: [], updatedAt: 1000 },
    ]
    for (const event of subscribedEvents) {
      expect(isBroadcastBotEvent(event)).toBe(false)
      hub.botEvent('dev-1', { botId: 'bot:alpha', event })
    }
    hub.botEvent('dev-1', { botId: 'bot:beta', event: { type: 'text_delta', delta: 'beta-only' } })

    expect(botEventsOn(wsA).map(e => e.event.type)).toEqual(subscribedEvents.map(e => e.type))
    expect(botEventsOn(wsB)).toEqual([
      { botId: 'bot:beta', hostDeviceId: 'dev-1', event: { type: 'text_delta', delta: 'beta-only' } },
    ])
    expect(botEventsOn(wsIdle)).toEqual([])

    hub.close()
  })

  it('预登记防黑洞：bot.rpc(subscribe) 在途期间到达的高频流式帧不丢失', async () => {
    let hubRef: MeshUiHub | null = null
    const bots = new Map([['bot:alpha', makeBot('bot:alpha')]])
    const router = makeRouter({
      request: vi.fn(async (_deviceId: string, op: string, body: Record<string, unknown>) => {
        if (op === 'bot.rpc' && body.action === 'subscribe') {
          // 模拟高速/本地宿主在 subscribe 回执前先发出 text_delta
          hubRef?.botEvent('dev-1', { botId: 'bot:alpha', event: { type: 'text_delta', delta: 'early-chunk' } })
          return { hostId: 'bot:alpha', summary: makeSummary('bot:alpha', 1), entries: [], hasMore: false }
        }
        return {}
      }) as PeerRouter['request'],
    })
    const hub = new MeshUiHub({
      router,
      resolveBot: id => bots.get(id),
      logger: silentLogger,
      pingIntervalMs: 0,
    })
    hubRef = hub

    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, BOT_FEATURES)
    ws.emit('message', JSON.stringify({ t: 'req', id: 'sub-early', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    await flushAsync()

    expect(botEventsOn(ws)).toEqual([
      { botId: 'bot:alpha', hostDeviceId: 'dev-1', event: { type: 'text_delta', delta: 'early-chunk' } },
    ])
    hub.close()
  })

  it('切 Bot 退订、多连接引用计数与断线清理：退订后立即停止接收原 Bot 高频流，且不误伤其他仍订阅的客户端', async () => {
    const bots = new Map([
      ['bot:alpha', makeBot('bot:alpha')],
      ['bot:beta', makeBot('bot:beta')],
    ])
    const requestMock = vi.fn(
      async (_deviceId: string, _op: string, _body: Record<string, unknown>) => ({ ok: true }),
    )
    const hub = new MeshUiHub({
      router: makeRouter({ request: requestMock as PeerRouter['request'] }),
      resolveBot: id => bots.get(id),
      logger: silentLogger,
      pingIntervalMs: 0,
    })

    const ws1 = new FakeWebSocket()
    const ws2 = new FakeWebSocket()
    hub.attach(ws1 as unknown as WebSocket, BOT_FEATURES)
    hub.attach(ws2 as unknown as WebSocket, BOT_FEATURES)

    // ws1 与 ws2 同时订阅 bot:alpha
    ws1.emit('message', JSON.stringify({ t: 'req', id: 's1', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    ws2.emit('message', JSON.stringify({ t: 'req', id: 's2', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    await flushAsync()

    // ws1 切换到 bot:beta（先退订 alpha，再订阅 beta）
    ws1.emit('message', JSON.stringify({ t: 'req', id: 'u1', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'unsubscribe' } }), false)
    ws1.emit('message', JSON.stringify({ t: 'req', id: 's1b', op: 'bot.rpc', body: { botId: 'bot:beta', action: 'subscribe' } }), false)
    await flushAsync()

    // ws2 仍订阅 bot:alpha，因此不应对上游 broker 发出 unsubscribe
    expect(
      requestMock.mock.calls.filter(c => c[1] === 'bot.rpc' && (c[2] as { action?: string }).action === 'unsubscribe'),
    ).toHaveLength(0)

    ws1.sent = []
    ws2.sent = []
    hub.botEvent('dev-1', { botId: 'bot:alpha', event: { type: 'text_delta', delta: 'only-ws2' } })
    hub.botEvent('dev-1', { botId: 'bot:alpha', event: { type: 'turn_end' } })
    hub.botEvent('dev-1', { botId: 'bot:beta', event: { type: 'text_delta', delta: 'only-ws1' } })

    expect(botEventsOn(ws1).map(e => `${e.botId}:${e.event.type}`)).toEqual(['bot:alpha:turn_end', 'bot:beta:text_delta'])
    expect(botEventsOn(ws2).map(e => `${e.botId}:${e.event.type}`)).toEqual(['bot:alpha:text_delta', 'bot:alpha:turn_end'])

    // ws2 退订后，最后一个订阅者离开，应向上游发送 unsubscribe
    ws2.emit('message', JSON.stringify({ t: 'req', id: 'u2', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'unsubscribe' } }), false)
    await flushAsync()
    expect(
      requestMock.mock.calls.filter(c => c[1] === 'bot.rpc' && (c[2] as { action?: string }).action === 'unsubscribe'),
    ).toHaveLength(1)

    // ws1 断线后清理 bot:beta 订阅，不再转发
    ws1.sent = []
    ws1.close()
    hub.botEvent('dev-1', { botId: 'bot:beta', event: { type: 'text_delta', delta: 'after-close' } })
    expect(botEventsOn(ws1)).toEqual([])

    hub.close()
  })

  it('在途 subscribe 期间断线或先后发生 subscribe→unsubscribe→subscribe(1st fails) 时不泄漏也不误删新订阅', async () => {
    const bots = new Map([['bot:alpha', makeBot('bot:alpha')]])
    let resolveSub1!: (v: unknown) => void
    let rejectSub1!: (e: unknown) => void
    let subCalls = 0
    const requestMock = vi.fn((_deviceId: string, _op: string, body: Record<string, unknown>) => {
      if (body.action === 'subscribe') {
        subCalls += 1
        if (subCalls === 1) {
          return new Promise((res, rej) => {
            resolveSub1 = res
            rejectSub1 = rej
          })
        }
        return Promise.resolve({ ok: true })
      }
      return Promise.resolve({})
    })
    const hub = new MeshUiHub({
      router: makeRouter({ request: requestMock as PeerRouter['request'] }),
      resolveBot: id => bots.get(id),
      logger: silentLogger,
      pingIntervalMs: 0,
    })

    // 场景 A：subscribe #1 挂起 -> unsubscribe -> subscribe #2 成功 -> subscribe #1 失败，不得误删 #2 订阅
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, BOT_FEATURES)
    ws.emit('message', JSON.stringify({ t: 'req', id: 's1', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    ws.emit('message', JSON.stringify({ t: 'req', id: 'u1', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'unsubscribe' } }), false)
    ws.emit('message', JSON.stringify({ t: 'req', id: 's2', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'subscribe' } }), false)
    await flushAsync()

    rejectSub1(new Error('stale subscribe failed'))
    await flushAsync()

    ws.sent = []
    hub.botEvent('dev-1', { botId: 'bot:alpha', event: { type: 'text_delta', delta: 'still-subscribed' } })
    expect(botEventsOn(ws)).toEqual([
      { botId: 'bot:alpha', hostDeviceId: 'dev-1', event: { type: 'text_delta', delta: 'still-subscribed' } },
    ])

    // 场景 B：宿主离线时 unsubscribe 仍能清理本地订阅且不抛错
    const offlineHub = new MeshUiHub({
      router: makeRouter({ isOnline: () => false }),
      resolveBot: id => bots.get(id),
      logger: silentLogger,
      pingIntervalMs: 0,
    })
    const wsOff = new FakeWebSocket()
    offlineHub.attach(wsOff as unknown as WebSocket, BOT_FEATURES)
    wsOff.emit('message', JSON.stringify({ t: 'req', id: 'u-off', op: 'bot.rpc', body: { botId: 'bot:alpha', action: 'unsubscribe' } }), false)
    await flushAsync()
    const uOffRes = wsOff.sent.find(m => m.id === 'u-off')
    expect(uOffRes?.ok).toBe(true)

    void resolveSub1
    hub.close()
    offlineHub.close()
  })

  it('Android 后台 mode=bg 携带完整 bot.v1 依赖链时正常放行 bot.listSummaries 与广播事件，缺链时拒绝', async () => {
    const bots = [makeBot('bot:starhive')]
    const router = makeRouter({
      request: vi.fn(async (_deviceId: string, op: string) => {
        if (op === 'bot.summaries') return { summaries: { 'bot:starhive': makeSummary('bot:starhive', 4) } }
        return {}
      }) as PeerRouter['request'],
    })
    const hub = new MeshUiHub({
      router,
      resolveBot: id => bots.find(b => b.id === id),
      listBots: () => bots,
      logger: silentLogger,
      pingIntervalMs: 0,
    })

    const wsValidBg = new FakeWebSocket()
    const wsBrokenBg = new FakeWebSocket()
    hub.attach(
      wsValidBg as unknown as WebSocket,
      ['chat.v2', 'chat.v3', 'tasks.v1', 'hostAgent.v1', 'bot.v1'],
      { mode: 'bg' },
    )
    hub.attach(wsBrokenBg as unknown as WebSocket, ['bot.v1', 'chat.v2'], { mode: 'bg' })

    const req = JSON.stringify({ t: 'req', id: 'sum-1', op: 'bot.listSummaries', body: {} })
    wsValidBg.emit('message', req, false)
    wsBrokenBg.emit('message', req, false)
    await flushAsync()

    expect(wsValidBg.sent.find(m => m.id === 'sum-1')?.ok).toBe(true)
    expect(wsBrokenBg.sent.find(m => m.id === 'sum-1')?.ok).toBe(false)

    hub.botEvent('dev-1', {
      botId: 'bot:starhive',
      event: { type: 'turn_end', replyPreview: { seq: 5, origin: 'user', text: '后台直达回复' } },
    })
    expect(botEventsOn(wsValidBg)).toHaveLength(1)
    expect(botEventsOn(wsBrokenBg)).toHaveLength(0)
    hub.close()
  })
})
