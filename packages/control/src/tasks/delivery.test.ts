import { describe, expect, it } from 'vitest'
import { rawRows } from '../core/store/test-helpers.js'
import type { DeliveryEvent } from '../transport/index.js'
import {
  createTask,
  HASH_A,
  makeService,
  NOW,
  OTHER_DEVICE_ID,
  requestKey,
  TEST_DEVICE_ID,
} from './test-helpers.js'

function auditActions(dbPath: string): string[] {
  return rawRows(dbPath, 'SELECT action FROM audit_log ORDER BY id').map((row) =>
    String(row.action),
  )
}

function sentEvent(
  outboxRowId: number,
  deviceId: DeliveryEvent['deviceId'] = TEST_DEVICE_ID,
  messageId = 'msg_delivery1',
): DeliveryEvent {
  return {
    phase: 'sent',
    outboxRowId,
    deviceId,
    envelopeType: 'task.dispatch',
    messageId,
    at: new Date(NOW).toISOString(),
  }
}

function ackedEvent(
  outboxRowId: number,
  result: 'ack' | 'duplicate_ack' = 'ack',
): DeliveryEvent {
  return {
    phase: 'acked',
    outboxRowId,
    deviceId: TEST_DEVICE_ID,
    envelopeType: 'task.dispatch',
    messageId: 'msg_delivery1',
    result,
    at: new Date(NOW).toISOString(),
  }
}

describe('task delivery observations', () => {
  it('records the dispatch outbox row and advances pending → sent → acked', () => {
    const { store, service, transport } = makeService()
    const created = createTask(service).task
    expect(created.task.delivery).toBe('pending')
    expect(typeof created.outboxRowId).toBe('number')
    const outboxRowId = created.outboxRowId!

    transport.emitDelivery(sentEvent(outboxRowId))
    expect(service.get(created.task.taskId)?.task.delivery).toBe('sent')
    expect(auditActions(store.dbPath)).toContain('task.delivery.sent')

    transport.emitDelivery(ackedEvent(outboxRowId))
    expect(service.get(created.task.taskId)?.task.delivery).toBe('acked')
    expect(auditActions(store.dbPath)).toContain('task.delivery.acked')
  })

  it('is idempotent and never regresses acked back to sent', () => {
    const { store, service, transport } = makeService()
    const created = createTask(service).task
    const outboxRowId = created.outboxRowId!

    transport.emitDelivery(sentEvent(outboxRowId))
    transport.emitDelivery(ackedEvent(outboxRowId))
    transport.emitDelivery(ackedEvent(outboxRowId, 'duplicate_ack'))
    expect(service.get(created.task.taskId)?.task.delivery).toBe('acked')
    expect(
      auditActions(store.dbPath).filter((action) => action === 'task.delivery.acked'),
    ).toHaveLength(1)

    transport.emitDelivery(sentEvent(outboxRowId))
    expect(service.get(created.task.taskId)?.task.delivery).toBe('acked')
    expect(
      auditActions(store.dbPath).filter((action) => action === 'task.delivery.sent'),
    ).toHaveLength(1)
  })

  it('matches by outbox row id and ignores unknown or foreign events', () => {
    const { service, transport } = makeService()
    const first = createTask(service, { requestKey: requestKey('first', HASH_A) }).task
    const second = createTask(service, {
      requestKey: requestKey('second', HASH_A),
    }).task

    transport.emitDelivery(sentEvent(second.outboxRowId!))
    expect(service.get(first.task.taskId)?.task.delivery).toBe('pending')
    expect(service.get(second.task.taskId)?.task.delivery).toBe('sent')

    // An unknown row id (e.g. a task.cancel envelope) matches no Task.
    transport.emitDelivery(sentEvent(second.outboxRowId! + 10_000))
    expect(service.get(first.task.taskId)?.task.delivery).toBe('pending')

    // A delivery for another device is not this Task's dispatch.
    const third = createTask(service, { requestKey: requestKey('third', HASH_A) }).task
    transport.emitDelivery(sentEvent(third.outboxRowId!, OTHER_DEVICE_ID))
    expect(service.get(third.task.taskId)?.task.delivery).toBe('pending')
  })

  it('does not stall a sent-but-unacked Task when its deadline expires', () => {
    const { service, transport } = makeService()
    const past = new Date(NOW - 60 * 60 * 1000).toISOString()
    const created = createTask(service, {
      deadline: past,
      requestKey: requestKey('sent-stall', HASH_A),
    }).task

    transport.emitDelivery(sentEvent(created.outboxRowId!))
    expect(service.sweepStalled()).toEqual([])
    const fetched = service.get(created.task.taskId)
    expect(fetched?.task.stalled).toBe(false)
    expect(fetched?.task.delivery).toBe('sent')
    expect(service.list({ stalled: true })).toHaveLength(0)
  })

  it('still stalls a pending Task whose deadline expires', () => {
    const { service } = makeService()
    const past = new Date(NOW - 60 * 60 * 1000).toISOString()
    const created = createTask(service, {
      deadline: past,
      requestKey: requestKey('pending-stall', HASH_A),
    }).task

    expect(service.sweepStalled()).toEqual([created.task.taskId])
    expect(service.get(created.task.taskId)?.task.stalled).toBe(true)
    expect(service.get(created.task.taskId)?.task.delivery).toBe('pending')
  })

  it('stops observing delivery events after stop()', () => {
    const { service, transport } = makeService()
    const created = createTask(service).task
    const outboxRowId = created.outboxRowId!

    service.stop()
    transport.emitDelivery(sentEvent(outboxRowId))

    expect(transport.deliveryUnsubscribes).toHaveLength(1)
    expect(service.get(created.task.taskId)?.task.delivery).toBe('pending')
  })
})
