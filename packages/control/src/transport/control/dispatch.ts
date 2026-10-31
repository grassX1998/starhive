/**
 * Frame/context helpers for `ControlTransportServer` (oracle-plan §8.2/§8.4).
 *
 * Pure functions only: build the immutable authenticated context, check wire
 * direction against the channel registry, and bind payload identity to the
 * authenticated peer (never the other way around).
 *
 * @module @starhive/control/transport/control/dispatch
 */
import type { RawData } from 'ws'
import {
  isReconcileRequestPayload,
  type EnvelopeV2,
  type EnvelopeV2Type,
  type MessageDirection,
} from '@starhive/contracts'
import { registryForChannel } from './channels.js'
import type {
  AuthenticatedMessageContext,
  SecureConnection,
  TransportChannel,
} from './types.js'

export function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8')
  if (Buffer.isBuffer(data)) return data.toString('utf8')
  return Buffer.from(data).toString('utf8')
}

export function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown
  } catch {
    return undefined
  }
}

/**
 * Freeze the peer facts for one dispatch. Throws if called before the
 * connection has an authenticated register (callers gate on phase first).
 */
export function contextForConnection(
  connection: SecureConnection,
): AuthenticatedMessageContext {
  if (
    connection.deviceId === undefined ||
    connection.enrollmentId === undefined ||
    connection.connectionEpoch === undefined ||
    connection.bootId === undefined
  ) {
    throw new Error('authenticated message context requires a registered connection')
  }
  return Object.freeze({
    peerDeviceId: connection.deviceId,
    enrollmentId: connection.enrollmentId,
    approvalRevision: connection.approvalRevision,
    connectionEpoch: connection.connectionEpoch,
    channel: connection.channel,
    bootId: connection.bootId,
  })
}

/**
 * Rebuild the context persisted with a durable inbox row. Rows written before
 * the peer-context migration carry empty strings; they are legacy/blocked and
 * are never dispatched as new work.
 */
export function contextForRow(row: {
  readonly peerDeviceId: string
  readonly peerEnrollmentId: string
  readonly admissionRevision: number | null
  readonly connectionEpoch?: string | null
  readonly channel?: string | null
  readonly bootId?: string | null
}): AuthenticatedMessageContext {
  return Object.freeze({
    peerDeviceId: row.peerDeviceId as AuthenticatedMessageContext['peerDeviceId'],
    enrollmentId: row.peerEnrollmentId,
    approvalRevision: row.admissionRevision ?? 0,
    connectionEpoch: row.connectionEpoch ?? '',
    channel: row.channel === 'maintenance' ? 'maintenance' : 'node',
    bootId: row.bootId ?? '',
  })
}

/**
 * Direction check through the channel's own registry.
 *
 * `sync.reconcile` is the documented request/response exception: the request
 * originates on control and the response reuses the type on the way back.
 */
export function isInboundDirectionAllowedForChannel(
  channel: TransportChannel,
  type: string,
  payload: unknown,
  inbound: MessageDirection,
): boolean {
  if (type === 'sync.reconcile') {
    const isRequest = isReconcileRequestPayload(payload)
    return inbound === 'n2c' ? !isRequest : isRequest
  }
  try {
    return registryForChannel(channel).direction(type) === inbound
  } catch {
    return false
  }
}

export type PeerBindingResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly code: string }

/**
 * Reject payloads that claim another device/boot than the TLS-authenticated
 * peer. There is no fallback to payload identity anywhere in transport.
 */
export function verifyPeerPayload(
  envelope: EnvelopeV2,
  context: AuthenticatedMessageContext,
): PeerBindingResult {
  switch (envelope.type) {
    case 'device.metrics': {
      if (envelope.payload.deviceId !== context.peerDeviceId) {
        return { ok: false, code: 'IDENTITY_MISMATCH' }
      }
      if (envelope.payload.bootId !== context.bootId) {
        return { ok: false, code: 'IDENTITY_MISMATCH' }
      }
      return { ok: true }
    }
    case 'device.query.result':
      // A reply has no deviceId; correlation is checked by the relay against
      // peerDeviceId + connectionEpoch.
      return { ok: true }
    default:
      return { ok: true }
  }
}

/** Narrow an untrusted value to a known v2 type when one is present. */
export function envelopeTypeOf(value: unknown): EnvelopeV2Type | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const type = (value as Record<string, unknown>).type
  return typeof type === 'string' ? (type as EnvelopeV2Type) : undefined
}
