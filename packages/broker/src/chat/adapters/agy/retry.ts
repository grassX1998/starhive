import { DEFAULT_AGY_MODEL } from '@starhive/protocol'

import {
  errorMessageOf,
  isPermanentErrorMessage,
  isTransientErrorMessage,
  retryWithBackoff,
  type RetryAttemptInfo,
} from '../../../shared/retry.js'
import {
  TRANSIENT_TURN_CONTINUE_PROMPT,
  TRANSIENT_TURN_RETRY_DELAYS_MS,
  isRetryableTransientTurnError,
  runDelayedTurnRetry,
} from '../shared/transientTurnRetry.js'

/** agy bridge 细粒度重试退避：最多 2 次（1s → 3s）。 */
export const AGY_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000]

/** agy 单轮中途上游瞬时错误自动续跑退避：最多 2 次（3s → 10s）。 */
export const AGY_TURN_RETRY_DELAYS_MS: readonly number[] = TRANSIENT_TURN_RETRY_DELAYS_MS

/** agy 冷启动握手空模型目录导致首轮 `plan model not specified` 的有界退避重试（合计 72s，覆盖后台目录刷新窗口）。 */
export const AGY_COLD_START_RETRY_DELAYS_MS: readonly number[] = [
  2_000, 5_000, 10_000, 15_000, 20_000, 20_000,
]

/** 自动续跑发给 agy 同一会话的带幂等约束续跑提示词。 */
export const AGY_AUTO_CONTINUE_PROMPT = TRANSIENT_TURN_CONTINUE_PROMPT

/** agy 冷启动模型目录尚未拉取完成时，首轮 `session/prompt` 报出的执行器构造失败告警或 JSON-RPC 错误。 */
const AGY_COLD_START_MODEL_WARNING_PATTERN =
  /^(?:agy\s+JSON-RPC\s+-?\d+:\s*)?(?:⚠\s*)?failed to construct executor:\s*plan model not specified\b/i

/** 判定 agy 尾部告警或 JSON-RPC 错误是否为冷启动模型未就绪导致的执行器初始化失败。 */
export function isAgyColdStartModelWarning(warning: string): boolean {
  return AGY_COLD_START_MODEL_WARNING_PATTERN.test(warning.trim())
}

/** 握手初始化阶段决定是否需要显式调用 `session/set_model` 及目标模型。 */
export function selectInitialAgyModel(input: {
  requestedModel: string | undefined
  isNewSession: boolean
  models: readonly { id: string }[]
  currentModel: string | undefined
}): string | undefined {
  if (input.requestedModel !== undefined) return input.requestedModel
  const hasDefault = input.models.some(entry => entry.id === DEFAULT_AGY_MODEL)
  if (input.isNewSession && hasDefault) return DEFAULT_AGY_MODEL
  if (input.currentModel === undefined && input.models.length > 0) {
    return hasDefault ? DEFAULT_AGY_MODEL : input.models[0]!.id
  }
  return undefined
}

/** 计算冷启动重试 `beforeSend` 阶段需尝试绑定的候选模型列表（未指定模型时第 1 次保留本机默认，第 2 次起自愈绑定）。 */
export function selectColdStartRetryModels(input: {
  requestedModel: string | undefined
  currentModel: string | undefined
  models: readonly { id: string }[]
  attempt: number
}): string[] {
  if (input.requestedModel !== undefined) {
    return input.requestedModel === input.currentModel ? [] : [input.requestedModel]
  }
  if (input.currentModel !== undefined || input.attempt < 2) return []
  const candidates: string[] = [DEFAULT_AGY_MODEL]
  const firstCatalogModel = input.models[0]?.id
  if (firstCatalogModel !== undefined && firstCatalogModel !== DEFAULT_AGY_MODEL) {
    candidates.push(firstCatalogModel)
  }
  return candidates
}

/** 在冷启动重试派发前尝试按候选顺序绑定模型（失败静默降级至下一候选或下一轮退避）。 */
export async function bindAgyColdStartRetryModel(input: {
  sessionId: string | undefined
  requestedModel: string | undefined
  getCurrentModel: () => string | undefined
  models: readonly { id: string }[]
  attempt: number
  isStale: () => boolean
  request: (method: string, params: unknown) => Promise<unknown>
  updateCurrentModel: (model: string, publish?: boolean) => void
}): Promise<void> {
  const candidates = selectColdStartRetryModels({
    requestedModel: input.requestedModel,
    currentModel: input.getCurrentModel(),
    models: input.models,
    attempt: input.attempt,
  })
  for (const modelId of candidates) {
    if (input.isStale() || input.getCurrentModel() === modelId) return
    try {
      await input.request('session/set_model', { sessionId: input.sessionId, modelId })
      if (!input.isStale()) input.updateCurrentModel(modelId, true)
      return
    } catch {
      // 模型目录可能仍在后台刷新，尝试候选回退或交由下一轮退避继续判定
    }
  }
}

/** agy 专属的已知上游瞬时 404 告警（普通 404 由共享黑名单拦截，仅放行此精确已知抖动）。 */
const AGY_KNOWN_TRANSIENT_404_WARNING_PATTERN =
  /^⚠\s*NOT_FOUND\s*\(code\s*404\)\s*:\s*Requested entity was not found\.?$/i

/** 判定 agy 尾部 `⚠` 告警是否属于可安全自动续跑的上游瞬时传输错误。 */
export function isAgyTransientTurnWarning(warning: string): boolean {
  const trimmed = warning.trim()
  if (!trimmed.startsWith('⚠')) return false
  if (AGY_KNOWN_TRANSIENT_404_WARNING_PATTERN.test(trimmed)) return true
  return isRetryableTransientTurnError(trimmed.replace(/^⚠\s*/, ''))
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

export { runDelayedTurnRetry as runAgyDelayedRetry }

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
