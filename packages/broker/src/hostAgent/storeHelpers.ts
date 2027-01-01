import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  writeSync,
} from 'node:fs'
import { join, resolve } from 'node:path'

import {
  hostAgentCompressionStatsSchema,
  hostAgentModelSelectionSchema,
  hostAgentScopeSchema,
  hostAgentTranscriptEntrySchema,
  isAbsolutePath,
  isWindowsPath,
  normalizeCrossPlatformPath,
  projectDisplayName,
  type HostAgentCompressionStats,
  type HostAgentModelSelection,
  type HostAgentScope,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

export {
  HOST_ZERO_CACHE_ALERT_MIN_INPUT_TOKENS,
  HOST_ZERO_CACHE_ALERT_MIN_TURNS,
  HOST_ZERO_CACHE_TIGHTEN_MIN_INPUT_TOKENS,
  HOST_ZERO_CACHE_TIGHTEN_MIN_TURNS,
  HOST_ZERO_CACHE_TIGHT_SOFT_MAX_TOKENS,
  HOST_ZERO_CACHE_TIGHT_SOFT_MIN_TOKENS,
  SHORT_INTERVAL_STEP1_WINDOW_MS,
  TOKEN_CALIBRATION_MAX_FACTOR,
  TOKEN_CALIBRATION_MIN_FACTOR,
  TOKEN_CALIBRATION_MIN_SAMPLE_TOKENS,
  clampTokenCalibrationFactor,
  computeHostCacheHitRatePct,
  deriveCalibrationModelKey,
  isZeroCacheDegraded,
  parseHostCacheDiagnostics,
  recordHostShadowSummaryHit,
  resetHostCacheDiagnosticsCalibration,
  resetHostCacheDiagnosticsConsecutiveZero,
  resolveAdaptiveSoftBudgetTokens,
  resolveEffectiveTokenCalibrationFactor,
  summarizeHostCacheDiagnostics,
  updateHostCacheDiagnostics,
  type HostCacheDiagnostics,
  type TokenCalibrationSample,
} from './cacheDiagnostics.js'

export {
  computeContiguousCompressedEndSeq,
  readLatestAssistantTranscriptEntry,
  readTranscriptAroundSeqFromFile,
  readTranscriptEntryBySeqFromFile,
  readTranscriptRangeFromFile,
  readTranscriptSinceSeqFromFile,
  readTranscriptTailPage,
} from './transcriptReader.js'

export const DEVICE_HOST_ID = 'device:self'
export const DEVICE_HOST_SCOPE: HostAgentScope = { kind: 'device' }
/** 校准估算器后的默认软/硬水位（未知 contextWindow 时的保守兜底，兼顾 128k 隐式窗口安全垫）。 */
export const DEFAULT_SOFT_BUDGET_TOKENS = 64_000
export const DEFAULT_HARD_BUDGET_TOKENS = 100_000
export const MAX_ARCHIVE_DIGEST_LINES = 200
export const LAYER2_ARCHIVE_DIGEST_COUNT = 8
export const LAYER0_ARCHIVE_DIGEST_COUNT = LAYER2_ARCHIVE_DIGEST_COUNT

export const MAX_SHADOW_SUMMARY_ENTRIES = 8

export interface ShadowSummaryEntry {
  startSeq: number
  endSeq: number
  contextStartSeq: number
  summary: string
  createdAt: string
  source: 'llm' | 'deterministic'
  fingerprint: string
}

export function parseShadowSummaryEntry(value: unknown): ShadowSummaryEntry | null {
  if (!isPlainRecord(value)) return null
  const { startSeq, endSeq, contextStartSeq, summary, createdAt, source, fingerprint } = value
  if (
    typeof startSeq !== 'number' || !Number.isInteger(startSeq) || startSeq <= 0 ||
    typeof endSeq !== 'number' || !Number.isInteger(endSeq) || endSeq < startSeq ||
    typeof contextStartSeq !== 'number' || !Number.isInteger(contextStartSeq) || contextStartSeq < 0 ||
    typeof summary !== 'string' || summary.trim().length === 0 ||
    typeof createdAt !== 'string' || createdAt.length === 0 ||
    (source !== 'llm' && source !== 'deterministic') ||
    typeof fingerprint !== 'string' || fingerprint.length === 0
  ) {
    return null
  }
  return {
    startSeq, endSeq, contextStartSeq,
    summary: summary.trim(), createdAt, source, fingerprint,
  }
}

export function parseShadowSummaries(value: unknown): ShadowSummaryEntry[] {
  if (!Array.isArray(value)) return []
  const out: ShadowSummaryEntry[] = []
  for (const item of value) {
    const parsed = parseShadowSummaryEntry(item)
    if (parsed !== null) out.push(parsed)
  }
  return out
    .sort((a, b) => a.startSeq - b.startSeq || a.endSeq - b.endSeq)
    .slice(-MAX_SHADOW_SUMMARY_ENTRIES)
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
  /** 会话上下文软截断起始水位（clear 后置为当时的 lastSeq，仅加载 seq > contextStartSeq）。 */
  contextStartSeq?: number
  /** 活跃压缩摘要窗口起始 seq（批次归档推进，仅加载 startSeq >= activeSpanStartSeq 的摘要；clear 时重置）。 */
  activeSpanStartSeq?: number
  compression: HostAgentCompressionStats
  createdAt: string
  updatedAt: string
}

export interface ArchiveDigestRecord {
  at: string
  kind: 'task' | 'cron' | 'bot_delegation'
  refId: string
  line: string
  projectPath?: string
  /** 标记该归档记录由 TaskAutoRecycler 0-Token 自动安全回收或远端任务归档产生。 */
  autoArchived?: boolean
  /** 远端任务所属设备 ID 与节点名快照（用于委托方「最近自动回收」展示）。 */
  deviceId?: string
  deviceHostname?: string
  taskTitle?: string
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
      stopKind?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['stopKind']
      stopDetail?: string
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
  const contextStartSeq =
    typeof value.contextStartSeq === 'number' &&
    Number.isInteger(value.contextStartSeq) &&
    value.contextStartSeq >= 0
      ? value.contextStartSeq
      : undefined
  const activeSpanStartSeq =
    typeof value.activeSpanStartSeq === 'number' &&
    Number.isInteger(value.activeSpanStartSeq) &&
    value.activeSpanStartSeq >= 0
      ? value.activeSpanStartSeq
      : undefined
  return {
    hostId: value.hostId,
    scope: scope.data,
    title: value.title,
    modelSelection: modelSelection.data,
    lastSeq: value.lastSeq,
    ...(contextStartSeq !== undefined ? { contextStartSeq } : {}),
    ...(activeSpanStartSeq !== undefined ? { activeSpanStartSeq } : {}),
    compression: compression.data,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  }
}

export function parseArchiveDigestRecord(value: unknown): ArchiveDigestRecord | null {
  if (!isPlainRecord(value)) return null
  const { at, kind, refId, line, projectPath, autoArchived } = value
  if (
    typeof at !== 'string' ||
    at.length === 0 ||
    (kind !== 'task' && kind !== 'cron' && kind !== 'bot_delegation') ||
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

/** 判断某路径是否为 `<brokerRoot>/bot-workspaces/<safeBotId>` 下的单级受控 Bot UI 工作区目录。 */
export function isBotUiWorkspaceDir(brokerRoot: string, projectPath: string): boolean {
  const base = normalizeProjectPath(resolve(brokerRoot, 'bot-workspaces'))
  const candidate = normalizeProjectPath(projectPath)
  const prefix = `${base}/`
  if (!candidate.startsWith(prefix)) return false
  const rest = candidate.slice(prefix.length)
  return rest.length > 0 && !rest.includes('/') && rest !== '.' && rest !== '..'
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

const MAX_TRANSCRIPT_USER_CHARS = 32_000
const MAX_TRANSCRIPT_SYSTEM_SUMMARY_CHARS = 8_000
const MAX_TRANSCRIPT_ASSISTANT_CHARS = 64_000
const MAX_TRANSCRIPT_REASONING_CHARS = 32_000
const MAX_TRANSCRIPT_TOOL_CALLS = 128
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
  const boundedStopDetail =
    draft.stopDetail !== undefined && draft.stopDetail.trim().length > 0
      ? safeSliceChars(draft.stopDetail.trim(), 240)
      : undefined
  return {
    ...draft,
    text: safeSliceChars(draft.text, MAX_TRANSCRIPT_ASSISTANT_CHARS),
    ...(boundedReasoning !== undefined ? { reasoning: boundedReasoning } : {}),
    ...(boundedCalls !== undefined ? { toolCalls: boundedCalls } : {}),
    ...(boundedRelated !== undefined && boundedRelated.length > 0
      ? { relatedTasks: boundedRelated }
      : {}),
    ...(boundedStopDetail !== undefined ? { stopDetail: boundedStopDetail } : {}),
  }
}

export function parseTranscriptJsonlFile(file: string): HostAgentTranscriptEntry[] {
  if (!existsSync(file)) return []
  let raw: string
  try { raw = readFileSync(file, 'utf8') } catch { return [] }
  const entries: HostAgentTranscriptEntry[] = []
  for (const line of raw.split('\n')) {
    const trimmed = line.trim()
    if (trimmed.length === 0) continue
    try {
      const parsed = hostAgentTranscriptEntrySchema.safeParse(JSON.parse(trimmed))
      if (parsed.success) entries.push(parsed.data)
    } catch { /* 忽略损坏单行 */ }
  }
  return entries
}

export function listLegacyProjectHostDirs(
  baseDir: string,
  projectPathFilter?: string,
): Array<{ hostId: string; dir: string; projectPath?: string }> {
  if (!existsSync(baseDir)) return []
  const normFilter =
    projectPathFilter !== undefined ? normalizeProjectPath(projectPathFilter) : undefined
  let names: string[]
  try { names = readdirSync(baseDir) } catch { return [] }
  const out: Array<{ hostId: string; dir: string; projectPath?: string }> = []
  for (const dirName of names) {
    if (!dirName.startsWith('project-')) continue
    const dir = join(baseDir, dirName)
    let projectPath: string | undefined
    let hostId = dirName
    const metaFile = join(dir, 'meta.json')
    if (existsSync(metaFile)) {
      try {
        const meta = parseHostAgentMetaRecord(JSON.parse(readFileSync(metaFile, 'utf8')))
        if (meta !== null) {
          hostId = meta.hostId
          if (meta.scope.kind === 'project') projectPath = normalizeProjectPath(meta.scope.projectPath)
        }
      } catch { /* ignore */ }
    }
    if (normFilter !== undefined && projectPath !== normFilter) continue
    out.push({ hostId, dir, ...(projectPath !== undefined ? { projectPath } : {}) })
  }
  return out
}
