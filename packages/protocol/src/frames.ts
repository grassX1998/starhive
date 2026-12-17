import { z } from 'zod'

import { protocolErrorSchema, type ProtocolError } from './errors.js'

/** 请求/响应 id：字符串或非负整数，由发起方生成，响应原样回带。 */
export const frameIdSchema = z.union([z.string().min(1), z.number().int().nonnegative()])

export type FrameId = z.infer<typeof frameIdSchema>

/** 信封结构合法但 op 未知或类型不匹配时的元信息（用于上层优雅降级而不断开连接）。 */
export interface UnknownChannelOpInfo {
  t: 'req' | 'evt'
  op: string
  id?: FrameId
}

/**
 * 解析结果。失败时 error.code 固定为 BAD_REQUEST（帧本身不可用），
 * 业务错误应走 res{ok:false,error}；若仅因未知 op 失败则附带 unknownOp 供上层按需降级回复。
 */
export type ParseResult<T> =
  | { ok: true; frame: T }
  | { ok: false; error: ProtocolError; unknownOp?: UnknownChannelOpInfo }

/** 所有 req/evt/res.body 都是 JSON 对象；用它挡住缺失 body 与原始类型。 */
export const rawBodySchema = z.record(z.string(), z.unknown())

export const requestEnvelopeSchema = z
  .object({
    t: z.literal('req'),
    id: frameIdSchema,
    op: z.string().min(1),
    body: rawBodySchema,
  })
  .strict()

export const eventEnvelopeSchema = z
  .object({
    t: z.literal('evt'),
    op: z.string().min(1),
    body: rawBodySchema,
  })
  .strict()

export const okResponseEnvelopeSchema = z
  .object({
    t: z.literal('res'),
    id: frameIdSchema,
    ok: z.literal(true),
    body: rawBodySchema,
  })
  .strict()

export const errorResponseEnvelopeSchema = z
  .object({
    t: z.literal('res'),
    id: frameIdSchema,
    ok: z.literal(false),
    error: protocolErrorSchema,
  })
  .strict()

export const responseEnvelopeSchema = z.union([okResponseEnvelopeSchema, errorResponseEnvelopeSchema])

/** broker⇄gateway 与 browser⇄gateway 共用的三种信封（op 取值域由各自模块校验）。 */
export const envelopeSchema = z.union([
  requestEnvelopeSchema,
  eventEnvelopeSchema,
  okResponseEnvelopeSchema,
  errorResponseEnvelopeSchema,
])

/** 把 zod issue 压成一行，供 ProtocolError.message 使用。 */
export function formatIssues(error: z.ZodError): string {
  return error.issues
    .map(issue => `${issue.path.length > 0 ? issue.path.join('.') : '<root>'}: ${issue.message}`)
    .join('; ')
}

/** 解析失败的统一出口。 */
export function parseFailure(
  message: string,
  unknownOp?: UnknownChannelOpInfo,
): { ok: false; error: ProtocolError; unknownOp?: UnknownChannelOpInfo } {
  return {
    ok: false,
    error: { code: 'BAD_REQUEST', message },
    ...(unknownOp !== undefined ? { unknownOp } : {}),
  }
}

/** 解析 JSON 文本；非 JSON 返回 undefined。 */
export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown
  } catch {
    return undefined
  }
}

const textEncoder = new TextEncoder()

/** JSON 文本的 UTF-8 字节数（协议文本帧预算统一按它计算）。 */
export function encodedJsonBytes(value: unknown): number {
  return textEncoder.encode(JSON.stringify(value)).length
}

/**
 * 完整 JSON 信封（t/id/op/body 或 evt）编码后的 UTF-8 字节数。
 * 用于 apply / scan 清单与单个审批请求的帧预算断言。
 */
export function encodedFrameBytes(frame: unknown): number {
  return encodedJsonBytes(frame)
}
