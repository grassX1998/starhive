/**
 * Per-channel message registries (oracle-plan §8.4, WP02).
 *
 * `/node` and `/maintenance` share the TLS identity trust but never share the
 * message classifier: maintenance types live in their own contracts registry
 * (`MAINTENANCE_MESSAGE_DELIVERY` / `MAINTENANCE_MESSAGE_DIRECTION`) and are
 * **not** folded into `deliveryClass()`. That keeps an unknown maintenance type
 * a hard error on `/node` and vice versa.
 *
 * @module @starhive/control/transport/control/channels
 */
import {
  MAINTENANCE_ENVELOPE_TYPES,
  deliveryClass,
  isMaintenanceEnvelopeType,
  maintenanceDeliveryClass,
  maintenanceMessageDirection,
  maintenancePayloadSchemas,
  messageDirection,
  parseEnvelopeV2,
  type DeliveryClass,
  type EnvelopeV2,
  type MessageDirection,
} from '@starhive/contracts'
import type { TransportChannel } from './types.js'

/** A maintenance envelope on the wire (validated by its own payload map). */
export interface MaintenanceEnvelopeV2 {
  readonly v: 2
  readonly type: (typeof MAINTENANCE_ENVELOPE_TYPES)[number]
  readonly messageId: string
  readonly correlationId: string
  readonly sentAt: string
  readonly deadline?: string
  readonly admissionRevision?: number
  readonly payload: unknown
}

/** Stable rejection for one unparseable channel frame. */
export interface ChannelParseRejection {
  readonly ok: false
  readonly code: string
  readonly messageId?: string
}

export type ChannelParseResult =
  | { readonly ok: true; readonly envelope: EnvelopeV2 | MaintenanceEnvelopeV2 }
  | ChannelParseRejection

/** Classification functions resolved by channel, kept intentionally separate. */
export interface ChannelRegistry {
  isType(type: string): boolean
  deliveryClass(type: string): DeliveryClass
  direction(type: string): MessageDirection
}

export const NODE_CHANNEL_REGISTRY: ChannelRegistry = {
  isType: (type) => {
    try {
      deliveryClass(type)
      return true
    } catch {
      return false
    }
  },
  deliveryClass: (type) => deliveryClass(type),
  direction: (type) => messageDirection(type),
}

export const MAINTENANCE_CHANNEL_REGISTRY: ChannelRegistry = {
  isType: (type) => isMaintenanceEnvelopeType(type),
  deliveryClass: (type) => maintenanceDeliveryClass(type),
  direction: (type) => maintenanceMessageDirection(type),
}

/** Registry for one channel; unknown channels fail closed. */
export function registryForChannel(channel: TransportChannel): ChannelRegistry {
  return channel === 'maintenance'
    ? MAINTENANCE_CHANNEL_REGISTRY
    : NODE_CHANNEL_REGISTRY
}

function messageIdOf(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const messageId = (raw as Record<string, unknown>).messageId
  return typeof messageId === 'string' && messageId.length > 0 ? messageId : undefined
}

/**
 * Parse one untrusted frame on `channel`.
 *
 * `/node` uses the v2 device registry. `/maintenance` accepts only the
 * maintenance type set and validates the payload against its own schema map;
 * anything else is `unknown_type` (never reinterpreted as a node message).
 */
export function parseChannelEnvelope(
  channel: TransportChannel,
  raw: unknown,
): ChannelParseResult {
  if (channel === 'node') {
    const parsed = parseEnvelopeV2(raw)
    if (parsed.ok) return { ok: true, envelope: parsed.envelope }
    return {
      ok: false,
      code: parsed.code,
      ...(messageIdOf(raw) === undefined ? {} : { messageId: messageIdOf(raw) }),
    }
  }

  const messageId = messageIdOf(raw)
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, code: 'INVALID_ENVELOPE' }
  }
  const record = raw as Record<string, unknown>
  if (record.v !== 2) {
    return { ok: false, code: 'UNSUPPORTED_VERSION', ...(messageId === undefined ? {} : { messageId }) }
  }
  const type = record.type
  if (!isMaintenanceEnvelopeType(type)) {
    return { ok: false, code: 'UNKNOWN_TYPE', ...(messageId === undefined ? {} : { messageId }) }
  }
  for (const field of ['messageId', 'correlationId', 'sentAt'] as const) {
    if (typeof record[field] !== 'string' || record[field] === '') {
      return { ok: false, code: 'INVALID_ENVELOPE', ...(messageId === undefined ? {} : { messageId }) }
    }
  }
  const payload = maintenancePayloadSchemas[type].safeParse(record.payload)
  if (!payload.success) {
    return { ok: false, code: 'INVALID_PAYLOAD', ...(messageId === undefined ? {} : { messageId }) }
  }
  return {
    ok: true,
    envelope: {
      v: 2,
      type,
      messageId: record.messageId as string,
      correlationId: record.correlationId as string,
      sentAt: record.sentAt as string,
      ...(typeof record.deadline === 'string' ? { deadline: record.deadline } : {}),
      ...(typeof record.admissionRevision === 'number'
        ? { admissionRevision: record.admissionRevision }
        : {}),
      payload: payload.data,
    },
  }
}
