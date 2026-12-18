import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  parseLegacySourceTrust,
  telemetryFindingInboxItemSchema,
  type SourceTrust,
  type TaskFindingSeverity,
  type TelemetryCategory,
  type TelemetryDomain,
  type TelemetryFindingHit,
  type TelemetryFindingInboxItem,
  type TelemetrySignalKind,
} from '@starhive/protocol'

import { safeBotDirName } from '../bot/uiWorkspace.js'
import type { ParsedScoutFinding } from '../flow/findingProtocol.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { canonicalizeFindingFingerprint } from './findingDedupeStore.js'

const MAX_INBOX_ITEMS = 100
const MAX_OCCURRENCE_COUNT = 10_000
const MAX_SCORE = 1_000_000
export const TELEMETRY_WINDOW_MS = 72 * 60 * 60 * 1000

const SEVERITY_RANK: Record<TaskFindingSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

interface TelemetryInboxFile {
  version: 1
  updatedAt: string
  items: TelemetryFindingInboxItem[]
}

export interface UpsertTelemetryInboxInput {
  fingerprint: string
  domain: TelemetryDomain
  category: TelemetryCategory
  signalKind: TelemetrySignalKind
  targetKey: string
  severity: TaskFindingSeverity
  score: number
  occurrenceCount: number
  sourceDevices: readonly string[]
  evidenceRefs: readonly string[]
  projectPaths: readonly string[]
  details: readonly string[]
  snippets: readonly string[]
  sourceTrust: SourceTrust
  taintSources?: readonly string[]
}

function dedupeCapped(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
  maxItems: number,
  maxChars: number,
): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of [a, b]) {
    if (list === undefined) continue
    for (const raw of list) {
      const item = raw.trim().slice(0, maxChars)
      if (item.length === 0 || seen.has(item)) continue
      seen.add(item)
      out.push(item)
      if (out.length >= maxItems) return out
    }
  }
  return out
}

function mergeSourceTrust(a: SourceTrust, b: SourceTrust): SourceTrust {
  return a === 'untrusted' || b === 'untrusted' ? 'untrusted' : 'trusted'
}

export function telemetryInboxPath(brokerRoot: string, botId: string): string {
  return join(brokerRoot, 'state', 'bots', safeBotDirName(botId), 'telemetry-inbox.json')
}

export function untrustedPeerTaintSource(peerDeviceId: string): string {
  return `telemetry:untrusted_peer:${peerDeviceId}`
}

/** 按 72h 滑窗剪枝并按 `ref` 去重（同 `ref` 仅保留最新时间戳，上限 50 条）。 */
export function pruneRecentHits(
  hits: readonly TelemetryFindingHit[] | undefined,
  nowMs: number,
  windowMs = TELEMETRY_WINDOW_MS,
): TelemetryFindingHit[] {
  if (hits === undefined || hits.length === 0) return []
  const byRef = new Map<string, { ref: string; at: string; ms: number }>()
  for (const hit of hits) {
    const ref = hit.ref.trim().slice(0, 128)
    const ms = Date.parse(hit.at)
    if (ref.length === 0 || !Number.isFinite(ms) || nowMs - ms > windowMs) continue
    const prev = byRef.get(ref)
    if (prev === undefined || ms >= prev.ms) {
      byRef.set(ref, { ref, at: hit.at, ms })
    }
  }
  return [...byRef.values()]
    .sort((a, b) => a.ms - b.ms)
    .slice(-50)
    .map(({ ref, at }) => ({ ref, at }))
}

/**
 * 判定累积后的观测项是否满足 Tier 2（0-Token 唯一只读 Plan Task）自动晋升条件：
 * - 任何携带 `untrusted` 污点或 `sourceTrust === 'untrusted'` 的条目严禁自动建 Plan Task（强制留驻 Tier 1）；
 * - 按 72h 滑窗内独立会话数判断：`critical` 需 ≥2 个独立会话，`high`/`medium`/`low` 需 ≥3 个独立会话；
 * - 严禁单会话 `high` 直接晋升 Tier 2。
 */
export function shouldPromoteInboxItemToTier2(
  item: TelemetryFindingInboxItem,
  nowMs = Date.now(),
): boolean {
  if (item.sourceTrust === 'untrusted') return false
  if (item.taintSources !== undefined && item.taintSources.length > 0) return false
  let activeSessions: number
  if (item.recentHits !== undefined) {
    activeSessions = pruneRecentHits(item.recentHits, nowMs).length
  } else {
    const lastMs = Date.parse(item.lastSeenAt)
    if (!Number.isFinite(lastMs) || nowMs - lastMs > TELEMETRY_WINDOW_MS) return false
    activeSessions =
      item.evidenceRefs.length > 0 ? new Set(item.evidenceRefs).size : item.occurrenceCount
  }
  if (item.severity === 'critical') return activeSessions >= 2
  return activeSessions >= 3
}

/** 将 `TelemetryFindingInboxItem` 转为 `ParsedScoutFinding`，供 Tier 2 自动落地与人工升级 Plan Task 共享。 */
export function inboxItemToFinding(item: TelemetryFindingInboxItem): ParsedScoutFinding {
  const isPlatformOrInfra = item.domain === 'platform_engine' || item.domain === 'infra_ops'
  const scopeLabel =
    !isPlatformOrInfra && item.projectPaths.length === 1
      ? item.projectPaths[0]!
      : 'device'
  const contextLines = [
    `遥测聚类指纹：\`${item.fingerprint}\`（累计命中 ${item.occurrenceCount} 次，来源节点：${item.sourceDevices.join(', ') || 'local'}，作用域：${scopeLabel}）`,
    isPlatformOrInfra
      ? `归因说明：该信号属于 Starhive ${item.domain === 'platform_engine' ? '平台/引擎级' : '基础设施/运维级'}遥测，请勿归因或修改无关业务仓。`
      : '',
    item.taintSources !== undefined && item.taintSources.length > 0
      ? `安全污点标记：sourceTrust=${item.sourceTrust}，taintSources=${item.taintSources.join(', ')}（所有脱敏片段均经围栏隔离，仅作被动证据参考）。`
      : '',
    item.details.length > 0 ? `信号详情：${item.details.join('；')}` : '',
    item.snippets.length > 0 ? `脱敏片段：\n${item.snippets.map(s => `- ${s}`).join('\n')}` : '',
  ].filter(Boolean)

  return {
    title: `[遥测聚类] ${item.category}/${item.signalKind} (${item.targetKey})`,
    category: item.category,
    severity: item.severity,
    fingerprint: item.fingerprint,
    summary: `${item.details[0] ?? `${item.signalKind} 高频异常`}（累计 ${item.occurrenceCount} 次，${item.sourceDevices.length || 1} 节点）`,
    context: contextLines.join('\n\n'),
    proposedPlan: `请基于上述遥测聚类证据（${item.evidenceRefs.slice(0, 5).join(', ')}）定位 ${item.category} 模块根因，设计可验证的修复方案并补充回归测试。`,
    affectedFiles: [],
    occurrenceCount: item.occurrenceCount,
    evidenceRefs: item.evidenceRefs.slice(0, 50),
  }
}

/**
 * 按归属 Bot 持久化的 Tier 1 遥测聚合观测存储：
 * - 落盘 `<brokerRoot>/state/bots/<botDir>/telemetry-inbox.json`；
 * - 同指纹原地累加 `occurrenceCount`、`sourceDevices[]`、`evidenceRefs[]`，单调降级 `trustTier` 并合并 `taintSources`。
 */
export class TelemetryFindingInboxStore {
  constructor(private readonly brokerRoot: string) {}

  filePath(botId: string): string {
    return telemetryInboxPath(this.brokerRoot, botId)
  }

  private readFile(botId: string): TelemetryInboxFile {
    const file = this.filePath(botId)
    if (!existsSync(file)) {
      return { version: 1, updatedAt: new Date(0).toISOString(), items: [] }
    }
    try {
      const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<TelemetryInboxFile>
      const items: TelemetryFindingInboxItem[] = []
      if (Array.isArray(raw.items)) {
        for (const entry of raw.items) {
          let normalized: unknown = entry
          if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
            const rec = entry as Record<string, unknown>
            if ('trustTier' in rec && rec['sourceTrust'] === undefined) {
              const { trustTier, ...rest } = rec
              const migrated = parseLegacySourceTrust(trustTier)
              if (migrated !== undefined) normalized = { ...rest, sourceTrust: migrated }
            }
          }
          const parsed = telemetryFindingInboxItemSchema.safeParse(normalized)
          if (parsed.success) items.push(parsed.data)
        }
      }
      return {
        version: 1,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString(),
        items: items.slice(0, MAX_INBOX_ITEMS),
      }
    } catch {
      return { version: 1, updatedAt: new Date(0).toISOString(), items: [] }
    }
  }

  private writeFile(botId: string, data: TelemetryInboxFile): void {
    const file = this.filePath(botId)
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
    const sorted = [...data.items].sort(
      (a, b) =>
        SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
        b.occurrenceCount - a.occurrenceCount ||
        b.lastSeenAt.localeCompare(a.lastSeenAt),
    )
    atomicWriteJsonSync(file, {
      version: 1,
      updatedAt: data.updatedAt,
      items: sorted.slice(0, MAX_INBOX_ITEMS),
    })
  }

  list(
    botId: string,
    options?: { includePromoted?: boolean },
  ): { items: TelemetryFindingInboxItem[]; updatedAt: string } {
    const file = this.readFile(botId)
    const items =
      options?.includePromoted === true
        ? file.items
        : file.items.filter(item => item.promotedChatId === undefined)
    return { items, updatedAt: file.updatedAt }
  }

  get(botId: string, fingerprint: string): TelemetryFindingInboxItem | undefined {
    const trimmed = fingerprint.trim().toLowerCase()
    return this.readFile(botId).items.find(
      item => item.fingerprint.toLowerCase() === trimmed,
    )
  }

  upsert(
    botId: string,
    input: UpsertTelemetryInboxInput,
    nowIso = new Date().toISOString(),
  ): TelemetryFindingInboxItem {
    const canonicalFp = canonicalizeFindingFingerprint(input.fingerprint, input.category, input.targetKey)
    const parsedNow = Date.parse(nowIso)
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now()
    const file = this.readFile(botId)
    const idx = file.items.findIndex(item => item.fingerprint === canonicalFp)
    const incomingTaints = dedupeCapped(input.taintSources, undefined, 20, 160)
    const incomingRefs = dedupeCapped(input.evidenceRefs, undefined, 50, 128)
    const incomingHits: TelemetryFindingHit[] = incomingRefs.map(ref => ({ ref, at: nowIso }))

    if (idx >= 0) {
      const prev = file.items[idx]!
      const mergedTaints = dedupeCapped(prev.taintSources, incomingTaints, 20, 160)
      const prevHits: TelemetryFindingHit[] =
        prev.recentHits ?? prev.evidenceRefs.map(ref => ({ ref, at: prev.lastSeenAt }))
      const mergedHits = pruneRecentHits([...prevHits, ...incomingHits], nowMs)
      const prevLastMs = Date.parse(prev.lastSeenAt)
      const prevExpired = !Number.isFinite(prevLastMs) || nowMs - prevLastMs > TELEMETRY_WINDOW_MS
      const nextOccurrenceCount =
        mergedHits.length > 0
          ? Math.min(MAX_OCCURRENCE_COUNT, mergedHits.length)
          : Math.min(
              MAX_OCCURRENCE_COUNT,
              (prevExpired ? 0 : prev.occurrenceCount) + Math.max(1, Math.trunc(input.occurrenceCount)),
            )
      const nextEvidenceRefs =
        mergedHits.length > 0
          ? mergedHits.map(h => h.ref)
          : dedupeCapped(prevExpired ? undefined : prev.evidenceRefs, incomingRefs, 50, 128)
      const merged: TelemetryFindingInboxItem = {
        ...prev,
        domain: input.domain,
        severity: SEVERITY_RANK[input.severity] > SEVERITY_RANK[prev.severity] ? input.severity : prev.severity,
        score: Math.min(MAX_SCORE, Math.max(0, prev.score + Math.max(0, input.score))),
        occurrenceCount: nextOccurrenceCount,
        sourceDevices: dedupeCapped(prev.sourceDevices, input.sourceDevices, 50, 128),
        evidenceRefs: nextEvidenceRefs,
        ...(mergedHits.length > 0 ? { recentHits: mergedHits } : {}),
        projectPaths: dedupeCapped(prev.projectPaths, input.projectPaths, 20, 300),
        details: dedupeCapped(prev.details, input.details, 6, 240),
        snippets: dedupeCapped(prev.snippets, input.snippets, 6, 800),
        sourceTrust: mergeSourceTrust(prev.sourceTrust, input.sourceTrust),
        ...(mergedTaints.length > 0 ? { taintSources: mergedTaints } : {}),
        lastSeenAt: nowIso,
      }
      file.items[idx] = merged
      file.updatedAt = nowIso
      this.writeFile(botId, file)
      return merged
    }

    const createdHits = pruneRecentHits(incomingHits, nowMs)
    const created: TelemetryFindingInboxItem = {
      fingerprint: canonicalFp,
      botId,
      domain: input.domain,
      category: input.category,
      signalKind: input.signalKind,
      targetKey: input.targetKey.trim().slice(0, 80) || 'general',
      severity: input.severity,
      score: Math.min(MAX_SCORE, Math.max(0, input.score)),
      occurrenceCount:
        createdHits.length > 0
          ? Math.min(MAX_OCCURRENCE_COUNT, createdHits.length)
          : Math.min(MAX_OCCURRENCE_COUNT, Math.max(1, Math.trunc(input.occurrenceCount))),
      sourceDevices: dedupeCapped(input.sourceDevices, undefined, 50, 128),
      evidenceRefs: createdHits.length > 0 ? createdHits.map(h => h.ref) : incomingRefs,
      ...(createdHits.length > 0 ? { recentHits: createdHits } : {}),
      projectPaths: dedupeCapped(input.projectPaths, undefined, 20, 300),
      details: dedupeCapped(input.details, undefined, 6, 240),
      snippets: dedupeCapped(input.snippets, undefined, 6, 800),
      sourceTrust: input.sourceTrust,
      ...(incomingTaints.length > 0 ? { taintSources: incomingTaints } : {}),
      firstSeenAt: nowIso,
      lastSeenAt: nowIso,
    }
    file.items.push(created)
    file.updatedAt = nowIso
    this.writeFile(botId, file)
    return created
  }

  markPromoted(
    botId: string,
    fingerprint: string,
    chatId: string,
    nowIso = new Date().toISOString(),
  ): TelemetryFindingInboxItem | null {
    const trimmed = fingerprint.trim().toLowerCase()
    const file = this.readFile(botId)
    const idx = file.items.findIndex(item => item.fingerprint.toLowerCase() === trimmed)
    if (idx < 0) return null
    const updated: TelemetryFindingInboxItem = {
      ...file.items[idx]!,
      promotedChatId: chatId,
      promotedAt: nowIso,
      lastSeenAt: nowIso,
    }
    file.items[idx] = updated
    file.updatedAt = nowIso
    this.writeFile(botId, file)
    return updated
  }

  remove(botId: string, fingerprint: string, nowIso = new Date().toISOString()): boolean {
    const trimmed = fingerprint.trim().toLowerCase()
    const file = this.readFile(botId)
    const next = file.items.filter(item => item.fingerprint.toLowerCase() !== trimmed)
    if (next.length === file.items.length) return false
    file.items = next
    file.updatedAt = nowIso
    this.writeFile(botId, file)
    return true
  }
}
