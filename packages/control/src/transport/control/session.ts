/**
 * Per-connection session logic for `ControlTransportServer` (oracle-plan §8.2).
 *
 * Owns the handshake state machine and inbound dispatch:
 *
 *   TLS authenticated → registered/quarantined → admitted → ready → active
 *
 * `pending` only accepts register, quarantine heartbeat and admission control.
 * Durable envelopes are rejected **before** the inbox unless a consumer is
 * registered; volatile envelopes never enter inbox/outbox. Every dispatched
 * message carries the frozen {@link AuthenticatedMessageContext}.
 *
 * @module @starhive/control/transport/control/session
 */
import { randomUUID } from 'node:crypto'
import {
  type EnvelopeV2,
  type EnvelopeV2Type,
  type ReadyV2Payload,
  type TtyStreamPayload,
} from '@starhive/contracts'
import type { RawData } from 'ws'
import type { DurableInboxDrainer } from '../drain.js'
import type { TransportInbox } from '../inbox.js'
import type { TtyRelay } from '../tty-relay.js'
import type { AdmissionGate } from './admission.js'
import { registryForChannel, parseChannelEnvelope } from './channels.js'
import {
  contextForConnection,
  isInboundDirectionAllowedForChannel,
  parseJson,
  rawDataToString,
  verifyPeerPayload,
} from './dispatch.js'
import {
  sendAdmission,
  sendAdmissionForState,
} from './admission-messages.js'
import { sendMaintenanceAdmission } from './maintenance.js'
import { activeResultOnly, isBusinessClosed } from './tls-auth.js'
import type { OutboundDispatcher } from './outbound.js'
import type { ConnectionRegistry } from './registry.js'
import {
  type AdmissionDecision,
  type SecureConnection,
  type SecureTransportLogger,
  type VolatileEnvelopeHandler,
} from './types.js'

interface SessionDeps {
  readonly logger: SecureTransportLogger
  readonly registry: ConnectionRegistry
  readonly admission: AdmissionGate
  readonly outbox: OutboundDispatcher
  readonly ttyRelay: TtyRelay
  readonly drainer: DurableInboxDrainer
  readonly inbox: TransportInbox
  readonly volatileHandlers: Map<EnvelopeV2Type, Set<VolatileEnvelopeHandler>>
  readonly emitDevice: (event: Parameters<import('../events.js').DeviceEventListener>[0]) => void
  readonly emitMaintenanceReady: (facts: {
    readonly deviceId: string
    readonly enrollmentId: string
    readonly maintenanceEpoch: string
    readonly approvalRevision: number
  }) => void
  readonly isConsumersReady: () => boolean
  readonly closeConnection: (connection: SecureConnection) => void
  readonly recentTty: Map<string, true>
  readonly duplicateProbeTimeoutMs: number
}

function nowIso(): string {
  return new Date().toISOString()
}

function isTransportControlFrame(
  value: unknown,
): value is { kind: 'transport.ack' | 'transport.reject'; messageId?: string; duplicate?: boolean } {
  if (typeof value !== 'object' || value === null) return false
  const kind = (value as Record<string, unknown>).kind
  return kind === 'transport.ack' || kind === 'transport.reject'
}

export class NodeSessionHandler {
  readonly #deps: SessionDeps

  constructor(deps: SessionDeps) {
    this.#deps = deps
  }

  // -------------------------------------------------------------------------
  // inbound frames
  // -------------------------------------------------------------------------

  handleFrame(connection: SecureConnection, data: RawData): void {
    const raw = parseJson(rawDataToString(data))

    if (isTransportControlFrame(raw)) {
      this.#deps.outbox.handleControlFrame(connection, raw)
      return
    }

    if (connection.channel === 'maintenance') {
      this.#handleMaintenanceFrame(connection, raw)
      return
    }

    const parsed = parseChannelEnvelope('node', raw)
    if (!parsed.ok) {
      this.#deps.outbox.sendReject(connection, parsed.code, parsed.messageId)
      return
    }
    const envelope = parsed.envelope as EnvelopeV2
    connection.lastSeenAt = nowIso()

    if (!isInboundDirectionAllowedForChannel('node', envelope.type, envelope.payload, 'n2c')) {
      this.#deps.outbox.sendReject(connection, 'WRONG_DIRECTION', envelope.messageId)
      return
    }

    // Re-read the admission fact on every node frame: a result-only/business
    // closed transition committed after this connection was established must
    // close the business channel even if the proactive notification was missed.
    if (this.#businessClosedNow(connection)) {
      this.#deps.outbox.sendReject(connection, 'RESULT_ONLY_SCOPE', envelope.messageId)
      this.#rejectConnection(connection, 'RESULT_ONLY_SCOPE')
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
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (envelope.admissionRevision !== connection.approvalRevision) {
      this.#deps.outbox.sendReject(connection, 'REVISION_CONFLICT', envelope.messageId)
      return
    }

    const delivery = registryForChannel('node').deliveryClass(envelope.type)
    if (delivery === 'durable') {
      this.#handleDurable(connection, envelope)
    } else {
      this.#handleVolatile(connection, envelope)
    }
  }

  /**
   * `/maintenance` runtime (WP08). The channel has its own handshake:
   * register → admission → ready → active. Durable events/results are accepted
   * only after ready and only when a consumer is registered; a command never
   * reaches the inbox before that point.
   */
  #handleMaintenanceFrame(connection: SecureConnection, raw: unknown): void {
    const parsed = parseChannelEnvelope('maintenance', raw)
    if (!parsed.ok) {
      this.#deps.outbox.sendReject(connection, parsed.code, parsed.messageId)
      return
    }
    // Refresh before the switch so an already-active connection sees a newly
    // committed result-only scope on the very next frame.
    this.#refreshDecision(connection)
    const envelope = parsed.envelope
    switch (envelope.type) {
      case 'maintenance.register':
        this.#handleMaintenanceRegister(
          connection,
          envelope.payload as import('@starhive/contracts').MaintenanceRegisterPayload,
        )
        return
      case 'maintenance.heartbeat':
        this.#handleMaintenanceHeartbeat(
          connection,
          envelope.payload as import('@starhive/contracts').MaintenanceHeartbeatPayload,
        )
        return
      case 'maintenance.ready':
        this.#handleMaintenanceReady(
          connection,
          envelope.payload as import('@starhive/contracts').MaintenanceReadyPayload,
        )
        return
      case 'maintenance.event':
      case 'maintenance.result':
        this.#handleMaintenanceDurable(connection, envelope)
        return
      default:
        // `maintenance.admission`/`.progress` are c2n or volatile-only; a
        // command/reconcile arriving the other way is a direction violation.
        this.#deps.outbox.sendReject(
          connection,
          this.#resultOnlyRestricted(connection) ? 'RESULT_ONLY_SCOPE' : 'WRONG_DIRECTION',
          envelope.messageId,
        )
        return
    }
  }

  #handleMaintenanceRegister(
    connection: SecureConnection,
    payload: import('@starhive/contracts').MaintenanceRegisterPayload,
  ): void {
    if (payload.deviceId !== connection.peer.deviceId) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH')
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }
    const decision = this.#deps.admission.lookup(payload.deviceId)
    if (decision === undefined) {
      this.#deps.outbox.sendReject(connection, 'UNKNOWN_DEVICE')
      this.#rejectConnection(connection, 'UNKNOWN_DEVICE')
      return
    }
    if (decision.enrollmentId.length > 0 && payload.enrollmentId !== decision.enrollmentId) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH')
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }

    // §7.6: once an uninstall result was committed, the only allowed
    // reconnection is an idempotent result re-delivery inside the scope.
    if (
      (decision.businessClosedAt !== undefined || decision.resultOnly !== undefined) &&
      activeResultOnly(decision) === undefined
    ) {
      sendMaintenanceAdmission(
        this.#deps.outbox,
        connection,
        'revoked',
        payload.maintenanceEpoch,
        this.#deps.logger,
      )
      this.#rejectConnection(connection, 'RESULT_ONLY_EXPIRED')
      return
    }

    // Same `(deviceId, channel)` duplicate handling as `/node`, without ever
    // affecting the business connection.
    const existing = this.#deps.registry
      .listAll()
      .find(
        (candidate) =>
          candidate !== connection &&
          candidate.channel === 'maintenance' &&
          candidate.deviceId === payload.deviceId &&
          candidate.phase !== 'disconnected',
      )
    if (existing !== undefined) {
      try {
        existing.socket.terminate()
      } catch {
        // already gone
      }
      this.#deps.registry.delete(existing)
      this.#deps.closeConnection(existing)
    }

    connection.deviceId = payload.deviceId
    connection.enrollmentId = payload.enrollmentId
    connection.bootId = payload.bootId
    connection.approvalRevision = decision.approvalRevision
    connection.decision = decision
    connection.registered = true
    connection.connectionEpoch = payload.maintenanceEpoch
    connection.phase = 'quarantined'
    connection.lastSeenAt = nowIso()
    this.#deps.registry.bind(connection, payload.deviceId, payload.enrollmentId)
    this.#deps.logger.info('[starhive-transport] maintenance registered', {
      deviceId: payload.deviceId,
      approvalState: decision.approvalState,
      supervisorVersion: payload.supervisorVersion,
    })

    if (decision.approvalState === 'rejected' || decision.approvalState === 'revoked') {
      sendMaintenanceAdmission(
        this.#deps.outbox,
        connection,
        decision.approvalState,
        payload.maintenanceEpoch,
        this.#deps.logger,
      )
      this.#rejectConnection(connection, 'DEVICE_REVOKED')
      return
    }
    if (decision.approvalState === 'pending') {
      sendMaintenanceAdmission(
        this.#deps.outbox,
        connection,
        'pending',
        payload.maintenanceEpoch,
        this.#deps.logger,
      )
      return
    }
    connection.phase = 'admitted'
    sendMaintenanceAdmission(
      this.#deps.outbox,
      connection,
      'approved',
      payload.maintenanceEpoch,
      this.#deps.logger,
    )
  }

  #handleMaintenanceReady(
    connection: SecureConnection,
    payload: import('@starhive/contracts').MaintenanceReadyPayload,
  ): void {
    if (connection.deviceId === undefined || connection.enrollmentId === undefined) {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING')
      return
    }
    if (connection.phase !== 'admitted' && connection.phase !== 'active') {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING')
      return
    }
    if (
      payload.deviceId !== connection.deviceId ||
      payload.maintenanceEpoch !== connection.connectionEpoch ||
      payload.approvalRevision !== connection.approvalRevision
    ) {
      this.#deps.outbox.sendReject(connection, 'REVISION_CONFLICT')
      return
    }
    if (!payload.checksPassed) {
      this.#deps.outbox.sendReject(connection, 'READY_CHECKS_FAILED')
      return
    }
    if (!this.#deps.isConsumersReady()) {
      this.#deps.outbox.sendReject(connection, 'CONSUMERS_NOT_READY')
      return
    }
    if (connection.phase === 'active') {
      // Idempotent replay: never emit a second maintenance-ready projection.
      return
    }
    connection.phase = 'active'
    connection.lastSeenAt = nowIso()
    sendMaintenanceAdmission(
      this.#deps.outbox,
      connection,
      'active',
      connection.connectionEpoch,
      this.#deps.logger,
    )
    this.#deps.drainer.wake()
    this.#deps.emitMaintenanceReady({
      deviceId: connection.deviceId,
      enrollmentId: connection.enrollmentId,
      maintenanceEpoch: connection.connectionEpoch,
      approvalRevision: connection.approvalRevision,
    })
    this.#deps.logger.info('[starhive-transport] maintenance active', {
      deviceId: connection.deviceId,
    })
  }

  #handleMaintenanceHeartbeat(
    connection: SecureConnection,
    payload: import('@starhive/contracts').MaintenanceHeartbeatPayload,
  ): void {
    if (
      connection.deviceId === undefined ||
      payload.deviceId !== connection.deviceId ||
      (connection.bootId !== undefined && payload.bootId !== connection.bootId)
    ) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH')
      return
    }
    connection.lastSeenAt = nowIso()
  }

  #handleMaintenanceDurable(
    connection: SecureConnection,
    envelope: import('./channels.js').MaintenanceEnvelopeV2,
  ): void {
    if (this.#resultOnlyRestricted(connection)) {
      // Result-only exception: exactly the scoped uninstall result may pass.
      // Events/progress and any other operation are ordinary maintenance and
      // stay closed; this never widens to `/maintenance` commands.
      const scope = activeResultOnly(connection.decision)
      const payload = envelope.payload as {
        readonly operationId?: unknown
        readonly kind?: unknown
      }
      if (
        envelope.type !== 'maintenance.result' ||
        scope === undefined ||
        payload.operationId !== scope.operationId ||
        payload.kind !== 'uninstall'
      ) {
        this.#deps.outbox.sendReject(connection, 'RESULT_ONLY_SCOPE', envelope.messageId)
        return
      }
    }
    if (
      connection.deviceId === undefined ||
      connection.enrollmentId === undefined ||
      connection.connectionEpoch === undefined ||
      connection.bootId === undefined
    ) {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (connection.phase !== 'active') {
      this.#deps.outbox.sendReject(connection, 'MAINTENANCE_NOT_READY', envelope.messageId)
      return
    }
    if (!this.#deps.drainer.hasConsumer(envelope.type)) {
      this.#deps.outbox.sendReject(connection, 'NO_DURABLE_CONSUMER', envelope.messageId)
      return
    }
    const committed = this.#deps.inbox.commitDurable({
      peerDeviceId: connection.deviceId,
      peerEnrollmentId: connection.enrollmentId,
      admissionRevision: connection.approvalRevision,
      channel: 'maintenance',
      bootId: connection.bootId,
      connectionEpoch: connection.connectionEpoch,
      envelope: envelope as unknown as EnvelopeV2,
    })
    if (committed.outcome === 'conflict') {
      this.#deps.outbox.sendReject(connection, 'MESSAGE_ID_CONFLICT', envelope.messageId)
      return
    }
    this.#deps.outbox.sendAck(
      connection,
      envelope.messageId,
      committed.outcome === 'duplicate',
    )
    if (committed.outcome === 'inserted') this.#deps.drainer.wake()
  }

  /** True when this identity may only use the uninstall result-only path. */
  #resultOnlyRestricted(connection: SecureConnection): boolean {
    return (
      connection.decision?.businessClosedAt !== undefined ||
      connection.decision?.resultOnly !== undefined
    )
  }

  /**
   * Refresh the cached admission decision from the authoritative provider.
   * An absent/failing provider leaves the previous decision untouched; the
   * provider itself fails closed on its own paths.
   */
  #refreshDecision(connection: SecureConnection): void {
    if (connection.deviceId === undefined) return
    const decision = this.#deps.admission.lookup(connection.deviceId)
    if (decision !== undefined) connection.decision = decision
  }

  /** True once ordinary business (including any node frame) is closed. */
  #businessClosedNow(connection: SecureConnection): boolean {
    this.#refreshDecision(connection)
    return isBusinessClosed(connection.decision)
  }

  // -------------------------------------------------------------------------
  // register / handshake
  // -------------------------------------------------------------------------

  #handleRegister(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.register') return
    const payload = envelope.payload
    if (payload.deviceId !== connection.peer.deviceId) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }
    const decision = this.#deps.admission.lookup(payload.deviceId)
    if (decision === undefined) {
      this.#deps.outbox.sendReject(connection, 'UNKNOWN_DEVICE', envelope.messageId)
      this.#rejectConnection(connection, 'UNKNOWN_DEVICE')
      return
    }
    if (
      decision.enrollmentId.length > 0 &&
      payload.enrollmentId !== decision.enrollmentId
    ) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      this.#rejectConnection(connection, 'IDENTITY_MISMATCH')
      return
    }

    if (connection.registered && connection.deviceId !== undefined) {
      // A repeated register on the same socket only refreshes liveness.
      sendAdmissionForState(
        {
          outbox: this.#deps.outbox,
          rejectConnection: (target, code) => this.#rejectConnection(target, code),
          logger: this.#deps.logger,
        },
        connection,
      )
      return
    }

    const existing = this.#findDuplicate(connection, payload.deviceId)
    if (existing !== undefined) {
      // Never let a later connection silently replace a healthy one.
      connection.deviceId = payload.deviceId
      this.#deps.registry.probeExisting(
        existing,
        this.#deps.duplicateProbeTimeoutMs,
        () => {
          this.#deps.logger.warn('[starhive-transport] closing unresponsive duplicate', {
            deviceId: payload.deviceId,
            previousConnectionId: existing.connectionId,
          })
          existing.socket.terminate()
          this.#deps.registry.delete(existing)
          this.#deps.closeConnection(existing)
          this.#acceptRegisteredConnection(connection, payload, decision, existing.connectionId)
        },
        () => {
          this.#deps.outbox.sendReject(
            connection,
            'DEVICE_ALREADY_CONNECTED',
            envelope.messageId,
          )
          this.#rejectConnection(connection, 'DEVICE_ALREADY_CONNECTED')
        },
      )
      return
    }

    this.#acceptRegisteredConnection(connection, payload, decision)
  }

  /**
   * Duplicate detection is per `(deviceId, channel)`, never across channels:
   * a supervisor reconnecting `/maintenance` cannot be mistaken for a second
   * broker, and vice versa.
   */
  #findDuplicate(
    connection: SecureConnection,
    deviceId: string,
  ): SecureConnection | undefined {
    return this.#deps.registry
      .listAll()
      .find(
        (candidate) =>
          candidate !== connection &&
          candidate.channel === connection.channel &&
          candidate.deviceId === deviceId &&
          candidate.phase !== 'disconnected',
      )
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
    connection.releaseDigest = payload.releaseDigest
    connection.decision = decision
    connection.approvalRevision = decision.approvalRevision
    connection.registered = true
    connection.phase = 'quarantined'
    connection.connectionEpoch = randomUUID()
    connection.lastSeenAt = nowIso()
    this.#deps.registry.bind(connection, payload.deviceId, payload.enrollmentId)
    if (previousConnectionId !== undefined) {
      this.#deps.emitDevice({
        type: 'device.superseded',
        deviceId: payload.deviceId,
        connectionId: connection.connectionId,
        previousConnectionId,
        lastSeenAt: connection.lastSeenAt,
      })
    }
    this.#deps.emitDevice({
      type: 'device.seen',
      deviceId: payload.deviceId,
      capabilities: payload.capabilities,
      lastSeenAt: connection.lastSeenAt,
      connectionId: connection.connectionId,
      ...(payload.stateVersion === undefined ? {} : { stateVersion: payload.stateVersion }),
    })
    sendAdmissionForState(
        {
          outbox: this.#deps.outbox,
          rejectConnection: (target, code) => this.#rejectConnection(target, code),
          logger: this.#deps.logger,
        },
        connection,
      )
    this.#deps.logger.info('[starhive-transport] device registered', {
      deviceId: payload.deviceId,
      connectionId: connection.connectionId,
      channel: connection.channel,
      approvalState: decision.approvalState,
    })
  }

  #handleHeartbeat(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (envelope.type !== 'device.heartbeat') return
    if (!connection.registered || connection.deviceId !== envelope.payload.deviceId) {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (connection.bootId !== undefined && connection.bootId !== envelope.payload.bootId) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      return
    }
    const expected =
      connection.phase === 'active'
        ? 'active'
        : connection.phase === 'admitted' || connection.phase === 'ready'
          ? 'ready'
          : 'quarantined'
    if (envelope.payload.phase !== expected) {
      this.#deps.outbox.sendReject(connection, 'ADMISSION_PHASE_MISMATCH', envelope.messageId)
      return
    }
    connection.lastSeenAt = nowIso()
    this.#deps.emitDevice({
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
    if (connection.phase !== 'admitted' && connection.phase !== 'active') {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (
      connection.deviceId !== payload.deviceId ||
      connection.connectionEpoch !== payload.connectionEpoch ||
      connection.approvalRevision !== payload.approvalRevision
    ) {
      this.#deps.outbox.sendReject(connection, 'REVISION_CONFLICT', envelope.messageId)
      return
    }
    if (!payload.checksPassed) {
      this.#deps.outbox.sendReject(connection, 'READY_CHECKS_FAILED', envelope.messageId)
      return
    }
    if (!this.#deps.isConsumersReady()) {
      // Consumers not loaded: never mark active, node retries after re-admission.
      this.#deps.outbox.sendReject(connection, 'CONSUMERS_NOT_READY', envelope.messageId)
      return
    }
    if (connection.phase === 'active') {
      // Idempotent replay of a ready echo that already made this connection
      // active. Acknowledge by doing nothing: no reject and no second active
      // projection.
      return
    }

    connection.phase = 'active'
    sendAdmission(
      this.#deps.outbox,
      connection,
      'active',
      undefined,
      this.#deps.logger,
    )
    this.#deps.drainer.wake()
    this.#deps.logger.info('[starhive-transport] connection active', {
      deviceId: connection.deviceId,
      connectionId: connection.connectionId,
    })
  }

  // -------------------------------------------------------------------------
  // business envelopes
  // -------------------------------------------------------------------------

  #handleDurable(connection: SecureConnection, envelope: EnvelopeV2): void {
    if (connection.deviceId === undefined || connection.enrollmentId === undefined) {
      this.#deps.outbox.sendReject(connection, 'DEVICE_PENDING', envelope.messageId)
      return
    }
    if (!this.#deps.drainer.hasConsumer(envelope.type)) {
      // No consumer means this type is not accepted as new durable work.
      this.#deps.outbox.sendReject(connection, 'NO_DURABLE_CONSUMER', envelope.messageId)
      return
    }
    if (connection.connectionEpoch === undefined || connection.bootId === undefined) {
      this.#deps.outbox.sendReject(connection, 'IDENTITY_MISMATCH', envelope.messageId)
      return
    }
    const context = contextForConnection(connection)
    const binding = verifyPeerPayload(envelope, context)
    if (!binding.ok) {
      this.#deps.outbox.sendReject(connection, binding.code, envelope.messageId)
      return
    }
    const committed = this.#deps.inbox.commitDurable({
      peerDeviceId: connection.deviceId,
      peerEnrollmentId: connection.enrollmentId,
      admissionRevision: connection.approvalRevision,
      channel: connection.channel,
      bootId: connection.bootId,
      connectionEpoch: connection.connectionEpoch,
      envelope,
    })
    if (committed.outcome === 'conflict') {
      this.#deps.outbox.sendReject(connection, 'MESSAGE_ID_CONFLICT', envelope.messageId)
      return
    }
    this.#deps.outbox.sendAck(
      connection,
      envelope.messageId,
      committed.outcome === 'duplicate',
    )
    if (committed.outcome === 'inserted') this.#deps.drainer.wake()
  }

  #handleVolatile(connection: SecureConnection, envelope: EnvelopeV2): void {
    const handlers = this.#deps.volatileHandlers.get(envelope.type)
    const relaysTty = envelope.type === 'tty.stream'
    if (!relaysTty && (handlers === undefined || handlers.size === 0)) {
      this.#deps.outbox.sendReject(connection, 'NO_VOLATILE_CONSUMER', envelope.messageId)
      return
    }
    const context = contextForConnection(connection)
    const binding = verifyPeerPayload(envelope, context)
    if (!binding.ok) {
      this.#deps.outbox.sendReject(connection, binding.code, envelope.messageId)
      return
    }
    if (relaysTty) this.#ingestTtyStream(connection, envelope)
    this.#deps.outbox.sendAck(connection, envelope.messageId, false)
    if (handlers === undefined) return
    for (const handler of [...handlers]) {
      try {
        void Promise.resolve(handler(envelope, context)).catch((error: unknown) => {
          // Metadata only: terminal payloads never reach the log.
          this.#deps.logger.warn('[starhive-transport] volatile handler failed', {
            type: envelope.type,
            error: error instanceof Error ? error.name : 'unknown',
          })
        })
      } catch (error) {
        this.#deps.logger.warn('[starhive-transport] volatile handler failed', {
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
    const dedupe = this.#deps.recentTty
    const duplicate = dedupe.has(envelope.messageId)
    dedupe.set(envelope.messageId, true)
    while (dedupe.size > 2_048) {
      const oldest = dedupe.keys().next()
      if (oldest.done === true) break
      dedupe.delete(oldest.value)
    }
    if (duplicate) return
    try {
      const result = this.#deps.ttyRelay.ingest(
        deviceId,
        envelope.payload as unknown as TtyStreamPayload,
      )
      if (result.droppedFrames > 0) {
        this.#deps.logger.warn('[starhive-transport] tty relay dropped frames', {
          deviceId,
          streamId: result.streamId,
          droppedFrames: result.droppedFrames,
        })
      }
    } catch (error) {
      this.#deps.logger.warn('[starhive-transport] tty relay ingest failed', {
        deviceId,
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  #rejectConnection(connection: SecureConnection, code: string): void {
    this.#deps.outbox.sendReject(connection, code)
    try {
      connection.socket.close()
    } catch {
      connection.socket.terminate()
    }
  }
}
