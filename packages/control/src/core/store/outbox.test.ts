import { describe, expect, it } from 'vitest'
import type { OutboxEvent } from './outbox.js'
import { rawRows, useTempStores } from './test-helpers.js'

const { tempHome, openStore } = useTempStores()

function outboxRows(dbPath: string): Array<Record<string, unknown>> {
  return rawRows(
    dbPath,
    'SELECT id, topic, payload, status, attempts, last_error FROM outbox ORDER BY id',
  )
}

describe('outbox drain semantics', () => {
  it('leaves a row pending after a handler failure and marks it done on retry', async () => {
    const store = openStore({ home: tempHome() })
    const eventId = store.withTx(() =>
      store.outbox.append({ topic: 'task.dispatch', payload: { taskId: 'task-1' } }),
    )

    const seen: OutboxEvent[] = []
    const first = await store.outbox.drain((event) => {
      seen.push(event)
      throw new Error('network down')
    })

    expect(first).toEqual({ sent: 0, failed: 1 })
    expect(seen).toHaveLength(1)
    expect(seen[0]?.topic).toBe('task.dispatch')
    expect(seen[0]?.payload).toEqual({ taskId: 'task-1' })
    expect(seen[0]?.attempts).toBe(0)

    let row = outboxRows(store.dbPath)[0]
    expect(row?.id).toBe(eventId)
    expect(row?.status).toBe('pending')
    expect(row?.attempts).toBe(1)
    expect(row?.last_error).toBe('network down')

    const second = await store.outbox.drain((event) => {
      seen.push(event)
    })

    expect(second).toEqual({ sent: 1, failed: 0 })
    expect(seen[1]?.attempts).toBe(1)

    row = outboxRows(store.dbPath)[0]
    expect(row?.status).toBe('done')
    expect(row?.attempts).toBe(2)
    expect(row?.last_error).toBeNull()

    // Nothing left: the handler must not be called again.
    const third = await store.outbox.drain(() => {
      throw new Error('should not run')
    })
    expect(third).toEqual({ sent: 0, failed: 0 })
    expect(seen).toHaveLength(2)
  })

  it('attempts each pending row at most once per pass', async () => {
    const store = openStore({ home: tempHome() })
    store.withTx(() => {
      store.outbox.append({ topic: 't', payload: { n: 1 } })
      store.outbox.append({ topic: 't', payload: { n: 2 } })
    })

    let calls = 0
    const result = await store.outbox.drain(() => {
      calls += 1
      throw new Error('always fails')
    })

    expect(result).toEqual({ sent: 0, failed: 2 })
    expect(calls).toBe(2)
    expect(outboxRows(store.dbPath).map((row) => row.attempts)).toEqual([1, 1])
  })

  it('drains higher priority rows first, preserving insertion order within a band', async () => {
    const store = openStore({ home: tempHome() })
    store.withTx(() => {
      store.outbox.append({ topic: 'bulk', payload: { n: 1 } })
      store.outbox.append({ topic: 'control', payload: { n: 2 }, priority: 10 })
      store.outbox.append({ topic: 'bulk', payload: { n: 3 } })
      store.outbox.append({ topic: 'control', payload: { n: 4 }, priority: 10 })
    })

    const order: number[] = []
    await store.outbox.drain((event) => {
      order.push(Number((event.payload as { n: number }).n))
      expect(event.priority).toBe(event.topic === 'control' ? 10 : 0)
    })

    expect(order).toEqual([2, 4, 1, 3])
  })

  it('rejects appends outside a transaction and async withTx callbacks', () => {
    const store = openStore({ home: tempHome() })
    expect(() => store.outbox.append({ topic: 't', payload: {} })).toThrow(
      /inside withTx/,
    )
    expect(() => store.withTx(async () => undefined)).toThrow(/must be synchronous/)
  })
})
