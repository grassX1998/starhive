/**
 * Clock gate at the durable delivery boundary (B1).
 *
 * The outbox row is the unit of delivery: a command queued before the control
 * clock paused must not be written afterwards, while reconciliation frames keep
 * the recovery channel alive. Release does not replay expired commands.
 *
 * @module @starhive/control/transport/control/outbound-clock.test
 */
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { ClockUnsafeError, type StoreService } from '../../core/store/index.js'
import { rawRows, useTempStores } from '../../core/store/test-helpers.js'
import { TRANSPORT_V2_OUTBOX_TOPIC } from '../events.js'
import type { AdmissionGate } from './admission.js'
import type { MaintenanceEnvelopeV2 } from './channels.js'
import { buildMaintenanceFrame } from './maintenance.js'
import { OutboundDispatcher } from './outbound.js'
import type { ConnectionRegistry } from './registry.js'
import type { AdmissionDecision, SecureConnection } from './types.js'

const DEVICE = 'dev_outbound_clock'
const ENROLLMENT = 'enr_outbound_clock'
const EPOCH = '00000000-0000-4000-8000-0000000000cc'
const HASH = 'a'.repeat(64)
const START_WALL = Date.parse('2026-01-01T00:00:00.000Z')
const NONE = 0

const { tempHome, openStore } = useTempStores()

function dispatcherFor(store: StoreService): {
  dispatcher: OutboundDispatcher
  sent: string[]
} {
  const sent: string[] = []
  let dispatcher: OutboundDispatcher
  const connection = {
    connectionId: 1,
    socket: {
      readyState: WebSocket.OPEN,
      send: (data: string) => {
        sent.push(data)
        const frame = JSON.parse(data) as { messageId?: string }
        const messageId = frame.messageId
        if (messageId !== undefined) {
          // Acknowledge on the next microtask, after the waiter is registered.
          queueMicrotask(() =>
            dispatcher.handleControlFrame(connection, { kind: 'transport.ack', messageId }),
          )
        }
      },
    },
    connectedAt: new Date(START_WALL).toISOString(),
    channel: 'maintenance',
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    approvalRevision: 1,
    phase: 'active',
    registered: true,
    capabilities: {},
    lastSeenAt: new Date(START_WALL).toISOString(),
  } as unknown as SecureConnection
  const decision: AdmissionDecision = {
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    approvalRevision: 1,
    approvalState: 'approved',
  }
  const registry = {
    getNode: (deviceId: string) => (deviceId === DEVICE ? connection : undefined),
    getByChannel: (deviceId: string, enrollmentId: string, channel: string) =>
      deviceId === DEVICE && enrollmentId === ENROLLMENT && channel === 'maintenance'
        ? connection
        : undefined,
  } as unknown as ConnectionRegistry
  const admission = {
    lookup: (deviceId: string) => (deviceId === DEVICE ? decision : undefined),
  } as unknown as AdmissionGate
  dispatcher = new OutboundDispatcher({
    store,
    registry,
    admission,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    ackTimeoutMs: 100,
    emitDelivery: () => {},
  })
  return { dispatcher, sent }
}

function command(messageId: string, deadlineMs: number): MaintenanceEnvelopeV2 {
  const deadline = new Date(deadlineMs).toISOString()
  return buildMaintenanceFrame(
    'maintenance.command',
    {
      operationId: 'op_outbound_clock',
      requestKey: 'outbound-clock',
      requestHash: HASH,
      deviceId: DEVICE,
      enrollmentId: ENROLLMENT,
      approvalRevision: 1,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      kind: 'uninstall',
      expectedCurrentDigest: null,
      targetDigest: null,
      manifestDigest: null,
      expectedStateVersion: 0,
      deadline,
      purge: false,
      force: false,
    },
    { messageId, deadline },
  )
}

function reconcile(messageId: string): MaintenanceEnvelopeV2 {
  return buildMaintenanceFrame(
    'maintenance.reconcile',
    {
      deviceId: DEVICE,
      enrollmentId: ENROLLMENT,
      approvalRevision: 1,
      identityGeneration: 1,
      maintenanceEpoch: EPOCH,
      currentDigest: null,
      stateVersion: 0,
      operations: [],
      generatedAt: new Date(START_WALL).toISOString(),
    },
    { messageId },
  )
}

function enqueue(store: StoreService, envelope: MaintenanceEnvelopeV2): void {
  store.withTx(() =>
    store.outbox.append({
      topic: TRANSPORT_V2_OUTBOX_TOPIC,
      payload: { deviceId: DEVICE, enrollmentId: ENROLLMENT, channel: 'maintenance', envelope },
    }),
  )
}

describe('outbound clock gate', () => {
  it('holds commands while paused, lets reconcile through, and expires by deadline', async () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const store = openStore({
      home,
      clockSource: {
        wall: () => wall.value,
        monotonicNs: () => monoNs,
        sampleIntervalMs: NONE,
      },
    })
    advance(10_000)
    store.clock.assertSafe('test.outbound.initial')

    const { dispatcher, sent } = dispatcherFor(store)
    enqueue(store, command('msg_outbound_expiring', START_WALL + 40_000))
    enqueue(store, command('msg_outbound_deliverable', START_WALL + 600_000))
    enqueue(store, reconcile('msg_outbound_reconcile'))

    // Pause: the wall steps 120 s behind the trusted timeline.
    wall.value = START_WALL - 120_000
    expect(() => store.clock.assertSafe('test.outbound.pause')).toThrow(ClockUnsafeError)

    await dispatcher.drainOutbox()
    expect(sent.map((frame) => (JSON.parse(frame) as { type: string }).type)).toEqual([
      'maintenance.reconcile',
    ])
    const held = rawRows(store.dbPath, 'SELECT status, last_error FROM outbox ORDER BY id')
    expect(held.map((row) => row.status)).toEqual(['pending', 'pending', 'done'])
    expect(String(held[0]?.last_error)).toContain('CLOCK_UNSAFE')
    expect(String(held[1]?.last_error)).toContain('CLOCK_UNSAFE')

    // Release: the wall catches up, then 61 s of healthy observation clears the pause.
    wall.value = START_WALL + 10_000
    store.clock.status()
    advance(61_000)
    expect(() => store.clock.assertSafe('test.outbound.release')).not.toThrow()

    sent.length = 0
    await dispatcher.drainOutbox()
    expect(sent).toHaveLength(1)
    expect(JSON.parse(sent[0] ?? '{}') as { messageId?: string }).toMatchObject({
      messageId: 'msg_outbound_deliverable',
    })
    const after = rawRows(store.dbPath, 'SELECT status, last_error, next_attempt_at FROM outbox ORDER BY id')
    expect(after.map((row) => row.status)).toEqual(['pending', 'done', 'done'])
    expect(String(after[0]?.last_error)).toContain('DEADLINE_EXPIRED')
    // Expired rows take a long (lazy) backoff, never an immediate retry loop.
    expect(after[0]?.next_attempt_at).not.toBeNull()
  })

  it('does not let a full blocked batch starve recovery frames (backoff)', async () => {
    const home = tempHome()
    const wall = { value: START_WALL }
    let monoNs = 0n
    const advance = (ms: number): void => {
      wall.value += ms
      monoNs += BigInt(ms) * 1_000_000n
    }
    const store = openStore({
      home,
      clockSource: {
        wall: () => wall.value,
        monotonicNs: () => monoNs,
        sampleIntervalMs: NONE,
      },
    })
    advance(10_000)
    store.clock.assertSafe('test.outbound.batch.initial')

    const { dispatcher, sent } = dispatcherFor(store)
    for (let index = 0; index < 100; index += 1) {
      enqueue(store, command(`msg_blocked_${String(index)}`, START_WALL + 600_000))
    }
    enqueue(store, reconcile('msg_reconcile_behind_blocked'))

    // Pause: every command is held, and one drain call must still reach the
    // reconcile row queued behind the full 100-row batch.
    wall.value = START_WALL - 120_000
    await dispatcher.drainOutbox()
    expect(sent.map((frame) => (JSON.parse(frame) as { type: string }).type)).toEqual([
      'maintenance.reconcile',
    ])
    const blocked = rawRows(
      store.dbPath,
      "SELECT status, last_error, next_attempt_at FROM outbox WHERE status = 'pending' ORDER BY id",
    )
    expect(blocked).toHaveLength(100)
    expect(blocked.every((row) => String(row.last_error).includes('CLOCK_UNSAFE'))).toBe(true)
    expect(
      blocked.every((row) => {
        const at = row.next_attempt_at
        return typeof at === 'string' && Date.parse(at) > wall.value
      }),
    ).toBe(true)

    // Backed-off rows are not re-examined before their next attempt.
    await dispatcher.drainOutbox()
    expect(sent).toHaveLength(1)

    // Release: the short clock backoff has elapsed, so the held commands are
    // selected and delivered without any manual repair.
    wall.value = START_WALL + 10_000
    store.clock.status()
    advance(61_000)
    await dispatcher.drainOutbox()
    expect(sent).toHaveLength(101)
    const settled = rawRows(store.dbPath, 'SELECT status FROM outbox ORDER BY id')
    expect(settled.every((row) => row.status === 'done')).toBe(true)
  })
})
