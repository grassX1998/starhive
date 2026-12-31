import type { TaskTriggerAction, TaskTriggerRecord } from '@starhive/protocol'

export const DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS = [15, 30, 60, 90] as const

const MAX_CAUSE_DEPTH = 3
const MAX_SCHEMA_RETRY_COUNT = 10

const NODE_DISCONNECTED_CODES: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
  'ENETUNREACH',
  'EHOSTUNREACH',
  'EAI_AGAIN',
])

const NON_RETRYABLE_CODES: ReadonlySet<string> = new Set([
  'UNAUTHORIZED',
  'FORBIDDEN',
  'NOT_FOUND',
  'BAD_REQUEST',
  'UNSUPPORTED_BY_DEVICE',
  'CONFLICT',
])

const DISCONNECTED_MESSAGE_RE =
  /BROKER_DISCONNECTED|peer .+ disconnected|peer .+ is not connected|peer pool closing|peer session is closed|当前离线或不可达|跨设备连接池未就绪|device .+ is not online/i

const STRICT_IDEMPOTENT_ACTIONS: ReadonlySet<TaskTriggerAction['kind']> = new Set([
  'create_task',
  'stop_task',
  'archive_task',
  'promote_task',
])

const DISCONNECTED_ONLY_ACTIONS: ReadonlySet<TaskTriggerAction['kind']> = new Set([
  'send_to_task',
  'restart_task',
  'apply_copy',
  'wake_mission',
])

export type TriggerActionErrorCategory = 'disconnected' | 'timeout' | 'non_retryable'

export interface ComputeTransientRetryPlanInput {
  trigger: TaskTriggerRecord
  error: unknown
  nowMs: number
  tickIntervalMs: number
  retryDelaysSec?: readonly number[]
}

export type TransientRetryPlan =
  | {
      shouldRetry: true
      category: 'disconnected' | 'timeout'
      nextRetryCount: number
      maxRetries: number
      delaySeconds: number
      nextRetryAtIso: string
    }
  | {
      shouldRetry: false
      category: TriggerActionErrorCategory
      exhaustedAttempts?: number
      boundaryReason?: string
    }

function classifyErrorDepth(
  error: unknown,
  depth: number,
  visited: Set<unknown>,
): TriggerActionErrorCategory {
  if (error === null || error === undefined) return 'non_retryable'
  if (typeof error === 'string') {
    return DISCONNECTED_MESSAGE_RE.test(error) ? 'disconnected' : 'non_retryable'
  }
  if (typeof error !== 'object') return 'non_retryable'
  if (visited.has(error)) return 'non_retryable'
  visited.add(error)

  const record = error as { code?: unknown; message?: unknown; cause?: unknown }
  const code = typeof record.code === 'string' ? record.code : undefined
  if (code !== undefined) {
    if (code === 'BROKER_DISCONNECTED' || NODE_DISCONNECTED_CODES.has(code)) {
      return 'disconnected'
    }
    if (code === 'TIMEOUT') return 'timeout'
    if (NON_RETRYABLE_CODES.has(code)) return 'non_retryable'
  }

  const message = typeof record.message === 'string' ? record.message : undefined
  if (message !== undefined && DISCONNECTED_MESSAGE_RE.test(message)) {
    return 'disconnected'
  }

  if (depth < MAX_CAUSE_DEPTH && record.cause !== undefined) {
    return classifyErrorDepth(record.cause, depth + 1, visited)
  }
  return 'non_retryable'
}

/** Fail-Closed 瞬态错误分类：仅明确命中瞬断或超时白名单才返回可重试分类，支持 error.cause 递归至深度 3。 */
export function classifyTriggerActionError(error: unknown): TriggerActionErrorCategory {
  return classifyErrorDepth(error, 0, new Set())
}

/** 按动作幂等性分级判断是否允许对该错误分类执行自动重试。 */
export function canRetryTriggerAction(
  actionKind: TaskTriggerAction['kind'],
  category: TriggerActionErrorCategory,
): boolean {
  if (category === 'non_retryable') return false
  if (STRICT_IDEMPOTENT_ACTIONS.has(actionKind)) return true
  if (DISCONNECTED_ONLY_ACTIONS.has(actionKind)) return category === 'disconnected'
  return false
}

/** 计算触发器直接动作瞬态故障退避计划，严格校验重试上限、expiresAt 及 timer misfirePolicy 边界。 */
export function computeTransientRetryPlan(
  input: ComputeTransientRetryPlanInput,
): TransientRetryPlan {
  const category = classifyTriggerActionError(input.error)
  if (!canRetryTriggerAction(input.trigger.then.kind, category)) {
    return { shouldRetry: false, category }
  }

  const delays = input.retryDelaysSec ?? DEFAULT_TRANSIENT_RETRY_DELAYS_SECONDS
  const maxRetries = Math.min(delays.length, MAX_SCHEMA_RETRY_COUNT)
  const prevRetryCount = input.trigger.retryCount ?? 0
  const nextRetryCount = prevRetryCount + 1
  if (nextRetryCount > maxRetries) {
    return { shouldRetry: false, category, exhaustedAttempts: prevRetryCount }
  }

  const delaySeconds = Math.max(0, delays[nextRetryCount - 1]!)
  const nextRetryAtMs = input.nowMs + delaySeconds * 1000
  const prevMeta = prevRetryCount > 0 ? { exhaustedAttempts: prevRetryCount } : {}

  if (input.trigger.expiresAt !== undefined) {
    const expiresAtMs = Date.parse(input.trigger.expiresAt)
    if (Number.isFinite(expiresAtMs) && nextRetryAtMs >= expiresAtMs) {
      return {
        shouldRetry: false,
        category,
        ...prevMeta,
        boundaryReason: '剩余有效期不足以继续重试',
      }
    }
  }

  if (input.trigger.when.kind === 'timer') {
    const fireAtMs = Date.parse(input.trigger.when.fireAt)
    if (Number.isFinite(fireAtMs)) {
      if (input.trigger.when.misfirePolicy === 'fire_if_within_grace') {
        const deadlineMs = fireAtMs + input.trigger.when.graceSeconds * 1000
        if (nextRetryAtMs > deadlineMs) {
          return {
            shouldRetry: false,
            category,
            ...prevMeta,
            boundaryReason: `超出定时宽限窗口（graceSeconds=${input.trigger.when.graceSeconds}s）`,
          }
        }
      } else if (input.trigger.when.misfirePolicy === 'skip_and_notify') {
        const windowSec = Math.max(
          input.trigger.when.graceSeconds,
          Math.ceil(input.tickIntervalMs / 1000) * 2,
        )
        const deadlineMs = fireAtMs + windowSec * 1000
        if (nextRetryAtMs > deadlineMs) {
          return {
            shouldRetry: false,
            category,
            ...prevMeta,
            boundaryReason: `超出定时触发窗口（skip_and_notify 窗口 ${windowSec}s）`,
          }
        }
      }
    }
  }

  return {
    shouldRetry: true,
    category: category as 'disconnected' | 'timeout',
    nextRetryCount,
    maxRetries,
    delaySeconds,
    nextRetryAtIso: new Date(nextRetryAtMs).toISOString(),
  }
}

export function formatTransientRetryError(
  plan: Extract<TransientRetryPlan, { shouldRetry: true }>,
  errMsg: string,
): string {
  return `[瞬断重试 ${plan.nextRetryCount}/${plan.maxRetries}，${plan.delaySeconds}s 后重试] ${errMsg}`.slice(
    0,
    1000,
  )
}

export function formatFinalFailureError(
  plan: Extract<TransientRetryPlan, { shouldRetry: false }>,
  errMsg: string,
): string {
  const attempts = plan.exhaustedAttempts ?? 0
  if (plan.boundaryReason !== undefined) {
    return attempts > 0
      ? `瞬态故障重试 ${attempts} 次后仍失败（${plan.boundaryReason}）：${errMsg}`
      : `瞬态故障无法重试（${plan.boundaryReason}）：${errMsg}`
  }
  if (attempts > 0) {
    return `瞬态故障重试 ${attempts} 次后仍失败：${errMsg}`
  }
  return errMsg
}
