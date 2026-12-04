import { describe, expect, it } from 'vitest'

import {
  BROKER_FEATURES,
  brokerOps,
  hasHostAgentQueueV1,
  hostAgentEventBodySchema,
  hostAgentQueueEditBodySchema,
  hostAgentSendBodySchema,
  hostAgentSendResponseSchema,
  hostAgentSubscribeResponseSchema,
  isHostAgentQueueV1Request,
  isHostAgentV1OnlyOp,
  parseBrokerFrame,
  parseUiFrame,
  stripHostAgentSubscribeQueue,
  uiOps,
  type HostAgentQueueItem,
} from './index.js'

const queueItem: HostAgentQueueItem = {
  clientMessageId: 'cm-1',
  preview: '等这轮结束后再看看 CI',
  delivery: 'queue',
  state: 'queued',
  version: 0,
  actions: ['cancel', 'steer', 'replace'],
}

describe('hostAgent.queue.v1 protocol', () => {
  it('registers the feature and gates it on hostAgent.v1', () => {
    expect(BROKER_FEATURES).toContain('hostAgent.queue.v1')
    expect(hasHostAgentQueueV1(['hostAgent.queue.v1'])).toBe(false)
    expect(hasHostAgentQueueV1(['chat.v3', 'tasks.v1', 'hostAgent.v1'])).toBe(false)
    expect(
      hasHostAgentQueueV1(['chat.v3', 'tasks.v1', 'hostAgent.v1', 'hostAgent.queue.v1']),
    ).toBe(true)
  })

  it('registers hostAgent.queueEdit symmetrically and classifies queue requests', () => {
    expect(brokerOps['hostAgent.queueEdit'].direction).toBe('gateway->broker')
    expect(uiOps['hostAgent.queueEdit'].direction).toBe('browser->gateway')
    expect(isHostAgentV1OnlyOp('hostAgent.queueEdit')).toBe(true)

    expect(isHostAgentQueueV1Request('hostAgent.queueEdit', {})).toBe(true)
    expect(isHostAgentQueueV1Request('hostAgent.send', { text: 'x', delivery: 'steer' })).toBe(true)
    expect(isHostAgentQueueV1Request('hostAgent.send', { text: 'x', clientMessageId: 'c' })).toBe(
      true,
    )
    expect(isHostAgentQueueV1Request('hostAgent.send', { text: 'x' })).toBe(false)
    expect(isHostAgentQueueV1Request('hostAgent.abort', { delivery: 'steer' })).toBe(false)
  })

  it('accepts optional delivery on send and keeps legacy send bodies valid', () => {
    const scope = { kind: 'device' as const }
    expect(hostAgentSendBodySchema.safeParse({ scope, text: 'hi' }).success).toBe(true)
    expect(
      hostAgentSendBodySchema.safeParse({
        scope,
        text: 'hi',
        delivery: 'steer',
        clientMessageId: 'cm-1',
      }).success,
    ).toBe(true)
    expect(
      hostAgentSendBodySchema.safeParse({ scope, text: 'hi', delivery: 'interrupt' }).success,
    ).toBe(false)

    expect(hostAgentSendResponseSchema.safeParse({ hostId: 'device', acceptedSeq: 3 }).success).toBe(
      true,
    )
    expect(
      hostAgentSendResponseSchema.safeParse({
        hostId: 'device',
        clientMessageId: 'cm-1',
        outcome: 'queued',
      }).success,
    ).toBe(true)
  })

  it('parses queueEdit frames on both hops', () => {
    const brokerFrame = parseBrokerFrame(
      JSON.stringify({
        t: 'req',
        id: 'r1',
        op: 'hostAgent.queueEdit',
        body: { scope: { kind: 'device' }, clientMessageId: 'cm-1', version: 0, op: 'cancel' },
      }),
    )
    expect(brokerFrame.ok).toBe(true)
    const uiFrame = parseUiFrame(
      JSON.stringify({
        t: 'req',
        id: 'r2',
        op: 'hostAgent.queueEdit',
        body: {
          deviceId: 'dev-1',
          scope: { kind: 'project', projectPath: '/workspace/demo' },
          clientMessageId: 'cm-1',
          version: 2,
          op: 'replace',
          text: '改成先看 PR',
        },
      }),
    )
    expect(uiFrame.ok).toBe(true)
    expect(
      hostAgentQueueEditBodySchema.safeParse({
        scope: { kind: 'device' },
        clientMessageId: 'cm-1',
        version: 0,
        op: 'interrupt',
      }).success,
    ).toBe(false)
  })

  it('carries queue snapshots in events and subscribe responses', () => {
    expect(
      hostAgentEventBodySchema.safeParse({
        hostId: 'device',
        scope: { kind: 'device' },
        event: { type: 'queue', items: [queueItem] },
      }).success,
    ).toBe(true)

    const subscribe = {
      hostId: 'device',
      summary: undefined,
      board: undefined,
      entries: [],
      queue: [queueItem],
    }
    const stripped = stripHostAgentSubscribeQueue(subscribe)
    expect('queue' in stripped).toBe(false)
    expect(stripped.entries).toEqual([])
    const noQueue: { hostId: string; queue?: HostAgentQueueItem[] } = { hostId: 'device' }
    expect(stripHostAgentSubscribeQueue(noQueue)).toBe(noQueue)
    expect(hostAgentSubscribeResponseSchema.shape.queue.safeParse(undefined).success).toBe(true)
  })
})
