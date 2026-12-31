import type { ChatSummary, DeviceSummary, UiRequestFrame } from '@starhive/protocol'
import { describe, expect, it, vi } from 'vitest'
import type { WebSocket } from 'ws'

import type { PeerRouter, WebLogger } from '../types.js'
import { dispatchUiRequest, type UiDispatchContext } from './dispatch.js'
import type { UiSubscriptionManager } from './subscriptions.js'
import type { UiTerminalManager } from './terminals.js'
import type { UiConnection } from './types.js'

const silentLogger: WebLogger = {
  info() {},
  warn() {},
  error() {},
}

function makeDevice(deviceId = 'dev-1'): DeviceSummary {
  return {
    deviceId,
    hostname: deviceId,
    status: 'online',
    os: 'linux',
    arch: 'x64',
    version: '0.24.0',
    lastSeenAt: null,
    caps: ['fs', 'git', 'chat'],
    tools: { codex: true, agy: true },
  }
}

function makeChatSummary(chatId = 'chat-1'): ChatSummary {
  const now = '2026-01-01T00:00:00.000Z'
  return {
    chatId,
    engine: 'codex',
    cwd: '/repo',
    title: 'Test',
    mode: 'auto',
    turnState: 'idle',
    createdAt: now,
    updatedAt: now,
    lastSeq: 1,
    pendingApprovals: 0,
  }
}

function makeConn(features: readonly string[] = ['chat.v2', 'chat.v3', 'tasks.v1']): UiConnection {
  return {
    ws: {} as WebSocket,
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

function makeContext(overrides: {
  router?: Partial<PeerRouter>
  subscriptions?: Partial<UiSubscriptionManager>
  forwardOp?: UiDispatchContext['forwardOp']
} = {}): UiDispatchContext {
  const device = makeDevice()
  const router: PeerRouter = {
    selfDeviceId: 'dev-1',
    isOnline: () => true,
    hasCap: () => true,
    hasFeature: () => true,
    hasEnginesV2: () => true,
    currentGen: () => 1,
    getSummary: () => device,
    listSummaries: () => [device],
    getLinkMode: () => 'local',
    request: vi.fn(async () => ({}) as never),
    startExec: vi.fn(async () => undefined),
    hasActiveExec: () => false,
    sendTerminalFrame: () => true,
    listProjects: async () => [],
    addProject: async (deviceId, path) => ({ deviceId, path, addedAt: new Date().toISOString() }),
    deleteProject: async () => undefined,
    ...overrides.router,
  }
  const subscriptions = {
    openWatch: vi.fn(async () => 'w-1'),
    releaseWatch: vi.fn(),
    findWatch: vi.fn(() => undefined),
    subscribeChat: vi.fn(async () => ({
      subscriptionId: 'sub-1',
      summary: makeChatSummary(),
      replayTo: 3,
    })),
    unsubscribeChat: vi.fn(),
    subscribeBot: vi.fn(),
    unsubscribeBot: vi.fn(),
    releaseBotLocal: vi.fn(),
    ...overrides.subscriptions,
  } as unknown as UiSubscriptionManager
  const terminals = {
    openTerminal: vi.fn(async () => 7),
    requireOwnedChannel: vi.fn(),
    closeChannel: vi.fn(),
  } as unknown as UiTerminalManager

  return {
    router,
    listUpdates: () => [],
    logger: silentLogger,
    terminals,
    subscriptions,
    updateSubscription: vi.fn(),
    visibleDevices: () => [device],
    chatsChanged: vi.fn(),
    forwardOp: overrides.forwardOp ?? vi.fn(async () => ({})),
  }
}

describe('dispatchUiRequest type-narrowed routing', () => {
  it('routes fs.watch / fs.unwatch / chat.subscribe / chat.unsubscribe with exact narrowed bodies', async () => {
    const ctx = makeContext()
    const conn = makeConn()

    const watchFrame: UiRequestFrame<'fs.watch'> = {
      t: 'req',
      id: 1,
      op: 'fs.watch',
      body: { deviceId: 'dev-1', path: '/repo/a.ts' },
    }
    await expect(dispatchUiRequest(ctx, conn, watchFrame)).resolves.toEqual({ watchId: 'w-1' })
    expect(ctx.subscriptions.openWatch).toHaveBeenCalledWith(conn, 'dev-1', '/repo/a.ts')

    const unwatchFrame: UiRequestFrame<'fs.unwatch'> = {
      t: 'req',
      id: 2,
      op: 'fs.unwatch',
      body: { deviceId: 'dev-1', watchId: 'w-1' },
    }
    await expect(dispatchUiRequest(ctx, conn, unwatchFrame)).resolves.toEqual({})
    expect(ctx.subscriptions.releaseWatch).toHaveBeenCalledWith(conn, 'dev-1\u0000w-1', true)

    const subFrame: UiRequestFrame<'chat.subscribe'> = {
      t: 'req',
      id: 3,
      op: 'chat.subscribe',
      body: { deviceId: 'dev-1', chatId: 'chat-1', fromSeq: 2 },
    }
    const subRes = await dispatchUiRequest(ctx, conn, subFrame)
    expect(subRes).toMatchObject({ subscriptionId: 'sub-1', replayTo: 3 })
    expect(ctx.subscriptions.subscribeChat).toHaveBeenCalledWith(conn, 'dev-1', 'chat-1', 2)

    const unsubFrame: UiRequestFrame<'chat.unsubscribe'> = {
      t: 'req',
      id: 4,
      op: 'chat.unsubscribe',
      body: { deviceId: 'dev-1', chatId: 'chat-1' },
    }
    await expect(dispatchUiRequest(ctx, conn, unsubFrame)).resolves.toEqual({})
    expect(ctx.subscriptions.unsubscribeChat).toHaveBeenCalledWith(conn, 'dev-1', 'chat-1')
  })

  it('returns typed ResumeResponse without casts and forwards stripped deviceId body', async () => {
    const forwardOp = vi.fn(async () => ({ branch: 'main', ahead: 0, behind: 0, changes: [] }))
    const ctx = makeContext({ forwardOp })
    const conn = makeConn()

    const resumeFrame: UiRequestFrame<'resume'> = {
      t: 'req',
      id: 5,
      op: 'resume',
      body: {
        watches: [{ deviceId: 'dev-1', path: '/repo/a.ts' }],
        chats: [{ deviceId: 'dev-1', chatId: 'chat-1', fromSeq: 0 }],
      },
    }
    const resumed = await dispatchUiRequest(ctx, conn, resumeFrame)
    expect(resumed).toMatchObject({
      watches: [{ deviceId: 'dev-1', path: '/repo/a.ts', watchId: 'w-1' }],
      chats: [{ deviceId: 'dev-1', chatId: 'chat-1', subscriptionId: 'sub-1', replayTo: 3 }],
    })

    const gitFrame: UiRequestFrame<'git.status'> = {
      t: 'req',
      id: 6,
      op: 'git.status',
      body: { deviceId: 'dev-1', root: '/repo' },
    }
    await dispatchUiRequest(ctx, conn, gitFrame)
    expect(forwardOp).toHaveBeenCalledWith(conn, 'dev-1', 'git.status', { root: '/repo' })
  })

  it('enforces image/generic attachment feature gates on narrowed chat.send v3 and task.create frames', async () => {
    const ctx = makeContext({
      router: {
        hasFeature: (_id, feature) => feature !== 'chat.images.v1' && feature !== 'chat.attachments.v1',
      },
    })
    const conn = makeConn(['chat.v2', 'chat.v3', 'tasks.v1'])

    const sendV3Image: UiRequestFrame<'chat.send'> = {
      t: 'req',
      id: 7,
      op: 'chat.send',
      body: {
        deviceId: 'dev-1',
        chatId: 'chat-1',
        clientMessageId: 'msg-1',
        input: {
          kind: 'prompt',
          text: 'look',
          attachments: [{ kind: 'image', path: '/tmp/a.png', mimeType: 'image/png', sizeBytes: 10 }],
        },
      },
    }
    await expect(dispatchUiRequest(ctx, conn, sendV3Image)).rejects.toMatchObject({
      code: 'UNSUPPORTED_BY_DEVICE',
    })

    const taskFileAttachment: UiRequestFrame<'task.create'> = {
      t: 'req',
      id: 8,
      op: 'task.create',
      body: {
        deviceId: 'dev-1',
        opId: 'op-1',
        projectPath: '/repo',
        engine: 'codex',
        baseRef: 'main',
        initialInput: {
          clientMessageId: 'msg-2',
          text: 'check',
          attachments: [{ kind: 'attachment', path: '/tmp/doc.pdf', mimeType: 'application/pdf', sizeBytes: 10 }],
        },
      },
    }
    await expect(dispatchUiRequest(ctx, conn, taskFileAttachment)).rejects.toMatchObject({
      code: 'UNSUPPORTED_BY_DEVICE',
    })
  })
})
