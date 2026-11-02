/**
 * v2 tty wire helpers: volatile direct socket writes, admission revision and
 * the node-minted stream identity. Envelopes are built exactly where the
 * façade used to build them; only the code moved.
 */
import {
  envelopeV2Schema,
  newCorrelationId,
  newMessageId,
  parseTtyStreamIdV2,
  ttyStreamIdV2Schema,
  type EnvelopeV2,
  type EnvelopeV2OfType,
  type TtyAttachMode,
} from '@starhive/contracts'
import { nowIso } from './buffer-cursor.js'
import type { TtyInputInput, TtyTransportPort } from './types.js'
import { TtyApiError } from './types.js'

export function isV2(transport: TtyTransportPort): boolean {
  return transport.ttyProtocol === 2
}

export function parseStreamIdV2(raw: string): { streamId: string; paneId: string } {
  const parsed = ttyStreamIdV2Schema.safeParse(raw)
  if (!parsed.success) {
    throw new TtyApiError(
      'invalid_stream',
      'streamId must be tty:<socketId>:<sessionId>:<paneId>',
    )
  }
  const target = parseTtyStreamIdV2(parsed.data)
  return { streamId: parsed.data, paneId: target.paneId }
}

export function buildAttachEnvelopeV2(
  now: () => number,
  params: {
    readonly admissionRevision: number
    readonly streamId: string
    readonly connectionEpoch: string
    readonly agentSessionId?: string
    readonly sessionGeneration: number
    readonly mode: TtyAttachMode
  },
): EnvelopeV2 {
  const target = parseTtyStreamIdV2(params.streamId)
  return envelopeV2Schema.parse({
    v: 2,
    type: 'tty.attach',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    admissionRevision: params.admissionRevision,
    payload: {
      streamId: params.streamId,
      connectionEpoch: params.connectionEpoch,
      target: {
        ...target,
        ...(params.agentSessionId === undefined
          ? {}
          : { agentSessionId: params.agentSessionId }),
      },
      sessionGeneration: params.sessionGeneration,
      mode: params.mode,
    },
  }) as EnvelopeV2
}

export function inputPayloadV2(
  streamId: string,
  input: TtyInputInput,
  generation: number,
  inputGeneration: number,
  connectionEpoch: string,
): EnvelopeV2OfType<'tty.input'>['payload'] {
  const base = {
    streamId,
    connectionEpoch,
    generation,
    inputGeneration,
  }
  switch (input.op) {
    case 'input':
      if (input.data === undefined) {
        throw new TtyApiError('invalid_request', 'input op requires data')
      }
      return { ...base, op: 'input', data: input.data } as EnvelopeV2OfType<'tty.input'>['payload']
    case 'key':
      if (input.key === undefined) {
        throw new TtyApiError('invalid_request', 'key op requires key')
      }
      return { ...base, op: 'key', key: input.key } as EnvelopeV2OfType<'tty.input'>['payload']
    case 'resize':
      if (input.cols === undefined || input.rows === undefined) {
        throw new TtyApiError('invalid_request', 'resize op requires cols and rows')
      }
      return {
        ...base,
        op: 'resize',
        cols: input.cols,
        rows: input.rows,
      } as EnvelopeV2OfType<'tty.input'>['payload']
    case 'snapshot':
      return { ...base, op: 'snapshot' } as EnvelopeV2OfType<'tty.input'>['payload']
  }
}

export function buildInputEnvelopeV2(
  now: () => number,
  params: {
    readonly messageId: string
    readonly admissionRevision: number
    readonly payload: EnvelopeV2OfType<'tty.input'>['payload']
  },
): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'tty.input',
    messageId: params.messageId,
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    admissionRevision: params.admissionRevision,
    payload: params.payload,
  }) as EnvelopeV2
}

export type TtyControlV2Payload =
  | {
      readonly streamId: string
      readonly connectionEpoch: string
      readonly generation: number
      readonly action: 'detach'
    }
  | {
      readonly streamId: string
      readonly connectionEpoch: string
      readonly generation: number
      readonly action: 'controlTransfer'
      readonly inputGeneration: number
    }

export function buildControlEnvelopeV2(
  now: () => number,
  params: {
    readonly admissionRevision: number
    readonly payload: TtyControlV2Payload
  },
): EnvelopeV2 {
  return envelopeV2Schema.parse({
    v: 2,
    type: 'tty.control',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    admissionRevision: params.admissionRevision,
    payload: params.payload,
  }) as EnvelopeV2
}

export function admissionRevision(transport: TtyTransportPort, deviceId: string): number {
  const revision = transport.getAdmissionRevision?.(deviceId)
  if (revision === undefined) {
    throw new TtyApiError('device_offline', 'connection has no approval revision', {
      deviceId,
    })
  }
  return revision
}

/** v2 volatile: direct socket write; a false result is a dropped frame. */
export function sendVolatileV2(
  transport: TtyTransportPort,
  deviceId: string,
  envelope: EnvelopeV2,
): void {
  const send = transport.sendVolatileToDevice?.bind(transport)
  if (send === undefined) {
    throw new TtyApiError('transport_unsupported', 'transport has no volatile v2 path')
  }
  if (!send(deviceId, envelope)) {
    throw new TtyApiError('device_offline', `device ${deviceId} dropped the volatile frame`, {
      deviceId,
    })
  }
}
