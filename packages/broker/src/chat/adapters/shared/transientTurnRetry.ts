import { abortableSleep, errorCodeOf, errorMessageOf } from '../../../shared/retry.js'

/** 单轮瞬态错误自动重试退避：最多 2 次（3s → 10s）。 */
export const TRANSIENT_TURN_RETRY_DELAYS_MS: readonly number[] = [3_000, 10_000]

/** 会话级瞬态重试滑窗时长（15 分钟）。 */
export const TRANSIENT_TURN_SESSION_WINDOW_MS = 15 * 60 * 1_000

/** 会话级 15 分钟滑窗内允许的最大瞬态重试次数（防风暴上限）。 */
export const TRANSIENT_TURN_SESSION_MAX_RETRIES = 4

/** 已有工具活动或已输出正文时的原地续跑提示词（强制先核查现状、禁止重放写操作）。 */
export const TRANSIENT_TURN_CONTINUE_PROMPT =
  '上一轮因上游瞬时传输错误中断。请先核查当前工作区与已完成工具调用的实际现状，切勿重复执行已生效的写操作、提交或外部副作用，然后从中断处继续完成剩余工作。'

/**
 * 黑名单优先：鉴权/权限、配额/计费、客户端 4xx、上下文超限、安全策略、
 * 进程退出/通道不可用与主动取消等一律不可自动重试。
 */
const NON_RETRYABLE_TURN_ERROR_PATTERNS: readonly RegExp[] = [
  // 鉴权与权限
  /authentication required/i,
  /unauthenticated/i,
  /unauthori[sz]ed/i,
  /forbidden/i,
  /permission[ _-]?denied/i,
  /please sign in|not logged in|token expired|invalid[ _-]?(?:api[ _-]?)?(?:key|token)|incorrect api key|api key (?:is )?(?:invalid|missing)|credential/i,
  // 配额与计费
  /quota|insufficient[_ ]quota|billing|credit(?:s)?\s+(?:exhausted|insufficient|limit)|usage limit|plan limit/i,
  // 客户端 4xx（400/401/403/404/405/413/422）与参数/协议错误
  /\b(?:HTTP|status|code)[\s:=-]*(?:400|401|403|404|405|413|422)\b/i,
  /invalid[_ ]request|invalid[_ ]argument|invalid params|bad request|unprocessable entity|method not found|not supported|unsupported/i,
  /context length exceeded|maximum context length|context window|prompt is too long|content[_ ]policy|safety/i,
  // 冷启动模型未就绪（由 agy 专属冷启动重试处理，不走通用瞬态续跑）
  /plan model not specified/i,
  // 引擎进程已退出、通道关闭或主动取消
  /engine exited|engine is not running|adapter is closed|adapter is not started|stdin is not writable/i,
  /写入失败|引擎异常退出|引擎进程错误/,
  /\bcancell?ed\b|user_interrupt/i,
]

/** 底层网络/流断连错误码（匹配 `error.code` / `error.cause.code`）。 */
const RETRYABLE_TURN_ERROR_CODES = new Set([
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

/**
 * 白名单：仅对明确的瞬态流超时、断流、网络连接抖动、限流（429）与服务端 5xx 放行自动重试。
 */
const RETRYABLE_TRANSIENT_TURN_ERROR_PATTERNS: readonly RegExp[] = [
  /stream idle timeout/i,
  /context deadline exceeded/i,
  /\bDEADLINE_EXCEEDED\b/,
  /stream reading error|stream disconnected|stream closed|流提前中断/i,
  /unexpected eof|\beof\b/i,
  /premature close|other side closed|socket hang up|fetch failed/i,
  /network error|network issue connecting to the server/i,
  /connection (?:reset|closed|refused|error|dropped|aborted|lost)/i,
  /\b(?:ECONNRESET|ECONNREFUSED|ECONNABORTED|ETIMEDOUT|EAI_AGAIN|EPIPE|ENETUNREACH|EHOSTUNREACH|ERR_SOCKET_CLOSED|UND_ERR_SOCKET|UND_ERR_BODY_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|UND_ERR_CONNECT_TIMEOUT)\b/,
  /\b(?:HTTP|status|code)[\s:=-]*(?:408|425|429|5\d\d)\b/i,
  /rate[\s_-]?limit|too many requests/i,
  /overloaded|at capacity|server[\s_-]?error|internal error|bad gateway|service unavailable|gateway timeout/i,
  /temporar(?:il)?y unavailable|try again/i,
  /\b(?:UNAVAILABLE|INTERNAL)\b/,
  /upstream[\s_-]+(?:error|timeout|reset|closed|unavailable)|proxy error/i,
  /timed? ?out|\btimeout\b/i,
]

/**
 * 先黑名单后白名单判定单轮错误是否属于可安全自动重试的瞬态错误：
 * - `AbortError` 与任何命中黑名单的错误一律返回 false；
 * - 命中白名单错误码或文本模式返回 true；其余未知错误保守返回 false。
 */
export function isRetryableTransientTurnError(error: unknown): boolean {
  if (error instanceof Error && error.name === 'AbortError') return false
  const message = errorMessageOf(error)
  if (message.trim().length === 0) return false
  if (NON_RETRYABLE_TURN_ERROR_PATTERNS.some(pattern => pattern.test(message))) return false
  const code = errorCodeOf(error)
  if (code !== undefined && RETRYABLE_TURN_ERROR_CODES.has(code)) return true
  return RETRYABLE_TRANSIENT_TURN_ERROR_PATTERNS.some(pattern => pattern.test(message))
}

export interface TransientTurnRetryBudgetOptions {
  /** 滑窗时长（毫秒），默认 15 分钟。 */
  windowMs?: number
  /** 滑窗内允许的最大重试次数，默认 4 次。 */
  maxSessionRetries?: number
  /** 时钟函数（供测试注入）。 */
  now?: () => number
}

/** 会话级滑窗重试预算（默认 15 分钟内最多 4 次），防止长任务持续抖动引发重试风暴。 */
export class TransientTurnRetryBudget {
  private readonly windowMs: number
  private readonly maxSessionRetries: number
  private readonly now: () => number
  private timestamps: number[] = []

  constructor(options: TransientTurnRetryBudgetOptions = {}) {
    this.windowMs = options.windowMs ?? TRANSIENT_TURN_SESSION_WINDOW_MS
    this.maxSessionRetries = options.maxSessionRetries ?? TRANSIENT_TURN_SESSION_MAX_RETRIES
    this.now = options.now ?? Date.now
  }

  /** 返回当前滑窗内剩余的会话级重试次数。 */
  remaining(): number {
    this.prune()
    return Math.max(0, this.maxSessionRetries - this.timestamps.length)
  }

  /** 尝试消耗 1 次会话级重试额度；未超限返回 true 并记账，已达上限返回 false。 */
  consume(): boolean {
    this.prune()
    if (this.timestamps.length >= this.maxSessionRetries) return false
    this.timestamps.push(this.now())
    return true
  }

  reset(): void {
    this.timestamps = []
  }

  private prune(): void {
    const cutoff = this.now() - this.windowMs
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift()
    }
  }
}

export type TransientTurnRetryMode = 'resend' | 'continue'

/**
 * 按副作用阶段选择重试载荷：
 * - 零副作用阶段（尚无工具活动且未输出正文）：原样重发原始 `promptBlocks`；
 * - 已有工具活动或已输出正文：改发带幂等约束的原地续跑提示词。
 */
export function selectTransientTurnRetryPrompt(options: {
  hasToolActivity: boolean
  hasEmittedAssistantMessage: boolean
  originalPromptBlocks: unknown[]
}): { mode: TransientTurnRetryMode; prompt: unknown[] } {
  if (!options.hasToolActivity && !options.hasEmittedAssistantMessage) {
    return { mode: 'resend', prompt: options.originalPromptBlocks }
  }
  return {
    mode: 'continue',
    prompt: [{ type: 'text', text: TRANSIENT_TURN_CONTINUE_PROMPT }],
  }
}

/** 将瞬态错误自动重试信息格式化为单条面向用户的 warn 提示文案。 */
export function formatTransientTurnRetryNotice(
  reason: string,
  info: { attempt: number; maxRetries: number; delayMs: number; mode: TransientTurnRetryMode },
): string {
  const seconds = Math.round(info.delayMs / 100) / 10
  const clean = reason.trim().replace(/^⚠\s*/, '').replace(/\s+/g, ' ').slice(0, 300)
  const action = info.mode === 'resend' ? '将自动重发本轮请求' : '将自动续跑'
  return `检测到上游瞬时错误（${clean}），${seconds}s 后${action} (${info.attempt}/${info.maxRetries})`
}

/** 执行一次可被 AbortSignal 立即打断的退避延迟重试（供 agy / dsh 共用）。 */
export function runDelayedTurnRetry(options: {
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
    try {
      if (options.beforeSend !== undefined) {
        await options.beforeSend()
        if (options.isStale()) return
      }
      options.onBeforeDispatch()
      await options.dispatch()
    } catch (error) {
      if (!options.isStale()) {
        options.onError(error instanceof Error ? error : new Error(String(error)))
      }
    }
  })()
}
