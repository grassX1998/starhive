import { createHash } from 'node:crypto'
import {
  closeSync,
  fstatSync,
  fsyncSync,
  openSync,
  readSync,
  writeSync,
} from 'node:fs'
import { resolve } from 'node:path'

import {
  hostAgentCompressionStatsSchema,
  hostAgentModelSelectionSchema,
  hostAgentScopeSchema,
  hostAgentTranscriptEntrySchema,
  isAbsolutePath,
  isWindowsPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
  type HostAgentCacheDiagnosticsSummary,
  type HostAgentCompressionStats,
  type HostAgentModelSelection,
  type HostAgentScope,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

export const DEVICE_HOST_ID = 'device:self'
export const DEVICE_HOST_SCOPE: HostAgentScope = { kind: 'device' }
export const DEFAULT_SOFT_BUDGET_TOKENS = 18_000
export const DEFAULT_HARD_BUDGET_TOKENS = 32_000
export const MAX_ARCHIVE_DIGEST_LINES = 200
export const LAYER0_ARCHIVE_DIGEST_COUNT = 30
export const HOST_ZERO_CACHE_ALERT_MIN_TURNS = 3
export const HOST_ZERO_CACHE_ALERT_MIN_INPUT_TOKENS = 20_000
export const HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS = 2
export const HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS = 20_000
export const HOST_ZERO_CACHE_TIGHT_SOFT_MIN_TOKENS = 24_000
export const HOST_ZERO_CACHE_TIGHT_SOFT_MAX_TOKENS = 32_000

/** 脱敏后的 Prompt Cache 诊断计数（不含任何密钥、URL 或主机名）。 */
export interface HostCacheDiagnostics {
  eligibleTurns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  consecutiveZeroCacheTurns: number
  consecutiveZeroCacheInputTokens: number
  zeroCacheAlertCount: number
  lastZeroCacheAlertAt?: string
  routeProtocol?: 'anthropic-messages' | 'openai-chat'
  updatedAt: string
}

export interface CompressionSpan {
  startSeq: number
  endSeq: number
  summary: string
  createdAt: string
  source?: 'llm' | 'deterministic'
  fallbackReason?: string
}

export interface HostAgentMetaRecord {
  hostId: string
  scope: HostAgentScope
  title: string
  modelSelection: HostAgentModelSelection
  lastSeq: number
  compression: HostAgentCompressionStats
  createdAt: string
  updatedAt: string
}

export interface ArchiveDigestRecord {
  at: string
  kind: 'task' | 'proposal' | 'cron' | 'bot_delegation'
  refId: string
  line: string
  projectPath?: string
  /** 标记该归档记录由 TaskAutoRecycler 0-Token 自动安全回收产生。 */
  autoArchived?: boolean
}

export type TranscriptEntryDraft =
  | {
      at: string
      kind: 'user'
      text: string
      attachments?: Extract<HostAgentTranscriptEntry, { kind: 'user' }>['attachments']
      replyTo?: Extract<HostAgentTranscriptEntry, { kind: 'user' }>['replyTo']
    }
  | {
      at: string
      kind: 'system_event'
      source: string
      summary: string
      projectPath?: string
      chatId?: string
    }
  | {
      at: string
      kind: 'assistant'
      text: string
      reasoning?: string
      toolCalls?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['toolCalls']
      usage?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['usage']
      origin: 'user' | 'event'
      relatedTasks?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['relatedTasks']
    }
  | { at: string; kind: 'error'; message: string; sideEffects?: boolean }

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function parseCompressionSpan(value: unknown): CompressionSpan | null {
  if (!isPlainRecord(value)) return null
  const { startSeq, endSeq, summary, createdAt, source, fallbackReason } = value
  if (
    typeof startSeq !== 'number' ||
    !Number.isInteger(startSeq) ||
    startSeq <= 0 ||
    typeof endSeq !== 'number' ||
    !Number.isInteger(endSeq) ||
    endSeq < startSeq ||
    typeof summary !== 'string' ||
    typeof createdAt !== 'string' ||
    createdAt.length === 0
  ) {
    return null
  }
  const parsedSource = source === 'llm' || source === 'deterministic' ? source : undefined
  const parsedReason =
    typeof fallbackReason === 'string' && fallbackReason.trim().length > 0
      ? safeSliceChars(fallbackReason.replace(/[\r\n]+/g, ' ').trim(), 240)
      : undefined
  return {
    startSeq,
    endSeq,
    summary,
    createdAt,
    ...(parsedSource !== undefined ? { source: parsedSource } : {}),
    ...(parsedReason !== undefined ? { fallbackReason: parsedReason } : {}),
  }
}

export function parseHostAgentMetaRecord(value: unknown): HostAgentMetaRecord | null {
  if (!isPlainRecord(value)) return null
  if (
    typeof value.hostId !== 'string' ||
    value.hostId.length === 0 ||
    typeof value.title !== 'string' ||
    value.title.length === 0 ||
    typeof value.lastSeq !== 'number' ||
    !Number.isInteger(value.lastSeq) ||
    value.lastSeq < 0 ||
    typeof value.createdAt !== 'string' ||
    value.createdAt.length === 0 ||
    typeof value.updatedAt !== 'string' ||
    value.updatedAt.length === 0
  ) {
    return null
  }
  const scope = hostAgentScopeSchema.safeParse(value.scope)
  const modelSelection = hostAgentModelSelectionSchema.safeParse(value.modelSelection)
  const compression = hostAgentCompressionStatsSchema.safeParse(value.compression)
  if (!scope.success || !modelSelection.success || !compression.success) return null
  return {
    hostId: value.hostId,
    scope: scope.data,
    title: value.title,
    modelSelection: modelSelection.data,
    lastSeq: value.lastSeq,
    compression: compression.data,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

export function parseHostCacheDiagnostics(value: unknown): HostCacheDiagnostics | null {
  if (!isPlainRecord(value)) return null
  const nonNegInt = (v: unknown): number | null =>
    typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : null
  const eligibleTurns = nonNegInt(value.eligibleTurns)
  const totalInputTokens = nonNegInt(value.totalInputTokens)
  const totalCacheReadTokens = nonNegInt(value.totalCacheReadTokens)
  const consecutiveZeroCacheTurns = nonNegInt(value.consecutiveZeroCacheTurns)
  const consecutiveZeroCacheInputTokens = nonNegInt(value.consecutiveZeroCacheInputTokens)
  const zeroCacheAlertCount = nonNegInt(value.zeroCacheAlertCount)
  if (
    eligibleTurns === null ||
    totalInputTokens === null ||
    totalCacheReadTokens === null ||
    consecutiveZeroCacheTurns === null ||
    consecutiveZeroCacheInputTokens === null ||
    zeroCacheAlertCount === null ||
    typeof value.updatedAt !== 'string' ||
    value.updatedAt.length === 0
  ) {
    return null
  }
  const routeProtocol =
    value.routeProtocol === 'anthropic-messages' || value.routeProtocol === 'openai-chat'
      ? value.routeProtocol
      : undefined
  const lastZeroCacheAlertAt =
    typeof value.lastZeroCacheAlertAt === 'string' && value.lastZeroCacheAlertAt.length > 0
      ? value.lastZeroCacheAlertAt
      : undefined
  return {
    eligibleTurns,
    totalInputTokens,
    totalCacheReadTokens,
    consecutiveZeroCacheTurns,
    consecutiveZeroCacheInputTokens,
    zeroCacheAlertCount,
    ...(lastZeroCacheAlertAt !== undefined ? { lastZeroCacheAlertAt } : {}),
    ...(routeProtocol !== undefined ? { routeProtocol } : {}),
    updatedAt: value.updatedAt,
  }
}

/**
 * 更新脱敏 Prompt Cache 诊断计数：
 * 当连续零命中轮次与累计 inputTokens 均达到阈值且 cacheReadTokens 仍为 0 时递增告警计数。
 */
export function updateHostCacheDiagnostics(
  prev: HostCacheDiagnostics | null,
  sample: {
    inputTokens?: number
    cacheReadTokens?: number
    routeProtocol?: 'anthropic-messages' | 'openai-chat'
    at: string
  },
  thresholds?: { minTurns?: number; minInputTokens?: number },
): HostCacheDiagnostics {
  const inputTokens = Math.max(0, Math.floor(sample.inputTokens ?? 0))
  const cacheReadTokens = Math.max(0, Math.floor(sample.cacheReadTokens ?? 0))
  const base: HostCacheDiagnostics = prev ?? {
    eligibleTurns: 0,
    totalInputTokens: 0,
    totalCacheReadTokens: 0,
    consecutiveZeroCacheTurns: 0,
    consecutiveZeroCacheInputTokens: 0,
    zeroCacheAlertCount: 0,
    updatedAt: sample.at,
  }
  if (inputTokens <= 0) {
    return {
      ...base,
      ...(sample.routeProtocol !== undefined ? { routeProtocol: sample.routeProtocol } : {}),
      updatedAt: sample.at,
    }
  }
  const minTurns = Math.max(1, thresholds?.minTurns ?? HOST_ZERO_CACHE_ALERT_MIN_TURNS)
  const minInputTokens = Math.max(
    1,
    thresholds?.minInputTokens ?? HOST_ZERO_CACHE_ALERT_MIN_INPUT_TOKENS,
  )
  const consecutiveZeroCacheTurns =
    cacheReadTokens > 0 ? 0 : base.consecutiveZeroCacheTurns + 1
  const consecutiveZeroCacheInputTokens =
    cacheReadTokens > 0 ? 0 : base.consecutiveZeroCacheInputTokens + inputTokens
  const triggered =
    cacheReadTokens === 0 &&
    consecutiveZeroCacheTurns >= minTurns &&
    consecutiveZeroCacheInputTokens >= minInputTokens
  return {
    eligibleTurns: base.eligibleTurns + 1,
    totalInputTokens: base.totalInputTokens + inputTokens,
    totalCacheReadTokens: base.totalCacheReadTokens + cacheReadTokens,
    consecutiveZeroCacheTurns,
    consecutiveZeroCacheInputTokens,
    zeroCacheAlertCount: triggered ? base.zeroCacheAlertCount + 1 : base.zeroCacheAlertCount,
    ...(triggered
      ? { lastZeroCacheAlertAt: sample.at }
      : base.lastZeroCacheAlertAt !== undefined
        ? { lastZeroCacheAlertAt: base.lastZeroCacheAlertAt }
        : {}),
    ...(sample.routeProtocol !== undefined
      ? { routeProtocol: sample.routeProtocol }
      : base.routeProtocol !== undefined
        ? { routeProtocol: base.routeProtocol }
        : {}),
    updatedAt: sample.at,
  }
}

/**
 * 连续 >=2 轮高输入 0-Cache 时临时收紧 softBudgetTokens 至 [24k, 32k] 区间，
 * 避免上游未命中 Prompt Cache 时每轮重复发送 70k-100k 全价输入；
 * 一旦恢复缓存命中（consecutiveZeroCacheTurns 归零）立即恢复原始软水位。
 */
export function resolveAdaptiveSoftBudgetTokens(
  baseSoftBudgetTokens: number,
  hardBudgetTokens: number,
  diagnostics: HostCacheDiagnostics | null | undefined,
  options?: {
    minTurns?: number
    minInputTokens?: number
    tightMinTokens?: number
    tightMaxTokens?: number
  },
): number {
  if (diagnostics === null || diagnostics === undefined) return baseSoftBudgetTokens
  const minTurns = Math.max(1, options?.minTurns ?? HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS)
  const minInputTokens = Math.max(
    1,
    options?.minInputTokens ?? HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS,
  )
  if (
    diagnostics.consecutiveZeroCacheTurns < minTurns ||
    diagnostics.consecutiveZeroCacheInputTokens < minInputTokens
  ) {
    return baseSoftBudgetTokens
  }
  const tightMin = Math.max(
    1_200,
    options?.tightMinTokens ?? HOST_ZERO_CACHE_TIGHT_SOFT_MIN_TOKENS,
  )
  const tightMax = Math.max(
    tightMin,
    options?.tightMaxTokens ?? HOST_ZERO_CACHE_TIGHT_SOFT_MAX_TOKENS,
  )
  const extraTurns = Math.max(0, diagnostics.consecutiveZeroCacheTurns - minTurns)
  const target = Math.max(tightMin, tightMax - extraTurns * 4_000)
  return Math.min(baseSoftBudgetTokens, target, Math.max(1_200, hardBudgetTokens - 256))
}

/** 判断当前是否处于连续 0-Cache 命中降级保护态（与自适应软水位收紧阈值保持一致）。 */
export function isZeroCacheDegraded(
  diagnostics: HostCacheDiagnostics | null | undefined,
): boolean {
  if (diagnostics === null || diagnostics === undefined) return false
  return (
    diagnostics.consecutiveZeroCacheTurns >= HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS &&
    diagnostics.consecutiveZeroCacheInputTokens >= HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS
  )
}

/** 生成暴露给 HostAgentSummary 的低噪、脱敏缓存诊断摘要。 */
export function summarizeHostCacheDiagnostics(
  diagnostics: HostCacheDiagnostics | null | undefined,
): HostAgentCacheDiagnosticsSummary | undefined {
  if (diagnostics === null || diagnostics === undefined || diagnostics.eligibleTurns <= 0) {
    return undefined
  }
  const hitRatePct =
    diagnostics.totalInputTokens > 0
      ? Math.min(
          100,
          Math.max(
            0,
            Math.round((diagnostics.totalCacheReadTokens / diagnostics.totalInputTokens) * 100),
          ),
        )
      : 0
  return {
    hitRatePct,
    consecutiveZeroCacheTurns: diagnostics.consecutiveZeroCacheTurns,
    zeroCacheDegraded: isZeroCacheDegraded(diagnostics),
    zeroCacheAlertCount: diagnostics.zeroCacheAlertCount,
  }
}

export function parseArchiveDigestRecord(value: unknown): ArchiveDigestRecord | null {
  if (!isPlainRecord(value)) return null
  const { at, kind, refId, line, projectPath, autoArchived } = value
  if (
    typeof at !== 'string' ||
    at.length === 0 ||
    (kind !== 'task' && kind !== 'proposal' && kind !== 'cron' && kind !== 'bot_delegation') ||
    typeof refId !== 'string' ||
    refId.length === 0 ||
    typeof line !== 'string'
  ) {
    return null
  }
  return {
    at,
    kind,
    refId,
    line,
    ...(typeof projectPath === 'string' && projectPath.trim().length > 0
      ? { projectPath: normalizeProjectPath(projectPath) }
      : {}),
    ...(autoArchived === true ? { autoArchived: true } : {}),
  }
}

/** 安全裁剪字符串且不切断末尾 UTF-16 代理对。 */
export function safeSliceChars(text: string, maxChars: number): string {
  if (maxChars <= 0) return ''
  if (text.length <= maxChars) return text
  const cut = text.slice(0, maxChars)
  const last = cut.charCodeAt(cut.length - 1)
  if (last >= 0xd800 && last <= 0xdbff) {
    return cut.slice(0, -1)
  }
  return cut
}

export function normalizeProjectPath(projectPath: string): string {
  const trimmed = projectPath.trim()
  if (isAbsolutePath(trimmed)) {
    return normalizeCrossPlatformPath(trimmed)
  }
  const resolved = resolve(trimmed)
  if (resolved === '/' || /^[a-zA-Z]:[\\/]?$/.test(resolved)) {
    return resolved
  }
  return resolved.replace(/[\\/]+$/, '')
}

export function projectPathHash(projectPath: string): string {
  const normalized = normalizeProjectPath(projectPath)
  const hashInput =
    process.platform === 'win32' || isWindowsPath(normalized)
      ? normalized.toLowerCase()
      : normalized
  return createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16)
}

export function hostIdForScope(scope: HostAgentScope): string {
  if (scope.kind === 'device') return DEVICE_HOST_ID
  return `project:${projectPathHash(scope.projectPath)}`
}

/** Windows / POSIX 均安全的目录名（不含冒号，拒绝空串）。 */
export function hostDirNameForId(hostId: string): string {
  const sanitized = hostId.replace(/[^a-zA-Z0-9_-]/g, '-').replace(/^-+|-+$/g, '')
  if (sanitized.length === 0) {
    throw new Error(`invalid hostId for directory name: "${hostId}"`)
  }
  return sanitized
}

export function defaultTitleForScope(scope: HostAgentScope, hostname?: string): string {
  if (scope.kind === 'device') {
    return hostname !== undefined && hostname.trim().length > 0
      ? `${hostname.trim()} · Host Agent`
      : 'Host Agent'
  }
  const base = projectDisplayName(normalizeProjectPath(scope.projectPath))
  return `${base} · Host Agent`
}

export function emptyCompressionStats(): HostAgentCompressionStats {
  return {
    estimatedTokens: 0,
    softBudgetTokens: DEFAULT_SOFT_BUDGET_TOKENS,
    hardBudgetTokens: DEFAULT_HARD_BUDGET_TOKENS,
    compressedSpans: 0,
    prunedToolResults: 0,
    archiveDigestCount: 0,
    memoryBytes: 0,
  }
}

/** 原子且持久地追加 JSONL 单行；若既有文件尾缺换行先补 `\n` 防止拼坏新行，并 fsync。 */
export function durableAppendJsonLine(filePath: string, line: string): void {
  const fd = openSync(filePath, 'a+', 0o600)
  try {
    const stat = fstatSync(fd)
    let prefix = ''
    if (stat.size > 0) {
      const tail = Buffer.alloc(1)
      readSync(fd, tail, 0, 1, stat.size - 1)
      if (tail[0] !== 0x0a) prefix = '\n'
    }
    const payload = Buffer.from(`${prefix}${line}\n`, 'utf8')
    writeSync(fd, payload)
    fsyncSync(fd)
  } finally {
    closeSync(fd)
  }
}

const TRANSCRIPT_TAIL_CHUNK_BYTES = 64 * 1024

/**
 * 尾部逆向分块读取 JSONL transcript（按 0x0a 字节切分保证多字节 UTF-8 零截断）：
 * - 支持默认尾读与 `beforeSeq` 向前翻页，结果与全量解析后过滤切片完全等价；
 * - 遇到足够条数且确认更早仍有至少一条有效记录时立即停止读盘。
 */
export function readTranscriptTailPage(
  filePath: string,
  limit: number,
  beforeSeq?: number,
  chunkBytes = TRANSCRIPT_TAIL_CHUNK_BYTES,
): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
  let fd: number
  try {
    fd = openSync(filePath, 'r')
  } catch {
    return { entries: [], hasMore: false }
  }
  try {
    const size = fstatSync(fd).size
    if (size <= 0) return { entries: [], hasMore: false }
    const step = Math.max(256, Math.floor(chunkBytes))
    const collectedRev: HostAgentTranscriptEntry[] = []
    let hasMore = false
    let pos = size
    let remainder: Buffer = Buffer.alloc(0)

    const processLinesBlock = (block: Buffer): boolean => {
      if (block.length === 0) return false
      const lines = block.toString('utf8').split('\n')
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const trimmed = lines[i]!.trim()
        if (trimmed.length === 0) continue
        try {
          const parsed = hostAgentTranscriptEntrySchema.safeParse(JSON.parse(trimmed))
          if (!parsed.success) continue
          const entry = parsed.data
          if (beforeSeq !== undefined && entry.seq >= beforeSeq) continue
          if (collectedRev.length < limit) {
            collectedRev.push(entry)
          } else {
            hasMore = true
            return true
          }
        } catch {
          // 忽略损坏单行，与全量解析行为保持一致
        }
      }
      return false
    }

    while (pos > 0) {
      const readSize = Math.min(step, pos)
      pos -= readSize
      const chunk = Buffer.allocUnsafe(readSize)
      let offset = 0
      while (offset < readSize) {
        const n = readSync(fd, chunk, offset, readSize - offset, pos + offset)
        if (n <= 0) break
        offset += n
      }
      const validChunk = offset === readSize ? chunk : chunk.subarray(0, offset)
      const combined = remainder.length > 0 ? Buffer.concat([validChunk, remainder]) : validChunk
      if (pos > 0) {
        const firstNl = combined.indexOf(0x0a)
        if (firstNl === -1) {
          remainder = combined
          continue
        }
        remainder = combined.subarray(0, firstNl)
        if (processLinesBlock(combined.subarray(firstNl + 1))) {
          return { entries: collectedRev.reverse(), hasMore }
        }
      } else {
        remainder = Buffer.alloc(0)
        processLinesBlock(combined)
      }
    }
    if (remainder.length > 0 && !hasMore) {
      processLinesBlock(remainder)
    }
    return { entries: collectedRev.reverse(), hasMore }
  } finally {
    closeSync(fd)
  }
}

const MAX_TRANSCRIPT_USER_CHARS = 32_000
const MAX_TRANSCRIPT_SYSTEM_SUMMARY_CHARS = 8_000
const MAX_TRANSCRIPT_ASSISTANT_CHARS = 64_000
const MAX_TRANSCRIPT_REASONING_CHARS = 32_000
const MAX_TRANSCRIPT_TOOL_CALLS = 64
const MAX_TRANSCRIPT_ERROR_CHARS = 4_000

export function sanitizeTranscriptDraft(draft: TranscriptEntryDraft): TranscriptEntryDraft {
  if (draft.kind === 'user') {
    return {
      ...draft,
      text: safeSliceChars(draft.text, MAX_TRANSCRIPT_USER_CHARS),
      ...(draft.attachments !== undefined && draft.attachments.length > 0
        ? { attachments: draft.attachments }
        : {}),
      ...(draft.replyTo !== undefined
        ? {
            replyTo: {
              ...draft.replyTo,
              quotedExcerpt: safeSliceChars(draft.replyTo.quotedExcerpt.trim(), 240),
              ...(draft.replyTo.taskRef !== undefined
                ? {
                    taskRef: {
                      ...draft.replyTo.taskRef,
                      title: safeSliceChars(draft.replyTo.taskRef.title, 200),
                      projectPath: normalizeProjectPath(draft.replyTo.taskRef.projectPath),
                    },
                  }
                : {}),
            },
          }
        : {}),
    }
  }
  if (draft.kind === 'system_event') {
    const src = safeSliceChars(draft.source.trim(), 64)
    return {
      ...draft,
      source: src.length > 0 ? src : 'system',
      summary: safeSliceChars(draft.summary, MAX_TRANSCRIPT_SYSTEM_SUMMARY_CHARS),
      ...(draft.projectPath !== undefined
        ? { projectPath: normalizeProjectPath(draft.projectPath) }
        : {}),
      ...(draft.chatId !== undefined && draft.chatId.trim().length > 0
        ? { chatId: safeSliceChars(draft.chatId.trim(), 64) }
        : {}),
    }
  }
  if (draft.kind === 'error') {
    return {
      at: draft.at,
      kind: 'error',
      message: safeSliceChars(draft.message, MAX_TRANSCRIPT_ERROR_CHARS),
      ...(draft.sideEffects === true ? { sideEffects: true } : {}),
    }
  }
  const boundedCalls = draft.toolCalls?.slice(0, MAX_TRANSCRIPT_TOOL_CALLS).map(tc => ({
    ...tc,
    callId: safeSliceChars(tc.callId.trim(), 128) || 'call',
    name: safeSliceChars(tc.name.trim(), 64) || 'unknown',
    inputJson: safeSliceChars(tc.inputJson, 16_000),
    ...(tc.outputText !== undefined ? { outputText: safeSliceChars(tc.outputText, 16_000) } : {}),
  }))
  const boundedReasoning =
    draft.reasoning !== undefined && draft.reasoning.trim().length > 0
      ? safeSliceChars(draft.reasoning, MAX_TRANSCRIPT_REASONING_CHARS)
      : undefined
  const boundedRelated = draft.relatedTasks?.slice(0, 16).map(ref => ({
    ...ref,
    title: safeSliceChars(ref.title, 200),
    projectPath: normalizeProjectPath(ref.projectPath),
  }))
  return {
    ...draft,
    text: safeSliceChars(draft.text, MAX_TRANSCRIPT_ASSISTANT_CHARS),
    ...(boundedReasoning !== undefined ? { reasoning: boundedReasoning } : {}),
    ...(boundedCalls !== undefined ? { toolCalls: boundedCalls } : {}),
    ...(boundedRelated !== undefined && boundedRelated.length > 0
      ? { relatedTasks: boundedRelated }
      : {}),
  }
}
