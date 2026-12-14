import { EventEmitter } from 'node:events'

import type { DeviceSummary } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'

import type { PeerRouter, WebLogger } from '../types.js'
import { MeshUiHub } from './hub.js'

class FakeWebSocket extends EventEmitter {
  readyState = 1
  bufferedAmount = 0
  sent: unknown[] = []
  closed = false

  send(data: string | Buffer | Uint8Array): void {
    if (typeof data === 'string') {
      this.sent.push(JSON.parse(data))
    } else {
      this.sent.push(data)
    }
  }

  ping(): void {}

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
    tools: { codex: true, claude: true, opencode: true, agy: true },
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

  it('broadcasts hostAgent.event only to clients negotiating hostAgent.v1 + tasks.v1', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsNew = new FakeWebSocket()
    const wsOld = new FakeWebSocket()
    hub.attach(wsNew as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1'])
    hub.attach(wsOld as unknown as WebSocket, ['chat.v3', 'tasks.v1'])

    hub.hostAgentEvent('dev-1', {
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: { type: 'text_delta', delta: 'hello' },
    })

    expect(wsNew.sent).toHaveLength(1)
    expect(wsOld.sent).toHaveLength(0)
    hub.close()
  })

  it('sends hostAgent queue events only to clients negotiating hostAgent.queue.v1', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsNew = new FakeWebSocket()
    const wsOld = new FakeWebSocket()
    hub.attach(wsNew as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.queue.v1'])
    hub.attach(wsOld as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1'])

    hub.hostAgentEvent('dev-1', {
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: { type: 'queue', items: [] },
    })

    expect(wsNew.sent).toHaveLength(1)
    expect(wsOld.sent).toHaveLength(0)
    hub.close()
  })

  it('filters hostAgent.event turn_retrying for UI clients lacking hostAgent.retry.v1', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsNew = new FakeWebSocket()
    const wsOld = new FakeWebSocket()
    hub.attach(wsNew as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.retry.v1'])
    hub.attach(wsOld as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1'])

    hub.hostAgentEvent('dev-1', {
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: {
        type: 'turn_retrying',
        attempt: 1,
        maxRetries: 2,
        delayMs: 1000,
        message: 'HTTP 503',
        discardChars: 0,
      },
    })

    expect(wsNew.sent).toHaveLength(1)
    expect(wsOld.sent).toHaveLength(0)
    hub.close()
  })

  it('rejects hostAgent queue requests from UI or devices lacking hostAgent.queue.v1', async () => {
    const router = makeRouter({
      hasFeature: (_id, feature) =>
        feature === 'chat.v3' || feature === 'tasks.v1' || feature === 'hostAgent.v1',
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const legacyWs = new FakeWebSocket()
    const modernWs = new FakeWebSocket()
    hub.attach(legacyWs as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1'])
    hub.attach(modernWs as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.queue.v1'])

    legacyWs.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'q1',
        op: 'hostAgent.send',
        body: { deviceId: 'dev-1', scope: { kind: 'device' }, text: 'hi', delivery: 'queue' },
      }),
      false,
    )
    modernWs.emit(
      'message',
      JSON.stringify({
        t: 'req',
        id: 'q2',
        op: 'hostAgent.queueEdit',
        body: { deviceId: 'dev-1', scope: { kind: 'device' }, clientMessageId: 'c', version: 1, op: 'cancel' },
      }),
      false,
    )
    await new Promise(resolve => setTimeout(resolve, 10))

    const q1 = legacyWs.sent.find(m => (m as { id?: string }).id === 'q1') as {
      ok: boolean
      error?: { code: string }
    }
    const q2 = modernWs.sent.find(m => (m as { id?: string }).id === 'q2') as {
      ok: boolean
      error?: { code: string }
    }
    expect(q1?.error?.code).toBe('PROTOCOL_UNSUPPORTED')
    expect(q2?.error?.code).toBe('UNSUPPORTED_BY_DEVICE')
    expect(router.request).not.toHaveBeenCalled()
    hub.close()
  })

  it('strips hostAgent.v2 task digest fields for hostAgent.v1-only UI clients while preserving them for v2 clients', () => {
    const hub = new MeshUiHub({ router: makeRouter(), logger: silentLogger, pingIntervalMs: 0 })
    const wsProjectVcs = new FakeWebSocket()
    const wsV2 = new FakeWebSocket()
    const wsV1 = new FakeWebSocket()
    hub.attach(wsProjectVcs as unknown as WebSocket, [
      'chat.v3',
      'tasks.v1',
      'hostAgent.v1',
      'hostAgent.v2',
      'hostAgent.projectVcs.v1',
    ])
    hub.attach(wsV2 as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2'])
    hub.attach(wsV1 as unknown as WebSocket, ['chat.v3', 'tasks.v1', 'hostAgent.v1'])

    hub.hostAgentEvent('dev-1', {
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: {
        type: 'state_board',
        board: {
          generatedAt: '2026-12-04T06:00:00.000Z',
          scope: { kind: 'device' },
          activeTasks: [
            {
              chatId: 't-1',
              title: 'Subagent & AutoMerge Task',
              engine: 'claude',
              projectPath: '/workspace/demo',
              turnState: 'idle',
              runningSubagents: 2,
              runningBgTasks: 1,
              prNumber: 12,
              prState: 'open',
              prDraft: false,
              ciState: 'running',
              deliveryPhase: 'watching',
              autoMerge: true,
              updatedAt: '2026-12-04T06:00:00.000Z',
            },
          ],
          pendingDecisions: [],
          pendingProposalsCount: 0,
          enabledCronsCount: 0,
          projectOverviews: [
            {
              projectPath: '/workspace/demo',
              hostId: 'project:/workspace/demo',
              activeTasks: 1,
              blockedDecisions: 0,
              pendingProposals: 0,
              enabledCrons: 0,
              vcsKind: 'git-remote',
              remoteProvider: 'github',
              remoteRepo: 'org/demo',
              scmBound: true,
            },
          ],
        },
      },
    })

    const sentProjectVcs = wsProjectVcs.sent[0] as {
      body: {
        event: {
          board: {
            activeTasks: Record<string, unknown>[]
            projectOverviews: Record<string, unknown>[]
          }
        }
      }
    }
    const sentV2 = wsV2.sent[0] as {
      body: {
        event: {
          board: {
            activeTasks: Record<string, unknown>[]
            projectOverviews: Record<string, unknown>[]
          }
        }
      }
    }
    const sentV1 = wsV1.sent[0] as {
      body: {
        event: {
          board: {
            activeTasks: Record<string, unknown>[]
            projectOverviews: Record<string, unknown>[]
          }
        }
      }
    }
    expect(sentProjectVcs.body.event.board.projectOverviews[0]).toMatchObject({
      vcsKind: 'git-remote',
      remoteProvider: 'github',
      remoteRepo: 'org/demo',
      scmBound: true,
    })
    expect('vcsKind' in sentV2.body.event.board.projectOverviews[0]!).toBe(false)
    expect('scmBound' in sentV2.body.event.board.projectOverviews[0]!).toBe(false)
    expect('vcsKind' in sentV1.body.event.board.projectOverviews[0]!).toBe(false)
    expect(sentV2.body.event.board.activeTasks[0]).toMatchObject({
      runningSubagents: 2,
      runningBgTasks: 1,
      prDraft: false,
      autoMerge: true,
    })
    expect('runningSubagents' in sentV1.body.event.board.activeTasks[0]!).toBe(false)
    expect('runningBgTasks' in sentV1.body.event.board.activeTasks[0]!).toBe(false)
    expect('prDraft' in sentV1.body.event.board.activeTasks[0]!).toBe(false)
    expect('autoMerge' in sentV1.body.event.board.activeTasks[0]!).toBe(false)
    expect(sentV1.body.event.board.activeTasks[0]).toMatchObject({
      chatId: 't-1',
      prNumber: 12,
      deliveryPhase: 'watching',
    })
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
              engine: 'claude',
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

  it('strips hostAgent.remote.v1 fields in hostAgent RPC responses and events for UI clients lacking hostAgent.remote.v1', async () => {
    const board = {
      generatedAt: '2026-12-11T00:00:00.000Z',
      scope: { kind: 'device' as const },
      clusterDevices: [
        {
          deviceId: 'dev-remote',
          hostname: 'remote-box',
          isSelf: false,
          online: true,
          role: 'trusted' as const,
          supportsRemoteHost: true,
          canDispatch: true,
          managedProjectsCount: 1,
          activeTasksCount: 1,
          blockedDecisionsCount: 1,
        },
      ],
      activeTasks: [
        {
          chatId: 't-remote',
          title: 'Remote Task',
          engine: 'claude' as const,
          projectPath: '/workspace/remote',
          turnState: 'idle',
          updatedAt: '2026-12-11T00:00:00.000Z',
          deviceId: 'dev-remote',
          deviceHostname: 'remote-box',
          isRemote: true,
          orchestrator: {
            deviceId: 'dev-1',
            hostId: 'device:self',
            hostname: 'dev-1',
            boundAt: '2026-12-11T00:00:00.000Z',
          },
        },
      ],
      pendingDecisions: [
        {
          chatId: 't-remote',
          taskTitle: 'Remote Task',
          projectPath: '/workspace/remote',
          kind: 'approval' as const,
          requestId: 'req-approve-1',
          summary: 'approve',
          deviceId: 'dev-remote',
          deviceHostname: 'remote-box',
          isRemote: true,
          createdAt: '2026-12-11T00:00:00.000Z',
        },
      ],
      pendingProposalsCount: 0,
      enabledCronsCount: 0,
    }
    const router = makeRouter({
      hasFeature: (_id, feature) =>
        feature === 'chat.v3' ||
        feature === 'tasks.v1' ||
        feature === 'hostAgent.v1' ||
        feature === 'hostAgent.v2' ||
        feature === 'hostAgent.remote.v1',
      request: vi.fn(async (_deviceId: string, op: string) => {
        if (op === 'hostAgent.get' || op === 'hostAgent.subscribe') {
          return { board, memory: '' } as never
        }
        return {} as never
      }) as PeerRouter['request'],
    })
    const hub = new MeshUiHub({ router, logger: silentLogger, pingIntervalMs: 0 })
    const wsRemote = new FakeWebSocket()
    const wsLegacy = new FakeWebSocket()
    const baseFeatures = ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.v2']
    hub.attach(wsRemote as unknown as WebSocket, [...baseFeatures, 'hostAgent.remote.v1'])
    hub.attach(wsLegacy as unknown as WebSocket, baseFeatures)

    // 1) hostAgent.event 广播降级
    hub.hostAgentEvent('dev-1', {
      hostId: 'device:self',
      scope: { kind: 'device' },
      event: { type: 'state_board', board },
    })
    const evtRemote = wsRemote.sent[0] as {
      body: { event: { board: { clusterDevices?: unknown[]; activeTasks: Record<string, unknown>[]; pendingDecisions: Record<string, unknown>[] } } }
    }
    const evtLegacy = wsLegacy.sent[0] as {
      body: { event: { board: { clusterDevices?: unknown[]; activeTasks: Record<string, unknown>[]; pendingDecisions: Record<string, unknown>[] } } }
    }
    expect(evtRemote.body.event.board.clusterDevices).toHaveLength(1)
    expect(evtRemote.body.event.board.activeTasks[0]).toMatchObject({ deviceId: 'dev-remote' })
    expect('clusterDevices' in evtLegacy.body.event.board).toBe(false)
    expect('deviceId' in evtLegacy.body.event.board.activeTasks[0]!).toBe(false)
    expect('orchestrator' in evtLegacy.body.event.board.activeTasks[0]!).toBe(false)
    expect('deviceId' in evtLegacy.body.event.board.pendingDecisions[0]!).toBe(false)

    // 2) hostAgent.get 与 hostAgent.subscribe RPC 响应降级
    for (const [id, op] of [
      ['req-get', 'hostAgent.get'],
      ['req-sub', 'hostAgent.subscribe'],
    ] as const) {
      const payload = JSON.stringify({
        t: 'req',
        id,
        op,
        body: { deviceId: 'dev-1', scope: { kind: 'device' } },
      })
      wsRemote.emit('message', payload, false)
      wsLegacy.emit('message', payload, false)
    }
    await new Promise(resolve => setTimeout(resolve, 10))

    for (const id of ['req-get', 'req-sub']) {
      const resRemote = wsRemote.sent.find(m => (m as { id?: string }).id === id) as {
        ok: boolean
        body: { board: { clusterDevices?: unknown[]; activeTasks: Record<string, unknown>[] } }
      }
      const resLegacy = wsLegacy.sent.find(m => (m as { id?: string }).id === id) as {
        ok: boolean
        body: { board: { clusterDevices?: unknown[]; activeTasks: Record<string, unknown>[] } }
      }
      expect(resRemote?.ok).toBe(true)
      expect(resRemote.body.board.clusterDevices).toHaveLength(1)
      expect(resLegacy?.ok).toBe(true)
      expect('clusterDevices' in resLegacy.body.board).toBe(false)
      expect('deviceId' in resLegacy.body.board.activeTasks[0]!).toBe(false)
    }
    hub.close()
  })
})
