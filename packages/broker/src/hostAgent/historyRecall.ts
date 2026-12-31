import type { HostAgentTranscriptEntry } from '@starhive/protocol'

import { scanTranscriptReverse } from './transcriptReader.js'

const DEFAULT_STREAM_SEARCH_MAX_SCAN_ENTRIES = 20_000

const KEY_TOOL_ARG_FIELDS = [
  'chatId',
  'jobId',
  'title',
  'projectPath',
  'deviceId',
  'requestId',
  'kind',
  'decision',
  'status',
  'query',
  'startSeq',
  'endSeq',
  'name',
] as const

const MAX_ARG_VALUE_CHARS = 48
const MAX_FORMATTED_ARGS_CHARS = 120
const DEFAULT_READ_HISTORY_MAX_ENTRIES = 40
const DEFAULT_READ_HISTORY_MAX_CHARS = 10_000
const MAX_SNIPPET_CHARS = 240

/**
 * 从工具调用的 inputJson 中提取关键业务入参（如 chatId、title 等），
 * 返回紧凑的 `k=v, ...` 摘要，便于历史投影和确定性摘要保留操作对象上下文。
 */
export function extractKeyToolArgs(inputJson: string): string {
  const trimmed = inputJson.trim()
  if (trimmed.length === 0 || trimmed === '{}') return ''
  let parsed: unknown
  try {
    parsed = JSON.parse(trimmed)
  } catch {
    return ''
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return ''
  const record = parsed as Record<string, unknown>
  const parts: string[] = []
  let totalLen = 0
  for (const field of KEY_TOOL_ARG_FIELDS) {
    const raw = record[field]
    if (raw === undefined || raw === null) continue
    let val: string
    if (typeof raw === 'string') {
      val = raw.replace(/[\r\n]+/g, ' ').trim()
      if (val.length === 0) continue
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      val = String(raw)
    } else {
      continue
    }
    if (val.length > MAX_ARG_VALUE_CHARS) {
      val = `${val.slice(0, MAX_ARG_VALUE_CHARS - 1)}…`
    }
    const piece = `${field}=${val}`
    const added = parts.length > 0 ? piece.length + 2 : piece.length
    if (totalLen + added > MAX_FORMATTED_ARGS_CHARS) break
    parts.push(piece)
    totalLen += added
  }
  return parts.join(', ')
}

export interface ReadHistoryEntryView {
  seq: number
  at: string
  kind: HostAgentTranscriptEntry['kind']
  text: string
  toolCalls?: Array<{
    name: string
    args?: string
    outputSnippet?: string
    isError?: boolean
  }>
}

export interface ReadHistoryResult {
  startSeq: number
  endSeq: number
  entries: ReadHistoryEntryView[]
  truncated: boolean
  nextStartSeq?: number
}

function formatEntryForRead(entry: HostAgentTranscriptEntry): ReadHistoryEntryView {
  if (entry.kind === 'user') {
    return { seq: entry.seq, at: entry.at, kind: 'user', text: entry.text.slice(0, 2000) }
  }
  if (entry.kind === 'system_event') {
    return {
      seq: entry.seq,
      at: entry.at,
      kind: 'system_event',
      text: `[${entry.source}] ${entry.summary.slice(0, 1000)}`,
    }
  }
  if (entry.kind === 'error') {
    return { seq: entry.seq, at: entry.at, kind: 'error', text: entry.message.slice(0, 1000) }
  }
  const toolCalls = entry.toolCalls?.map(call => {
    const args = extractKeyToolArgs(call.inputJson)
    const outputSnippet =
      call.outputText !== undefined
        ? call.outputText.replace(/[\r\n]+/g, ' ').slice(0, 400)
        : undefined
    return {
      name: call.name,
      ...(args.length > 0 ? { args } : {}),
      ...(outputSnippet !== undefined && outputSnippet.length > 0 ? { outputSnippet } : {}),
      ...(call.isError ? { isError: true } : {}),
    }
  })
  return {
    seq: entry.seq,
    at: entry.at,
    kind: 'assistant',
    text: entry.text.slice(0, 2000),
    ...(toolCalls !== undefined && toolCalls.length > 0 ? { toolCalls } : {}),
  }
}

/**
 * 按消息序号区间 [startSeq..endSeq] 从磁盘 transcript 读取原文，带条数与字符上限保护。
 */
export function readTranscriptHistory(
  entries: readonly HostAgentTranscriptEntry[],
  startSeq: number,
  endSeq: number,
  options: { maxEntries?: number; maxChars?: number } = {},
): ReadHistoryResult {
  const maxEntries = Math.max(1, options.maxEntries ?? DEFAULT_READ_HISTORY_MAX_ENTRIES)
  const maxChars = Math.max(512, options.maxChars ?? DEFAULT_READ_HISTORY_MAX_CHARS)
  const inRange = entries.filter(item => item.seq >= startSeq && item.seq <= endSeq)

  const out: ReadHistoryEntryView[] = []
  let usedChars = 0
  let truncated = false
  let nextStartSeq: number | undefined

  for (let i = 0; i < inRange.length; i += 1) {
    const raw = inRange[i]!
    const view = formatEntryForRead(raw)
    const serializedLen = JSON.stringify(view).length
    if (out.length >= maxEntries || (out.length > 0 && usedChars + serializedLen > maxChars)) {
      truncated = true
      nextStartSeq = raw.seq
      break
    }
    out.push(view)
    usedChars += serializedLen
  }

  return {
    startSeq,
    endSeq,
    entries: out,
    truncated,
    ...(nextStartSeq !== undefined ? { nextStartSeq } : {}),
  }
}

interface SearchTerms {
  normalizedQuery: string
  tokens: string[]
  cjkBigrams: string[]
}

function isCjkChar(code: number): boolean {
  return code >= 0x4e00 && code <= 0x9fff
}

function parseSearchTerms(query: string): SearchTerms {
  const normalizedQuery = query.trim().toLowerCase()
  if (normalizedQuery.length === 0) {
    return { normalizedQuery: '', tokens: [], cjkBigrams: [] }
  }
  const rawTokens = normalizedQuery
    .split(/[\s,，。；;、/\\|()（）[\]【】:：]+/)
    .map(t => t.trim())
    .filter(t => t.length > 0)
  const tokens = [...new Set(rawTokens)].slice(0, 12)

  const bigramSet = new Set<string>()
  for (const tok of tokens) {
    let run = ''
    for (let i = 0; i < tok.length; i += 1) {
      if (isCjkChar(tok.charCodeAt(i))) {
        run += tok[i]!
      } else {
        if (run.length >= 2) {
          for (let j = 0; j < run.length - 1 && bigramSet.size < 24; j += 1) {
            bigramSet.add(run.slice(j, j + 2))
          }
        }
        run = ''
      }
    }
    if (run.length >= 2) {
      for (let j = 0; j < run.length - 1 && bigramSet.size < 24; j += 1) {
        bigramSet.add(run.slice(j, j + 2))
      }
    }
  }
  return { normalizedQuery, tokens, cjkBigrams: [...bigramSet] }
}

interface ScoredMatch {
  entry: HostAgentTranscriptEntry
  score: number
  primaryText: string
  matchedTools: string[]
  firstMatchTerm: string
}

function scoreText(lowerText: string, terms: SearchTerms): { score: number; firstTerm: string } {
  let score = 0
  let firstTerm = ''

  if (terms.normalizedQuery.length >= 2 && lowerText.includes(terms.normalizedQuery)) {
    score += 12
    firstTerm = terms.normalizedQuery
  }

  let matchedTokens = 0
  for (const tok of terms.tokens) {
    if (lowerText.includes(tok)) {
      matchedTokens += 1
      score += tok.length >= 3 ? 4 : 3
      if (firstTerm.length === 0) firstTerm = tok
    }
  }
  if (terms.tokens.length > 1 && matchedTokens === terms.tokens.length) {
    score += 6
  }

  if (matchedTokens === 0 && terms.cjkBigrams.length > 0) {
    let matchedBigrams = 0
    for (const bg of terms.cjkBigrams) {
      if (lowerText.includes(bg)) {
        matchedBigrams += 1
        if (firstTerm.length === 0) firstTerm = bg
      }
    }
    const minNeeded =
      terms.cjkBigrams.length === 1 ? 1 : Math.max(2, Math.ceil(terms.cjkBigrams.length * 0.4))
    if (matchedBigrams >= minNeeded) {
      score += matchedBigrams * 2
    }
  }

  return { score, firstTerm }
}

function buildFocusedSnippet(text: string, term: string, maxChars = MAX_SNIPPET_CHARS): string {
  const flat = text.replace(/[\r\n]+/g, ' ').trim()
  if (flat.length <= maxChars) return flat
  if (term.length === 0) return `${flat.slice(0, maxChars - 1)}…`
  const idx = flat.toLowerCase().indexOf(term.toLowerCase())
  if (idx < 0) return `${flat.slice(0, maxChars - 1)}…`
  const contextBefore = Math.floor(maxChars * 0.3)
  const start = Math.max(0, idx - contextBefore)
  const end = Math.min(flat.length, start + maxChars)
  const prefix = start > 0 ? '…' : ''
  const suffix = end < flat.length ? '…' : ''
  return `${prefix}${flat.slice(start, end)}${suffix}`
}

function entryMatchesProjectPath(
  e: HostAgentTranscriptEntry,
  projLower: string | undefined,
): boolean {
  if (projLower === undefined || projLower.length === 0) return true
  return (
    (e.kind === 'system_event' && e.projectPath?.toLowerCase() === projLower) ||
    (e.kind === 'user' && e.replyTo?.taskRef?.projectPath.toLowerCase() === projLower) ||
    (e.kind === 'assistant' &&
      (e.relatedTasks?.some(t => t.projectPath.toLowerCase() === projLower) ?? false)) ||
    JSON.stringify(e).toLowerCase().includes(projLower)
  )
}

function filterByProjectPath(
  entries: readonly HostAgentTranscriptEntry[],
  projectPath?: string,
): readonly HostAgentTranscriptEntry[] {
  const projLower = projectPath?.trim().toLowerCase()
  if (projLower === undefined || projLower.length === 0) return entries
  return entries.filter(e => entryMatchesProjectPath(e, projLower))
}

function entryMainText(entry: HostAgentTranscriptEntry): string {
  if (entry.kind === 'user') {
    return `${entry.text} ${entry.replyTo?.quotedExcerpt ?? ''} ${entry.replyTo?.taskRef?.title ?? ''}`.trim()
  }
  if (entry.kind === 'system_event') {
    return `[${entry.source}${entry.projectPath ? ` ${entry.projectPath}` : ''}] ${entry.summary}`
  }
  if (entry.kind === 'assistant') return entry.text
  return entry.message
}

function scoreEntry(entry: HostAgentTranscriptEntry, terms: SearchTerms): ScoredMatch | null {
  const mainText = entryMainText(entry)
  const mainRes = scoreText(mainText.toLowerCase(), terms)
  let totalScore = mainRes.score
  let firstMatchTerm = mainRes.firstTerm
  let primaryText = mainText
  const matchedTools: string[] = []

  if (entry.kind === 'assistant' && entry.toolCalls !== undefined) {
    for (const call of entry.toolCalls) {
      const toolBlob = `${call.name} ${call.inputJson.slice(0, 2000)} ${(call.outputText ?? '').slice(0, 4000)}`
      const toolRes = scoreText(toolBlob.toLowerCase(), terms)
      if (toolRes.score > 0) {
        totalScore += toolRes.score
        const args = extractKeyToolArgs(call.inputJson)
        const label = args.length > 0 ? `${call.name}(${args})` : call.name
        matchedTools.push(label)
        if (firstMatchTerm.length === 0) {
          firstMatchTerm = toolRes.firstTerm
          primaryText = `${label}: ${toolBlob}`
        } else if (mainRes.score === 0) {
          primaryText = `${label}: ${toolBlob}`
        }
      }
    }
  }

  if (totalScore <= 0) return null
  return {
    entry,
    score: totalScore,
    primaryText,
    matchedTools,
    firstMatchTerm,
  }
}

function rankMatches(
  entries: readonly HostAgentTranscriptEntry[],
  query: string,
  limit: number,
  projectPath?: string,
): ScoredMatch[] {
  const safeLimit = Number.isFinite(limit) ? Math.floor(limit) : 10
  if (safeLimit <= 0) return []
  const cappedLimit = Math.min(safeLimit, 100)
  const filtered = filterByProjectPath(entries, projectPath)

  const terms = parseSearchTerms(query)
  if (terms.tokens.length === 0) {
    return filtered.slice(-cappedLimit).map(entry => ({
      entry,
      score: 1,
      primaryText: entryMainText(entry),
      matchedTools: [],
      firstMatchTerm: '',
    }))
  }

  const scored: ScoredMatch[] = []
  for (const entry of filtered) {
    const m = scoreEntry(entry, terms)
    if (m !== null) scored.push(m)
  }

  scored.sort((a, b) => b.score - a.score || b.entry.seq - a.entry.seq)
  return scored.slice(0, cappedLimit)
}

export interface HistorySearchHit {
  seq: number
  at: string
  kind: HostAgentTranscriptEntry['kind']
  score: number
  snippet: string
  matchedTools?: string[]
}

function toHistorySearchHit(m: ScoredMatch): HistorySearchHit {
  return {
    seq: m.entry.seq,
    at: m.entry.at,
    kind: m.entry.kind,
    score: m.score,
    snippet: buildFocusedSnippet(m.primaryText, m.firstMatchTerm),
    ...(m.matchedTools.length > 0 ? { matchedTools: m.matchedTools.slice(0, 6) } : {}),
  }
}

/**
 * 基于 `scanTranscriptReverse` 的逆向分块流式检索：
 * - 逐 64KB 分块逆向扫描并仅在内存中维护 Top-K 命中，彻底消除长会话同步全量读盘阻塞；
 * - 空查询直接取尾部 `limit` 条即刻停止读盘；关键词查询支持高置信早停与最大扫描上限保护。
 */
export function searchTranscriptFileSnippets(
  filePath: string,
  query: string,
  options?: {
    limit?: number
    projectPath?: string
    maxScannedEntries?: number
    chunkBytes?: number
  },
): HistorySearchHit[] {
  const rawLimit = options?.limit ?? 8
  const safeLimit = Number.isFinite(rawLimit) ? Math.floor(rawLimit) : 8
  if (safeLimit <= 0) return []
  const cappedLimit = Math.min(safeLimit, 100)
  const projLower = options?.projectPath?.trim().toLowerCase()
  const maxScanned = Math.max(
    cappedLimit,
    Math.floor(options?.maxScannedEntries ?? DEFAULT_STREAM_SEARCH_MAX_SCAN_ENTRIES),
  )
  const terms = parseSearchTerms(query)

  if (terms.tokens.length === 0) {
    const recentRev: ScoredMatch[] = []
    let scanned = 0
    scanTranscriptReverse(
      filePath,
      entry => {
        scanned += 1
        if (entryMatchesProjectPath(entry, projLower)) {
          recentRev.push({
            entry,
            score: 1,
            primaryText: entryMainText(entry),
            matchedTools: [],
            firstMatchTerm: '',
          })
          if (recentRev.length >= cappedLimit) return true
        }
        return scanned >= maxScanned
      },
      options?.chunkBytes,
    )
    return recentRev.reverse().map(toHistorySearchHit)
  }

  const topMatches: ScoredMatch[] = []
  const insertTopK = (match: ScoredMatch): void => {
    let idx = topMatches.length
    while (idx > 0) {
      const prev = topMatches[idx - 1]!
      if (prev.score > match.score || (prev.score === match.score && prev.entry.seq >= match.entry.seq)) {
        break
      }
      idx -= 1
    }
    if (idx < cappedLimit) {
      topMatches.splice(idx, 0, match)
      if (topMatches.length > cappedLimit) topMatches.pop()
    }
  }

  let scanned = 0
  scanTranscriptReverse(
    filePath,
    entry => {
      scanned += 1
      if (entryMatchesProjectPath(entry, projLower)) {
        const match = scoreEntry(entry, terms)
        if (match !== null) insertTopK(match)
      }
      return scanned >= maxScanned
    },
    options?.chunkBytes,
  )
  return topMatches.map(toHistorySearchHit)
}

/** 按相关性检索磁盘 transcript 并返回精简命中片段（供 search_history 工具使用，避免大文本撑爆上下文）。 */
export function searchTranscriptHistorySnippets(
  entries: readonly HostAgentTranscriptEntry[],
  query: string,
  limit = 8,
  projectPath?: string,
): HistorySearchHit[] {
  return rankMatches(entries, query, limit, projectPath).map(toHistorySearchHit)
}

/** 按关键词（支持中文子串/OR 打分、toolCalls 扫描与可选 projectPath 过滤）从磁盘完整 transcript 召回历史条目。 */
export function searchTranscriptHistory(
  entries: readonly HostAgentTranscriptEntry[],
  query: string,
  limit = 10,
  projectPath?: string,
): HostAgentTranscriptEntry[] {
  return rankMatches(entries, query, limit, projectPath)
    .map(m => m.entry)
    .sort((a, b) => a.seq - b.seq)
}
