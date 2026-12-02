import { ERROR_CODES, type ErrorCode } from '@starhive/protocol'

const PROTOCOL_ERROR_CODES = new Set<string>(ERROR_CODES)

/**
 * Broker 领域错误统一契约：凡携带合法协议 ErrorCode 的 Error 子类，
 * 均可由 RPC 路由层直接映射为对应 ProtocolError，避免漏配后退化为 INTERNAL。
 */
export interface BrokerDomainError extends Error {
  readonly code: ErrorCode
}

export class BrokerRequestError extends Error implements BrokerDomainError {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'BrokerRequestError'
    this.code = code
  }
}

export function isBrokerDomainError(error: unknown): error is BrokerDomainError {
  if (!(error instanceof Error)) return false
  const code = (error as { code?: unknown }).code
  return typeof code === 'string' && PROTOCOL_ERROR_CODES.has(code)
}
