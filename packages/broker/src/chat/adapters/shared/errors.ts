import type { ChatErrorKind } from '@starhive/protocol'

/**
 * 跨引擎通用的错误文本分类规则（认证 / 限流 / 上下文溢出 / 网络 / 引擎内部）。
 * 各 Adapter 仍可在调用前处理引擎特有的结构化状态码。
 */
export function classifyAdapterError(message: string): ChatErrorKind {
  const lower = message.toLowerCase()
  if (
    lower.includes('unauthorized') ||
    lower.includes('invalid api key') ||
    lower.includes('authentication') ||
    lower.includes('forbidden') ||
    lower.includes('not logged in') ||
    /\b401\b/.test(lower) ||
    /\b403\b/.test(lower)
  ) {
    return 'auth'
  }
  if (
    lower.includes('econnrefused') ||
    lower.includes('econnreset') ||
    lower.includes('etimedout') ||
    lower.includes('enotfound') ||
    lower.includes('network') ||
    lower.includes('fetch failed') ||
    lower.includes('socket hang up')
  ) {
    return 'network'
  }
  return 'engine'
}
