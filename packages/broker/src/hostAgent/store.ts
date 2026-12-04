import { createHash } from 'node:crypto'
import {
  closeSync,
  existsSync,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  writeSync,
} from 'node:fs'
import { basename, join, resolve } from 'node:path'

import {
  MAX_HOST_MEMORY_CHARS,
  hostAgentCompressionStatsSchema,
  hostAgentModelSelectionSchema,
  hostAgentScopeSchema,
  hostAgentTranscriptEntrySchema,
  type HostAgentCompressionStats,
  type HostAgentModelSelection,
  type HostAgentScope,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'

export const DEFAULT_SOFT_BUDGET_TOKENS = 14_000
export const DEFAULT_HARD_BUDGET_TOKENS = 24_000
export const MAX_ARCHIVE_DIGEST_LINES = 200
export const LAYER0_ARCHIVE_DIGEST_COUNT = 30

export interface CompressionSpan {
  startSeq: number
  endSeq: number
  summary: string
  createdAt: string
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
  kind: 'task' | 'proposal' | 'cron'
  refId: string
  line: string
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseCompressionSpan(value: unknown): CompressionSpan | null {
  if (!isPlainRecord(value)) return null
  const { startSeq, endSeq, summary, createdAt } = value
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
  return { startSeq, endSeq, summary, createdAt }
}

function parseHostAgentMetaRecord(value: unknown): HostAgentMetaRecord | null {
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

function parseArchiveDigestRecord(value: unknown): ArchiveDigestRecord | null {
  if (!isPlainRecord(value)) return null
  const { at, kind, refId, line } = value
  if (
    typeof at !== 'string' ||
    at.length === 0 ||
    (kind !== 'task' && kind !== 'proposal' && kind !== 'cron') ||
    typeof refId !== 'string' ||
    refId.length === 0 ||
    typeof line !== 'string'
  ) {
    return null
  }
  return { at, kind, refId, line }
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
  const resolved = resolve(projectPath)
  // 保护 Windows 盘符根（如 C:\）与 POSIX 根（/）不被剥离尾斜杠
  if (resolved === '/' || /^[a-zA-Z]:[\\/]?$/.test(resolved)) {
    return resolved
  }
  return resolved.replace(/[\\/]+$/, '')
}

export function hostIdForScope(scope: HostAgentScope): string {
  if (scope.kind === 'device') return 'device:self'
  const normalized = normalizeProjectPath(scope.projectPath)
  const hashInput = process.platform === 'win32' ? normalized.toLowerCase() : normalized
  const hash = createHash('sha256').update(hashInput, 'utf8').digest('hex').slice(0, 16)
  return `project:${hash}`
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
  const base = basename(normalizeProjectPath(scope.projectPath)) || scope.projectPath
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
function durableAppendJsonLine(filePath: string, line: string): void {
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
const MAX_TRANSCRIPT_TOOL_CALLS = 64
const MAX_TRANSCRIPT_ERROR_CHARS = 4_000

type TranscriptEntryDraft =
  | {
      at: string
      kind: 'user'
      text: string
      attachments?: Extract<HostAgentTranscriptEntry, { kind: 'user' }>['attachments']
    }
  | { at: string; kind: 'system_event'; source: string; summary: string }
  | {
      at: string
      kind: 'assistant'
      text: string
      reasoning?: string
      toolCalls?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['toolCalls']
      usage?: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>['usage']
      origin: 'user' | 'event'
    }
  | { at: string; kind: 'error'; message: string }

function sanitizeTranscriptDraft(draft: TranscriptEntryDraft): TranscriptEntryDraft {
  if (draft.kind === 'user') {
    return {
      ...draft,
      text: safeSliceChars(draft.text, MAX_TRANSCRIPT_USER_CHARS),
      ...(draft.attachments !== undefined && draft.attachments.length > 0
        ? { attachments: draft.attachments }
        : {}),
    }
  }
  if (draft.kind === 'system_event') {
    const src = safeSliceChars(draft.source.trim(), 64)
    return {
      ...draft,
      source: src.length > 0 ? src : 'system',
      summary: safeSliceChars(draft.summary, MAX_TRANSCRIPT_SYSTEM_SUMMARY_CHARS),
    }
  }
  if (draft.kind === 'error') {
    return { ...draft, message: safeSliceChars(draft.message, MAX_TRANSCRIPT_ERROR_CHARS) }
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
  return {
    ...draft,
    text: safeSliceChars(draft.text, MAX_TRANSCRIPT_ASSISTANT_CHARS),
    ...(boundedReasoning !== undefined ? { reasoning: boundedReasoning } : {}),
    ...(boundedCalls !== undefined ? { toolCalls: boundedCalls } : {}),
  }
}

export class HostAgentStore {
  private readonly baseDir: string
  /** 内存缓存各 hostId 的单调 lastSeq，避免每次 ensureMeta/append 都全量同步读盘和 Zod 解析。 */
  private readonly lastSeqCache = new Map<string, number>()

  constructor(brokerRoot: string) {
    this.baseDir = join(brokerRoot, 'state', 'host-agents')
  }

  dirFor(hostId: string): string {
    return join(this.baseDir, hostDirNameForId(hostId))
  }

  private metaPath(hostId: string): string {
    return join(this.dirFor(hostId), 'meta.json')
  }

  private memoryPath(hostId: string): string {
    return join(this.dirFor(hostId), 'memory.md')
  }

  private transcriptPath(hostId: string): string {
    return join(this.dirFor(hostId), 'transcript.jsonl')
  }

  private compressionsPath(hostId: string): string {
    return join(this.dirFor(hostId), 'compressions.json')
  }

  private archiveDigestPath(hostId: string): string {
    return join(this.dirFor(hostId), 'archive-digest.jsonl')
  }

  private ensureDir(hostId: string): void {
    mkdirSync(this.dirFor(hostId), { recursive: true, mode: 0o700 })
  }

  private maxTranscriptSeq(hostId: string): number {
    const entries = this.readAllTranscript(hostId)
    let max = 0
    for (const entry of entries) {
      if (entry.seq > max) max = entry.seq
    }
    return max
  }

  readMeta(hostId: string): HostAgentMetaRecord | null {
    const file = this.metaPath(hostId)
    if (!existsSync(file)) return null
    try {
      return parseHostAgentMetaRecord(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return null
    }
  }

  /**
   * 获取或初始化权威 Meta，并始终与磁盘 transcript.jsonl 最大 seq 对齐，
   * 防止崩溃/损坏恢复时产生重复或倒退 seq。
   */
  ensureMeta(scope: HostAgentScope, nowIso: string, hostname?: string): HostAgentMetaRecord {
    const normalizedScope: HostAgentScope =
      scope.kind === 'project'
        ? { kind: 'project', projectPath: normalizeProjectPath(scope.projectPath) }
        : { kind: 'device' }
    const hostId = hostIdForScope(normalizedScope)
    const file = this.metaPath(hostId)
    const existing = this.readMeta(hostId)

    if (existing !== null) {
      let knownMax = this.lastSeqCache.get(hostId)
      if (knownMax === undefined) {
        knownMax = Math.max(existing.lastSeq, this.maxTranscriptSeq(hostId))
        this.lastSeqCache.set(hostId, knownMax)
      } else if (existing.lastSeq > knownMax) {
        knownMax = existing.lastSeq
        this.lastSeqCache.set(hostId, knownMax)
      }
      if (knownMax > existing.lastSeq) {
        const reconciled: HostAgentMetaRecord = {
          ...existing,
          lastSeq: knownMax,
          updatedAt: nowIso,
        }
        this.writeMeta(reconciled)
        return reconciled
      }
      return existing
    }

    const transcriptMax = this.maxTranscriptSeq(hostId)
    this.lastSeqCache.set(hostId, transcriptMax)

    if (existsSync(file)) {
      try {
        renameSync(file, `${file}.corrupt.${Date.now()}`)
      } catch {
        // 备份失败仍继续以 transcriptMax 安全重建
      }
    }

    const record: HostAgentMetaRecord = {
      hostId,
      scope: normalizedScope,
      title: defaultTitleForScope(normalizedScope, hostname),
      modelSelection: {},
      lastSeq: transcriptMax,
      compression: emptyCompressionStats(),
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    this.writeMeta(record)
    return record
  }

  writeMeta(meta: HostAgentMetaRecord): void {
    this.ensureDir(meta.hostId)
    atomicWriteJsonSync(this.metaPath(meta.hostId), meta)
  }

  updateMeta(
    scope: HostAgentScope,
    nowIso: string,
    mutate: (current: HostAgentMetaRecord) => HostAgentMetaRecord,
  ): HostAgentMetaRecord {
    const current = this.ensureMeta(scope, nowIso)
    const next = mutate(current)
    const reconciled: HostAgentMetaRecord = {
      ...next,
      lastSeq: Math.max(next.lastSeq, current.lastSeq),
      updatedAt: nowIso,
    }
    this.writeMeta(reconciled)
    return reconciled
  }

  readMemory(hostId: string): string {
    const file = this.memoryPath(hostId)
    if (!existsSync(file)) return ''
    try {
      return safeSliceChars(readFileSync(file, 'utf8').trim(), MAX_HOST_MEMORY_CHARS)
    } catch {
      return ''
    }
  }

  writeMemory(hostId: string, content: string): string {
    const bounded = safeSliceChars(content.trim(), MAX_HOST_MEMORY_CHARS)
    this.ensureDir(hostId)
    atomicWriteFileSync(this.memoryPath(hostId), bounded.length > 0 ? `${bounded}\n` : '')
    return bounded
  }

  appendTranscriptEntry(
    meta: HostAgentMetaRecord,
    draft: TranscriptEntryDraft,
  ): HostAgentTranscriptEntry {
    const latest = this.readMeta(meta.hostId)
    const cachedSeq = this.lastSeqCache.get(meta.hostId)
    const diskMax = cachedSeq !== undefined ? cachedSeq : this.maxTranscriptSeq(meta.hostId)
    const baseSeq = Math.max(meta.lastSeq, latest?.lastSeq ?? 0, diskMax)
    const seq = baseSeq + 1
    const safeDraft = sanitizeTranscriptDraft(draft)
    const entry = hostAgentTranscriptEntrySchema.parse({ seq, ...safeDraft })
    this.ensureDir(meta.hostId)
    durableAppendJsonLine(this.transcriptPath(meta.hostId), JSON.stringify(entry))
    this.lastSeqCache.set(meta.hostId, seq)
    const mergedMeta: HostAgentMetaRecord = {
      ...(latest ?? meta),
      lastSeq: seq,
      updatedAt: entry.at,
    }
    this.writeMeta(mergedMeta)
    meta.lastSeq = seq
    meta.updatedAt = entry.at
    return entry
  }

  readAllTranscript(hostId: string): HostAgentTranscriptEntry[] {
    const file = this.transcriptPath(hostId)
    if (!existsSync(file)) return []
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    const entries: HostAgentTranscriptEntry[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = hostAgentTranscriptEntrySchema.safeParse(JSON.parse(trimmed))
        if (parsed.success) entries.push(parsed.data)
      } catch {
        // 忽略损坏单行，避免阻断恢复
      }
    }
    return entries
  }

  readTranscriptPage(
    hostId: string,
    options: { beforeSeq?: number; afterSeq?: number; limit?: number } = {},
  ): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
    const all = this.readAllTranscript(hostId)
    const rawLimit = options.limit ?? 100
    const safeLimit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100
    const limit = Math.max(1, Math.min(safeLimit, 500))
    if (options.afterSeq !== undefined) {
      const filtered = all.filter(item => item.seq > options.afterSeq!)
      const slice = filtered.slice(0, limit)
      return {
        entries: slice,
        hasMore: filtered.length > slice.length,
      }
    }
    const filtered =
      options.beforeSeq !== undefined ? all.filter(item => item.seq < options.beforeSeq!) : all
    const slice = filtered.slice(-limit)
    return {
      entries: slice,
      hasMore: filtered.length > slice.length,
    }
  }

  readCompressions(hostId: string): CompressionSpan[] {
    const file = this.compressionsPath(hostId)
    if (!existsSync(file)) return []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as unknown
      if (!Array.isArray(parsed)) return []
      const out: CompressionSpan[] = []
      for (const item of parsed) {
        const res = parseCompressionSpan(item)
        if (res !== null) out.push(res)
      }
      return out.sort((a, b) => a.startSeq - b.startSeq)
    } catch {
      return []
    }
  }

  writeCompressions(hostId: string, spans: readonly CompressionSpan[]): void {
    this.ensureDir(hostId)
    const validated: CompressionSpan[] = []
    for (const span of spans) {
      const res = parseCompressionSpan(span)
      if (res !== null) validated.push(res)
    }
    validated.sort((a, b) => a.startSeq - b.startSeq)
    atomicWriteJsonSync(this.compressionsPath(hostId), validated)
  }

  readArchiveDigests(hostId: string): ArchiveDigestRecord[] {
    const file = this.archiveDigestPath(hostId)
    if (!existsSync(file)) return []
    let raw: string
    try {
      raw = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    const out: ArchiveDigestRecord[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      try {
        const parsed = parseArchiveDigestRecord(JSON.parse(trimmed))
        if (parsed !== null) out.push(parsed)
      } catch {
        // 忽略损坏单行
      }
    }
    return out
  }

  appendArchiveDigest(hostId: string, record: ArchiveDigestRecord): ArchiveDigestRecord[] {
    const existing = this.readArchiveDigests(hostId)
    const cleaned = parseArchiveDigestRecord({
      ...record,
      line: safeSliceChars(record.line.replace(/[\r\n]+/g, ' ').trim(), 240),
    })
    if (cleaned === null) return existing
    const existingIdx = existing.findIndex(
      item => item.kind === cleaned.kind && item.refId === cleaned.refId,
    )
    const next = [...existing]
    if (existingIdx >= 0) {
      // 原地更新保持前序稳定，避免重排破坏 Layer 0 Cache 前缀
      next[existingIdx] = cleaned
    } else {
      next.push(cleaned)
    }
    const trimmed = next.slice(-MAX_ARCHIVE_DIGEST_LINES)
    this.ensureDir(hostId)
    atomicWriteFileSync(
      this.archiveDigestPath(hostId),
      `${trimmed.map(item => JSON.stringify(item)).join('\n')}\n`,
    )
    return trimmed
  }
}
