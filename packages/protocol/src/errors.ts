import { z } from 'zod'

/** 协议错误码全集（architecture.md §2；res 帧 error.code 的取值域）。 */
export const ERROR_CODES = [
  'BROKER_DISCONNECTED',
  'BROKER_UPDATING',
  'PROTOCOL_UNSUPPORTED',
  'UNAUTHORIZED',
  'NOT_FOUND',
  'BAD_REQUEST',
  'TIMEOUT',
  'CONFLICT',
  'SERVICE_UNAVAILABLE',
  'INTERNAL',
  /** 设备（旧 broker）未上报对应能力（fs/git/chat）；gateway 在转发前拒绝。 */
  'UNSUPPORTED_BY_DEVICE',
] as const

export type ErrorCode = (typeof ERROR_CODES)[number]

export const errorCodeSchema = z.enum(ERROR_CODES)

export const protocolErrorSchema = z
  .object({
    code: errorCodeSchema,
    message: z.string(),
  })
  .strict()

export type ProtocolError = z.infer<typeof protocolErrorSchema>

/** 构造协议错误对象（纯数据，便于 res 帧与解析失败复用）。 */
export function protocolError(code: ErrorCode, message: string): ProtocolError {
  return { code, message }
}
