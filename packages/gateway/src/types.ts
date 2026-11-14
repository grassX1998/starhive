import { ERROR_CODES, type ErrorCode, type ProtocolError } from '@starhive/protocol'

/** 可注入时钟（毫秒 epoch），便于测试令牌/心跳时限。 */
export type Clock = () => number

export interface Logger {
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

export const silentLogger: Logger = {
  info: () => {},
  warn: () => {},
  error: () => {},
}

export function consoleLogger(prefix = '[gateway]'): Logger {
  return {
    info: (message: string) => console.log(`${prefix} ${message}`),
    warn: (message: string) => console.warn(`${prefix} WARN ${message}`),
    error: (message: string) => console.error(`${prefix} ERROR ${message}`),
  }
}

/** 把任意异常收敛为协议错误，供 REST / ws 统一映射。 */
export function asProtocolError(error: unknown): ProtocolError {
  if (error !== null && typeof error === 'object' && 'code' in error && 'message' in error) {
    const code = (error as { code: unknown }).code
    const message = (error as { message: unknown }).message
    if (typeof code === 'string' && typeof message === 'string') {
      if ((ERROR_CODES as readonly string[]).includes(code)) {
        return { code: code as ErrorCode, message }
      }
    }
  }
  return {
    code: 'INTERNAL',
    message: error instanceof Error ? error.message : String(error),
  }
}

export const nowIso = (clock: Clock): string => new Date(clock()).toISOString()
