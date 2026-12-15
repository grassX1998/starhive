import {
  MEMORY_INBOX_TTL_DAYS,
  MEMORY_SCOPE_MAX_BYTES,
  MEMORY_SCOPE_MAX_TOPICS,
  MEMORY_TOPIC_MAX_BYTES,
  MEMORY_TRASH_TTL_DAYS,
  type MemoryScopeStats,
  type MemoryTopicMeta,
  type MemoryTopicOrigin,
  type MemoryTopicStats,
} from '@starhive/protocol'

import { purgeExpiredInbox, purgeExpiredTrash } from './dreamState.js'
import type { MemoryScopeRef } from './paths.js'
import type { HierarchicalMemoryStore } from './store.js'

const MS_PER_DAY = 24 * 60 * 60 * 1000

const ORIGIN_WEIGHT: Readonly<Record<MemoryTopicOrigin, number>> = {
  explicit: 2.0,
  mixed: 1.5,
  inferred: 1.0,
}

const ORIGIN_HALF_LIFE_DAYS: Readonly<Record<MemoryTopicOrigin, number>> = {
  explicit: 180,
  mixed: 90,
  inferred: 30,
}

export interface ScoredMemoryTopic {
  topic: MemoryTopicMeta
  score: number
  ageDays: number
  hits: number
}

export interface DecayGovernanceResult {
  evictedSlugs: string[]
  expiredTtlSlugs: string[]
  purgedTrashCount: number
  purgedInboxCount: number
  remainingTopicCount: number
  remainingTotalBytes: number
  rankedSlugs: string[]
}

function parseDateMs(value?: string): number | null {
  if (value === undefined || value.trim().length === 0) return null
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(value.trim())
    ? `${value.trim()}T00:00:00.000Z`
    : value.trim()
  const ms = Date.parse(normalized)
  return Number.isFinite(ms) ? ms : null
}

function daysSince(dateStr: string | undefined, nowMs: number): number | null {
  const ms = parseDateMs(dateStr)
  if (ms === null) return null
  return Math.max(0, (nowMs - ms) / MS_PER_DAY)
}

/**
 * 计算单个 topic 的确定性保留分：
 * `score = W_origin * (1 + log2(1 + hits)) * exp(-ageDays / H_origin) * confidence`
 * 其中 `ageDays = min(daysSince(updatedAt), daysSince(lastReadAt))`（每次 memory_read 均续命）。
 */
export function computeTopicRetentionScore(
  topic: Pick<MemoryTopicMeta, 'origin' | 'confidence' | 'updatedAt'>,
  stats: Pick<MemoryTopicStats, 'hits' | 'lastReadAt'> | undefined,
  nowMs: number,
): { score: number; ageDays: number; hits: number } {
  const hits = Math.max(0, stats?.hits ?? 0)
  const updatedDays = daysSince(topic.updatedAt, nowMs) ?? 0
  const lastReadDays = daysSince(stats?.lastReadAt, nowMs)
  const ageDays = lastReadDays !== null ? Math.min(updatedDays, lastReadDays) : updatedDays

  const weight = ORIGIN_WEIGHT[topic.origin]
  const halfLife = ORIGIN_HALF_LIFE_DAYS[topic.origin]
  const confidence = Math.max(0.05, Math.min(1, topic.confidence))
  const score = weight * (1 + Math.log2(1 + hits)) * Math.exp(-ageDays / halfLife) * confidence
  return { score, ageDays, hits }
}

/**
 * 判断 topic 是否已超过自身声明的 `ttlDays` 有效期。
 */
export function isTopicTtlExpired(
  topic: Pick<MemoryTopicMeta, 'updatedAt' | 'ttlDays'>,
  nowMs: number,
): boolean {
  if (topic.ttlDays === null || topic.ttlDays <= 0) return false
  const ageSinceUpdated = daysSince(topic.updatedAt, nowMs)
  return ageSinceUpdated !== null && ageSinceUpdated > topic.ttlDays
}

/**
 * 按行软裁剪超长正文至指定 UTF-8 字节预算，优先保留前段高优先级要点。
 */
export function enforceTopicBodyBudget(body: string, maxBytes = MEMORY_TOPIC_MAX_BYTES - 512): string {
  const trimmed = body.trim()
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed
  const lines = trimmed.split('\n')
  const kept: string[] = []
  let currentBytes = 0
  for (const line of lines) {
    const sep = kept.length > 0 ? 1 : 0
    const lineBytes = Buffer.byteLength(line, 'utf8')
    if (currentBytes + sep + lineBytes > maxBytes) break
    kept.push(line)
    currentBytes += sep + lineBytes
  }
  if (kept.length > 0) return kept.join('\n').trimEnd()
  let low = 0
  let high = trimmed.length
  while (low < high) {
    const mid = Math.ceil((low + high) / 2)
    if (Buffer.byteLength(trimmed.slice(0, mid), 'utf8') <= maxBytes) {
      low = mid
    } else {
      high = mid - 1
    }
  }
  return trimmed.slice(0, low).trimEnd()
}

/** 对作用域内所有 topic 计算保留分并按 score 降序（同分按 slug 字母序）排列。 */
export function rankScopeTopics(
  topics: readonly MemoryTopicMeta[],
  stats: MemoryScopeStats,
  nowMs: number,
): ScoredMemoryTopic[] {
  return topics
    .map(topic => {
      const { score, ageDays, hits } = computeTopicRetentionScore(topic, stats[topic.slug], nowMs)
      return { topic, score, ageDays, hits }
    })
    .sort((a, b) => b.score - a.score || a.topic.slug.localeCompare(b.topic.slug))
}

/** 判断某作用域当前是否存在 TTL 到期或超预算（文件数/总字节）需治理的 topic。 */
export function needsScopeBudgetMaintenance(
  store: HierarchicalMemoryStore,
  scope: MemoryScopeRef,
  nowMs: number,
): boolean {
  const topics = store.listTopics(scope)
  if (topics.length === 0) return false
  if (topics.length > MEMORY_SCOPE_MAX_TOPICS[scope.kind]) return true
  const totalBytes = topics.reduce((sum, t) => sum + t.bytes, 0)
  if (totalBytes > MEMORY_SCOPE_MAX_BYTES[scope.kind]) return true
  return topics.some(t => isTopicTtlExpired(t, nowMs))
}

/**
 * Phase 3 确定性预算与衰减治理：
 * 1. 清理 TTL 过期 topic → `.dream/.trash/`；
 * 2. 若文件数或总字节超作用域硬上限，按保留分由低到高淘汰至 `.dream/.trash/`；
 * 3. 回收超过 7 天的 `.dream/.trash/` 与超过 14 天的 `inbox/*.jsonl`；
 * 4. 按保留分降序确定性重建 L0 `INDEX.md`。
 */
export function runScopeDecayGovernance(input: {
  store: HierarchicalMemoryStore
  scope: MemoryScopeRef
  nowMs: number
  coreRulesOverride?: readonly string[]
  trashTtlDays?: number
  inboxTtlDays?: number
}): DecayGovernanceResult {
  const { store, scope, nowMs } = input
  const maxTopics = MEMORY_SCOPE_MAX_TOPICS[scope.kind]
  const maxBytes = MEMORY_SCOPE_MAX_BYTES[scope.kind]
  const stats = store.readStats(scope)

  const allTopics = store.listTopics(scope)
  const expiredTtlSlugs: string[] = []
  const alive: MemoryTopicMeta[] = []

  for (const topic of allTopics) {
    if (isTopicTtlExpired(topic, nowMs)) {
      if (store.deleteTopicToTrash(scope, topic.slug, { rebuildIndex: false })) {
        expiredTtlSlugs.push(topic.slug)
      }
    } else {
      alive.push(topic)
    }
  }

  const ranked = rankScopeTopics(alive, stats, nowMs)
  let totalBytes = ranked.reduce((sum, item) => sum + item.topic.bytes, 0)
  const evictedSlugs: string[] = [...expiredTtlSlugs]

  while (ranked.length > maxTopics || totalBytes > maxBytes) {
    const lowest = ranked.pop()
    if (lowest === undefined) break
    if (store.deleteTopicToTrash(scope, lowest.topic.slug, { rebuildIndex: false })) {
      evictedSlugs.push(lowest.topic.slug)
    }
    totalBytes -= lowest.topic.bytes
  }

  const purgedTrashCount = purgeExpiredTrash(
    store.brokerRoot,
    scope,
    nowMs,
    input.trashTtlDays ?? MEMORY_TRASH_TTL_DAYS,
  )
  const purgedInboxCount = purgeExpiredInbox(
    store.brokerRoot,
    scope,
    nowMs,
    input.inboxTtlDays ?? MEMORY_INBOX_TTL_DAYS,
  )

  const orderedTopics = ranked.map(item => item.topic)
  store.rebuildIndex(scope, input.coreRulesOverride, { orderedTopics })

  return {
    evictedSlugs,
    expiredTtlSlugs,
    purgedTrashCount,
    purgedInboxCount,
    remainingTopicCount: orderedTopics.length,
    remainingTotalBytes: Math.max(0, totalBytes),
    rankedSlugs: orderedTopics.map(t => t.slug),
  }
}
