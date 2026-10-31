/**
 * control-side transport gateway (docs/21 §1.1, §4.2).
 *
 * Responsibilities in M1:
 *   - a dedicated WS listener with a Bearer-token handshake;
 *   - envelope validation via `parseEnvelope` (invalid → structured reject,
 *     connection stays open) and an in-memory device registry fed by
 *     `device.register` / `device.heartbeat`, surfaced as `onDeviceSeen` events;
 *   - inbound business envelopes persisted to the control inbox **before** the
 *     ack (duplicate messageId → `duplicate: true`, never dispatched twice),
 *     with handlers registered via `onInbound`;
 *   - at-least-once outbound delivery: consume this plugin's
 *     `transport.envelope` topic from `starhive.store`'s outbox, send to the
 *     device's live socket, wait for its `transport.ack`, then mark the row
 *     done. Offline devices and ack timeouts leave the row pending.
 *     `onDelivered` reports `sent`/`acked` progress so the tasks domain can
 *     advance its own delivery state.
 *
 * An ack here is **delivery evidence only** (accepted ≠ done, docs/21 §4.2):
 * business completion is a `task.receipt` handled by the tasks domain.
 *
 * M3 adds the tty relay: inbound `tty.stream` batches are validated by the
 * contracts parser, then handed opaquely to {@link TtyRelay} and acked. They do
 * not enter the durable inbox (terminal bytes are high-volume and ephemeral),
 * but a bounded messageId window keeps retransmits from duplicating frames.
 * Terminal consumers must never be on the synchronous control path: push
 * delivery is scheduled on the low-priority queue.
 *
 * Not here: provisioning tokens and tty permissions (core-policy owns those).
 *
 * @module @starhive/control/transport/gateway
 */
import type { IncomingMessage } from 'node:http'
import {
  ENVELOPE_VERSION,
  deliveryClass,
  deviceIdSchema,
  envelopeSchema,
  newCorrelationId,
  newMessageId,
  parseEnvelope,
  type DeviceId,
  type Envelope,
  type EnvelopeOfType,
  type EnvelopeRejection,
  type EnvelopeV2,
  type EnvelopeType,
  type EventGap,
  type ReconcileRequestPayload,
  type ReconcileResponsePayload,
  type TtyStreamCursor,
  type TtyStreamPayload,
} from '@starhive/contracts'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { OutboxDrainResult, OutboxEvent, StoreService } from '../core/store/index.js'
import {
  resolveTransportConfig,
  type Config,
  type ResolvedTransportConfig,
} from './config.js'
import { TransportInbox } from './inbox.js'
import {
  extractMessageId,
  isTransportControlFrame,
  type TransportControlFrame,
} from './protocol.js'
import {
  ReconcileTracker,
  type TrackedCursorView,
} from './reconcile.js'
import {
  TtyRelay,
  type TtyRelayListener,
  type TtyRelayReadResult,
  type TtyRelayStreamView,
} from './tty-relay.js'

/** Outbox topic owned by this plugin. */
export const TRANSPORT_OUTBOX_TOPIC = 'transport.envelope'

/**
 * Outbox priority for control messages that steer a live terminal (docs/21
 * §4.4: control messages outrank bulk traffic). Bulk task dispatch stays at 0.
 */
export const TRANSPORT_CONTROL_PRIORITY = 10

/** Payload persisted in the shared outbox for one outbound envelope. */
export interface TransportOutboxPayload {
  readonly deviceId: DeviceId
  readonly envelope: Envelope
}

/** Minimal logger surface so tests can stay silent and the plugin bridges Cordis. */
export interface TransportLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

const NOOP_LOGGER: TransportLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** One accepted WS connection; `deviceId` is bound by `device.register`. */
export interface DeviceConnection {
  readonly connectionId: number
  readonly socket: WebSocket
  readonly connectedAt: string
  deviceId?: DeviceId
  lastSeenAt: string
  capabilities: Record<string, unknown>
}

export interface LegacyTransportServerOptions extends Config {
  readonly store: StoreService
  logger?: TransportLogger
  /** Test seam: override the low-priority tty relay scheduler. */
  readonly ttyScheduleFlush?: (flush: () => void) => void
}

/** A device sighting derived from a register or heartbeat (devices persistence). */
export interface DeviceSeenEvent {
  readonly type: 'device.seen'
  readonly deviceId: DeviceId
  readonly capabilities: Record<string, unknown>
  readonly lastSeenAt: string
  readonly connectionId: number
}

/** A newer connection took over an already-registered deviceId. */
export interface DeviceSupersededEvent {
  readonly type: 'device.superseded'
  readonly deviceId: DeviceId
  /** The connection that is now authoritative for the device. */
  readonly connectionId: number
  readonly previousConnectionId: number
  readonly lastSeenAt: string
}

export type DeviceEvent = DeviceSeenEvent | DeviceSupersededEvent
export type DeviceEventListener = (event: DeviceEvent) => void

/** How the node acknowledged one outbound envelope. */
export type DeliveryAckResult = 'ack' | 'duplicate_ack'

/** Common fields of a delivery observation (docs/21 §4.2). */
export interface DeliveryEventBase {
  /** The shared-outbox row that carried this envelope. */
  readonly outboxRowId: number
  readonly deviceId: DeviceId
  readonly envelopeType: EnvelopeType
  readonly messageId: string
  readonly at: string
}

/** The envelope was handed to a live socket; delivery is still unconfirmed. */
export interface DeliverySentEvent extends DeliveryEventBase {
  readonly phase: 'sent'
}

/** The node durably accepted the envelope and acked it. */
export interface DeliveryAckedEvent extends DeliveryEventBase {
  readonly phase: 'acked'
  readonly result: DeliveryAckResult
}

/**
 * Outbound delivery progress emitted by the drain loop.
 *
 * `sent` fires once per attempt, right before the frame hits the socket;
 * `acked` fires only after the node's `transport.ack`. Failed attempts emit no
 * `acked` event and leave the row pending for retry.
 */
export type DeliveryEvent = DeliverySentEvent | DeliveryAckedEvent
export type DeliveryEventListener = (event: DeliveryEvent) => void

type AckOutcome = DeliveryAckResult | null

/**
 * Envelope types with business meaning; register/heartbeat stay ephemeral and
 * `tty.stream` is relayed opaquely (it never reaches a domain handler).
 */
export type InboundEnvelopeType = Exclude<
  EnvelopeType,
  'device.register' | 'device.heartbeat' | 'tty.stream'
>

/** Handler for one inbound business envelope type. */
export type InboundHandler<T extends InboundEnvelopeType = InboundEnvelopeType> = (
  envelope: EnvelopeOfType<T>,
) => void | Promise<void>

type AnyInboundHandler = (envelope: Envelope) => void | Promise<void>

type InboundEnvelope = Extract<Envelope, { type: InboundEnvelopeType }>

interface AckWaiter {
  readonly connectionId: number
  settle(outcome: AckOutcome): void
}

function nowIso(): string {
  return new Date().toISOString()
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

function parseOutboxPayload(payload: unknown): TransportOutboxPayload {
  if (typeof payload !== 'object' || payload === null) {
    throw new Error('transport outbox payload must be an object')
  }
  const record = payload as Record<string, unknown>
  const deviceId = deviceIdSchema.safeParse(record.deviceId)
  if (!deviceId.success) {
    throw new Error('transport outbox payload has an invalid deviceId')
  }
  const envelope = envelopeSchema.safeParse(record.envelope)
  if (!envelope.success) {
    throw new Error('transport outbox payload has an invalid envelope')
  }
  return { deviceId: deviceId.data, envelope: envelope.data }
}

/** `sync.reconcile` is a request when it asks for ranges. */
function isReconcileRequest(
  payload: ReconcileRequestPayload | ReconcileResponsePayload,
): payload is ReconcileRequestPayload {
  return 'streams' in payload
}

/**
 * Legacy v1 token gateway: the single owner of control's node-facing WS
 * connections before the mTLS `ControlTransportServer`. Kept only so migration
 * harnesses can recognise the old assembly; no new behaviour lands here.
 *
 * The JSON envelope is the only cross-process contract; the registry and its
 * `lastSeenAt` are process-local until the devices domain persists them (M1).
 */
export class LegacyTransportServer {
  readonly store: StoreService
  readonly config: ResolvedTransportConfig
  /** v1 wire contract; the secure gateway advertises 2. */
  readonly ttyProtocol = 1 as const
  /** Pull/push terminal relay; opaque to frame contents (docs/21 §4.4). */
  readonly ttyRelay: TtyRelay

  readonly #logger: TransportLogger
  readonly #inbox: TransportInbox
  readonly #reconcile = new ReconcileTracker()
  readonly #connections = new Map<number, DeviceConnection>()
  readonly #byDevice = new Map<DeviceId, DeviceConnection>()
  readonly #waiters = new Map<string, AckWaiter>()
  readonly #deviceListeners = new Set<DeviceEventListener>()
  readonly #deliveryListeners = new Set<DeliveryEventListener>()
  readonly #inboundHandlers = new Map<InboundEnvelopeType, Set<AnyInboundHandler>>()
  /** Recent tty.stream messageIds; the stream is ephemeral, not inbox-persisted. */
  readonly #recentTty = new Map<string, true>()

  #wss: WebSocketServer | null = null
  #drainTimer: ReturnType<typeof setInterval> | null = null
  #nextConnectionId = 1
  #draining = false
  #stopped = false

  constructor(options: LegacyTransportServerOptions) {
    this.store = options.store
    this.config = resolveTransportConfig(options)
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#inbox = new TransportInbox(options.store)
    this.ttyRelay = new TtyRelay({
      maxFramesPerStream: this.config.ttyBufferFrames,
      maxPendingFrames: this.config.ttySubscriberBacklog,
      ...(options.ttyScheduleFlush === undefined
        ? {}
        : { scheduleFlush: options.ttyScheduleFlush }),
    })
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /** Bind the listener (idempotent), then start the outbox retry timer. */
  async start(): Promise<void> {
    if (this.#wss !== null) return
    this.#stopped = false

    const wss = new WebSocketServer({
      host: this.config.host,
      port: this.config.port,
      ...(this.config.path.length > 0 ? { path: this.config.path } : {}),
      verifyClient: (info: {
        origin: string
        secure: boolean
        req: IncomingMessage
      }) => this.isAuthorized(info.req.headers.authorization),
    })
    this.#wss = wss
    wss.on('connection', (socket) => this.handleConnection(socket))
    wss.on('error', (error) => this.#logger.error('[starhive-transport] server error', error))

    await new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        wss.off('error', onError)
        resolve()
      }
      const onError = (error: Error): void => {
        wss.off('listening', onListening)
        reject(error)
      }
      wss.once('listening', onListening)
      wss.once('error', onError)
    }).catch(async (error: unknown) => {
      await this.stop()
      throw error
    })

    if (this.config.drainIntervalMs > 0) {
      this.#drainTimer = setInterval(() => {
        void this.drain()
      }, this.config.drainIntervalMs)
      this.#drainTimer.unref?.()
    }

    // Retry anything a previous process left pending.
    void this.drain()
  }

  /** Close sockets and the listener; pending deliveries stay in the outbox. */
  async stop(): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true

    if (this.#drainTimer !== null) {
      clearInterval(this.#drainTimer)
      this.#drainTimer = null
    }

    for (const waiter of [...this.#waiters.values()]) waiter.settle(null)
    this.ttyRelay.clear()

    const wss = this.#wss
    this.#wss = null
    if (wss !== null) {
      for (const connection of this.#connections.values()) {
        connection.socket.terminate()
      }
      this.#connections.clear()
      this.#byDevice.clear()
      await new Promise<void>((resolve) => {
        wss.close(() => resolve())
      })
    }
  }

  // -------------------------------------------------------------------------
  // diagnostics
  // -------------------------------------------------------------------------

  /** Bound port (resolved after `start()`); useful with `port: 0` in tests. */
  get port(): number | undefined {
    const address = this.#wss?.address()
    return typeof address === 'object' && address !== null ? address.port : undefined
  }

  /** `ws://host:port/path` of the live listener. */
  get url(): string {
    const port = this.port
    if (port === undefined) throw new Error('transport gateway is not listening')
    return `ws://${this.config.host}:${port}${this.config.path}`
  }

  /** Current registry snapshot (one entry per registered device). */
  listDevices(): DeviceConnection[] {
    return [...this.#byDevice.values()]
  }

  /** Registry lookup used by tests and by future domains via `TransportService`. */
  getDevice(deviceId: string): DeviceConnection | undefined {
    return this.#byDevice.get(deviceId as DeviceId)
  }

  // -------------------------------------------------------------------------
  // subscriptions
  // -------------------------------------------------------------------------

  /**
   * Subscribe to device liveness events (docs/21 §1.1 devices dependency).
   *
   * A `device.seen` event is emitted on every authoritative register and
   * heartbeat; a `device.superseded` event precedes the `device.seen` of a
   * register that took over an already-connected deviceId. Returns an
   * unsubscribe function.
   */
  onDeviceSeen(listener: DeviceEventListener): () => void {
    this.#deviceListeners.add(listener)
    return () => {
      this.#deviceListeners.delete(listener)
    }
  }

  /**
   * Subscribe to outbound delivery progress (docs/21 §4.2).
   *
   * Emits `sent` before an envelope is written to a live socket and `acked`
   * after the node's `transport.ack` (with `duplicate_ack` when the node had
   * already persisted that messageId). Offline devices, send failures, rejects
   * and ack timeouts never emit `acked`; their rows stay pending for retry.
   * Returns an unsubscribe function.
   */
  onDelivered(listener: DeliveryEventListener): () => void {
    this.#deliveryListeners.add(listener)
    return () => {
      this.#deliveryListeners.delete(listener)
    }
  }

  /**
   * Register a handler for inbound business envelopes.
   *
   * The envelope is already durable in the control inbox when the handler runs,
   * and the transport ack has been sent. A duplicate messageId is acked with
   * `duplicate: true` and is never dispatched again; handler failures mark the
   * inbox row `failed` (delivery itself stays acked). Returns an unsubscribe
   * function.
   */
  onInbound<T extends InboundEnvelopeType>(
    type: T,
    handler: InboundHandler<T>,
  ): () => void {
    const wrapped = handler as AnyInboundHandler
    const set = this.#inboundHandlers.get(type) ?? new Set<AnyInboundHandler>()
    set.add(wrapped)
    this.#inboundHandlers.set(type, set)
    return () => {
      set.delete(wrapped)
      if (set.size === 0) this.#inboundHandlers.delete(type)
    }
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  /**
   * Persist an outbound envelope in the shared outbox (one transaction) and
   * kick the drain loop. Returns the outbox row id.
   *
   * `priority` is forwarded to the outbox; control messages that steer a live
   * terminal use {@link TRANSPORT_CONTROL_PRIORITY} so they overtake bulk work.
   * Delivery is attempted immediately when the device is connected; otherwise
   * the row stays pending until a later drain pass (or a reconnect).
   */
  sendToDevice(
    deviceId: string,
    envelope: Envelope,
    options: { readonly priority?: number } = {},
  ): number {
    const target = parseOutboxPayload({ deviceId, envelope })
    const rowId = this.store.withTx(() =>
      this.store.outbox.append({
        topic: TRANSPORT_OUTBOX_TOPIC,
        payload: target,
        ...(options.priority === undefined ? {} : { priority: options.priority }),
      }),
    )
    void this.drain()
    return rowId
  }

  /**
   * Volatile send: write to the live socket only, never into the outbox.
   * tty bytes/attachment control use this path; a disconnect drops the frame.
   */
  sendVolatileToDevice(deviceId: string, envelope: Envelope | EnvelopeV2): boolean {
    if ((envelope as { v?: unknown }).v === 2) {
      throw new Error('v1 transport cannot send a v2 envelope')
    }
    if (
      envelope.type !== 'tty.attach' &&
      envelope.type !== 'tty.input' &&
      envelope.type !== 'tty.control'
    ) {
      throw new Error(`sendVolatileToDevice() rejects type ${envelope.type}`)
    }
    const connection = this.#byDevice.get(deviceId as DeviceId)
    if (connection === undefined || connection.socket.readyState !== WebSocket.OPEN) {
      return false
    }
    try {
      connection.socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      this.#logger.warn('[starhive-transport] volatile send failed', {
        type: envelope.type,
        error: error instanceof Error ? error.name : 'unknown',
      })
      return false
    }
  }

  // -------------------------------------------------------------------------
  // tty relay (docs/21 §4.4)
  // -------------------------------------------------------------------------

  /** Push subscription to one device stream; returns the unsubscribe handle. */
  subscribeTty(
    deviceId: string,
    streamId: string,
    listener: TtyRelayListener,
  ): () => void {
    return this.ttyRelay.subscribe(deviceId, streamId, listener)
  }

  /** Pull buffered frames after `cursor` (M3 browser polling). */
  readTty(
    deviceId: string,
    streamId: string,
    cursor?: TtyStreamCursor,
  ): TtyRelayReadResult {
    return this.ttyRelay.read(deviceId, streamId, cursor)
  }

  /** Known terminal streams (diagnostics / tty sessions projection). */
  listTtyStreams(deviceId?: string): TtyRelayStreamView[] {
    return this.ttyRelay.listStreams(deviceId)
  }

  // -------------------------------------------------------------------------
  // reconcile (docs/21 §4.2)
  // -------------------------------------------------------------------------

  /**
   * Ask a connected device to re-read every tracked stream from its cursor.
   *
   * Called automatically when a device registers on a new connection. Returns
   * the outbox row id, or `undefined` when reconcile is disabled, the device
   * has no tracked streams, or it is offline.
   */
  requestReconcile(deviceId: string): number | undefined {
    if (!this.config.reconcileEnabled) return undefined
    const device = deviceIdSchema.safeParse(deviceId)
    if (!device.success) return undefined
    const connection = this.#byDevice.get(device.data)
    if (connection === undefined || connection.socket.readyState !== WebSocket.OPEN) {
      return undefined
    }
    const streams = this.#reconcile.pendingRequests(device.data)
    if (streams.length === 0) return undefined

    const envelope = envelopeSchema.parse({
      v: ENVELOPE_VERSION,
      type: 'sync.reconcile',
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(),
      payload: {
        streams,
        maxEvents: this.config.reconcileMaxEvents,
      },
    }) as EnvelopeOfType<'sync.reconcile'>
    this.#logger.info('[starhive-transport] reconcile requested', {
      deviceId: device.data,
      streams: streams.length,
    })
    return this.sendToDevice(device.data, envelope)
  }

  /** Last durably received cursor per stream for one device (diagnostics). */
  getReconcileCursors(deviceId: string): TrackedCursorView[] {
    const device = deviceIdSchema.safeParse(deviceId)
    return device.success ? this.#reconcile.listCursors(device.data) : []
  }

  /** Explicit holes reported by reconcile for one device (diagnostics). */
  getReconcileGaps(deviceId: string): EventGap[] {
    const device = deviceIdSchema.safeParse(deviceId)
    return device.success ? this.#reconcile.getGaps(device.data) : []
  }

  /**
   * Deliver pending outbox rows once. Only this plugin's `transport.envelope`
   * topic is consumed; other domains' rows are left untouched (no throw, no
   * attempt growth). Each row is either marked done (device acked) or left
   * pending (offline, timeout, rejection) with an incremented attempt count.
   * Concurrent calls are coalesced.
   */
  async drain(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped || this.#draining) return undefined
    this.#draining = true
    try {
      return await this.store.outbox.drain((event) => this.deliver(event), {
        limit: this.config.drainBatchSize,
        topic: TRANSPORT_OUTBOX_TOPIC,
      })
    } catch (error) {
      this.#logger.warn('[starhive-transport] outbox drain failed', error)
      return undefined
    } finally {
      this.#draining = false
    }
  }

  private async deliver(event: OutboxEvent): Promise<void> {
    if (event.topic !== TRANSPORT_OUTBOX_TOPIC) {
      // Defensive invariant: the topic filter above should make this unreachable.
      throw new Error(`starhive-transport cannot drain outbox topic "${event.topic}"`)
    }
    const { deviceId, envelope } = parseOutboxPayload(event.payload)
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined || connection.socket.readyState !== WebSocket.OPEN) {
      throw new Error(`device ${deviceId} is not connected`)
    }
    const outcome = await this.awaitAck(connection, deviceId, event, envelope)
    if (outcome === null) {
      throw new Error(
        `device ${deviceId} did not acknowledge ${envelope.messageId} within ${this.config.ackTimeoutMs}ms`,
      )
    }
    this.emitDeliveryEvent({
      phase: 'acked',
      outboxRowId: event.id,
      deviceId,
      envelopeType: envelope.type,
      messageId: envelope.messageId,
      result: outcome,
      at: nowIso(),
    })
  }

  private awaitAck(
    connection: DeviceConnection,
    deviceId: DeviceId,
    event: OutboxEvent,
    envelope: Envelope,
  ): Promise<AckOutcome> {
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
      const timer = setTimeout(() => settle(null), this.config.ackTimeoutMs)
      timer.unref?.()
      this.#waiters.set(key, { connectionId: connection.connectionId, settle })

      // `sent` means "handed to a live socket", not "delivered": emit it before
      // the write so the observation order is always sent → (maybe) acked.
      this.emitDeliveryEvent({
        phase: 'sent',
        outboxRowId: event.id,
        deviceId,
        envelopeType: envelope.type,
        messageId: envelope.messageId,
        at: nowIso(),
      })
      try {
        connection.socket.send(JSON.stringify(envelope), (error) => {
          if (error !== undefined && error !== null) settle(null)
        })
      } catch (error) {
        this.#logger.warn('[starhive-transport] socket send failed', error)
        settle(null)
      }
    })
  }

  // -------------------------------------------------------------------------
  // inbound
  // -------------------------------------------------------------------------

  private isAuthorized(header: string | string[] | undefined): boolean {
    const value = Array.isArray(header) ? header[0] : header
    if (typeof value !== 'string') return false
    const match = /^Bearer\s+(.+)$/i.exec(value.trim())
    if (match === null) return false
    const token = match[1]
    return token !== undefined && this.config.tokens.includes(token)
  }

  private handleConnection(socket: WebSocket): void {
    const connection: DeviceConnection = {
      connectionId: this.#nextConnectionId++,
      socket,
      connectedAt: nowIso(),
      lastSeenAt: nowIso(),
      capabilities: {},
    }
    this.#connections.set(connection.connectionId, connection)

    socket.on('message', (data) => this.handleRawFrame(connection, data))
    socket.on('close', () => this.handleClose(connection))
    socket.on('error', (error) => {
      this.#logger.warn('[starhive-transport] websocket error', error)
    })
    this.#logger.info('[starhive-transport] connection accepted', {
      connectionId: connection.connectionId,
    })
  }

  private handleRawFrame(connection: DeviceConnection, data: RawData): void {
    const raw = parseJson(rawDataToString(data))

    // The node emits transport frames in reply to our own control frames
    // (e.g. it parses an ack as an invalid envelope); never feed those back.
    if (isTransportControlFrame(raw)) {
      this.handleControlFrame(connection, raw)
      return
    }

    const result = parseEnvelope(raw)
    if (!result.ok) {
      this.sendReject(connection.socket, result, extractMessageId(raw))
      return
    }

    const envelope = result.envelope
    connection.lastSeenAt = nowIso()

    if (envelope.type === 'device.register') {
      this.handleRegister(connection, envelope.payload)
      this.sendAck(connection.socket, envelope.messageId, false)
      return
    }
    if (envelope.type === 'device.heartbeat') {
      this.handleHeartbeat(connection, envelope.payload.deviceId)
      this.sendAck(connection.socket, envelope.messageId, false)
      return
    }

    // Terminal output is ephemeral: relay it opaquely and ack without growing
    // the durable inbox. A bounded messageId window keeps retransmits from
    // duplicating frames (the node retries when an ack is lost).
    if (envelope.type === 'tty.stream') {
      this.handleTtyStream(connection, envelope)
      return
    }

    // Business envelope: inbox-first durability, then ack (docs/21 §4.2). The
    // `duplicate` flag mirrors node-core; a duplicate is never dispatched again.
    const inserted = this.#inbox.insert(envelope)
    this.sendAck(connection.socket, envelope.messageId, !inserted)
    if (!inserted) {
      this.#logger.info('[starhive-transport] duplicate inbound message ignored', {
        messageId: envelope.messageId,
        type: envelope.type,
      })
      return
    }

    if (connection.deviceId !== undefined) {
      if (envelope.type === 'event.batch') {
        this.#reconcile.noteEventBatch(connection.deviceId, envelope.payload)
      } else if (envelope.type === 'sync.reconcile') {
        this.handleReconcileResponse(connection.deviceId, envelope)
      }
    }
    this.dispatchInbound(envelope)
  }

  private handleReconcileResponse(
    deviceId: DeviceId,
    envelope: EnvelopeOfType<'sync.reconcile'>,
  ): void {
    if (isReconcileRequest(envelope.payload)) return
    const events = this.#reconcile.applyResponse(deviceId, envelope.payload)
    if (envelope.payload.gaps !== undefined && envelope.payload.gaps.length > 0) {
      this.#logger.warn('[starhive-transport] reconcile reported gaps', {
        deviceId,
        gaps: envelope.payload.gaps,
      })
    }
    if (events.length === 0) return

    // Feed the backfilled events through the existing event.batch projection
    // chain. The reconcile response itself is already durable in the inbox, so
    // this synthetic envelope is not persisted a second time.
    const synthetic = envelopeSchema.parse({
      v: ENVELOPE_VERSION,
      type: 'event.batch',
      messageId: `reconcile:${envelope.messageId}`,
      correlationId: envelope.correlationId,
      sentAt: nowIso(),
      payload: { events },
    }) as EnvelopeOfType<'event.batch'>
    this.dispatchSyntheticEventBatch(synthetic)
  }

  private dispatchSyntheticEventBatch(envelope: EnvelopeOfType<'event.batch'>): void {
    const handlers = this.#inboundHandlers.get('event.batch')
    if (handlers === undefined || handlers.size === 0) return
    void (async () => {
      for (const handler of [...handlers]) {
        try {
          await handler(envelope)
        } catch (error) {
          this.#logger.error('[starhive-transport] reconciled event handler failed', {
            messageId: envelope.messageId,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }
    })()
  }

  private dispatchInbound(envelope: InboundEnvelope): void {
    const handlers = this.#inboundHandlers.get(envelope.type)
    if (handlers === undefined || handlers.size === 0) return
    void this.runInboundHandlers(envelope, [...handlers])
  }

  private async runInboundHandlers(
    envelope: InboundEnvelope,
    handlers: readonly AnyInboundHandler[],
  ): Promise<void> {
    try {
      for (const handler of handlers) await handler(envelope)
      this.#inbox.markProcessed(envelope.messageId)
    } catch (error) {
      this.#inbox.markFailed(envelope.messageId)
      this.#logger.error('[starhive-transport] inbound handler failed', {
        messageId: envelope.messageId,
        type: envelope.type,
        error,
      })
    }
  }

  private handleControlFrame(
    connection: DeviceConnection,
    frame: TransportControlFrame,
  ): void {
    if (frame.kind === 'transport.ack') {
      this.#waiters
        .get(`${connection.connectionId}:${frame.messageId}`)
        ?.settle(frame.duplicate === true ? 'duplicate_ack' : 'ack')
      return
    }

    // A reject for an in-flight delivery fails this attempt (row stays pending).
    const waiter = this.#waiters.get(`${connection.connectionId}:${frame.messageId ?? ''}`)
    if (waiter !== undefined) {
      waiter.settle(null)
      return
    }
    // Not ours (e.g. the node rejecting our transport.ack); ignore silently.
    this.#logger.info('[starhive-transport] ignored control frame', {
      connectionId: connection.connectionId,
      kind: frame.kind,
    })
  }

  private handleRegister(
    connection: DeviceConnection,
    payload: { deviceId: DeviceId; capabilities: Record<string, unknown> },
  ): void {
    const existing = this.#byDevice.get(payload.deviceId)
    if (existing !== undefined && existing !== connection) {
      this.#logger.warn('[starhive-transport] device re-registered on a new connection', {
        deviceId: payload.deviceId,
        previousConnectionId: existing.connectionId,
        connectionId: connection.connectionId,
      })
    }
    connection.deviceId = payload.deviceId
    connection.capabilities = payload.capabilities
    connection.lastSeenAt = nowIso()
    // Latest register wins: the registry always points at the newest connection.
    this.#byDevice.set(payload.deviceId, connection)

    if (existing !== undefined && existing !== connection) {
      this.emitDeviceEvent({
        type: 'device.superseded',
        deviceId: payload.deviceId,
        connectionId: connection.connectionId,
        previousConnectionId: existing.connectionId,
        lastSeenAt: connection.lastSeenAt,
      })
    }
    this.emitDeviceEvent({
      type: 'device.seen',
      deviceId: payload.deviceId,
      capabilities: payload.capabilities,
      lastSeenAt: connection.lastSeenAt,
      connectionId: connection.connectionId,
    })

    // A register on a new connection is the reconnect signal: backfill every
    // stream this device was projecting before the disconnect.
    if (this.#reconcile.noteConnection(payload.deviceId, connection.connectionId)) {
      this.requestReconcile(payload.deviceId)
    }

    this.#logger.info('[starhive-transport] device registered', {
      deviceId: payload.deviceId,
      connectionId: connection.connectionId,
    })
    // The device may have pending work queued while it was offline.
    void this.drain()
  }

  private handleHeartbeat(connection: DeviceConnection, deviceId: DeviceId): void {
    connection.lastSeenAt = nowIso()
    const registered = this.#byDevice.get(deviceId)
    if (registered === undefined) {
      this.#logger.warn('[starhive-transport] heartbeat before register', {
        deviceId,
        connectionId: connection.connectionId,
      })
      return
    }
    if (registered !== connection) {
      // A superseded connection must not refresh the device's liveness.
      this.#logger.warn('[starhive-transport] heartbeat from a superseded connection', {
        deviceId,
        connectionId: connection.connectionId,
        authoritativeConnectionId: registered.connectionId,
      })
      return
    }
    this.emitDeviceEvent({
      type: 'device.seen',
      deviceId,
      capabilities: connection.capabilities,
      lastSeenAt: connection.lastSeenAt,
      connectionId: connection.connectionId,
    })
  }

  private handleTtyStream(
    connection: DeviceConnection,
    envelope: EnvelopeOfType<'tty.stream'>,
  ): void {
    const deviceId = connection.deviceId
    if (deviceId === undefined) {
      this.#logger.warn('[starhive-transport] tty.stream before device.register', {
        connectionId: connection.connectionId,
        messageId: envelope.messageId,
      })
      // Acknowledge so the node does not retry forever; the frames are unusable
      // until the connection is bound to a device.
      this.sendAck(connection.socket, envelope.messageId, false)
      return
    }

    const duplicate = this.#noteTtyMessage(envelope.messageId)
    this.sendAck(connection.socket, envelope.messageId, duplicate)
    if (duplicate) return

    try {
      const result = this.ttyRelay.ingest(deviceId, envelope.payload)
      if (result.droppedFrames > 0) {
        // Relay-side instrumentation: the buffer bound was hit, consumers will
        // receive an explicit gap frame. Counted per stream and never silent.
        this.#logger.warn('[starhive-transport] tty relay dropped frames', {
          deviceId,
          streamId: result.streamId,
          droppedFrames: result.droppedFrames,
        })
      }
    } catch (error) {
      this.#logger.warn('[starhive-transport] tty relay ingest failed', {
        deviceId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  /** `true` when this messageId was already relayed (bounded FIFO window). */
  #noteTtyMessage(messageId: string): boolean {
    if (this.#recentTty.has(messageId)) return true
    this.#recentTty.set(messageId, true)
    while (this.#recentTty.size > this.config.ttyDedupeSize) {
      const oldest = this.#recentTty.keys().next()
      if (oldest.done === true) break
      this.#recentTty.delete(oldest.value)
    }
    return false
  }

  private emitDeviceEvent(event: DeviceEvent): void {
    for (const listener of [...this.#deviceListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.error('[starhive-transport] device event listener failed', error)
      }
    }
  }

  private emitDeliveryEvent(event: DeliveryEvent): void {
    for (const listener of [...this.#deliveryListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.error('[starhive-transport] delivery event listener failed', error)
      }
    }
  }

  private handleClose(connection: DeviceConnection): void {
    this.#connections.delete(connection.connectionId)
    if (
      connection.deviceId !== undefined &&
      this.#byDevice.get(connection.deviceId) === connection
    ) {
      this.#byDevice.delete(connection.deviceId)
    }
    for (const [key, waiter] of [...this.#waiters]) {
      if (waiter.connectionId === connection.connectionId) waiter.settle(null)
    }
    this.#logger.info('[starhive-transport] connection closed', {
      connectionId: connection.connectionId,
      deviceId: connection.deviceId,
    })
  }

  private sendAck(socket: WebSocket, messageId: string, duplicate: boolean): void {
    this.sendControl(socket, {
      kind: 'transport.ack',
      messageId,
      at: nowIso(),
      duplicate,
    })
  }

  private sendReject(
    socket: WebSocket,
    error: EnvelopeRejection,
    messageId: string | undefined,
  ): void {
    this.sendControl(socket, {
      kind: 'transport.reject',
      at: nowIso(),
      ...(messageId === undefined ? {} : { messageId }),
      error,
    })
  }

  private sendControl(socket: WebSocket, frame: TransportControlFrame): void {
    if (socket.readyState !== WebSocket.OPEN) {
      this.#logger.warn('[starhive-transport] control frame dropped (socket not open)', frame)
      return
    }
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      this.#logger.warn('[starhive-transport] control frame send failed', error)
    }
  }
}
