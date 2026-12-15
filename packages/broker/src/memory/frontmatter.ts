import {
  MEMORY_TOPIC_MAX_BYTES,
  MEMORY_TOPIC_ORIGINS,
  type MemoryTopicOrigin,
  type MemoryTopicRecord,
} from '@starhive/protocol'

const VALID_ORIGINS = new Set<string>(MEMORY_TOPIC_ORIGINS)

function escapeYamlScalar(value: string): string {
  const singleLine = value.replace(/[\r\n]+/g, ' ').trim()
  if (
    singleLine.length === 0 ||
    /^['"\s]|['"\s]$/.test(singleLine) ||
    /[:#[\]{},&*!|>%@`]/.test(singleLine) ||
    /^(true|false|null|~|\d+(\.\d+)?)$/i.test(singleLine)
  ) {
    return JSON.stringify(singleLine)
  }
  return singleLine
}

function unescapeYamlScalar(raw: string): string {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed) as unknown
      if (typeof parsed === 'string') return parsed
    } catch {
      return trimmed.slice(1, -1)
    }
  }
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/g, "'")
  }
  return trimmed
}

function truncateUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text
  if (maxBytes <= 0) return ''
  let low = 0
  let high = text.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(text.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return text.slice(0, low)
}

function deriveSummaryFromBody(body: string, fallbackTitle: string): string {
  const firstLine = body
    .split(/\r?\n/)
    .map(l => l.replace(/^#+\s*/, '').replace(/^[-*+]\s+/, '').trim())
    .find(l => l.length > 0)
  const candidate = firstLine ?? fallbackTitle
  return candidate.length > 160 ? `${candidate.slice(0, 159)}…` : candidate
}

/**
 * 解析 L1 Topic Markdown 文档（轻量零依赖 Frontmatter 解析器）。
 * 若缺失或损坏 frontmatter，安全兜底保留正文而不抛异常。
 */
export function parseTopicDocument(
  raw: string,
  slug: string,
  fallbackDate = new Date().toISOString().slice(0, 10),
): MemoryTopicRecord {
  const normalized = raw.replace(/\r\n/g, '\n')
  const bytes = Buffer.byteLength(raw, 'utf8')
  let frontmatterBlock = ''
  let body = normalized

  if (normalized.startsWith('---\n')) {
    const endIdx = normalized.indexOf('\n---\n', 4)
    if (endIdx !== -1) {
      frontmatterBlock = normalized.slice(4, endIdx)
      body = normalized.slice(endIdx + 5).trim()
    } else if (normalized.endsWith('\n---')) {
      frontmatterBlock = normalized.slice(4, normalized.length - 4)
      body = ''
    }
  }

  const fields = new Map<string, string>()
  for (const line of frontmatterBlock.split('\n')) {
    const colonIdx = line.indexOf(':')
    if (colonIdx <= 0) continue
    const key = line.slice(0, colonIdx).trim()
    const val = line.slice(colonIdx + 1).trim()
    if (key.length > 0) fields.set(key, val)
  }

  const rawTitle = fields.get('title')
  const title = (rawTitle !== undefined ? unescapeYamlScalar(rawTitle) : '').trim() || slug

  const rawSummary = fields.get('summary')
  const summary =
    (rawSummary !== undefined ? unescapeYamlScalar(rawSummary) : '').trim() ||
    deriveSummaryFromBody(body, title)

  const rawOrigin = fields.get('origin')
  const originCandidate = rawOrigin !== undefined ? unescapeYamlScalar(rawOrigin) : ''
  const origin: MemoryTopicOrigin = VALID_ORIGINS.has(originCandidate)
    ? (originCandidate as MemoryTopicOrigin)
    : 'inferred'

  const rawConfidence = fields.get('confidence')
  const parsedConf = rawConfidence !== undefined ? Number(unescapeYamlScalar(rawConfidence)) : Number.NaN
  const confidence = Number.isFinite(parsedConf) ? Math.max(0, Math.min(1, parsedConf)) : 0.8

  const rawUpdatedAt = fields.get('updated_at') ?? fields.get('updatedAt')
  const updatedAt = (rawUpdatedAt !== undefined ? unescapeYamlScalar(rawUpdatedAt) : '').trim() || fallbackDate

  const rawTtl = fields.get('ttl_days') ?? fields.get('ttlDays')
  let ttlDays: number | null = null
  if (rawTtl !== undefined) {
    const cleanedTtl = unescapeYamlScalar(rawTtl).toLowerCase()
    if (cleanedTtl !== 'null' && cleanedTtl !== '' && cleanedTtl !== '~') {
      const n = Number(cleanedTtl)
      if (Number.isInteger(n) && n > 0) ttlDays = n
    }
  }

  return {
    slug,
    title: title.slice(0, 120),
    summary: summary.slice(0, 300),
    origin,
    confidence,
    updatedAt: updatedAt.slice(0, 32),
    ttlDays,
    bytes,
    body,
  }
}

export interface SerializeTopicInput {
  title: string
  summary: string
  origin: MemoryTopicOrigin
  confidence: number
  updatedAt: string
  ttlDays: number | null
  body: string
}

/**
 * 将 Topic 元数据与正文序列化为标准 Frontmatter + Markdown，
 * 并强制限制总字节数 ≤ `maxBytes`（默认 4096 bytes）。
 */
export function serializeTopicDocument(
  input: SerializeTopicInput,
  maxBytes = MEMORY_TOPIC_MAX_BYTES,
): string {
  const confidence = Math.max(0, Math.min(1, Math.round(input.confidence * 100) / 100))
  const headerLines = [
    '---',
    `title: ${escapeYamlScalar(input.title.slice(0, 120))}`,
    `summary: ${escapeYamlScalar(input.summary.slice(0, 300))}`,
    `origin: ${input.origin}`,
    `confidence: ${confidence}`,
    `updated_at: ${escapeYamlScalar(input.updatedAt.slice(0, 32))}`,
    `ttl_days: ${input.ttlDays === null ? 'null' : String(input.ttlDays)}`,
    '---',
  ]
  const header = `${headerLines.join('\n')}\n`
  const headerBytes = Buffer.byteLength(header, 'utf8')
  const cleanBody = input.body.replace(/\r\n/g, '\n').trim()
  if (cleanBody.length === 0) return header

  const bodyBudget = Math.max(0, maxBytes - headerBytes - 1)
  const boundedBody = truncateUtf8Bytes(cleanBody, bodyBudget).trimEnd()
  return boundedBody.length > 0 ? `${header}${boundedBody}\n` : header
}
