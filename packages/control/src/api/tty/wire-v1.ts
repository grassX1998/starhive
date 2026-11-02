/**
 * v1 tty wire compatibility.
 *
 * Kept only for the M1/M3 harnesses and offline transports; the secure
 * transport uses v2. Nothing here restores a production v1 path by itself —
 * the façade selects this branch only when `transport.ttyProtocol !== 2`.
 */
import {
  ENVELOPE_VERSION,
  envelopeSchema,
  newCorrelationId,
  newMessageId,
  ttyStreamIdSchema,
  type Envelope,
  type EnvelopeOfType,
  type TtyAttachMode,
  type TtyStreamId,
} from '@starhive/contracts'
import { TRANSPORT_CONTROL_PRIORITY } from '../../transport/index.js'
import { nowIso } from './buffer-cursor.js'
import type { TtyInputInput, TtyTransportPort } from './types.js'
import { TtyApiError } from './types.js'

export function parseStreamIdV1(raw: string): { streamId: string; paneId: string } {
  const parsed = ttyStreamIdSchema.safeParse(raw)
  if (!parsed.success) {
    throw new TtyApiError('invalid_stream', 'streamId must be tty:<sessionId>:<paneId>')
  }
  const paneId = parsed.data.split(':')[2]
  if (paneId === undefined || paneId.length === 0) {
    throw new TtyApiError('invalid_stream', 'streamId has no pane id')
  }
  return { streamId: parsed.data, paneId }
}

export function parseTerminateStreamId(raw: string): TtyStreamId {
  const parsed = ttyStreamIdSchema.safeParse(raw)
  if (!parsed.success) {
    throw new TtyApiError('invalid_stream', 'streamId must be tty:<sessionId>:<paneId>')
  }
  return parsed.data
}

export function buildAttachEnvelopeV1(
  now: () => number,
  params: {
    readonly streamId: string
    readonly generation: number
    readonly paneId: string
    readonly mode: TtyAttachMode
  },
): EnvelopeOfType<'tty.attach'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'tty.attach',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    payload: {
      streamId: params.streamId,
      sessionGeneration: params.generation,
      paneId: params.paneId,
      mode: params.mode,
    },
  }) as EnvelopeOfType<'tty.attach'>
}

export function inputPayloadV1(
  streamId: TtyStreamId,
  input: TtyInputInput,
  generation: number,
  inputGeneration: number,
): EnvelopeOfType<'tty.input'>['payload'] {
  const base = {
    streamId,
    generation,
    inputGeneration,
  }
  switch (input.op) {
    case 'input':
      if (input.data === undefined) {
        throw new TtyApiError('invalid_request', 'input op requires data')
      }
      return { ...base, op: 'input', data: input.data }
    case 'key':
      if (input.key === undefined) {
        throw new TtyApiError('invalid_request', 'key op requires key')
      }
      return { ...base, op: 'key', key: input.key }
    case 'resize':
      if (input.cols === undefined || input.rows === undefined) {
        throw new TtyApiError('invalid_request', 'resize op requires cols and rows')
      }
      return { ...base, op: 'resize', cols: input.cols, rows: input.rows }
    case 'snapshot':
      return { ...base, op: 'snapshot' }
  }
}

export function buildInputEnvelopeV1(
  now: () => number,
  payload: EnvelopeOfType<'tty.input'>['payload'],
): EnvelopeOfType<'tty.input'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'tty.input',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    payload,
  }) as EnvelopeOfType<'tty.input'>
}

export function buildControlEnvelopeV1(
  now: () => number,
  payload: EnvelopeOfType<'tty.control'>['payload'],
): EnvelopeOfType<'tty.control'> {
  return envelopeSchema.parse({
    v: ENVELOPE_VERSION,
    type: 'tty.control',
    messageId: newMessageId(),
    correlationId: newCorrelationId(),
    sentAt: nowIso(now),
    payload,
  }) as EnvelopeOfType<'tty.control'>
}

export function sendV1(
  transport: TtyTransportPort,
  deviceId: string,
  envelope: Envelope,
): void {
  const send = transport.sendToDevice?.bind(transport)
  if (send === undefined) {
    throw new TtyApiError('transport_unsupported', 'transport has no v1 send path')
  }
  send(deviceId, envelope, { priority: TRANSPORT_CONTROL_PRIORITY })
}
