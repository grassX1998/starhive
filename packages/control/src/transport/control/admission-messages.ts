/**
 * Admission frame construction for `ControlTransportServer` (oracle-plan §8.2).
 *
 * Kept separate from the session state machine so both the connection handler
 * and the public `notifyApproved`/`markConsumersReady` surface mint the exact
 * same `device.admission` envelopes.
 *
 * @module @starhive/control/transport/control/admission-messages
 */
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  type AdmissionV2Payload,
  type DeviceAdmissionPhase,
  type EnvelopeV2,
} from '@starhive/contracts'
import { randomUUID } from 'node:crypto'
import type { OutboundDispatcher } from './outbound.js'
import type { SecureConnection, SecureTransportLogger } from './types.js'

function nowIso(): string {
  return new Date().toISOString()
}

/** Build and write one `device.admission`; never persisted or queued. */
export function sendAdmission(
  outbox: OutboundDispatcher,
  connection: SecureConnection,
  phase: DeviceAdmissionPhase,
  reasonCode?: string,
  logger?: SecureTransportLogger,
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
    logger?.error('[starhive-transport] admission envelope invalid', error)
    return false
  }
  return outbox.write(connection.socket, envelope)
}

/** Approve and mint a fresh (or reused) connection epoch. */
export function sendApprovedAdmission(
  outbox: OutboundDispatcher,
  connection: SecureConnection,
  reuseEpoch: boolean,
  logger?: SecureTransportLogger,
): void {
  if (!reuseEpoch || connection.connectionEpoch === undefined) {
    connection.connectionEpoch = randomUUID()
  }
  connection.phase = 'admitted'
  sendAdmission(outbox, connection, 'approved', undefined, logger)
}

/** Map the read-only approval decision onto the wire admission phase. */
export function sendAdmissionForState(
  options: {
    readonly outbox: OutboundDispatcher
    readonly rejectConnection: (connection: SecureConnection, code: string) => void
    readonly logger?: SecureTransportLogger
  },
  connection: SecureConnection,
): void {
  const decision = connection.decision
  if (decision === undefined) {
    options.outbox.sendReject(connection, 'ADMISSION_PROVIDER_UNAVAILABLE')
    return
  }
  switch (decision.approvalState) {
    case 'pending':
      connection.phase = 'quarantined'
      sendAdmission(options.outbox, connection, 'pending', undefined, options.logger)
      return
    case 'approved':
      connection.phase = 'admitted'
      sendApprovedAdmission(options.outbox, connection, false, options.logger)
      return
    case 'rejected':
    case 'revoked':
      sendAdmission(options.outbox, connection, decision.approvalState, undefined, options.logger)
      options.rejectConnection(connection, 'DEVICE_REVOKED')
      return
    default:
      return
  }
}
