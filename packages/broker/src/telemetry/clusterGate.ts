import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { HostAgentScope, TaskFindingMeta, TaskFindingSeverity } from '@starhive/protocol'

import type { MemoryScopeRef } from '../memory/paths.js'
import type { HierarchicalMemoryStore } from '../memory/store.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { DIGEST_COLLECTOR_VERSION, readSessionDigests, type SessionTelemetryDigest } from './sessionDigest.js'

export type TelemetrySignalKind =
  | 'error_or_crash'
  | 'retry_storm'
  | 'host_restart'
  | 'consecutive_failures'
  | 'high_correction'
  | 'zero_cache_hit'
  | 'redacted_pollution'

export type TelemetryCategory = 'prompt_skill' | 'dcp_memory' | 'engine_adapter' | 'ux_attention'

export interface TelemetrySignalMatch {
  kind: TelemetrySignalKind
  category: TelemetryCategory
  severity: TaskFindingSeverity
  score: number
  detail: string
}

export interface TelemetrySignalGateResult {
  passed: boolean
  score: number
  signals: TelemetrySignalMatch[]
  suggestedCategory: TelemetryCategory
}

export interface EvaluatedTelemetryDigest {
  digest: SessionTelemetryDigest
  gate: TelemetrySignalGateResult
}

export interface TelemetrySignalCluster {
  fingerprint: string
  category: TelemetryCategory
  signalKind: TelemetrySignalKind
  targetKey: string
  severity: TaskFindingSeverity
  score: number
  occurrenceCount: number
  evidenceRefs: string[]
  projectPaths: string[]
  ownerBotIds?: string[]
  deviceIds?: string[]
  convergedScope: HostAgentScope
  details: string[]
  snippets: string[]
}

export type TelemetryClusterDispatchTier = 'tier1_observe' | 'tier2_plan_task' | 'tier3_memory'

export interface TelemetrySignalHistoryPoint {
  at: string
  counts: Partial<Record<TelemetrySignalKind, number>>
  scannedCount: number
}

export interface TelemetryWatermark {
  version: 1
  lastClusterAt: string
  lastDigestUpdatedAt?: string
  signalHistory: TelemetrySignalHistoryPoint[]
}

export interface FindingConvergenceReport {
  taskChatId: string
  title: string
  category: string
  signalKind?: TelemetrySignalKind
  adoptedAt: string
  beforeCount: number
  afterCount: number
  delta: number
  status: 'improved' | 'unchanged' | 'regressed' | 'insufficient_data'
}

const SEVERITY_RANK: Record<TaskFindingSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }
const SEVERITY_SCORE: Record<TaskFindingSeverity, number> = { low: 10, medium: 25, high: 50, critical: 80 }
const SELF_HEALED_SUPPRESSED = new Set<TelemetrySignalKind>([
  'error_or_crash',
  'consecutive_failures',
  'host_restart',
  'retry_storm',
])
/** 明确支持 Prompt Cache 并稳定回传 `cacheReadTokens` 的引擎白名单。 */
export const PROMPT_CACHE_SUPPORTED_ENGINES: ReadonlySet<string> = new Set(['claude', 'agy', 'codex'])
const MAX_SIGNAL_HISTORY = 60

export function telemetryWatermarkPath(brokerRoot: string): string {
  return join(brokerRoot, 'state', 'telemetry', 'watermark.json')
}

export function readTelemetryWatermark(brokerRoot: string): TelemetryWatermark {
  const file = telemetryWatermarkPath(brokerRoot)
  if (!existsSync(file)) return { version: 1, lastClusterAt: '', signalHistory: [] }
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Partial<TelemetryWatermark>
    return {
      version: 1,
      lastClusterAt: typeof raw.lastClusterAt === 'string' ? raw.lastClusterAt : '',
      ...(typeof raw.lastDigestUpdatedAt === 'string' ? { lastDigestUpdatedAt: raw.lastDigestUpdatedAt } : {}),
      signalHistory: Array.isArray(raw.signalHistory) ? raw.signalHistory.slice(-MAX_SIGNAL_HISTORY) : [],
    }
  } catch {
    return { version: 1, lastClusterAt: '', signalHistory: [] }
  }
}

export function writeTelemetryWatermark(brokerRoot: string, wm: TelemetryWatermark): void {
  mkdirSync(join(brokerRoot, 'state', 'telemetry'), { recursive: true, mode: 0o700 })
  atomicWriteJsonSync(telemetryWatermarkPath(brokerRoot), {
    ...wm,
    signalHistory: wm.signalHistory.slice(-MAX_SIGNAL_HISTORY),
  })
}

/** 确定性 0-Token SignalGate：对终态自愈/PR 已合并任务硬过滤过程失败噪音。 */
export function evaluateSignalGate(digest: SessionTelemetryDigest): TelemetrySignalGateResult {
  const m = digest.metrics
  const signals: TelemetrySignalMatch[] = []
  const isSelfHealed =
    digest.selfHealed === true ||
    digest.terminalOutcome === 'merged' ||
    digest.terminalOutcome === 'completed'

  if (m.errorCount >= 1) {
    const severity: TaskFindingSeverity = m.errorCount >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'error_or_crash',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.errorCount * 4),
      detail: `异常/失败累计 ${m.errorCount} 次`,
    })
  }
  const flowErrs = m.flowFailedCount + m.flowTimedOutCount
  if (flowErrs >= 1) {
    const severity: TaskFindingSeverity = flowErrs >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'error_or_crash',
      category: 'ux_attention',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, flowErrs * 4),
      detail: `Flow 执行失败/超时累计 ${flowErrs} 次`,
    })
  }
  if (m.hostRestartCount >= 1) {
    const severity: TaskFindingSeverity = m.hostRestartCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'host_restart',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.hostRestartCount * 8),
      detail: `会话期间发生 ${m.hostRestartCount} 次异常 host 重启`,
    })
  }
  if (m.maxConsecutiveFailures >= 4) {
    const severity: TaskFindingSeverity = m.maxConsecutiveFailures >= 6 ? 'high' : 'medium'
    signals.push({
      kind: 'consecutive_failures',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, m.maxConsecutiveFailures * 5),
      detail: `连续工具/执行失败峰值 ${m.maxConsecutiveFailures} 次`,
    })
  }
  if (m.maxRepeatedErrorCount >= 5) {
    const severity: TaskFindingSeverity = m.maxRepeatedErrorCount >= 20 ? 'critical' : 'high'
    signals.push({
      kind: 'retry_storm',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, m.maxRepeatedErrorCount * 2),
      detail: `同签名错误重试风暴 ${m.maxRepeatedErrorCount} 次`,
    })
  }
  const corrRatio = m.userTurnCount > 0 ? m.correctionCount / m.userTurnCount : 0
  if (m.correctionCount >= 2 || m.interruptedCount >= 2 || (m.userTurnCount >= 4 && corrRatio >= 0.4)) {
    const severity: TaskFindingSeverity = m.correctionCount >= 4 || m.interruptedCount >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'high_correction',
      category: 'prompt_skill',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, (m.correctionCount + m.interruptedCount) * 5),
      detail: `高频用户纠偏/中断（corrections=${m.correctionCount}, interrupts=${m.interruptedCount}）`,
    })
  }
  const engineNorm = digest.engine?.trim().toLowerCase() ?? ''
  if (
    PROMPT_CACHE_SUPPORTED_ENGINES.has(engineNorm) &&
    m.cacheEligibleTurns >= 2 &&
    m.totalInputTokens >= 4_000 &&
    m.totalCacheReadTokens === 0
  ) {
    signals.push({
      kind: 'zero_cache_hit',
      category: 'dcp_memory',
      severity: 'medium',
      score: SEVERITY_SCORE.medium + 15,
      detail: `0% Prompt Cache 命中（${m.cacheEligibleTurns} 轮累计 ${m.totalInputTokens} input tokens）`,
    })
  }
  const isCurrentRedactedCollector = (digest.collectorVersion ?? 0) >= DIGEST_COLLECTOR_VERSION
  if (m.redactedCount >= 1 && isCurrentRedactedCollector) {
    const severity: TaskFindingSeverity = m.redactedCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'redacted_pollution',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.redactedCount * 6),
      detail: `检测到源头脱敏异常告警 ${m.redactedCount} 次`,
    })
  }

  const effective = isSelfHealed ? signals.filter(s => !SELF_HEALED_SUPPRESSED.has(s.kind)) : signals
  if (effective.length === 0) {
    return { passed: false, score: 0, signals: [], suggestedCategory: 'prompt_skill' }
  }
  effective.sort((a, b) => b.score - a.score)
  return {
    passed: true,
    score: effective.reduce((sum, s) => sum + s.score, 0),
    signals: effective,
    suggestedCategory: effective[0]!.category,
  }
}

function sanitizeFpPart(raw: string, fallback: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/(?:^|[:/_-])(?:chat|seq|run)[-_:]?[a-z0-9-]+/g, '')
    .replace(/[^a-z0-9._/-]+/g, '-')
    .replace(/^[-./]+|[-./]+$/g, '')
    .slice(0, 64)
  return cleaned.length > 0 ? cleaned : fallback
}

/** 强制三段式去重指纹 `<category>:<signalKind>:<targetKey>`（剥离 review:chat:*、chatId 与 seq）。 */
export function normalizeThreePartFingerprint(
  rawFingerprint: string,
  category: string,
  fallbackTarget = 'general',
): string {
  const normCategory = sanitizeFpPart(category, 'general')
  const trimmed = rawFingerprint.trim().toLowerCase()
  if (trimmed.length === 0 || /^review:chat:/i.test(trimmed)) {
    return `${normCategory}:session-signal:${sanitizeFpPart(fallbackTarget, 'general')}`
  }
  const rawParts = trimmed.split(':').map(p => p.trim()).filter(Boolean)
  const parts: string[] = []
  for (let i = 0; i < rawParts.length; i += 1) {
    const seg = rawParts[i]!
    if (seg === 'chat') {
      i += 1
      continue
    }
    if (/^(?:seq-\d+-\d+|run_[a-f0-9]+)$/i.test(seg)) continue
    parts.push(seg)
  }
  if (parts.length >= 3) {
    return `${sanitizeFpPart(parts[0]!, normCategory)}:${sanitizeFpPart(parts[1]!, 'signal')}:${sanitizeFpPart(parts.slice(2).join('/'), 'general')}`
  }
  if (parts.length === 2) {
    const first = sanitizeFpPart(parts[0]!, normCategory)
    const second = sanitizeFpPart(parts[1]!, 'signal')
    return first === normCategory ? `${normCategory}:${second}:general` : `${normCategory}:${first}:${second}`
  }
  return `${normCategory}:${sanitizeFpPart(parts[0] ?? 'signal', 'signal')}:general`
}

const DEVICE_WORKSPACE_DIR_NAME = 'device-workspace'

function isDeviceWorkspaceProjectPath(projectPath: string): boolean {
  const base = basename(projectPath.replace(/[\\/]+$/, '')).toLowerCase()
  return base === DEVICE_WORKSPACE_DIR_NAME
}

function isPlatformScopedCategory(category: TelemetryCategory): boolean {
  return category === 'engine_adapter' || category === 'dcp_memory'
}

/** 分层分发判定：偏好类走 Tier 3 记忆；critical 需跨 ≥2 会话、其余严重度需跨 ≥3 独立会话才晋升 Tier 2 Plan Task。 */
export function classifyClusterDispatchTier(cluster: TelemetrySignalCluster): TelemetryClusterDispatchTier {
  if (cluster.category === 'prompt_skill' || cluster.signalKind === 'high_correction') return 'tier3_memory'
  const distinctSessions =
    cluster.evidenceRefs.length > 0
      ? Math.min(cluster.occurrenceCount, new Set(cluster.evidenceRefs).size)
      : cluster.occurrenceCount
  if (cluster.severity === 'critical') {
    return distinctSessions >= 2 ? 'tier2_plan_task' : 'tier1_observe'
  }
  return distinctSessions >= 3 ? 'tier2_plan_task' : 'tier1_observe'
}

export function meetsEngineeringPlanTaskThreshold(cluster: TelemetrySignalCluster): boolean {
  return classifyClusterDispatchTier(cluster) === 'tier2_plan_task'
}

/**
 * 按 evidenceRef 折叠同一会话的重复快照（例如 onChatClosed + onChatArchived 双写），
 * 仅保留 updatedAt 最新的一条（同时间戳以靠后写入者为准），避免计数翻倍与过期 open 快照绕过自愈抑制。
 */
export function deduplicateLatestDigests(
  digests: readonly SessionTelemetryDigest[],
): SessionTelemetryDigest[] {
  const latestByRef = new Map<string, SessionTelemetryDigest>()
  for (const d of digests) {
    const prev = latestByRef.get(d.evidenceRef)
    if (prev === undefined || d.updatedAt >= prev.updatedAt) {
      latestByRef.set(d.evidenceRef, d)
    }
  }
  return [...latestByRef.values()]
}

function deriveTargetKey(digest: SessionTelemetryDigest, category: TelemetryCategory): string {
  if (isPlatformScopedCategory(category)) {
    const fallback = category === 'engine_adapter' ? 'adapter' : category
    if (digest.engine && digest.engine.trim().length > 0) return sanitizeFpPart(digest.engine, fallback)
    return digest.sourceKind === 'chat' ? fallback : sanitizeFpPart(digest.sourceKind, fallback)
  }
  if (digest.projectPath && digest.projectPath.trim().length > 0 && !isDeviceWorkspaceProjectPath(digest.projectPath)) {
    const base = basename(digest.projectPath.replace(/[\\/]+$/, ''))
    if (base.length > 0) return sanitizeFpPart(base, 'project')
  }
  if (digest.engine && digest.engine.trim().length > 0) return sanitizeFpPart(digest.engine, 'engine')
  return digest.sourceKind === 'chat' ? 'device' : sanitizeFpPart(digest.sourceKind, 'device')
}

function resolveConvergedScope(
  category: TelemetryCategory,
  projectPaths: readonly string[],
  evidenceRefs: readonly string[],
): HostAgentScope {
  if (isPlatformScopedCategory(category)) return { kind: 'device' }
  if (
    projectPaths.length === 1 &&
    !isDeviceWorkspaceProjectPath(projectPaths[0]!) &&
    evidenceRefs.every(r => !r.startsWith('host:'))
  ) {
    return { kind: 'project', projectPath: projectPaths[0]! }
  }
  return { kind: 'device' }
}

/** 阶段 2 批量聚类：按三段式指纹聚合多会话高信号摘要并自动收敛 project 作用域。 */
export function clusterHighSignalDigests(
  evaluated: readonly EvaluatedTelemetryDigest[],
): TelemetrySignalCluster[] {
  const byFp = new Map<string, TelemetrySignalCluster>()
  for (const item of evaluated) {
    for (const sig of item.gate.signals) {
      const targetKey = deriveTargetKey(item.digest, sig.category)
      const fp = `${sig.category}:${sig.kind}:${targetKey}`
      const cur = byFp.get(fp)
      if (cur === undefined) {
        const projectPaths =
          item.digest.projectPath && !isDeviceWorkspaceProjectPath(item.digest.projectPath)
            ? [item.digest.projectPath]
            : []
        const evidenceRefs = [item.digest.evidenceRef]
        const ownerBotIds = item.digest.ownerBotId ? [item.digest.ownerBotId] : []
        const deviceIds = item.digest.deviceId ? [item.digest.deviceId] : []
        byFp.set(fp, {
          fingerprint: fp,
          category: sig.category,
          signalKind: sig.kind,
          targetKey,
          severity: sig.severity,
          score: sig.score,
          occurrenceCount: 1,
          evidenceRefs,
          projectPaths,
          ownerBotIds,
          deviceIds,
          convergedScope: resolveConvergedScope(sig.category, projectPaths, evidenceRefs),
          details: [sig.detail],
          snippets: item.digest.snippets.slice(0, 3),
        })
      } else {
        cur.occurrenceCount += 1
        cur.score += sig.score
        if (SEVERITY_RANK[sig.severity] > SEVERITY_RANK[cur.severity]) cur.severity = sig.severity
        if (!cur.evidenceRefs.includes(item.digest.evidenceRef) && cur.evidenceRefs.length < 50) {
          cur.evidenceRefs.push(item.digest.evidenceRef)
        }
        if (
          item.digest.projectPath &&
          !isDeviceWorkspaceProjectPath(item.digest.projectPath) &&
          !cur.projectPaths.includes(item.digest.projectPath)
        ) {
          cur.projectPaths.push(item.digest.projectPath)
        }
        if (item.digest.ownerBotId) {
          cur.ownerBotIds ??= []
          if (!cur.ownerBotIds.includes(item.digest.ownerBotId) && cur.ownerBotIds.length < 20) {
            cur.ownerBotIds.push(item.digest.ownerBotId)
          }
        }
        if (item.digest.deviceId) {
          cur.deviceIds ??= []
          if (!cur.deviceIds.includes(item.digest.deviceId) && cur.deviceIds.length < 20) {
            cur.deviceIds.push(item.digest.deviceId)
          }
        }
        if (cur.details.length < 4 && !cur.details.includes(sig.detail)) cur.details.push(sig.detail)
        for (const s of item.digest.snippets) {
          if (cur.snippets.length >= 4) break
          if (!cur.snippets.includes(s)) cur.snippets.push(s)
        }
        cur.convergedScope = resolveConvergedScope(sig.category, cur.projectPaths, cur.evidenceRefs)
      }
    }
  }
  return [...byFp.values()].sort(
    (a, b) =>
      SEVERITY_RANK[b.severity] - SEVERITY_RANK[a.severity] ||
      b.occurrenceCount - a.occurrenceCount ||
      b.score - a.score,
  )
}

/** 分层出口 1：将规则/纠偏偏好类聚类洞察写入 Dreaming 分层记忆 Inbox，由后台 DreamEngine 巩固沉淀。 */
export function routeClusteredInsightsToMemoryInbox(
  memoryStore: HierarchicalMemoryStore,
  clusters: readonly TelemetrySignalCluster[],
  resolveScope?: (cluster: TelemetrySignalCluster) => MemoryScopeRef | null,
): { routedCount: number; fingerprints: string[] } {
  const fingerprints: string[] = []
  for (const c of clusters) {
    if (c.category !== 'prompt_skill' && c.signalKind !== 'high_correction') continue
    const scope =
      resolveScope !== undefined
        ? resolveScope(c)
        : c.convergedScope.kind === 'project'
          ? ({ kind: 'project', projectPath: c.convergedScope.projectPath } as const)
          : ({ kind: 'global' } as const)
    if (scope === null) continue
    const content = `[遥测聚类 ${c.fingerprint} x${c.occurrenceCount}] ${c.details.join('；')}${
      c.snippets.length > 0 ? ` | 片段: ${c.snippets.slice(0, 2).join(' ; ')}` : ''
    }`
    memoryStore.appendInboxNote(scope, {
      content,
      topicHint: `${c.category}-${c.signalKind}`,
      source: 'telemetry_cluster',
      explicit: false,
    })
    fingerprints.push(c.fingerprint)
  }
  return { routedCount: fingerprints.length, fingerprints }
}

const VALID_SIGNAL_KINDS: ReadonlySet<TelemetrySignalKind> = new Set([
  'error_or_crash',
  'retry_storm',
  'host_restart',
  'consecutive_failures',
  'high_correction',
  'zero_cache_hit',
  'redacted_pollution',
])

function parseSignalKindFromFingerprint(fingerprint: string): TelemetrySignalKind | undefined {
  const parts = fingerprint.trim().toLowerCase().split(':').map(p => p.trim()).filter(Boolean)
  const candidate = parts[1] as TelemetrySignalKind | undefined
  return candidate !== undefined && VALID_SIGNAL_KINDS.has(candidate) ? candidate : undefined
}

function signalKindsForCategory(category: string): readonly TelemetrySignalKind[] {
  if (category === 'prompt_skill') return ['high_correction']
  if (category === 'dcp_memory') return ['zero_cache_hit', 'high_correction']
  if (category === 'engine_adapter') {
    return ['error_or_crash', 'retry_storm', 'host_restart', 'consecutive_failures', 'redacted_pollution']
  }
  return ['error_or_crash', 'retry_storm', 'host_restart', 'consecutive_failures', 'high_correction', 'zero_cache_hit', 'redacted_pollution']
}

export interface AdoptedFindingTarget {
  chatId: string
  title?: string
  findingMeta?: TaskFindingMeta
}

/** 复验闭环：跟踪已采纳 Finding Plan Task（findingMeta.adoptedAt）前后一周期同类信号频次变化验证收敛。 */
export function evaluateAdoptedFindingEffects(
  tasks: readonly AdoptedFindingTarget[],
  signalHistory: readonly TelemetrySignalHistoryPoint[],
): FindingConvergenceReport[] {
  const reports: FindingConvergenceReport[] = []
  for (const t of tasks) {
    const fm = t.findingMeta
    if (fm?.adoptedAt === undefined) continue
    const adoptedMs = Date.parse(fm.adoptedAt)
    if (!Number.isFinite(adoptedMs)) continue
    const parsedSignalKind = parseSignalKindFromFingerprint(fm.fingerprint)
    const kinds = parsedSignalKind !== undefined ? [parsedSignalKind] : signalKindsForCategory(fm.category)
    let beforePts = 0
    let afterPts = 0
    let beforeCount = 0
    let afterCount = 0
    for (const pt of signalHistory) {
      const ms = Date.parse(pt.at)
      if (!Number.isFinite(ms)) continue
      const sum = kinds.reduce((acc, k) => acc + (pt.counts[k] ?? 0), 0)
      if (ms <= adoptedMs) {
        beforePts += 1
        beforeCount += sum
      } else {
        afterPts += 1
        afterCount += sum
      }
    }
    const delta = afterCount - beforeCount
    const status: FindingConvergenceReport['status'] =
      beforePts > 0 && afterPts > 0
        ? delta < 0
          ? 'improved'
          : delta > 0
            ? 'regressed'
            : 'unchanged'
        : 'insufficient_data'
    reports.push({
      taskChatId: t.chatId,
      title: t.title ?? fm.fingerprint,
      category: fm.category,
      ...(parsedSignalKind !== undefined ? { signalKind: parsedSignalKind } : {}),
      adoptedAt: fm.adoptedAt,
      beforeCount,
      afterCount,
      delta,
      status,
    })
  }
  return reports
}

export function formatClusteredTelemetryContext(
  clusters: readonly TelemetrySignalCluster[],
  effects: readonly FindingConvergenceReport[] = [],
): string {
  const lines: string[] = [`### 高信号会话聚类摘要（共 ${clusters.length} 簇，已脱敏且单源 ≤1.5KB）`]
  for (const c of clusters.slice(0, 12)) {
    const scopeLabel = c.convergedScope.kind === 'project' ? `project:${c.convergedScope.projectPath}` : 'device'
    lines.push(
      `- [${c.fingerprint}] sev=${c.severity} occ=${c.occurrenceCount} scope=${scopeLabel} | refs=${c.evidenceRefs.slice(0, 8).join(', ')}`,
    )
    if (c.details.length > 0) lines.push(`  signals: ${c.details.join(' ; ')}`)
    if (c.snippets.length > 0) lines.push(`  snippets: ${c.snippets.join(' | ')}`)
  }
  if (effects.length > 0) {
    lines.push('', '### 已采纳 Finding 收敛复验（adoptedAt 前后同类信号频次）')
    for (const rep of effects.slice(0, 10)) {
      lines.push(`- ${rep.taskChatId} [${rep.category}] 「${rep.title}」: ${rep.beforeCount} -> ${rep.afterCount} (delta=${rep.delta}, ${rep.status})`)
    }
  }
  return lines.join('\n')
}

/** 阶段 2 低频聚类唤醒门控：读取 digests.jsonl 增量高信号，无高信号 0-Token 跳过。 */
export function evaluateTelemetryClusteringWakeup(options: {
  brokerRoot: string
  now?: Date
  adoptedFindings?: readonly AdoptedFindingTarget[]
  memoryStore?: HierarchicalMemoryStore
  resolveMemoryScope?: (cluster: TelemetrySignalCluster) => MemoryScopeRef | null
  dryRun?: boolean
}): {
  shouldWake: boolean
  scannedCount: number
  clusters: TelemetrySignalCluster[]
  routedMemoryCount: number
  convergenceReports: FindingConvergenceReport[]
  context?: string
  watermark: TelemetryWatermark
} {
  const nowIso = (options.now ?? new Date()).toISOString()
  const wm = readTelemetryWatermark(options.brokerRoot)
  const rawDigests = readSessionDigests(options.brokerRoot, wm.lastDigestUpdatedAt)
  let maxUpdatedAt = wm.lastDigestUpdatedAt ?? ''
  for (const d of rawDigests) {
    if (d.updatedAt > maxUpdatedAt) maxUpdatedAt = d.updatedAt
  }
  const digests = deduplicateLatestDigests(rawDigests)
  const evaluated: EvaluatedTelemetryDigest[] = []
  const signalCounts: Partial<Record<TelemetrySignalKind, number>> = {}

  for (const d of digests) {
    const gate = evaluateSignalGate(d)
    if (gate.passed) {
      evaluated.push({ digest: d, gate })
      for (const s of gate.signals) signalCounts[s.kind] = (signalCounts[s.kind] ?? 0) + 1
    }
  }

  const clusters = clusterHighSignalDigests(evaluated)
  const routed =
    options.dryRun !== true && options.memoryStore !== undefined && clusters.length > 0
      ? routeClusteredInsightsToMemoryInbox(options.memoryStore, clusters, options.resolveMemoryScope).routedCount
      : 0

  if (rawDigests.length > 0) {
    wm.lastClusterAt = nowIso
    if (maxUpdatedAt.length > 0) wm.lastDigestUpdatedAt = maxUpdatedAt
    wm.signalHistory.push({ at: nowIso, counts: signalCounts, scannedCount: rawDigests.length })
    if (options.dryRun !== true) writeTelemetryWatermark(options.brokerRoot, wm)
  }

  const effects = evaluateAdoptedFindingEffects(options.adoptedFindings ?? [], wm.signalHistory)

  if (clusters.length === 0) {
    return {
      shouldWake: false,
      scannedCount: rawDigests.length,
      clusters: [],
      routedMemoryCount: 0,
      convergenceReports: effects,
      watermark: wm,
    }
  }
  return {
    shouldWake: true,
    scannedCount: rawDigests.length,
    clusters,
    routedMemoryCount: routed,
    convergenceReports: effects,
    context: formatClusteredTelemetryContext(clusters, effects),
    watermark: wm,
  }
}
