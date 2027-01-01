import type { HostAgentStopKind, HostAgentUsage, ModelProtocol } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { applyTokenCalibration, clampTextToTokenBudget, estimateLlmMessageTokens, estimateTokens } from './contextBudget.js'
import { clampTokenCalibrationFactor } from './storeHelpers.js'
import { computeEffectiveTokens } from './loopBudget.js'
import {
  buildSameToolSoftReminder,
  createProgressTrackerState,
  evaluateAndTrackStepProgress,
  extractReadOnlyEntityKey,
  type StepToolCallSummary,
} from './loopProgress.js'
import type { HostTurnOrigin, LlmMessage, LlmToolResultBlock } from './types.js'

export { hashToolOutput, type StepToolCallSummary } from './loopProgress.js'

export {
  computeEffectiveTokens,
  DEFAULT_EVENT_DURATION_SOFT_REMAINING_MS,
  DEFAULT_EVENT_MAX_DURATION_MS,
  DEFAULT_EVENT_MAX_EFFECTIVE_TOKENS,
  DEFAULT_EVENT_MAX_OUTPUT_TOKENS,
  DEFAULT_EVENT_MAX_STEPS,
  DEFAULT_USER_DURATION_SOFT_REMAINING_MS,
  DEFAULT_USER_MAX_DURATION_MS,
  DEFAULT_USER_MAX_EFFECTIVE_TOKENS,
  DEFAULT_USER_MAX_OUTPUT_TOKENS,
  DEFAULT_USER_MAX_STEPS,
  evaluateTurnBudget,
  formatBudgetDuration,
  formatCompactTokens,
  HOST_AGENT_EVENT_MAX_DURATION_MS_ENV,
  HOST_AGENT_EVENT_MAX_EFFECTIVE_TOKENS_ENV,
  HOST_AGENT_EVENT_MAX_OUTPUT_TOKENS_ENV,
  HOST_AGENT_EVENT_MAX_STEPS_ENV,
  HOST_AGENT_MAX_DURATION_MS_ENV,
  HOST_AGENT_MAX_EFFECTIVE_TOKENS_ENV,
  HOST_AGENT_MAX_OUTPUT_TOKENS_ENV,
  HOST_AGENT_MAX_STEPS_ENV,
  HOST_AGENT_USER_MAX_DURATION_MS_ENV,
  HOST_AGENT_USER_MAX_EFFECTIVE_TOKENS_ENV,
  HOST_AGENT_USER_MAX_OUTPUT_TOKENS_ENV,
  HOST_AGENT_USER_MAX_STEPS_ENV,
  MAX_HOST_AGENT_MAX_STEPS,
  MIN_HOST_AGENT_MAX_STEPS,
  resolveHostAgentMaxSteps,
  resolveHostAgentTurnBudget,
  TOKEN_BUDGET_SOFT_RATIO,
  type BudgetExceedKind,
  type HostAgentTurnBudget,
  type TurnBudgetEvaluation,
} from './loopBudget.js'

const MAX_CONSECUTIVE_INTERCEPTS = 2
const MAX_CONSECUTIVE_ALL_ERROR_STEPS = 3
export const MAX_TOOL_OUTPUT_CHARS = 8_000
const MAX_TOOL_CALL_ID_CHARS = 128
const MAX_TOOL_NAME_CHARS = 64

const SAME_TOOL_SOFT_STEPS: Record<HostTurnOrigin, number> = { user: 5, event: 4 }
const SAME_TOOL_BREAK_STEPS: Record<HostTurnOrigin, number> = { user: 8, event: 6 }
const SAME_TOOL_PROGRESS_SOFT_STEPS: Record<HostTurnOrigin, number> = { user: 10, event: 8 }
const SAME_TOOL_PROGRESS_BREAK_STEPS: Record<HostTurnOrigin, number> = { user: 16, event: 12 }
const ENTITY_CHARS_SOFT_LIMIT: Record<HostTurnOrigin, number> = { user: 80_000, event: 45_000 }
const ENTITY_CHARS_HARD_LIMIT: Record<HostTurnOrigin, number> = { user: 160_000, event: 90_000 }
const EMPTY_RESULT_SOFT_STEPS: Record<HostTurnOrigin, number> = { user: 3, event: 2 }
const EMPTY_RESULT_BREAK_STEPS: Record<HostTurnOrigin, number> = { user: 5, event: 4 }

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

function totalWorkingTokens(fixedTokens: number, messages: readonly LlmMessage[], calFactor?: number): number {
  let total = fixedTokens
  for (const msg of messages) total += applyTokenCalibration(estimateLlmMessageTokens(msg), calFactor)
  return total
}

function unscaleBudgetForRawTruncation(calibratedAvail: number, factor?: number): number {
  const clamped = factor !== undefined && Number.isFinite(factor) ? clampTokenCalibrationFactor(factor) : 1
  return clamped > 1 ? Math.max(128, Math.floor(calibratedAvail / clamped)) : calibratedAvail
}

function truncateToolResultBlocksToBudget(
  results: readonly LlmToolResultBlock[],
  availTokens: number,
): { results: LlmToolResultBlock[]; changed: boolean } {
  const perBlockTokens = Math.max(64, Math.floor(availTokens / Math.max(1, results.length)) - 24)
  const suffix = '\n…[工具输出因单轮预算上限已截断]'
  const contentBudget = Math.max(32, perBlockTokens - estimateTokens(suffix))
  let changed = false
  const next = results.map(block => {
    if (estimateTokens(block.content) <= perBlockTokens) return block
    changed = true
    return { ...block, content: `${clampTextToTokenBudget(block.content, contentBudget)}${suffix}` }
  })
  return { results: next, changed }
}

/**
 * 多步循环单轮预算保护：
 * 在追加工具结果或插话后若总 Token 超过 hardBudgetTokens：
 * 1) 优先截断尚未入缓的当前步最新 tool_result（保住前序步骤 Prompt Cache）；
 * 2) 仍超限时压缩同轮更早步骤的大体积 tool_result（不破坏 tool_use/tool_result 成对关系）；
 * 3) 仍超限时裁剪队首更早的跨轮历史消息对（保留本轮用户输入与本轮步骤）；
 * 4) 所有本轮步骤截断/压缩同步写入 `newMessages`，保持轮内发送与落盘 `wire-journal.jsonl` 字节一致。
 */
export function enforceLoopStepBudget(
  workingMessages: LlmMessage[],
  fixedTokens: number,
  hardBudgetTokens: number,
  protectedTailIdx: number,
  newMessages?: LlmMessage[],
  tokenCalibrationFactor?: number,
): number {
  let tailIdx = protectedTailIdx
  if (totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) <= hardBudgetTokens) {
    return tailIdx
  }

  const replaceAt = (idx: number, nextMsg: LlmMessage): void => {
    workingMessages[idx] = nextMsg
    if (newMessages !== undefined) {
      const newIdx = idx - (workingMessages.length - newMessages.length)
      if (newIdx >= 0 && newIdx < newMessages.length) {
        newMessages[newIdx] = nextMsg
      }
    }
  }

  let lastAssistantIdx = -1
  for (let i = workingMessages.length - 1; i > tailIdx; i -= 1) {
    if (workingMessages[i]!.role === 'assistant') {
      lastAssistantIdx = i
      break
    }
  }
  let uncachedToolIdx = -1
  for (let i = workingMessages.length - 1; i > Math.max(tailIdx, lastAssistantIdx); i -= 1) {
    if (workingMessages[i]!.role === 'user_tool_results') {
      uncachedToolIdx = i
      break
    }
  }

  if (uncachedToolIdx >= 0) {
    const latest = workingMessages[uncachedToolIdx]!
    if (latest.role === 'user_tool_results' && latest.results.length > 0) {
      const otherTokens = totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) - applyTokenCalibration(estimateLlmMessageTokens(latest), tokenCalibrationFactor)
      const truncated = truncateToolResultBlocksToBudget(latest.results, unscaleBudgetForRawTruncation(Math.max(256, hardBudgetTokens - otherTokens), tokenCalibrationFactor))
      if (truncated.changed) {
        replaceAt(uncachedToolIdx, { role: 'user_tool_results', results: truncated.results })
        if (totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) <= hardBudgetTokens) return tailIdx
      }
    }
  }

  const earlyEnd = uncachedToolIdx >= 0 ? uncachedToolIdx : workingMessages.length
  for (let i = tailIdx + 1; i < earlyEnd; i += 1) {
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
      replaceAt(i, { role: 'user_tool_results', results: compacted })
      if (totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) <= hardBudgetTokens) {
        return tailIdx
      }
    }
  }

  while (tailIdx > 0 && totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) > hardBudgetTokens) {
    workingMessages.shift()
    tailIdx -= 1
    while (tailIdx > 0 && workingMessages[0]?.role !== 'user') {
      workingMessages.shift()
      tailIdx -= 1
    }
  }

  if (totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) <= hardBudgetTokens) {
    return tailIdx
  }

  for (let i = workingMessages.length - 1; i > tailIdx; i -= 1) {
    const msg = workingMessages[i]!
    if (msg.role === 'user_tool_results' && msg.results.length > 0) {
      const otherTokens = totalWorkingTokens(fixedTokens, workingMessages, tokenCalibrationFactor) - applyTokenCalibration(estimateLlmMessageTokens(msg), tokenCalibrationFactor)
      const truncated = truncateToolResultBlocksToBudget(msg.results, unscaleBudgetForRawTruncation(Math.max(128, hardBudgetTokens - otherTokens), tokenCalibrationFactor))
      if (truncated.changed) replaceAt(i, { role: 'user_tool_results', results: truncated.results })
      break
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

const EMPTY_TEXT_HINT_RE =
  /^(?:\(无结果\)|（无结果）|无结果|未找到[^\n]{0,40}|无匹配[^\n]{0,40}|暂无[^\n]{0,40}|没有找到[^\n]{0,40}|no\s+(?:results?|matches?|items?)\s*(?:found)?\.?)$/i

/** 保守判定工具输出是否为空结果（避免误杀正常内容）。 */
export function isEmptyToolOutput(text: string): boolean {
  const trimmed = text.trim()
  if (trimmed.length === 0) return true
  if (trimmed === '[]' || trimmed === '{}' || trimmed === 'null' || trimmed === '""') return true
  if (trimmed.length <= 80 && EMPTY_TEXT_HINT_RE.test(trimmed)) return true
  if (trimmed.length <= 240 && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (Array.isArray(parsed)) return parsed.length === 0
      if (parsed !== null && typeof parsed === 'object') {
        const entries = Object.entries(parsed as Record<string, unknown>)
        if (entries.length === 0) return true
        let hasEmptyCollection = false
        for (const [, val] of entries) {
          if (Array.isArray(val)) {
            if (val.length > 0) return false
            hasEmptyCollection = true
          } else if (typeof val === 'string') {
            if (val.trim().length > 0) return false
          } else if (typeof val === 'number') {
            if (val !== 0) return false
          } else if (typeof val === 'boolean') {
            continue
          } else if (val !== null) {
            return false
          }
        }
        return hasEmptyCollection
      }
    } catch {
      return false
    }
  }
  return false
}

export interface RepeatCheckResult {
  intercepted: boolean
  message?: string
}

export type LoopBreakReason =
  | 'repeated_tool_call'
  | 'consecutive_tool_errors'
  | 'same_tool_stall'
  | 'consecutive_empty_results'

export interface LoopGuardStepOutcome {
  breakReason: LoopBreakReason | null
  breakDetail?: string
  softReminders: string[]
}

/**
 * 单轮多步工具调用防死循环与停滞守卫：
 * 1) 同参重复检测：连续第 2 次或本轮第 3 次及以上调用同一 (name, canonicalJson(input)) 时拦截提醒，连续拦截 >= 2 次熔断；
 * 2) 连续全报错熔断：连续 3 步全部工具均报错时熔断；
 * 3) 换参高频同工具停滞检测：连续多步仅调用同一工具（user 5 步软提醒 / 8 步熔断；event 4 步软提醒 / 6 步熔断）；
 * 4) 连续空结果停滞检测：连续多步全部工具返回空结果（user 3 步软提醒 / 5 步熔断；event 2 步软提醒 / 4 步熔断）。
 */
export class HostLoopGuard {
  private readonly origin: HostTurnOrigin
  private readonly totalCounts = new Map<string, number>()
  private prevStepFingerprints = new Set<string>()
  private consecutiveIntercepts = 0
  private consecutiveAllErrorSteps = 0
  private consecutiveSameToolName: string | undefined
  private consecutiveSameToolSteps = 0
  private consecutiveSameToolNoProgressSteps = 0
  private consecutiveEmptyResultSteps = 0
  private totalProgressSteps = 0
  private readonly progressState = createProgressTrackerState()
  private readonly entityCharsRead = new Map<string, number>()
  private readonly entityCharsSoftReminded = new Set<string>()

  constructor(origin: HostTurnOrigin = 'user') {
    this.origin = origin
  }

  getProgressSteps(): number {
    return this.totalProgressSteps
  }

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
    stepToolNames?: ReadonlySet<string>
    stepCalls?: readonly StepToolCallSummary[]
    allErrored: boolean
    anyIntercepted: boolean
    allEmptyResults?: boolean
  }): LoopGuardStepOutcome {
    this.prevStepFingerprints = new Set(params.stepFingerprints)
    if (this.consecutiveIntercepts >= MAX_CONSECUTIVE_INTERCEPTS) {
      return {
        breakReason: 'repeated_tool_call',
        breakDetail: '检测到连续重复工具调用，已提前停止循环',
        softReminders: [],
      }
    }
    if (params.allErrored && !params.anyIntercepted) {
      this.consecutiveAllErrorSteps += 1
      if (this.consecutiveAllErrorSteps >= MAX_CONSECUTIVE_ALL_ERROR_STEPS) {
        return {
          breakReason: 'consecutive_tool_errors',
          breakDetail: `连续 ${this.consecutiveAllErrorSteps} 步工具调用全部报错，已提前停止循环`,
          softReminders: [],
        }
      }
    } else if (!params.allErrored) {
      this.consecutiveAllErrorSteps = 0
    }

    const softReminders: string[] = []
    const isProgressStep = evaluateAndTrackStepProgress(
      this.progressState,
      params.stepCalls,
      params.anyIntercepted,
      params.allErrored,
    )
    if (isProgressStep) this.totalProgressSteps += 1

    // 单实体累计读取字符数护栏（防止超长垃圾输出烧光上下文）
    if (params.stepCalls !== undefined) {
      const charSoft = ENTITY_CHARS_SOFT_LIMIT[this.origin]
      const charHard = ENTITY_CHARS_HARD_LIMIT[this.origin]
      for (const call of params.stepCalls) {
        if (!call.isPureReadOnly || call.isError || call.isEmpty) continue
        const entityKey = extractReadOnlyEntityKey(call.toolName, call.input)
        if (entityKey === undefined) continue
        const scopedKey = `${call.toolName}::${entityKey}`
        const nextTotal = (this.entityCharsRead.get(scopedKey) ?? 0) + call.outputChars
        this.entityCharsRead.set(scopedKey, nextTotal)
        if (nextTotal >= charHard) {
          const detail = `单实体 "${call.toolName}"(${entityKey}) 累计读取已达 ${nextTotal} 字符上限，已触发收敛收尾`
          return {
            breakReason: 'same_tool_stall',
            breakDetail: detail,
            softReminders: [
              `[系统提醒：${detail}。请直接基于已获取的全部信息汇总答复，不要再继续调用工具。]`,
            ],
          }
        }
        if (nextTotal >= charSoft && !this.entityCharsSoftReminded.has(scopedKey)) {
          this.entityCharsSoftReminded.add(scopedKey)
          softReminders.push(
            `[系统提醒：已从 "${call.toolName}"(${entityKey}) 累计读取约 ${nextTotal} 字符（上限 ${charHard} 字符），请评估是否已获取关键结论并尽快汇总答复，避免继续无界拉取超长正文。]`,
          )
        }
      }
    }

    // 换参高频同工具停滞检测（Progress-Aware：有效只读进展步走独立上限，无进展/盲搜/写工具维持原严格上限）
    const names = params.stepToolNames
    if (names !== undefined && names.size === 1) {
      const onlyTool = [...names][0]!
      if (onlyTool === this.consecutiveSameToolName) {
        this.consecutiveSameToolSteps += 1
        this.consecutiveSameToolNoProgressSteps = isProgressStep
          ? 0
          : this.consecutiveSameToolNoProgressSteps + 1
      } else {
        this.consecutiveSameToolName = onlyTool
        this.consecutiveSameToolSteps = 1
        this.consecutiveSameToolNoProgressSteps = isProgressStep ? 0 : 1
      }
      const noProgBreak = SAME_TOOL_BREAK_STEPS[this.origin]
      const noProgSoft = SAME_TOOL_SOFT_STEPS[this.origin]
      const progBreak = SAME_TOOL_PROGRESS_BREAK_STEPS[this.origin]
      const progSoft = SAME_TOOL_PROGRESS_SOFT_STEPS[this.origin]
      if (!isProgressStep && this.consecutiveSameToolNoProgressSteps >= noProgBreak) {
        const detail = `连续 ${this.consecutiveSameToolNoProgressSteps} 步仅调用工具 "${onlyTool}" 未收敛，已提前停止`
        return {
          breakReason: 'same_tool_stall',
          breakDetail: detail,
          softReminders: [
            `[系统提醒：${detail}。请直接基于已获取的全部信息汇总答复，不要再继续调用工具。]`,
          ],
        }
      }
      if (this.consecutiveSameToolSteps >= progBreak) {
        const detail = `连续 ${this.consecutiveSameToolSteps} 步仅调用工具 "${onlyTool}" 已达分页/巡检上限，已提前停止`
        return {
          breakReason: 'same_tool_stall',
          breakDetail: detail,
          softReminders: [
            `[系统提醒：${detail}。请直接基于已获取的全部信息汇总答复，不要再继续调用工具。]`,
          ],
        }
      }
      if (!isProgressStep && this.consecutiveSameToolNoProgressSteps === noProgSoft) {
        softReminders.push(
          buildSameToolSoftReminder(onlyTool, this.consecutiveSameToolNoProgressSteps, noProgBreak),
        )
      } else if (isProgressStep && this.consecutiveSameToolSteps === progSoft) {
        softReminders.push(
          buildSameToolSoftReminder(onlyTool, this.consecutiveSameToolSteps, progBreak),
        )
      }
    } else {
      this.consecutiveSameToolName = undefined
      this.consecutiveSameToolSteps = 0
      this.consecutiveSameToolNoProgressSteps = 0
    }

    // 连续空结果停滞检测
    if (!params.allErrored && !params.anyIntercepted && params.allEmptyResults === true) {
      this.consecutiveEmptyResultSteps += 1
      const emptyBreak = EMPTY_RESULT_BREAK_STEPS[this.origin]
      const emptySoft = EMPTY_RESULT_SOFT_STEPS[this.origin]
      if (this.consecutiveEmptyResultSteps >= emptyBreak) {
        return {
          breakReason: 'consecutive_empty_results',
          breakDetail: `连续 ${this.consecutiveEmptyResultSteps} 步工具查询均返回空结果，已提前停止`,
          softReminders: [],
        }
      }
      if (this.consecutiveEmptyResultSteps === emptySoft) {
        softReminders.push(
          `[系统提醒：已连续 ${this.consecutiveEmptyResultSteps} 步工具查询返回空结果（累计 ${emptyBreak} 步将自动熔断），请更换检索策略或直接向用户说明当前未检索到相关内容。]`,
        )
      }
    } else {
      this.consecutiveEmptyResultSteps = 0
    }

    return { breakReason: null, softReminders }
  }
}

/** 在 steps === maxSteps - 2 时，向末条 tool_result 尾部附加轻量前瞻收敛提醒。 */
export function appendSoftLimitReminder(
  blocks: LlmToolResultBlock[],
  steps: number,
  maxSteps: number,
): void {
  if (maxSteps < 3 || steps !== maxSteps - 2 || blocks.length === 0) return
  const remaining = maxSteps - steps
  appendRemindersToLastResult(blocks, [
    `[系统提醒：本轮已执行 ${steps}/${maxSteps} 轮工具调用，剩余 ${remaining} 轮工具调用额度（用完后将直接进入最终总结，不可再调用工具），请尽快收敛查询并在额度内完成操作后直接汇总答复用户。]`,
  ])
}

/** 向末条 tool_result 尾部追加一条或多条系统软提醒。 */
export function appendRemindersToLastResult(
  blocks: LlmToolResultBlock[],
  reminders: readonly string[],
): void {
  if (blocks.length === 0 || reminders.length === 0) return
  const last = blocks[blocks.length - 1]!
  blocks[blocks.length - 1] = {
    ...last,
    content: `${last.content}\n\n${reminders.join('\n')}`,
  }
}

export function buildForcedSummaryPrompt(
  reason: 'max_steps' | 'budget_exceeded' | 'loop_broken',
  detail?: string,
): string {
  const detailNote = detail !== undefined && detail.trim().length > 0 ? `（${detail.trim()}）` : ''
  if (reason === 'loop_broken') {
    return `【系统收尾指令】检测到重复工具调用、停滞空转或连续工具报错${detailNote}，本轮工具调用已提前终止且当前步骤已禁用工具。请基于已获取的全部信息，直接向用户输出清晰的阶段性结论、遇到的限制与下一步建议。`
  }
  if (reason === 'budget_exceeded') {
    return `【系统收尾指令】本轮已达到运行预算上限${detailNote}，当前步骤已禁用工具。请消费上述最新工具输出并基于已获取的全部信息，直接为用户输出清晰、完整的阶段性总结与下一步建议（如有未完成项请明确说明）。`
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
    case 'budget_exceeded':
      return '（已达本轮耗时或有效 Token 预算上限，但模型未能生成总结回复，请点击「继续」或缩小范围重试）'
    case 'loop_broken':
      return '（检测到重复调用、停滞空转或连续工具报错已提前停止，模型未能生成总结，请查看上方工具记录后继续）'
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
    stopDetail?: string
    steps: number
    maxSteps: number
    toolCallsCount: number
    lastStopReason: string
    usage: HostAgentUsage
    breakReason?: LoopBreakReason
    progressSteps?: number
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
    ...(params.stopDetail !== undefined ? { stopDetail: params.stopDetail } : {}),
    steps: params.steps,
    maxSteps: params.maxSteps,
    toolCallsCount: params.toolCallsCount,
    lastStopReason: params.lastStopReason,
    inputTokens: params.usage.inputTokens,
    outputTokens: params.usage.outputTokens,
    effectiveTokens: computeEffectiveTokens(params.usage, params.protocol),
    ...(params.usage.durationMs !== undefined ? { durationMs: params.usage.durationMs } : {}),
    ...(params.usage.lastInputTokens !== undefined
      ? { lastInputTokens: params.usage.lastInputTokens }
      : {}),
    ...(params.breakReason !== undefined ? { breakReason: params.breakReason } : {}),
    ...(params.progressSteps !== undefined ? { progressSteps: params.progressSteps } : {}),
    hasTailText: params.hasTailText,
  })
}
