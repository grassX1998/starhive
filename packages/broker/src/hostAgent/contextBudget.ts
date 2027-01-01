import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  clampTokenCalibrationFactor,
  safeSliceChars,
  type CompressionSpan,
} from './storeHelpers.js'
import type { LlmMessage, LlmToolDefinition } from './types.js'

export const IMAGE_TOKENS_ESTIMATE = 1_200
export const DOCUMENT_TOKENS_ESTIMATE = 3_000
/** 校准后的动态控制面软/硬水位封顶（200k+ 窗口封顶 80k / 128k，距 200k 2x 计费崖留 72k 安全垫）。 */
export const MAX_DYNAMIC_HARD_BUDGET_TOKENS = 128_000
export const MAX_DYNAMIC_SOFT_BUDGET_TOKENS = 80_000
/** 环境变量覆盖硬水位的安全封顶（严守 <200k 阶梯计费红线）。 */
export const MAX_ENV_HARD_BUDGET_TOKENS = 180_000
export const HOST_AGENT_SOFT_BUDGET_TOKENS_ENV = 'STARHIVE_HOST_AGENT_SOFT_BUDGET_TOKENS'
export const HOST_AGENT_HARD_BUDGET_TOKENS_ENV = 'STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS'
const MIN_DYNAMIC_HARD_BUDGET_TOKENS = 2_000
const MIN_DYNAMIC_SOFT_BUDGET_TOKENS = 1_200
const MAX_OUTPUT_RESERVE_TOKENS = 8_192
/** 工具 Schema 协议包装权重（对齐 Anthropic/OpenAI 实测 tool_use 框架固定引导与每工具结构头）。 */
export const TOOL_LIST_PROTOCOL_OVERHEAD_TOKENS = 120
export const TOOL_SCHEMA_PER_TOOL_OVERHEAD_TOKENS = 28

/** 活跃压缩摘要双水位常量（锯齿式批次归档，兼顾稳态控制与 Prompt Cache 命中率）。 */
export const MAX_ACTIVE_COMPRESSED_TOKENS = 5_000
export const MAX_ACTIVE_COMPRESSED_SPANS = 10
export const TARGET_ACTIVE_COMPRESSED_TOKENS = 2_500
export const TARGET_ACTIVE_COMPRESSED_SPANS = 5

export interface ActiveSpanWindowDecision {
  advanced: boolean
  nextActiveSpanStartSeq: number
  activeSpanCount: number
  activeTokens: number
  archivedCount: number
}

function parseOptionalEnvInt(
  env: Readonly<Record<string, string | undefined>>,
  key: string,
): number | undefined {
  const raw = env[key]?.trim()
  if (raw === undefined || raw.length === 0 || !/^-?\d+$/.test(raw)) return undefined
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) ? parsed : undefined
}

/**
 * 根据模型 contextWindow 动态计算控制面软/硬水位预算：
 * - 200k+ 模型封顶 80k / 128k，128k 模型按 0.45 / 0.72 缩放至 57.6k / 92.1k，未知窗口兜底 64k / 100k；
 * - 支持 STARHIVE_HOST_AGENT_SOFT_BUDGET_TOKENS / STARHIVE_HOST_AGENT_HARD_BUDGET_TOKENS 覆盖并安全 clamp。
 */
export function computeContextBudgets(
  contextWindow?: number,
  env: Readonly<Record<string, string | undefined>> = process.env,
): {
  softBudgetTokens: number
  hardBudgetTokens: number
} {
  const envHard = parseOptionalEnvInt(env, HOST_AGENT_HARD_BUDGET_TOKENS_ENV)
  const envSoft = parseOptionalEnvInt(env, HOST_AGENT_SOFT_BUDGET_TOKENS_ENV)
  if (contextWindow === undefined || !Number.isFinite(contextWindow) || contextWindow <= 0) {
    const hardBudgetTokens =
      envHard !== undefined
        ? Math.min(MAX_ENV_HARD_BUDGET_TOKENS, Math.max(MIN_DYNAMIC_HARD_BUDGET_TOKENS, envHard))
        : DEFAULT_HARD_BUDGET_TOKENS
    const maxSoft = Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, hardBudgetTokens - 256)
    const rawSoft = envSoft !== undefined ? envSoft : DEFAULT_SOFT_BUDGET_TOKENS
    const softBudgetTokens = Math.min(Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, rawSoft), maxSoft)
    return { softBudgetTokens, hardBudgetTokens }
  }
  const win = Math.floor(contextWindow)
  const reserveForOutput = Math.min(
    MAX_OUTPUT_RESERVE_TOKENS,
    Math.max(1_024, Math.floor(win * 0.2)),
  )
  const windowSafeHardCap = Math.max(MIN_DYNAMIC_HARD_BUDGET_TOKENS, win - reserveForOutput)
  const rawHard =
    envHard !== undefined
      ? Math.min(envHard, windowSafeHardCap, MAX_ENV_HARD_BUDGET_TOKENS)
      : Math.min(Math.floor(win * 0.72), windowSafeHardCap, MAX_DYNAMIC_HARD_BUDGET_TOKENS)
  const hardBudgetTokens = Math.max(MIN_DYNAMIC_HARD_BUDGET_TOKENS, rawHard)
  const maxSoft = Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, hardBudgetTokens - 256)
  const rawSoft =
    envSoft !== undefined
      ? envSoft
      : Math.min(
          Math.floor(win * 0.45),
          Math.floor(hardBudgetTokens * 0.65),
          MAX_DYNAMIC_SOFT_BUDGET_TOKENS,
        )
  const softBudgetTokens = Math.min(Math.max(MIN_DYNAMIC_SOFT_BUDGET_TOKENS, rawSoft), maxSoft)
  return { softBudgetTokens, hardBudgetTokens }
}

function isCjkOrFullwidthCode(code: number): boolean {
  return (
    (code >= 0x2e80 && code <= 0x9fff) ||
    (code >= 0xac00 && code <= 0xd7af) ||
    (code >= 0xf900 && code <= 0xfaff) ||
    (code >= 0xff00 && code <= 0xffef)
  )
}

/**
 * 校准后的中英混合 Token 估算器（单调稳定，不依赖外部 tokenizer）：
 * - CJK 汉字 / 中文标点 / 全角字符按 1.6 tok/char（对齐 Anthropic 中文实测 1.5–1.8 tok/字）；
 * - 其余非 ASCII 字符（含 Emoji 代理码元、拉丁扩展等）按 1.2 tok/code-unit；
 * - ASCII 字符按 0.3 tok/char。
 */
export function estimateTokens(text: string): number {
  if (text.length === 0) return 0
  let cjkCount = 0
  let otherNonAsciiCount = 0
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x7f) continue
    if (isCjkOrFullwidthCode(code)) {
      cjkCount += 1
    } else {
      otherNonAsciiCount += 1
    }
  }
  const asciiCount = text.length - cjkCount - otherNonAsciiCount
  return Math.ceil(cjkCount * 1.6 + otherNonAsciiCount * 1.2 + asciiCount * 0.3) + 4
}

export function estimateLlmMessageTokens(msg: LlmMessage): number {
  if (msg.role === 'user') {
    const imgTokens = (msg.images?.length ?? 0) * IMAGE_TOKENS_ESTIMATE
    const docTokens = (msg.documents?.length ?? 0) * DOCUMENT_TOKENS_ESTIMATE
    return estimateTokens(msg.content) + imgTokens + docTokens
  }
  if (msg.role === 'user_tool_results') {
    return msg.results.reduce((sum, item) => sum + estimateTokens(item.content) + 12, 0)
  }
  const toolTokens = msg.toolCalls.reduce(
    (sum, item) => sum + estimateTokens(item.rawInputJson) + 16,
    0,
  )
  return estimateTokens(msg.text) + toolTokens
}

function isJsonStructuralChar(code: number): boolean {
  return (
    code === 0x7b || // {
    code === 0x7d || // }
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x3a || // :
    code === 0x2c || // ,
    code === 0x22    // "
  )
}

/**
 * 专门校准 JSON Schema 的 Token 估算器：
 * - JSON 结构符（{}[]:,"）在主流 BPE Tokenizer 中通常独立切分，按 0.55 tok/char 计权；
 * - 普通 ASCII 键名/值按 0.34 tok/char，CJK 1.6 tok/char，其他非 ASCII 1.2 tok/char。
 */
export function estimateJsonSchemaTokens(jsonText: string): number {
  if (jsonText.length === 0) return 0
  let cjkCount = 0
  let otherNonAsciiCount = 0
  let jsonPunctCount = 0
  for (let i = 0; i < jsonText.length; i += 1) {
    const code = jsonText.charCodeAt(i)
    if (code <= 0x7f) {
      if (isJsonStructuralChar(code)) jsonPunctCount += 1
      continue
    }
    if (isCjkOrFullwidthCode(code)) cjkCount += 1
    else otherNonAsciiCount += 1
  }
  const plainAsciiCount = jsonText.length - cjkCount - otherNonAsciiCount - jsonPunctCount
  return (
    Math.ceil(
      cjkCount * 1.6 +
        otherNonAsciiCount * 1.2 +
        jsonPunctCount * 0.55 +
        plainAsciiCount * 0.34,
    ) + 6
  )
}

/** 按实测 EMA 校准系数修正原始估算 Token 数（clamp 在 [0.5, 2.5]，确保单调非负）。 */
export function applyTokenCalibration(rawTokens: number, calibrationFactor?: number): number {
  if (!Number.isFinite(rawTokens) || rawTokens <= 0) return 0
  if (calibrationFactor === undefined || !Number.isFinite(calibrationFactor)) {
    return Math.round(rawTokens)
  }
  const factor = clampTokenCalibrationFactor(calibrationFactor)
  if (Math.abs(factor - 1) < 1e-4) return Math.round(rawTokens)
  return Math.max(1, Math.round(rawTokens * factor))
}

/** 估算工具定义 Schema 占用的上下文 Token（含 JSON 结构符计权与协议封装头开销）。 */
export function estimateToolsTokens(tools?: readonly LlmToolDefinition[]): number {
  if (tools === undefined || tools.length === 0) return 0
  let total = TOOL_LIST_PROTOCOL_OVERHEAD_TOKENS
  for (const tool of tools) {
    total +=
      estimateTokens(tool.name) +
      estimateTokens(tool.description) +
      estimateJsonSchemaTokens(JSON.stringify(tool.inputSchema)) +
      TOOL_SCHEMA_PER_TOOL_OVERHEAD_TOKENS
  }
  return total
}

/** 估算单个压缩摘要段投影到上下文中的 Token 占用。 */
export function estimateCompressedSpanTokens(span: CompressionSpan): number {
  return estimateTokens(`[历史阶段折叠 seq:${span.startSeq}-${span.endSeq}] ${span.summary}`) + 12
}

/**
 * 锯齿式批次归档决策：
 * - 当活跃摘要（startSeq >= currentActiveSpanStartSeq）未超 5k tok 且段数 <= 10 时保持不动，确保 Prompt Cache 前缀恒定；
 * - 一旦超限，一次性推进 activeSpanStartSeq 使保留尾部回落至低水位（<= 2.5k tok 且 <= 5 段，至少保留最新 1 段）。
 */
export function computeNextActiveSpanStartSeq(
  spans: readonly CompressionSpan[],
  currentActiveSpanStartSeq = 0,
): ActiveSpanWindowDecision {
  const floorSeq = Math.max(0, Math.floor(currentActiveSpanStartSeq))
  const activeSpans = [...spans]
    .filter(span => span.startSeq >= floorSeq)
    .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
  const activeTokens = activeSpans.reduce((sum, s) => sum + estimateCompressedSpanTokens(s), 0)

  if (
    activeSpans.length <= 1 ||
    (activeTokens <= MAX_ACTIVE_COMPRESSED_TOKENS && activeSpans.length <= MAX_ACTIVE_COMPRESSED_SPANS)
  ) {
    return {
      advanced: false,
      nextActiveSpanStartSeq: floorSeq,
      activeSpanCount: activeSpans.length,
      activeTokens,
      archivedCount: 0,
    }
  }

  let keptTokens = 0
  let keepStartIdx = activeSpans.length - 1
  for (let i = activeSpans.length - 1; i >= 0; i -= 1) {
    const spanTokens = estimateCompressedSpanTokens(activeSpans[i]!)
    const nextCount = activeSpans.length - i
    if (
      i < activeSpans.length - 1 &&
      (nextCount > TARGET_ACTIVE_COMPRESSED_SPANS ||
        keptTokens + spanTokens > TARGET_ACTIVE_COMPRESSED_TOKENS)
    ) {
      break
    }
    keptTokens += spanTokens
    keepStartIdx = i
  }

  const nextActiveSpanStartSeq = activeSpans[keepStartIdx]!.startSeq
  if (keepStartIdx === 0 || nextActiveSpanStartSeq <= floorSeq) {
    return {
      advanced: false,
      nextActiveSpanStartSeq: floorSeq,
      activeSpanCount: activeSpans.length,
      activeTokens,
      archivedCount: 0,
    }
  }

  return {
    advanced: true,
    nextActiveSpanStartSeq,
    activeSpanCount: activeSpans.length - keepStartIdx,
    activeTokens: keptTokens,
    archivedCount: keepStartIdx,
  }
}

/** 生成头部单行固定冷归档锚点（两次批次归档之间字节级恒定）。 */
export function formatColdArchiveAnchor(startSeq: number, endSeq: number): string {
  return `[更早历史 seq:${startSeq}-${endSeq} 已归档至本地检索库，需追溯细节请调用 search_history / read_history]`
}

function safeSliceTailChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const start = text.length - maxChars
  const first = text.charCodeAt(start)
  if (first >= 0xdc00 && first <= 0xdfff) return text.slice(start + 1)
  return text.slice(start)
}

export function clampSingleText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text
  const headLen = Math.floor(maxChars * 0.65)
  const tailLen = Math.max(0, maxChars - headLen - 40)
  const headPart = safeSliceChars(text, headLen)
  const tailPart = safeSliceTailChars(text, tailLen)
  const omitted = Math.max(0, text.length - headPart.length - tailPart.length)
  return `${headPart}\n…[中间省略 ${omitted} 字符]…\n${tailPart}`
}

/** 按 Token 预算循环校准截断，确保全中文等高密度文本也严格满足 estimateTokens <= maxTokens。 */
export function clampTextToTokenBudget(text: string, maxTokens: number): string {
  const initialTokens = estimateTokens(text)
  if (initialTokens <= maxTokens) return text
  let charBudget = Math.max(
    64,
    Math.floor((text.length * Math.max(1, maxTokens - 16)) / Math.max(1, initialTokens)),
  )
  let candidate = clampSingleText(text, charBudget)
  for (let i = 0; i < 8 && estimateTokens(candidate) > maxTokens && charBudget > 32; i += 1) {
    const currentTokens = estimateTokens(candidate)
    const ratio = maxTokens / Math.max(1, currentTokens)
    charBudget = Math.max(32, Math.floor(charBudget * ratio * 0.9))
    candidate = clampSingleText(text, charBudget)
  }
  while (estimateTokens(candidate) > maxTokens && candidate.length > 32) {
    candidate = safeSliceChars(candidate, Math.floor(candidate.length * 0.85))
  }
  return candidate
}
