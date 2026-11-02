/**
 * Transport-facing event and outbox types shared by both assemblies.
 *
 * These used to live in the v1 `gateway.ts`; the v1 online wire is retired
 * (WP14a, oracle-design §8.4) so only the neutral types remain here.
 *
 * @module @starhive/control/transport/events
 */
import type {
  DeviceId,
  Envelope,
  EnvelopeOfType,
  EnvelopeType,
  EnvelopeV2,
} from '@starhive/contracts'

/** Outbox topic owned by the transport plugin (v1 compatibility only). */
export const TRANSPORT_OUTBOX_TOPIC = 'transport.envelope'

/** Authoritative v2 outbound topic; the only topic drained for delivery. */
export const TRANSPORT_V2_OUTBOX_TOPIC = 'transport.envelope.v2'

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

/**
 * Authenticated v2 outbox payload authored by control. `admissionRevision`
 * inside the envelope may be rebound to the live connection at delivery time;
 * the row itself is not a v1 compatibility replay.
 */
export interface TransportV2OutboxPayload {
  readonly deviceId: DeviceId
  readonly channel: 'node'
  readonly envelope: EnvelopeV2
}

/** Minimal logger surface so tests can stay silent and the plugin bridges Cordis. */
export interface TransportLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** One accepted WS connection; `deviceId` is bound by `device.register`. */
export interface DeviceSeenEvent {
  readonly type: 'device.seen'
  readonly deviceId: DeviceId
  readonly capabilities: Record<string, unknown>
  readonly lastSeenAt: string
  readonly connectionId: number
  /**
   * Schema version the broker reported at register (max applied migration in
   * its own store). Absent for brokers that predate the field.
   */
  readonly stateVersion?: number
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
 * `acked` fires only after the node's `transport.ack`.
 */
export type DeliveryEvent = DeliverySentEvent | DeliveryAckedEvent
export type DeliveryEventListener = (event: DeliveryEvent) => void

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
