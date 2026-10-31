/**
 * Outbound delivery for `ControlTransportServer` (oracle-plan §8.1/§8.2).
 *
 * Two independent paths:
 *   - durable: append to the shared outbox topic, drain, await the peer ack;
 *   - volatile: bounded, priority-ordered socket writes, never persisted.
 *
 * The v1 `transport.envelope` topic is still promoted for migration harnesses;
 * `transport.envelope.v2` is the authoritative topic.
 *
 * @module @starhive/control/transport/control/outbound
 */
import { WebSocket } from 'ws'
import {
  deliveryClass,
  deviceIdSchema,
  envelopeSchema,
  envelopeV2Schema,
  parseEnvelopeV2,
  type DeviceId,
  type Envelope,
  type EnvelopeType,
  type EnvelopeV2,
} from '@starhive/contracts'
import type { OutboxDrainResult, OutboxEvent, StoreService } from '../../core/store/index.js'
import type {
  DeliveryEvent,
  DeliveryEventListener,
} from '../gateway.js'
import type { ConnectionRegistry } from './registry.js'
import { parseChannelEnvelope, type MaintenanceEnvelopeV2 } from './channels.js'
import {
  TRANSPORT_V2_OUTBOX_TOPIC,
  durablePriority,
  volatilePriority,
  type SecureConnection,
  type SecureTransportLogger,
} from './types.js'

/** Envelope shape the socket writer needs; node and maintenance both match. */
type WireEnvelope = { readonly messageId: string }

/** Outbox topic owned by the v1 compatibility drain. */
export const TRANSPORT_OUTBOX_TOPIC = 'transport.envelope'

type AckOutcome = 'ack' | 'duplicate_ack' | null

interface AckWaiter {
  readonly connectionId: number
  settle(outcome: AckOutcome): void
}

function nowIso(): string {
  return new Date().toISOString()
}

/** v1 outbox payload (`transport.envelope`) parsed for the compatibility drain. */
function parseLegacyOutboxPayload(payload: unknown): {
  readonly deviceId: DeviceId
  readonly envelope: Envelope
} {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('transport outbox payload must be an object')
  }
  const record = payload as Record<string, unknown>
  const deviceId = deviceIdSchema.safeParse(record.deviceId)
  if (!deviceId.success) throw new Error('transport outbox payload has an invalid deviceId')
  const envelope = envelopeSchema.safeParse(record.envelope)
  if (!envelope.success) throw new Error('transport outbox payload has an invalid envelope')
  return { deviceId: deviceId.data, envelope: envelope.data }
}

/** Promote one v1 business envelope onto the v2 wire with the live revision. */
function toEnvelopeV2(envelope: Envelope, admissionRevision: number): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: envelope.type,
    messageId: envelope.messageId,
    correlationId: envelope.correlationId,
    sentAt: envelope.sentAt,
    admissionRevision,
    ...(envelope.deadline === undefined ? {} : { deadline: envelope.deadline }),
    payload: envelope.payload,
  })
}

export interface OutboundDeps {
  readonly store: StoreService
  readonly registry: ConnectionRegistry
  readonly logger: SecureTransportLogger
  readonly ackTimeoutMs: number
  readonly emitDelivery: (event: DeliveryEvent) => void
}

export class OutboundDispatcher {
  readonly #store: StoreService
  readonly #registry: ConnectionRegistry
  readonly #logger: SecureTransportLogger
  readonly #ackTimeoutMs: number
  readonly #emitDelivery: (event: DeliveryEvent) => void
  readonly #waiters = new Map<string, AckWaiter>()
  readonly #volatileQueue: { connection: SecureConnection; envelope: EnvelopeV2 }[] = []
  #volatileScheduled = false
  #draining = false
  #legacyDraining = false
  #stopped = false

  constructor(deps: OutboundDeps) {
    this.#store = deps.store
    this.#registry = deps.registry
    this.#logger = deps.logger
    this.#ackTimeoutMs = deps.ackTimeoutMs
    this.#emitDelivery = deps.emitDelivery
  }

  stop(): void {
    this.#stopped = true
    for (const waiter of [...this.#waiters.values()]) waiter.settle(null)
    this.#waiters.clear()
  }

  /** Fail every ack waiter owned by one closed connection. */
  settleConnection(connectionId: number): void {
    for (const [key, waiter] of [...this.#waiters]) {
      if (waiter.connectionId === connectionId) waiter.settle(null)
    }
  }

  /** Resolve an in-flight ack waiter for one control frame. */
  handleControlFrame(
    connection: SecureConnection,
    raw: { kind: string; messageId?: string; duplicate?: boolean },
  ): void {
    if (raw.kind === 'transport.ack') {
      this.#waiters
        .get(`${connection.connectionId}:${raw.messageId ?? ''}`)
        ?.settle(raw.duplicate === true ? 'duplicate_ack' : 'ack')
    } else {
      this.#waiters.get(`${connection.connectionId}:${raw.messageId ?? ''}`)?.settle(null)
    }
  }

  /**
   * Volatile send: never persisted, never retried. Admission messages are
   * allowed pre-active; business volatile traffic requires `active`.
   */
  sendVolatile(deviceId: string, envelope: EnvelopeV2): boolean {
    if (deliveryClass(envelope.type) !== 'volatile') {
      throw new Error(`sendVolatile() rejects durable type ${envelope.type}`)
    }
    const connection = this.#registry.getNode(deviceId)
    if (connection === undefined || connection.socket.readyState !== WebSocket.OPEN) {
      return false
    }
    if (envelope.type !== 'device.admission' && connection.phase !== 'active') {
      throw new Error(`volatile ${envelope.type} requires an active connection`)
    }
    if (envelope.type === 'device.admission') {
      return this.write(connection.socket, envelope)
    }
    this.#volatileQueue.push({ connection, envelope })
    this.#scheduleVolatileFlush()
    return true
  }

  /** Tty api port alias: volatile traffic is written directly, never outboxed. */
  sendVolatileToDevice(deviceId: string, envelope: EnvelopeV2): boolean {
    return this.sendVolatile(deviceId, envelope)
  }

  /** Send one bounded, priority-ordered batch; requeue the remainder. */
  #scheduleVolatileFlush(): void {
    if (this.#volatileScheduled) return
    this.#volatileScheduled = true
    setImmediate(() => {
      this.#volatileScheduled = false
      this.#flushVolatile()
    })
  }

  #flushVolatile(): void {
    if (this.#volatileQueue.length === 0) return
    this.#volatileQueue.sort(
      (a, b) => volatilePriority(b.envelope.type) - volatilePriority(a.envelope.type),
    )
    const batch = this.#volatileQueue.splice(0, 32)
    for (const entry of batch) {
      if (entry.connection.phase !== 'active') continue
      if (entry.connection.socket.readyState !== WebSocket.OPEN) continue
      this.write(entry.connection.socket, entry.envelope)
    }
    if (this.#volatileQueue.length > 0) this.#scheduleVolatileFlush()
  }

  /** Durable send: persist to the outbox, complete only on the peer's ack. */
  sendDurable(deviceId: string, envelope: EnvelopeV2): number {
    if (deliveryClass(envelope.type) !== 'durable') {
      throw new Error(`sendDurable() rejects volatile type ${envelope.type}`)
    }
    const connection = this.#registry.getNode(deviceId)
    if (connection === undefined || connection.phase !== 'active') {
      throw new Error(`device ${deviceId} is not active`)
    }
    const rowId = this.#store.withTx(() =>
      this.#store.outbox.append({
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        payload: { deviceId, channel: 'node', envelope },
        priority: durablePriority(envelope.type),
      }),
    )
    void this.drainOutbox()
    return rowId
  }

  /**
   * Queue one durable maintenance envelope. Returns `undefined` when the
   * supervisor's `/maintenance` connection is not active; the caller keeps the
   * operation `queued` and retries after the ready handshake.
   */
  sendMaintenanceDurable(
    deviceId: string,
    enrollmentId: string,
    envelope: MaintenanceEnvelopeV2,
  ): number | undefined {
    const connection = this.#registry.getByChannel(deviceId, enrollmentId, 'maintenance')
    if (connection === undefined || connection.phase !== 'active') return undefined
    const rowId = this.#store.withTx(() =>
      this.#store.outbox.append({
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        payload: {
          deviceId,
          enrollmentId,
          channel: 'maintenance',
          envelope,
        },
        priority: durablePriority('maintenance.command'),
      }),
    )
    void this.drainOutbox()
    return rowId
  }

  /**
   * v1 compatibility: durable send. A v2 envelope is persisted on the v2 topic;
   * a v1 envelope is appended to the legacy topic and promoted during drain.
   */
  sendToDevice(
    deviceId: string,
    envelope: Envelope | EnvelopeV2,
    options: { readonly priority?: number } = {},
  ): number {
    if ((envelope as { v?: unknown }).v === 2) {
      return this.sendDurable(deviceId, envelope as EnvelopeV2)
    }
    const legacy = envelope as Envelope
    if (deliveryClass(legacy.type) !== 'durable') {
      throw new Error(`sendToDevice() rejects volatile v1 type ${legacy.type}`)
    }
    const rowId = this.#store.withTx(() =>
      this.#store.outbox.append({
        topic: TRANSPORT_OUTBOX_TOPIC,
        payload: { deviceId, envelope: legacy },
        ...(options.priority === undefined ? {} : { priority: options.priority }),
      }),
    )
    void this.drain()
    return rowId
  }

  /** v1 compatibility: drain both durable topics once. */
  async drain(): Promise<void> {
    await Promise.all([this.drainOutbox(), this.drainLegacyOutbox()])
  }

  /** Deliver pending v1 `transport.envelope` rows once (task dispatch/cancel). */
  async drainLegacyOutbox(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped || this.#legacyDraining) return undefined
    this.#legacyDraining = true
    try {
      return await this.#store.outbox.drain((event) => this.#deliverLegacyOutbox(event), {
        topic: TRANSPORT_OUTBOX_TOPIC,
        limit: 100,
      })
    } catch (error) {
      this.#logger.warn('[starhive-transport] v1 compatibility outbox drain failed', error)
      return undefined
    } finally {
      this.#legacyDraining = false
    }
  }

  async #deliverLegacyOutbox(event: OutboxEvent): Promise<void> {
    if (event.topic !== TRANSPORT_OUTBOX_TOPIC) {
      throw new Error(`secure transport cannot drain legacy topic "${event.topic}"`)
    }
    const { deviceId, envelope } = parseLegacyOutboxPayload(event.payload)
    const connection = this.#registry.getNode(deviceId)
    if (connection === undefined || connection.phase !== 'active') {
      throw new Error(`device ${deviceId} is not active`)
    }
    const promoted = toEnvelopeV2(envelope, connection.approvalRevision)
    this.#emitDelivery({
      phase: 'sent',
      outboxRowId: event.id,
      deviceId,
      envelopeType: envelope.type,
      messageId: envelope.messageId,
      at: nowIso(),
    })
    const outcome = await this.#awaitAck(connection, promoted)
    if (outcome === null) {
      throw new Error(`device ${deviceId} did not ack ${promoted.messageId}`)
    }
    this.#emitDelivery({
      phase: 'acked',
      outboxRowId: event.id,
      deviceId,
      envelopeType: envelope.type,
      messageId: envelope.messageId,
      result: outcome,
      at: nowIso(),
    })
  }

  /** Deliver pending v2 outbox rows once; rows stay pending until acked. */
  async drainOutbox(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped || this.#draining) return undefined
    this.#draining = true
    try {
      return await this.#store.outbox.drain((event) => this.#deliverOutbox(event), {
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        limit: 100,
      })
    } catch (error) {
      this.#logger.warn('[starhive-transport] v2 outbox drain failed', error)
      return undefined
    } finally {
      this.#draining = false
    }
  }

  async #deliverOutbox(event: OutboxEvent): Promise<void> {
    if (event.topic !== TRANSPORT_V2_OUTBOX_TOPIC) {
      throw new Error(`secure transport cannot drain topic "${event.topic}"`)
    }
    const payload = event.payload
    if (typeof payload !== 'object' || payload === null) {
      throw new Error('secure transport outbox payload must be an object')
    }
    const record = payload as Record<string, unknown>
    const deviceId = record.deviceId
    if (typeof deviceId !== 'string') {
      throw new Error('secure transport outbox payload has no deviceId')
    }
    const maintenance = record.channel === 'maintenance'
    let connection: SecureConnection | undefined
    let messageId: string
    let envelopeType: string
    let wire: WireEnvelope
    if (maintenance) {
      const enrollmentId = record.enrollmentId
      if (typeof enrollmentId !== 'string') {
        throw new Error('maintenance outbox payload has no enrollmentId')
      }
      const parsedMaintenance = parseChannelEnvelope('maintenance', record.envelope)
      if (!parsedMaintenance.ok) {
        throw new Error('secure transport outbox payload has an invalid maintenance envelope')
      }
      const envelope = parsedMaintenance.envelope
      connection = this.#registry.getByChannel(deviceId, enrollmentId, 'maintenance')
      messageId = envelope.messageId
      envelopeType = envelope.type
      wire = envelope as unknown as WireEnvelope
    } else {
      const parsed = parseEnvelopeV2(record.envelope)
      if (!parsed.ok) throw new Error('secure transport outbox payload has an invalid envelope')
      const envelope = parsed.envelope
      connection = this.#registry.getNode(deviceId)
      messageId = envelope.messageId
      envelopeType = envelope.type
      wire = envelope as unknown as WireEnvelope
    }
    if (connection === undefined || connection.phase !== 'active') {
      throw new Error(`device ${deviceId} is not active`)
    }
    this.#emitDelivery({
      phase: 'sent',
      outboxRowId: event.id,
      deviceId: deviceId as DeviceId,
      envelopeType: envelopeType as EnvelopeType,
      messageId,
      at: nowIso(),
    })
    const outcome = await this.#awaitAck(connection, wire)
    if (outcome === null) {
      throw new Error(`device ${deviceId} did not ack ${messageId}`)
    }
    this.#emitDelivery({
      phase: 'acked',
      outboxRowId: event.id,
      deviceId: deviceId as DeviceId,
      envelopeType: envelopeType as EnvelopeType,
      messageId,
      result: outcome,
      at: nowIso(),
    })
  }

  #awaitAck(connection: SecureConnection, envelope: WireEnvelope): Promise<AckOutcome> {
    const key = `${connection.connectionId}:${envelope.messageId}`
    return new Promise<AckOutcome>((resolve) => {
      let settled = false
      const settle = (outcome: AckOutcome): void => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (this.#waiters.get(key)?.settle === settle) this.#waiters.delete(key)
        resolve(outcome)
      }
      const timer = setTimeout(() => settle(null), this.#ackTimeoutMs)
      timer.unref?.()
      this.#waiters.set(key, { connectionId: connection.connectionId, settle })
      if (!this.write(connection.socket, envelope)) settle(null)
    })
  }

  // -------------------------------------------------------------------------
  // frames
  // -------------------------------------------------------------------------

  write(socket: WebSocket, envelope: WireEnvelope): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      this.#logger.warn('[starhive-transport] socket send failed', error)
      return false
    }
  }

  sendAck(connection: SecureConnection, messageId: string, duplicate: boolean): void {
    this.sendControl(connection.socket, {
      kind: 'transport.ack',
      messageId,
      at: nowIso(),
      duplicate,
    })
  }

  sendReject(connection: SecureConnection, code: string, messageId?: string): void {
    this.sendControl(connection.socket, {
      kind: 'transport.reject',
      at: nowIso(),
      ...(messageId === undefined ? {} : { messageId }),
      error: { ok: false, code },
    })
  }

  sendControl(socket: WebSocket, frame: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      this.#logger.warn('[starhive-transport] control frame send failed', error)
    }
  }
}

/** Re-export the listener type so the server does not import v1 just for a type. */
export type { DeliveryEventListener }
