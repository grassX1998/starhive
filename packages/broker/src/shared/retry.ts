/**
 * 有边界的自动重试原语（L0，零上层依赖）：
 * - 重试次数严格等于 `delaysMs.length`，绝不无限重试；
 * - 每次重试前依次校验 `isRetryable` / `signal` / `shouldContinue`，任一不满足立即抛出原始错误；
 * - 退避等待可被 `signal` 立即打断（用户中断 / 取消 / 切换模型）。
 */

export interface RetryAttemptInfo {
  /** 即将发起的重试序号（从 1 开始）。 */
  attempt: number
  /** 最大重试次数（= `delaysMs.length`）。 */
  maxRetries: number
  /** 本次退避等待时长（毫秒）。 */
  delayMs: number
  /** 触发本次重试的错误。 */
  error: unknown
}

export interface RetryWithBackoffOptions {
  /** 每次重试前的退避时长；长度即最大重试次数。 */
  delaysMs: readonly number[]
  /** 判定错误是否可重试；返回 false 立即抛出。 */
  isRetryable: (error: unknown) => boolean
  /** 外部中断信号：已中断时不再重试，退避等待中途中断立即结束。 */
  signal?: AbortSignal
  /** 额外的继续条件（如适配器未关闭、模型未被切换），在退避前后均会校验。 */
  shouldContinue?: () => boolean
  /** 即将重试（退避开始前）回调，用于状态提示。 */
  onRetry?: (info: RetryAttemptInfo) => void | Promise<void>
  /** 测试注入：可中断的等待实现。 */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** 可被 AbortSignal 打断的 sleep；被打断时正常 resolve（由调用方再检查 signal）。 */
export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted === true) return Promise.resolve()
  return new Promise(resolve => {
    const onAbort = (): void => {
      clearTimeout(timer)
      resolve()
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

/**
 * 以有界退避执行 `fn`。`fn` 的入参为当前尝试序号（0 为首次）。
 * 全部尝试失败、遇到不可重试错误或被中断时，抛出最近一次的原始错误。
 */
export async function retryWithBackoff<T>(
  fn: (attempt: number) => Promise<T>,
  options: RetryWithBackoffOptions,
): Promise<T> {
  const sleep = options.sleep ?? abortableSleep
  const maxRetries = options.delaysMs.length
  const canContinue = (): boolean =>
    options.signal?.aborted !== true && (options.shouldContinue?.() ?? true)
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await fn(attempt)
    } catch (error) {
      if (attempt >= maxRetries || !options.isRetryable(error) || !canContinue()) throw error
      const delayMs = Math.max(0, options.delaysMs[attempt] ?? 0)
      await options.onRetry?.({ attempt: attempt + 1, maxRetries, delayMs, error })
      if (!canContinue()) throw error
      await sleep(delayMs, options.signal)
      if (!canContinue()) throw error
    }
  }
}

/** 明确的永久性错误：鉴权失败、权限不足、非法参数/配置等，重试无意义。 */
const PERMANENT_ERROR_PATTERNS: readonly RegExp[] = [
  /authentication required/i,
  /unauthori[sz]ed/i,
  /forbidden/i,
  /invalid api key|incorrect api key|api key (?:is )?(?:invalid|missing)/i,
  /\b(?:HTTP|status)[\s:]*(?:401|403|404|405|413|422)\b/i,
  /permission denied/i,
  /quota exceeded|insufficient[_ ]quota|billing/i,
  /invalid[_ ]request|invalid params|not supported|unsupported/i,
]

/** 典型的瞬时网络错误码（含 Node.js / undici 底层 error.code 与 error.cause.code）。 */
const TRANSIENT_ERROR_CODES = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ETIMEDOUT',
  'EAI_AGAIN',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_SOCKET',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
])

/** 典型的瞬时错误：连接抖动、超时、限流、服务端 5xx / 过载。 */
const TRANSIENT_ERROR_PATTERNS: readonly RegExp[] = [
  /\b(?:HTTP|status)[\s:]*(?:408|425|429|5\d\d)\b/i,
  /rate[\s_-]?limit|too many requests/i,
  /overloaded|server[\s_-]?error|internal error|bad gateway|service unavailable|gateway timeout/i,
  /temporar(?:il)?y unavailable|try again/i,
  /ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH/,
  /socket hang up|fetch failed|network error|connection (?:reset|closed|refused|error)/i,
  /\bterminated\b|other side closed|premature close|UND_ERR_SOCKET/i,
  /timed? ?out|timeout|超时/i,
  /流提前中断/,
]

export function errorMessageOf(error: unknown): string {
  if (error instanceof Error) return error.message
  return typeof error === 'string' ? error : String(error ?? '')
}

/** 提取错误或其 cause 上的底层错误码（如 Node.js `ECONNRESET`）。 */
export function errorCodeOf(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const direct = (error as { code?: unknown }).code
  if (typeof direct === 'string' && direct.length > 0) return direct
  const cause = (error as { cause?: unknown }).cause
  if (cause !== null && typeof cause === 'object') {
    const causeCode = (cause as { code?: unknown }).code
    if (typeof causeCode === 'string' && causeCode.length > 0) return causeCode
  }
  return undefined
}

/** 明确的永久性错误文本（鉴权、权限、配额、非法请求等）。 */
export function isPermanentErrorMessage(message: string): boolean {
  return PERMANENT_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

/** 基于错误文本的通用瞬时错误判定：先排除永久性错误，再匹配瞬时模式。 */
export function isTransientErrorMessage(message: string): boolean {
  if (isPermanentErrorMessage(message)) return false
  return TRANSIENT_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

/**
 * 基于完整错误对象的瞬时错误判定：
 * - 主动中断（`AbortError`）与永久性错误一律不重试；
 * - 支持匹配 `error.code` / `error.cause.code`（如 `ECONNRESET`）；
 * - 识别 Node.js HTTP 响应流中途对端断流抛出的纯 `"aborted"`（非 `AbortError`）。
 */
export function isTransientError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  const message = errorMessageOf(error)
  if (isPermanentErrorMessage(message)) return false
  const code = errorCodeOf(error)
  if (code !== undefined && TRANSIENT_ERROR_CODES.has(code)) return true
  if (isTransientErrorMessage(message)) return true
  return /^aborted$/i.test(message.trim())
}
