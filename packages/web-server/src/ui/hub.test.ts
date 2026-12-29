import { EventEmitter } from 'node:events'

import { MAX_WS_PAYLOAD_BYTES, type DeviceSummary } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'

import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from './hub.js'

class FakeWebSocket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent: unknown[] = []
  pingCount = 0
  closed = false

  send(data: string | Buffer | Uint8Array): void {
    if (typeof data === 'string') {
      this.sent.push(JSON.parse(data))
    } else {
      this.sent.push(data)
    }
  }

  ping(): void {
    this.pingCount += 1
  }

  close(): void {
    this.closed = true
    this.readyState = 3
    this.emit('close')
  }

  terminate(): void {
    this.close()
  }
}

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeRouter(overrides: Partial<PeerRouter> = {}): PeerRouter {
  const summary: DeviceSummary = {
    deviceId: 'dev-1',
    hostname: 'dev-1',
    status: 'online',
    os: 'linux',
    arch: 'x64',
    version: '0.24.0',
    lastSeenAt: null,
    caps: ['fs', 'git', 'chat'],
    tools: { codex: true, opencode: true, agy: true },
  }
  return {
    selfDeviceId: 'dev-1',
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => false,
    hasEnginesV2: () => false,
    currentGen: () => 1,
    getSummary: () => summary,
    listSummaries: () => [summary],
    getLinkMode: () => 'local',
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
    ...overrides,
  }
}

describe('MeshUiHub protocol feature gates & events', () => {
  it('enforces broker feature gates for tasks.v1, scm.v1, engines.v2, and chat.images.v1', async () => {
    const router = makeRouter({
      hasFeature: (_id, feature) => feature === 'chat.v3',
      hasEnginesV2: () => false,
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, [
      'chat.v2',
      'chat.v3',
      'tasks.v1',
      'scm.v1',
      'engines.v1',
      'engines.v2',
      'chat.images.v1',
    ])

    // 1. chat.create with system engine (agy) rejected when broker lacks engines.v2
    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'r1',
        op: 'chat.create',
        body: { deviceId: 'dev-1', cwd: '/tmp', engine: 'agy' },
      }),
      false,
    )
    // 2. chat.send with image attachment rejected when broker lacks chat.images.v1
    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'r2',
        op: 'chat.send',
        body: {
          deviceId: 'dev-1',
          chatId: 'chat12345678',
          text: 'hi',
          attachments: [{ kind: 'image', path: '/tmp/a.png', mimeType: 'image/png' }],
        },
      }),
      false,
    )
    await new Promise(resolve => setTimeout(resolve, 10))

    const r1 = ws.sent.find(m => (m as { id?: string }).id === 'r1') as {
      ok: boolean
      error?: { code: string }
    }
    const r2 = ws.sent.find(m => (m as { id?: string }).id === 'r2') as {
      ok: boolean
      error?: { code: string }
    }
    expect(r1?.ok).toBe(false)
    expect(r1?.error?.code).toBe('UNSUPPORTED_BY_DEVICE')
    expect(r2?.ok).toBe(false)
    expect(r2?.error?.code).toBe('UNSUPPORTED_BY_DEVICE')
    expect(router.request).not.toHaveBeenCalled()
    hub.close()
  })

  it('broadcasts agentConfig.changed only to clients negotiating agentConfig.v1', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsNew = new FakeWebSocket()
    const wsOld = new FakeWebSocket()
    hub.attach(wsNew as unknown as WebSocket, ['agentConfig.v1'])
    hub.attach(wsOld as unknown as WebSocket, [])

    hub.agentConfigChanged(7)

    expect(wsNew.sent).toEqual([{ t: 'evt', op: 'agentConfig.changed', body: { rev: 7 } }])
    expect(wsOld.sent).toEqual([])
    hub.close()
  })

  it('rejects retired hostAgent.* RPCs with PROTOCOL_UNSUPPORTED while allowing hostAgent.memory.* device diagnostics', async () => {
    const router = makeRouter({
      request: vi.fn(async (_deviceId: string, op: string) => {
        if (op === 'hostAgent.memory.inspect') {
          return { scopes: [] } as never
        }
        return {} as never
      }) as PeerRouter['request'],
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'bot.v1'])

    const retiredReqs = [
      { id: 'retired-send', op: 'hostAgent.send', body: { deviceId: 'dev-1', scope: { kind: 'device' }, text: 'hi' } },
      { id: 'retired-trg-list', op: 'hostAgent.triggers.list', body: { deviceId: 'dev-1' } },
      { id: 'retired-trg-cancel', op: 'hostAgent.triggers.cancel', body: { deviceId: 'dev-1', triggerId: 'trg-1' } },
    ]
    for (const req of retiredReqs) {
      ws.emit('message', JSON.stringify({ t: 'req', ...req }), false)
    }
    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'mem-1',
        op: 'hostAgent.memory.inspect',
        body: { deviceId: 'dev-1' },
      }),
      false,
    )
    await new Promise(resolve => setTimeout(resolve, 10))

    for (const req of retiredReqs) {
      const res = ws.sent.find(m => (m as { id?: string }).id === req.id) as {
        ok: boolean
        error?: { code: string; message: string }
      }
      expect(res?.ok).toBe(false)
      expect(res?.error?.code).toBe('PROTOCOL_UNSUPPORTED')
      expect(res?.error?.message).toContain('bot.rpc')
    }
    const mem = ws.sent.find(m => (m as { id?: string }).id === 'mem-1') as {
      ok: boolean
    }
    expect(mem?.ok).toBe(true)
    expect(router.request).toHaveBeenCalledTimes(1)
    hub.close()
  })

  it('routes early chat.event replay frames arriving before chat.subscribe RPC resolves', async () => {
    let hubRef: MeshUiHub | null = null
    const router = makeRouter({
      request: vi.fn(async (_deviceId: string, op: string, body: Record<string, unknown>) => {
        if (op === 'chat.subscribe') {
          const subId = body.subscriptionId as string
          // 模拟高速/本地节点在 RPC 返回前先派发定向回放帧：预登记必须确保不丢帧。
          hubRef?.chatEvent('dev-1', {
            chatId: body.chatId as string,
            seq: 1,
            subscriptionId: subId,
            event: { type: 'text_delta', text: 'early-replay-frame' },
          })
          return {
            subscriptionId: subId,
            replayTo: 1,
            summary: {
              chatId: body.chatId,
              engine: 'agy',
              cwd: '/repo',
              mode: 'bypassPermissions',
              turnState: 'idle',
              pendingApprovals: 0,
              createdAt: '2026-12-04T06:00:00.000Z',
              updatedAt: '2026-12-04T06:00:00.000Z',
              lastSeq: 1,
            },
          } as never
        }
        return {} as never
      }) as PeerRouter['request'],
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    hubRef = hub
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['chat.v2', 'chat.v3'])

    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'sub-early-1',
        op: 'chat.subscribe',
        body: { deviceId: 'dev-1', chatId: 'chatearly001', fromSeq: 0 },
      }),
      false,
    )
    await new Promise(resolve => setTimeout(resolve, 20))

    const replayEvt = ws.sent.find(
      m => (m as { t?: string; op?: string }).t === 'evt' && (m as { op?: string }).op === 'chat.event',
    ) as { body: { seq: number; event: { text: string } } } | undefined
    expect(replayEvt).toBeDefined()
    expect(replayEvt?.body.seq).toBe(1)
    expect(replayEvt?.body.event.text).toBe('early-replay-frame')
    hub.close()
  })

  it('P3-1: rejects chat.v3 ops with UNSUPPORTED_BY_DEVICE when target broker lacks chat.v3', async () => {
    const requestMock = vi.fn(async () => ({}) as never)
    const router = makeRouter({
      isOnline: () => true,
      hasFeature: (_id, feature) => feature === 'chat.v2',
      request: requestMock,
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['chat.v2', 'chat.v3'])

    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          t: 'req',
          id: 'req-v3-1',
          op: 'chat.catalog',
          body: { deviceId: 'dev-1', chatId: 'aaaaaaaaaaaa' },
        }),
      ),
    )
    await new Promise(resolve => setImmediate(resolve))

    expect(requestMock).not.toHaveBeenCalled()
    expect(ws.sent).toContainEqual({
      t: 'res',
      id: 'req-v3-1',
      ok: false,
      error: {
        code: 'UNSUPPORTED_BY_DEVICE',
        message: 'device dev-1 does not support chat.v3 (broker too old)',
      },
    })

    // chat.list with includeArchived also requires target broker chat.v3
    ws.emit(
      'message',
      Buffer.from(
        JSON.stringify({
          t: 'req',
          id: 'req-v3-2',
          op: 'chat.list',
          body: { deviceId: 'dev-1', includeArchived: true },
        }),
      ),
    )
    await new Promise(resolve => setImmediate(resolve))

    expect(requestMock).not.toHaveBeenCalled()
    expect(ws.sent).toContainEqual({
      t: 'res',
      id: 'req-v3-2',
      ok: false,
      error: {
        code: 'UNSUPPORTED_BY_DEVICE',
        message: 'device dev-1 does not support chat.v3 (broker too old)',
      },
    })
    hub.close()
  })

  it('fails closed on UI WS write ops and terminal binary input when workspaceInfo is undefined', async () => {
    const requestMock = vi.fn(async () => ({}) as never)
    const sendTerminalMock = vi.fn(() => true)
    const router = makeRouter({
      isOnline: () => true,
      request: requestMock,
      sendTerminalFrame: sendTerminalMock,
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['chat.v2'], {
      principal: { kind: 'local-admin', id: 'local-admin', role: 'admin', authMethod: 'token' },
      getWorkspaceInfo: () => undefined,
      requireWorkspaceWrite: true,
    })

    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'req-term-1',
        op: 'term.open',
        body: { deviceId: 'dev-1', session: 'main', cols: 80, rows: 24 },
      }),
      false,
    )
    await new Promise(resolve => setImmediate(resolve))
    expect(requestMock).not.toHaveBeenCalled()
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        t: 'res',
        id: 'req-term-1',
        ok: false,
        error: expect.objectContaining({ code: 'UNAUTHORIZED' }),
      }),
    )

    ws.emit('message', Buffer.from([0, 0, 0, 1, 0x61]), true)
    expect(sendTerminalMock).not.toHaveBeenCalled()
    hub.close()
  })

  it('blocks oversized UI WS response (> MAX_WS_PAYLOAD_BYTES) with BAD_REQUEST without closing socket', async () => {
    const warnings: string[] = []
    const router = makeRouter({
      isOnline: () => true,
      request: vi.fn(async () => ({
        entries: [{ name: 'x'.repeat(MAX_WS_PAYLOAD_BYTES + 64 * 1024), type: 'file', size: 1, mtimeMs: 1 }],
      }) as never),
    })
    const hub = new MeshUiHub({
      router,
      logger: { info() {}, warn: msg => warnings.push(msg), error() {} },
      pingIntervalMs: 0,
    })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['chat.v2'])

    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'req-oversize',
        op: 'fs.list',
        body: { deviceId: 'dev-1', path: '/tmp' },
      }),
      false,
    )
    await new Promise(resolve => setImmediate(resolve))
    expect(ws.closed).toBe(false)
    expect(warnings.some(m => m.includes('blocked oversized ui ws response'))).toBe(true)
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        t: 'res',
        id: 'req-oversize',
        ok: false,
        error: expect.objectContaining({ code: 'BAD_REQUEST' }),
      }),
    )
    hub.close()
  })

  it('rejects chat.subscribe with PROTOCOL_UNSUPPORTED when chat.v2 is not negotiated', async () => {
    const requestMock = vi.fn(async () => ({}) as never)
    const router = makeRouter({ request: requestMock })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, [])

    ws.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'r-sub',
        op: 'chat.subscribe',
        body: { deviceId: 'dev-1', chatId: 'chat12345678', fromSeq: 0 },
      }),
      false,
    )
    await new Promise(resolve => setImmediate(resolve))

    expect(requestMock).not.toHaveBeenCalled()
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        t: 'res',
        id: 'r-sub',
        ok: false,
        error: expect.objectContaining({ code: 'PROTOCOL_UNSUPPORTED' }),
      }),
    )
    hub.close()
  })

  it('uses 25s heartbeat for foreground clients and 180s heartbeat for mode=bg clients', () => {
    vi.useFakeTimers()
    try {
      const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger })
      const wsFg = new FakeWebSocket()
      const wsBg = new FakeWebSocket()
      hub.attach(wsFg as unknown as WebSocket, ['bot.v1'])
      hub.attach(wsBg as unknown as WebSocket, ['bot.v1'], { mode: 'bg' })

      // At 25s: foreground gets pinged; background is untouched
      vi.advanceTimersByTime(25_000)
      expect(wsFg.pingCount).toBe(1)
      expect(wsBg.pingCount).toBe(0)
      expect(wsFg.closed).toBe(false)
      expect(wsBg.closed).toBe(false)

      // Foreground replies with pong; background stays untouched through 55s
      wsFg.emit('pong')
      vi.advanceTimersByTime(30_000)
      expect(wsFg.pingCount).toBe(2) // pinged at 50s
      expect(wsBg.pingCount).toBe(0)
      expect(wsBg.closed).toBe(false)

      // At 60s: background receives its first ping (5s later)
      vi.advanceTimersByTime(5_000)
      expect(wsBg.pingCount).toBe(1)
      expect(wsBg.closed).toBe(false)

      // At 75s: foreground terminated without pong
      vi.advanceTimersByTime(15_000)
      expect(wsFg.closed).toBe(true)

      // Background replies with pong -> survives next 60s cycle and gets ping #2 at 120s
      wsBg.emit('pong')
      vi.advanceTimersByTime(45_000)
      expect(wsBg.pingCount).toBe(2)
      expect(wsBg.closed).toBe(false)

      // Without pong -> background connection terminated at 180s
      vi.advanceTimersByTime(60_000)
      expect(wsBg.closed).toBe(true)

      hub.close()
    } finally {
      vi.useRealTimers()
    }
  })

  it('replies UNSUPPORTED_BY_DEVICE to unknown req op without closing ws and ignores unknown evt op', async () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const ws = new FakeWebSocket()
    hub.attach(ws as unknown as WebSocket, ['bot.v1'])

    // 1. Unknown req op -> UNSUPPORTED_BY_DEVICE, ws stays open
    ws.emit(
      'message',
      JSON.stringify({ t: 'req', id: 'future-1', op: 'future.feature.ping', body: { foo: 1 } }),
      false,
    )
    // 2. Unknown evt op -> ignored without closing ws
    ws.emit(
      'message',
      JSON.stringify({ t: 'evt', op: 'future.client.signal', body: { bar: 2 } }),
      false,
    )
    // 3. Subsequent known req on the same ws still succeeds
    ws.emit(
      'message',
      JSON.stringify({ t: 'req', id: 'known-1', op: 'devices.subscribe', body: {} }),
      false,
    )
    await new Promise(resolve => setImmediate(resolve))

    expect(ws.closed).toBe(false)
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        t: 'res',
        id: 'future-1',
        ok: false,
        error: expect.objectContaining({ code: 'UNSUPPORTED_BY_DEVICE' }),
      }),
    )
    expect(ws.sent).toContainEqual(
      expect.objectContaining({
        t: 'res',
        id: 'known-1',
        ok: true,
      }),
    )

    // 4. Truly malformed JSON still closes with 1002
    ws.emit('message', '{not-json', false)
    expect(ws.closed).toBe(true)
    hub.close()
  })

  it('delivers chats.changed to mode=bg clients only when chat.v2 feature is negotiated', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsBotOnly = new FakeWebSocket()
    const wsBotAndChat = new FakeWebSocket()
    hub.attach(wsBotOnly as unknown as WebSocket, ['bot.v1'], { mode: 'bg' })
    hub.attach(wsBotAndChat as unknown as WebSocket, ['bot.v1', 'chat.v2'], { mode: 'bg' })

    hub.chatsChanged('dev-1')

    expect(wsBotOnly.sent).not.toContainEqual(
      expect.objectContaining({ t: 'evt', op: 'chats.changed' }),
    )
    expect(wsBotAndChat.sent).toContainEqual(
      expect.objectContaining({ t: 'evt', op: 'chats.changed', body: { deviceId: 'dev-1' } }),
    )
    hub.close()
  })
})
