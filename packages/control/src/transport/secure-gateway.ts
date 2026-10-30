/**
 * Secure v2 transport gateway: TLS 1.3 mTLS listener + admission gate
 * (oracle-plan §2.2/§2.3/§5.2).
 *
 * The listener is `https.Server` + `ws` in `noServer` mode, so no WebSocket is
 * accepted before the TLS handshake presents a client certificate signed by the
 * control CA. At upgrade control additionally verifies:
 *
 *   - the URI SAN yields a deviceId;
 *   - the certificate is currently valid;
 *   - the device exists in the read-only {@link AdmissionProvider};
 *   - the registered SPKI/serial match (identity pinning).
 *
 * Business traffic is then gated by connection phase:
 *
 *   TLS authenticated → registered/quarantined → admitted → ready → active
 *
 * `pending` only accepts register, quarantine heartbeat and admission control.
 * Durable envelopes are rejected **before** the inbox unless a consumer is
 * registered; volatile envelopes never enter inbox/outbox. The business queue
 * and drainer do not start until consumers are marked ready and the node has
 * echoed a valid `device.ready`.
 *
 * @module @starhive/control/transport/secure-gateway
 */
import { readFileSync } from 'node:fs'
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https'
import { randomUUID } from 'node:crypto'
import type { Duplex } from 'node:stream'
import type { TLSSocket } from 'node:tls'
import {
  TTY_MAX_QUEUE_BYTES,
  deliveryClass,
  deviceIdSchema,
  envelopeSchema,
  envelopeV2Schema,
  isReconcileRequestPayload,
  messageDirection,
  newCorrelationId,
  newMessageId,
  parseEnvelopeV2,
  type AdmissionV2Payload,
  type DeliveryClass,
  type DeviceAdmissionPhase,
  type DeviceId,
  type Envelope,
  type EnvelopeType,
  type EnvelopeV2,
  type EnvelopeV2Type,
  type ReadyV2Payload,
  type TtyFrame,
  type TtyStreamCursor,
  type TtyStreamPayload,
} from '@starhive/contracts'
import { WebSocket, WebSocketServer, type RawData } from 'ws'
import type { OutboxDrainResult, OutboxEvent, StoreService } from '../core/store/index.js'
import {
  DurableInboxDrainer,
  type DurableConsumer,
  type DurableConsumerContext,
  type DurableDrainLogger,
} from './drain.js'
import {
  TRANSPORT_OUTBOX_TOPIC,
  type DeliveryEvent,
  type DeliveryEventListener,
  type DeviceEventListener,
  type InboundEnvelopeType,
  type InboundHandler,
} from './gateway.js'
import {
  TransportInbox,
  type DurableInboxRow,
} from './inbox.js'
import {
  commonNameFromCertificate,
  deviceIdFromCertificate,
  hasExtendedKeyUsage,
  isCertificateTimeValid,
  spkiSha256,
  type CertificateIdentity,
  type PkiPaths,
} from './pki.js'
import {
  TtyRelay,
  type TtyRelayListener,
  type TtyRelayReadResult,
  type TtyRelayStreamView,
} from './tty-relay.js'

/** Outbox topic owned by the secure gateway. */
export const TRANSPORT_V2_OUTBOX_TOPIC = 'transport.envelope.v2'

/**
 * Volatile send priority (oracle-plan §2.5): admission/ack/cancel/input control
 * outrank ordinary queries, which outrank tty output and metrics. The queue is
 * flushed in bounded batches so a bulk producer cannot starve control traffic.
 */
export const TRANSPORT_VOLATILE_PRIORITY_CONTROL = 10
export const TRANSPORT_VOLATILE_PRIORITY_NORMAL = 5
export const TRANSPORT_VOLATILE_PRIORITY_BULK = 0

/** Durable control (cancel/lifecycle) outranks bulk task/reconcile work. */
export function durablePriority(type: string): number {
  if (type === 'task.cancel' || type === 'agent.command') {
    return TRANSPORT_VOLATILE_PRIORITY_CONTROL
  }
  return 0
}

/** Fixed priority per volatile type; unknown types are ordinary. */
export function volatilePriority(type: string): number {
  if (type === 'tty.attach' || type === 'tty.input' || type === 'tty.control') {
    return TRANSPORT_VOLATILE_PRIORITY_CONTROL
  }
  if (type === 'tty.stream' || type === 'device.metrics') {
    return TRANSPORT_VOLATILE_PRIORITY_BULK
  }
  return TRANSPORT_VOLATILE_PRIORITY_NORMAL
}

/** Default duplicate-connection probe window. */
export const DEFAULT_DUPLICATE_PROBE_TIMEOUT_MS = 500

/** Approval state mirrored from the devices domain (read-only to transport). */
export type AdmissionApprovalState = 'pending' | 'approved' | 'rejected' | 'revoked'

/** One read-only approval decision supplied by the devices domain. */
export interface AdmissionDecision {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly approvalState: AdmissionApprovalState
  /** Registered SPKI (lowercase hex sha256); absent until control pins it. */
  readonly spkiSha256?: string
  /** Registered certificate serial; optional stricter pin. */
  readonly serial?: string
}

/**
 * Inverted dependency: transport never imports the devices domain. The owner
 * registers this provider at startup; missing/throwing provider fails closed.
 */
export interface AdmissionProvider {
  getAdmission(deviceId: string): AdmissionDecision | undefined
}

/** Lifecycle phase of one authenticated connection. */
export type SecureConnectionPhase =
  | 'tls'
  | 'quarantined'
  | 'admitted'
  | 'ready'
  | 'active'
  | 'disconnected'

/** Minimal logger surface (Cordis bridge / tests). */
export interface SecureTransportLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

const NOOP_LOGGER: SecureTransportLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Handler for one volatile inbound type; runs only on an active connection. */
export type VolatileEnvelopeHandler = (envelope: EnvelopeV2) => void | Promise<void>

/** Immutable peer facts extracted from the TLS client certificate. */
export interface SecurePeerIdentity extends CertificateIdentity {
  readonly tlsVersion: string
}

/** One accepted mTLS connection. */
export interface SecureConnection {
  readonly connectionId: number
  readonly socket: WebSocket
  readonly peer: SecurePeerIdentity
  readonly connectedAt: string
  deviceId?: DeviceId
  enrollmentId?: string
  /** Boot identity declared at register; heartbeats must not switch boots. */
  bootId?: string
  approvalRevision: number
  connectionEpoch?: string
  phase: SecureConnectionPhase
  decision?: AdmissionDecision
  registered: boolean
  /** Capabilities declared at register; v1 `device.seen` projections reuse them. */
  capabilities: Record<string, unknown>
  lastSeenAt: string
}

export interface SecureTransportOptions {
  readonly store: StoreService
  readonly pki: PkiPaths
  readonly admission?: AdmissionProvider | undefined
  readonly host: string
  readonly port: number
  readonly path: string
  readonly bootId?: string
  readonly logger?: SecureTransportLogger
  readonly duplicateProbeTimeoutMs?: number
  readonly ackTimeoutMs?: number
  /**
   * Outbound drain cadence. TaskService appends `transport.envelope` rows
   * directly to the shared outbox, so the secure gateway needs the same
   * periodic pump the v1 gateway had; 0 disables it (tests drive drain()).
   */
  readonly drainIntervalMs?: number
  /** Retained frames per stream (diagnostics/polling); bytes are capped too. */
  readonly ttyBufferFrames?: number
  readonly ttySubscriberBacklog?: number
}

/** A structured rejection sent before/without touching the inbox. */
export interface SecureRejection {
  readonly ok: false
  readonly code: string
  readonly message?: string
}

type AckOutcome = 'ack' | 'duplicate_ack' | null

interface RateWaiter {
  readonly connectionId: number
  settle(outcome: AckOutcome): void
}

function nowIso(): string {
  return new Date().toISOString()
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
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

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function isTransportControlFrame(
  value: unknown,
): value is { kind: 'transport.ack' | 'transport.reject'; messageId?: string; duplicate?: boolean } {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

function extractMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const messageId = (raw as Record<string, unknown>).messageId
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined
}

/**
 * Inbound direction, with the `sync.reconcile` request/response exception.
 *
 * The shared table types `sync.reconcile` as c2n because the request originates
 * on control; the response reuses the type on the way back.
 */
export function isInboundDirectionAllowed(
  type: EnvelopeV2Type,
  payload: unknown,
  inbound: 'c2n' | 'n2c',
): boolean {
  if (type === 'sync.reconcile') {
    const isRequest = isReconcileRequestPayload(payload)
    return inbound === 'n2c' ? !isRequest : isRequest
  }
  return messageDirection(type) === inbound
}

/** Dev plaintext fallback guard: explicit opt-in and loopback only. */
export function assertPlaintextLoopbackAllowed(options: {
  readonly allowPlaintextLoopback?: boolean
  readonly host: string
}): void {
  if (options.allowPlaintextLoopback !== true) {
    throw new Error('plaintext transport is disabled; enable allowPlaintextLoopback explicitly')
  }
  if (options.host !== '127.0.0.1' && options.host !== '::1' && options.host !== 'localhost') {
    throw new Error(`plaintext transport must bind loopback, got "${options.host}"`)
  }
}

export class SecureTransportGateway {
  readonly store: StoreService
  readonly bootId: string
  readonly inbox: TransportInbox
  readonly drainer: DurableInboxDrainer
  /** Pull/push terminal relay; never persisted and never decoded. */
  readonly ttyRelay: TtyRelay
  /** v2 tty wire contract (the api surface picks this over the v1 gateway). */
  readonly ttyProtocol = 2 as const

  readonly #pki: PkiPaths
  readonly #host: string
  readonly #port: number
  readonly #path: string
  readonly #logger: SecureTransportLogger
  readonly #probeTimeoutMs: number
  readonly #ackTimeoutMs: number
  readonly #connections = new Map<number, SecureConnection>()
  readonly #byDevice = new Map<string, SecureConnection>()
  readonly #waiters = new Map<string, RateWaiter>()
  readonly #volatileHandlers = new Map<EnvelopeV2Type, Set<VolatileEnvelopeHandler>>()
  readonly #recentTty = new Map<string, true>()
  readonly #volatileQueue: { connection: SecureConnection; envelope: EnvelopeV2 }[] = []
  readonly #deviceListeners = new Set<DeviceEventListener>()
  readonly #deliveryListeners = new Set<DeliveryEventListener>()
  readonly #inboundHandlers = new Map<InboundEnvelopeType, Set<(envelope: Envelope) => void | Promise<void>>>()
  #volatileScheduled = false

  #admission: AdmissionProvider | undefined
  #server: HttpsServer | null = null
  #wss: WebSocketServer | null = null
  #nextConnectionId = 1
  #consumersReady = false
  #stopped = false
  #drainTimer: ReturnType<typeof setInterval> | null = null
  #drainIntervalMs: number
  #draining = false
  #legacyDraining = false

  constructor(options: SecureTransportOptions) {
    this.store = options.store
    this.#pki = options.pki
    this.#admission = options.admission
    this.#host = options.host
    this.#port = options.port
    this.#path = options.path
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#probeTimeoutMs = options.duplicateProbeTimeoutMs ?? DEFAULT_DUPLICATE_PROBE_TIMEOUT_MS
    this.#ackTimeoutMs = options.ackTimeoutMs ?? 10_000
    this.#drainIntervalMs = options.drainIntervalMs ?? 250
    this.bootId = options.bootId ?? randomUUID()

    this.inbox = new TransportInbox(options.store)
    const drainLogger: DurableDrainLogger = {
      info: (message, meta) => this.#logger.info(message, meta),
      warn: (message, meta) => this.#logger.warn(message, meta),
      error: (message, meta) => this.#logger.error(message, meta),
    }
    this.ttyRelay = new TtyRelay({
      ...(options.ttyBufferFrames === undefined
        ? {}
        : { maxFramesPerStream: options.ttyBufferFrames }),
      ...(options.ttySubscriberBacklog === undefined
        ? {}
        : { maxPendingFrames: options.ttySubscriberBacklog }),
      maxBytesPerStream: TTY_MAX_QUEUE_BYTES,
      maxPendingBytes: TTY_MAX_QUEUE_BYTES,
    })
    this.drainer = new DurableInboxDrainer({
      inbox: this.inbox,
      bootId: this.bootId,
      logger: drainLogger,
    })
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.#server !== null) return
    this.#stopped = false
    if (this.#drainIntervalMs !== 0) {
      this.#drainTimer = setInterval(() => {
        if (this.#stopped || !this.#consumersReady) return
        void this.drain().catch((error: unknown) => {
          this.#logger.warn('[starhive-transport] outbox drain failed', {
            error: error instanceof Error ? error.name : 'unknown',
          })
        })
      }, this.#drainIntervalMs)
    }

    const server = createHttpsServer({
      key: readFileSync(this.#pki.serverKeyPath),
      cert: readFileSync(this.#pki.serverCertPath),
      ca: readFileSync(this.#pki.caCertPath),
      minVersion: 'TLSv1.3',
      maxVersion: 'TLSv1.3',
      requestCert: true,
      rejectUnauthorized: true,
    })
    server.on('request', (_req, res) => {
      res.statusCode = 404
      res.end('not found')
    })
    server.on('tlsClientError', (error) => {
      this.#logger.warn('[starhive-transport] TLS client rejected', {
        error: error.message,
      })
    })

    const wss = new WebSocketServer({ noServer: true })
    server.on('upgrade', (req, socket, head) => {
      this.#handleUpgrade(req, socket as Duplex, head, wss)
    })

    this.#server = server
    this.#wss = wss

    await new Promise<void>((resolve, reject) => {
      const onListening = (): void => {
        server.off('error', onError)
        resolve()
      }
      const onError = (error: Error): void => {
        server.off('listening', onListening)
        reject(error)
      }
      server.once('listening', onListening)
      server.once('error', onError)
      server.listen(this.#port, this.#host)
    })
  }

  async stop(): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#drainTimer !== null) {
      clearInterval(this.#drainTimer)
      this.#drainTimer = null
    }
    this.drainer.stop()
    for (const waiter of [...this.#waiters.values()]) waiter.settle(null)
    for (const connection of [...this.#connections.values()]) {
      try {
        connection.socket.terminate()
      } catch {
        // already closed
      }
    }
    this.#connections.clear()
    this.#byDevice.clear()

    const wss = this.#wss
    this.#wss = null
    if (wss !== null) await new Promise<void>((resolve) => wss.close(() => resolve()))
    const server = this.#server
    this.#server = null
    if (server !== null) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  get port(): number | undefined {
    const address = this.#server?.address()
    return typeof address === 'object' && address !== null ? address.port : undefined
  }

  get url(): string {
    const port = this.port
    if (port === undefined) throw new Error('secure transport gateway is not listening')
    return `wss://${this.#host}:${port}${this.#path}`
  }

  // -------------------------------------------------------------------------
  // admission provider
  // -------------------------------------------------------------------------

  /**
   * Install/replace the read-only approval provider. Replacing it re-evaluates
   * current connections; an absent provider makes every business path fail
   * closed.
   */
  setAdmissionProvider(provider: AdmissionProvider | undefined): void {
    this.#admission = provider
    if (provider === undefined) {
      for (const connection of [...this.#connections.values()]) {
        this.#rejectConnection(connection, 'ADMISSION_PROVIDER_UNAVAILABLE')
      }
    }
  }

  /** Mark the device's consumers ready; nothing drains before this call. */
  markConsumersReady(): void {
    if (this.#consumersReady) return
    this.#consumersReady = true
    this.drainer.markReady()
    // A node may have sent ready while consumers were still loading: re-send the
    // approved admission so it can echo readiness again.
    for (const connection of [...this.#connections.values()]) {
      if (connection.phase === 'admitted') this.#sendApprovedAdmission(connection, true)
    }
  }

  get consumersReady(): boolean {
    return this.#consumersReady
  }

  /**
   * Approval transaction committed by the devices domain. Mints a **new**
   * connection epoch and sends the approved admission.
   */
  notifyApproved(deviceId: string): boolean {
    const decision = this.#lookupAdmission(deviceId)
    if (decision === undefined || decision.approvalState !== 'approved') return false
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined) return false
    connection.decision = decision
    connection.approvalRevision = decision.approvalRevision
    if (connection.phase === 'quarantined' || connection.phase === 'admitted') {
      connection.phase = 'admitted'
      this.#sendApprovedAdmission(connection, false)
    }
    return true
  }

  /** Rejection/revocation closes the entry immediately. */
  notifyRevoked(deviceId: string, reasonCode = 'revoked'): boolean {
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined) return false
    this.#sendAdmission(connection, 'revoked', reasonCode)
    this.#rejectConnection(connection, 'DEVICE_REVOKED')
    return true
  }

  // -------------------------------------------------------------------------
  // subscriptions / durable consumers
  // -------------------------------------------------------------------------

  /** Register the single authoritative durable consumer for one type. */
  registerDurableConsumer(type: EnvelopeV2Type, consumer: DurableConsumer): void {
    if (!this.drainer.hasConsumer(type)) this.drainer.register(type, consumer)
  }

  /** Register a volatile (non-persisted) handler; active connections only. */
  onVolatile(type: EnvelopeV2Type, handler: VolatileEnvelopeHandler): () => void {
    const set = this.#volatileHandlers.get(type) ?? new Set<VolatileEnvelopeHandler>()
    set.add(handler)
    this.#volatileHandlers.set(type, set)
    return () => {
      set.delete(handler)
      if (set.size === 0) this.#volatileHandlers.delete(type)
    }
  }

  /**
   * v1 compatibility: register/heartbeat projections for the devices domain.
   *
   * A `device.seen` event fires on every authoritative register and heartbeat;
   * `device.superseded` fires only when an unresponsive connection was replaced.
   */
  onDeviceSeen(listener: DeviceEventListener): () => void {
    this.#deviceListeners.add(listener)
    return () => {
      this.#deviceListeners.delete(listener)
    }
  }

  /**
   * v1 compatibility: outbound delivery progress. The outbox row id correlation
   * is identical to the legacy gateway, so the tasks domain advances unchanged.
   */
  onDelivered(listener: DeliveryEventListener): () => void {
    this.#deliveryListeners.add(listener)
    return () => {
      this.#deliveryListeners.delete(listener)
    }
  }

  /**
   * v1 compatibility: dispatch inbound durable envelopes to domain handlers.
   *
   * The first registration for a type installs the single durable consumer;
   * the v2 envelope's payload is schema-identical to its v1 counterpart for
   * `task.receipt`, so the legacy handler contract still holds.
   */
  onInbound(
    type: InboundEnvelopeType,
    handler: InboundHandler,
  ): () => void {
    const set = this.#inboundHandlers.get(type) ?? new Set()
    set.add(handler as (envelope: Envelope) => void | Promise<void>)
    this.#inboundHandlers.set(type, set)
    if (!this.drainer.hasConsumer(type)) {
      this.registerDurableConsumer(type, (context) => this.#dispatchCompatInbound(context))
    }
    return () => {
      set.delete(handler as (envelope: Envelope) => void | Promise<void>)
      if (set.size === 0) this.#inboundHandlers.delete(type)
    }
  }

  /** v1 compatibility: registered devices only (same shape as the registry). */
  listDevices(): SecureConnection[] {
    return [...this.#byDevice.values()]
  }

  #dispatchCompatInbound(context: DurableConsumerContext): Promise<void> {
    const handlers = this.#inboundHandlers.get(context.row.type as InboundEnvelopeType)
    if (handlers === undefined || handlers.size === 0) return Promise.resolve()
    const envelope = context.row.envelope as unknown as Envelope
    return (async () => {
      for (const handler of [...handlers]) await handler(envelope)
    })()
  }

  /** Diagnostics: blocked rows (`recovery_required`, `legacy_unverified`). */
  listBlockedInbox(): DurableInboxRow[] {
    return this.inbox.listDurableBlocked()
  }

  /** Diagnostics: current phase keyed by deviceId (active only after ready). */
  listConnections(): { deviceId: string; phase: SecureConnectionPhase }[] {
    return [...this.#byDevice.entries()].map(([deviceId, connection]) => ({
      deviceId,
      phase: connection.phase,
    }))
  }

  getConnectionPhase(deviceId: string): SecureConnectionPhase {
    return this.#byDevice.get(deviceId)?.phase ?? 'disconnected'
  }

  getConnection(deviceId: string): SecureConnection | undefined {
    return this.#byDevice.get(deviceId)
  }

  /** Tty api port shape: only an active connection is addressable. */
  getDevice(deviceId: string): { readonly lastSeenAt: string } | undefined {
    const connection = this.#byDevice.get(deviceId)
    return connection?.phase === 'active' ? connection : undefined
  }

  /** Current admission epoch; attached tty sessions must match it. */
  getConnectionEpoch(deviceId: string): string | undefined {
    return this.#byDevice.get(deviceId)?.connectionEpoch
  }

  /** Approval revision formal v2 messages must echo. */
  getAdmissionRevision(deviceId: string): number | undefined {
    const connection = this.#byDevice.get(deviceId)
    return connection?.phase === 'active' ? connection.approvalRevision : undefined
  }

  /** Push subscription to one device stream; returns the unsubscribe handle. */
  subscribeTty(
    deviceId: string,
    streamId: string,
    listener: TtyRelayListener,
  ): () => void {
    return this.ttyRelay.subscribe(deviceId, streamId, listener)
  }

  /** Pull buffered frames after `cursor` (browser polling). */
  readTty(
    deviceId: string,
    streamId: string,
    cursor?: TtyStreamCursor,
  ): TtyRelayReadResult {
    return this.ttyRelay.read(deviceId, streamId, cursor)
  }

  listTtyStreams(deviceId?: string): TtyRelayStreamView[] {
    return this.ttyRelay.listStreams(deviceId)
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  /**
   * Volatile send: never persisted, never retried. Admission messages are
   * allowed pre-active; business volatile traffic requires `active`.
   */
  sendVolatile(deviceId: string, envelope: EnvelopeV2): boolean {
    if (deliveryClass(envelope.type) !== 'volatile') {
      throw new Error(`sendVolatile() rejects durable type ${envelope.type}`)
    }
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined || connection.socket.readyState !== WebSocket.OPEN) {
      return false
    }
    if (envelope.type !== 'device.admission' && connection.phase !== 'active') {
      throw new Error(`volatile ${envelope.type} requires an active connection`)
    }
    // Admission is handshake traffic: never queued behind terminal output.
    if (envelope.type === 'device.admission') {
      return this.#writeSocket(connection.socket, envelope)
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
      this.#writeSocket(entry.connection.socket, entry.envelope)
    }
    if (this.#volatileQueue.length > 0) this.#scheduleVolatileFlush()
  }

  /** Durable send: persist to the outbox, complete only on the peer's ack. */
  sendDurable(deviceId: string, envelope: EnvelopeV2): number {
    if (deliveryClass(envelope.type) !== 'durable') {
      throw new Error(`sendDurable() rejects volatile type ${envelope.type}`)
    }
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined || connection.phase !== 'active') {
      throw new Error(`device ${deviceId} is not active`)
    }
    const rowId = this.store.withTx(() =>
      this.store.outbox.append({
        topic: TRANSPORT_V2_OUTBOX_TOPIC,
        payload: { deviceId, envelope },
        priority: durablePriority(envelope.type),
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
    const rowId = this.store.withTx(() =>
      this.store.outbox.append({
        topic: TRANSPORT_OUTBOX_TOPIC,
        payload: { deviceId, envelope: legacy },
        ...(options.priority === undefined ? {} : { priority: options.priority }),
      }),
    )
    void this.drain()
    return rowId
  }

  /**
   * v1 compatibility: drain both durable topics once. The v1 task envelopes are
   * promoted to v2 and acked by the node's durable inbox.
   */
  async drain(): Promise<void> {
    await Promise.all([this.drainOutbox(), this.drainLegacyOutbox()])
  }

  /** Deliver pending v1 `transport.envelope` rows once (task dispatch/cancel). */
  async drainLegacyOutbox(): Promise<OutboxDrainResult | undefined> {
    if (this.#stopped || this.#legacyDraining) return undefined
    this.#legacyDraining = true
    try {
      return await this.store.outbox.drain((event) => this.#deliverLegacyOutbox(event), {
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
    const connection = this.#byDevice.get(deviceId)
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
      return await this.store.outbox.drain((event) => this.#deliverOutbox(event), {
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

  // -------------------------------------------------------------------------
  // upgrade / connection
  // -------------------------------------------------------------------------

  #handleUpgrade(
    req: import('node:http').IncomingMessage,
    socket: Duplex,
    head: Buffer,
    wss: WebSocketServer,
  ): void {
    const tlsSocket = req.socket as TLSSocket
    const certificate = tlsSocket.getPeerX509Certificate?.()
    if (certificate === undefined || certificate === null) {
      this.#refuseUpgrade(socket, 401, 'CLIENT_CERT_REQUIRED')
      return
    }
    if (!isCertificateTimeValid(certificate)) {
      this.#refuseUpgrade(socket, 403, 'CERTIFICATE_EXPIRED')
      return
    }
    if (!hasExtendedKeyUsage(certificate, 'clientAuth')) {
      this.#refuseUpgrade(socket, 403, 'EKU_MISMATCH')
      return
    }
    const rawDeviceId = deviceIdFromCertificate(certificate)
    if (rawDeviceId === undefined) {
      this.#refuseUpgrade(socket, 403, 'IDENTITY_MISMATCH')
      return
    }
    const parsedDeviceId = deviceIdSchema.safeParse(rawDeviceId)
    if (!parsedDeviceId.success) {
      this.#refuseUpgrade(socket, 403, 'IDENTITY_MISMATCH')
      return
    }
    const deviceId = parsedDeviceId.data
    // The CN is a second, independent binding to the same identity.
    if (commonNameFromCertificate(certificate) !== deviceId) {
      this.#refuseUpgrade(socket, 403, 'IDENTITY_MISMATCH')
      return
    }

    const decision = this.#lookupAdmission(deviceId)
    if (decision === undefined) {
      this.#refuseUpgrade(socket, 403, 'UNKNOWN_DEVICE')
      return
    }
    if (decision.approvalState === 'rejected' || decision.approvalState === 'revoked') {
      this.#refuseUpgrade(
        socket,
        403,
        decision.approvalState === 'rejected' ? 'DEVICE_REJECTED' : 'DEVICE_REVOKED',
      )
      return
    }

    const spki = spkiSha256(certificate)
    if (decision.spkiSha256 !== undefined && decision.spkiSha256 !== spki) {
      this.#refuseUpgrade(socket, 403, 'IDENTITY_MISMATCH')
      return
    }
    if (decision.serial !== undefined && decision.serial !== certificate.serialNumber) {
      this.#refuseUpgrade(socket, 403, 'IDENTITY_MISMATCH')
      return
    }

    const peer: SecurePeerIdentity = {
      subject: certificate.subject,
      serial: certificate.serialNumber,
      notBefore: new Date(certificate.validFrom).toISOString(),
      notAfter: new Date(certificate.validTo).toISOString(),
      spkiSha256: spki,
      deviceId,
      tlsVersion: tlsSocket.getProtocol() ?? 'unknown',
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      this.#handleConnection(ws, peer, decision)
    })
  }

  #refuseUpgrade(socket: Duplex, status: number, code: string): void {
    this.#logger.warn('[starhive-transport] upgrade refused', { status, code })
    const body = JSON.stringify({ ok: false, code })
    try {
      socket.write(
        `HTTP/1.1 ${status} Refused\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
      )
    } catch {
      // socket may already be gone
    }
    socket.destroy()
  }

  #handleConnection(
    socket: WebSocket,
    peer: SecurePeerIdentity,
    decision: AdmissionDecision,
  ): void {
    const connection: SecureConnection = {
      connectionId: this.#nextConnectionId++,
      socket,
      peer,
      connectedAt: nowIso(),
      lastSeenAt: nowIso(),
      approvalRevision: decision.approvalRevision,
      phase: 'tls',
      decision,
      registered: false,
      capabilities: {},
    }
    this.#connections.set(connection.connectionId, connection)
    socket.on('message', (data) => this.#handleRawFrame(connection, data))
    socket.on('close', () => this.#handleClose(connection))
    socket.on('error', (error) => {
      this.#logger.warn('[starhive-transport] websocket error', error)
    })
    this.#logger.info('[starhive-transport] TLS connection accepted', {
      connectionId: connection.connectionId,
      deviceId: peer.deviceId,
      tlsVersion: peer.tlsVersion,
    })
  }

  #handleRawFrame(connection: SecureConnection, data: RawData): void {
    const raw = parseJson(rawDataToString(data))

    if (isTransportControlFrame(raw)) {
      if (raw.kind === 'transport.ack') {
        this.#waiters
          .get(`${connection.connectionId}:${raw.messageId ?? ''}`)
          ?.settle(raw.duplicate === true ? 'duplicate_ack' : 'ack')
      } else {
        this.#waiters.get(`${connection.connectionId}:${raw.messageId ?? ''}`)?.settle(null)
      }
      return
    }

    const parsed = parseEnvelopeV2(raw)
    if (!parsed.ok) {
      this.#sendReject(connection, parsed.code, extractMessageId(raw))
      return
    }
    const envelope = parsed.envelope
    connection.lastSeenAt = nowIso()

    if (!isInboundDirectionAllowed(envelope.type, envelope.payload, 'n2c')) {
      this.#sendReject(connection, 'WRONG_DIRECTION', envelope.messageId)
      return
    }

    switch (envelope.type) {
      case 'device.register':
        this.#handleRegister(connection, envelope)
        return
      case 'device.heartbeat':
        this.#handleHeartbeat(connection, envelope)
        return
      case 'device.ready':
        this.#handleReady(connection, envelope)
        return
      default:
        break
    }

    // Admission gate: rejected before inbox/outbox/handler/reconcile.
    if (connection.phase !== 'active') {
      this.#sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (envelope.admissionRevision !== connection.approvalRevision) {
      this.#sendReject(connection, 'REVISION_CONFLICT', envelope.messageId)
      return
    }

    const delivery: DeliveryClass = deliveryClass(envelope.type)
    if (delivery === 'durable') {
      this.#handleDurable(connection, envelope)
    } else {
      this.#handleVolatile(connection, envelope)
    }
  }

  #handleRegister(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.register') return
    const payload = envelope.payload
    if (payload.deviceId !== connection.peer.deviceId) {
      this.#sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }
    const decision = this.#lookupAdmission(payload.deviceId)
    if (decision === undefined) {
      this.#sendReject(connection, 'UNKNOWN_DEVICE', envelope.messageId)
      this.#rejectConnection(connection, 'UNKNOWN_DEVICE')
      return
    }
    if (
      decision.enrollmentId.length > 0 &&
      payload.enrollmentId !== decision.enrollmentId
    ) {
      this.#sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }

    if (connection.registered && connection.deviceId !== undefined) {
      // A repeated register on the same socket only refreshes liveness.
      this.#sendAdmissionForState(connection)
      return
    }

    const existing = this.#byDevice.get(connection.deviceId ?? payload.deviceId)
    if (existing !== undefined && existing !== connection) {
      // Never let a later connection silently replace a healthy one.
      connection.deviceId = payload.deviceId
      this.#probeExisting(
        existing,
        () => {
          // Unresponsive: close the stale socket, then admit the newcomer.
          this.#logger.warn('[starhive-transport] closing unresponsive duplicate', {
            deviceId: payload.deviceId,
            previousConnectionId: existing.connectionId,
          })
          existing.socket.terminate()
          this.#handleClose(existing)
          this.#acceptRegisteredConnection(
            connection,
            payload,
            decision,
            existing.connectionId,
          )
        },
        () => {
          this.#sendReject(connection, 'DEVICE_ALREADY_CONNECTED', envelope.messageId)
          this.#rejectConnection(connection, 'DEVICE_ALREADY_CONNECTED')
        },
      )
      return
    }

    this.#acceptRegisteredConnection(connection, payload, decision)
  }

  #acceptRegisteredConnection(
    connection: SecureConnection,
    payload: Extract<EnvelopeV2, { type: 'device.register' }>['payload'],
    decision: AdmissionDecision,
    previousConnectionId?: number,
  ): void {
    connection.deviceId = payload.deviceId
    connection.enrollmentId = payload.enrollmentId
    connection.bootId = payload.bootId
    connection.capabilities = payload.capabilities
    connection.decision = decision
    connection.approvalRevision = decision.approvalRevision
    connection.registered = true
    connection.phase = 'quarantined'
    connection.connectionEpoch = randomUUID()
    connection.lastSeenAt = nowIso()
    this.#byDevice.set(payload.deviceId, connection)
    if (previousConnectionId !== undefined) {
      this.#emitDevice({
        type: 'device.superseded',
        deviceId: payload.deviceId,
        connectionId: connection.connectionId,
        previousConnectionId,
        lastSeenAt: connection.lastSeenAt,
      })
    }
    this.#emitDevice({
      type: 'device.seen',
      deviceId: payload.deviceId,
      capabilities: payload.capabilities,
      lastSeenAt: connection.lastSeenAt,
      connectionId: connection.connectionId,
    })
    this.#sendAdmissionForState(connection)
    this.#logger.info('[starhive-transport] device registered', {
      deviceId: payload.deviceId,
      connectionId: connection.connectionId,
      approvalState: decision.approvalState,
    })
  }

  #handleHeartbeat(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.heartbeat') return
    if (!connection.registered || connection.deviceId !== envelope.payload.deviceId) {
      this.#sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (connection.bootId !== undefined && connection.bootId !== envelope.payload.bootId) {
      this.#sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      return
    }
    const expected =
      connection.phase === 'active'
        ? 'active'
        : connection.phase === 'admitted' || connection.phase === 'ready'
          ? 'ready'
          : 'quarantined'
    if (envelope.payload.phase !== expected) {
      this.#sendReject(connection, 'ADMISSION_PHASE_MISMATCH', envelope.messageId)
      return
    }
    connection.lastSeenAt = nowIso()
    this.#emitDevice({
      type: 'device.seen',
      deviceId: envelope.payload.deviceId,
      capabilities: connection.capabilities,
      lastSeenAt: connection.lastSeenAt,
      connectionId: connection.connectionId,
    })
  }

  #handleReady(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.ready') return
    const payload: ReadyV2Payload = envelope.payload
    if (connection.phase !== 'admitted') {
      this.#sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (
      connection.deviceId !== payload.deviceId ||
      connection.connectionEpoch !== payload.connectionEpoch ||
      connection.approvalRevision !== payload.approvalRevision
    ) {
      this.#sendReject(connection, 'REVISION_CONFLICT', envelope.messageId)
      return
    }
    if (!payload.checksPassed) {
      this.#sendReject(connection, 'READY_CHECKS_FAILED', envelope.messageId)
      return
    }
    if (!this.#consumersReady) {
      // Consumers not loaded: never mark active, node retries after re-admission.
      this.#sendReject(connection, 'CONSUMERS_NOT_READY', envelope.messageId)
      return
    }

    connection.phase = 'active'
    this.#sendAdmission(connection, 'active')
    this.drainer.wake()
    this.#logger.info('[starhive-transport] connection active', {
      deviceId: connection.deviceId,
      connectionId: connection.connectionId,
    })
  }

  #handleDurable(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (connection.deviceId === undefined || connection.enrollmentId === undefined) {
      this.#sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (!this.drainer.hasConsumer(envelope.type)) {
      // No consumer means this type is not accepted as new durable work.
      this.#sendReject(connection, 'NO_DURABLE_CONSUMER', envelope.messageId)
      return
    }
    const committed = this.inbox.commitDurable({
      peerDeviceId: connection.deviceId,
      peerEnrollmentId: connection.enrollmentId,
      admissionRevision: connection.approvalRevision,
      envelope,
    })
    if (committed.outcome === 'conflict') {
      this.#sendReject(connection, 'MESSAGE_ID_CONFLICT', envelope.messageId)
      return
    }
    this.#sendAck(
      connection,
      envelope.messageId,
      committed.outcome === 'duplicate',
    )
    if (committed.outcome === 'inserted') this.drainer.wake()
  }

  #handleVolatile(connection: SecureConnection, envelope: EnvelopeV2): void {
    const handlers = this.#volatileHandlers.get(envelope.type)
    const relaysTty = envelope.type === 'tty.stream'
    if (!relaysTty && (handlers === undefined || handlers.size === 0)) {
      this.#sendReject(connection, 'NO_VOLATILE_CONSUMER', envelope.messageId)
      return
    }
    if (relaysTty) this.#ingestTtyStream(connection, envelope)
    this.#sendAck(connection, envelope.messageId, false)
    if (handlers === undefined) return
    for (const handler of [...handlers]) {
      try {
        void Promise.resolve(handler(envelope)).catch((error: unknown) => {
          // Metadata only: terminal payloads never reach the log.
          this.#logger.warn('[starhive-transport] volatile handler failed', {
            type: envelope.type,
            error: error instanceof Error ? error.name : 'unknown',
          })
        })
      } catch (error) {
        this.#logger.warn('[starhive-transport] volatile handler failed', {
          type: envelope.type,
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  /** Relay terminal bytes opaquely; memory only, bounded, never SQLite. */
  #ingestTtyStream(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'tty.stream') return
    const deviceId = connection.deviceId
    if (deviceId === undefined) return
    const duplicate = this.#recentTty.has(envelope.messageId)
    this.#recentTty.set(envelope.messageId, true)
    while (this.#recentTty.size > 2_048) {
      const oldest = this.#recentTty.keys().next()
      if (oldest.done === true) break
      this.#recentTty.delete(oldest.value)
    }
    if (duplicate) return
    try {
      const result = this.ttyRelay.ingest(
        deviceId,
        envelope.payload as unknown as TtyStreamPayload,
      )
      if (result.droppedFrames > 0) {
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

  #sendAdmissionForState(connection: SecureConnection): void {
    const decision = connection.decision
    if (decision === undefined) {
      this.#sendReject(connection, 'ADMISSION_PROVIDER_UNAVAILABLE')
      return
    }
    switch (decision.approvalState) {
      case 'pending':
        connection.phase = 'quarantined'
        this.#sendAdmission(connection, 'pending')
        return
      case 'approved':
        connection.phase = 'admitted'
        this.#sendApprovedAdmission(connection, false)
        return
      case 'rejected':
      case 'revoked':
        this.#sendAdmission(connection, decision.approvalState)
        this.#rejectConnection(connection, 'DEVICE_REVOKED')
        return
      default:
        return
    }
  }

  #sendApprovedAdmission(connection: SecureConnection, reuseEpoch: boolean): void {
    if (!reuseEpoch || connection.connectionEpoch === undefined) {
      connection.connectionEpoch = randomUUID()
    }
    connection.phase = 'admitted'
    this.#sendAdmission(connection, 'approved')
  }

  #sendAdmission(
    connection: SecureConnection,
    phase: DeviceAdmissionPhase,
    reasonCode?: string,
  ): boolean {
    if (connection.deviceId === undefined || connection.enrollmentId === undefined) {
      return false
    }
    if (connection.connectionEpoch === undefined) connection.connectionEpoch = randomUUID()
    const payload: AdmissionV2Payload = {
      deviceId: connection.deviceId,
      enrollmentId: connection.enrollmentId,
      approvalRevision: connection.approvalRevision,
      phase,
      connectionEpoch: connection.connectionEpoch,
      heartbeatIntervalMs: 30_000,
      ...(reasonCode === undefined ? {} : { reasonCode }),
    }
    let envelope: EnvelopeV2
    try {
      envelope = envelopeV2Schema.parse({
        v: 2,
        type: 'device.admission',
        messageId: newMessageId(),
        correlationId: newCorrelationId(),
        sentAt: nowIso(),
        payload,
      })
    } catch (error) {
      this.#logger.error('[starhive-transport] admission envelope invalid', error)
      return false
    }
    return this.#writeSocket(connection.socket, envelope)
  }

  #probeExisting(
    connection: SecureConnection,
    onUnresponsive: () => void,
    onHealthy: () => void,
  ): void {
    if (connection.socket.readyState !== WebSocket.OPEN) {
      onUnresponsive()
      return
    }
    let settled = false
    const finish = (healthy: boolean): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      connection.socket.off('pong', onPong)
      if (healthy) onHealthy()
      else onUnresponsive()
    }
    const onPong = (): void => finish(true)
    const timer = setTimeout(() => finish(false), this.#probeTimeoutMs)
    timer.unref?.()
    connection.socket.on('pong', onPong)
    try {
      connection.socket.ping()
    } catch {
      finish(false)
    }
  }

  #handleClose(connection: SecureConnection): void {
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
    connection.phase = 'disconnected'
    this.#logger.info('[starhive-transport] connection closed', {
      connectionId: connection.connectionId,
      deviceId: connection.deviceId,
    })
  }

  #rejectConnection(connection: SecureConnection, code: string): void {
    this.#sendReject(connection, code)
    try {
      connection.socket.close()
    } catch {
      connection.socket.terminate()
    }
  }

  // -------------------------------------------------------------------------
  // outbound delivery
  // -------------------------------------------------------------------------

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
    const parsed = parseEnvelopeV2(record.envelope)
    if (!parsed.ok) throw new Error('secure transport outbox payload has an invalid envelope')
    const envelope = parsed.envelope
    const connection = this.#byDevice.get(deviceId)
    if (connection === undefined || connection.phase !== 'active') {
      throw new Error(`device ${deviceId} is not active`)
    }
    this.#emitDelivery({
      phase: 'sent',
      outboxRowId: event.id,
      deviceId: deviceId as DeviceId,
      envelopeType: envelope.type as EnvelopeType,
      messageId: envelope.messageId,
      at: nowIso(),
    })
    const outcome = await this.#awaitAck(connection, envelope)
    if (outcome === null) {
      throw new Error(`device ${deviceId} did not ack ${envelope.messageId}`)
    }
    this.#emitDelivery({
      phase: 'acked',
      outboxRowId: event.id,
      deviceId: deviceId as DeviceId,
      envelopeType: envelope.type as EnvelopeType,
      messageId: envelope.messageId,
      result: outcome,
      at: nowIso(),
    })
  }

  #awaitAck(connection: SecureConnection, envelope: EnvelopeV2): Promise<AckOutcome> {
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
      if (!this.#writeSocket(connection.socket, envelope)) settle(null)
    })
  }

  // -------------------------------------------------------------------------
  // frames
  // -------------------------------------------------------------------------

  #writeSocket(socket: WebSocket, envelope: EnvelopeV2): boolean {
    if (socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      this.#logger.warn('[starhive-transport] socket send failed', error)
      return false
    }
  }

  #sendAck(connection: SecureConnection, messageId: string, duplicate: boolean): void {
    this.#sendControl(connection.socket, {
      kind: 'transport.ack',
      messageId,
      at: nowIso(),
      duplicate,
    })
  }

  #sendReject(
    connection: SecureConnection,
    code: string,
    messageId?: string,
  ): void {
    this.#sendControl(connection.socket, {
      kind: 'transport.reject',
      at: nowIso(),
      ...(messageId === undefined ? {} : { messageId }),
      error: { ok: false, code },
    })
  }

  #sendControl(socket: WebSocket, frame: unknown): void {
    if (socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      this.#logger.warn('[starhive-transport] control frame send failed', error)
    }
  }

  #emitDevice(event: Parameters<DeviceEventListener>[0]): void {
    for (const listener of [...this.#deviceListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.warn('[starhive-transport] device event listener failed', {
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  #emitDelivery(event: DeliveryEvent): void {
    for (const listener of [...this.#deliveryListeners]) {
      try {
        listener(event)
      } catch (error) {
        this.#logger.warn('[starhive-transport] delivery event listener failed', {
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    }
  }

  #lookupAdmission(deviceId: string): AdmissionDecision | undefined {
    if (this.#admission === undefined) return undefined
    try {
      return this.#admission.getAdmission(deviceId)
    } catch (error) {
      // Fail closed: a broken provider must never admit business traffic.
      this.#logger.error('[starhive-transport] admission provider failed', {
        error: error instanceof Error ? error.message : String(error),
      })
      return undefined
    }
  }
}
