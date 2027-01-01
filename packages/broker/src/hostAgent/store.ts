import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'

import {
  MAX_HOST_MEMORY_CHARS,
  hostAgentTranscriptEntrySchema,
  type HostAgentScope,
  type HostAgentTranscriptEntry,
  type ModelProtocol,
} from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { searchTranscriptFileSnippets, type HistorySearchHit } from './historyRecall.js'
import {
  appendWireTurnToFile,
  pruneWireJournalForCompressionsInFile,
  readWireJournalFromFile,
  writeWireJournalToFile,
  type HostWireTurnRecord,
} from './wireJournal.js'
import {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  LAYER0_ARCHIVE_DIGEST_COUNT,
  LAYER2_ARCHIVE_DIGEST_COUNT,
  MAX_ARCHIVE_DIGEST_LINES,
  defaultTitleForScope,
  durableAppendJsonLine,
  emptyCompressionStats,
  hostDirNameForId,
  hostIdForScope,
  listLegacyProjectHostDirs,
  normalizeProjectPath,
  parseArchiveDigestRecord,
  parseCompressionSpan,
  parseHostAgentMetaRecord,
  parseShadowSummaries,
  parseTranscriptJsonlFile,
  projectPathHash,
  safeSliceChars,
  sanitizeTranscriptDraft,
  parseHostCacheDiagnostics,
  readLatestAssistantTranscriptEntry,
  readTranscriptAroundSeqFromFile,
  readTranscriptEntryBySeqFromFile,
  readTranscriptRangeFromFile,
  readTranscriptSinceSeqFromFile,
  readTranscriptTailPage,
  recordHostShadowSummaryHit,
  resetHostCacheDiagnosticsCalibration,
  resetHostCacheDiagnosticsConsecutiveZero,
  resolveAdaptiveSoftBudgetTokens,
  updateHostCacheDiagnostics,
  type ArchiveDigestRecord,
  type CompressionSpan,
  type HostAgentMetaRecord,
  type HostCacheDiagnostics,
  type ShadowSummaryEntry,
  type TokenCalibrationSample,
  type TranscriptEntryDraft,
} from './storeHelpers.js'

export {
  DEFAULT_HARD_BUDGET_TOKENS,
  DEFAULT_SOFT_BUDGET_TOKENS,
  DEVICE_HOST_ID,
  DEVICE_HOST_SCOPE,
  LAYER0_ARCHIVE_DIGEST_COUNT,
  LAYER2_ARCHIVE_DIGEST_COUNT,
  MAX_ARCHIVE_DIGEST_LINES,
  defaultTitleForScope,
  emptyCompressionStats,
  hostDirNameForId,
  hostIdForScope,
  normalizeProjectPath,
  projectPathHash,
  resolveAdaptiveSoftBudgetTokens,
  safeSliceChars,
}
export type { ArchiveDigestRecord, CompressionSpan, HostAgentMetaRecord, TranscriptEntryDraft }

export interface LegacyTranscriptArchive {
  hostId: string
  projectPath?: string
  entries: HostAgentTranscriptEntry[]
}

export class HostAgentStore {
  readonly baseDir: string
  /** 内存缓存各 hostId 的单调 lastSeq，避免每次 ensureMeta/append 都全量同步读盘和 Zod 解析。 */
  private readonly lastSeqCache = new Map<string, number>()

  constructor(brokerRoot: string, baseDirOverride?: string) {
    this.baseDir = baseDirOverride ?? join(brokerRoot, 'state', 'host-agents')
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

  projectMemoryDir(): string {
    return join(this.dirFor(DEVICE_HOST_ID), 'projects')
  }

  projectMemoryPath(projectPath: string): string {
    return join(this.projectMemoryDir(), `${projectPathHash(projectPath)}.memory.md`)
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

  private cacheDiagnosticsPath(hostId: string): string {
    return join(this.dirFor(hostId), 'cache-diagnostics.json')
  }

  private wireJournalPath(hostId: string): string {
    return join(this.dirFor(hostId), 'wire-journal.jsonl')
  }

  private shadowSummariesPath(hostId: string): string {
    return join(this.dirFor(hostId), 'shadow-summaries.json')
  }

  private ensureDir(hostId: string): void {
    mkdirSync(this.dirFor(hostId), { recursive: true, mode: 0o700 })
  }

  private maxTranscriptSeq(hostId: string): number {
    const tail = readTranscriptTailPage(this.transcriptPath(hostId), 1)
    const last = tail.entries[tail.entries.length - 1]
    if (last !== undefined) return last.seq
    return 0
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

  readProjectMemory(projectPath: string): string {
    const file = this.projectMemoryPath(projectPath)
    if (!existsSync(file)) return ''
    try {
      return safeSliceChars(readFileSync(file, 'utf8').trim(), MAX_HOST_MEMORY_CHARS)
    } catch {
      return ''
    }
  }

  writeProjectMemory(projectPath: string, content: string): string {
    const bounded = safeSliceChars(content.trim(), MAX_HOST_MEMORY_CHARS)
    mkdirSync(this.projectMemoryDir(), { recursive: true, mode: 0o700 })
    atomicWriteFileSync(this.projectMemoryPath(projectPath), bounded.length > 0 ? `${bounded}\n` : '')
    return bounded
  }

  /** 安全追加提案规则到对应作用域的 memory.md（幂等防重，不覆盖已有记忆）。 */
  appendScopedMemoryBlock(
    scope: HostAgentScope,
    heading: string,
    body: string,
    userNote?: string,
  ): string {
    const existing =
      scope.kind === 'project'
        ? this.readProjectMemory(scope.projectPath)
        : this.readMemory(DEVICE_HOST_ID)
    if (existing.includes(heading)) return existing
    const noteLine =
      userNote !== undefined && userNote.trim().length > 0 ? `\n- 备注：${userNote.trim()}` : ''
    const block = `${heading}\n${body.trim()}${noteLine}`
    const next = existing.trim().length > 0 ? `${existing.trim()}\n\n${block}` : block
    return scope.kind === 'project'
      ? this.writeProjectMemory(scope.projectPath, next)
      : this.writeMemory(DEVICE_HOST_ID, next)
  }

  listProjectMemories(managedProjects: readonly string[]): Record<string, string> {
    const out: Record<string, string> = {}
    const seen = new Set<string>()
    for (const raw of managedProjects) {
      const norm = normalizeProjectPath(raw)
      if (seen.has(norm)) continue
      seen.add(norm)
      const content = this.readProjectMemory(norm)
      if (content.length > 0) out[norm] = content
    }
    return out
  }

  /** 读取设备全局记忆与指定项目记忆的合并文本（供项目级 Cron Scout 与项目上下文增强使用）。 */
  readCombinedMemory(projectPath?: string): string {
    const globalMem = this.readMemory(DEVICE_HOST_ID).trim()
    const projMem = projectPath !== undefined ? this.readProjectMemory(projectPath).trim() : ''
    if (globalMem.length > 0 && projMem.length > 0) {
      return `### 设备全局规范\n${globalMem}\n\n### 项目专属规范 (${normalizeProjectPath(projectPath!)})\n${projMem}`
    }
    return projMem.length > 0 ? projMem : globalMem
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
    return parseTranscriptJsonlFile(this.transcriptPath(hostId))
  }

  readTranscriptEntryBySeq(hostId: string, seq: number): HostAgentTranscriptEntry | null {
    return readTranscriptEntryBySeqFromFile(this.transcriptPath(hostId), seq)
  }

  readLatestAssistantEntry(
    hostId: string,
    minAfterSeq = 0,
  ): Extract<HostAgentTranscriptEntry, { kind: 'assistant' }> | null {
    return readLatestAssistantTranscriptEntry(
      this.transcriptPath(hostId),
      Math.max(0, Math.floor(minAfterSeq)),
    )
  }

  /** 尾部逆向读取 seq > afterSeq 的记录（用于跳过已被连续压缩段覆盖的历史原始行）。 */
  readTranscriptSinceSeq(hostId: string, afterSeq: number): HostAgentTranscriptEntry[] {
    return readTranscriptSinceSeqFromFile(this.transcriptPath(hostId), afterSeq).entries
  }

  /** 尾部逆向读取区间 [startSeq..endSeq] 的记录（供 read_history 与增量摘要使用）。 */
  readTranscriptRange(
    hostId: string,
    startSeq: number,
    endSeq: number,
  ): HostAgentTranscriptEntry[] {
    return readTranscriptRangeFromFile(this.transcriptPath(hostId), startSeq, endSeq)
  }

  readTranscriptPage(
    hostId: string,
    options: { beforeSeq?: number; afterSeq?: number; aroundSeq?: number; minAfterSeq?: number; limit?: number } = {},
  ): { entries: HostAgentTranscriptEntry[]; hasMore: boolean } {
    const rawLimit = options.limit ?? 100
    const safeLimit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 100
    const limit = Math.max(1, Math.min(safeLimit, 500))
    const minAfterSeq = Math.max(0, Math.floor(options.minAfterSeq ?? 0))
    const file = this.transcriptPath(hostId)
    if (options.aroundSeq !== undefined) {
      return readTranscriptAroundSeqFromFile(file, options.aroundSeq, limit, undefined, minAfterSeq)
    }
    if (options.afterSeq !== undefined) {
      return readTranscriptSinceSeqFromFile(file, Math.max(options.afterSeq, minAfterSeq), limit)
    }
    return readTranscriptTailPage(file, limit, options.beforeSeq, undefined, minAfterSeq)
  }

  /** 逆向分块流式检索磁盘 transcript（替代同步全量 readAllTranscript，避免长会话主线程阻塞）。 */
  searchTranscriptSnippets(
    hostId: string,
    query: string,
    options?: { limit?: number; projectPath?: string; maxScannedEntries?: number },
  ): HistorySearchHit[] {
    return searchTranscriptFileSnippets(this.transcriptPath(hostId), query, options)
  }

  /** 只读流式扫描迁移前遗留的旧项目 Host Agent transcript，供 search_history 跨历史召回。 */
  searchLegacyProjectTranscriptSnippets(
    query: string,
    limit: number,
    projectPathFilter?: string,
  ): Array<{ legacyProject?: string; hit: HistorySearchHit }> {
    if (limit <= 0) return []
    const out: Array<{ legacyProject?: string; hit: HistorySearchHit }> = []
    for (const item of listLegacyProjectHostDirs(this.baseDir, projectPathFilter)) {
      if (out.length >= limit) break
      const found = searchTranscriptFileSnippets(join(item.dir, 'transcript.jsonl'), query, {
        limit: limit - out.length,
      })
      for (const hit of found) {
        out.push({ ...(item.projectPath !== undefined ? { legacyProject: item.projectPath } : {}), hit })
      }
    }
    return out
  }

  /** 只读扫描迁移前遗留的旧项目 Host Agent transcript。 */
  readLegacyProjectTranscripts(projectPathFilter?: string): LegacyTranscriptArchive[] {
    const archives: LegacyTranscriptArchive[] = []
    for (const item of listLegacyProjectHostDirs(this.baseDir, projectPathFilter)) {
      const entries = parseTranscriptJsonlFile(join(item.dir, 'transcript.jsonl'))
      if (entries.length > 0) {
        archives.push({
          hostId: item.hostId,
          ...(item.projectPath !== undefined ? { projectPath: item.projectPath } : {}),
          entries,
        })
      }
    }
    return archives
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

  readCacheDiagnostics(hostId: string): HostCacheDiagnostics | null {
    const file = this.cacheDiagnosticsPath(hostId)
    if (!existsSync(file)) return null
    try {
      return parseHostCacheDiagnostics(JSON.parse(readFileSync(file, 'utf8')))
    } catch {
      return null
    }
  }

  recordCacheUsage(
    hostId: string,
    sample: {
      inputTokens?: number
      cacheReadTokens?: number
      cacheWriteTokens?: number
      routeProtocol?: ModelProtocol
      at: string
      calibrationSample?: TokenCalibrationSample
      step1CacheReadTokens?: number
      prunedToolResults?: number
    },
  ): HostCacheDiagnostics {
    const next = updateHostCacheDiagnostics(this.readCacheDiagnostics(hostId), sample)
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.cacheDiagnosticsPath(hostId), next)
    return next
  }

  /** 清空上下文时重置连续 0 命中计数、Token 校准偏置与热窗时钟。 */
  resetCacheDiagnosticsZeroStreak(hostId: string, at: string): void {
    const next = resetHostCacheDiagnosticsConsecutiveZero(this.readCacheDiagnostics(hostId), at)
    if (next === null) return
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.cacheDiagnosticsPath(hostId), next)
  }

  /** 切换模型时重置 Token 估算实测校准系数与热窗时钟。 */
  resetTokenCalibration(hostId: string, at: string): void {
    const next = resetHostCacheDiagnosticsCalibration(this.readCacheDiagnostics(hostId), at)
    if (next === null) return
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.cacheDiagnosticsPath(hostId), next)
  }

  /** 记录 Shadow Pre-Summary 原子切换命中次数（可选累计前缀对齐命中数）。 */
  recordShadowSummaryHit(
    hostId: string,
    at: string,
    hits = 1,
    alignedHits = 0,
  ): HostCacheDiagnostics {
    const next = recordHostShadowSummaryHit(
      this.readCacheDiagnostics(hostId),
      at,
      hits,
      alignedHits,
    )
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.cacheDiagnosticsPath(hostId), next)
    return next
  }

  readShadowSummaries(hostId: string): ShadowSummaryEntry[] {
    const file = this.shadowSummariesPath(hostId)
    if (!existsSync(file)) return []
    try { return parseShadowSummaries(JSON.parse(readFileSync(file, 'utf8'))) } catch { return [] }
  }

  writeShadowSummaries(hostId: string, entries: readonly ShadowSummaryEntry[]): void {
    this.ensureDir(hostId)
    atomicWriteJsonSync(this.shadowSummariesPath(hostId), parseShadowSummaries(entries))
  }

  clearShadowSummaries(hostId: string): void {
    this.writeShadowSummaries(hostId, [])
  }

  readWireJournal(hostId: string): HostWireTurnRecord[] {
    return readWireJournalFromFile(this.wireJournalPath(hostId))
  }

  appendWireTurn(hostId: string, record: HostWireTurnRecord): void {
    this.ensureDir(hostId)
    appendWireTurnToFile(this.wireJournalPath(hostId), record)
  }

  pruneWireJournalForCompressions(
    hostId: string,
    spans: readonly CompressionSpan[],
    activeSpanStartSeq = 0,
  ): { removed: number; remaining: number } {
    return pruneWireJournalForCompressionsInFile(
      this.wireJournalPath(hostId),
      spans,
      activeSpanStartSeq,
    )
  }

  clearWireJournal(hostId: string): void {
    this.ensureDir(hostId)
    writeWireJournalToFile(this.wireJournalPath(hostId), [])
  }
}
