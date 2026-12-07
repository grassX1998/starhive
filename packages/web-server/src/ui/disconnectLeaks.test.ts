import { describe, expect, it, vi } from 'vitest'

import { UiSubscriptionManager } from './subscriptions.js'
import { UiTerminalManager } from './terminals.js'
import type { UiConnection } from './types.js'

const silentLogger = {
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
  debug: () => undefined,
}

function createDeferred<T>() {
  let resolve!: (val: T) => void
  let reject!: (err: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

function makeConn(): UiConnection {
  return {
    id: 'conn-1',
    ws: { readyState: 1, bufferedAmount: 0, send: vi.fn() } as unknown as UiConnection['ws'],
    principal: { role: 'root', username: 'admin' },
    features: new Set(['chat.v2', 'engines.v2']),
    deviceIds: null,
    channels: new Set(),
    watches: new Map(),
    chats: new Set(),
    chatSubscriptionIds: new Map(),
    hostAgents: new Set(),
    closed: false,
  } as unknown as UiConnection
}

describe('Web-Server UI 断线在途 RPC 补偿清理（Batch 5 P1-27）', () => {
  it('openWatch / subscribeChat 期间客户端断线时，不泄漏死连接并发送 fs.unwatch / chat.unsubscribe 补偿', async () => {
    const watchDeferred = createDeferred<{ watchId: string }>()
    const chatDeferred = createDeferred<{
      subscriptionId: string
      replayTo: number
      summary: { chatId: string; engine: 'claude'; cwd: string; turnState: 'idle'; updatedAt: string }
    }>()
    const requests: Array<{ deviceId: string; op: string; body: unknown }> = []

    const router = {
      isOnline: () => true,
      request: vi.fn((deviceId: string, op: string, body: unknown) => {
        requests.push({ deviceId, op, body })
        if (op === 'fs.watch') return watchDeferred.promise
        if (op === 'chat.subscribe') return chatDeferred.promise
        return Promise.resolve({})
      }),
    }

    const mgr = new UiSubscriptionManager({
      router: router as never,
      connections: new Set(),
      requireCapability: () => undefined,
      withClientProto: (_conn, _deviceId, _op, body) => body,
      sendEvent: vi.fn(),
    })

    const conn = makeConn()
    const watchPromise = mgr.openWatch(conn, 'dev-1', '/repo')
    const chatPromise = mgr.subscribeChat(conn, 'dev-1', 'chat-1', 0)

    // 在途断线
    conn.closed = true
    mgr.dropConnection(conn)

    watchDeferred.resolve({ watchId: 'w-99' })
    chatDeferred.resolve({
      subscriptionId: 'broker-sub-id',
      replayTo: 5,
      summary: {
        chatId: 'chat-1',
        engine: 'claude',
        cwd: '/repo',
        turnState: 'idle',
        updatedAt: new Date().toISOString(),
      },
    })

    await expect(watchPromise).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })
    await expect(chatPromise).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })

    expect(conn.watches.size).toBe(0)
    expect(conn.chats.size).toBe(0)
    expect(conn.chatSubscriptionIds.size).toBe(0)
    expect(requests.some(r => r.op === 'fs.unwatch' && (r.body as { watchId: string }).watchId === 'w-99')).toBe(true)
    expect(requests.filter(r => r.op === 'chat.unsubscribe').length).toBeGreaterThanOrEqual(1)
  })

  it('openTerminal 期间客户端断线时，不保留死通道并发送 term.close 补偿', async () => {
    const openDeferred = createDeferred<Record<string, never>>()
    const requests: Array<{ deviceId: string; op: string; body: unknown }> = []

    const router = {
      isOnline: () => true,
      currentGen: () => 1,
      sendTerminalFrame: vi.fn(() => true),
      request: vi.fn((deviceId: string, op: string, body: unknown) => {
        requests.push({ deviceId, op, body })
        if (op === 'term.open') return openDeferred.promise
        return Promise.resolve({})
      }),
    }

    const mgr = new UiTerminalManager({
      router: router as never,
      logger: silentLogger,
      maxBufferedBytes: () => 1024 * 1024,
      sendEvent: vi.fn(),
    })

    const conn = makeConn()
    const openPromise = mgr.openTerminal(conn, 'dev-1', 'sh-1', 80, 24)
    conn.closed = true
    mgr.dropConnection(conn)

    openDeferred.resolve({})
    await expect(openPromise).rejects.toMatchObject({ code: 'BROKER_DISCONNECTED' })
    expect(conn.channels.size).toBe(0)
    expect(mgr.hasChannel(1)).toBe(false)
    expect(requests.filter(r => r.op === 'term.close').length).toBeGreaterThanOrEqual(1)
  })
})
