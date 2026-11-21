import type { ErrorCode } from '@starhive/protocol'

/**
 * chat 车道的对外错误：客户端把它映射成协议错误码（BAD_REQUEST / NOT_FOUND /
 * CHAT_BUSY / APPROVAL_STALE / SERVICE_UNAVAILABLE ...）。
 */
export class ChatOpError extends Error {
  readonly code: ErrorCode

  constructor(code: ErrorCode, message: string) {
    super(message)
    this.name = 'ChatOpError'
    this.code = code
  }
}

export function chatBadRequest(message: string): ChatOpError {
  return new ChatOpError('BAD_REQUEST', message)
}

export function chatNotFound(message: string): ChatOpError {
  return new ChatOpError('NOT_FOUND', message)
}

export function chatBusy(message = '对话正在生成中'): ChatOpError {
  return new ChatOpError('CHAT_BUSY', message)
}
