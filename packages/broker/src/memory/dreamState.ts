import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'

import {
  MEMORY_INBOX_TTL_DAYS,
  MEMORY_TRASH_TTL_DAYS,
  memoryDreamLogEntrySchema,
  memoryDreamWatermarkSchema,
  type MemoryDreamLogEntry,
  type MemoryDreamWatermark,
} from '@starhive/protocol'

import { atomicWriteFileSync, atomicWriteJsonSync } from '../shared/atomicFs.js'
import { isValidMemorySlug, resolveMemoryScopeDir, type MemoryScopeRef } from './paths.js'

const MAX_DREAM_LOG_ENTRIES = 50
const MS_PER_DAY = 24 * 60 * 60 * 1000
const TRASH_FILE_RE = /^([a-z0-9][a-z0-9-]{1,47})\.(\d{10,})\.md$/
const INBOX_DATE_FILE_RE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/

export interface TrashedTopicInfo {
  fileName: string
  slug: string
  trashedAtMs: number
}

function dreamDir(brokerRoot: string, scope: MemoryScopeRef): string {
  return join(resolveMemoryScopeDir(brokerRoot, scope), '.dream')
}

function trashDir(brokerRoot: string, scope: MemoryScopeRef): string {
  return join(dreamDir(brokerRoot, scope), '.trash')
}

function topicsDir(brokerRoot: string, scope: MemoryScopeRef): string {
  return join(resolveMemoryScopeDir(brokerRoot, scope), 'topics')
}

function inboxDir(brokerRoot: string, scope: MemoryScopeRef): string {
  return join(resolveMemoryScopeDir(brokerRoot, scope), 'inbox')
}

function ensureDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
}

export function readDreamWatermark(brokerRoot: string, scope: MemoryScopeRef): MemoryDreamWatermark {
  const file = join(dreamDir(brokerRoot, scope), 'watermark.json')
  if (!existsSync(file)) {
    return memoryDreamWatermarkSchema.parse({})
  }
  try {
    const parsed = memoryDreamWatermarkSchema.safeParse(JSON.parse(readFileSync(file, 'utf8')))
    return parsed.success ? parsed.data : memoryDreamWatermarkSchema.parse({})
  } catch {
    return memoryDreamWatermarkSchema.parse({})
  }
}

export function writeDreamWatermark(
  brokerRoot: string,
  scope: MemoryScopeRef,
  watermark: MemoryDreamWatermark,
): void {
  const valid = memoryDreamWatermarkSchema.parse(watermark)
  ensureDir(dreamDir(brokerRoot, scope))
  atomicWriteJsonSync(join(dreamDir(brokerRoot, scope), 'watermark.json'), valid)
}

export function readDreamLog(
  brokerRoot: string,
  scope: MemoryScopeRef,
  limit = MAX_DREAM_LOG_ENTRIES,
): MemoryDreamLogEntry[] {
  const file = join(dreamDir(brokerRoot, scope), 'dream-log.jsonl')
  if (!existsSync(file)) return []
  try {
    const raw = readFileSync(file, 'utf8')
    const out: MemoryDreamLogEntry[] = []
    for (const line of raw.split('\n')) {
      const trimmed = line.trim()
      if (trimmed.length === 0) continue
      const parsed = memoryDreamLogEntrySchema.safeParse(JSON.parse(trimmed))
      if (parsed.success) out.push(parsed.data)
    }
    return limit > 0 ? out.slice(-limit) : out
  } catch {
    return []
  }
}

/** 追加一条精简审计日志至 `.dream/dream-log.jsonl`，自动滚动保留最近 50 条。 */
export function appendDreamLog(
  brokerRoot: string,
  scope: MemoryScopeRef,
  entry: MemoryDreamLogEntry,
): void {
  const valid = memoryDreamLogEntrySchema.parse(entry)
  const existing = readDreamLog(brokerRoot, scope, MAX_DREAM_LOG_ENTRIES)
  const next = [...existing, valid].slice(-MAX_DREAM_LOG_ENTRIES)
  ensureDir(dreamDir(brokerRoot, scope))
  const content = `${next.map(item => JSON.stringify(item)).join('\n')}\n`
  atomicWriteFileSync(join(dreamDir(brokerRoot, scope), 'dream-log.jsonl'), content)
}

export function listTrashedTopics(brokerRoot: string, scope: MemoryScopeRef): TrashedTopicInfo[] {
  const dir = trashDir(brokerRoot, scope)
  if (!existsSync(dir)) return []
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return []
  }
  const out: TrashedTopicInfo[] = []
  for (const fileName of files) {
    const m = TRASH_FILE_RE.exec(fileName)
    if (m === null) continue
    const slug = m[1]!
    const ts = Number(m[2]!)
    if (!isValidMemorySlug(slug) || !Number.isFinite(ts)) continue
    out.push({ fileName, slug, trashedAtMs: ts })
  }
  return out.sort((a, b) => b.trashedAtMs - a.trashedAtMs)
}

/**
 * 从 `.dream/.trash/` 恢复指定 topic（可按完整文件名或 slug 恢复最新一份）。
 * 返回恢复后的 slug，若未找到返回 null。
 */
export function restoreTopicFromTrash(
  brokerRoot: string,
  scope: MemoryScopeRef,
  fileNameOrSlug: string,
): string | null {
  const items = listTrashedTopics(brokerRoot, scope)
  const target =
    items.find(item => item.fileName === fileNameOrSlug) ??
    items.find(item => item.slug === fileNameOrSlug)
  if (target === undefined) return null
  const src = join(trashDir(brokerRoot, scope), target.fileName)
  if (!existsSync(src)) return null
  const dstDir = topicsDir(brokerRoot, scope)
  ensureDir(dstDir)
  renameSync(src, join(dstDir, `${target.slug}.md`))
  return target.slug
}

/** 清理 `.dream/.trash/` 中超过 `ttlDays`（默认 7 天）的过期备份文件。 */
export function purgeExpiredTrash(
  brokerRoot: string,
  scope: MemoryScopeRef,
  nowMs: number,
  ttlDays = MEMORY_TRASH_TTL_DAYS,
): number {
  const dir = trashDir(brokerRoot, scope)
  if (!existsSync(dir)) return 0
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return 0
  }
  const cutoff = nowMs - Math.max(1, ttlDays) * MS_PER_DAY
  let purged = 0
  for (const fileName of files) {
    const filePath = join(dir, fileName)
    let tsMs: number | null = null
    const m = TRASH_FILE_RE.exec(fileName)
    if (m !== null) {
      const parsed = Number(m[2]!)
      if (Number.isFinite(parsed)) tsMs = parsed
    }
    if (tsMs === null) {
      try {
        tsMs = statSync(filePath).mtimeMs
      } catch {
        continue
      }
    }
    if (tsMs < cutoff) {
      try {
        unlinkSync(filePath)
        purged += 1
      } catch {
        // 忽略并发清理失败
      }
    }
  }
  return purged
}

/** 清理 `inbox/` 中超过 `ttlDays`（默认 14 天）的按日滚动 `.jsonl` 文件。 */
export function purgeExpiredInbox(
  brokerRoot: string,
  scope: MemoryScopeRef,
  nowMs: number,
  ttlDays = MEMORY_INBOX_TTL_DAYS,
): number {
  const dir = inboxDir(brokerRoot, scope)
  if (!existsSync(dir)) return 0
  let files: string[]
  try {
    files = readdirSync(dir)
  } catch {
    return 0
  }
  const cutoff = nowMs - Math.max(1, ttlDays) * MS_PER_DAY
  let purged = 0
  for (const fileName of files) {
    const m = INBOX_DATE_FILE_RE.exec(fileName)
    if (m === null) continue
    const fileMs = Date.parse(`${m[1]}T23:59:59.999Z`)
    if (!Number.isFinite(fileMs) || fileMs >= cutoff) continue
    try {
      unlinkSync(join(dir, fileName))
      purged += 1
    } catch {
      // 忽略并发清理失败
    }
  }
  return purged
}
