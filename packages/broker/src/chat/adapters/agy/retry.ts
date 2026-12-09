import {
  errorMessageOf,
  isPermanentErrorMessage,
  isTransientErrorMessage,
  retryWithBackoff,
  type RetryAttemptInfo,
} from '../../../shared/retry.js'

/** agy bridge 细粒度重试退避：最多 2 次（1s → 3s）。 */
export const AGY_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000]

/** 引擎/通道已不可用或鉴权失败：重试不可能成功，必须立即失败。 */
const AGY_FATAL_PATTERNS: readonly RegExp[] = [
  /engine is not running/i,
  /engine exited/i,
  /adapter is closed/i,
  /adapter is not started/i,
  /stdin is not writable/i,
  /写入失败/,
  /引擎异常退出|引擎进程错误/,
  // 单次 RPC 已等满超时（默认 30s）：引擎无响应时重试只会拖慢启动/切换，直接失败。
  / 超时(?:：|$)/,
]

/** `session/set_model` 专属的偶发抖动：模型能力同步延迟导致的 Unknown model ID（常伴随 HTTP 400）。 */
const AGY_SET_MODEL_FLAKY_PATTERN = /unknown model(?: id)?/i

/**
 * 判定 agy ACP 请求失败是否值得自动重试：
 * - 通道断开/进程退出/单次 RPC 超时/鉴权、配额、非法参数等永久性错误一律不重试（优先判定）；
 * - `session/set_model` 额外放行 Unknown model ID 抖动；
 * - 其余仅放行瞬时连接、超时、429、5xx 等错误。
 */
export function isAgyRetryableError(error: unknown, method: string): boolean {
  const message = errorMessageOf(error)
  if (AGY_FATAL_PATTERNS.some(pattern => pattern.test(message))) return false
  if (isPermanentErrorMessage(message)) return false
  if (method === 'session/set_model' && AGY_SET_MODEL_FLAKY_PATTERN.test(message)) return true
  return isTransientErrorMessage(message)
}

export interface AgyRetryRequestOptions {
  method: string
  params: unknown
  request: (method: string, params: unknown) => Promise<unknown>
  delaysMs?: readonly number[]
  /** 适配器仍可用且本次操作未被更新的操作取代时返回 true。 */
  shouldContinue: () => boolean
  onRetry?: (info: RetryAttemptInfo) => void
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** 以有界退避重试单个 agy ACP 请求。 */
export function requestAgyWithRetry(options: AgyRetryRequestOptions): Promise<unknown> {
  return retryWithBackoff(() => options.request(options.method, options.params), {
    delaysMs: options.delaysMs ?? AGY_RETRY_DELAYS_MS,
    isRetryable: error => isAgyRetryableError(error, options.method),
    shouldContinue: options.shouldContinue,
    ...(options.onRetry !== undefined ? { onRetry: options.onRetry } : {}),
    ...(options.sleep !== undefined ? { sleep: options.sleep } : {}),
  })
}

/** 将重试信息格式化为面向用户的轻量提示文本。 */
export function formatAgyRetryNotice(label: string, info: RetryAttemptInfo): string {
  const seconds = Math.round(info.delayMs / 100) / 10
  return `${label}失败（${errorMessageOf(info.error).slice(0, 300)}），${seconds}s 后正在自动重试 (${info.attempt}/${info.maxRetries})`
}
