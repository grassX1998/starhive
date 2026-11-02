/**
 * Supervisor-side `/maintenance` client (gateway-plan §7.1, WP06).
 *
 * Reuses node-core primitives instead of forking them:
 *
 * - `buildPinnedTlsOptions` — CA verification + control SPKI pin;
 * - `NodeStore` (`supervisor.db`) and `DurableNodeInbox` — inbox-first
 *   durability, retry/backoff state machine, peer ack bookkeeping;
 * - `parseJsonFrame` / transport ack/reject shape;
 * - `ReconnectBackoff` — capped exponential with full jitter.
 *
 * Handshake: register (volatile) → admission → ready (volatile) → heartbeat.
 * Durable commands are persisted and acked before the reducer runs; durable
 * events/results leave through the ack-driven outbox. The supervisor never
 * writes the broker's `node.db`.
 *
 * @module @starhive/node/supervisor/maintenance-client
 */
import { randomUUID } from 'node:crypto'
import { WebSocket, type ClientOptions, type RawData } from 'ws'
import {
  maintenanceDeliveryClass,
  maintenanceMessageDirection,
  type MaintenanceAdmissionPayload,
  type MaintenanceEnvelopeType,
  type MaintenanceHeartbeatPayload,
  type MaintenanceReadyPayload,
  type MaintenanceRegisterPayload,
} from '@starhive/contracts'
import { ReconnectBackoff } from '../core/backoff.js'
import type { NodeCoreLogger } from '../core/config.js'
import {
  DurableNodeInbox,
  type DurableNodeConsumer,
} from '../core/durable.js'
import { buildPinnedTlsOptions, type NodeSecureTlsOptions } from '../core/secure-client.js'
import { parseJsonFrame } from '../core/protocol.js'
import type { NodeStore } from '../core/store.js'
import {
  buildMaintenanceEnvelope,
  parseMaintenanceEnvelope,
  type MaintenanceEnvelope,
} from './maintenance-envelope.js'

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export type MaintenanceClientPhase =
  | 'idle'
  | 'connecting'
  | 'quarantined'
  | 'ready'
  | 'closed'

export interface MaintenanceClientOptions {
  /** `wss://host:port/maintenance` (tests may use a plain `ws://` loopback). */
  readonly serverUrl: string
  /** Omit only for test loopbacks; production must pass TLS material. */
  readonly tls?: NodeSecureTlsOptions
  readonly deviceId: string
  readonly enrollmentId: string
  readonly bootId: string
  readonly releaseDigest: string
  readonly supervisorVersion: string
  readonly maintenanceEpoch: string
  /** Shared supervisor.db; the client never closes it. */
  readonly store: NodeStore
  readonly heartbeatIntervalMs?: number
  readonly reconnectDelayMs?: number
  readonly reconnectMaxDelayMs?: number
  /** Non-zero enables full jitter (default); zero is deterministic for tests. */
  readonly reconnectJitterMs?: number
  readonly checksPassed?: boolean
  readonly failureCode?: string
  readonly logger?: NodeCoreLogger
  readonly onPhase?: (phase: MaintenanceClientPhase) => void
  readonly onAdmission?: (payload: MaintenanceAdmissionPayload) => void
}

function sendWithCallback(socket: WebSocket, data: string): Promise<boolean> {
  return new Promise((resolve) => {
    try {
      socket.send(data, (error) => resolve(error === undefined || error === null))
    } catch {
      resolve(false)
    }
  })
}

function isTransportControlFrame(
  value: unknown,
): value is { kind: 'transport.ack' | 'transport.reject'; messageId?: string; error?: unknown } {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

export class MaintenanceClient {
  readonly store: NodeStore
  readonly durable: DurableNodeInbox
  readonly bootId: string

  readonly #options: MaintenanceClientOptions
  readonly #logger: NodeCoreLogger
  readonly #url: URL
  readonly #backoff: ReconnectBackoff
  #tlsOptions: ClientOptions | undefined
  readonly #registeredDurableTypes = new Set<string>()

  #socket: WebSocket | null = null
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #started = false
  #flushing = false
  #flushAgain = false
  #phase: MaintenanceClientPhase = 'idle'
  #approvalRevision: number | undefined
  #admissionEpoch: string | undefined
  #readySentFor: string | undefined
  #lastRejectCode: string | undefined

  constructor(options: MaintenanceClientOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#url = new URL(options.serverUrl)
    if (this.#url.protocol !== 'wss:' && this.#url.protocol !== 'ws:') {
      throw new Error('MaintenanceClient requires a ws: or wss: serverUrl')
    }
    if (this.#url.protocol === 'wss:' && options.tls === undefined) {
      throw new Error('MaintenanceClient requires TLS material for wss:')
    }
    this.#tlsOptions =
      options.tls === undefined ? undefined : buildPinnedTlsOptions(options.tls)
    this.bootId = options.bootId
    this.store = options.store
    this.durable = new DurableNodeInbox({
      store: options.store,
      bootId: options.bootId,
      logger: this.#logger,
    })
    this.#backoff = new ReconnectBackoff({
      baseDelayMs: options.reconnectDelayMs ?? 1_000,
      maxDelayMs: options.reconnectMaxDelayMs ?? 30_000,
      fullJitter: (options.reconnectJitterMs ?? 1) > 0,
    })
  }

  get phase(): MaintenanceClientPhase {
    return this.#phase
  }

  get isReady(): boolean {
    return this.#phase === 'ready'
  }

  get approvalRevision(): number | undefined {
    return this.#approvalRevision
  }

  get maintenanceEpoch(): string {
    return this.#admissionEpoch ?? this.#options.maintenanceEpoch
  }

  get lastRejectCode(): string | undefined {
    return this.#lastRejectCode
  }

  /** Register a durable consumer (`maintenance.command` / `.reconcile`). */
  onDurable(type: MaintenanceEnvelopeType, consumer: DurableNodeConsumer): void {
    if (type !== 'maintenance.command' && type !== 'maintenance.reconcile') {
      throw new Error(`onDurable() rejects non-durable maintenance type ${type}`)
    }
    if (this.#registeredDurableTypes.has(type)) {
      throw new Error(`durable consumer for "${type}" is already registered`)
    }
    this.#registeredDurableTypes.add(type)
    this.durable.register(type, consumer)
  }

  start(): void {
    if (this.#started) return
    this.#started = true
    this.#connect()
  }

  stop(): void {
    this.#started = false
    this.durable.stop()
    this.#clearReconnect()
    this.#stopHeartbeat()
    const socket = this.#socket
    this.#socket = null
    if (socket !== null) {
      socket.removeAllListeners()
      socket.on('error', () => {})
      try {
        socket.close()
      } catch {
        // already closed
      }
    }
    this.#setPhase('closed')
  }

  /**
   * Re-read the certificate/key after a rotation switched `pki/current`.
   * Existing sockets keep their old TLS session, so the connection is closed
   * and the normal backoff reconnects with the new material.
   */
  reloadTls(): void {
    if (this.#options.tls === undefined) return
    this.#tlsOptions = buildPinnedTlsOptions(this.#options.tls)
    const socket = this.#socket
    this.#socket = null
    if (socket !== null) {
      socket.removeAllListeners()
      socket.on('error', () => {})
      try {
        socket.close()
      } catch {
        // already closed
      }
    }
    if (this.#started) {
      this.#setPhase('connecting')
      this.#scheduleReconnect()
    }
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  sendVolatile(type: MaintenanceEnvelopeType, payload: unknown): boolean {
    if (maintenanceDeliveryClass(type) !== 'volatile') {
      throw new Error(`sendVolatile() rejects durable type ${type}`)
    }
    const socket = this.#socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      const envelope = buildMaintenanceEnvelope(type, payload, {
        ...(this.#approvalRevision === undefined
          ? {}
          : { admissionRevision: this.#approvalRevision }),
      })
      socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] volatile send failed', {
        type,
        error: error instanceof Error ? error.name : 'unknown',
      })
      return false
    }
  }

  /** Queue a durable maintenance envelope; requires the ready handshake. */
  sendDurable(type: MaintenanceEnvelopeType, payload: unknown): MaintenanceEnvelope {
    if (!this.isReady) {
      throw new Error(`durable ${type} requires maintenance.ready`)
    }
    const envelope = this.buildDurable(type, payload)
    const existing = this.store.getOutbox(envelope.messageId)
    if (existing !== undefined) {
      const same = JSON.stringify(existing.envelope) === JSON.stringify(envelope)
      if (!same) throw new Error(`message_id_conflict: ${envelope.messageId}`)
      void this.#flushOutbox()
      return envelope
    }
    this.store.insertOutboxV2(envelope as never)
    void this.#flushOutbox()
    return envelope
  }

  /**
   * Build a durable envelope without requiring `maintenance.ready`. Terminal
   * rollback receipts need this so the envelope can enter the same SQLite
   * transaction as the terminal intent even while the channel is down.
   */
  buildDurable(type: MaintenanceEnvelopeType, payload: unknown): MaintenanceEnvelope {
    if (maintenanceDeliveryClass(type) !== 'durable') {
      throw new Error(`sendDurable() rejects volatile type ${type}`)
    }
    return buildMaintenanceEnvelope(type, payload, {
      ...(this.#approvalRevision === undefined
        ? {}
        : { admissionRevision: this.#approvalRevision }),
    })
  }

  /** Retry the durable outbox (e.g. after an atomic terminal+receipt commit). */
  flushDurable(): void {
    void this.#flushOutbox()
  }

  // -------------------------------------------------------------------------
  // connection lifecycle
  // -------------------------------------------------------------------------

  #connect(): void {
    if (!this.#started) return
    this.#setPhase('connecting')
    let socket: WebSocket
    try {
      socket = new WebSocket(this.#url, this.#tlsOptions)
    } catch (error) {
      this.#logger.error('[starhive-supervisor] failed to create maintenance websocket', error)
      this.#scheduleReconnect()
      return
    }
    this.#socket = socket
    socket.on('open', () => {
      if (this.#socket !== socket) return
      this.#handleOpen()
    })
    socket.on('message', (data: RawData) => {
      if (this.#socket !== socket) return
      this.#handleRawMessage(data)
    })
    socket.on('close', () => {
      if (this.#socket !== socket) return
      this.#socket = null
      this.#handleClose()
    })
    socket.on('error', (error: Error) => {
      this.#logger.warn('[starhive-supervisor] maintenance websocket error', error)
    })
  }

  #handleOpen(): void {
    this.#backoff.reset()
    this.#readySentFor = undefined
    this.#setPhase('quarantined')
    this.#sendRegister()
    this.#startHeartbeat()
    this.#logger.info('[starhive-supervisor] maintenance connected; register sent', {
      deviceId: this.#options.deviceId as MaintenanceRegisterPayload["deviceId"],
      bootId: this.bootId,
    })
  }

  #handleClose(): void {
    this.#stopHeartbeat()
    this.durable.stop()
    this.#setPhase(this.#started ? 'connecting' : 'closed')
    if (this.#started) this.#scheduleReconnect()
  }

  #scheduleReconnect(): void {
    if (this.#reconnectTimer !== null || !this.#started) return
    const delay = this.#backoff.nextDelayMs()
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      this.#connect()
    }, delay)
    this.#reconnectTimer.unref?.()
  }

  #clearReconnect(): void {
    if (this.#reconnectTimer === null) return
    clearTimeout(this.#reconnectTimer)
    this.#reconnectTimer = null
  }

  #startHeartbeat(): void {
    this.#stopHeartbeat()
    const interval = this.#options.heartbeatIntervalMs ?? 30_000
    if (interval <= 0) return
    this.#heartbeatTimer = setInterval(() => {
      const payload: MaintenanceHeartbeatPayload = {
        deviceId: this.#options.deviceId as MaintenanceRegisterPayload["deviceId"],
        bootId: this.bootId,
        phase: this.#phase === 'ready' ? 'ready' : 'quarantined',
      }
      this.sendVolatile('maintenance.heartbeat', payload)
    }, interval)
    this.#heartbeatTimer.unref?.()
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer === null) return
    clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = null
  }

  #setPhase(next: MaintenanceClientPhase): void {
    if (this.#phase === next) return
    this.#phase = next
    this.#options.onPhase?.(next)
  }

  // -------------------------------------------------------------------------
  // inbound
  // -------------------------------------------------------------------------

  #handleRawMessage(data: RawData): void {
    const raw = parseJsonFrame(data)
    if (isTransportControlFrame(raw)) {
      if (raw.kind === 'transport.ack' && raw.messageId !== undefined) {
        this.store.markOutboxAcked(raw.messageId)
        // A peer ack frees the queue; try the next durable row immediately.
        void this.#flushOutbox()
      } else if (raw.kind === 'transport.reject') {
        const code = readRejectCode(raw.error)
        this.#lastRejectCode = code
        this.#logger.warn('[starhive-supervisor] control rejected maintenance frame', {
          messageId: raw.messageId,
          code,
        })
      }
      return
    }

    const parsed = parseMaintenanceEnvelope(raw)
    if (!parsed.ok) {
      this.#logger.warn('[starhive-supervisor] invalid maintenance envelope', {
        code: parsed.code,
      })
      return
    }
    const envelope = parsed.envelope
    const direction = maintenanceMessageDirection(envelope.type)
    if (direction !== 'c2n') {
      this.#sendReject(envelope.messageId, 'WRONG_DIRECTION')
      return
    }

    switch (envelope.type) {
      case 'maintenance.admission':
        this.#handleAdmission(envelope)
        return
      case 'maintenance.command':
      case 'maintenance.reconcile':
        this.#handleDurable(envelope)
        return
      default:
        this.#sendReject(envelope.messageId, 'UNEXPECTED_TYPE')
        return
    }
  }

  #handleAdmission(envelope: MaintenanceEnvelope): void {
    const payload = envelope.payload as MaintenanceAdmissionPayload
    if (
      payload.deviceId !== this.#options.deviceId ||
      payload.enrollmentId !== this.#options.enrollmentId
    ) {
      this.#logger.warn('[starhive-supervisor] maintenance admission identity mismatch')
      this.stop()
      return
    }
    this.#options.onAdmission?.(payload)
    if (payload.phase === 'pending') {
      this.#approvalRevision = payload.approvalRevision
      this.#admissionEpoch = payload.maintenanceEpoch
      this.durable.stop()
      this.#setPhase('quarantined')
      return
    }
    if (payload.phase === 'rejected' || payload.phase === 'revoked') {
      this.#logger.warn('[starhive-supervisor] maintenance admission ended', {
        phase: payload.phase,
      })
      this.stop()
      return
    }

    this.#approvalRevision = payload.approvalRevision
    this.#admissionEpoch = payload.maintenanceEpoch
    const marker = `${payload.maintenanceEpoch}:${payload.approvalRevision}`
    if (this.#readySentFor !== marker) {
      this.#readySentFor = marker
      const ready: MaintenanceReadyPayload = {
        deviceId: this.#options.deviceId as MaintenanceRegisterPayload["deviceId"],
        maintenanceEpoch: payload.maintenanceEpoch,
        approvalRevision: payload.approvalRevision,
        releaseDigest: this.#options.releaseDigest,
        checksPassed: this.#options.checksPassed ?? true,
        ...(this.#options.failureCode === undefined
          ? {}
          : { failureCode: this.#options.failureCode }),
      }
      this.sendVolatile('maintenance.ready', ready)
    }
    this.#setPhase('ready')
    this.durable.markReady()
    void this.#flushOutbox()
  }

  #handleDurable(envelope: MaintenanceEnvelope): void {
    // A pending identity accepts registration/heartbeat/admission only; commands
    // must not even enter the local inbox before the ready handshake.
    if (!this.isReady) {
      this.#sendReject(envelope.messageId, 'MAINTENANCE_NOT_READY')
      return
    }
    if (!this.durable.hasConsumer(envelope.type)) {
      this.#sendReject(envelope.messageId, 'NO_DURABLE_CONSUMER')
      return
    }
    const committed = this.store.commitDurableInbox(
      'control',
      '',
      this.#approvalRevision ?? null,
      envelope as never,
    )
    if (committed.outcome === 'conflict') {
      this.#sendReject(envelope.messageId, 'MESSAGE_ID_CONFLICT')
      return
    }
    this.#sendAck(envelope.messageId, committed.outcome === 'duplicate')
    if (committed.outcome === 'inserted') this.durable.wake()
  }

  // -------------------------------------------------------------------------
  // ack-driven outbox
  // -------------------------------------------------------------------------

  async #flushOutbox(): Promise<void> {
    if (!this.isReady) return
    if (this.#flushing) {
      // A row was queued while a pass was in flight; run exactly one more pass.
      this.#flushAgain = true
      return
    }
    this.#flushing = true
    try {
      do {
        this.#flushAgain = false
        const socket = this.#socket
        if (socket === null || socket.readyState !== WebSocket.OPEN) return
        const rows = this.store
          .listUnackedOutbox()
          .filter((row) => (row.envelope as { v?: unknown }).v === 2)
        if (rows.length === 0) return
        for (const row of rows) {
          if (socket.readyState !== WebSocket.OPEN) return
          const sent = await sendWithCallback(socket, JSON.stringify(row.envelope))
          if (!sent) return
          this.store.markOutboxAttempt(row.messageId)
        }
        // Do not spin: the next pass is driven by a new row or a peer ack.
      } while (this.#flushAgain)
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] durable outbox flush failed', error)
    } finally {
      this.#flushing = false
    }
  }

  // -------------------------------------------------------------------------
  // handshake frames
  // -------------------------------------------------------------------------

  #sendRegister(): void {
    const register: MaintenanceRegisterPayload = {
      deviceId: this.#options.deviceId as MaintenanceRegisterPayload["deviceId"],
      enrollmentId: this.#options.enrollmentId,
      bootId: this.bootId,
      protocolVersion: 2,
      maintenanceEpoch: this.#options.maintenanceEpoch,
      releaseDigest: this.#options.releaseDigest,
      supervisorVersion: this.#options.supervisorVersion,
    }
    this.sendVolatile('maintenance.register', register)
  }

  #sendAck(messageId: string, duplicate: boolean): void {
    this.#sendControl({ kind: 'transport.ack', messageId, at: new Date().toISOString(), duplicate })
  }

  #sendReject(messageId: string, code: string): void {
    this.#sendControl({
      kind: 'transport.reject',
      at: new Date().toISOString(),
      messageId,
      error: { ok: false, code },
    })
  }

  #sendControl(frame: unknown): void {
    const socket = this.#socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return
    try {
      socket.send(JSON.stringify(frame))
    } catch (error) {
      this.#logger.warn('[starhive-supervisor] control frame send failed', error)
    }
  }
}

function readRejectCode(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as Record<string, unknown>).code
  return typeof code === 'string' ? code : undefined
}

/** Build the per-admission epoch default used by the service and tests. */
export function newMaintenanceEpoch(): string {
  return randomUUID()
}
