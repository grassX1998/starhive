import { createHash } from 'node:crypto'

import type {
  HostAgentScope,
  HostProposal,
  ProposalApplyAction,
  ProposalSeverity,
  SessionReviewSuggestion,
} from '@starhive/protocol'

import type { ProposalStore } from '../hostAgent/proposalStore.js'
import { collectSessionTelemetry } from './collector.js'
import type { BrokerDiagRingBuffer } from './diagBuffer.js'
import type { EvaluatedDigest, ReviewSignalKind } from './signalGate.js'

const MEMORY_SIGNAL_KINDS = new Set<ReviewSignalKind>([
  'high_correction',
  'memory_underutilized',
  'stale_decision_nag',
])

function stableFingerprint(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 24)
}

function highestSeverity(evaluated: EvaluatedDigest): ProposalSeverity {
  const rank: Record<ProposalSeverity, number> = { low: 1, medium: 2, high: 3, critical: 4 }
  let best: ProposalSeverity = 'low'
  for (const sig of evaluated.gate.signals) {
    if (rank[sig.severity] > rank[best]) best = sig.severity
  }
  return best
}

function chooseApplyAction(evaluated: EvaluatedDigest): ProposalApplyAction {
  const primary = evaluated.gate.signals[0]
  if (primary !== undefined && MEMORY_SIGNAL_KINDS.has(primary.kind)) {
    return 'append_memory'
  }
  if (evaluated.gate.suggestedCategory === 'prompt_skill') {
    return 'append_memory'
  }
  return 'dispatch_task'
}

function buildDigestMemoryAddition(evaluated: EvaluatedDigest): string {
  const primary = evaluated.gate.signals[0]
  const label = evaluated.digest.title ?? evaluated.digest.evidenceRef
  return [
    `- [复盘信号 ${primary?.kind ?? evaluated.gate.suggestedCategory}] ${label}：${primary?.detail ?? '检测到持续异常信号'}`,
    ...(evaluated.digest.snippets.length > 0
      ? [`- 脱敏线索：${evaluated.digest.snippets.slice(0, 2).join('；')}`]
      : []),
  ].join('\n')
}

/**
 * 将 `flow/sessionReviewer` 产出的建议统一同步至 `ProposalStore`（稳定指纹幂等去重、尊重永久驳回），
 * 支持 `append_memory` 与 `upsert_flow` 一键采纳动作。
 */
export function syncReviewSuggestionsToProposalStore(
  proposals: ProposalStore,
  input: {
    botId: string
    botName?: string
    scope?: HostAgentScope
    suggestions: readonly SessionReviewSuggestion[]
    nowIso: string
  },
): HostProposal[] {
  const createdOrUpdated: HostProposal[] = []
  const scope: HostAgentScope = input.scope ?? { kind: 'device' }
  const botLabel = input.botName ? `${input.botName} (${input.botId})` : input.botId

  for (const suggestion of input.suggestions) {
    const fingerprint = `session-review:${suggestion.kind}:${suggestion.fingerprint}`
    if (suggestion.kind === 'memory_update') {
      const res = proposals.createOrAccumulate(
        {
          scope,
          title: suggestion.title,
          category: 'dcp_memory',
          severity: 'medium',
          fingerprint,
          summary: suggestion.rationale,
          context: `来源：${botLabel} Session Review\n证据：bot:${input.botId}`,
          proposedPlan: suggestion.memoryAddition,
          affectedFiles: ['memory.md'],
          evidenceRefs: [`bot:${input.botId}`],
          applyAction: 'append_memory',
        },
        input.nowIso,
      )
      if (res !== null) createdOrUpdated.push(res.proposal)
      continue
    }

    const res = proposals.createOrAccumulate(
      {
        scope,
        title: suggestion.title,
        category: 'ux_attention',
        severity: 'medium',
        fingerprint,
        summary: suggestion.rationale,
        context: `来源：${botLabel} Session Review\n建议固化为定时 Scenario Flow：${suggestion.draftFlow.name}`,
        proposedPlan: `自动创建并启用 Scenario Flow「${suggestion.draftFlow.name}」（共 ${suggestion.draftFlow.steps.length} 个步骤）。`,
        affectedFiles: [],
        evidenceRefs: [`bot:${input.botId}`],
        applyAction: 'upsert_flow',
        draftFlow: suggestion.draftFlow,
        targetBotId: input.botId,
      },
      input.nowIso,
    )
    if (res !== null) createdOrUpdated.push(res.proposal)
  }

  return createdOrUpdated
}

/**
 * 将 `sessionReview/collector` 产出的高信号遥测摘要统一同步至 `ProposalStore`：
 * - 稳定指纹聚重（`review:<sourceKind>:<signalKind>:<category>:<scopeHash>`），同问题不重复建卡；
 * - 仅静默沉淀，不触发红点/打扰；
 * - 规则/记忆类信号自动映射为 `append_memory`，代码/适配器故障类映射为 `dispatch_task`。
 */
export function syncHighSignalDigestsToProposalStore(
  proposals: ProposalStore,
  highSignal: readonly EvaluatedDigest[],
  nowIso: string,
  options: { maxItems?: number } = {},
): HostProposal[] {
  const maxItems = Math.max(1, options.maxItems ?? 5)
  const out: HostProposal[] = []

  for (const item of highSignal.slice(0, maxItems)) {
    const primary = item.gate.signals[0]
    if (primary === undefined) continue
    const scope: HostAgentScope =
      item.digest.projectPath !== undefined && item.digest.projectPath.startsWith('/')
        ? { kind: 'project', projectPath: item.digest.projectPath }
        : { kind: 'device' }
    const applyAction = chooseApplyAction(item)
    const fpHash = stableFingerprint([
      item.digest.sourceKind,
      primary.kind,
      item.gate.suggestedCategory,
      item.digest.projectPath ?? item.digest.sourceKind,
    ])
    const fingerprint = `review:${item.digest.sourceKind}:${primary.kind}:${fpHash}`
    const sigLines = item.gate.signals.map(s => `- [${s.severity}] ${s.kind}: ${s.detail}`).join('\n')
    const snippetBlock =
      item.digest.snippets.length > 0
        ? `\n\n脱敏线索：\n${item.digest.snippets.map(s => `- ${s}`).join('\n')}`
        : ''
    const titlePrefix = item.digest.title ? `${item.digest.title.slice(0, 48)}：` : ''

    const res = proposals.createOrAccumulate(
      {
        scope,
        title: `${titlePrefix}${primary.detail.slice(0, 120)}`,
        category: item.gate.suggestedCategory,
        severity: highestSeverity(item),
        fingerprint,
        summary: primary.detail,
        context: `遥测来源：${item.digest.evidenceRef}（score=${item.gate.score}）\n\n命中信号：\n${sigLines}${snippetBlock}`,
        proposedPlan:
          applyAction === 'append_memory'
            ? buildDigestMemoryAddition(item)
            : `排查并修复 ${item.digest.evidenceRef} 触发的「${primary.kind}」异常：${primary.detail}`,
        affectedFiles: applyAction === 'append_memory' ? ['memory.md'] : [],
        evidenceRefs: [item.digest.evidenceRef],
        applyAction,
      },
      nowIso,
    )
    if (res !== null) out.push(res.proposal)
  }

  return out
}

/**
 * 静默执行一次遥测复盘并将高信号摘要统一沉淀至 `ProposalStore`：
 * - 用于 HostAgent 空闲复盘与 Task 归档后的后台轻量复盘；
 * - 零红点、零主动消息打扰，所有异常均由调用方决定是否记警告。
 */
export function runSilentTelemetryReview(options: {
  brokerRoot: string
  proposals: ProposalStore
  now: Date
  homeDir?: string
  diagBuffer?: BrokerDiagRingBuffer
  chatIdFilter?: string
  maxDigests?: number
  maxProposals?: number
  onProposalsChanged?: (proposals: HostProposal[]) => void
}): { scannedCount: number; syncedCount: number } {
  const collected = collectSessionTelemetry({
    brokerRoot: options.brokerRoot,
    now: options.now,
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    ...(options.diagBuffer !== undefined ? { diagBuffer: options.diagBuffer } : {}),
    ...(options.chatIdFilter !== undefined ? { chatIdFilter: options.chatIdFilter } : {}),
    ...(options.maxDigests !== undefined ? { maxDigests: options.maxDigests } : {}),
  })
  const synced = syncHighSignalDigestsToProposalStore(
    options.proposals,
    collected.highSignal,
    options.now.toISOString(),
    { ...(options.maxProposals !== undefined ? { maxItems: options.maxProposals } : {}) },
  )
  if (synced.length > 0) {
    options.onProposalsChanged?.(options.proposals.list('device:self'))
  }
  return { scannedCount: collected.scannedDigests.length, syncedCount: synced.length }
}
