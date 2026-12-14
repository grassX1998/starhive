import { describe, expect, it, vi } from 'vitest'

import { silentLogger } from '../log.js'
import { DeviceRuntime } from '../mesh/peerSession.js'
import { buildBrokerRequestedFeatures } from './helloAndHeartbeat.js'
import { dispatchBrokerRequest, type BrokerDispatchContext } from './router.js'

const HOST_V1 = ['chat.v3', 'tasks.v1', 'hostAgent.v1']

function makeCtx(negotiated: string[]) {
  const dispatch = vi.fn(async (op: string) =>
    op === 'hostAgent.subscribe'
      ? { hostId: 'device:self', summary: {}, board: { activeTasks: [] }, entries: [], queue: [] }
      : { hostId: 'device:self', items: [] },
  )
  const ctx = { negotiated, hostAgent: { dispatch } } as unknown as BrokerDispatchContext
  return { ctx, dispatch }
}

describe('broker hostAgent.queue.v1 negotiation gates', () => {
  it('chat 能力下声明 hostAgent.queue.v1', () => {
    const features = buildBrokerRequestedFeatures({
      hasAgentConfig: false,
      hasEngines: false,
      hasChat: true,
      hasScm: false,
      hasUsage: false,
      hasRoot: false,
      hasWorkspace: false,
    })
    expect(features).toContain('hostAgent.queue.v1')
  })

  it('未协商 hostAgent.queue.v1 时拒绝带 delivery 的 send 与 queueEdit，且不下发到 dispatch', async () => {
    const { ctx, dispatch } = makeCtx(HOST_V1)
    await expect(
      dispatchBrokerRequest(
        {
          t: 'req',
          id: 'r1',
          op: 'hostAgent.send',
          body: { scope: { kind: 'device' }, text: 'hi', delivery: 'queue' },
        } as never,
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
    await expect(
      dispatchBrokerRequest(
        {
          t: 'req',
          id: 'r2',
          op: 'hostAgent.queueEdit',
          body: { scope: { kind: 'device' }, clientMessageId: 'c', version: 1, op: 'cancel' },
        } as never,
        ctx,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
    expect(dispatch).not.toHaveBeenCalled()
  })

  it('未协商时旧式 send（无 delivery）照常透传', async () => {
    const { ctx, dispatch } = makeCtx(HOST_V1)
    await dispatchBrokerRequest(
      { t: 'req', id: 'r3', op: 'hostAgent.send', body: { scope: { kind: 'device' }, text: 'hi' } } as never,
      ctx,
    )
    expect(dispatch).toHaveBeenCalledWith('hostAgent.send', expect.objectContaining({ text: 'hi' }))
  })

  it('subscribe 响应：未协商剥离 queue 字段，已协商保留', async () => {
    const body = { scope: { kind: 'device' } }
    const legacy = await dispatchBrokerRequest(
      { t: 'req', id: 'r4', op: 'hostAgent.subscribe', body } as never,
      makeCtx(HOST_V1).ctx,
    )
    expect(legacy).not.toHaveProperty('queue')

    const modern = await dispatchBrokerRequest(
      { t: 'req', id: 'r5', op: 'hostAgent.subscribe', body } as never,
      makeCtx([...HOST_V1, 'hostAgent.queue.v1']).ctx,
    )
    expect(modern).toHaveProperty('queue', [])
  })

  it('未协商 hostAgent.retry.v1 时拒绝 hostAgent.retry，且 fanoutHostAgentEvent 过滤 turn_retrying', async () => {
    const { ctx: legacyCtx, dispatch: legacyDispatch } = makeCtx(HOST_V1)
    await expect(
      dispatchBrokerRequest(
        { t: 'req', id: 'r6', op: 'hostAgent.retry', body: { scope: { kind: 'device' } } } as never,
        legacyCtx,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_BY_DEVICE' })
    expect(legacyDispatch).not.toHaveBeenCalled()

    const { ctx: modernCtx, dispatch: modernDispatch } = makeCtx([...HOST_V1, 'hostAgent.retry.v1'])
    await dispatchBrokerRequest(
      { t: 'req', id: 'r7', op: 'hostAgent.retry', body: { scope: { kind: 'device' } } } as never,
      modernCtx,
    )
    expect(modernDispatch).toHaveBeenCalledWith('hostAgent.retry', { scope: { kind: 'device' } })

    const runtime = new DeviceRuntime({
      deviceId: 'self',
      home: '/tmp',
      toolsEnv: {},
      logger: silentLogger,
      timeouts: {
        maxExecOutputBytes: 1024,
        execKillGraceMs: 100,
        execDefaultTimeoutMs: 1000,
        maxWsBufferedBytes: 1024,
        ptyBackpressurePollMs: 50,
      } as never,
      tmux: {} as never,
      git: {} as never,
      updater: {} as never,
      chat: null,
      scm: null,
      taskMonitor: null,
      engines: null,
      agentConfig: null,
      systemEngines: {} as never,
      projects: {} as never,
      localUsage: {} as never,
      chatSupported: false,
    } as never)
    const oldSent: unknown[] = []
    const newSent: unknown[] = []
    runtime.createSession({
      peerDeviceId: 'old-peer',
      isLocal: false,
      negotiated: ['chat.v3', 'tasks.v1', 'hostAgent.v1'],
      sink: {
        sendEvent: (op, body) => {
          oldSent.push({ op, body })
          return true
        },
        sendBinary: () => true,
        bufferedAmount: () => 0,
      },
    })
    runtime.createSession({
      peerDeviceId: 'new-peer',
      isLocal: false,
      negotiated: ['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.retry.v1'],
      sink: {
        sendEvent: (op, body) => {
          newSent.push({ op, body })
          return true
        },
        sendBinary: () => true,
        bufferedAmount: () => 0,
      },
    })
    runtime.fanoutHostAgentEvent({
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
    expect(oldSent).toHaveLength(0)
    expect(newSent).toHaveLength(1)
  })
})
