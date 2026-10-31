/**
 * `/maintenance` wire codec (gateway-plan §7.1, WP06).
 *
 * The maintenance channel deliberately does not reuse `EnvelopeV2`: contracts
 * keeps `MAINTENANCE_ENVELOPE_TYPES` out of the device registry so a maintain
 * frame can never be mistaken for business traffic (control WP02 enforces the
 * same split). The outer header is the same v2 shape; the payload is validated
 * against the maintenance-only schema map, and command payloads get the
 * explicit forbidden-field check as defence in depth.
 *
 * @module @starhive/node/supervisor/maintenance-envelope
 */
import {
  MAINTENANCE_ENVELOPE_TYPES,
  findForbiddenMaintenanceCommandFields,
  gatewayErrorCodeSchema,
  maintenancePayloadSchemas,
  newCorrelationId,
  newMessageId,
  type MaintenanceEnvelopeType,
} from '@starhive/contracts'

/** Validated maintenance envelope as it travels on the wire. */
export interface MaintenanceEnvelope {
  readonly v: 2
  readonly type: MaintenanceEnvelopeType
  readonly messageId: string
  readonly correlationId: string
  readonly sentAt: string
  readonly deadline?: string
  readonly admissionRevision?: number
  readonly payload: unknown
}

export type MaintenanceParseResult =
  | { readonly ok: true; readonly envelope: MaintenanceEnvelope }
  | { readonly ok: false; readonly code: string; readonly messageId?: string }

const MAINTENANCE_TYPE_SET: ReadonlySet<string> = new Set(MAINTENANCE_ENVELOPE_TYPES)

function messageIdOf(raw: unknown): string | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const value = (raw as Record<string, unknown>).messageId
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

/** Parse one untrusted maintenance frame from the control peer. */
export function parseMaintenanceEnvelope(raw: unknown): MaintenanceParseResult {
  const messageId = messageIdOf(raw)
  if (typeof raw !== 'object' || raw === null) {
    return { ok: false, code: 'INVALID_ENVELOPE' }
  }
  const record = raw as Record<string, unknown>
  if (record.v !== 2) {
    return {
      ok: false,
      code: 'UNSUPPORTED_VERSION',
      ...(messageId === undefined ? {} : { messageId }),
    }
  }
  const type = record.type
  if (typeof type !== 'string' || !MAINTENANCE_TYPE_SET.has(type)) {
    return { ok: false, code: 'UNKNOWN_TYPE', ...(messageId === undefined ? {} : { messageId }) }
  }
  const correlationId = stringField(record, 'correlationId')
  const sentAt = stringField(record, 'sentAt')
  const validMessageId = stringField(record, 'messageId')
  if (validMessageId === undefined || correlationId === undefined || sentAt === undefined) {
    return { ok: false, code: 'INVALID_ENVELOPE', ...(messageId === undefined ? {} : { messageId }) }
  }

  const payload = maintenancePayloadSchemas[type as MaintenanceEnvelopeType].safeParse(
    record.payload,
  )
  if (!payload.success) {
    return {
      ok: false,
      code: 'INVALID_PAYLOAD',
      ...(messageId === undefined ? {} : { messageId }),
    }
  }

  if (type === 'maintenance.command' && findForbiddenMaintenanceCommandFields(payload.data).length > 0) {
    return { ok: false, code: 'FORBIDDEN_FIELD', messageId: validMessageId }
  }

  const deadline = record.deadline
  const admissionRevision = record.admissionRevision
  return {
    ok: true,
    envelope: {
      v: 2,
      type: type as MaintenanceEnvelopeType,
      messageId: validMessageId,
      correlationId,
      sentAt,
      ...(typeof deadline === 'string' ? { deadline } : {}),
      ...(typeof admissionRevision === 'number' ? { admissionRevision } : {}),
      payload: payload.data,
    },
  }
}

/** Build and validate one outbound maintenance envelope. */
export function buildMaintenanceEnvelope(
  type: MaintenanceEnvelopeType,
  payload: unknown,
  options: {
    readonly admissionRevision?: number
    readonly deadline?: string
    readonly correlationId?: string
    readonly messageId?: string
    readonly sentAt?: string
  } = {},
): MaintenanceEnvelope {
  const parsed = maintenancePayloadSchemas[type].safeParse(payload)
  if (!parsed.success) {
    throw new Error(`invalid ${type} payload`)
  }
  return {
    v: 2,
    type,
    messageId: options.messageId ?? newMessageId(),
    correlationId: options.correlationId ?? newCorrelationId(),
    sentAt: options.sentAt ?? new Date().toISOString(),
    ...(options.admissionRevision === undefined
      ? {}
      : { admissionRevision: options.admissionRevision }),
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    payload: parsed.data,
  }
}

/** Router helper: a failure code is only allowed if it is in the stable set. */
export function isStableErrorCode(value: unknown): boolean {
  return gatewayErrorCodeSchema.safeParse(value).success
}
