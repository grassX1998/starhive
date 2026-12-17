import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

import type { HostAgentScope, TaskFindingMeta, TaskFindingSeverity } from '@starhive/protocol'

import { patchChatMeta, readChatMeta, withChatMetaLock, type ChatMeta } from '../chat/log.js'
import { hostIdForScope } from '../hostAgent/storeHelpers.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { normalizeThreePartFingerprint } from './clusterGate.js'

const MAX_DISMISSED_FINDINGS = 1000
const MAX_COOLDOWN_FINDINGS = 1000
export const DEFAULT_COOLDOWN_DAYS = 14
const DAY_MS = 24 * 60 * 60 * 1000
const MAX_EVIDENCE_REFS = 50
const MAX_AFFECTED_FILES = 100
const MAX_OCCURRENCE_COUNT = 10_000

const SEVERITY_RANK: Record<TaskFindingSeverity, number> = {
  low: 1,
  medium: 2,
  high: 3,
  critical: 4,
}

export interface DismissedFindingRecord {
  /** 三段式规范化指纹 `<category>:<signalKind>:<targetKey>`。 */
  fingerprint: string
  /** 按项目/设备隔离的作用域键（与 `hostIdForScope` 一致）。 */
  scopeKey: string
  title: string
  reason?: string
  dismissedAt: string
  /** 触发忽略的原 Plan Task chatId。 */
  sourceChatId?: string
}

interface DismissedFindingsFile {
  version: 1
  records: DismissedFindingRecord[]
}

export interface CooldownFindingRecord {
  /** 三段式规范化指纹 `<category>:<signalKind>:<targetKey>`。 */
  fingerprint: string
  /** 按项目/设备隔离的作用域键（与 `hostIdForScope` 一致）。 */
  scopeKey: string
  title: string
  reason?: string
  createdAt: string
  cooldownUntil: string
  sourceChatId?: string
}

interface CooldownFindingsFile {
  version: 1
  records: CooldownFindingRecord[]
}

export interface MergeFindingInput {
  occurrenceInc?: number
  severity?: TaskFindingSeverity
  evidenceRefs?: readonly string[]
  affectedFiles?: readonly string[]
  sourceFlowId?: string
  sourceScoutChatId?: string
}

export function telemetryDir(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry')
}

export function dismissedFindingsPath(brokerRoot: string): string {
  return join(telemetryDir(brokerRoot), 'dismissed-findings.json')
}

export function cooldownFindingsPath(brokerRoot: string): string {
  return join(telemetryDir(brokerRoot), 'cooldown-findings.json')
}

export function scopeKeyForScope(scope: HostAgentScope): string {
  return hostIdForScope(scope)
}

export function scopeKeyForProjectPath(projectPath?: string): string {
  const trimmed = projectPath?.trim()
  if (trimmed !== undefined && trimmed.length > 0) {
    return hostIdForScope({ kind: 'project', projectPath: trimmed })
  }
  return hostIdForScope({ kind: 'device' })
}

export function canonicalizeFindingFingerprint(
  rawFingerprint: string,
  category = 'general',
  fallbackTarget = 'general',
): string {
  return normalizeThreePartFingerprint(rawFingerprint, category, fallbackTarget)
}

function dedupeCapped(
  existing: readonly string[] | undefined,
  incoming: readonly string[] | undefined,
  maxItems: number,
): string[] | undefined {
  const out: string[] = []
  const seen = new Set<string>()
  for (const list of [existing, incoming]) {
    if (list === undefined) continue
    for (const raw of list) {
      const item = raw.trim()
      if (item.length === 0 || seen.has(item)) continue
      seen.add(item)
      out.push(item)
      if (out.length >= maxItems) return out
    }
  }
  return out.length > 0 ? out : undefined
}

/**
 * 统一的 Finding 指纹去重与永久忽略存储：
 * - 落盘于 `<root>/state/telemetry/dismissed-findings.json`（上限 1000 条，按 `scopeKey` 隔离）；
 * - 支持三段式指纹标准化、活跃同指纹 Plan Task 检索与原地累加频次/合并证据。
 */
export class FindingDedupeStore {
  constructor(private readonly brokerRoot: string) {}

  get filePath(): string {
    return dismissedFindingsPath(this.brokerRoot)
  }

  get cooldownFilePath(): string {
    return cooldownFindingsPath(this.brokerRoot)
  }

  private readRecords(): DismissedFindingRecord[] {
    const file = this.filePath
    if (!existsSync(file)) return []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<DismissedFindingsFile>
      if (!Array.isArray(parsed.records)) return []
      const out: DismissedFindingRecord[] = []
      for (const item of parsed.records) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Partial<DismissedFindingRecord>
        if (
          typeof rec.fingerprint !== 'string' ||
          rec.fingerprint.length === 0 ||
          typeof rec.scopeKey !== 'string' ||
          rec.scopeKey.length === 0 ||
          typeof rec.title !== 'string' ||
          typeof rec.dismissedAt !== 'string'
        ) {
          continue
        }
        out.push({
          fingerprint: rec.fingerprint,
          scopeKey: rec.scopeKey,
          title: rec.title,
          dismissedAt: rec.dismissedAt,
          ...(typeof rec.reason === 'string' && rec.reason.length > 0 ? { reason: rec.reason } : {}),
          ...(typeof rec.sourceChatId === 'string' && rec.sourceChatId.length > 0
            ? { sourceChatId: rec.sourceChatId }
            : {}),
        })
      }
      return out.slice(-MAX_DISMISSED_FINDINGS)
    } catch {
      return []
    }
  }

  private writeRecords(records: readonly DismissedFindingRecord[]): void {
    mkdirSync(telemetryDir(this.brokerRoot), { recursive: true, mode: 0o700 })
    const payload: DismissedFindingsFile = {
      version: 1,
      records: records.slice(-MAX_DISMISSED_FINDINGS),
    }
    atomicWriteJsonSync(this.filePath, payload)
  }

  listDismissed(scopeKey?: string): DismissedFindingRecord[] {
    const all = this.readRecords()
    if (scopeKey === undefined) return all
    return all.filter(rec => rec.scopeKey === scopeKey)
  }

  isDismissed(scopeKey: string, rawFingerprint: string, category = 'general'): boolean {
    const canonical = canonicalizeFindingFingerprint(rawFingerprint, category)
    return this.readRecords().some(
      rec => rec.scopeKey === scopeKey && rec.fingerprint === canonical,
    )
  }

  recordDismissed(input: {
    scopeKey: string
    fingerprint: string
    category?: string
    title: string
    reason?: string
    dismissedAt?: string
    sourceChatId?: string
  }): DismissedFindingRecord {
    const canonical = canonicalizeFindingFingerprint(input.fingerprint, input.category ?? 'general')
    const trimmedReason = input.reason?.trim()
    const record: DismissedFindingRecord = {
      fingerprint: canonical,
      scopeKey: input.scopeKey,
      title: input.title.trim().slice(0, 200) || canonical,
      dismissedAt: input.dismissedAt ?? new Date().toISOString(),
      ...(trimmedReason !== undefined && trimmedReason.length > 0
        ? { reason: trimmedReason.slice(0, 2000) }
        : {}),
      ...(input.sourceChatId !== undefined && input.sourceChatId.length > 0
        ? { sourceChatId: input.sourceChatId }
        : {}),
    }
    const existing = this.readRecords().filter(
      rec => !(rec.scopeKey === record.scopeKey && rec.fingerprint === record.fingerprint),
    )
    existing.push(record)
    this.writeRecords(existing)
    return record
  }

  removeDismissed(scopeKey: string, rawFingerprint: string, category = 'general'): boolean {
    const canonical = canonicalizeFindingFingerprint(rawFingerprint, category)
    const existing = this.readRecords()
    const next = existing.filter(
      rec => !(rec.scopeKey === scopeKey && rec.fingerprint === canonical),
    )
    if (next.length === existing.length) return false
    this.writeRecords(next)
    return true
  }

  private readCooldownRecords(nowMs = Date.now()): CooldownFindingRecord[] {
    const file = this.cooldownFilePath
    if (!existsSync(file)) return []
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as Partial<CooldownFindingsFile>
      if (!Array.isArray(parsed.records)) return []
      const out: CooldownFindingRecord[] = []
      for (const item of parsed.records) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Partial<CooldownFindingRecord>
        if (
          typeof rec.fingerprint !== 'string' ||
          rec.fingerprint.length === 0 ||
          typeof rec.scopeKey !== 'string' ||
          rec.scopeKey.length === 0 ||
          typeof rec.title !== 'string' ||
          typeof rec.createdAt !== 'string' ||
          typeof rec.cooldownUntil !== 'string'
        ) {
          continue
        }
        const untilMs = Date.parse(rec.cooldownUntil)
        if (!Number.isFinite(untilMs) || untilMs <= nowMs) continue
        out.push({
          fingerprint: rec.fingerprint,
          scopeKey: rec.scopeKey,
          title: rec.title,
          createdAt: rec.createdAt,
          cooldownUntil: rec.cooldownUntil,
          ...(typeof rec.reason === 'string' && rec.reason.length > 0 ? { reason: rec.reason } : {}),
          ...(typeof rec.sourceChatId === 'string' && rec.sourceChatId.length > 0
            ? { sourceChatId: rec.sourceChatId }
            : {}),
        })
      }
      return out.slice(-MAX_COOLDOWN_FINDINGS)
    } catch {
      return []
    }
  }

  private writeCooldownRecords(records: readonly CooldownFindingRecord[], nowMs = Date.now()): void {
    mkdirSync(telemetryDir(this.brokerRoot), { recursive: true, mode: 0o700 })
    const active = records.filter(rec => {
      const untilMs = Date.parse(rec.cooldownUntil)
      return Number.isFinite(untilMs) && untilMs > nowMs
    })
    atomicWriteJsonSync(this.cooldownFilePath, {
      version: 1,
      records: active.slice(-MAX_COOLDOWN_FINDINGS),
    } satisfies CooldownFindingsFile)
  }

  listCooldowns(scopeKey?: string, nowMs = Date.now()): CooldownFindingRecord[] {
    const all = this.readCooldownRecords(nowMs)
    if (scopeKey === undefined) return all
    return all.filter(rec => rec.scopeKey === scopeKey)
  }

  isInCooldown(
    scopeKey: string,
    rawFingerprint: string,
    category = 'general',
    nowMs = Date.now(),
  ): boolean {
    const canonical = canonicalizeFindingFingerprint(rawFingerprint, category)
    return this.readCooldownRecords(nowMs).some(
      rec => rec.scopeKey === scopeKey && rec.fingerprint === canonical,
    )
  }

  recordCooldown(input: {
    scopeKey: string
    fingerprint: string
    category?: string
    title: string
    reason?: string
    cooldownDays?: number
    sourceChatId?: string
    nowIso?: string
  }): CooldownFindingRecord {
    const canonical = canonicalizeFindingFingerprint(input.fingerprint, input.category ?? 'general')
    const nowIso = input.nowIso ?? new Date().toISOString()
    const parsedNow = Date.parse(nowIso)
    const nowMs = Number.isFinite(parsedNow) ? parsedNow : Date.now()
    const days =
      input.cooldownDays !== undefined && Number.isFinite(input.cooldownDays) && input.cooldownDays > 0
        ? Math.min(365, input.cooldownDays)
        : DEFAULT_COOLDOWN_DAYS
    const trimmedReason = input.reason?.trim()
    const record: CooldownFindingRecord = {
      fingerprint: canonical,
      scopeKey: input.scopeKey,
      title: input.title.trim().slice(0, 200) || canonical,
      createdAt: nowIso,
      cooldownUntil: new Date(nowMs + days * DAY_MS).toISOString(),
      ...(trimmedReason !== undefined && trimmedReason.length > 0
        ? { reason: trimmedReason.slice(0, 2000) }
        : {}),
      ...(input.sourceChatId !== undefined && input.sourceChatId.length > 0
        ? { sourceChatId: input.sourceChatId }
        : {}),
    }
    const existing = this.readCooldownRecords(nowMs).filter(
      rec => !(rec.scopeKey === record.scopeKey && rec.fingerprint === record.fingerprint),
    )
    existing.push(record)
    this.writeCooldownRecords(existing, nowMs)
    return record
  }

  removeCooldown(
    scopeKey: string,
    rawFingerprint: string,
    category = 'general',
    nowMs = Date.now(),
  ): boolean {
    const canonical = canonicalizeFindingFingerprint(rawFingerprint, category)
    const existing = this.readCooldownRecords(nowMs)
    const next = existing.filter(
      rec => !(rec.scopeKey === scopeKey && rec.fingerprint === canonical),
    )
    if (next.length === existing.length) return false
    this.writeCooldownRecords(next, nowMs)
    return true
  }

  /** 统一抑制判定：命中永久 `dismissed` 或处于有效 TTL `cooldownUntil` 内均返回 `true`。 */
  isSuppressed(
    scopeKey: string,
    rawFingerprint: string,
    category = 'general',
    nowMs = Date.now(),
  ): boolean {
    return (
      this.isDismissed(scopeKey, rawFingerprint, category) ||
      this.isInCooldown(scopeKey, rawFingerprint, category, nowMs)
    )
  }

  /**
   * 扫描未归档且未关闭的活跃 Plan Task，匹配同 `(scopeKey, canonicalFingerprint)` 的任务以实现原地复用。
   */
  findActivePlanTaskByFingerprint(
    metas: readonly ChatMeta[],
    scopeKey: string,
    rawFingerprint: string,
    category = 'general',
  ): ChatMeta | null {
    const canonical = canonicalizeFindingFingerprint(rawFingerprint, category)
    for (const meta of metas) {
      if (meta.kind !== 'task' || meta.taskIntent !== 'plan') continue
      if (meta.archived === true || meta.closedAt !== undefined) continue
      const fm = meta.findingMeta
      if (fm === undefined) continue
      const metaScopeKey = scopeKeyForProjectPath(meta.projectPath)
      if (metaScopeKey !== scopeKey) continue
      const metaFp = canonicalizeFindingFingerprint(fm.fingerprint, fm.category)
      if (metaFp === canonical) return meta
    }
    return null
  }

  /**
   * 命中活跃同指纹 Plan Task 时原地累加 `occurrenceCount`、提升最高严重度并合并证据与受影响文件。
   */
  async mergeFindingIntoActivePlanTask(
    chatId: string,
    incoming: MergeFindingInput,
    nowIso = new Date().toISOString(),
  ): Promise<ChatMeta | null> {
    return withChatMetaLock(this.brokerRoot, chatId, async () => {
      const current = await readChatMeta(this.brokerRoot, chatId)
      if (current?.findingMeta === undefined) return null
      const curFm = current.findingMeta
      const inc = Math.max(1, Math.trunc(incoming.occurrenceInc ?? 1))
      const nextCount = Math.min(MAX_OCCURRENCE_COUNT, (curFm.occurrenceCount ?? 1) + inc)
      const nextSeverity: TaskFindingSeverity =
        incoming.severity !== undefined &&
        SEVERITY_RANK[incoming.severity] > SEVERITY_RANK[curFm.severity]
          ? incoming.severity
          : curFm.severity
      const nextEvidenceRefs = dedupeCapped(curFm.evidenceRefs, incoming.evidenceRefs, MAX_EVIDENCE_REFS)
      const nextAffectedFiles = dedupeCapped(curFm.affectedFiles, incoming.affectedFiles, MAX_AFFECTED_FILES)
      const nextFindingMeta: TaskFindingMeta = {
        ...curFm,
        severity: nextSeverity,
        occurrenceCount: nextCount,
        ...(nextEvidenceRefs !== undefined ? { evidenceRefs: nextEvidenceRefs } : {}),
        ...(nextAffectedFiles !== undefined ? { affectedFiles: nextAffectedFiles } : {}),
        ...(incoming.sourceFlowId !== undefined && curFm.sourceFlowId === undefined
          ? { sourceFlowId: incoming.sourceFlowId }
          : {}),
        ...(incoming.sourceScoutChatId !== undefined
          ? { sourceScoutChatId: incoming.sourceScoutChatId }
          : {}),
      }
      return patchChatMeta(this.brokerRoot, chatId, {
        findingMeta: nextFindingMeta,
        updatedAt: nowIso,
      })
    })
  }
}
