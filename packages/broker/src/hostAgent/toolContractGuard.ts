import type { Logger } from '../log.js'
import type { HostTurnOrigin, LlmStreamResponse } from './types.js'

export interface HostLlmErrorOptions {
  status?: number
  retryable?: boolean
  code?: string
}

export class HostLlmError extends Error {
  readonly status?: number
  readonly retryable?: boolean
  readonly code?: string

  constructor(message: string, statusOrOptions?: number | HostLlmErrorOptions) {
    super(message)
    this.name = 'HostLlmError'
    if (typeof statusOrOptions === 'number') {
      this.status = statusOrOptions
    } else if (statusOrOptions !== undefined) {
      if (statusOrOptions.status !== undefined) this.status = statusOrOptions.status
      if (statusOrOptions.retryable !== undefined) this.retryable = statusOrOptions.retryable
      if (statusOrOptions.code !== undefined) this.code = statusOrOptions.code
    }
  }
}

export interface ToolContractDiagnostic {
  providerId: string
  model: string
  protocol: string
  origin: HostTurnOrigin | 'unknown'
  sentToolsCount: number
  returnedToolCallsCount: number
  cacheReadTokens: number
  stopReason: LlmStreamResponse['stopReason']
  step?: number
  reason?: string
  matchedPattern?: string
}

/** 序列化结构化工具契约诊断信息，便于在 broker 日志中精准检索与聚合。 */
export function formatToolContractDiagnostic(diag: ToolContractDiagnostic): string {
  const payload: Record<string, unknown> = {
    providerId: diag.providerId,
    model: diag.model,
    protocol: diag.protocol,
    origin: diag.origin,
    sentToolsCount: diag.sentToolsCount,
    returnedToolCallsCount: diag.returnedToolCallsCount,
    cacheReadTokens: diag.cacheReadTokens,
    stopReason: diag.stopReason,
  }
  if (diag.step !== undefined) payload.step = diag.step
  if (diag.reason !== undefined) payload.reason = diag.reason
  if (diag.matchedPattern !== undefined) payload.matchedPattern = diag.matchedPattern
  return `hostAgent tool-contract diagnostic ${JSON.stringify(payload)}`
}

/** 记录异常或疑似工具丢失的结构化诊断告警。 */
export function logToolContractAnomaly(
  logger: Logger | undefined,
  diag: ToolContractDiagnostic,
): void {
  if (logger === undefined) return
  logger.warn(formatToolContractDiagnostic(diag))
}

/**
 * 后台事件轮次出现 `sentToolsCount > 0 && origin === 'event' && toolCalls === 0 && cacheReadTokens === 0`
 * 时输出告警，帮助第一时间定位上游网关路由切换、会话重建或桥接抖动。
 */
export function logSuspiciousZeroToolEventTurn(
  logger: Logger | undefined,
  diag: ToolContractDiagnostic,
): boolean {
  if (
    diag.sentToolsCount <= 0 ||
    diag.origin !== 'event' ||
    diag.returnedToolCallsCount !== 0 ||
    diag.cacheReadTokens !== 0
  ) {
    return false
  }
  logToolContractAnomaly(logger, {
    ...diag,
    reason: diag.reason ?? 'event_turn_zero_tools_cold_cache',
  })
  return true
}

export interface MissingToolsDegradationInput {
  sentToolsCount: number
  step: number
  returnedToolCallsCount: number
  text: string
  reasoning?: string
  origin?: HostTurnOrigin
  sentToolNames?: readonly string[]
}

export interface MissingToolsDegradationMatch {
  pattern: string
  source: 'text' | 'reasoning'
  matchedText: string
}

/** Starhive 核心控制面工具名：用于识别模型自述缺少具体控制面接口的场景。 */
const CORE_CONTROL_TOOL_NAMES: readonly string[] = [
  'get_task_detail',
  'set_task_confirmation_state',
  'archive_task',
  'list_tasks',
  'create_task',
  'create_device_task',
  'send_to_task',
  'stop_task',
  'reopen_task',
  'resume_task_delivery',
  'merge_task_local',
  'list_pending_decisions',
  'answer_task_decision',
  'list_proposals',
  'get_proposal',
  'approve_proposal',
  'reject_proposal',
  'list_devices',
  'delegate_to_remote_host',
  'list_projects',
  'memory_list',
  'memory_read',
  'memory_note',
  'upsert_task_trigger',
  'list_task_triggers',
]

/** 讨论/排查工具缺失 Bug、编写修复方案或单元测试时的元语境词（用于防止正常技术讨论误触发）。 */
const META_DISCUSSION_PATTERN =
  /(?:修复方案|排查[^\n]{0,16}(?:bug|问题|丢失|故障)|单测|单元测试|测试用例|正负样例|测试样例|报错样例|哨兵|检测器|误触发|误杀|代码评审|架构设计|实现思路|触发条件|正则|模式匹配|fallback\s*后|退避重试|upstream_missing_tools|detectMissingControlToolsDegradation|unit\s+test|test\s+case|bug\s*fix|fix\s+plan|sentinel|detector|false\s+positive|regex|pattern\s+match|PR\s+review|implementation\s+plan)/i

/** 引号内引用示例（模型在解释/举例而非自述当前会话受阻）。 */
const QUOTED_EXAMPLE_PATTERN =
  /(?:自述|回复|输出|提示|报错|例如|比如|样例|示例|类似|覆盖|匹配|包含)[^\n]{0,16}[「“‘"']/i

const ZH_SELF_MISSING_CONTROL_TOOLS_PATTERN =
  /(?:当前(?:会话|环境|上下文|对话)|本(?:会话|环境|轮|次对话)|目前(?:会话|环境|上下文)|我(?:当前|目前)?(?:所在)?(?:会话|环境)?)[^\n。！？!?]{0,20}(?:未|没有|没|缺少|缺失|不具备|找不到|看不到|无可用|无法访问)[^\n。！？!?]{0,12}(?:挂载|提供|声明|暴露|注入|配置|加载)?[^\n。！？!?]{0,18}(?:Starhive\s*)?(?:控制面工具|控制面接口|工具声明|Starhive\s*工具)/i

const ZH_SELF_MISSING_ANY_TOOLS_BLOCKED_PATTERN =
  /(?:当前(?:会话|环境|上下文)|本(?:会话|环境)|目前(?:会话|环境))[^\n。！？!?]{0,16}(?:未|没有|没|缺少|缺失)[^\n。！？!?]{0,10}(?:挂载|提供|声明|可用)[^\n。！？!?]{0,12}(?:任何)?(?:可用)?工具[^\n。！？!?]{0,40}(?:无法|不能|受阻|没法|没办法)/i

const EN_TOOLS_MISSING_ENV_PATTERN =
  /(?:(?:starhive\s+)?(?:control[\s-]?plane\s+)?tools?|tool\s+declarations?|function\s+declarations?)\s+(?:are|is|appear\s+to\s+be|seem\s+to\s+be)\s+(?:missing|absent|unavailable|not\s+mounted|not\s+declared|not\s+provided)\s+(?:from|in)\s+(?:the\s+)?(?:current|this)\s+(?:environment|session|context|conversation)(?:\s+declarations?)?/i

const EN_CONTROL_TOOLS_MISSING_PATTERN =
  /(?:starhive\s+)?control[\s-]?plane\s+tools?\s+(?:are|is)\s+(?:missing|unavailable|not\s+mounted|not\s+declared|not\s+available|absent)/i

const EN_NO_TOOLS_IN_SESSION_PATTERN =
  /(?:no|without)\s+(?:starhive\s+)?(?:control[\s-]?plane\s+)?tools?\s+(?:are\s+)?(?:mounted|available|declared|provided)\s+in\s+(?:the\s+)?(?:current|this)\s+(?:environment|session)/i

const EN_CANNOT_ACCESS_CONTROL_TOOLS_PATTERN =
  /(?:do\s+not|don't|cannot|can't)\s+(?:have\s+access\s+to|see|find|call|invoke)\s+(?:the\s+)?(?:starhive\s+)?control[\s-]?plane\s+tools?/i

const ZH_MISSING_VERB_PATTERN =
  /(?:缺少|缺失|未挂载|没有挂载|没挂载|未提供|没有提供|未声明|没有声明|无可用|不可用)/
const ZH_CURRENT_BLOCKED_CONTEXT_PATTERN =
  /(?:当前(?:会话|环境|上下文|对话)|本(?:会话|环境)|目前(?:会话|环境)|无法(?:执行|查看|查询|调用|操作|处理|获取|更新|归档)|不能(?:执行|查看|查询|调用|操作|处理)|受阻)/

function stripFencedCodeBlocks(raw: string): string {
  return raw.replace(/```[\s\S]*?```/g, ' ')
}

function isQuotedAt(text: string, matchStart: number, matchEnd: number): boolean {
  const before = text.slice(Math.max(0, matchStart - 24), matchStart)
  const after = text.slice(matchEnd, Math.min(text.length, matchEnd + 8))
  const openIdx = Math.max(
    before.lastIndexOf('「'),
    before.lastIndexOf('“'),
    before.lastIndexOf('‘'),
    before.lastIndexOf('"'),
    before.lastIndexOf("'"),
    before.lastIndexOf('`'),
  )
  if (openIdx < 0) return false
  const openChar = before[openIdx]!
  const closeChar =
    openChar === '「'
      ? '」'
      : openChar === '“'
        ? '”'
        : openChar === '‘'
          ? '’'
          : openChar
  const betweenOpenAndMatch = before.slice(openIdx + 1)
  if (betweenOpenAndMatch.includes(closeChar)) return false
  return after.includes(closeChar)
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

function matchCandidateText(
  raw: string,
  source: 'text' | 'reasoning',
  toolNames: readonly string[],
): MissingToolsDegradationMatch | null {
  const cleaned = stripFencedCodeBlocks(raw).trim()
  if (cleaned.length === 0) return null
  if (META_DISCUSSION_PATTERN.test(cleaned)) return null

  const staticRules: ReadonlyArray<{ name: string; regex: RegExp }> = [
    { name: 'zh_self_missing_control_tools', regex: ZH_SELF_MISSING_CONTROL_TOOLS_PATTERN },
    { name: 'zh_self_missing_any_tools_blocked', regex: ZH_SELF_MISSING_ANY_TOOLS_BLOCKED_PATTERN },
    { name: 'en_tools_missing_env', regex: EN_TOOLS_MISSING_ENV_PATTERN },
    { name: 'en_control_tools_missing', regex: EN_CONTROL_TOOLS_MISSING_PATTERN },
    { name: 'en_no_tools_in_session', regex: EN_NO_TOOLS_IN_SESSION_PATTERN },
    { name: 'en_cannot_access_control_tools', regex: EN_CANNOT_ACCESS_CONTROL_TOOLS_PATTERN },
  ]

  for (const rule of staticRules) {
    const match = rule.regex.exec(cleaned)
    if (match === null) continue
    const start = match.index
    const end = start + match[0].length
    if (isQuotedAt(cleaned, start, end)) continue
    const prefix = cleaned.slice(Math.max(0, start - 32), start)
    if (QUOTED_EXAMPLE_PATTERN.test(prefix)) continue
    return { pattern: rule.name, source, matchedText: match[0] }
  }

  // 规则 B：明确自述缺少具体核心控制面工具名，且存在当前会话/受阻语境
  if (toolNames.length > 0 && ZH_CURRENT_BLOCKED_CONTEXT_PATTERN.test(cleaned)) {
    const escapedNames = toolNames.map(escapeRegExp).join('|')
    const missingNamedToolRegex = new RegExp(
      `${ZH_MISSING_VERB_PATTERN.source}[^\\n。！？!?]{0,24}(?:\\\`|\\b)(?:${escapedNames})(?:\\\`|\\b)`,
      'i',
    )
    const match = missingNamedToolRegex.exec(cleaned)
    if (match !== null) {
      const start = match.index
      const end = start + match[0].length
      const prefix = cleaned.slice(Math.max(0, start - 32), start)
      if (!isQuotedAt(cleaned, start, end) && !QUOTED_EXAMPLE_PATTERN.test(prefix)) {
        return {
          pattern: 'zh_missing_named_control_tool',
          source,
          matchedText: match[0],
        }
      }
    }
  }

  return null
}

/**
 * 零工具丢失特征哨兵（纯函数）：
 * 仅在同时满足以下条件时触发，严格避免误判正常纯文本回复或技术讨论：
 * 1. 本轮实际下发了控制面工具（`sentToolsCount > 0`）；
 * 2. 处于本轮首个 LLM 响应步骤（`step === 1`）且模型返回 `0` 个 `toolCalls`；
 * 3. `text` 或 `reasoning` 命中高置信度「当前会话/环境缺失控制面工具」自述特征，且非技术讨论/引用样例。
 */
export function detectMissingControlToolsDegradation(
  input: MissingToolsDegradationInput,
): MissingToolsDegradationMatch | null {
  if (input.sentToolsCount <= 0) return null
  if (input.step !== 1) return null
  if (input.returnedToolCallsCount !== 0) return null

  const toolNames = Array.from(
    new Set([...CORE_CONTROL_TOOL_NAMES, ...(input.sentToolNames ?? [])]),
  )

  const textHit = matchCandidateText(input.text, 'text', toolNames)
  if (textHit !== null) return textHit

  if (input.reasoning !== undefined && input.reasoning.trim().length > 0) {
    const reasoningHit = matchCandidateText(input.reasoning, 'reasoning', toolNames)
    if (reasoningHit !== null) return reasoningHit
  }

  return null
}
