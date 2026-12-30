import { randomBytes } from 'node:crypto'

import type { Logger } from '../log.js'
import type {
  HostTurnOrigin,
  LlmResponseMeta,
  LlmStreamRequest,
  LlmStreamResponse,
} from './types.js'

/** Priority 0 协议原生带外哨兵：环境未暴露任何控制面工具时由模型首行输出。 */
export const MISSING_TOOLS_SENTINEL = '[STARHIVE_NO_TOOLS]'

/** 流式前缀缓冲上限（字符数），覆盖可选前导空白 + 19 字符哨兵 + 边界空白。 */
export const SENTINEL_PREFIX_BUFFER_MAX_CHARS = 24

const SENTINEL_FIRST_LINE_PATTERN = /^\s*\[STARHIVE_NO_TOOLS\](?:\s|$)/

export type SentinelStreamPrefixState = 'matched' | 'possible' | 'miss'

export interface HostLlmErrorOptions {
  status?: number
  retryable?: boolean
  code?: string
  diagnostic?: ToolContractDiagnostic
}

export class HostLlmError extends Error {
  readonly status?: number
  readonly retryable?: boolean
  readonly code?: string
  readonly diagnostic?: ToolContractDiagnostic

  constructor(message: string, statusOrOptions?: number | HostLlmErrorOptions) {
    super(message)
    this.name = 'HostLlmError'
    if (typeof statusOrOptions === 'number') {
      this.status = statusOrOptions
    } else if (statusOrOptions !== undefined) {
      if (statusOrOptions.status !== undefined) this.status = statusOrOptions.status
      if (statusOrOptions.retryable !== undefined) this.retryable = statusOrOptions.retryable
      if (statusOrOptions.code !== undefined) this.code = statusOrOptions.code
      if (statusOrOptions.diagnostic !== undefined) this.diagnostic = statusOrOptions.diagnostic
    }
  }
}

export function createClientRequestId(): string {
  return `sh_${randomBytes(6).toString('hex')}`
}

export function isMissingToolsError(error: unknown): error is HostLlmError {
  return error instanceof HostLlmError && error.code === 'upstream_missing_tools'
}

export function responseMetaToDiagnosticFields(
  meta: LlmResponseMeta | undefined,
): Pick<
  ToolContractDiagnostic,
  'clientRequestId' | 'responseModel' | 'responseId' | 'diagnosticHeaders'
> {
  if (meta === undefined) return {}
  return {
    ...(meta.clientRequestId !== undefined ? { clientRequestId: meta.clientRequestId } : {}),
    ...(meta.responseModel !== undefined ? { responseModel: meta.responseModel } : {}),
    ...(meta.responseId !== undefined ? { responseId: meta.responseId } : {}),
    ...(meta.diagnosticHeaders !== undefined ? { diagnosticHeaders: meta.diagnosticHeaders } : {}),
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
  inputTokens?: number
  hadPriorWarmCache?: boolean
  reason?: string
  matchedPattern?: string
  clientRequestId?: string
  responseModel?: string
  responseId?: string
  diagnosticHeaders?: Readonly<Record<string, string>>
  retryAttempt?: number
  omittedToolCacheControl?: boolean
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
  if (diag.inputTokens !== undefined) payload.inputTokens = diag.inputTokens
  if (diag.hadPriorWarmCache !== undefined) payload.hadPriorWarmCache = diag.hadPriorWarmCache
  if (diag.reason !== undefined) payload.reason = diag.reason
  if (diag.matchedPattern !== undefined) payload.matchedPattern = diag.matchedPattern
  if (diag.clientRequestId !== undefined) payload.clientRequestId = diag.clientRequestId
  if (diag.responseModel !== undefined) payload.responseModel = diag.responseModel
  if (diag.responseId !== undefined) payload.responseId = diag.responseId
  if (diag.diagnosticHeaders !== undefined) payload.diagnosticHeaders = diag.diagnosticHeaders
  if (diag.retryAttempt !== undefined) payload.retryAttempt = diag.retryAttempt
  if (diag.omittedToolCacheControl !== undefined) {
    payload.omittedToolCacheControl = diag.omittedToolCacheControl
  }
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

/** 构造并记录 `upstream_missing_tools` 可重试异常（供流式快断与完整兜底复用）。 */
export function reportMissingControlToolsAndThrow(
  logger: Logger | undefined,
  diag: Omit<ToolContractDiagnostic, 'returnedToolCallsCount' | 'reason' | 'matchedPattern'>,
  pattern: string,
): never {
  const fullDiag: ToolContractDiagnostic = {
    ...diag,
    returnedToolCallsCount: 0,
    reason: 'upstream_missing_tools',
    matchedPattern: pattern,
  }
  logToolContractAnomaly(logger, fullDiag)
  throw new HostLlmError(
    `上游网关疑似静默丢弃控制面工具声明（upstream_missing_tools，pattern=${pattern}，provider=${diag.providerId}，model=${diag.model}）`,
    { retryable: true, code: 'upstream_missing_tools', diagnostic: fullDiag },
  )
}

/**
 * 全 `origin`（`user` 与 `event`）零工具冷缓存漂移诊断：
 * 当 `sentToolsCount > 0 && returnedToolCallsCount === 0 && cacheReadTokens === 0` 时输出结构化告警，
 * 辅助第一时间识别上游网关路由切换、会话重建或工具静默丢弃。
 */
export function logSuspiciousZeroToolColdCacheTurn(
  logger: Logger | undefined,
  diag: ToolContractDiagnostic,
): boolean {
  if (
    diag.sentToolsCount <= 0 ||
    (diag.origin !== 'event' && diag.origin !== 'user') ||
    diag.returnedToolCallsCount !== 0 ||
    diag.cacheReadTokens !== 0
  ) {
    return false
  }
  const defaultReason =
    diag.origin === 'event'
      ? 'event_turn_zero_tools_cold_cache'
      : 'user_turn_zero_tools_cold_cache'
  logToolContractAnomaly(logger, {
    ...diag,
    reason: diag.reason ?? defaultReason,
  })
  return true
}

/** 精确判定首行是否命中协议原生 `[STARHIVE_NO_TOOLS]` 哨兵（不受正文其他词汇豁免）。 */
export function matchesMissingToolsSentinel(text: string): boolean {
  return SENTINEL_FIRST_LINE_PATTERN.test(text)
}

/**
 * 流式前缀状态机：判定已缓冲文本是否已确认命中首行哨兵、仍可能命中或已确认不可能命中。
 * 保证缓冲字符数严格受 `maxBufferChars`（默认 24）约束。
 */
export function classifySentinelStreamPrefix(
  prefix: string,
  maxBufferChars = SENTINEL_PREFIX_BUFFER_MAX_CHARS,
): SentinelStreamPrefixState {
  const trimmed = prefix.replace(/^[ \t\r\n]+/, '')
  const leadingWsLen = prefix.length - trimmed.length
  const maxLeadingWs = Math.max(0, maxBufferChars - MISSING_TOOLS_SENTINEL.length)
  if (leadingWsLen > maxLeadingWs) return 'miss'
  if (trimmed.length === 0) return 'possible'
  if (trimmed.length < MISSING_TOOLS_SENTINEL.length) {
    return MISSING_TOOLS_SENTINEL.startsWith(trimmed) ? 'possible' : 'miss'
  }
  if (!trimmed.startsWith(MISSING_TOOLS_SENTINEL)) return 'miss'
  if (trimmed.length === MISSING_TOOLS_SENTINEL.length) return 'possible'
  return /^\s/.test(trimmed[MISSING_TOOLS_SENTINEL.length]!) ? 'matched' : 'miss'
}

export interface MissingToolsStreamGuard {
  /** 透传给流式 LLM 请求的信号（启用时为步内子 AbortController.signal）。 */
  readonly signal: AbortSignal
  /** 包装后的 onTextDelta：启用时缓冲前 ~24 字符直至判定命中或不可能命中。 */
  readonly handleTextDelta: (delta: string) => void
  /** 流正常结束后调用：若缓冲恰好为精确首行哨兵且允许触发，返回 true 且不透出误文；否则无损 flush。 */
  readonly finalizeOnComplete: (allowSentinelMatch?: boolean) => boolean
  /** 是否在流式接收期已确认命中首行哨兵并主动中止了步内子信号。 */
  readonly isSentinelAborted: () => boolean
  /** 释放父信号监听。 */
  readonly dispose: () => void
}

/**
 * 创建单步流式哨兵前缀守卫：
 * - 前缀仍可能匹配 `[STARHIVE_NO_TOOLS]` 时暂缓推送，避免误文闪现给用户；
 * - 一旦确认首行命中，立即通过步内子 `AbortController` 中止本次 SSE 流并进入重试；
 * - 确认不可能匹配或流结束未命中时，无损 flush 缓冲文本保持正常流式体验。
 */
export function createMissingToolsStreamGuard(options: {
  enabled: boolean
  parentSignal: AbortSignal
  onTextDelta?: (delta: string) => void
  maxBufferChars?: number
}): MissingToolsStreamGuard {
  if (!options.enabled) {
    return {
      signal: options.parentSignal,
      handleTextDelta: delta => {
        if (delta.length > 0) options.onTextDelta?.(delta)
      },
      finalizeOnComplete: () => false,
      isSentinelAborted: () => false,
      dispose: () => {},
    }
  }

  const maxBufferChars = options.maxBufferChars ?? SENTINEL_PREFIX_BUFFER_MAX_CHARS
  const childController = new AbortController()
  const onParentAbort = (): void => {
    if (!childController.signal.aborted) {
      childController.abort(options.parentSignal.reason)
    }
  }
  if (options.parentSignal.aborted) {
    onParentAbort()
  } else {
    options.parentSignal.addEventListener('abort', onParentAbort, { once: true })
  }

  let state: 'buffering' | 'passthrough' | 'aborted' = 'buffering'
  let buffer = ''

  const flushBuffer = (): void => {
    if (buffer.length > 0) {
      const pending = buffer
      buffer = ''
      options.onTextDelta?.(pending)
    }
  }

  return {
    signal: childController.signal,
    handleTextDelta: delta => {
      if (delta.length === 0 || state === 'aborted') return
      if (state === 'passthrough') {
        options.onTextDelta?.(delta)
        return
      }
      buffer += delta
      const verdict = classifySentinelStreamPrefix(buffer, maxBufferChars)
      if (verdict === 'matched') {
        state = 'aborted'
        buffer = ''
        if (!childController.signal.aborted) {
          childController.abort(new Error('upstream_missing_tools_sentinel'))
        }
        return
      }
      if (verdict === 'miss') {
        state = 'passthrough'
        flushBuffer()
      }
    },
    finalizeOnComplete: (allowSentinelMatch = true) => {
      if (state === 'aborted') return true
      if (state === 'buffering') {
        if (allowSentinelMatch && matchesMissingToolsSentinel(buffer)) {
          state = 'aborted'
          buffer = ''
          return true
        }
        state = 'passthrough'
        flushBuffer()
      }
      return false
    },
    isSentinelAborted: () => state === 'aborted',
    dispose: () => {
      options.parentSignal.removeEventListener('abort', onParentAbort)
    },
  }
}

export interface MissingToolsDegradationInput {
  sentToolsCount: number
  step: number
  returnedToolCallsCount: number
  text: string
  reasoning?: string
  origin?: HostTurnOrigin
  sentToolNames?: readonly string[]
  cacheReadTokens?: number
  hadPriorWarmCache?: boolean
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
  'pause_task_delivery',
  'resume_task_delivery',
  'merge_task_local',
  'list_pending_decisions',
  'answer_task_decision',
  'list_devices',
  'list_projects',
  'memory_list',
  'memory_read',
  'memory_note',
  'upsert_task_trigger',
  'list_task_triggers',
]

/** 极窄的哨兵自指标识符：仅豁免包含该标识符的单句，绝不全局短路整段正文。 */
const SELF_GUARD_IDENTIFIER_PATTERN =
  /\b(?:upstream_missing_tools|detectMissingControlToolsDegradation|toolContractGuard|STARHIVE_NO_TOOLS|MISSING_TOOLS_SENTINEL)\b/i

/** 槽位 A：缺失 / 不可用谓词或名词（覆盖中英文动词与名词短语形式）。 */
const SLOT_A_MISSING_PATTERN = new RegExp(
  [
    '(?:未|没有|没|并无|毫无)(?:能)?(?:挂载|提供|声明|暴露|注入|配置|加载|绑定|注册|启用|配备)',
    '(?:未|没有|没)(?:找到|看到|发现|检测到|获取到)',
    '(?:缺少|缺失|缺乏|无可用|不可用|未就绪|无法访问|无法调用|无法使用|不能调用|不能使用|不具备|找不到|看不到|为空|被移除|被剥离)',
    '(?:没有|无)(?:任何)?(?:可用)?(?:Starhive\\s*)?(?:控制面|工具|接口|函数)',
    '\\b(?:absent|absence|missing|unavailable|unmounted|undeclared|unexposed|stripped|lacking|lack|lacks|devoid|empty)\\b',
    '\\b(?:not|never)\\s+(?:mounted|available|provided|declared|exposed|present|injected|loaded|bound|registered|accessible|configured)\\b',
    "\\b(?:do\\s+not|don['’]t|does\\s+not|doesn['’]t|cannot|can['’]t|unable\\s+to)\\s+(?:have\\s+access\\s+to|have|access|see|find|call|invoke|use|execute)\\b",
    '\\b(?:no|without|zero)\\s+(?:access\\s+to\\s+)?(?:any\\s+)?(?:available\\s+|mounted\\s+|declared\\s+|exposed\\s+|active\\s+|expected\\s+|required\\s+)?(?:starhive\\s+)?(?:control[\\s-]?plane\\s+|management\\s+)?(?:tools?|tool[\\s-]?sets?|functions?|declarations?|interfaces?)\\b',
  ].join('|'),
  'i',
)

/** 槽位 B（通用客体）：控制面工具 / 管理函数 / 工具集 / 工具声明等能力客体。 */
const SLOT_B_GENERIC_TOOL_OBJECT_PATTERN = new RegExp(
  [
    '(?:Starhive\\s*)?(?:控制面(?:工具|接口|能力|函数|API)|工具(?:声明|列表|集|定义|接口|能力|调用)|Starhive\\s*工具|(?:任何)?可用工具)',
    '(?:未挂载|没有挂载|没挂载|未提供|未声明|未暴露|缺少|缺失|无可用|不可用|没有|无)[^\\r\\n。！？!?，,]{0,8}工具',
    '工具[^\\r\\n。！？!?，,]{0,6}(?:未挂载|未提供|未声明|未暴露|缺失|不可用|为空)',
    '\\b(?:control[\\s-]?plane\\s+(?:tools?|functions?|interfaces?|apis?)|management\\s+(?:functions?|tools?|interfaces?|apis?)|tool[\\s-]?sets?|tool\\s+(?:declarations?|definitions?|schemas?|list|calls?)|function\\s+(?:declarations?|definitions?|schemas?|calls?)|starhive\\s+tools?)\\b',
    '\\b(?:missing|absent|unavailable|unmounted|stripped|no|without|zero|required|expected|available|any|all)\\s+(?:[\\w-]+\\s+){0,2}tools?\\b',
    '\\btools?\\s+(?:are|is|were|appear\\s+to\\s+be|seem\\s+to\\s+be)\\s+(?:[\\w-]+\\s+){0,2}(?:missing|absent|unavailable|unmounted|not\\s+(?:mounted|available|provided|declared|exposed)|stripped|empty)\\b',
  ].join('|'),
  'i',
)

/** 槽位 C：当前会话 / 受阻语境（不含孤立「当前/目前」防误杀）。 */
const SLOT_C_CURRENT_OR_BLOCKED_PATTERN = new RegExp(
  [
    '(?:当前(?:会话|环境|上下文|对话|轮次|窗口)|本(?:会话|环境|轮(?:会话|对话)?|次(?:会话|对话)?)|目前(?:会话|环境|上下文)|我(?:当前|目前|这边|这里)?(?:所在)?(?:会话|环境))',
    '(?:无法|不能)(?:直接)?(?:执行|查看|查询|调用|操作|处理|获取|更新|归档|完成|派发|核实|检查|访问|继续|推进|修改|删除|回复|确认)',
    '(?:没法|没办法|受阻|阻塞|阻碍|无从)',
    '\\b(?:active|current|this|the\\s+present)\\s+(?:environment|session|context|conversation|turn|tool[\\s-]?set|runtime|workspace)\\b',
    '\\b(?:right\\s+now|at\\s+the\\s+moment|in\\s+this\\s+turn)\\b',
    "\\b(?:I\\s+(?:cannot|can['’]t|do\\s+not|don['’]t|am\\s+unable\\s+to|lack)|unable\\s+to|blocked\\s+from|cannot\\s+(?:directly\\s+)?(?:inspect|query|update|archive|execute|call|invoke|manage|access|proceed|complete|perform|check|fetch|verify|dispatch))\\b",
  ].join('|'),
  'i',
)

const ASCII_IDENTIFIER_PATTERN = /^[a-zA-Z_][a-zA-Z0-9_.-]{0,63}$/

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/** 词法作用域隔离：剥离代码块、Markdown 引用行与书名/任务标题/引号容器。 */
function stripLexicalContainers(raw: string): string {
  return raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^[ \t]*>.*$/gm, ' ')
    .replace(/「[^」\r\n]{0,240}」/g, ' ')
    .replace(/『[^』\r\n]{0,240}』/g, ' ')
    .replace(/“[^”\r\n]{0,240}”/g, ' ')
    .replace(/‘[^’\r\n]{0,240}’/g, ' ')
    .replace(/《[^》\r\n]{0,240}》/g, ' ')
    .replace(/"[^"\r\n]{0,240}"/g, ' ')
    .replace(/(?<![A-Za-z0-9])'[^'\r\n]{2,240}'(?![A-Za-z0-9])/g, ' ')
}

/** 剥离多词行内代码引用示例，同时解包单个 ASCII 标识符（如 `` `get_task_detail` ``）保留工具名识别。 */
function normalizeInlineCode(sentence: string): string {
  return sentence.replace(/`([^`\r\n]+)`/g, (_full, inner: string) => {
    const trimmed = inner.trim()
    return ASCII_IDENTIFIER_PATTERN.test(trimmed) ? trimmed : ' '
  })
}

function splitIntoSentences(text: string): string[] {
  return text
    .split(/(?:[\r\n]+|[。！？!?]+|(?<=[A-Za-z0-9\u4e00-\u9fff)\]])\.(?:\s+|$))/)
    .map(s => s.trim())
    .filter(s => s.length > 0)
}

function buildNamedToolAbsenceRegex(toolNames: readonly string[]): RegExp | null {
  if (toolNames.length === 0) return null
  const escaped = toolNames.map(escapeRegExp).join('|')
  return new RegExp(
    [
      `(?:缺少|缺失|未挂载|没有挂载|没挂载|未提供|没有提供|未声明|没有声明|未暴露|无可用|不可用|找不到|看不到|无法调用|不能调用|无法访问)[^\\r\\n。！？!?]{0,28}\\b(?:${escaped})\\b`,
      `\\b(?:${escaped})\\b[^\\r\\n。！？!?，,]{0,12}(?:未挂载|未提供|未声明|未暴露|不可用|缺失|不存在)`,
      `\\b(?:missing|absent|unavailable|unmounted|lack|lacking|no\\s+access\\s+to|cannot\\s+(?:call|invoke|access|find|use|execute)|can['’]t\\s+(?:call|invoke|access|find|use|execute)|don['’]t\\s+have(?:\\s+access\\s+to)?)\\b[^\\r\\n.!?]{0,36}\\b(?:${escaped})\\b`,
      `\\b(?:${escaped})\\b[^\\r\\n.!?,]{0,24}\\b(?:is|are)\\s+(?:[\\w-]+\\s+){0,2}(?:missing|absent|unavailable|unmounted|not\\s+(?:available|mounted|provided|declared|exposed))\\b`,
    ].join('|'),
    'i',
  )
}

function matchCandidateText(
  raw: string,
  source: 'text' | 'reasoning',
  namedToolRegex: RegExp | null,
  coldCacheEndorsed: boolean,
): MissingToolsDegradationMatch | null {
  const stripped = stripLexicalContainers(raw)
  if (stripped.trim().length === 0) return null

  const sentences = splitIntoSentences(stripped)
  for (const rawSentence of sentences) {
    // 局部语境豁免：仅当该句显式提及哨兵自指标识符时跳过本句，不影响其他句子
    if (SELF_GUARD_IDENTIFIER_PATTERN.test(rawSentence)) continue
    const sentence = normalizeInlineCode(rawSentence).trim()
    if (sentence.length === 0) continue

    if (!SLOT_A_MISSING_PATTERN.test(sentence)) continue

    const genericToolHit = SLOT_B_GENERIC_TOOL_OBJECT_PATTERN.test(sentence)
    const namedToolHit = !genericToolHit && namedToolRegex !== null && namedToolRegex.test(sentence)
    if (!genericToolHit && !namedToolHit) continue

    const hasContextSlot = SLOT_C_CURRENT_OR_BLOCKED_PATTERN.test(sentence)
    if (!hasContextSlot && !coldCacheEndorsed) continue

    const pattern = namedToolHit
      ? hasContextSlot
        ? 'slot3_missing_named_tool'
        : 'slot3_missing_named_tool_cold_cache'
      : hasContextSlot
        ? 'slot3_missing_control_tools'
        : 'slot3_missing_control_tools_cold_cache'
    return {
      pattern,
      source,
      matchedText: sentence.slice(0, 200),
    }
  }

  return null
}

/**
 * 零工具丢失特征哨兵（纯函数）：
 * - 前置条件：`sentToolsCount > 0 && returnedToolCallsCount === 0`（已解除 `step === 1` 限制，覆盖全非强制总结步）；
 * - Priority 0：正文首行精确命中 `[STARHIVE_NO_TOOLS]` 立即触发，不受正文其他词豁免；
 * - Priority 1：词法作用域隔离后，按句界检测「槽位 A（缺失/不可用）× 槽位 B（工具能力客体 / sentToolNames）× 槽位 C（当前会话/受阻语境或冷缓存异常背书）」三槽位正交共现。
 */
export function detectMissingControlToolsDegradation(
  input: MissingToolsDegradationInput,
): MissingToolsDegradationMatch | null {
  if (input.sentToolsCount <= 0) return null
  if (input.returnedToolCallsCount !== 0) return null

  if (matchesMissingToolsSentinel(input.text)) {
    return {
      pattern: 'sentinel_first_line',
      source: 'text',
      matchedText: MISSING_TOOLS_SENTINEL,
    }
  }

  const toolNames = Array.from(
    new Set([...CORE_CONTROL_TOOL_NAMES, ...(input.sentToolNames ?? [])]),
  )
  const namedToolRegex = buildNamedToolAbsenceRegex(toolNames)
  const coldCacheEndorsed =
    input.cacheReadTokens === 0 && (input.hadPriorWarmCache === true || input.step >= 2)

  const textHit = matchCandidateText(input.text, 'text', namedToolRegex, coldCacheEndorsed)
  if (textHit !== null) return textHit

  if (input.reasoning !== undefined && input.reasoning.trim().length > 0) {
    const reasoningHit = matchCandidateText(
      input.reasoning,
      'reasoning',
      namedToolRegex,
      coldCacheEndorsed,
    )
    if (reasoningHit !== null) return reasoningHit
  }

  return null
}

/** 错误落盘时计算安全的 wireJournal 助手占位文本，杜绝 `upstream_missing_tools` 残余误文污染上下文。 */
export function resolveErrorWireFallback(error: unknown, partialText: string): string {
  const trimmed = partialText.trim()
  if (trimmed.length === 0) return '（本轮执行异常中断）'
  if (
    error instanceof HostLlmError &&
    error.code === 'upstream_missing_tools' &&
    (matchesMissingToolsSentinel(trimmed) ||
      detectMissingControlToolsDegradation({
        sentToolsCount: 1,
        step: 1,
        returnedToolCallsCount: 0,
        text: trimmed,
      }) !== null)
  ) {
    return '（本轮执行异常中断）'
  }
  return trimmed
}

/** 单步流式调用的完整工具契约守护（Priority 0 前缀缓冲快断 + Priority 1 句级三槽位兜底）。 */
export async function streamWithToolContractGuard<
  TRoute extends { providerId: string; model: string; protocol: string },
>(options: {
  route: TRoute
  request: Omit<LlmStreamRequest, 'signal' | 'onTextDelta'>
  callStream: (route: TRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  parentSignal: AbortSignal
  origin: HostTurnOrigin
  step: number
  checkDegradation: boolean
  sentToolNames: readonly string[]
  hadPriorWarmCache: boolean
  retryAttempt?: number
  onTextDelta?: (delta: string) => void
  logger?: Logger
}): Promise<LlmStreamResponse> {
  let latestMeta: LlmResponseMeta | undefined =
    options.request.clientRequestId !== undefined
      ? { clientRequestId: options.request.clientRequestId }
      : undefined
  const baseDiag = {
    providerId: options.route.providerId,
    model: options.route.model,
    protocol: options.route.protocol,
    origin: options.origin,
    sentToolsCount: options.request.tools.length,
    ...(options.hadPriorWarmCache ? { hadPriorWarmCache: true } : {}),
    ...(options.retryAttempt !== undefined && options.retryAttempt > 0
      ? { retryAttempt: options.retryAttempt }
      : {}),
    ...(options.request.omitToolCacheControl === true ? { omittedToolCacheControl: true } : {}),
    step: options.step,
  }
  const streamGuard = createMissingToolsStreamGuard({
    enabled: options.checkDegradation && options.request.tools.length > 0,
    parentSignal: options.parentSignal,
    ...(options.onTextDelta !== undefined ? { onTextDelta: options.onTextDelta } : {}),
  })
  let res: LlmStreamResponse
  try {
    res = await options.callStream(options.route, {
      ...options.request,
      signal: streamGuard.signal,
      onResponseMeta: meta => {
        latestMeta = { ...latestMeta, ...meta }
        options.request.onResponseMeta?.(latestMeta)
      },
      onTextDelta: streamGuard.handleTextDelta,
    })
  } catch (err) {
    if (streamGuard.isSentinelAborted() && !options.parentSignal.aborted) {
      reportMissingControlToolsAndThrow(
        options.logger,
        {
          ...baseDiag,
          ...responseMetaToDiagnosticFields(latestMeta),
          cacheReadTokens: 0,
          stopReason: 'unknown',
        },
        'sentinel_first_line',
      )
    }
    throw err
  } finally {
    streamGuard.dispose()
  }
  const mergedMeta =
    res.responseMeta !== undefined ? { ...latestMeta, ...res.responseMeta } : latestMeta
  const stepDiag = {
    ...baseDiag,
    ...responseMetaToDiagnosticFields(mergedMeta),
    cacheReadTokens: res.usage.cacheReadTokens ?? 0,
    inputTokens: res.usage.inputTokens,
    stopReason: res.stopReason,
  }
  if (streamGuard.isSentinelAborted() || streamGuard.finalizeOnComplete(res.toolCalls.length === 0)) {
    reportMissingControlToolsAndThrow(options.logger, stepDiag, 'sentinel_first_line')
  }
  if (options.checkDegradation) {
    const degradation = detectMissingControlToolsDegradation({
      sentToolsCount: options.request.tools.length,
      step: options.step,
      returnedToolCallsCount: res.toolCalls.length,
      text: res.text,
      ...(res.reasoning !== undefined ? { reasoning: res.reasoning } : {}),
      origin: options.origin,
      sentToolNames: options.sentToolNames,
      cacheReadTokens: res.usage.cacheReadTokens ?? 0,
      hadPriorWarmCache: options.hadPriorWarmCache,
    })
    if (degradation !== null) {
      reportMissingControlToolsAndThrow(options.logger, stepDiag, degradation.pattern)
    }
  }
  return res
}
