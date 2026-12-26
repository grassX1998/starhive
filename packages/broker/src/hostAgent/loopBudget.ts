import type { HostAgentUsage, ModelProtocol } from '@starhive/protocol'

import type { HostTurnOrigin } from './types.js'

export const DEFAULT_USER_MAX_STEPS = 50
export const DEFAULT_EVENT_MAX_STEPS = 20
export const MIN_HOST_AGENT_MAX_STEPS = 4
export const MAX_HOST_AGENT_MAX_STEPS = 100

export const HOST_AGENT_USER_MAX_STEPS_ENV = 'STARHIVE_HOST_AGENT_USER_MAX_STEPS'
export const HOST_AGENT_EVENT_MAX_STEPS_ENV = 'STARHIVE_HOST_AGENT_EVENT_MAX_STEPS'
export const HOST_AGENT_MAX_STEPS_ENV = 'STARHIVE_HOST_AGENT_MAX_STEPS'

export const DEFAULT_USER_MAX_DURATION_MS = 300_000
export const DEFAULT_USER_DURATION_SOFT_REMAINING_MS = 45_000
export const DEFAULT_EVENT_MAX_DURATION_MS = 120_000
export const DEFAULT_EVENT_DURATION_SOFT_REMAINING_MS = 25_000
export const MIN_HOST_AGENT_MAX_DURATION_MS = 10_000
export const MAX_HOST_AGENT_MAX_DURATION_MS = 1_800_000

export const HOST_AGENT_USER_MAX_DURATION_MS_ENV = 'STARHIVE_HOST_AGENT_USER_MAX_DURATION_MS'
export const HOST_AGENT_EVENT_MAX_DURATION_MS_ENV = 'STARHIVE_HOST_AGENT_EVENT_MAX_DURATION_MS'
export const HOST_AGENT_MAX_DURATION_MS_ENV = 'STARHIVE_HOST_AGENT_MAX_DURATION_MS'

export const DEFAULT_USER_MAX_EFFECTIVE_TOKENS = 400_000
export const DEFAULT_USER_MAX_OUTPUT_TOKENS = 48_000
export const DEFAULT_EVENT_MAX_EFFECTIVE_TOKENS = 200_000
export const DEFAULT_EVENT_MAX_OUTPUT_TOKENS = 20_000
export const TOKEN_BUDGET_SOFT_RATIO = 0.8
export const MIN_HOST_AGENT_MAX_EFFECTIVE_TOKENS = 10_000
export const MAX_HOST_AGENT_MAX_EFFECTIVE_TOKENS = 2_000_000
export const MIN_HOST_AGENT_MAX_OUTPUT_TOKENS = 4_000
export const MAX_HOST_AGENT_MAX_OUTPUT_TOKENS = 400_000

export const HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS_ENV = 'STARHIVE_HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS'
export const HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS_ENV = 'STARHIVE_HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS'
export const HOST_AGENT_MAX_EFFECTIVE_TOKENS_ENV = 'STARHIVE_HOST_AGENT_MAX_EFFECTIVE_TOKENS'

export const HOST_AGENT_USER_MAX_OUTPUT_TOKENS_ENV = 'STARHIVE_HOST_AGENT_USER_MAX_OUTPUT_TOKENS'
export const HOST_AGENT_EVENT_MAX_OUTPUT_TOKENS_ENV = 'STARHIVE_HOST_AGENT_EVENT_MAX_OUTPUT_TOKENS'
export const HOST_AGENT_MAX_OUTPUT_TOKENS_ENV = 'STARHIVE_HOST_AGENT_MAX_OUTPUT_TOKENS'

export interface HostAgentTurnBudget {
  maxSteps: number
  maxDurationMs: number
  durationSoftRemainingMs: number
  maxEffectiveTokens: number
  maxOutputTokens: number
}

export type BudgetExceedKind = 'duration' | 'effective_tokens' | 'output_tokens'

export interface TurnBudgetEvaluation {
  exceeded: boolean
  kind?: BudgetExceedKind
  detail?: string
  softReminders: string[]
  effectiveTokens: number
}

function parseClampedEnvInt(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
  fallback: number,
  min: number,
  max: number,
): number {
  for (const key of keys) {
    const raw = env[key]?.trim()
    if (raw === undefined || raw.length === 0) continue
    if (!/^-?\d+$/.test(raw)) return fallback
    const parsed = Number.parseInt(raw, 10)
    if (!Number.isFinite(parsed)) return fallback
    return Math.min(max, Math.max(min, parsed))
  }
  return fallback
}

/**
 * 按轮次来源解析默认最大工具步数上限：
 * - user 默认 50、event 默认 20；
 * - 优先读取 origin 专属环境变量，其次回退旧 STARHIVE_HOST_AGENT_MAX_STEPS；
 * - 统一 clamp 至 [4, 100]。
 */
export function resolveHostAgentMaxSteps(
  origin: HostTurnOrigin,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const isEvent = origin === 'event'
  return parseClampedEnvInt(
    env,
    [isEvent ? HOST_AGENT_EVENT_MAX_STEPS_ENV : HOST_AGENT_USER_MAX_STEPS_ENV, HOST_AGENT_MAX_STEPS_ENV],
    isEvent ? DEFAULT_EVENT_MAX_STEPS : DEFAULT_USER_MAX_STEPS,
    MIN_HOST_AGENT_MAX_STEPS,
    MAX_HOST_AGENT_MAX_STEPS,
  )
}

/** 按轮次来源解析完整多维预算（步数 / 整轮墙钟耗时 / 累计有效 Token / 累计输出 Token）。 */
export function resolveHostAgentTurnBudget(
  origin: HostTurnOrigin,
  env: Readonly<Record<string, string | undefined>> = process.env,
): HostAgentTurnBudget {
  const isEvent = origin === 'event'
  const maxSteps = resolveHostAgentMaxSteps(origin, env)
  const maxDurationMs = parseClampedEnvInt(
    env,
    [
      isEvent ? HOST_AGENT_EVENT_MAX_DURATION_MS_ENV : HOST_AGENT_USER_MAX_DURATION_MS_ENV,
      HOST_AGENT_MAX_DURATION_MS_ENV,
    ],
    isEvent ? DEFAULT_EVENT_MAX_DURATION_MS : DEFAULT_USER_MAX_DURATION_MS,
    MIN_HOST_AGENT_MAX_DURATION_MS,
    MAX_HOST_AGENT_MAX_DURATION_MS,
  )
  const defaultSoftRemaining = isEvent
    ? DEFAULT_EVENT_DURATION_SOFT_REMAINING_MS
    : DEFAULT_USER_DURATION_SOFT_REMAINING_MS
  const durationSoftRemainingMs = Math.min(defaultSoftRemaining, Math.floor(maxDurationMs * 0.4))

  const maxEffectiveTokens = parseClampedEnvInt(
    env,
    [
      isEvent ? HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS_ENV : HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS_ENV,
      HOST_AGENT_MAX_EFFECTIVE_TOKENS_ENV,
    ],
    isEvent ? DEFAULT_EVENT_MAX_EFFECTIVE_TOKENS : DEFAULT_USER_MAX_EFFECTIVE_TOKENS,
    MIN_HOST_AGENT_MAX_EFFECTIVE_TOKENS,
    MAX_HOST_AGENT_MAX_EFFECTIVE_TOKENS,
  )
  const maxOutputTokens = parseClampedEnvInt(
    env,
    [
      isEvent ? HOST_AGENT_EVENT_MAX_OUTPUT_TOKENS_ENV : HOST_AGENT_USER_MAX_OUTPUT_TOKENS_ENV,
      HOST_AGENT_MAX_OUTPUT_TOKENS_ENV,
    ],
    isEvent ? DEFAULT_EVENT_MAX_OUTPUT_TOKENS : DEFAULT_USER_MAX_OUTPUT_TOKENS,
    MIN_HOST_AGENT_MAX_OUTPUT_TOKENS,
    MAX_HOST_AGENT_MAX_OUTPUT_TOKENS,
  )

  return {
    maxSteps,
    maxDurationMs,
    durationSoftRemainingMs,
    maxEffectiveTokens,
    maxOutputTokens,
  }
}

/**
 * 统一折算累计有效 Token = uncachedInput + cacheWrite + output：
 * - anthropic-messages 的 `inputTokens` 本身已是未命中缓存输入，直接与 `cacheWriteTokens`、`outputTokens` 相加；
 * - openai-chat / openai-responses / gemini 等协议的 `inputTokens` 包含 `cacheReadTokens`，需显式扣减避免高缓存命中误杀。
 */
export function computeEffectiveTokens(usage: HostAgentUsage, protocol: ModelProtocol): number {
  const uncachedInput =
    protocol === 'anthropic-messages'
      ? Math.max(0, usage.inputTokens)
      : Math.max(0, usage.inputTokens - (usage.cacheReadTokens ?? 0))
  return uncachedInput + Math.max(0, usage.cacheWriteTokens ?? 0) + Math.max(0, usage.outputTokens)
}

export function formatBudgetDuration(ms: number): string {
  const totalSec = Math.max(0, Math.round(ms / 1000))
  const mins = Math.floor(totalSec / 60)
  const secs = totalSec % 60
  if (mins === 0) return `${secs}s`
  if (secs === 0) return `${mins}m`
  return `${mins}m ${secs}s`
}

export function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`
  return String(tokens)
}

/** 在步边界评估整轮墙钟耗时与累计有效/输出 Token 预算，返回硬超限或软提醒。 */
export function evaluateTurnBudget(params: {
  elapsedMs: number
  usage: HostAgentUsage
  protocol: ModelProtocol
  budget: HostAgentTurnBudget
  durationSoftReminded: boolean
  tokenSoftReminded: boolean
  /** 当前已完成步数（用于首步冷启动豁免：effective_tokens 硬拦截仅在 steps >= 2 后触发）。 */
  steps?: number
}): TurnBudgetEvaluation {
  const effectiveTokens = computeEffectiveTokens(params.usage, params.protocol)
  const { budget, elapsedMs, usage } = params
  const stepCount = params.steps ?? 2

  if (elapsedMs >= budget.maxDurationMs) {
    return {
      exceeded: true,
      kind: 'duration',
      detail: `已达本轮最大耗时预算（${formatBudgetDuration(elapsedMs)} / ${formatBudgetDuration(budget.maxDurationMs)}）`,
      softReminders: [],
      effectiveTokens,
    }
  }
  if (stepCount >= 2 && effectiveTokens >= budget.maxEffectiveTokens) {
    return {
      exceeded: true,
      kind: 'effective_tokens',
      detail: `已达本轮有效 Token 预算上限（${formatCompactTokens(effectiveTokens)} / ${formatCompactTokens(budget.maxEffectiveTokens)}）`,
      softReminders: [],
      effectiveTokens,
    }
  }
  if (usage.outputTokens >= budget.maxOutputTokens) {
    return {
      exceeded: true,
      kind: 'output_tokens',
      detail: `已达本轮累计输出 Token 预算上限（${formatCompactTokens(usage.outputTokens)} / ${formatCompactTokens(budget.maxOutputTokens)}）`,
      softReminders: [],
      effectiveTokens,
    }
  }

  const softReminders: string[] = []
  const remainingMs = budget.maxDurationMs - elapsedMs
  if (!params.durationSoftReminded && remainingMs <= budget.durationSoftRemainingMs) {
    softReminders.push(
      `[系统提醒：本轮已耗时 ${formatBudgetDuration(elapsedMs)}，距离耗时预算上限仅剩约 ${formatBudgetDuration(remainingMs)}，请尽快收敛查询并直接汇总答复用户。]`,
    )
  }

  const effectiveRatio = effectiveTokens / budget.maxEffectiveTokens
  const outputRatio = usage.outputTokens / budget.maxOutputTokens
  if (!params.tokenSoftReminded && effectiveTokens >= budget.maxEffectiveTokens) {
    softReminders.push(
      `[系统提醒：本轮首步冷启动有效 Token 已达预算上限（有效 ${formatCompactTokens(effectiveTokens)}/${formatCompactTokens(budget.maxEffectiveTokens)}，输出 ${formatCompactTokens(usage.outputTokens)}/${formatCompactTokens(budget.maxOutputTokens)}），请尽快收敛并输出最终结论。]`,
    )
  } else if (
    !params.tokenSoftReminded &&
    (effectiveRatio >= TOKEN_BUDGET_SOFT_RATIO || outputRatio >= TOKEN_BUDGET_SOFT_RATIO)
  ) {
    const pct = Math.min(99, Math.round(Math.max(effectiveRatio, outputRatio) * 100))
    softReminders.push(
      `[系统提醒：本轮有效 Token / 输出消耗已达预算约 ${pct}%（有效 ${formatCompactTokens(effectiveTokens)}/${formatCompactTokens(budget.maxEffectiveTokens)}，输出 ${formatCompactTokens(usage.outputTokens)}/${formatCompactTokens(budget.maxOutputTokens)}），请尽快收敛并输出最终结论。]`,
    )
  }

  return {
    exceeded: false,
    softReminders,
    effectiveTokens,
  }
}
