/**
 * `ControlTransportServer` — control's mTLS node/maintenance listener
 * (oracle-plan §1, §8.1/§8.2/§8.4).
 *
 * This module owns the HTTPS shell and connection lifecycle. Authentication
 * lives in `tls-auth.ts`, path routing in `path-acl.ts`, admission in
 * `admission.ts`, the per-channel registry in `registry.ts`, inbound dispatch in
 * `session.ts` and outbound delivery in `outbound.ts`.
 *
 * Start order per upgrade:
 *
 *   1. exact path ACL (before any certificate work);
 *   2. TLS client certificate → immutable peer;
 *   3. admission decision + SPKI/serial pin;
 *   4. channel capability (`/maintenance` requires `capabilities.maintenance`).
 *
 * @module @starhive/control/transport/control/server
 */
import { randomUUID } from 'node:crypto'
import {
  TTY_MAX_QUEUE_BYTES,
  type DeviceId,
  type Envelope,
  type EnvelopeV2,
  type EnvelopeV2Type,
} from '@starhive/contracts'
import type { RawData } from 'ws'
import type { OutboxDrainResult, StoreService } from '../../core/store/index.js'
import {
  DurableInboxDrainer,
  type DurableConsumer,
  type DurableConsumerContext,
  type DurableDrainLogger,
} from '../drain.js'
import {
  type DeliveryEvent,
  type DeliveryEventListener,
  type DeviceEventListener,
  type InboundEnvelopeType,
  type InboundHandler,
} from '../events.js'
import { TransportInbox, type DurableInboxRow } from '../inbox.js'
import {
  TtyRelay,
  type TtyRelayListener,
  type TtyRelayReadResult,
  type TtyRelayStreamView,
} from '../tty-relay.js'
import { AdmissionGate } from './admission.js'
import { TransportEventFanout } from './events.js'
import { sendAdmission, sendApprovedAdmission } from './admission-messages.js'
import { sendMaintenanceAdmission } from './maintenance.js'
import { TlsListener } from './listener.js'
import type { BootstrapEnrollmentService } from '../bootstrap/enrollment.js'
import type { DeviceEnrollmentSlotPort } from '../bootstrap/types.js'
import { ConnectionRegistry } from './registry.js'
import { OutboundDispatcher } from './outbound.js'
import { MAINTENANCE_ROUTE, TransportPathAcl, type TransportRoute } from './path-acl.js'
import { NodeSessionHandler } from './session.js'
import {
  DEFAULT_DUPLICATE_PROBE_TIMEOUT_MS,
  type AdmissionDecision,
  type AdmissionProvider,
  type SecureConnection,
  type SecureConnectionPhase,
  type SecurePeerIdentity,
  type SecureTransportLogger,
  type SecureTransportOptions,
  type TransportChannel,
  type TransportHttpRouteSpec,
  type VolatileEnvelopeHandler,
} from './types.js'

const NOOP_LOGGER: SecureTransportLogger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

function nowIso(): string {
  return new Date().toISOString()
}

function httpRouteForAcl(route: TransportHttpRouteSpec): TransportRoute {
  if (route.exact === true) {
    return {
      channel: 'artifact',
      path: route.pathPrefix,
      upgrade: false,
      httpMethods: route.httpMethods,
    }
  }
  return {
    channel: 'artifact',
    path: route.pathPrefix,
    pathPrefix: route.pathPrefix,
    segmentPattern: route.segmentPattern,
    upgrade: false,
    httpMethods: route.httpMethods,
  }
}

export class ControlTransportServer {
  readonly store: StoreService
  readonly bootId: string
  readonly inbox: TransportInbox
  readonly drainer: DurableInboxDrainer
  /** Pull/push terminal relay; never persisted and never decoded. */
  readonly ttyRelay: TtyRelay
  /** v2 tty wire contract (the api surface picks this over the v1 gateway). */
  readonly ttyProtocol = 2 as const

  readonly #pki: SecureTransportOptions['pki']
  readonly #host: string
  readonly #port: number
  readonly #logger: SecureTransportLogger
  readonly #acl: TransportPathAcl
  readonly #registry = new ConnectionRegistry()
  readonly #admission: AdmissionGate
  readonly #outbox: OutboundDispatcher
  readonly #session: NodeSessionHandler
  readonly #volatileHandlers = new Map<EnvelopeV2Type, Set<VolatileEnvelopeHandler>>()
  readonly #maintenanceReadyListeners = new Set<
    (facts: {
      readonly deviceId: string
      readonly enrollmentId: string
      readonly maintenanceEpoch: string
      readonly approvalRevision: number
    }) => void
  >()
  readonly #httpRoutes: TransportHttpRouteSpec[] = []
  readonly #recentTty = new Map<string, true>()
  readonly #events: TransportEventFanout
  readonly #inboundHandlers = new Map<InboundEnvelopeType, Set<(envelope: Envelope) => void | Promise<void>>>()

  readonly #listener: TlsListener
  #enrollmentService: BootstrapEnrollmentService | undefined
  #nextConnectionId = 1
  #consumersReady = false
  #started = false
  #stopped = false
  #drainTimer: ReturnType<typeof setInterval> | null = null
  #drainIntervalMs: number

  constructor(options: SecureTransportOptions) {
    this.store = options.store
    this.#pki = options.pki
    this.#host = options.host
    this.#port = options.port
    this.#logger = options.logger ?? NOOP_LOGGER
    this.#drainIntervalMs = options.drainIntervalMs ?? 250
    this.bootId = options.bootId ?? randomUUID()
    this.#acl = new TransportPathAcl({
      path: options.path,
      additionalRoutes: [MAINTENANCE_ROUTE],
    })
    this.#httpRoutes.push(...(options.httpRoutes ?? []))
    this.#acl.addRoutes(this.#httpRoutes.map(httpRouteForAcl))
    this.#admission = new AdmissionGate({
      provider: options.admission,
      logger: this.#logger,
    })
    this.#events = new TransportEventFanout(this.#logger)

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
    this.#outbox = new OutboundDispatcher({
      store: options.store,
      registry: this.#registry,
      admission: this.#admission,
      logger: this.#logger,
      ackTimeoutMs: options.ackTimeoutMs ?? 10_000,
      emitDelivery: (event) => this.#events.emitDelivery(event),
    })
    this.#session = new NodeSessionHandler({
      logger: this.#logger,
      registry: this.#registry,
      admission: this.#admission,
      outbox: this.#outbox,
      ttyRelay: this.ttyRelay,
      drainer: this.drainer,
      inbox: this.inbox,
      volatileHandlers: this.#volatileHandlers,
      emitDevice: (event) => this.#events.emitDevice(event),
      emitMaintenanceReady: (facts) => {
        for (const listener of [...this.#maintenanceReadyListeners]) {
          try {
            listener(facts)
          } catch (error) {
            this.#logger.warn('[starhive-transport] maintenance ready listener failed', {
              deviceId: facts.deviceId,
              error: error instanceof Error ? error.name : 'unknown',
            })
          }
        }
      },
      isConsumersReady: () => this.#consumersReady,
      closeConnection: (connection) => this.#handleClose(connection),
      recentTty: this.#recentTty,
      duplicateProbeTimeoutMs:
        options.duplicateProbeTimeoutMs ?? DEFAULT_DUPLICATE_PROBE_TIMEOUT_MS,
    })
    this.#listener = new TlsListener({
      pki: options.pki,
      host: options.host,
      port: options.port,
      acl: this.#acl,
      admission: this.#admission,
      registry: this.#registry,
      logger: this.#logger,
      onConnection: (socket, peer, decision, channel) =>
        this.#handleConnection(socket, peer, decision, channel),
      httpRoutes: () => this.#httpRoutes,
    })
  }

  /**
   * Mount restricted HTTP routes after construction (the artifacts plugin
   * attaches to the already-running gateway). Duplicate prefixes fail closed.
   */
  mountHttpRoutes(routes: readonly TransportHttpRouteSpec[]): void {
    for (const route of routes) {
      if (this.#httpRoutes.some((candidate) => candidate.pathPrefix === route.pathPrefix)) {
        throw new Error(`transport HTTP route already mounted: ${route.pathPrefix}`)
      }
    }
    this.#acl.addRoutes(routes.map(httpRouteForAcl))
    this.#httpRoutes.push(...routes)
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  async start(): Promise<void> {
    if (this.#started) return
    this.#started = true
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
    await this.#listener.start()
  }

  async stop(): Promise<void> {
    if (this.#stopped) return
    this.#stopped = true
    if (this.#drainTimer !== null) {
      clearInterval(this.#drainTimer)
      this.#drainTimer = null
    }
    this.drainer.stop()
    this.#outbox.stop()
    for (const connection of this.#registry.listAll()) {
      try {
        connection.socket.terminate()
      } catch {
        // already closed
      }
    }
    await this.#listener.stop()
    this.#started = false
  }

  get port(): number | undefined {
    return this.#listener.port
  }

  /**
   * Public PKI paths/instance binding. The devices identity domain uses them
   * to sign rotation certificates without owning the CA; no private key is
   * exposed through this getter (paths only).
   */
  get pki(): SecureTransportOptions['pki'] {
    return this.#pki
  }

  get url(): string {
    const port = this.port
    if (port === undefined) throw new Error('control transport server is not listening')
    return `wss://${this.#host}:${port}${this.#acl.configuredPath}`
  }

  // -------------------------------------------------------------------------
  // bootstrap enrollment seam
  // -------------------------------------------------------------------------

  /**
   * Attach the bootstrap enrollment service owned by the transport plugin.
   * The devices domain registers its slot port through
   * {@link setEnrollmentSlots}; until then claims fail closed.
   */
  attachEnrollmentService(service: BootstrapEnrollmentService | undefined): void {
    this.#enrollmentService = service
  }

  get enrollmentService(): BootstrapEnrollmentService | undefined {
    return this.#enrollmentService
  }

  /** Device-domain port used by the bootstrap claim transaction. */
  setEnrollmentSlots(slots: DeviceEnrollmentSlotPort | undefined): void {
    this.#enrollmentService?.setDeviceSlots(slots)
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
    this.#admission.setProvider(provider)
    if (provider === undefined) {
      for (const connection of this.#registry.listAll()) {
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
    // approved admission so it can echo readiness again. Each channel speaks its
    // own admission protocol, and both clients dedupe the ready echo by
    // `epoch:revision`, so the resend must mint a fresh epoch to be heard.
    for (const connection of this.#registry.listAll()) {
      if (connection.phase !== 'admitted') continue
      if (connection.channel === 'maintenance') {
        connection.connectionEpoch = randomUUID()
        sendMaintenanceAdmission(
          this.#outbox,
          connection,
          'approved',
          connection.connectionEpoch,
          this.#logger,
        )
        continue
      }
      sendApprovedAdmission(this.#outbox, connection, false, this.#logger)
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
    const decision = this.#admission.lookup(deviceId)
    if (decision === undefined || decision.approvalState !== 'approved') return false
    const connection = this.#registry.getNode(deviceId)
    if (connection !== undefined) {
      connection.decision = decision
      connection.approvalRevision = decision.approvalRevision
      if (connection.phase === 'quarantined' || connection.phase === 'admitted') {
        connection.phase = 'admitted'
        sendApprovedAdmission(this.#outbox, connection, false, this.#logger)
      }
    }
    this.#notifyMaintenanceApproved(deviceId, decision)
    return connection !== undefined
  }

  /**
   * A first install starts the supervisor while the device is still pending,
   * so `/maintenance` may already be quarantined when approval commits.
   * Control does not push on that channel elsewhere; without this the
   * supervisor would have to reconnect before it could ever send `ready`.
   */
  #notifyMaintenanceApproved(deviceId: string, decision: AdmissionDecision): void {
    const maintenance = this.#registry.getByChannel(
      deviceId,
      decision.enrollmentId,
      'maintenance',
    )
    if (maintenance === undefined) return
    maintenance.decision = decision
    maintenance.approvalRevision = decision.approvalRevision
    if (maintenance.phase !== 'quarantined' && maintenance.phase !== 'admitted') return
    // A new epoch keeps the ready echo bound to this approval revision.
    maintenance.connectionEpoch = randomUUID()
    maintenance.phase = 'admitted'
    sendMaintenanceAdmission(
      this.#outbox,
      maintenance,
      'approved',
      maintenance.connectionEpoch,
      this.#logger,
    )
  }

  /**
   * Trusted admission fact changed to a restricted state (uninstall result-only
   * or permanent business closure). Close every business `/node` connection
   * atomically and refresh the cached decision on surviving maintenance
   * connections; their inbound/outbound paths then admit only the scoped
   * uninstall result plus the minimal heartbeat.
   */
  notifyRestricted(deviceId: string): boolean {
    const decision = this.#admission.lookup(deviceId)
    if (decision === undefined) return false
    let touched = false
    for (const connection of this.#registry.listAll()) {
      if (connection.deviceId !== deviceId || connection.phase === 'disconnected') continue
      connection.decision = decision
      touched = true
      if (connection.channel === 'node') {
        this.#rejectConnection(connection, 'RESULT_ONLY_SCOPE')
      }
    }
    return touched
  }

  /** Rejection/revocation closes the entry immediately. */
  notifyRevoked(deviceId: string, reasonCode = 'revoked'): boolean {
    const decision = this.#admission.lookup(deviceId)
    const maintenance = this.#registry
      .listAll()
      .find(
        (candidate) =>
          candidate.channel === 'maintenance' &&
          candidate.deviceId === deviceId &&
          candidate.phase !== 'disconnected',
      )
    if (maintenance !== undefined) {
      if (decision !== undefined) {
        maintenance.decision = decision
        maintenance.approvalRevision = decision.approvalRevision
      }
      sendMaintenanceAdmission(
        this.#outbox,
        maintenance,
        'revoked',
        maintenance.connectionEpoch ?? randomUUID(),
        this.#logger,
      )
      this.#rejectConnection(maintenance, 'DEVICE_REVOKED')
    }
    const connection = this.#registry.getNode(deviceId)
    if (connection === undefined) return maintenance !== undefined
    sendAdmission(this.#outbox, connection, 'revoked', reasonCode, this.#logger)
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

  /** Register a durable `/maintenance` consumer (event/result, WP08). */
  registerMaintenanceConsumer(
    type: 'maintenance.event' | 'maintenance.result',
    consumer: DurableConsumer,
  ): void {
    if (!this.drainer.hasConsumer(type)) this.drainer.register(type, consumer)
  }

  /** Subscribe to the supervisor ready handshake (metadata only). */
  onMaintenanceReady(
    listener: (facts: {
      readonly deviceId: string
      readonly enrollmentId: string
      readonly maintenanceEpoch: string
      readonly approvalRevision: number
    }) => void,
  ): () => void {
    this.#maintenanceReadyListeners.add(listener)
    return () => {
      this.#maintenanceReadyListeners.delete(listener)
    }
  }

  /** Admitted maintenance epoch for the active supervisor connection. */
  getMaintenanceEpoch(deviceId: string, enrollmentId: string): string | undefined {
    const connection = this.#registry.getByChannel(deviceId, enrollmentId, 'maintenance')
    return connection?.phase === 'active' ? connection.connectionEpoch : undefined
  }

  /** Release digest declared by the active `/node` broker. */
  getDeviceReleaseDigest(deviceId: string): string | undefined {
    const connection = this.#registry.getNode(deviceId)
    return connection?.phase === 'active' ? connection.releaseDigest : undefined
  }

  /** Queue one durable maintenance envelope; `undefined` while offline. */
  sendMaintenanceDurable(
    deviceId: string,
    enrollmentId: string,
    envelope: unknown,
  ): number | undefined {
    return this.#outbox.sendMaintenanceDurable(
      deviceId,
      enrollmentId,
      envelope as import('./channels.js').MaintenanceEnvelopeV2,
    )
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
    return this.#events.onDeviceSeen(listener)
  }

  /**
   * v1 compatibility: outbound delivery progress. The outbox row id correlation
   * is identical to the legacy gateway, so the tasks domain advances unchanged.
   */
  onDelivered(listener: DeliveryEventListener): () => void {
    return this.#events.onDelivered(listener)
  }

  /**
   * v1 compatibility: dispatch inbound durable envelopes to domain handlers.
   *
   * The first registration for a type installs the single durable consumer;
   * the v2 envelope's payload is schema-identical to its v1 counterpart for
   * `task.receipt`, so the legacy handler contract still holds.
   */
  onInbound<T extends InboundEnvelopeType>(
    type: T,
    handler: InboundHandler<T>,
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
    return this.#registry.listNode()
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

  /**
   * Diagnostics: isolated v1 outbox rows. They are readable for operations but
   * are never delivered (see {@link OutboundDispatcher.drainLegacyOutbox}).
   */
  listBlockedOutbox(): import('../../core/store/index.js').OutboxBlockedRow[] {
    return this.store.outbox.listBlocked()
  }

  /** Diagnostics: current phase keyed by deviceId (node channel only). */
  listConnections(): { deviceId: string; phase: SecureConnectionPhase; channel: TransportChannel }[] {
    return this.#registry.listPhases()
  }

  getConnectionPhase(deviceId: string): SecureConnectionPhase {
    return this.#registry.getNode(deviceId)?.phase ?? 'disconnected'
  }

  getConnection(deviceId: string): SecureConnection | undefined {
    return this.#registry.getNode(deviceId)
  }

  /** Tty api port shape: only an active connection is addressable. */
  getDevice(deviceId: string): { readonly lastSeenAt: string } | undefined {
    const connection = this.#registry.getNode(deviceId)
    return connection?.phase === 'active' ? connection : undefined
  }

  /** Current admission epoch; attached tty sessions must match it. */
  getConnectionEpoch(deviceId: string): string | undefined {
    return this.#registry.getNode(deviceId)?.connectionEpoch
  }

  /** Approval revision formal v2 messages must echo. */
  getAdmissionRevision(deviceId: string): number | undefined {
    const connection = this.#registry.getNode(deviceId)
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
    cursor?: import('@starhive/contracts').TtyStreamCursor,
  ): TtyRelayReadResult {
    return this.ttyRelay.read(deviceId, streamId, cursor)
  }

  listTtyStreams(deviceId?: string): TtyRelayStreamView[] {
    return this.ttyRelay.listStreams(deviceId)
  }

  // -------------------------------------------------------------------------
  // outbound
  // -------------------------------------------------------------------------

  /** Volatile send: never persisted, never retried. */
  sendVolatile(deviceId: string, envelope: EnvelopeV2): boolean {
    return this.#outbox.sendVolatile(deviceId, envelope)
  }

  /** Tty api port alias: volatile traffic is written directly, never outboxed. */
  sendVolatileToDevice(deviceId: string, envelope: EnvelopeV2): boolean {
    return this.#outbox.sendVolatileToDevice(deviceId, envelope)
  }

  /** Durable send: persist to the outbox, complete only on the peer's ack. */
  sendDurable(deviceId: string, envelope: EnvelopeV2): number {
    return this.#outbox.sendDurable(deviceId, envelope)
  }

  /** v1 compatibility: durable send (v2 envelopes use the v2 topic). */
  sendToDevice(
    deviceId: string,
    envelope: Envelope | EnvelopeV2,
    options: { readonly priority?: number } = {},
  ): number {
    return this.#outbox.sendToDevice(deviceId, envelope, options)
  }

  async drain(): Promise<void> {
    await this.#outbox.drain()
  }

  async drainLegacyOutbox(): Promise<OutboxDrainResult | undefined> {
    return this.#outbox.drainLegacyOutbox()
  }

  async drainOutbox(): Promise<OutboxDrainResult | undefined> {
    return this.#outbox.drainOutbox()
  }

  // -------------------------------------------------------------------------
  // connection
  // -------------------------------------------------------------------------

  #handleConnection(
    socket: import('ws').WebSocket,
    peer: SecurePeerIdentity,
    decision: import('./types.js').AdmissionDecision,
    channel: TransportChannel,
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
      channel,
    }
    this.#registry.add(connection)
    socket.on('message', (data: RawData) => this.#session.handleFrame(connection, data))
    socket.on('close', () => this.#handleClose(connection))
    socket.on('error', (error) => {
      this.#logger.warn('[starhive-transport] websocket error', error)
    })
    this.#logger.info('[starhive-transport] TLS connection accepted', {
      connectionId: connection.connectionId,
      deviceId: peer.deviceId,
      channel,
      tlsVersion: peer.tlsVersion,
    })
  }

  #handleClose(connection: SecureConnection): void {
    this.#registry.delete(connection)
    this.#outbox.settleConnection(connection.connectionId)
    connection.phase = 'disconnected'
    this.#logger.info('[starhive-transport] connection closed', {
      connectionId: connection.connectionId,
      deviceId: connection.deviceId,
      channel: connection.channel,
    })
  }

  #rejectConnection(connection: SecureConnection, code: string): void {
    this.#outbox.sendReject(connection, code)
    try {
      connection.socket.close()
    } catch {
      connection.socket.terminate()
    }
  }


}

/** Backwards-compatible name while callers migrate (WP14/WP15 delete it). */
export type { DeviceId }
