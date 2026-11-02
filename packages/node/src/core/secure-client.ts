/**
 * Node v2 secure client (oracle-plan §2.2/§2.3/§5.2).
 *
 * TLS 1.3 with the device client certificate; the control server certificate is
 * verified against the CA **and** a pinned SPKI. Business traffic is gated by the
 * admission sequence and never bypassed by disk state:
 *
 *   register → pending (quarantined) → approved → ready echo → active
 *
 * The durable inbox/outbox drain only starts after `active`. A broker restart
 * therefore re-runs register/admission even if the local database says the
 * device was approved previously.
 *
 * @module @starhive/node/core/secure-client
 */
import { createHash, randomUUID, X509Certificate } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { checkServerIdentity as tlsCheckServerIdentity } from 'node:tls'
import type { PeerCertificate } from 'node:tls'
import {
  deliveryClass,
  envelopeV2Schema,
  isReconcileRequestPayload,
  messageDirection,
  newCorrelationId,
  newMessageId,
  parseEnvelopeV2,
  type EnvelopeV2,
  type EnvelopeV2Type,
  type NodePluginStatus,
} from '@starhive/contracts'
import { WebSocket, type ClientOptions, type RawData } from 'ws'
import {
  DurableNodeInbox,
  type DurableNodeConsumer,
} from './durable.js'
import { ReconnectBackoff } from './backoff.js'
import { parseJsonFrame } from './protocol.js'
import type { NodeCoreLogger } from './config.js'
import { NodeStore } from './store.js'

export type SecureNodePhase =
  | 'idle'
  | 'connecting'
  | 'quarantined'
  | 'admitted'
  | 'ready'
  | 'active'
  | 'closed'

/** TLS material and the pinned control SPKI. */
export interface NodeSecureTlsOptions {
  readonly caPath: string
  readonly certPath: string
  readonly keyPath: string
  /** Lowercase sha256 of the control server certificate SPKI. */
  readonly controlSpkiSha256: string
  /** Optional SNI/verification name; defaults to the URL host. */
  readonly serverName?: string
}

export interface NodeSecureClientOptions {
  /** `wss://host:port/node`. */
  readonly serverUrl: string
  readonly deviceId: string
  readonly enrollmentId: string
  /** Stable per-process boot identity; defaults to random UUID. */
  readonly bootId?: string
  readonly releaseDigest: string
  readonly hostname: string
  readonly platform: string
  readonly arch: string
  readonly capabilities?: Record<string, unknown>
  readonly tls: NodeSecureTlsOptions
  readonly home?: string
  readonly databasePath?: string
  readonly heartbeatIntervalMs?: number
  /** First reconnect attempt floor (capped exponential backoff). */
  readonly reconnectDelayMs?: number
  /** Reconnect ceiling; defaults to 30 s. */
  readonly reconnectMaxDelayMs?: number
  /** Non-zero enables full jitter; zero is deterministic (tests). */
  readonly reconnectJitterMs?: number
  /** Fixed five-plugin assembly reported in `device.ready`. */
  readonly plugins: readonly NodePluginStatus[]
  /** Capability checks; false keeps the node admitted but never ready. */
  readonly checksPassed?: boolean
  readonly logger?: NodeCoreLogger
  /** Called after the `active` admission, before any durable work is drained. */
  readonly onActive?: () => void
  readonly onInactive?: () => void
  readonly onPhase?: (phase: SecureNodePhase) => void
}

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

/** Handler for one volatile control→node envelope. */
export type SecureVolatileHandler = (envelope: EnvelopeV2) => void | Promise<void>

function nowIso(): string {
  return new Date().toISOString()
}

/** SHA-256 hex of a DER certificate's SubjectPublicKeyInfo. */
export function spkiOfRawCertificate(raw: Buffer): string {
  const certificate = new X509Certificate(raw)
  const der = certificate.publicKey.export({ type: 'spki', format: 'der' })
  return createHash('sha256').update(der).digest('hex')
}

/**
 * TLS options shared by every device-side mTLS client (broker `/node` and
 * supervisor `/maintenance`): CA verification plus the pinned control SPKI.
 * The pin is never skipped for a reachable-but-untrusted control.
 */
export function buildPinnedTlsOptions(tls: NodeSecureTlsOptions): ClientOptions {
  const pinned = tls.controlSpkiSha256.toLowerCase()
  return {
    ca: readFileSync(tls.caPath),
    cert: readFileSync(tls.certPath),
    key: readFileSync(tls.keyPath),
    rejectUnauthorized: true,
    ...(tls.serverName === undefined ? {} : { servername: tls.serverName }),
    // @types/ws declares the legacy boolean form; Node's TLS layer calls this
    // with a PeerCertificate and expects `Error | undefined`.
    checkServerIdentity: ((hostname: string, certificate: PeerCertificate) => {
      const base = tlsCheckServerIdentity(hostname, certificate)
      if (base !== undefined) return base
      if (certificate.raw === undefined) {
        return new Error('control certificate has no raw DER')
      }
      const actual = spkiOfRawCertificate(certificate.raw)
      return actual === pinned
        ? undefined
        : new Error('control SPKI pin mismatch')
    }) as unknown as ClientOptions['checkServerIdentity'],
  }
}

function isTransportControlFrame(
  value: unknown,
): value is {
  kind: 'transport.ack' | 'transport.reject'
  messageId?: string
  duplicate?: boolean
  error?: unknown
} {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

/** Extract the reject code from a `transport.reject` error object. */
function rejectCodeOf(error: unknown): string | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

/** Inbound direction with the reconcile request/response exception. */
export function isControlDirectionAllowed(
  type: EnvelopeV2Type,
  payload: unknown,
): boolean {
  if (type === 'sync.reconcile') return isReconcileRequestPayload(payload)
  return messageDirection(type) === 'c2n'
}

export class NodeSecureClient {
  readonly store: NodeStore
  readonly durable: DurableNodeInbox
  readonly bootId: string

  readonly #options: NodeSecureClientOptions
  readonly #logger: NodeCoreLogger
  readonly #url: URL
  readonly #volatileHandlers = new Map<EnvelopeV2Type, Set<SecureVolatileHandler>>()
  readonly #registeredDurableTypes = new Set<string>()
  readonly #devices: NodeSecureTlsOptions
  readonly #reconnectBackoff: ReconnectBackoff

  #socket: WebSocket | null = null
  #heartbeatTimer: ReturnType<typeof setInterval> | null = null
  #reconnectTimer: ReturnType<typeof setTimeout> | null = null
  #started = false
  #flushing = false
  #phase: SecureNodePhase = 'idle'
  #connectionEpoch: string | undefined
  #approvalRevision: number | undefined

  constructor(options: NodeSecureClientOptions) {
    this.#options = options
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#url = new URL(options.serverUrl)
    if (this.#url.protocol !== 'wss:') {
      throw new Error('NodeSecureClient requires a wss: serverUrl')
    }
    this.#devices = options.tls
    this.#reconnectBackoff = new ReconnectBackoff({
      baseDelayMs: options.reconnectDelayMs ?? 1_000,
      maxDelayMs: options.reconnectMaxDelayMs ?? 30_000,
      fullJitter:
        options.reconnectJitterMs === undefined ? true : options.reconnectJitterMs > 0,
    })
    this.bootId = options.bootId ?? randomUUID()
    this.store = new NodeStore({
      path: options.databasePath ?? `${options.home ?? process.env.STARHIVE_NODE_HOME ?? './starhive-node'}/node.db`,
      logger: this.#logger,
    })
    this.durable = new DurableNodeInbox({
      store: this.store,
      bootId: this.bootId,
      logger: this.#logger,
    })
  }

  get phase(): SecureNodePhase {
    return this.#phase
  }

  get isActive(): boolean {
    return this.#phase === 'active'
  }

  get connectionEpoch(): string | undefined {
    return this.#connectionEpoch
  }

  get approvalRevision(): number | undefined {
    return this.#approvalRevision
  }

  /** Register one durable consumer; it only runs after `active`. */
  onDurable(type: EnvelopeV2Type, consumer: DurableNodeConsumer): void {
    if (deliveryClass(type) !== 'durable') {
      throw new Error(`onDurable() rejects volatile type ${type}`)
    }
    if (this.#registeredDurableTypes.has(type)) {
      throw new Error(`durable consumer for "${type}" is already registered`)
    }
    this.#registeredDurableTypes.add(type)
    this.durable.register(type, consumer)
  }

  /** Register one volatile handler (query/tty results, metrics are outbound). */
  onVolatile(type: EnvelopeV2Type, handler: SecureVolatileHandler): () => void {
    if (deliveryClass(type) !== 'volatile') {
      throw new Error(`onVolatile() rejects durable type ${type}`)
    }
    const set = this.#volatileHandlers.get(type) ?? new Set<SecureVolatileHandler>()
    set.add(handler)
    this.#volatileHandlers.set(type, set)
    return () => {
      set.delete(handler)
      if (set.size === 0) this.#volatileHandlers.delete(type)
    }
  }

  /** Begin connecting/reconnecting. Idempotent. */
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

  close(): void {
    this.stop()
    this.store.close()
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  /** Route by fixed delivery class; volatile never enters the outbox. */
  send(envelope: EnvelopeV2): void {
    if (deliveryClass(envelope.type) === 'durable') this.sendDurable(envelope)
    else this.sendVolatile(envelope)
  }

  sendDurable(envelope: EnvelopeV2): void {
    if (deliveryClass(envelope.type) !== 'durable') {
      throw new Error(`sendDurable() rejects volatile type ${envelope.type}`)
    }
    if (!this.isActive) {
      throw new Error(`durable ${envelope.type} requires an active admission`)
    }
    const existing = this.store.getOutbox(envelope.messageId)
    if (existing !== undefined) {
      const same = JSON.stringify(existing.envelope) === JSON.stringify(envelope)
      if (!same) {
        throw new Error(`message_id_conflict: ${envelope.messageId}`)
      }
      void this.#flushOutbox()
      return
    }
    this.store.insertOutboxV2(envelope)
    void this.#flushOutbox()
  }

  sendVolatile(envelope: EnvelopeV2): boolean {
    if (deliveryClass(envelope.type) !== 'volatile') {
      throw new Error(`sendVolatile() rejects durable type ${envelope.type}`)
    }
    const admissionFree =
      envelope.type === 'device.register' ||
      envelope.type === 'device.ready' ||
      envelope.type === 'device.heartbeat'
    if (!admissionFree && !this.isActive) {
      throw new Error(`volatile ${envelope.type} requires an active admission`)
    }
    const socket = this.#socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(JSON.stringify(envelope))
      return true
    } catch (error) {
      this.#logger.warn('[starhive-node-core] volatile send failed', error)
      return false
    }
  }

  // -------------------------------------------------------------------------
  // connection lifecycle
  // -------------------------------------------------------------------------

  #connect(): void {
    if (!this.#started) return
    this.#setPhase('connecting')

    let socket: WebSocket
    try {
      socket = new WebSocket(this.#url, this.#tlsOptions())
    } catch (error) {
      this.#logger.error('[starhive-node-core] failed to create TLS websocket', error)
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
      this.#logger.warn('[starhive-node-core] TLS websocket error', error)
    })
  }

  #tlsOptions(): ClientOptions {
    return buildPinnedTlsOptions(this.#devices)
  }

  #handleOpen(): void {
    this.#reconnectBackoff.reset()
    this.#setPhase('quarantined')
    // The broker's own schema fact: max applied migration in its store. This
    // is the same value the ready marker reports; never fabricate a default.
    const applied = this.store.appliedMigrations().map((migration) => migration.version)
    const stateVersion =
      applied.length === 0
        ? undefined
        : Math.max(...applied.filter((version) => Number.isSafeInteger(version) && version >= 0))
    this.sendVolatile(
      this.#buildEnvelope('device.register', {
        deviceId: this.#options.deviceId,
        enrollmentId: this.#options.enrollmentId,
        bootId: this.bootId,
        protocolVersion: 2,
        releaseDigest: this.#options.releaseDigest,
        hostname: this.#options.hostname,
        platform: this.#options.platform,
        arch: this.#options.arch,
        ...(stateVersion === undefined || !Number.isSafeInteger(stateVersion)
          ? {}
          : { stateVersion }),
        capabilities: this.#options.capabilities ?? {},
      }),
    )
    this.#startHeartbeat()
    this.#logger.info('[starhive-node-core] TLS connected; register sent', {
      deviceId: this.#options.deviceId,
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
    const delay = this.#reconnectBackoff.nextDelayMs()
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
      if (this.#socket === null) return
      this.sendVolatile(
        this.#buildEnvelope('device.heartbeat', {
          deviceId: this.#options.deviceId,
          bootId: this.bootId,
          phase:
            this.#phase === 'active'
              ? 'active'
              : this.#phase === 'admitted' || this.#phase === 'ready'
                ? 'ready'
                : 'quarantined',
        }),
      )
    }, interval)
    this.#heartbeatTimer.unref?.()
  }

  #stopHeartbeat(): void {
    if (this.#heartbeatTimer === null) return
    clearInterval(this.#heartbeatTimer)
    this.#heartbeatTimer = null
  }

  #setPhase(next: SecureNodePhase): void {
    if (this.#phase === next) return
    const wasActive = this.#phase === 'active'
    this.#phase = next
    if (wasActive && next !== 'active') this.#options.onInactive?.()
    this.#options.onPhase?.(next)
  }

  // -------------------------------------------------------------------------
  // inbound
  // -------------------------------------------------------------------------

  #handleRawMessage(data: RawData): void {
    const raw = parseJsonFrame(data)

    if (isTransportControlFrame(raw)) {
      if (raw.kind === 'transport.ack' && raw.messageId !== undefined) {
        // Only the authenticated control peer's ack completes a durable row.
        this.store.markOutboxAcked(raw.messageId)
      } else if (raw.kind === 'transport.reject') {
        const code = rejectCodeOf(raw.error)
        this.#logger.warn('[starhive-node-core] control rejected node envelope', {
          messageId: raw.messageId,
          ...(code === undefined ? {} : { code }),
        })
      }
      return
    }

    const parsed = parseEnvelopeV2(raw)
    if (!parsed.ok) {
      this.#logger.warn('[starhive-node-core] invalid v2 envelope', {
        code: parsed.code,
      })
      return
    }
    const envelope = parsed.envelope

    if (!isControlDirectionAllowed(envelope.type, envelope.payload)) {
      this.#logger.warn('[starhive-node-core] rejected wrong-direction envelope', {
        type: envelope.type,
      })
      return
    }

    switch (envelope.type) {
      case 'device.admission':
        this.#handleAdmission(envelope)
        return
      case 'device.register':
      case 'device.ready':
        return
      default:
        break
    }

    if (!this.isActive) {
      this.#sendReject(envelope.messageId, 'DEVICE_PENDING')
      return
    }
    if (envelope.admissionRevision !== this.#approvalRevision) {
      this.#sendReject(envelope.messageId, 'REVISION_CONFLICT')
      return
    }
    if (deliveryClass(envelope.type) === 'durable') {
      this.#handleDurable(envelope)
    } else {
      this.#handleVolatile(envelope)
    }
  }

  #handleAdmission(envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.admission') return
    const payload = envelope.payload
    if (
      payload.deviceId !== this.#options.deviceId ||
      payload.enrollmentId !== this.#options.enrollmentId
    ) {
      this.#logger.warn('[starhive-node-core] admission identity mismatch')
      this.stop()
      return
    }

    switch (payload.phase) {
      case 'pending':
        // A late/stale pending admission must not tear down an active channel.
        if (this.#phase === 'active' && payload.connectionEpoch === this.#connectionEpoch) {
          return
        }
        this.#connectionEpoch = payload.connectionEpoch
        this.#approvalRevision = payload.approvalRevision
        this.durable.stop()
        this.#setPhase('quarantined')
        return
      case 'approved': {
        if (this.#phase === 'active' && payload.connectionEpoch === this.#connectionEpoch) {
          return
        }
        this.#connectionEpoch = payload.connectionEpoch
        this.#approvalRevision = payload.approvalRevision
        this.durable.stop()
        this.#setPhase('admitted')
        // Plugins are already assembled in this process; echo readiness only.
        // A re-sent approved (control finished loading consumers, or a
        // same-epoch replay) must elicit a fresh ready unless this exact
        // approval already made the connection active above.
        this.#setPhase('ready')
        this.sendVolatile(
          this.#buildEnvelope('device.ready', {
            deviceId: this.#options.deviceId,
            connectionEpoch: payload.connectionEpoch,
            approvalRevision: payload.approvalRevision,
            releaseDigest: this.#options.releaseDigest,
            plugins: [...this.#options.plugins],
            checksPassed: this.#options.checksPassed ?? true,
          }),
        )
        return
      }
      case 'active':
        if (
          this.#connectionEpoch !== undefined &&
          payload.connectionEpoch !== this.#connectionEpoch
        ) {
          this.#sendReject(envelope.messageId, 'REVISION_CONFLICT')
          return
        }
        this.#connectionEpoch = payload.connectionEpoch
        this.#approvalRevision = payload.approvalRevision
        this.#activate()
        return
      case 'rejected':
      case 'revoked':
        this.#logger.warn('[starhive-node-core] device admission ended', {
          phase: payload.phase,
          reasonCode: payload.reasonCode,
        })
        this.stop()
        return
      default:
        return
    }
  }

  #activate(): void {
    if (this.#phase === 'active') return
    this.#setPhase('active')
    // Business channel/queue/reconcile start only now.
    this.durable.markReady()
    void this.#flushOutbox()
    this.#options.onActive?.()
    this.#logger.info('[starhive-node-core] admission active', {
      deviceId: this.#options.deviceId,
      approvalRevision: this.#approvalRevision,
    })
  }

  #handleDurable(envelope: EnvelopeV2): void {
    if (!this.durable.hasConsumer(envelope.type)) {
      this.#sendReject(envelope.messageId, 'NO_DURABLE_CONSUMER')
      return
    }
    const committed = this.store.commitDurableInbox(
      'control',
      '',
      this.#approvalRevision ?? null,
      envelope,
    )
    if (committed.outcome === 'conflict') {
      this.#sendReject(envelope.messageId, 'MESSAGE_ID_CONFLICT')
      return
    }
    this.#sendAck(envelope.messageId, committed.outcome === 'duplicate')
    if (committed.outcome === 'inserted') this.durable.wake()
  }

  #handleVolatile(envelope: EnvelopeV2): void {
    const handlers = this.#volatileHandlers.get(envelope.type)
    if (handlers === undefined || handlers.size === 0) {
      this.#sendReject(envelope.messageId, 'NO_VOLATILE_CONSUMER')
      return
    }
    for (const handler of [...handlers]) {
      try {
        void Promise.resolve(handler(envelope)).catch((error: unknown) => {
          this.#logger.warn('[starhive-node-core] volatile handler failed', {
            type: envelope.type,
            error: error instanceof Error ? error.message : String(error),
          })
        })
      } catch (error) {
        this.#logger.warn('[starhive-node-core] volatile handler failed', {
          type: envelope.type,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  // -------------------------------------------------------------------------
  // outbox flush (ack-driven)
  // -------------------------------------------------------------------------

  async #flushOutbox(): Promise<void> {
    if (this.#flushing || !this.isActive) return
    this.#flushing = true
    try {
      for (;;) {
        const socket = this.#socket
        if (socket === null || socket.readyState !== WebSocket.OPEN) return
        const rows = this.store
          .listUnackedOutbox()
          .filter((row) => (row.envelope as { v?: unknown }).v === 2)
        if (rows.length === 0) return
        let progressed = false
        for (const row of rows) {
          if (socket.readyState !== WebSocket.OPEN) return
          const sent = await sendWithCallback(socket, JSON.stringify(row.envelope))
          if (!sent) return
          // A socket write is an attempt, not delivery evidence.
          this.store.markOutboxAttempt(row.messageId)
          progressed = true
        }
        if (!progressed) return
      }
    } catch (error) {
      this.#logger.warn('[starhive-node-core] durable outbox flush failed', error)
    } finally {
      this.#flushing = false
    }
  }

  // -------------------------------------------------------------------------
  // frames
  // -------------------------------------------------------------------------

  #buildEnvelope(
    type: EnvelopeV2Type,
    payload: unknown,
  ): EnvelopeV2 {
    return envelopeV2Schema.parse({
      v: 2,
      type,
      messageId: newMessageId(),
      correlationId: newCorrelationId(),
      sentAt: nowIso(),
      ...(this.#approvalRevision === undefined
        ? {}
        : { admissionRevision: this.#approvalRevision }),
      payload,
    })
  }

  #sendAck(messageId: string, duplicate: boolean): void {
    this.#sendControl({
      kind: 'transport.ack',
      messageId,
      at: nowIso(),
      duplicate,
    })
  }

  #sendReject(messageId: string, code: string): void {
    this.#sendControl({
      kind: 'transport.reject',
      at: nowIso(),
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
      this.#logger.warn('[starhive-node-core] control frame send failed', error)
    }
  }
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
