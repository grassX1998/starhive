import type { Context } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  newCorrelationId,
  newMessageId,
  type EnvelopeOfType,
} from '@starhive/contracts'
import { openStore } from './test-helpers.js'
import { makePolicy, makeTransport, submitInput, tempHome } from './test-helpers.js'
import * as plugin from './index.js'
import { TaskService } from './service.js'

function fakeContext(services: Record<string, unknown>): {
  ctx: Context
  provided: Map<string, unknown>
  disposers: Array<() => unknown>
} {
  const provided = new Map<string, unknown>()
  const disposers: Array<() => unknown> = []
  const ctx = {
    get(key: string) {
      return services[key]
    },
    provide(key: string, value: unknown) {
      provided.set(key, value)
    },
    effect(factory: () => () => unknown) {
      disposers.push(factory())
    },
  } as unknown as Context
  return { ctx, provided, disposers }
}

function receiptEnvelope(
  taskId: string,
  attemptId: string,
): EnvelopeOfType<'task.receipt'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'task.receipt',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: new Date().toISOString(),
    payload: {
      taskId,
      attemptId,
      evidence: { kind: 'started' },
    },
  }) as EnvelopeOfType<'task.receipt'>
}

describe('@starhive/control tasks plugin surface', () => {
  it('exposes the loader contract and the starhive.tasks service key', () => {
    expect(plugin.name).toBe('starhive-tasks')
    expect(plugin.inject).toEqual([
      'starhive.store',
      'starhive.policy',
      'starhive.transport',
    ])
    expect(plugin.provide).toBe('starhive.tasks')
    expect(typeof plugin.apply).toBe('function')
    expect(plugin.apply.length).toBeLessThanOrEqual(2)
  })

  it('validates the empty M1 config surface', () => {
    expect(plugin.Config({})).toEqual({})
  })

  it('provides TaskService, bridges inbound receipts, and unsubscribes on unload', async () => {
    const store = openStore(tempHome())
    const { policy } = makePolicy()
    const transport = makeTransport()
    const { ctx, provided, disposers } = fakeContext({
      'starhive.store': store,
      'starhive.policy': policy,
      'starhive.transport': transport,
    })

    plugin.apply(ctx, {})
    const service = provided.get('starhive.tasks')
    expect(service).toBeInstanceOf(TaskService)
    expect(disposers).toHaveLength(1)

    const created = (service as TaskService).submit(submitInput())
    const inbound = transport.inbound()
    expect(inbound).toBeDefined()
    inbound?.(
      receiptEnvelope(
        created.task.task.taskId,
        created.task.attempt.attemptId,
      ),
    )

    expect((service as TaskService).get(created.task.task.taskId)?.task.status).toBe(
      'running',
    )

    await disposers[0]?.()
    expect(transport.unsubscribes).toHaveLength(1)
    expect(transport.deliveryUnsubscribes).toHaveLength(1)
    expect(transport.inbound()).toBeUndefined()
  })

  it('fails activation when a required service is missing', () => {
    const store = openStore(tempHome())
    const { policy } = makePolicy()
    const transport = makeTransport()

    const missingPolicy = fakeContext({
      'starhive.store': store,
      'starhive.transport': transport,
    })
    expect(() => plugin.apply(missingPolicy.ctx, {})).toThrow(/starhive\.policy/)

    const missingTransport = fakeContext({
      'starhive.store': store,
      'starhive.policy': policy,
    })
    expect(() => plugin.apply(missingTransport.ctx, {})).toThrow(/starhive\.transport/)
  })

  it('keeps the DTO taskId branded through the plugin service', () => {
    const store = openStore(tempHome())
    const { policy } = makePolicy()
    const transport = makeTransport()
    const { ctx, provided } = fakeContext({
      'starhive.store': store,
      'starhive.policy': policy,
      'starhive.transport': transport,
    })
    plugin.apply(ctx, {})
    const created = (provided.get('starhive.tasks') as TaskService).submit(submitInput())
    expect(created.task.task.taskId).toMatch(/^tsk_/)
    expect(created.task.attempt.attemptId).toMatch(/^att_/)
    expect(created.task.task.rootInteractionId).toBeDefined()
  })
})
