import {
  abortableSleep,
  errorMessageOf,
  isPermanentErrorMessage,
  isTransientErrorMessage,
  retryWithBackoff,
  type RetryAttemptInfo,
} from '../../../shared/retry.js'

/** agy bridge 细粒度重试退避：最多 2 次（1s → 3s）。 */
export const AGY_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000]

/** agy 单轮中途上游瞬时错误自动续跑退避：最多 2 次（2s → 5s）。 */
export const AGY_TURN_RETRY_DELAYS_MS: readonly number[] = [2_000, 5_000]

/** agy 冷启动握手空模型目录导致首轮 `plan model not specified` 的有界退避重试（合计 72s，覆盖后台目录刷新窗口）。 */
export const AGY_COLD_START_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 10_000, 15_000, 20_000, 20_000,
]

/** 自动续跑发给 agy 同一会话的轻量提示词（上下文已保留已完成工具结果，不重放写操作）。 */
export const AGY_AUTO_CONTINUE_PROMPT = '上一轮因上游瞬时错误中断，请从中断处继续未完成的工作。'

/** agy 冷启动模型目录尚未拉取完成时，首轮 `session/prompt` 报出的执行器构造失败告警。 */
const AGY_COLD_START_MODEL_WARNING_PATTERN =
  /^⚠\s*failed to construct executor:\s*plan model not specified\b/i

/** 判定 agy 尾部 `⚠` 告警是否为冷启动模型未就绪导致的执行器初始化失败。 */
export function isAgyColdStartModelWarning(warning: string): boolean {
  return AGY_COLD_START_MODEL_WARNING_PATTERN.test(warning.trim())
}

/** 明确可安全在原 sessionId 自动续跑的上游瞬时传输错误告警（排除 auth/quota/永久错误）。 */
const AGY_TRANSIENT_TURN_WARNING_PATTERNS: readonly RegExp[] = [
  /^⚠\s*NOT_FOUND\s*\(code\s*404\)\s*:\s*Requested entity was not found\.?$/i,
  /^⚠\s*There was a network issue connecting to the server\b/i,
]

/** 判定 agy 尾部 `⚠` 告警是否属于可安全自动续跑的上游瞬时传输错误。 */
export function isAgyTransientTurnWarning(warning: string): boolean {
  const trimmed = warning.trim()
  return AGY_TRANSIENT_TURN_WARNING_PATTERNS.some(pattern => pattern.test(trimmed))
}

/** 将自动续跑信息格式化为面向用户的提示文本。 */
export function formatAgyTurnRetryNotice(
  warning: string,
  info: { attempt: number; maxRetries: number; delayMs: number },
): string {
  const seconds = Math.round(info.delayMs / 100) / 10
  const clean = warning.trim().replace(/^⚠\s*/, '').slice(0, 300)
  return `检测到上游瞬时错误（${clean}），${seconds}s 后正在自动续跑 (${info.attempt}/${info.maxRetries})`
}

/** 将冷启动模型未就绪重试信息格式化为面向用户的提示文本。 */
export function formatAgyColdStartRetryNotice(
  warning: string,
  info: { attempt: number; maxRetries: number; delayMs: number },
): string {
  const seconds = Math.round(info.delayMs / 100) / 10
  const clean = warning.trim().replace(/^⚠\s*/, '').slice(0, 300)
  return `Antigravity 模型尚未就绪（${clean}），${seconds}s 后将重发原始请求 (${info.attempt}/${info.maxRetries})`
}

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

/** 执行一次可被 AbortSignal 立即打断的退避延迟重试（供中途续跑与冷启动原样重发复用）。 */
export function runAgyDelayedRetry(options: {
  delayMs: number
  signal: AbortSignal
  isStale: () => boolean
  beforeSend?: () => Promise<void>
  onBeforeDispatch: () => void
  dispatch: () => Promise<void>
  onError: (error: Error) => void
}): void {
  void (async () => {
    await abortableSleep(options.delayMs, options.signal)
    if (options.isStale()) return
    if (options.beforeSend !== undefined) {
      await options.beforeSend()
      if (options.isStale()) return
    }
    options.onBeforeDispatch()
    try {
      await options.dispatch()
    } catch (error) {
      options.onError(error instanceof Error ? error : new Error(String(error)))
    }
  })()
}
