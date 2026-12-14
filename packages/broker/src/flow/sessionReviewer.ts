import { createHash } from 'node:crypto'

import {
  DEFAULT_FLOW_ATTENTION_GATE,
  type BotDefinition,
  type HostAgentTranscriptEntry,
  type HostProposal,
  type SessionReviewSuggestion,
} from '@starhive/protocol'

import type { ProposalStore } from '../hostAgent/proposalStore.js'
import { DEVICE_HOST_SCOPE } from '../hostAgent/storeHelpers.js'
import {
  readSessionReviewWatermark,
  writeSessionReviewWatermark,
} from '../sessionReview/collector.js'
import { capDigestBytes } from '../sessionReview/sanitizer.js'
import {
  evaluateSignalGate,
  type SessionTelemetryDigest,
  type SignalGateResult,
} from '../sessionReview/signalGate.js'
import { summarizeHostTranscriptEntries } from '../sessionReview/transcriptMetrics.js'

export interface SessionReviewerInput {
  botId: string
  hostDeviceId: string
  entries: readonly HostAgentTranscriptEntry[]
  currentMemory: string
  sinceSeq?: number
  existingFlowNames?: readonly string[]
}

export interface SessionReviewRunResult {
  reviewedUpToSeq: number
  suggestions: SessionReviewSuggestion[]
  /** 统一收敛至 sessionReview/signalGate 的确定性信号评估结果。 */
  signalGate?: SignalGateResult
  /** 本次复盘窗口对应的脱敏遥测摘要（供上层统一信号管线消费）。 */
  digest?: SessionTelemetryDigest
}

const MEMORY_CUE_RE =
  /(记住|以后|注意|约定|规范|红线|不要再|永远不要|排障经验|根因|workaround|remember|always|never forget)/i

const OPS_PATTERN_KEYWORDS: ReadonlyArray<{
  key: string
  label: string
  pattern: RegExp
  defaultSchedule: string
  defaultCommand?: string
}> = [
  {
    key: 'cert_tls_check',
    label: 'TLS 证书有效期巡检',
    pattern: /(证书|ssl|tls|https|到期|续签|cert)/i,
    defaultSchedule: '0 3 * * *',
    defaultCommand: 'echo "check certs"',
  },
  {
    key: 'disk_space_check',
    label: '磁盘空间与容器健康巡检',
    pattern: /(磁盘|disk|空间|df -h|docker|容器|compose)/i,
    defaultSchedule: '0 4 * * *',
    defaultCommand: 'df -h',
  },
  {
    key: 'ci_deploy_verify',
    label: '发布前验证与 CI 巡检',
    pattern: /(检查.*ci|跑一遍.*verify|发布前.*检查|巡检.*日志|check.*logs|health.*check)/i,
    defaultSchedule: '0 9 * * 1-5',
  },
]

function fingerprintFor(parts: readonly string[]): string {
  return createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 16)
}

/**
 * SessionReviewer：空闲自进化复盘器。
 *
 * 复用 `HostIdleCompressor` 的空闲窗口或用户手动触发，从近期完成的对话与工具轨迹中识别：
 * 1. 知识沉淀（`memory_update`）：用户明确交代的运维规范、排障结论或避坑约束；
 * 2. 重复动作自动化（`flow_proposal`）：反复执行的跨机检查/证书巡检/磁盘巡检 → 产出 `createdBy: 'session_review'` 的 Flow 建议提案。
 *
 * 所有建议均附带稳定指纹，写入 `ProposalStore` 时自动去重且尊重用户永久驳回记录。
 */
export function reviewSessionTranscript(input: SessionReviewerInput): SessionReviewRunResult {
  const sinceSeq = input.sinceSeq ?? 0
  const recent = input.entries.filter(e => e.seq > sinceSeq)
  const reviewedUpToSeq =
    recent.length > 0 ? recent[recent.length - 1]!.seq : sinceSeq

  if (recent.length === 0) {
    return { reviewedUpToSeq, suggestions: [] }
  }

  const suggestions: SessionReviewSuggestion[] = []
  const userEntries = recent.filter(
    (e): e is Extract<HostAgentTranscriptEntry, { kind: 'user' }> => e.kind === 'user',
  )

  // 1. 识别值得沉淀到 memory.md 的知识片段
  const normalizedMem = input.currentMemory.toLowerCase()
  for (const u of userEntries) {
    const text = u.text.trim()
    if (text.length < 10 || text.length > 400) continue
    if (!MEMORY_CUE_RE.test(text)) continue
    const snippet = text.replace(/\s+/g, ' ').slice(0, 200)
    if (normalizedMem.includes(snippet.toLowerCase().slice(0, 32))) continue
    const fp = fingerprintFor(['memory', input.botId, snippet.toLowerCase().slice(0, 64)])
    if (suggestions.some(s => s.fingerprint === fp)) continue
    suggestions.push({
      kind: 'memory_update',
      title: `沉淀运维经验到记忆：${snippet.slice(0, 36)}`,
      rationale: '在近期对话中检测到明确的约束/经验交代，建议沉淀到本场景 memory.md 以避免后续重复提醒。',
      memoryAddition: `- ${snippet}`,
      fingerprint: fp,
    })
    if (suggestions.length >= 2) break
  }

  // 2. 识别重复运维/巡检请求，提议固化为 Scenario Flow
  const existingNames = new Set((input.existingFlowNames ?? []).map(n => n.toLowerCase()))
  for (const rule of OPS_PATTERN_KEYWORDS) {
    const hits = userEntries.filter(u => rule.pattern.test(u.text))
    if (hits.length < 2) continue
    if (existingNames.has(rule.label.toLowerCase())) continue

    const fp = fingerprintFor(['flow_proposal', input.botId, rule.key])
    const steps =
      rule.defaultCommand !== undefined
        ? [
            {
              id: 'check-1',
              kind: 'remote_check' as const,
              target: { deviceId: input.hostDeviceId },
              command: rule.defaultCommand,
            },
            {
              id: 'synth-1',
              kind: 'bot_synthesize' as const,
              promptTemplate: `汇总前序巡检结果：{{prev.check-1.summary}}，仅在发现异常时提醒用户。`,
              outputSchema: 'report' as const,
            },
          ]
        : [
            {
              id: 'scout-1',
              kind: 'dispatch_task' as const,
              target: { deviceId: input.hostDeviceId },
              mode: 'readonly_scout' as const,
              engine: 'claude' as const,
              promptTemplate: `自动执行「${rule.label}」只读探查并汇总异常项。`,
            },
          ]

    suggestions.push({
      kind: 'flow_proposal',
      title: `将高频操作自动化：${rule.label}`,
      rationale: `近期对话中重复出现 ${hits.length} 次「${rule.label}」相关指令，建议沉淀为定时 Scenario Flow（正常静默、异常再提醒）。`,
      draftFlow: {
        name: rule.label,
        description: `由 Session Review 从近期 ${hits.length} 次重复指令自动提议`,
        enabled: true,
        trigger: { kind: 'schedule', expr: rule.defaultSchedule },
        steps,
        attentionGate: {
          ...DEFAULT_FLOW_ATTENTION_GATE,
          notifyWhen: 'on_anomaly_or_proposal',
        },
        createdBy: 'session_review',
      },
      fingerprint: fp,
    })
  }

  const { metrics, snippets } = summarizeHostTranscriptEntries(
    recent as ReadonlyArray<Record<string, unknown>>,
  )
  const latestAt = recent[recent.length - 1]?.at ?? new Date().toISOString()
  const digest = capDigestBytes<SessionTelemetryDigest>({
    sourceKind: 'host_transcript',
    refId: `${input.botId}:seq-${sinceSeq + 1}-${reviewedUpToSeq}`,
    evidenceRef: `host:${input.botId}:seq-${sinceSeq + 1}-${reviewedUpToSeq}`,
    title: `Bot ${input.botId} (seq ${sinceSeq + 1}..${reviewedUpToSeq})`,
    updatedAt: latestAt,
    closed: false,
    metrics,
    snippets,
  })
  const signalGate = evaluateSignalGate(digest)

  return { reviewedUpToSeq, suggestions, signalGate, digest }
}

/** 读取统一水位文件中某 Bot 已复盘的最大 seq。 */
export function readBotReviewedWatermarkSeq(brokerRoot: string, botId: string): number {
  const wm = readSessionReviewWatermark(brokerRoot)
  const seq = wm.botReviewedSeq?.[botId]
  return typeof seq === 'number' && Number.isFinite(seq) && seq > 0 ? seq : 0
}

/**
 * 将 Bot SessionReview 水位落盘至统一 `state/session-review/watermark.json`，
 * 并将高置信建议经 `ProposalStore.createOrAccumulate` 指纹去重写入提案池（自动尊重 `dismissed.json`）。
 */
export function persistBotSessionReview(options: {
  brokerRoot: string
  bot: Pick<BotDefinition, 'id' | 'name'>
  sinceSeq: number
  result: SessionReviewRunResult
  proposals: ProposalStore
  nowIso: string
}): { created: HostProposal[]; accumulated: HostProposal[] } {
  const { brokerRoot, bot, sinceSeq, result, proposals, nowIso } = options
  const wm = readSessionReviewWatermark(brokerRoot)
  const prevSeq = wm.botReviewedSeq?.[bot.id] ?? 0
  const nextSeq = Math.max(prevSeq, result.reviewedUpToSeq)
  if (nextSeq > prevSeq || wm.lastScanAt.length === 0) {
    wm.botReviewedSeq = { ...(wm.botReviewedSeq ?? {}), [bot.id]: nextSeq }
    wm.lastScanAt = nowIso
    writeSessionReviewWatermark(brokerRoot, wm)
  }

  const created: HostProposal[] = []
  const accumulated: HostProposal[] = []
  const evidenceRef = `bot:${bot.id}:seq-${sinceSeq + 1}-${result.reviewedUpToSeq}`

  for (const suggestion of result.suggestions) {
    const input =
      suggestion.kind === 'memory_update'
        ? {
            scope: DEVICE_HOST_SCOPE,
            title: suggestion.title,
            category: 'dcp_memory',
            severity: 'medium' as const,
            fingerprint: suggestion.fingerprint,
            summary: suggestion.rationale,
            context: `由 SessionReviewer 在 Bot「${bot.name}」(${bot.id}) 空闲复盘时自动识别（seq ${sinceSeq + 1}..${result.reviewedUpToSeq}）。`,
            proposedPlan: suggestion.memoryAddition,
            affectedFiles: ['memory.md'],
            evidenceRefs: [evidenceRef],
            applyAction: 'append_memory' as const,
          }
        : {
            scope: DEVICE_HOST_SCOPE,
            title: suggestion.title,
            category: 'ux_attention',
            severity: 'medium' as const,
            fingerprint: suggestion.fingerprint,
            summary: suggestion.rationale,
            context: `由 SessionReviewer 在 Bot「${bot.name}」(${bot.id}) 空闲复盘时自动识别重复运维模式（seq ${sinceSeq + 1}..${result.reviewedUpToSeq}）。`,
            proposedPlan: JSON.stringify(suggestion.draftFlow, null, 2),
            affectedFiles: ['flows.json'],
            evidenceRefs: [evidenceRef],
            applyAction: 'dispatch_task' as const,
          }
    const persisted = proposals.createOrAccumulate(input, nowIso)
    if (persisted !== null) {
      if (persisted.created) created.push(persisted.proposal)
      else accumulated.push(persisted.proposal)
    }
  }

  return { created, accumulated }
}
