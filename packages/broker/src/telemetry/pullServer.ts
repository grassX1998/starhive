import {
  TELEMETRY_PULL_MAX_BYTES,
  type TelemetryClusterReport,
  type TelemetryPullClustersBody,
  type TelemetryPullClustersResponse,
} from '@starhive/protocol'

import { readTelemetryOutbox, type TelemetryOutboxEntry } from './botRouter.js'
import { sanitizeTelemetryText } from './sessionDigest.js'

const DEFAULT_PULL_LIMIT = 20
const MAX_PULL_LIMIT = 50
const MAX_DETAIL_CHARS = 200
const MAX_SNIPPET_CHARS = 200

export function telemetryOutboxCursor(entry: Pick<TelemetryOutboxEntry, 'updatedAt' | 'cluster'>): string {
  return `${entry.updatedAt}#${entry.cluster.fingerprint}`
}

function isAfterCursor(entry: TelemetryOutboxEntry, sinceCursor: string | undefined): boolean {
  if (sinceCursor === undefined || sinceCursor.length === 0) return true
  if (sinceCursor.includes('#')) {
    return telemetryOutboxCursor(entry) > sinceCursor
  }
  return entry.updatedAt > sinceCursor
}

function sanitizeArray(
  items: readonly string[] | undefined,
  maxItems: number,
  maxChars: number,
  homeDir?: string,
): string[] {
  if (items === undefined || items.length === 0) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const raw of items) {
    const cleaned = sanitizeTelemetryText(raw, homeDir).slice(0, maxChars).trim()
    if (cleaned.length === 0 || seen.has(cleaned)) continue
    seen.add(cleaned)
    out.push(cleaned)
    if (out.length >= maxItems) break
  }
  return out
}

function toSanitizedReport(
  entry: TelemetryOutboxEntry,
  selfDeviceId: string,
  homeDir?: string,
): TelemetryClusterReport {
  const c = entry.cluster
  const targetKey = sanitizeTelemetryText(c.targetKey, homeDir).slice(0, 80).trim() || 'general'
  const details = sanitizeArray(c.details, 4, MAX_DETAIL_CHARS, homeDir)
  const snippets = sanitizeArray(c.snippets, 4, MAX_SNIPPET_CHARS, homeDir)
  const evidenceRefs = (c.evidenceRefs ?? [])
    .map(r => r.trim().slice(0, 128))
    .filter(Boolean)
    .slice(0, 20)
  const projectPaths = (c.projectPaths ?? [])
    .map(p => sanitizeTelemetryText(p, homeDir).slice(0, 300).trim())
    .filter(Boolean)
    .slice(0, 10)
  const ownerBotIds = (c.ownerBotIds ?? [])
    .map(id => id.trim())
    .filter(Boolean)
    .slice(0, 10)

  return {
    fingerprint: c.fingerprint.slice(0, 160),
    domain: entry.domain,
    category: c.category,
    signalKind: c.signalKind,
    targetKey,
    severity: c.severity,
    score: Math.min(100_000, Math.max(0, Math.round(c.score))),
    occurrenceCount: Math.min(10_000, Math.max(1, Math.trunc(c.occurrenceCount))),
    sourceDeviceId: selfDeviceId,
    ...(entry.targetBotId.length > 0 ? { targetBotId: entry.targetBotId } : {}),
    evidenceRefs,
    projectPaths,
    ...(ownerBotIds.length > 0 ? { ownerBotIds } : {}),
    details,
    snippets,
    updatedAt: entry.updatedAt,
  }
}

function measureResponseBytes(res: TelemetryPullClustersResponse): number {
  return Buffer.byteLength(JSON.stringify(res), 'utf8')
}

function trimReportToFit(
  report: TelemetryClusterReport,
  baseResponse: Omit<TelemetryPullClustersResponse, 'clusters'>,
  existing: readonly TelemetryClusterReport[],
  maxBytes: number,
): TelemetryClusterReport | null {
  const candidate: TelemetryClusterReport = { ...report }
  if (measureResponseBytes({ ...baseResponse, clusters: [...existing, candidate] }) <= maxBytes) {
    return candidate
  }
  // 逐步缩减 snippets/details/evidenceRefs 以适配单包字节预算
  const shrunk: TelemetryClusterReport = {
    ...candidate,
    snippets: candidate.snippets.slice(0, 2).map(s => s.slice(0, 100)),
    details: candidate.details.slice(0, 2).map(d => d.slice(0, 120)),
    evidenceRefs: candidate.evidenceRefs.slice(0, 5),
    projectPaths: candidate.projectPaths.slice(0, 3),
  }
  if (measureResponseBytes({ ...baseResponse, clusters: [...existing, shrunk] }) <= maxBytes) {
    return shrunk
  }
  const minimal: TelemetryClusterReport = {
    ...shrunk,
    snippets: [],
    details: shrunk.details.slice(0, 1).map(d => d.slice(0, 80)),
    evidenceRefs: shrunk.evidenceRefs.slice(0, 2),
    projectPaths: shrunk.projectPaths.slice(0, 1),
  }
  if (measureResponseBytes({ ...baseResponse, clusters: [...existing, minimal] }) <= maxBytes) {
    return minimal
  }
  return null
}

/**
 * 成员节点只读 Pull 服务端处理器（`telemetry.pullClusters`）：
 * - 仅读取本机 `state/telemetry/outbox.jsonl` 中的结构化待汇聚聚类；
 * - 所有文本字段经 `sanitizeTelemetryText` 清洗，不含任何自由指令字段；
 * - 严格按 `TELEMETRY_PULL_MAX_BYTES`（8KB）裁切单包大小并推进增量 watermark cursor。
 */
export function handleTelemetryPullClusters(input: {
  brokerRoot: string
  selfDeviceId: string
  homeDir?: string
  body: TelemetryPullClustersBody
  nowMs?: number
  maxBytes?: number
}): TelemetryPullClustersResponse {
  const nowMs = input.nowMs ?? Date.now()
  const maxBytes = Math.min(TELEMETRY_PULL_MAX_BYTES, Math.max(1024, input.maxBytes ?? TELEMETRY_PULL_MAX_BYTES))
  const limit = Math.min(MAX_PULL_LIMIT, Math.max(1, input.body.limit ?? DEFAULT_PULL_LIMIT))

  const entries = readTelemetryOutbox(input.brokerRoot, nowMs)
    .filter(e => isAfterCursor(e, input.body.sinceCursor))
    .sort((a, b) => telemetryOutboxCursor(a).localeCompare(telemetryOutboxCursor(b)))

  const clusters: TelemetryClusterReport[] = []
  let lastCursor: string | undefined
  let hasMore = false

  for (let i = 0; i < entries.length; i += 1) {
    if (clusters.length >= limit) {
      hasMore = true
      break
    }
    const entry = entries[i]!
    const cursor = telemetryOutboxCursor(entry)
    const report = toSanitizedReport(entry, input.selfDeviceId, input.homeDir)
    const hasRemaining = i < entries.length - 1
    const baseResponse: Omit<TelemetryPullClustersResponse, 'clusters'> = {
      sourceDeviceId: input.selfDeviceId,
      nextCursor: cursor,
      ...(hasRemaining ? { hasMore: true } : {}),
    }
    const fitted = trimReportToFit(report, baseResponse, clusters, maxBytes)
    if (fitted === null) {
      if (clusters.length > 0) {
        hasMore = true
      }
      break
    }
    clusters.push(fitted)
    lastCursor = cursor
  }

  return {
    sourceDeviceId: input.selfDeviceId,
    clusters,
    ...(lastCursor !== undefined ? { nextCursor: lastCursor } : {}),
    ...(hasMore ? { hasMore: true } : {}),
  }
}
