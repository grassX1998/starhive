import { describe, expect, it, vi } from 'vitest'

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
})
