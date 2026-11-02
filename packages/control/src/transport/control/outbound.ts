/**
 * Outbound delivery for `ControlTransportServer` (oracle-plan §8.1/§8.2).
 *
 * Two independent paths:
 *   - durable: append to the shared outbox topic, drain, await the peer ack;
 *   - volatile: bounded, priority-ordered socket writes, never persisted.
 *
 * `transport.envelope.v2` is the only topic drained for delivery. The v1
 * `transport.envelope` topic is kept as an authoring bridge but is isolated as
 * `legacy_unverified` instead of being promoted: those rows never had
 * authenticated authorship, so they must not run under a later approval.
 *
 * @module @starhive/control/transport/control/outbound
 */
import { WebSocket } from 'ws'
import {
  deliveryClass,
  parseEnvelopeV2,
  type DeviceId,
  type Envelope,
  type EnvelopeV2,
  type EnvelopeType,
} from '@starhive/contracts'
import {
  ClockUnsafeError,
  type ClockGuardPort,
  type OutboxDrainResult,
  type OutboxEvent,
  type StoreService,
} from '../../core/store/index.js'
import type {
  DeliveryEvent,
  DeliveryEventListener,
} from '../events.js'
import { TRANSPORT_V2_OUTBOX_TOPIC } from '../events.js'
import type { AdmissionGate } from './admission.js'
import type { ConnectionRegistry } from './registry.js'
import { parseChannelEnvelope, type MaintenanceEnvelopeV2 } from './channels.js'
import { isBusinessClosed } from './tls-auth.js'
import {
  durablePriority,
  volatilePriority,
  type SecureConnection,
  type SecureTransportLogger,
} from './types.js'

/** Envelope shape the socket writer needs; node and maintenance both match. */
type WireEnvelope = { readonly messageId: string }

/** Outbox topic accepted only as an authoring bridge; never drained. */
export const TRANSPORT_OUTBOX_TOPIC = 'transport.envelope'

type AckOutcome = 'ack' | 'duplicate_ack' | null

/**
 * Durable frames that must keep flowing while the control clock refuses new
 * authorization: reconciliation and result/heartbeat traffic is the recovery
 * channel. Every other durable frame is gated as "new command work".
 */
const CLOCK_EXEMPT_DELIVERY_TYPES: ReadonlySet<string> = new Set([
  'sync.reconcile',
  'maintenance.reconcile',
  'agent.result',
  'task.receipt',
  'maintenance.event',
  'maintenance.result',
  'device.heartbeat',
])

/** One outbound row held because the clock refuses new authorization. */
export class OutboxClockHeldError extends Error {
  readonly code = 'CLOCK_UNSAFE'
  /** Short backoff: recovery frames stay responsive while the pause is checked. */
  readonly retryAfterMs = 5_000

  constructor(envelopeType: string, reason: string) {
    super(
      `CLOCK_UNSAFE: outbound ${envelopeType} held while the control clock is unsafe (${reason})`,
    )
    this.name = 'OutboxClockHeldError'
  }
}

/** One outbound row rejected without delivery because its deadline passed. */
export class OutboxDeadlineExpiredError extends Error {
  readonly code = 'DEADLINE_EXPIRED'
  /**
   * Long backoff (lazy): an expired row can never become deliverable again, so
   * it must not be re-examined on every drain and block live traffic.
   */
  readonly retryAfterMs = 300_000

  constructor(envelopeType: string, deadline: string) {
    super(`DEADLINE_EXPIRED: outbound ${envelopeType} was not delivered before ${deadline}`)
    this.name = 'OutboxDeadlineExpiredError'
  }
}

/** Rows per store pass; blocked rows are filtered by their own backoff. */
const OUTBOX_DRAIN_BATCH = 100

/**
 * Passes per drain call. The first pass discovers blocked rows and records
 * their next-attempt time; later passes select the rows behind them, so one
 * drain call still delivers recovery frames queued behind a full blocked batch.
 */
const OUTBOX_DRAIN_PASS_LIMIT = 16

/** A failure that the outbox may defer instead of retrying immediately. */
function isBackoffFailure(error: unknown): boolean {
  return (
    error instanceof OutboxClockHeldError || error instanceof OutboxDeadlineExpiredError
  )
}

/** Persisted envelope-level deadline, falling back to the command payload. */
function envelopeDeadline(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const record = raw as Record<string, unknown>
  if (typeof record.deadline === 'string' && record.deadline.length > 0) {
    return record.deadline
  }
  const payload = record.payload
  if (typeof payload !== 'object' || payload === null) return undefined
  const nested = (payload as Record<string, unknown>).deadline
  return typeof nested === 'string' && nested.length > 0 ? nested : undefined
}

interface AckWaiter {
  readonly connectionId: number
  settle(outcome: AckOutcome): void
}

function nowIso(): string {
  return new Date().toISOString()
}

export interface OutboundDeps {
  readonly store: StoreService
  readonly registry: ConnectionRegistry
  readonly admission: AdmissionGate
  readonly logger: SecureTransportLogger
  readonly ackTimeoutMs: number
  readonly emitDelivery: (event: DeliveryEvent) => void
  /** Non-retreating clock guard; defaults to the store's single guard. */
  readonly clock?: ClockGuardPort
}

export class OutboundDispatcher {
  readonly #store: StoreService
  readonly #registry: ConnectionRegistry
  readonly #admission: AdmissionGate
  readonly #logger: SecureTransportLogger
  readonly #ackTimeoutMs: number
  readonly #emitDelivery: (event: DeliveryEvent) => void
  readonly #clock: ClockGuardPort
  readonly #waiters = new Map<string, AckWaiter>()
  readonly #volatileQueue: { connection: SecureConnection; envelope: EnvelopeV2 }[] = []
  #volatileScheduled = false
  #draining = false
  #stopped = false

  constructor(deps: OutboundDeps) {
    this.#store = deps.store
    this.#registry = deps.registry
    this.#admission = deps.admission
    this.#logger = deps.logger
    this.#ackTimeoutMs = deps.ackTimeoutMs
    this.#emitDelivery = deps.emitDelivery
    this.#clock = deps.clock ?? deps.store.clock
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
    if (!this.#businessAllowed(deviceId)) return false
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
      if (!this.#businessAllowed(entry.connection.deviceId)) continue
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
    if (
      connection === undefined ||
      connection.phase !== 'active' ||
      !this.#businessAllowed(deviceId)
    ) {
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
    if (
      connection === undefined ||
      connection.phase !== 'active' ||
      !this.#businessAllowed(deviceId)
    ) {
      return undefined
    }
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
   * a v1 envelope is appended to the legacy topic, where the drain isolates it
   * as `legacy_unverified` instead of promoting it.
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

  /**
   * v1 compatibility: isolate pending `transport.envelope` rows instead of
   * delivering them. The bridge stays (a late v1 author does not crash), but
   * an unverified row is never promoted under the current approval.
   */
  async drainLegacyOutbox(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped) return undefined
    const quarantined = this.#store.outbox.quarantine(
      TRANSPORT_OUTBOX_TOPIC,
      'LEGACY_OUTBOX_UNVERIFIED',
    )
    if (quarantined > 0) {
      this.#logger.warn('[starhive-transport] isolated unverified v1 outbox rows', {
        topic: TRANSPORT_OUTBOX_TOPIC,
        rows: quarantined,
      })
    }
    return { sent: 0, failed: 0 }
  }

  /** Deliver pending v2 outbox rows once; rows stay pending until acked. */
  async drainOutbox(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped || this.#draining) return undefined
    this.#draining = true
    try {
      let sent = 0
      let failed = 0
      // A pass stops at the store's batch limit even when every selected row
      // was just deferred. Repeat while deferrals were recorded: the deferred
      // rows are now excluded by `next_attempt_at`, so rows behind them
      // (reconcile/result/receipt/heartbeat) are selected in the same call.
      for (let pass = 0; pass < OUTBOX_DRAIN_PASS_LIMIT; pass += 1) {
        let deferred = 0
        const result = await this.#store.outbox.drain(
          async (event) => {
            try {
              await this.#deliverOutbox(event)
            } catch (error) {
              if (isBackoffFailure(error)) deferred += 1
              throw error
            }
          },
          { topic: TRANSPORT_V2_OUTBOX_TOPIC, limit: OUTBOX_DRAIN_BATCH },
        )
        sent += result.sent
        failed += result.failed
        if (deferred === 0) break
      }
      return { sent, failed }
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
    // Gate at the actual delivery boundary: a row queued before the clock went
    // unsafe must not be sent after the pause, while recovery frames still flow.
    //
    // Granularity: the fence window is per new-command frame, not per drain
    // pass. Exempt recovery frames never touch the guard, so a paused clock can
    // still drain reconcile/result rows in the same batch; each new command
    // opens its own independent `assertSafe` window and closes it in `finally`,
    // so a kill between a detected rollback and `settle` leaves the fence
    // durable and startup pauses with `FENCE_UNCLEARED`.
    let fenceOpen = false
    try {
      if (!CLOCK_EXEMPT_DELIVERY_TYPES.has(envelopeType)) {
        const securityMs = this.#assertClockSafe(envelopeType)
        fenceOpen = true
        this.#assertBeforeDeadline(envelopeType, record.envelope, securityMs)
      }
      if (connection === undefined || connection.phase !== 'active') {
        throw new Error(`device ${deviceId} is not active`)
      }
      // Re-read the admission fact instead of trusting the connection cache: a
      // result-only/business-closed identity must not receive queued work.
      if (!this.#businessAllowed(deviceId)) {
        throw new Error(`device ${deviceId} is no longer admitted for business delivery`)
      }
      if (!maintenance) {
        // The approval epoch is an anti-replay echo, not authorization. A row
        // authored while the device was offline carries a placeholder revision
        // and is bound to the live authenticated connection here.
        const parsedNode = parseEnvelopeV2(record.envelope)
        if (
          parsedNode.ok &&
          parsedNode.envelope.admissionRevision !== connection.approvalRevision
        ) {
          wire = {
            ...parsedNode.envelope,
            admissionRevision: connection.approvalRevision,
          } as unknown as WireEnvelope
        }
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
    } finally {
      // Only an actually opened window may be closed: a pre-existing startup
      // fence must not be cleared by a delivery that was held before it ran.
      if (fenceOpen) {
        this.#clock.settle(`transport.outbox.deliver.${envelopeType}`)
      }
    }
  }

  /**
   * Open the in-flight fence for one new-command delivery.
   *
   * `assertSafe` (not `assertStillSafe`) is used because delivery is not inside
   * a business transaction: the fence and watermark commit in their own
   * transaction before the frame is written, and {@link ClockGuardPort.settle}
   * closes it after delivery (including failures). A kill in between therefore
   * survives as `FENCE_UNCLEARED` instead of losing a detection. Clock-exempt
   * recovery frames never reach this method.
   */
  #assertClockSafe(envelopeType: string): number {
    try {
      return this.#clock.assertSafe(`transport.outbox.deliver.${envelopeType}`)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new OutboxClockHeldError(envelopeType, error.reason)
      }
      throw error
    }
  }

  /**
   * Never write a new command once its deadline passed. The business layer's
   * own deadline path (e.g. task `stalled`) then owns the terminal state,
   * matching the pre-existing expiry semantics.
   */
  #assertBeforeDeadline(
    envelopeType: string,
    rawEnvelope: unknown,
    securityMs: number,
  ): void {
    const deadline = envelopeDeadline(rawEnvelope)
    if (deadline === undefined) return
    const deadlineMs = Date.parse(deadline)
    if (Number.isNaN(deadlineMs)) return
    if (deadlineMs <= securityMs) {
      throw new OutboxDeadlineExpiredError(envelopeType, deadline)
    }
  }

  /**
   * Fresh admission check for outbound delivery. Missing/revoked decisions and
   * result-only/business-closed scopes all fail closed; this is independent of
   * the connection's cached `decision`.
   */
  #businessAllowed(deviceId: string | undefined): boolean {
    if (deviceId === undefined) return false
    const decision = this.#admission.lookup(deviceId)
    if (decision === undefined) return false
    if (decision.approvalState === 'rejected' || decision.approvalState === 'revoked') {
      return false
    }
    return !isBusinessClosed(decision)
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
