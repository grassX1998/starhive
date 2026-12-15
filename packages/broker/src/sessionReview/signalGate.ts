import type { HostProposal, ProposalSeverity } from '@starhive/protocol'

export type ReviewSourceKind = 'chat' | 'host_transcript' | 'cron_runs' | 'flow_runs' | 'broker_diag'

export type ReviewSignalKind =
  | 'error_or_crash'
  | 'retry_storm'
  | 'host_restart'
  | 'consecutive_failures'
  | 'high_correction'
  | 'zero_cache_hit'
  | 'dcp_fragmentation'
  | 'dcp_llm_fallback'
  | 'memory_underutilized'
  | 'context_pressure'
  | 'useless_wakeup'
  | 'stale_decision_nag'
  | 'orphan_task_error_wakeup'
  | 'cron_approval_blocked'
  | 'redacted_pollution'

export type ReviewCategory =
  | 'prompt_skill'
  | 'dcp_memory'
  | 'engine_adapter'
  | 'ux_attention'

export interface SessionTelemetryMetrics {
  turnCount: number
  userTurnCount: number
  errorCount: number
  hostRestartCount: number
  maxConsecutiveFailures: number
  correctionCount: number
  interruptedCount: number
  cacheEligibleTurns: number
  totalInputTokens: number
  totalCacheReadTokens: number
  eventTurnCount: number
  uselessEventTurnCount: number
  redactedCount: number
  cronFailedCount: number
  cronTimedOutCount: number
  maxRepeatedErrorCount?: number
  compressionSpanCount?: number
  microCompressionSpanCount?: number
  dcpLlmFallbackCount?: number
  staleDecisionNagCount?: number
  orphanTaskErrorWakeupCount?: number
  memoryBytes?: number
  totalTranscriptSeq?: number
  cronApprovalBlockedCount?: number
  maxContextRatio?: number
  brokerDiagErrorCount?: number
  /** 末轮是否无报错正常结束（用于已合并/已归档任务的自愈消解）。 */
  recoveredAtEnd?: boolean
}

/** 经脱敏与 1.5KB 硬上限裁剪后的单会话/批次遥测摘要。 */
export interface SessionTelemetryDigest {
  sourceKind: ReviewSourceKind
  refId: string
  evidenceRef: string
  projectPath?: string
  engine?: string
  /** 确认支持 Prompt Cache 的协议/渠道标识（如 anthropic-messages / openai-chat）。 */
  cacheProtocol?: string
  title?: string
  updatedAt: string
  closed: boolean
  archived?: boolean
  taskMerged?: boolean
  metrics: SessionTelemetryMetrics
  /** 脱敏后的关键异常片段（严格受 1.5KB 预算约束）。 */
  snippets: string[]
}

export interface SignalMatch {
  kind: ReviewSignalKind
  category: ReviewCategory
  severity: ProposalSeverity
  score: number
  detail: string
}

export interface SignalGateResult {
  passed: boolean
  score: number
  signals: SignalMatch[]
  suggestedCategory: ReviewCategory
}

export interface EvaluatedDigest {
  digest: SessionTelemetryDigest
  gate: SignalGateResult
}

const SEVERITY_SCORE: Record<ProposalSeverity, number> = {
  low: 10,
  medium: 25,
  high: 50,
  critical: 80,
}

export const ZERO_CACHE_MIN_TURNS = 4
export const ZERO_CACHE_MIN_INPUT_TOKENS = 16_000
export const ZERO_CACHE_ESCALATE_MIN_SESSIONS = 2
export const CONSECUTIVE_FAILURES_MEDIUM_MIN = 4
export const CONSECUTIVE_FAILURES_HIGH_MIN = 6
export const CONSECUTIVE_FAILURES_CRITICAL_MIN = 8
export const REDACTED_POLLUTION_LOW_MIN = 5
export const REDACTED_POLLUTION_MEDIUM_MIN = 15
export const USELESS_WAKEUP_MIN_TURNS = 3
export const USELESS_WAKEUP_RATIO_THRESHOLD = 0.3
export const RETRY_STORM_MIN_COUNT = 5
export const DCP_MICRO_SPAN_MAX_SEQ = 4
export const DCP_MICRO_SPAN_MIN_COUNT = 8
export const DCP_MICRO_SPAN_RATIO_THRESHOLD = 0.3
export const DCP_LLM_FALLBACK_MIN_COUNT = 3
export const DCP_LLM_FALLBACK_HIGH_MIN = 6
export const STALE_DECISION_NAG_MIN_COUNT = 3
export const MEMORY_UNDERUTILIZED_MIN_SEQ = 50
export const CONTEXT_PRESSURE_RATIO_THRESHOLD = 0.85

const PROMPT_CACHE_SUPPORTED_PROTOCOLS = new Set([
  'anthropic-messages',
  'openai-chat',
  'openai-responses',
])
const PROMPT_CACHE_SUPPORTED_ENGINES = new Set(['claude', 'codex'])

/** 判定当前会话/渠道是否确认支持 Prompt Cache（未确认协议/第三方透传渠道不误报 zero_cache_hit）。 */
export function supportsPromptCache(digest: SessionTelemetryDigest): boolean {
  if (digest.cacheProtocol !== undefined) {
    return PROMPT_CACHE_SUPPORTED_PROTOCOLS.has(digest.cacheProtocol.trim().toLowerCase())
  }
  if (digest.engine !== undefined) {
    return PROMPT_CACHE_SUPPORTED_ENGINES.has(digest.engine.trim().toLowerCase())
  }
  return false
}

/**
 * 纯确定性 SignalGate：仅基于结构化指标判定会话是否具备高优化信号。
 * 无任何信号命中时返回 `passed: false`，调用方 0-Token 静默跳过。
 */
export function evaluateSignalGate(digest: SessionTelemetryDigest): SignalGateResult {
  const m = digest.metrics
  const signals: SignalMatch[] = []
  const isSelfHealedTerminal =
    (digest.taskMerged === true || digest.archived === true) && m.recoveredAtEnd === true

  if (
    !isSelfHealedTerminal &&
    (m.errorCount >= 1 || m.cronFailedCount >= 1 || m.cronTimedOutCount >= 1)
  ) {
    const totalErrs = m.errorCount + m.cronFailedCount + m.cronTimedOutCount
    const severity: ProposalSeverity = totalErrs >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'error_or_crash',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, totalErrs * 4),
      detail: `异常/失败累计 ${totalErrs} 次（errors=${m.errorCount}, cronFail=${m.cronFailedCount}, timeout=${m.cronTimedOutCount}）`,
    })
  }

  if (m.hostRestartCount >= 1) {
    const severity: ProposalSeverity = m.hostRestartCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'host_restart',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.hostRestartCount * 8),
      detail: `会话期间发生 ${m.hostRestartCount} 次 host 实例重启`,
    })
  }

  if (!isSelfHealedTerminal && m.maxConsecutiveFailures >= CONSECUTIVE_FAILURES_MEDIUM_MIN) {
    const severity: ProposalSeverity =
      m.maxConsecutiveFailures >= CONSECUTIVE_FAILURES_CRITICAL_MIN && m.recoveredAtEnd !== true
        ? 'critical'
        : m.maxConsecutiveFailures >= CONSECUTIVE_FAILURES_HIGH_MIN
          ? 'high'
          : 'medium'
    signals.push({
      kind: 'consecutive_failures',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, m.maxConsecutiveFailures * 5),
      detail: `连续工具/执行失败峰值 ${m.maxConsecutiveFailures} 次`,
    })
  }

  const correctionRatio = m.userTurnCount > 0 ? m.correctionCount / m.userTurnCount : 0
  if (
    m.correctionCount >= 2 ||
    m.interruptedCount >= 2 ||
    (m.userTurnCount >= 4 && correctionRatio >= 0.4)
  ) {
    const severity: ProposalSeverity =
      m.correctionCount >= 4 || m.interruptedCount >= 3 ? 'high' : 'medium'
    signals.push({
      kind: 'high_correction',
      category: 'prompt_skill',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, (m.correctionCount + m.interruptedCount) * 5),
      detail: `高频用户纠偏/中断（corrections=${m.correctionCount}, interrupts=${m.interruptedCount}, userTurns=${m.userTurnCount}）`,
    })
  }

  if (
    supportsPromptCache(digest) &&
    m.cacheEligibleTurns >= ZERO_CACHE_MIN_TURNS &&
    m.totalInputTokens >= ZERO_CACHE_MIN_INPUT_TOKENS &&
    m.totalCacheReadTokens === 0
  ) {
    const routeHint =
      digest.sourceKind === 'host_transcript'
        ? '；请排查 LLM 路由/代理是否正确透传 Prompt Cache 字段与 system 缓存断点'
        : ''
    signals.push({
      kind: 'zero_cache_hit',
      category: 'dcp_memory',
      severity: 'medium',
      score: SEVERITY_SCORE.medium + 15,
      detail: `0% Prompt Cache 命中（${m.cacheEligibleTurns} 轮累计 ${m.totalInputTokens} input tokens, cacheRead=0${routeHint}）`,
    })
  }

  if (m.eventTurnCount >= USELESS_WAKEUP_MIN_TURNS) {
    const ratio = m.uselessEventTurnCount / m.eventTurnCount
    if (ratio > USELESS_WAKEUP_RATIO_THRESHOLD) {
      const pct = Math.round(ratio * 100)
      signals.push({
        kind: 'useless_wakeup',
        category: 'ux_attention',
        severity: ratio >= 0.6 ? 'high' : 'medium',
        score: SEVERITY_SCORE[ratio >= 0.6 ? 'high' : 'medium'] + Math.round(ratio * 20),
        detail: `无效事件唤醒占比 ${pct}%（${m.uselessEventTurnCount}/${m.eventTurnCount}）`,
      })
    }
  }

  if (m.redactedCount >= REDACTED_POLLUTION_LOW_MIN) {
    const severity: ProposalSeverity =
      m.redactedCount >= REDACTED_POLLUTION_MEDIUM_MIN ? 'medium' : 'low'
    signals.push({
      kind: 'redacted_pollution',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, m.redactedCount * 2),
      detail: `检测到 [REDACTED] 输出污染 ${m.redactedCount} 处`,
    })
  }

  const maxRepeatedErr = m.maxRepeatedErrorCount ?? 0
  if (maxRepeatedErr >= RETRY_STORM_MIN_COUNT) {
    const severity: ProposalSeverity = maxRepeatedErr >= 20 ? 'critical' : 'high'
    signals.push({
      kind: 'retry_storm',
      category: 'engine_adapter',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(25, maxRepeatedErr * 2),
      detail: `同签名错误重试风暴（单签名重复 ${maxRepeatedErr} 次）`,
    })
  }

  const spanCount = m.compressionSpanCount ?? 0
  const microSpanCount = m.microCompressionSpanCount ?? 0
  const microRatio = spanCount > 0 ? microSpanCount / spanCount : 0
  if (
    microSpanCount >= DCP_MICRO_SPAN_MIN_COUNT ||
    (spanCount >= 2 && microRatio > DCP_MICRO_SPAN_RATIO_THRESHOLD)
  ) {
    const pct = Math.round(microRatio * 100)
    const severity: ProposalSeverity = microSpanCount >= 12 || microRatio >= 0.6 ? 'high' : 'medium'
    signals.push({
      kind: 'dcp_fragmentation',
      category: 'dcp_memory',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, microSpanCount * 2),
      detail: `DCP 压缩微碎片化（≤${DCP_MICRO_SPAN_MAX_SEQ} seq 共 ${microSpanCount}/${spanCount} 个，占比 ${pct}%）`,
    })
  }

  const cronApprovalBlocked = m.cronApprovalBlockedCount ?? 0
  if (cronApprovalBlocked >= 1) {
    const severity: ProposalSeverity = cronApprovalBlocked >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'cron_approval_blocked',
      category: 'ux_attention',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, cronApprovalBlocked * 8),
      detail: `Cron 无人值守任务因待审批阻塞 ${cronApprovalBlocked} 次`,
    })
  }

  const maxContextRatio = m.maxContextRatio ?? 0
  if (maxContextRatio >= CONTEXT_PRESSURE_RATIO_THRESHOLD) {
    const pct = Math.round(maxContextRatio * 100)
    const severity: ProposalSeverity = maxContextRatio >= 0.95 ? 'high' : 'medium'
    signals.push({
      kind: 'context_pressure',
      category: 'dcp_memory',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, Math.round((maxContextRatio - 0.8) * 100)),
      detail: `上下文窗口占用峰值 ${pct}%`,
    })
  }

  const dcpFallbackCount = m.dcpLlmFallbackCount ?? 0
  if (dcpFallbackCount >= DCP_LLM_FALLBACK_MIN_COUNT) {
    const severity: ProposalSeverity =
      dcpFallbackCount >= DCP_LLM_FALLBACK_HIGH_MIN ? 'high' : 'medium'
    signals.push({
      kind: 'dcp_llm_fallback',
      category: 'dcp_memory',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, dcpFallbackCount * 4),
      detail: `DCP 压缩发生 ${dcpFallbackCount} 次 LLM 摘要降级为确定性摘要，建议检查模型路由与超时预算`,
    })
  }

  const staleDecisionNag = m.staleDecisionNagCount ?? 0
  if (staleDecisionNag >= STALE_DECISION_NAG_MIN_COUNT) {
    const severity: ProposalSeverity = staleDecisionNag >= 6 ? 'high' : 'medium'
    signals.push({
      kind: 'stale_decision_nag',
      category: 'ux_attention',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, staleDecisionNag * 4),
      detail: `同一待决策/待确认事项重复提醒 ${staleDecisionNag} 次，建议合并提醒或放宽静默冷却`,
    })
  }

  const orphanErrorWakeupCount = m.orphanTaskErrorWakeupCount ?? 0
  if (orphanErrorWakeupCount >= 1) {
    const severity: ProposalSeverity = orphanErrorWakeupCount >= 2 ? 'high' : 'medium'
    signals.push({
      kind: 'orphan_task_error_wakeup',
      category: 'ux_attention',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, orphanErrorWakeupCount * 8),
      detail: `检测到孤儿/无效 task.error 唤醒 ${orphanErrorWakeupCount} 次`,
    })
  }

  if (
    m.totalTranscriptSeq !== undefined &&
    m.totalTranscriptSeq >= MEMORY_UNDERUTILIZED_MIN_SEQ &&
    m.memoryBytes === 0
  ) {
    const severity: ProposalSeverity = m.totalTranscriptSeq >= 300 ? 'high' : 'medium'
    signals.push({
      kind: 'memory_underutilized',
      category: 'dcp_memory',
      severity,
      score: SEVERITY_SCORE[severity] + Math.min(20, Math.floor(m.totalTranscriptSeq / 50) * 2),
      detail: `已累积 ${m.totalTranscriptSeq} 条对话记录但长期记忆 (memory.md) 仍为空（0 字节），建议复盘并沉淀稳定约束`,
    })
  }

  if (signals.length === 0) {
    return {
      passed: false,
      score: 0,
      signals: [],
      suggestedCategory: 'prompt_skill',
    }
  }

  signals.sort((a, b) => b.score - a.score)
  const totalScore = signals.reduce((sum, s) => sum + s.score, 0)
  return {
    passed: true,
    score: totalScore,
    signals,
    suggestedCategory: signals[0]!.category,
  }
}

export interface FilterHighSignalOptions {
  /** 上一扫描周期的 zero_cache_hit 命中会话数；用于跨周期连续多会话升级为 high。 */
  previousZeroCacheHitCount?: number
}

/** 批量过滤并按信号总分降序返回高信号摘要；连续多会话命中 zero_cache_hit 时自动升为 high。 */
export function filterHighSignalDigests(
  digests: readonly SessionTelemetryDigest[],
  options: FilterHighSignalOptions = {},
): EvaluatedDigest[] {
  const out: EvaluatedDigest[] = []
  for (const digest of digests) {
    const gate = evaluateSignalGate(digest)
    if (gate.passed) out.push({ digest, gate })
  }

  const zeroCacheItems = out.filter(item =>
    item.gate.signals.some(sig => sig.kind === 'zero_cache_hit'),
  )
  const shouldEscalateZeroCache =
    zeroCacheItems.length >= ZERO_CACHE_ESCALATE_MIN_SESSIONS ||
    ((options.previousZeroCacheHitCount ?? 0) >= 1 && zeroCacheItems.length >= 1)

  if (shouldEscalateZeroCache) {
    for (const item of zeroCacheItems) {
      for (const sig of item.gate.signals) {
        if (sig.kind === 'zero_cache_hit' && sig.severity === 'medium') {
          sig.severity = 'high'
          sig.score = SEVERITY_SCORE.high + 15
        }
      }
      item.gate.signals.sort((a, b) => b.score - a.score)
      item.gate.score = item.gate.signals.reduce((sum, s) => sum + s.score, 0)
      item.gate.suggestedCategory = item.gate.signals[0]!.category
    }
  }

  out.sort((a, b) => b.gate.score - a.gate.score)
  return out
}

/** 按信号类型统计本周期命中次数（供 Phase C 效果闭环归档）。 */
export function aggregateSignalCounts(
  evaluated: readonly EvaluatedDigest[],
): Partial<Record<ReviewSignalKind, number>> {
  const counts: Partial<Record<ReviewSignalKind, number>> = {}
  for (const item of evaluated) {
    for (const sig of item.gate.signals) {
      counts[sig.kind] = (counts[sig.kind] ?? 0) + 1
    }
  }
  return counts
}

/** 将提案归因分类映射到关联的异常信号种类（供 Phase C 采纳前后频次对比）。 */
export function signalKindsForCategory(category: string): readonly ReviewSignalKind[] {
  switch (category) {
    case 'prompt_skill':
      return ['high_correction']
    case 'dcp_memory':
      return [
        'zero_cache_hit',
        'dcp_fragmentation',
        'dcp_llm_fallback',
        'memory_underutilized',
        'context_pressure',
        'high_correction',
      ]
    case 'engine_adapter':
      return [
        'error_or_crash',
        'retry_storm',
        'host_restart',
        'consecutive_failures',
        'redacted_pollution',
      ]
    case 'ux_attention':
      return ['useless_wakeup', 'stale_decision_nag', 'orphan_task_error_wakeup', 'cron_approval_blocked']
    default:
      return [
        'error_or_crash',
        'retry_storm',
        'host_restart',
        'consecutive_failures',
        'high_correction',
        'zero_cache_hit',
        'dcp_fragmentation',
        'dcp_llm_fallback',
        'memory_underutilized',
        'context_pressure',
        'useless_wakeup',
        'stale_decision_nag',
        'orphan_task_error_wakeup',
        'cron_approval_blocked',
        'redacted_pollution',
      ]
  }
}

export interface SignalHistoryPoint {
  at: string
  counts: Partial<Record<ReviewSignalKind, number>>
  scannedCount: number
}

export interface ProposalEffectReport {
  proposalId: string
  title: string
  category: string
  adoptedAt: string
  beforeCount: number
  afterCount: number
  delta: number
  status: 'improved' | 'unchanged' | 'regressed' | 'insufficient_data'
}

/** Phase C 效果闭环：自动对比已采纳提案（adoptedAt）前后同类异常信号频次变化。 */
export function evaluateAdoptedProposalEffects(
  proposals: readonly HostProposal[],
  signalHistory: readonly SignalHistoryPoint[],
): ProposalEffectReport[] {
  const reports: ProposalEffectReport[] = []
  for (const proposal of proposals) {
    if (proposal.adoptedAt === undefined) continue
    const adoptedMs = Date.parse(proposal.adoptedAt)
    if (!Number.isFinite(adoptedMs)) continue
    const targetKinds = signalKindsForCategory(proposal.category)
    let beforePoints = 0
    let afterPoints = 0
    let beforeCount = 0
    let afterCount = 0
    for (const point of signalHistory) {
      const pointMs = Date.parse(point.at)
      if (!Number.isFinite(pointMs)) continue
      const sum = targetKinds.reduce((acc, kind) => acc + (point.counts[kind] ?? 0), 0)
      if (pointMs <= adoptedMs) {
        beforePoints += 1
        beforeCount += sum
      } else {
        afterPoints += 1
        afterCount += sum
      }
    }
    const delta = afterCount - beforeCount
    const status: ProposalEffectReport['status'] =
      beforePoints > 0 && afterPoints > 0
        ? delta < 0
          ? 'improved'
          : delta > 0
            ? 'regressed'
            : 'unchanged'
        : 'insufficient_data'
    reports.push({
      proposalId: proposal.id,
      title: proposal.title,
      category: proposal.category,
      adoptedAt: proposal.adoptedAt,
      beforeCount,
      afterCount,
      delta,
      status,
    })
  }
  return reports
}

/** 将高信号摘要与 Phase C 效果闭环报告渲染为供 Scout Prompt 使用的紧凑脱敏上下文。 */
export function formatSessionReviewContext(
  highSignal: readonly EvaluatedDigest[],
  effectReports: readonly ProposalEffectReport[] = [],
): string {
  const lines: string[] = [
    `### 高信号会话遥测摘要（共 ${highSignal.length} 条，已脱敏且单条 ≤1.5KB）`,
  ]
  for (const item of highSignal.slice(0, 12)) {
    const sigText = item.gate.signals.map(s => `${s.kind}(${s.severity}): ${s.detail}`).join('; ')
    lines.push(
      `- [${item.digest.evidenceRef}] score=${item.gate.score} cat=${item.gate.suggestedCategory} | ${sigText}`,
    )
    if (item.digest.snippets.length > 0) {
      lines.push(`  snippets: ${item.digest.snippets.join(' | ')}`)
    }
  }
  if (effectReports.length > 0) {
    lines.push('', '### 已采纳提案效果闭环对比（adoptedAt 前后同类异常频次）')
    for (const rep of effectReports.slice(0, 10)) {
      lines.push(
        `- ${rep.proposalId} [${rep.category}] 「${rep.title}」: before=${rep.beforeCount} -> after=${rep.afterCount} (delta=${rep.delta}, status=${rep.status})`,
      )
    }
  }
  return lines.join('\n')
}
