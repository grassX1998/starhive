import type { HostAgentStopKind, HostAgentUsage, ModelProtocol } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { estimateLlmMessageTokens } from './contextPruner.js'
import type { HostTurnOrigin, LlmMessage, LlmToolResultBlock } from './types.js'

const MAX_CONSECUTIVE_INTERCEPTS = 2
const MAX_CONSECUTIVE_ALL_ERROR_STEPS = 3
const MAX_TOOL_OUTPUT_CHARS = 12_000
const MAX_TOOL_CALL_ID_CHARS = 128
const MAX_TOOL_NAME_CHARS = 64

export const DEFAULT_USER_MAX_STEPS = 20
export const DEFAULT_EVENT_MAX_STEPS = 12
export const MIN_HOST_AGENT_MAX_STEPS = 4
export const MAX_HOST_AGENT_MAX_STEPS = 40
export const HOST_AGENT_MAX_STEPS_ENV = 'STARHIVE_HOST_AGENT_MAX_STEPS'

/** 按轮次来源解析默认最大工具步数上限，支持 STARHIVE_HOST_AGENT_MAX_STEPS 环境变量覆盖并 clamp 至 [4, 40]。 */
export function resolveHostAgentMaxSteps(
  origin: HostTurnOrigin,
  env: Readonly<Record<string, string | undefined>> = process.env,
): number {
  const fallback = origin === 'event' ? DEFAULT_EVENT_MAX_STEPS : DEFAULT_USER_MAX_STEPS
  const raw = env[HOST_AGENT_MAX_STEPS_ENV]?.trim()
  if (raw === undefined || raw.length === 0) return fallback
  if (!/^-?\d+$/.test(raw)) return fallback
  const parsed = Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed)) return fallback
  return Math.min(MAX_HOST_AGENT_MAX_STEPS, Math.max(MIN_HOST_AGENT_MAX_STEPS, parsed))
}

export function truncateToolOutput(text: string): string {
  if (text.length <= MAX_TOOL_OUTPUT_CHARS) return text
  const kept = text.slice(0, MAX_TOOL_OUTPUT_CHARS - 80)
  return `${kept}\n…[已截断，总长度 ${text.length} 字符]`
}

export function normalizeCallId(
  raw: string,
  step: number,
  fallbackIdx: number,
  usedCallIds: Set<string>,
): string {
  const trimmed = raw.trim()
  let candidate =
    trimmed.length === 0 ? `call_s${step}_${fallbackIdx}` : trimmed.slice(0, MAX_TOOL_CALL_ID_CHARS)
  if (usedCallIds.has(candidate)) {
    const suffix = `_s${step}_${fallbackIdx}`
    candidate = `${candidate.slice(0, MAX_TOOL_CALL_ID_CHARS - suffix.length)}${suffix}`
  }
  usedCallIds.add(candidate)
  return candidate
}

export function normalizeToolName(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return 'unknown'
  return trimmed.slice(0, MAX_TOOL_NAME_CHARS)
}

function totalWorkingTokens(fixedTokens: number, messages: readonly LlmMessage[]): number {
  let total = fixedTokens
  for (const msg of messages) {
    total += estimateLlmMessageTokens(msg)
  }
  return total
}

/**
 * 多步循环单轮预算保护：
 * 在追加工具结果或插话后若总 Token 超过 hardBudgetTokens：
 * 1) 优先压缩同轮更早步骤的大体积 tool_result（不破坏 tool_use/tool_result 成对关系）；
 * 2) 仍超限时裁剪队首更早的历史消息对（保留本轮用户输入与本轮步骤）；
 * 3) 极端情况下裁剪最新一步超大 tool_result，防止单轮多步撑爆上下文窗口。
 */
export function enforceLoopStepBudget(
  workingMessages: LlmMessage[],
  fixedTokens: number,
  hardBudgetTokens: number,
  protectedTailIdx: number,
): number {
  let tailIdx = protectedTailIdx
  if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
    return tailIdx
  }

  const lastIdx = workingMessages.length - 1
  for (let i = tailIdx + 1; i < lastIdx; i += 1) {
    const msg = workingMessages[i]!
    if (msg.role !== 'user_tool_results') continue
    let changed = false
    const compacted = msg.results.map(block => {
      if (block.content.length <= 320) return block
      changed = true
      return {
        ...block,
        content: `${block.content.slice(0, 200)}\n…[同轮早期工具输出已为单轮预算压缩，原长 ${block.content.length} 字符]`,
      }
    })
    if (changed) {
      workingMessages[i] = { role: 'user_tool_results', results: compacted }
      if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
        return tailIdx
      }
    }
  }

  while (tailIdx > 0 && totalWorkingTokens(fixedTokens, workingMessages) > hardBudgetTokens) {
    workingMessages.shift()
    tailIdx -= 1
    while (tailIdx > 0 && workingMessages[0]?.role !== 'user') {
      workingMessages.shift()
      tailIdx -= 1
    }
  }

  if (totalWorkingTokens(fixedTokens, workingMessages) <= hardBudgetTokens) {
    return tailIdx
  }

  const latest = workingMessages[workingMessages.length - 1]
  if (latest?.role === 'user_tool_results' && latest.results.length > 0) {
    const otherTokens = totalWorkingTokens(fixedTokens, workingMessages.slice(0, -1))
    const availForLatest = Math.max(256, hardBudgetTokens - otherTokens)
    const perBlockChars = Math.max(
      120,
      Math.floor(((availForLatest / latest.results.length) - 24) / 0.75),
    )
    workingMessages[workingMessages.length - 1] = {
      role: 'user_tool_results',
      results: latest.results.map(block =>
        block.content.length <= perBlockChars
          ? block
          : {
              ...block,
              content: `${block.content.slice(0, Math.max(80, perBlockChars - 48))}\n…[工具输出因单轮预算上限已截断]`,
            },
      ),
    }
  }
  return tailIdx
}

/** 规范化 JSON 序列化（对象按键名排序），用于同参重复工具调用检测。 */
export function canonicalizeJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value) ?? 'null'
  }
  if (Array.isArray(value)) {
    return `[${value.map(item => canonicalizeJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj).sort()
  const entries: string[] = []
  for (const key of keys) {
    const val = obj[key]
    if (val === undefined) continue
    entries.push(`${JSON.stringify(key)}:${canonicalizeJson(val)}`)
  }
  return `{${entries.join(',')}}`
}

export function toolCallFingerprint(name: string, input: Record<string, unknown>): string {
  return `${name}:${canonicalizeJson(input)}`
}

export interface RepeatCheckResult {
  intercepted: boolean
  message?: string
}

export type LoopBreakReason = 'repeated_tool_call' | 'consecutive_tool_errors'

/**
 * 单轮多步工具调用防死循环守卫：
 * - 同参重复检测：连续第 2 次或本轮第 3 次及以上调用同一 (name, canonicalJson(input)) 时拦截提醒；
 * - 连续拦截 >= 2 次时触发熔断，跳出循环进入无工具收尾步；
 * - 连续 3 步全部工具均报错时触发熔断，跳出循环进入无工具收尾步。
 */
export class HostLoopGuard {
  private readonly totalCounts = new Map<string, number>()
  private prevStepFingerprints = new Set<string>()
  private consecutiveIntercepts = 0
  private consecutiveAllErrorSteps = 0

  checkAndRecord(name: string, input: Record<string, unknown>): RepeatCheckResult {
    const fp = toolCallFingerprint(name, input)
    const prevCount = this.totalCounts.get(fp) ?? 0
    const wasInPrevStep = this.prevStepFingerprints.has(fp)
    this.totalCounts.set(fp, prevCount + 1)

    if (wasInPrevStep || prevCount >= 2) {
      this.consecutiveIntercepts += 1
      return {
        intercepted: true,
        message: `已拦截重复调用：工具 "${name}" 使用相同参数已查询过，请直接复用已有结果或改用其他参数/工具，不要重复查询。`,
      }
    }

    this.consecutiveIntercepts = 0
    return { intercepted: false }
  }

  finishStep(params: {
    stepFingerprints: ReadonlySet<string>
    allErrored: boolean
    anyIntercepted: boolean
  }): LoopBreakReason | null {
    this.prevStepFingerprints = new Set(params.stepFingerprints)
    if (this.consecutiveIntercepts >= MAX_CONSECUTIVE_INTERCEPTS) {
      return 'repeated_tool_call'
    }
    if (params.allErrored && !params.anyIntercepted) {
      this.consecutiveAllErrorSteps += 1
      if (this.consecutiveAllErrorSteps >= MAX_CONSECUTIVE_ALL_ERROR_STEPS) {
        return 'consecutive_tool_errors'
      }
    } else if (!params.allErrored) {
      this.consecutiveAllErrorSteps = 0
    }
    return null
  }
}

/** 在 steps === maxSteps - 2 时，向末条 tool_result 尾部附加轻量前瞻收敛提醒。 */
export function appendSoftLimitReminder(
  blocks: LlmToolResultBlock[],
  steps: number,
  maxSteps: number,
): void {
  if (maxSteps < 3 || steps !== maxSteps - 2 || blocks.length === 0) return
  const last = blocks[blocks.length - 1]!
  const remaining = maxSteps - steps
  blocks[blocks.length - 1] = {
    ...last,
    content: `${last.content}\n\n[系统提醒：本轮已执行 ${steps}/${maxSteps} 轮工具调用，剩余 ${remaining} 轮工具调用额度（用完后将直接进入最终总结，不可再调用工具），请尽快收敛查询并在额度内完成操作后直接汇总答复用户。]`,
  }
}

export function buildForcedSummaryPrompt(reason: 'max_steps' | 'loop_broken'): string {
  if (reason === 'loop_broken') {
    return '【系统收尾指令】检测到重复工具调用或连续工具报错，本轮工具调用已提前终止且当前步骤已禁用工具。请基于已获取的全部信息，直接向用户输出清晰的阶段性结论、遇到的限制与下一步建议。'
  }
  return '【系统收尾指令】本轮已达到最大工具调用步数上限，当前步骤已禁用工具。请消费上述最新工具输出并基于已获取的全部信息，直接为用户输出完整、清晰的总结与结论（如有未完成项请明确说明）。'
}

export function buildMaxTokensContinuationPrompt(): string {
  return '【系统续写指令】你上一条回复因输出长度上限被截断，当前步骤已禁用工具。请紧接上文继续补全剩余内容，不要重复已输出的部分。'
}

/** 累加单步 Token 消耗，同时记录步数与末步单次上下文输入水位。 */
export function accumulateStepUsage(
  total: HostAgentUsage,
  delta: HostAgentUsage,
  protocol: ModelProtocol,
): void {
  total.inputTokens += delta.inputTokens
  total.outputTokens += delta.outputTokens
  if (delta.cacheReadTokens !== undefined) {
    total.cacheReadTokens = (total.cacheReadTokens ?? 0) + delta.cacheReadTokens
  }
  if (delta.cacheWriteTokens !== undefined) {
    total.cacheWriteTokens = (total.cacheWriteTokens ?? 0) + delta.cacheWriteTokens
  }
  total.steps = (total.steps ?? 0) + 1
  const stepInput =
    protocol === 'anthropic-messages'
      ? delta.inputTokens + (delta.cacheReadTokens ?? 0) + (delta.cacheWriteTokens ?? 0)
      : delta.inputTokens
  if (stepInput > 0) {
    total.lastInputTokens = stepInput
  }
}

/** 根据收尾态与中止标记生成准确兜底文案（彻底替代误导性「（已完成）」）。 */
export function resolveTurnFallbackText(stopKind: HostAgentStopKind, aborted: boolean): string {
  if (aborted) return '（已中止）'
  switch (stopKind) {
    case 'max_steps':
      return '（已达本轮最大步数上限，但模型未能生成总结回复，请点击「继续」或缩小范围重试）'
    case 'loop_broken':
      return '（检测到重复调用或连续工具报错已提前停止，模型未能生成总结，请查看上方工具记录后继续）'
    case 'max_tokens':
      return '（回复因输出长度上限被截断且未能补全，请点击「继续」获取剩余内容）'
    case 'empty_fallback':
      return '（模型本轮未返回正文内容，请点击「继续」或重试）'
    case 'normal':
      return '（模型本轮未返回正文内容）'
  }
}

export function logLoopStopDiagnostics(
  logger: Logger | undefined,
  params: {
    hostId: string
    origin: HostTurnOrigin
    providerId: string
    model: string
    protocol: ModelProtocol
    stopKind: HostAgentStopKind
    steps: number
    maxSteps: number
    toolCallsCount: number
    lastStopReason: string
    usage: HostAgentUsage
    breakReason?: LoopBreakReason
    hasTailText: boolean
  },
): void {
  if (logger === undefined || params.stopKind === 'normal') return
  logger.warn('HostAgent 轮次非正常收尾诊断', {
    hostId: params.hostId,
    origin: params.origin,
    providerId: params.providerId,
    model: params.model,
    protocol: params.protocol,
    stopKind: params.stopKind,
    steps: params.steps,
    maxSteps: params.maxSteps,
    toolCallsCount: params.toolCallsCount,
    lastStopReason: params.lastStopReason,
    inputTokens: params.usage.inputTokens,
    outputTokens: params.usage.outputTokens,
    ...(params.usage.lastInputTokens !== undefined
      ? { lastInputTokens: params.usage.lastInputTokens }
      : {}),
    ...(params.breakReason !== undefined ? { breakReason: params.breakReason } : {}),
    hasTailText: params.hasTailText,
  })
}
