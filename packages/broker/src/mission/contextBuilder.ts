import type {
  MissionFinalSummary,
  MissionLedger,
  MissionStage,
  MissionStageArtifacts,
  TaskDeliveryOverride,
} from '@starhive/protocol'

const MAX_UPSTREAM_CONTEXT_CHARS = 4_500

function asStr(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v.trim() : undefined
}

function asNum(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined
}

function asRec(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' ? (v as Record<string, unknown>) : undefined
}

/** 合并 Mission 级与 Stage 级 deliveryOverride（Stage 级字段优先；均未指定时返回 undefined 继承项目默认）。 */
export function mergeDeliveryOverrides(
  missionOverride?: TaskDeliveryOverride,
  stageOverride?: TaskDeliveryOverride,
): TaskDeliveryOverride | undefined {
  if (missionOverride === undefined && stageOverride === undefined) return undefined
  const merged: TaskDeliveryOverride = {
    ...(missionOverride ?? {}),
    ...(stageOverride ?? {}),
  }
  return Object.keys(merged).length > 0 ? merged : undefined
}

/** 从 `getTaskDetail` 响应提取阶段产出摘要，与既有 artifacts 合并。 */
export function extractStageArtifactsFromDetail(
  detail: Record<string, unknown> | null | undefined,
  existing?: MissionStageArtifacts,
): { artifacts?: MissionStageArtifacts; summary?: string } {
  if (detail === null || detail === undefined) {
    return {
      ...(existing !== undefined ? { artifacts: existing } : {}),
      ...(existing?.summary !== undefined ? { summary: existing.summary } : {}),
    }
  }
  const remote = asRec(detail.remoteStatus)
  const pr = asRec(remote?.pr)
  const worktree = asRec(detail.worktree)

  const branch = asStr(detail.branch) ?? asStr(worktree?.branch) ?? existing?.branch
  const prNumber = asNum(pr?.number) ?? existing?.prNumber
  const prUrl = asStr(pr?.url) ?? existing?.prUrl
  const prState = asStr(pr?.state) ?? existing?.prState
  const prDraft = typeof pr?.draft === 'boolean' ? pr.draft : existing?.prDraft
  const rawChanged = Array.isArray(detail.changedFiles)
    ? detail.changedFiles
        .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
        .slice(0, 100)
    : undefined
  const changedFiles =
    rawChanged !== undefined && rawChanged.length > 0 ? rawChanged : existing?.changedFiles
  const summary = asStr(detail.lastAssistantText)?.slice(0, 2000) ?? existing?.summary

  const artifacts: MissionStageArtifacts = {
    ...(branch !== undefined ? { branch } : {}),
    ...(prNumber !== undefined ? { prNumber } : {}),
    ...(prUrl !== undefined ? { prUrl } : {}),
    ...(prState !== undefined ? { prState } : {}),
    ...(prDraft !== undefined ? { prDraft } : {}),
    ...(changedFiles !== undefined && changedFiles.length > 0 ? { changedFiles } : {}),
    ...(summary !== undefined ? { summary } : {}),
  }
  const hasArtifacts = Object.keys(artifacts).length > 0
  return {
    ...(hasArtifacts ? { artifacts } : {}),
    ...(summary !== undefined ? { summary } : {}),
  }
}

export interface StageDeliveryAlert {
  downgradedToDraft: boolean
  downgradeReason?: string
  paused: boolean
  pausedReason?: string
  autoFixingCi: boolean
}

/** 检查任务详情中的交付托管状态（高危降级 Draft、暂停、或正在自动修 CI）。 */
export function extractDeliveryAlertFromDetail(
  detail: Record<string, unknown> | null | undefined,
): StageDeliveryAlert {
  const remote = asRec(detail?.remoteStatus)
  const delivery = asRec(detail?.delivery) ?? asRec(remote?.delivery)
  const policy = asRec(delivery?.policy)
  const phase = asStr(delivery?.phase)
  const downgradeReason = asStr(delivery?.downgradeReason)
  const highRiskPaths = Array.isArray(delivery?.highRiskMatchedPaths)
    ? delivery.highRiskMatchedPaths.filter((x): x is string => typeof x === 'string' && x.length > 0)
    : []
  const pausedReason = asStr(delivery?.pausedReason)
  const downgradedToDraft = downgradeReason !== undefined || highRiskPaths.length > 0
  const autoFixingCi = phase === 'fixing_ci' && policy?.autoFixCi === true
  return {
    downgradedToDraft,
    ...(downgradeReason !== undefined
      ? { downgradeReason }
      : highRiskPaths.length > 0
        ? { downgradeReason: `命中高危路径（${highRiskPaths.slice(0, 5).join('、')}），已降级为 Draft PR` }
        : {}),
    paused: phase === 'paused',
    ...(pausedReason !== undefined ? { pausedReason } : {}),
    autoFixingCi,
  }
}

/** 将上游已完成阶段的产出摘要、PR 链接与变更文件注入下游阶段 Prompt 上下文。 */
export function buildStagePromptWithUpstreamContext(
  ledger: MissionLedger,
  stage: MissionStage,
): string {
  const stages = ledger.stages ?? []
  if (stage.dependsOn.length === 0 || stages.length === 0) return stage.prompt

  const byId = new Map<string, MissionStage>()
  for (const s of stages) byId.set(s.id, s)

  const blocks: string[] = []
  for (const depId of stage.dependsOn) {
    const dep = byId.get(depId)
    if (dep === undefined) continue
    const lines: string[] = [`- 阶段「${dep.title}」(${dep.id}) | 状态：${dep.status}`]
    if (dep.chatId !== undefined) lines.push(`  任务 ID：${dep.chatId}`)
    const art = dep.artifacts
    if (art?.branch !== undefined) lines.push(`  分支：${art.branch}`)
    if (art?.prNumber !== undefined) {
      const prMeta = art.prState !== undefined ? ` (${art.prState})` : ''
      const prLink = art.prUrl !== undefined ? ` ${art.prUrl}` : ''
      lines.push(`  PR：#${art.prNumber}${prMeta}${prLink}`)
    }
    if (art?.changedFiles !== undefined && art.changedFiles.length > 0) {
      const preview = art.changedFiles.slice(0, 20).join(', ')
      const more = art.changedFiles.length > 20 ? ` 等共 ${art.changedFiles.length} 个文件` : ''
      lines.push(`  变更文件：${preview}${more}`)
    }
    const summaryText = dep.summary ?? art?.summary
    if (summaryText !== undefined && summaryText.length > 0) {
      lines.push(`  产出摘要：${summaryText.slice(0, 800)}`)
    }
    blocks.push(lines.join('\n'))
  }

  if (blocks.length === 0) return stage.prompt

  let header = `【上游阶段产出上下文 · Mission: ${ledger.goal.slice(0, 120)}】\n${blocks.join('\n\n')}`
  if (header.length > MAX_UPSTREAM_CONTEXT_CHARS) {
    header = `${header.slice(0, MAX_UPSTREAM_CONTEXT_CHARS - 20)}\n…(已截断)`
  }
  return `${header}\n\n${stage.prompt}`
}

/** 汇总所有阶段结果生成 MissionFinalSummary。 */
export function buildMissionFinalSummary(
  ledger: MissionLedger,
  outcome: 'succeeded' | 'partial' | 'cancelled',
  nowIso: string,
  extraNote?: string,
): MissionFinalSummary {
  const stages = ledger.stages ?? []
  const deliverables: string[] = []
  const lines: string[] = []
  for (const s of stages) {
    const prRef =
      s.artifacts?.prNumber !== undefined
        ? `PR #${s.artifacts.prNumber}${s.artifacts.prUrl ? ` (${s.artifacts.prUrl})` : ''}`
        : undefined
    if (prRef !== undefined) {
      deliverables.push(`${s.title}: ${prRef}`.slice(0, 512))
    } else if (s.status === 'completed' || s.status === 'merged') {
      deliverables.push(`${s.title} (${s.status})`.slice(0, 512))
    }
    lines.push(`- [${s.status}] ${s.title}${prRef !== undefined ? ` · ${prRef}` : ''}`)
  }
  const heading =
    outcome === 'succeeded'
      ? `Mission 已完成（共 ${stages.length} 个阶段）：`
      : outcome === 'cancelled'
        ? `Mission 已取消${extraNote ? `（${extraNote}）` : ''}：`
        : `Mission 部分完成${extraNote ? `（${extraNote}）` : ''}：`
  const body = [heading, ...lines].join('\n').slice(0, 4000)
  return {
    outcome,
    summary: body,
    deliverables: deliverables.slice(0, 32),
    completedAt: nowIso,
  }
}
