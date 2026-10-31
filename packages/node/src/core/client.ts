/**
 * node-core WS client (docs/21 §1.2, §4.2).
 *
 * Receive path is the contract that matters:
 *   parseEnvelope → INSERT OR IGNORE inbox → ack → dispatch (first copy only).
 * Validation failures never throw and never close the socket; they go back as a
 * structured `transport.reject` frame carrying the parser's error object.
 *
 * Send path is messageId-idempotent: `send()` persists to the outbox first, so a
 * repeated messageId is neither re-sent nor allowed to carry a different body.
 *
 * @module @starhive/node/core/client
 */
import { WebSocket, type RawData } from 'ws'
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  newCorrelationId,
  newMessageId,
  parseEnvelope,
  type Envelope,
  type EnvelopeOfType,
  type EnvelopeType,
  type ReconcileResponsePayload,
} from '@starhive/contracts'
import {
  isReconcileRequest,
  unavailableResponse,
  type ReconcileSource,
} from './reconcile.js'
import {
  resolveNodeCoreConfig,
  type NodeCoreConfigOptions,
  type NodeCoreLogger,
  type ResolvedNodeCoreConfig,
} from './config.js'
import { NodeCoreError } from './errors.js'
import {
  isTransportControlFrame,
  parseJsonFrame,
  serializeEnvelope,
  type EnvelopeDraft,
  type NodeRejection,
  type TransportControlFrame,
} from './protocol.js'
import { NodeStore } from './store.js'
import { ReconnectBackoff } from './backoff.js'

export type NodeCoreConnectionState = 'idle' | 'connecting' | 'open' | 'closed'

/** Handler for one contract envelope type. Returned promise is awaited before status flips. */
export type EnvelopeHandler<T extends EnvelopeType> = (
  envelope: EnvelopeOfType<T>,
) => void | Promise<void>

type AnyEnvelopeHandler = (envelope: Envelope) => void | Promise<void>

export type ConnectionStateListener = (state: NodeCoreConnectionState) => void

const NOOP_LOGGER: NodeCoreLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export class NodeCore {
  readonly config: ResolvedNodeCoreConfig
  readonly store: NodeStore

  private readonly logger: NodeCoreLogger
  private readonly handlers = new Map<EnvelopeType, Set<AnyEnvelopeHandler>>()
  private readonly stateListeners = new Set<ConnectionStateListener>()
  private readonly reconnectBackoff: ReconnectBackoff
  private socket: WebSocket | null = null
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private started = false
  private flushing = false
  private currentState: NodeCoreConnectionState = 'idle'
  private reconcileSource: ReconcileSource | undefined

  constructor(options: NodeCoreConfigOptions) {
    this.config = resolveNodeCoreConfig(options)
    this.logger = options.logger ?? NOOP_LOGGER
    this.reconnectBackoff = new ReconnectBackoff({
      baseDelayMs: this.config.reconnectDelayMs,
      maxDelayMs: this.config.reconnectMaxDelayMs,
      // M0's `reconnectJitterMs` was 0 in deterministic tests and non-zero in
      // production; keep that switch while the span itself becomes full jitter.
      fullJitter: this.config.reconnectJitterMs > 0,
    })
    this.store = new NodeStore({
      path: this.config.databasePath,
      logger: this.logger,
    })
    // The wire side of reconcile lives here; the durable event source belongs
    // to the plugin that owns the stream (node-exec).
    this.on('sync.reconcile', (envelope) => this.handleReconcile(envelope))
  }

  get state(): NodeCoreConnectionState {
    return this.currentState
  }

  get isOpen(): boolean {
    return this.currentState === 'open' && this.socket?.readyState === WebSocket.OPEN
  }

  /** Begin connecting (and reconnecting). Idempotent. */
  start(): void {
    if (this.started) return
    this.started = true
    this.connect()
  }

  /** Stop reconnecting and drop the socket, keeping the store open for inspection. */
  stop(): void {
    this.started = false
    this.clearReconnectTimer()
    this.stopHeartbeat()

    const socket = this.socket
    this.socket = null
    if (socket !== null) {
      socket.removeAllListeners()
      socket.on('error', () => {})
      try {
        socket.close()
      } catch (error) {
        this.logger.warn('[starhive-node-core] failed to close socket', error)
      }
    }
    this.setState('closed')
  }

  /** Full teardown: disconnect and close the local database. */
  close(): void {
    this.stop()
    this.store.close()
  }

  /**
   * Register a handler for an envelope type.
   *
   * A valid envelope with no handler is persisted, then rejected with
   * `unregistered_type` and marked `rejected` in the inbox (the connection stays up).
   */
  on<T extends EnvelopeType>(type: T, handler: EnvelopeHandler<T>): () => void {
    const wrapped = handler as AnyEnvelopeHandler
    const set = this.handlers.get(type) ?? new Set<AnyEnvelopeHandler>()
    set.add(wrapped)
    this.handlers.set(type, set)
    return () => {
      set.delete(wrapped)
      if (set.size === 0) this.handlers.delete(type)
    }
  }

  /** Subscribe to connection state. The current state is delivered immediately. */
  onState(listener: ConnectionStateListener): () => void {
    this.stateListeners.add(listener)
    listener(this.currentState)
    return () => {
      this.stateListeners.delete(listener)
    }
  }

  /**
   * Register the durable event source used to answer `sync.reconcile` requests.
   *
   * Replacing a source returns the previous one via the dispose callback (the
   * caller can restore it). Without a source node-core answers with gaps.
   */
  setReconcileSource(source: ReconcileSource): () => void {
    const previous = this.reconcileSource
    this.reconcileSource = source
    return () => {
      if (this.reconcileSource === source) this.reconcileSource = previous
    }
  }

  /** Answer one `sync.reconcile` request with a durable, contiguous range. */
  private async handleReconcile(
    envelope: EnvelopeOfType<'sync.reconcile'>,
  ): Promise<void> {
    const payload = envelope.payload
    if (!isReconcileRequest(payload)) {
      // A response addressed back to us carries no action.
      this.logger.info('[starhive-node-core] reconcile response observed', {
        messageId: envelope.messageId,
        correlationId: envelope.correlationId,
      })
      return
    }

    let response: ReconcileResponsePayload
    try {
      response =
        this.reconcileSource === undefined
          ? unavailableResponse(payload, 'reconcile_source_unavailable')
          : await this.reconcileSource(payload)
    } catch (error) {
      this.logger.error('[starhive-node-core] reconcile source failed', {
        messageId: envelope.messageId,
        error: error instanceof Error ? error.message : String(error),
      })
      response = unavailableResponse(payload, 'reconcile_source_failed')
    }

    // The response identity is derived from the request so a re-delivered
    // request (same messageId) produces the same outbox row, not a second one.
    this.send({
      type: 'sync.reconcile',
      messageId: `reconcile:${envelope.messageId}`,
      correlationId: envelope.messageId,
      payload: response,
    })
  }

  /**
   * Queue an outbound envelope and return it (with generated IDs).
   *
   * The outbox is keyed by messageId: a repeated call with the same messageId and
   * the same body is a no-op (flushed again if still pending); a different body is
   * a `message_id_conflict`.
   */
  send(draft: EnvelopeDraft): Envelope {
    // messageId is the identity; defaults generated for correlationId/sentAt must
    // not make an identical resend look like a conflict.
    if (draft.messageId !== undefined) {
      const existing = this.store.getOutbox(draft.messageId)
      if (existing !== undefined) {
        this.assertSameMessage(draft, existing.envelope)
        void this.flushOutbox()
        return existing.envelope
      }
    }

    const envelope = this.buildEnvelope(draft)
    this.store.insertOutbox(envelope)
    void this.flushOutbox()
    return envelope
  }

  private assertSameMessage(draft: EnvelopeDraft, existing: Envelope): void {
    const same =
      draft.type === existing.type &&
      JSON.stringify(draft.payload) === JSON.stringify(existing.payload) &&
      (draft.correlationId === undefined || draft.correlationId === existing.correlationId) &&
      (draft.sentAt === undefined || draft.sentAt === existing.sentAt) &&
      (draft.deadline === undefined || draft.deadline === existing.deadline)
    if (same) return
    throw new NodeCoreError(
      'message_id_conflict',
      `messageId ${existing.messageId} was already used with a different envelope`,
    )
  }

  // -------------------------------------------------------------------------
  // connection lifecycle
  // -------------------------------------------------------------------------

  private connect(): void {
    if (!this.started) return
    this.setState('connecting')

    let socket: WebSocket
    try {
      socket = this.config.token
        ? new WebSocket(this.config.serverUrl, {
            headers: { Authorization: `Bearer ${this.config.token}` },
          })
        : new WebSocket(this.config.serverUrl)
    } catch (error) {
      this.logger.error('[starhive-node-core] failed to create websocket', error)
      this.scheduleReconnect()
      return
    }

    this.socket = socket
    socket.on('open', () => {
      if (this.socket !== socket) return
      this.handleOpen()
    })
    socket.on('message', (data: RawData) => {
      if (this.socket !== socket) return
      this.handleRawMessage(data)
    })
    socket.on('close', () => {
      if (this.socket !== socket) return
      this.socket = null
      this.handleClose()
    })
    socket.on('error', (error: Error) => {
      // `close` follows and drives reconnect; only surface the error here.
      this.logger.warn('[starhive-node-core] websocket error', error)
    })
  }

  private handleOpen(): void {
    this.reconnectBackoff.reset()
    this.setState('open')
    // Register on every connection so a reconnect restores control's view of this node.
    this.sendEphemeral({
      type: 'device.register',
      payload: {
        deviceId: this.config.deviceId,
        publicKey: this.config.publicKey,
        capabilities: this.config.capabilities,
      },
    })
    this.startHeartbeat()
    void this.flushOutbox()
  }

  private handleClose(): void {
    this.stopHeartbeat()
    this.setState('closed')
    if (this.started) this.scheduleReconnect()
  }

  private scheduleReconnect(): void {
    if (this.reconnectTimer !== null || !this.started) return
    const delay = this.reconnectBackoff.nextDelayMs()
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      this.connect()
    }, delay)
    this.reconnectTimer.unref?.()
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private startHeartbeat(): void {
    this.stopHeartbeat()
    if (this.config.heartbeatIntervalMs <= 0) return
    this.heartbeatTimer = setInterval(() => {
      if (!this.isOpen) return
      this.sendEphemeral({
        type: 'device.heartbeat',
        payload: { deviceId: this.config.deviceId, status: 'online' },
      })
    }, this.config.heartbeatIntervalMs)
    this.heartbeatTimer.unref?.()
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer === null) return
    clearInterval(this.heartbeatTimer)
    this.heartbeatTimer = null
  }

  private setState(next: NodeCoreConnectionState): void {
    if (this.currentState === next) return
    this.currentState = next
    for (const listener of [...this.stateListeners]) listener(next)
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  private buildEnvelope(draft: EnvelopeDraft): Envelope {
    const candidate: Record<string, unknown> = {
      v: ENVELOPE_VERSION,
      type: draft.type,
      messageId: draft.messageId ?? newMessageId(),
      correlationId: draft.correlationId ?? newCorrelationId(),
      sentAt: draft.sentAt ?? new Date().toISOString(),
      payload: draft.payload,
    }
    if (draft.deadline !== undefined) candidate.deadline = draft.deadline

    const parsed = envelopeSchema.safeParse(candidate)
    if (!parsed.success) {
      throw new NodeCoreError(
        'invalid_envelope',
        `refusing to send an invalid ${draft.type} envelope`,
        parsed.error.issues,
      )
    }
    return parsed.data
  }

  /**
   * Volatile send: no outbox row, no reconnect replay. Used by tty bytes and
   * attachment control (oracle-plan §2.5); a dropped socket discards the frame.
   */
  sendVolatile(draft: EnvelopeDraft): Envelope {
    return this.sendEphemeral(draft)
  }

  /** Registration/heartbeat: not persisted (they are per-connection liveness, not work). */
  private sendEphemeral(draft: EnvelopeDraft): Envelope {
    const envelope = this.buildEnvelope(draft)
    this.sendOnSocket(JSON.stringify(envelope))
    return envelope
  }

  private sendOnSocket(data: string): boolean {
    const socket = this.socket
    if (socket === null || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(data)
      return true
    } catch (error) {
      this.logger.warn('[starhive-node-core] socket send failed', error)
      return false
    }
  }

  private async flushOutbox(): Promise<void> {
    if (this.flushing || !this.isOpen) return
    this.flushing = true
    try {
      while (this.isOpen) {
        const socket = this.socket
        if (socket === null || !this.isOpen) return
        const rows = this.store.listUnsentOutbox()
        if (rows.length === 0) break
        let progressed = false
        for (const row of rows) {
          if (!this.isOpen) return
          const sent = await sendWithCallback(socket, serializeEnvelope(row.envelope))
          if (!sent) return
          this.store.markOutboxSent(row.messageId)
          progressed = true
        }
        // A send() during this pass may have appended another row; loop again.
        if (!progressed) break
      }
    } catch (error) {
      this.logger.warn('[starhive-node-core] outbox flush failed', error)
    } finally {
      this.flushing = false
    }
  }

  // -------------------------------------------------------------------------
  // inbound: persist → ack → dispatch
  // -------------------------------------------------------------------------

  private handleRawMessage(data: RawData): void {
    const raw = parseJsonFrame(data)

    if (isTransportControlFrame(raw)) {
      this.handleControlFrame(raw)
      return
    }

    const result = parseEnvelope(raw)
    if (!result.ok) {
      this.reject(result, extractMessageId(raw))
      return
    }

    const envelope = result.envelope
    // tty bytes/attachment control are volatile: memory-only dispatch, no inbox
    // row, no duplicate persistence, no replay after reconnect.
    if (envelope.type.startsWith('tty.')) {
      this.ack(envelope.messageId, false)
      this.dispatchVolatile(envelope)
      return
    }
    const inserted = this.store.insertInbox(envelope)
    this.ack(envelope.messageId, !inserted)

    if (!inserted) {
      this.logger.info('[starhive-node-core] duplicate message ignored', {
        messageId: envelope.messageId,
        type: envelope.type,
      })
      return
    }

    this.dispatch(envelope)
  }

  /**
   * Control→node frames acknowledge or reject node-originated envelopes
   * (register/heartbeat, later business sends). M0 observes them only — send()
   * does not await control acks, so there is nothing to resolve. They must not
   * fall through to parseEnvelope: an ack frame is not an envelope, and
   * treating it as one produced spurious transport.reject noise on the wire.
   */
  private handleControlFrame(frame: TransportControlFrame): void {
    if (frame.kind === 'transport.ack') {
      this.logger.info('[starhive-node-core] control ack observed', {
        messageId: frame.messageId,
      })
      return
    }
    this.logger.warn('[starhive-node-core] control rejected node envelope', {
      messageId: frame.messageId,
      error: JSON.stringify(frame.error),
    })
  }

  private dispatch(envelope: Envelope): void {
    const handlers = this.handlers.get(envelope.type)
    if (handlers === undefined || handlers.size === 0) {
      this.store.setInboxStatus(envelope.messageId, 'rejected')
      this.reject(
        { ok: false, code: 'unregistered_type', type: envelope.type },
        envelope.messageId,
      )
      return
    }
    void this.runHandlers(envelope, [...handlers])
  }

  /** Volatile dispatch: handler failure is reported, no inbox row to update. */
  private dispatchVolatile(envelope: Envelope): void {
    const handlers = this.handlers.get(envelope.type)
    if (handlers === undefined || handlers.size === 0) {
      this.reject(
        { ok: false, code: 'unregistered_type', type: envelope.type },
        envelope.messageId,
      )
      return
    }
    void (async () => {
      try {
        for (const handler of [...handlers]) await handler(envelope)
      } catch (error) {
        // Metadata only; terminal payloads never enter logs.
        this.logger.warn('[starhive-node-core] volatile handler failed', {
          messageId: envelope.messageId,
          type: envelope.type,
          error: error instanceof Error ? error.name : 'unknown',
        })
      }
    })()
  }

  private async runHandlers(
    envelope: Envelope,
    handlers: readonly AnyEnvelopeHandler[],
  ): Promise<void> {
    try {
      for (const handler of handlers) await handler(envelope)
      this.store.setInboxStatus(envelope.messageId, 'processed')
    } catch (error) {
      this.store.setInboxStatus(envelope.messageId, 'failed')
      this.logger.error('[starhive-node-core] handler failed', {
        messageId: envelope.messageId,
        type: envelope.type,
        error: error instanceof Error ? error.name : 'unknown',
      })
      this.reject(
        {
          ok: false,
          code: 'handler_error',
          type: envelope.type,
          message: error instanceof Error ? error.name : 'unknown',
        },
        envelope.messageId,
      )
    }
  }

  private ack(messageId: string, duplicate: boolean): void {
    this.sendControl({
      kind: 'transport.ack',
      messageId,
      at: new Date().toISOString(),
      duplicate,
    })
  }

  private reject(error: NodeRejection, messageId?: string): void {
    const rejection: TransportControlFrame = {
      kind: 'transport.reject',
      at: new Date().toISOString(),
      ...(messageId === undefined ? {} : { messageId }),
      error,
    }
    // Metadata only: a rejection may carry a parser object for the peer, but it
    // is never dumped into normal/error logs (oracle-plan §2.5).
    this.logger.warn('[starhive-node-core] rejected inbound message', {
      code: rejection.error.code,
      type: 'type' in rejection.error ? rejection.error.type : undefined,
      messageId: rejection.messageId,
    })
    this.sendControl(rejection)
  }

  private sendControl(frame: TransportControlFrame): void {
    if (!this.sendOnSocket(JSON.stringify(frame))) {
      this.logger.warn('[starhive-node-core] transport control frame dropped (socket not open)', frame)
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

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

function extractMessageId(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const messageId = (raw as Record<string, unknown>).messageId
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined
}
