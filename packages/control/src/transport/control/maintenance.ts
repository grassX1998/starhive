/**
 * `/maintenance` control-side frame helpers (gateway-plan §7.1, WP08).
 *
 * The maintenance registry is deliberately separate from the business v2 one.
 * These helpers only build/validate maintenance envelopes and admission
 * frames; the connection state machine lives in `session.ts`.
 *
 * @module @starhive/control/transport/control/maintenance
 */
import {
  maintenancePayloadSchemas,
  newCorrelationId,
  newMessageId,
  type MaintenanceEnvelopeType,
} from '@starhive/contracts'
import type { OutboundDispatcher } from './outbound.js'
import type { SecureConnection, SecureTransportLogger } from './types.js'
import type { MaintenanceEnvelopeV2 } from './channels.js'

function nowIso(): string {
  return new Date().toISOString()
}

/** Build and validate one maintenance envelope. */
export function buildMaintenanceFrame(
  type: MaintenanceEnvelopeType,
  payload: unknown,
  options: {
    readonly admissionRevision?: number
    readonly deadline?: string
    readonly correlationId?: string
    readonly messageId?: string
    readonly sentAt?: string
  } = {},
): MaintenanceEnvelopeV2 {
  const parsed = maintenancePayloadSchemas[type].parse(payload)
  return {
    v: 2,
    type,
    messageId: options.messageId ?? newMessageId(),
    correlationId: options.correlationId ?? newCorrelationId(),
    sentAt: options.sentAt ?? nowIso(),
    ...(options.deadline === undefined ? {} : { deadline: options.deadline }),
    ...(options.admissionRevision === undefined
      ? {}
      : { admissionRevision: options.admissionRevision }),
    payload: parsed,
  }
}

/** Write one `maintenance.admission`; volatile, never persisted. */
export function sendMaintenanceAdmission(
  outbox: OutboundDispatcher,
  connection: SecureConnection,
  phase: 'pending' | 'approved' | 'active' | 'rejected' | 'revoked',
  maintenanceEpoch: string,
  logger?: SecureTransportLogger,
): boolean {
  if (connection.deviceId === undefined || connection.enrollmentId === undefined) return false
  try {
    const envelope = buildMaintenanceFrame('maintenance.admission', {
      deviceId: connection.deviceId,
      enrollmentId: connection.enrollmentId,
      approvalRevision: connection.approvalRevision,
      phase,
      maintenanceEpoch,
      heartbeatIntervalMs: 30_000,
    })
    return outbox.write(connection.socket, envelope)
  } catch (error) {
    logger?.error('[starhive-transport] maintenance admission invalid', error)
    return false
  }
}
