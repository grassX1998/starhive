import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { basename, join } from 'node:path'

import type { HostAgentScope, HostProposal, ProposalSeverity, TaskFindingMeta } from '@starhive/protocol'

import type { HierarchicalMemoryStore } from '../memory/store.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { readSessionDigests, type SessionTelemetryDigest } from './sessionDigest.js'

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
  severity: ProposalSeverity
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
  severity: ProposalSeverity
  score: number
  occurrenceCount: number
  evidenceRefs: string[]
  projectPaths: string[]
  convergedScope: HostAgentScope
  details: string[]
  snippets: string[]
}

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

export interface ProposalConvergenceReport {
  proposalId: string
  title: string
  category: string
  adoptedAt: string
  beforeCount: number
  afterCount: number
  delta: number
  status: 'improved' | 'unchanged' | 'regressed' | 'insufficient_data'
}

const SEVERITY_RANK: Record<ProposalSeverity, number> = { critical: 4, high: 3, medium: 2, low: 1 }
const SEVERITY_SCORE: Record<ProposalSeverity, number> = { low: 10, medium: 25, high: 50, critical: 80 }
const SELF_HEALED_SUPPRESSED = new Set<TelemetrySignalKind>([
  'error_or_crash',
  'consecutive_failures',
  'host_restart',
  'retry_storm',
])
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

  const totalErrs = m.errorCount + m.flowFailedCount + m.flowTimedOutCount
  if (totalErrs >= 1) {
    const severity: ProposalSeverity = totalErrs >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'error_or_crash',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, totalErrs * 4),
      detail: `异常/失败累计 ${totalErrs} 次`,
    })
  }
  if (m.hostRestartCount >= 1) {
    const severity: ProposalSeverity = m.hostRestartCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'host_restart',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.hostRestartCount * 8),
      detail: `会话期间发生 ${m.hostRestartCount} 次异常 host 重启`,
    })
  }
  if (m.maxConsecutiveFailures >= 2) {
    const severity: ProposalSeverity = m.maxConsecutiveFailures >= 4 ? 'critical' : 'high'
    signals.push({
      kind: 'consecutive_failures',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, m.maxConsecutiveFailures * 5),
      detail: `连续工具/执行失败峰值 ${m.maxConsecutiveFailures} 次`,
    })
  }
  if (m.maxRepeatedErrorCount >= 5) {
    const severity: ProposalSeverity = m.maxRepeatedErrorCount >= 20 ? 'critical' : 'high'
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
    const severity: ProposalSeverity = m.correctionCount >= 4 || m.interruptedCount >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'high_correction',
      category: 'prompt_skill',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, (m.correctionCount + m.interruptedCount) * 5),
      detail: `高频用户纠偏/中断（corrections=${m.correctionCount}, interrupts=${m.interruptedCount}）`,
    })
  }
  if (m.cacheEligibleTurns >= 2 && m.totalInputTokens >= 4_000 && m.totalCacheReadTokens === 0) {
    signals.push({
      kind: 'zero_cache_hit',
      category: 'dcp_memory',
      severity: 'high',
      score: SEVERITY_SCORE.high + 15,
      detail: `0% Prompt Cache 命中（${m.cacheEligibleTurns} 轮累计 ${m.totalInputTokens} input tokens）`,
    })
  }
  if (m.redactedCount >= 1) {
    const severity: ProposalSeverity = m.redactedCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'redacted_pollution',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.redactedCount * 6),
      detail: `检测到 [REDACTED] 输出污染 ${m.redactedCount} 处`,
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

function deriveTargetKey(digest: SessionTelemetryDigest): string {
  if (digest.projectPath && digest.projectPath.trim().length > 0) {
    const base = basename(digest.projectPath.replace(/\/+$/, ''))
    if (base.length > 0) return sanitizeFpPart(base, 'project')
  }
  if (digest.engine && digest.engine.trim().length > 0) return sanitizeFpPart(digest.engine, 'engine')
  return sanitizeFpPart(digest.sourceKind, 'device')
}

/** 阶段 2 批量聚类：按三段式指纹聚合多会话高信号摘要并自动收敛 project 作用域。 */
export function clusterHighSignalDigests(
  evaluated: readonly EvaluatedTelemetryDigest[],
): TelemetrySignalCluster[] {
  const byFp = new Map<string, TelemetrySignalCluster>()
  for (const item of evaluated) {
    const targetKey = deriveTargetKey(item.digest)
    for (const sig of item.gate.signals) {
      const fp = `${sig.category}:${sig.kind}:${targetKey}`
      const cur = byFp.get(fp)
      if (cur === undefined) {
        const projectPaths = item.digest.projectPath ? [item.digest.projectPath] : []
        byFp.set(fp, {
          fingerprint: fp,
          category: sig.category,
          signalKind: sig.kind,
          targetKey,
          severity: sig.severity,
          score: sig.score,
          occurrenceCount: 1,
          evidenceRefs: [item.digest.evidenceRef],
          projectPaths,
          convergedScope:
            projectPaths.length === 1 && !item.digest.evidenceRef.startsWith('host:')
              ? { kind: 'project', projectPath: projectPaths[0]! }
              : { kind: 'device' },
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
        if (item.digest.projectPath && !cur.projectPaths.includes(item.digest.projectPath)) {
          cur.projectPaths.push(item.digest.projectPath)
        }
        if (cur.details.length < 4 && !cur.details.includes(sig.detail)) cur.details.push(sig.detail)
        for (const s of item.digest.snippets) {
          if (cur.snippets.length >= 4) break
          if (!cur.snippets.includes(s)) cur.snippets.push(s)
        }
        cur.convergedScope =
          cur.projectPaths.length === 1 && cur.evidenceRefs.every(r => !r.startsWith('host:'))
            ? { kind: 'project', projectPath: cur.projectPaths[0]! }
            : { kind: 'device' }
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
): { routedCount: number; fingerprints: string[] } {
  const fingerprints: string[] = []
  for (const c of clusters) {
    if (c.category !== 'prompt_skill' && c.signalKind !== 'high_correction') continue
    const scope =
      c.convergedScope.kind === 'project'
        ? ({ kind: 'project', projectPath: c.convergedScope.projectPath } as const)
        : ({ kind: 'global' } as const)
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
): ProposalConvergenceReport[] {
  const reports: ProposalConvergenceReport[] = []
  for (const t of tasks) {
    const fm = t.findingMeta
    if (fm?.adoptedAt === undefined) continue
    const adoptedMs = Date.parse(fm.adoptedAt)
    if (!Number.isFinite(adoptedMs)) continue
    const kinds = signalKindsForCategory(fm.category)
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
    const status: ProposalConvergenceReport['status'] =
      beforePts > 0 && afterPts > 0
        ? delta < 0
          ? 'improved'
          : delta > 0
            ? 'regressed'
            : 'unchanged'
        : 'insufficient_data'
    reports.push({
      proposalId: t.chatId,
      title: t.title ?? fm.fingerprint,
      category: fm.category,
      adoptedAt: fm.adoptedAt,
      beforeCount,
      afterCount,
      delta,
      status,
    })
  }
  return reports
}

/** 复验闭环：跟踪已采纳提案（adoptedAt）前后一周期同类信号频次变化验证收敛。 */
export function evaluateAdoptedProposalEffects(
  proposals: readonly HostProposal[],
  signalHistory: readonly TelemetrySignalHistoryPoint[],
): ProposalConvergenceReport[] {
  const reports: ProposalConvergenceReport[] = []
  for (const p of proposals) {
    if (p.adoptedAt === undefined) continue
    const adoptedMs = Date.parse(p.adoptedAt)
    if (!Number.isFinite(adoptedMs)) continue
    const kinds = signalKindsForCategory(p.category)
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
    const status: ProposalConvergenceReport['status'] =
      beforePts > 0 && afterPts > 0
        ? delta < 0
          ? 'improved'
          : delta > 0
            ? 'regressed'
            : 'unchanged'
        : 'insufficient_data'
    reports.push({
      proposalId: p.id,
      title: p.title,
      category: p.category,
      adoptedAt: p.adoptedAt,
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
  effects: readonly ProposalConvergenceReport[] = [],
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
    lines.push('', '### 已采纳提案收敛复验（adoptedAt 前后同类信号频次）')
    for (const rep of effects.slice(0, 10)) {
      lines.push(`- ${rep.proposalId} [${rep.category}] 「${rep.title}」: ${rep.beforeCount} -> ${rep.afterCount} (delta=${rep.delta}, ${rep.status})`)
    }
  }
  return lines.join('\n')
}

/** 阶段 2 低频聚类唤醒门控：读取 digests.jsonl 增量高信号，无高信号 0-Token 跳过。 */
export function evaluateTelemetryClusteringWakeup(options: {
  brokerRoot: string
  now?: Date
  adoptedFindings?: readonly AdoptedFindingTarget[]
  adoptedProposals?: readonly HostProposal[]
  memoryStore?: HierarchicalMemoryStore
  dryRun?: boolean
}): {
  shouldWake: boolean
  scannedCount: number
  clusters: TelemetrySignalCluster[]
  routedMemoryCount: number
  convergenceReports: ProposalConvergenceReport[]
  context?: string
  watermark: TelemetryWatermark
} {
  const nowIso = (options.now ?? new Date()).toISOString()
  const wm = readTelemetryWatermark(options.brokerRoot)
  const digests = readSessionDigests(options.brokerRoot, wm.lastDigestUpdatedAt)
  let maxUpdatedAt = wm.lastDigestUpdatedAt ?? ''
  const evaluated: EvaluatedTelemetryDigest[] = []
  const signalCounts: Partial<Record<TelemetrySignalKind, number>> = {}

  for (const d of digests) {
    if (d.updatedAt > maxUpdatedAt) maxUpdatedAt = d.updatedAt
    const gate = evaluateSignalGate(d)
    if (gate.passed) {
      evaluated.push({ digest: d, gate })
      for (const s of gate.signals) signalCounts[s.kind] = (signalCounts[s.kind] ?? 0) + 1
    }
  }

  const clusters = clusterHighSignalDigests(evaluated)
  const routed =
    options.dryRun !== true && options.memoryStore !== undefined && clusters.length > 0
      ? routeClusteredInsightsToMemoryInbox(options.memoryStore, clusters).routedCount
      : 0

  if (digests.length > 0) {
    wm.lastClusterAt = nowIso
    if (maxUpdatedAt.length > 0) wm.lastDigestUpdatedAt = maxUpdatedAt
    wm.signalHistory.push({ at: nowIso, counts: signalCounts, scannedCount: digests.length })
    if (options.dryRun !== true) writeTelemetryWatermark(options.brokerRoot, wm)
  }

  const effects =
    options.adoptedFindings !== undefined
      ? evaluateAdoptedFindingEffects(options.adoptedFindings, wm.signalHistory)
      : evaluateAdoptedProposalEffects(options.adoptedProposals ?? [], wm.signalHistory)

  if (clusters.length === 0) {
    return {
      shouldWake: false,
      scannedCount: digests.length,
      clusters: [],
      routedMemoryCount: 0,
      convergenceReports: effects,
      watermark: wm,
    }
  }
  return {
    shouldWake: true,
    scannedCount: digests.length,
    clusters,
    routedMemoryCount: routed,
    convergenceReports: effects,
    context: formatClusteredTelemetryContext(clusters, effects),
    watermark: wm,
  }
}
