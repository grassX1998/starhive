import type { z } from 'zod'

import {
  envelopeSchema,
  formatIssues,
  parseFailure,
  parseJson,
  responseEnvelopeSchema,
  type ParseResult,
} from './frames.js'

export interface ChannelOpDef {
  kind: 'req' | 'evt'
  direction: string
  body: z.ZodTypeAny
  response?: z.ZodTypeAny
}

/** 通道共享的文本帧解析器（broker 与 ui 共用）。 */
export function parseChannelFrame<TFrame>(
  channelName: string,
  ops: Record<string, ChannelOpDef>,
  text: string,
): ParseResult<TFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = envelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  const frame = envelope.data
  if (frame.t === 'res') {
    return { ok: true, frame: frame as TFrame }
  }
  const def = Object.prototype.hasOwnProperty.call(ops, frame.op) ? ops[frame.op] : undefined
  if (def === undefined || def.kind !== frame.t) {
    return parseFailure(`unknown or mismatched ${channelName} ${frame.t} op: ${frame.op}`)
  }
  const body = def.body.safeParse(frame.body)
  if (!body.success) {
    return parseFailure(`${frame.op} body: ${formatIssues(body.error)}`)
  }
  if (frame.t === 'req') {
    return {
      ok: true,
      frame: {
        t: 'req',
        id: frame.id,
        op: frame.op,
        body: body.data,
      } as TFrame,
    }
  }
  return {
    ok: true,
    frame: { t: 'evt', op: frame.op, body: body.data } as TFrame,
  }
}

/** 通道共享的响应帧 body 校验器（broker 与 ui 共用）。 */
export function parseChannelResponse<TResFrame>(
  op: string,
  responseSchema: z.ZodTypeAny,
  text: string,
): ParseResult<TResFrame> {
  const raw = parseJson(text)
  if (raw === undefined) {
    return parseFailure('frame is not valid JSON')
  }
  const envelope = responseEnvelopeSchema.safeParse(raw)
  if (!envelope.success) {
    return parseFailure(formatIssues(envelope.error))
  }
  if (!envelope.data.ok) {
    return { ok: true, frame: envelope.data as TResFrame }
  }
  const body = responseSchema.safeParse(envelope.data.body)
  if (!body.success) {
    return parseFailure(`${op} response body: ${formatIssues(body.error)}`)
  }
  return {
    ok: true,
    frame: {
      t: 'res',
      id: envelope.data.id,
      ok: true,
      body: body.data,
    } as TResFrame,
  }
}
