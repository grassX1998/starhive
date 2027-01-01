import type {
  MissionAcceptanceCriterion,
  MissionLedger,
  MissionProgress,
  MissionStage,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import type { TaskStalledNotice } from '../chat/managerParts/types.js'
import type { Logger } from '../log.js'
import { isAutoRecyclableMissionLedger } from './missionAutoRecycle.js'
import type { MissionRunnerNotification } from './types.js'

const MAX_NOTICE_CHARS = 6_000

function formatStageLine(
  stage: MissionStage,
  verbose: boolean,
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[],
): string {
  const lines: string[] = [
    `- 阶段「${stage.title}」(${stage.id}) | 状态：${stage.status}${stage.failureCount > 0 ? ` | 失败次数：${stage.failureCount}` : ''}`,
  ]
  if (stage.chatId !== undefined) lines.push(`  任务 ID：${stage.chatId}`)
  if (stage.errorReason !== undefined && stage.errorReason.trim().length > 0) {
    lines.push(`  异常/暂停原因：${stage.errorReason.slice(0, 600)}`)
  }
  const art = stage.artifacts
  if (art?.branch !== undefined) lines.push(`  分支：${art.branch}`)
  if (art?.prNumber !== undefined) {
    const stateTag = art.prState !== undefined ? ` (${art.prState}${art.prDraft ? ', Draft' : ''})` : ''
    const urlTag = art.prUrl !== undefined ? ` ${art.prUrl}` : ''
    lines.push(`  PR：#${art.prNumber}${stateTag}${urlTag}`)
  }
  if (art?.changedFiles !== undefined && art.changedFiles.length > 0) {
    const maxShow = verbose ? 20 : 8
    const preview = art.changedFiles.slice(0, maxShow).join(', ')
    const more = art.changedFiles.length > maxShow ? ` 等共 ${art.changedFiles.length} 个文件` : ''
    lines.push(`  已产出文件：${preview}${more}`)
  }
  if (art?.verifyResult !== undefined) {
    const vr = art.verifyResult
    lines.push(`  验收裁决：[${vr.tier}] ${vr.verdict.toUpperCase()} — ${vr.summary.slice(0, 300)}`)
    const blocking = vr.findings.filter(f => f.severity === 'P0' || f.severity === 'P1')
    if (blocking.length > 0) {
      lines.push(`  阻断性缺陷清单（共 ${blocking.length} 项）：`)
      for (const f of blocking.slice(0, 8)) {
        lines.push(`    - [${f.severity}] ${f.title}${f.file ? ` (${f.file})` : ''}：${f.detail.slice(0, 200)}`)
      }
    }
    const criteriaResults = vr.criteriaResults ?? []
    const declaredCriteria = acceptanceCriteria ?? []
    if (criteriaResults.length > 0 || declaredCriteria.length > 0) {
      const declaredById = new Map(declaredCriteria.map(ac => [ac.id, ac]))
      const metCount = criteriaResults.filter(c => c.status === 'met').length
      const unmetCount = criteriaResults.filter(c => c.status === 'unmet').length
      const waivedCount = criteriaResults.filter(c => c.status === 'waived').length
      const seenIds = new Set(criteriaResults.map(c => c.id))
      const missingCriteria = declaredCriteria.filter(ac => !seenIds.has(ac.id))
      const missingPart = missingCriteria.length > 0 ? ` / missing=${missingCriteria.length}` : ''
      const declaredPart = declaredCriteria.length > 0 ? `（共声明 ${declaredCriteria.length} 项）` : ''
      lines.push(`  RTM 覆盖：met=${metCount} / unmet=${unmetCount} / waived=${waivedCount}${missingPart}${declaredPart}`)

      const gaps: string[] = []
      for (const c of criteriaResults) {
        const declared = declaredById.get(c.id)
        if (c.status === 'unmet') {
          const summaryPart = declared ? ` ${declared.summary.slice(0, 120)}` : ''
          const evidencePart = c.evidence ? `：${c.evidence.slice(0, 160)}` : ''
          gaps.push(`    - [UNMET] ${c.id}${summaryPart}${evidencePart}`)
        } else if (c.status === 'waived') {
          const emptyReason = c.waiveReason === undefined || c.waiveReason.trim().length === 0
          const illegalMandatory = declared !== undefined && declared.mandatory !== false
          if (illegalMandatory || emptyReason) {
            const detail = illegalMandatory
              ? '必达项禁止自动豁免'
              : '缺少非空 waiveReason'
            gaps.push(`    - [违规 WAIVED] ${c.id}：${detail}`)
          }
        }
      }
      for (const ac of missingCriteria) {
        gaps.push(`    - [MISSING] ${ac.id}：${ac.summary.slice(0, 140)}`)
      }
      if (gaps.length > 0) {
        lines.push(`  RTM 缺口明细（共 ${gaps.length} 项）：`)
        for (const g of gaps.slice(0, 8)) {
          lines.push(g)
        }
      }
    }
  }
  const summaryText = stage.summary ?? art?.summary
  if (summaryText !== undefined && summaryText.trim().length > 0) {
    lines.push(`  阶段摘要：${summaryText.slice(0, verbose ? 800 : 300)}`)
  }
  return lines.join('\n')
}

/**
 * 为 Owner Plan Task 构造结构化 Mission 状态事件消息（含失败 Stage 摘要、PR 状态、已产出文件与行动指引）。
 */
export function buildOwnerPlanMissionNotice(notification: MissionRunnerNotification): string {
  const ledger = notification.ledger
  const stages = ledger?.stages ?? []
  const doneCount = notification.progress.doneStages ?? 0
  const totalCount = notification.progress.totalStages ?? stages.length
  const goal = ledger?.goal ?? notification.summary

  if (notification.kind === 'mission_paused') {
    const focusStages = stages.filter(
      stage =>
        stage.id === notification.stageId ||
        stage.status === 'failed' ||
        stage.status === 'paused',
    )
    const completedStages = stages.filter(
      stage =>
        stage.status === 'merged' || stage.status === 'completed' || stage.status === 'skipped',
    )
    const sections: string[] = [
      '[Starhive Mission 监护通知 · 已暂停待介入]',
      `Mission ID：${notification.missionChatId}`,
      `目标：${goal.slice(0, 300)}`,
      `当前进度：${doneCount}/${totalCount} 阶段已完成（失败 ${notification.progress.failedStages ?? 0}，暂停 ${notification.progress.pausedStages ?? 0}）`,
      `暂停原因：${notification.reason ?? ledger?.pausedReason ?? notification.summary}`,
    ]
    if (focusStages.length > 0) {
      sections.push(
        '',
        '【触发暂停 / 异常阶段详情】',
        ...focusStages.map(stage => formatStageLine(stage, true, ledger?.acceptanceCriteria)),
      )
    }
    if (completedStages.length > 0) {
      sections.push(
        '',
        '【已完成阶段产出】',
        ...completedStages.map(stage => formatStageLine(stage, false, ledger?.acceptanceCriteria)),
      )
    }
    sections.push(
      '',
      '【监护行动指引】',
      '- 可调用 `get_managed_mission` 查看完整账本与阶段依赖；',
      '- 若需修订未执行/失败阶段定义或拆分补丁阶段，请调用 `update_mission_stages`（仅允许修改 `pending`/`failed` 阶段，严禁篡改已运行/已合并阶段）；',
      '- 修复 DAG 后可调用 `control_mission(action="resume" | "skip_stage" | "rerun_verify")` 继续推进或重跑终态验收；',
      '- 若涉及高风险冲突、方案方向变更或需人工拍板，请调用 `control_mission(action="escalate", reason=...)` 向 HostAgent / 用户上报「需人工决策」摘要。',
    )
    const text = sections.join('\n')
    return text.length > MAX_NOTICE_CHARS ? `${text.slice(0, MAX_NOTICE_CHARS - 20)}\n…(已截断)` : text
  }

  if (notification.kind === 'stage_stalled') {
    const focusStage = stages.find(stage => stage.id === notification.stageId)
    const sections: string[] = [
      '[Starhive Mission 监护告警 · 阶段任务疑似停滞]',
      `Mission ID：${notification.missionChatId}`,
      `目标：${goal.slice(0, 300)}`,
      `当前进度：${doneCount}/${totalCount} 阶段已完成`,
      `停滞告警：${notification.reason ?? notification.summary}`,
    ]
    if (focusStage !== undefined) {
      sections.push('', '【停滞阶段详情】', formatStageLine(focusStage, true, ledger?.acceptanceCriteria))
    }
    sections.push(
      '',
      '【监护处理建议】',
      '- 严禁仅凭草稿输出放行验收或盲目跳过；请先检查该子任务是否因后台工具/交互命令挂起；',
      '- 确认卡死后可按需重启该任务引擎、跳过阶段或通过 `control_mission(action="escalate", reason=...)` 上报人工处理。',
    )
    const text = sections.join('\n')
    return text.length > MAX_NOTICE_CHARS ? `${text.slice(0, MAX_NOTICE_CHARS - 20)}\n…(已截断)` : text
  }

  // mission_completed
  const sections: string[] = [
    '[Starhive Mission 监护通知 · 全部阶段已完成待验收]',
    `Mission ID：${notification.missionChatId}`,
    `目标：${goal.slice(0, 300)}`,
    `最终进度：${doneCount}/${totalCount} 阶段已全部完成`,
  ]
  if (ledger?.finalSummary?.summary !== undefined) {
    sections.push('', '【完成汇总】', ledger.finalSummary.summary.slice(0, 1200))
  }
  if (stages.length > 0) {
    sections.push(
      '',
      '【各阶段交付产出】',
      ...stages.map(stage => formatStageLine(stage, true, ledger?.acceptanceCriteria)),
    )
  }
  sections.push(
    '',
    '【端到端验收指引】',
    '- 请对照原定设计方案核验各阶段 PR、变更文件与验收标准，并向用户汇报最终验收结论或后续跟进建议。',
  )
  const text = sections.join('\n')
  return text.length > MAX_NOTICE_CHARS ? `${text.slice(0, MAX_NOTICE_CHARS - 20)}\n…(已截断)` : text
}

export interface MissionNotificationRouteDeps {
  brokerRoot: string
  /** 向归属 Owner Plan Task 注入结构化状态事件并唤醒。返回 true 表示投递成功。 */
  deliverToOwnerPlan: (
    planChatId: string,
    text: string,
    notification: MissionRunnerNotification,
  ) => Promise<boolean>
  /** 向 HostAgent / Bot 推送控制面事件。 */
  deliverToHostAgent: (input: {
    ownerBotId?: string
    summary: string
    dedupeKey: string
    chatId: string
    at: string
  }) => void
  logger?: Logger
}

export interface MissionNotificationRouteResult {
  notifiedOwnerPlan: boolean
  notifiedHostAgent: boolean
  fallbackToHostAgent: boolean
  deferredToAutoRecycle?: boolean
}

/**
 * 统一执行 Mission 事件定向唤醒与 HostAgent / Bot 去重路由：
 * - `stage_dispatched`：静默忽略；
 * - 满足 0-Token 自动安全回收资格的 `mission_completed`（方案 A）：T+0s 静默进入宽限期队列，
 *   待宽限期满由 `MissionAutoRecycler` 完成终态子任务/主卡/`ownerPlanChatId` 原子收口后统一汇报唯一 1 次；
 * - 不满足自动回收资格的 `mission_completed`（如跳过验收/无终态验收兜底的跳过）：立即定向唤醒 Owner Plan 与 HostAgent 人工复核；
 * - `mission_paused` / `stage_stalled`：优先定向唤醒 Owner Plan Task，不可用时兜底转交 HostAgent；
 * - `mission_cancelled`：终态摘要通知 HostAgent。
 */
export async function routeMissionNotification(
  ev: MissionRunnerNotification,
  deps: MissionNotificationRouteDeps,
): Promise<MissionNotificationRouteResult> {
  if (ev.kind === 'stage_dispatched') {
    return { notifiedOwnerPlan: false, notifiedHostAgent: false, fallbackToHostAgent: false }
  }

  const autoRecyclableCompleted =
    ev.kind === 'mission_completed' &&
    ev.ledger !== undefined &&
    isAutoRecyclableMissionLedger(ev.ledger)
  if (autoRecyclableCompleted) {
    return {
      notifiedOwnerPlan: false,
      notifiedHostAgent: false,
      fallbackToHostAgent: false,
      deferredToAutoRecycle: true,
    }
  }

  const dedupeKey = `mission:${ev.missionChatId}:${ev.kind}:${ev.stageId ?? 'all'}:${ev.at}`
  const targetChatId = ev.stageChatId ?? ev.missionChatId
  const hostSummary =
    ev.kind === 'mission_completed'
      ? `${ev.summary}（含跳过/未启用自动归档，请人工复核后再决定是否归档）`
      : ev.summary

  const pushToHost = (summary = hostSummary): void => {
    deps.deliverToHostAgent({
      ...(ev.ownerBotId !== undefined ? { ownerBotId: ev.ownerBotId } : {}),
      summary,
      dedupeKey,
      chatId: targetChatId,
      at: ev.at,
    })
  }

  const ownerPlanChatId = ev.ownerPlanChatId
  if (ownerPlanChatId === undefined) {
    pushToHost()
    return { notifiedOwnerPlan: false, notifiedHostAgent: true, fallbackToHostAgent: false }
  }

  const shouldWakePlan =
    ev.kind === 'mission_paused' ||
    ev.kind === 'stage_stalled' ||
    ev.kind === 'mission_completed'
  let notifiedOwnerPlan = false
  if (shouldWakePlan) {
    const planMeta = await readChatMeta(deps.brokerRoot, ownerPlanChatId).catch(() => null)
    const planActive =
      planMeta !== null && planMeta.archived !== true && planMeta.closedAt === undefined
    if (planActive) {
      try {
        const text = buildOwnerPlanMissionNotice(ev)
        notifiedOwnerPlan = await deps.deliverToOwnerPlan(ownerPlanChatId, text, ev)
      } catch (err) {
        deps.logger?.warn(
          `deliver mission notice to ownerPlanChatId=${ownerPlanChatId} failed: ${String(err)}`,
        )
        notifiedOwnerPlan = false
      }
    }
  }

  // HostAgent / Bot 侧去重策略：仅接收终态（不合格 completed / cancelled），或当 mission_paused/stage_stalled 投递给 Plan Task 失败时兜底接收。
  if (ev.kind === 'mission_completed' || ev.kind === 'mission_cancelled') {
    pushToHost()
    return { notifiedOwnerPlan, notifiedHostAgent: true, fallbackToHostAgent: false }
  }

  if (!notifiedOwnerPlan) {
    pushToHost(`${ev.summary}（归属 Plan Task ${ownerPlanChatId} 当前不可用，已兜底转交 HostAgent）`)
    return { notifiedOwnerPlan: false, notifiedHostAgent: true, fallbackToHostAgent: true }
  }

  return { notifiedOwnerPlan: true, notifiedHostAgent: false, fallbackToHostAgent: false }
}

/** 构造阶段任务达到 critical 停滞阈值时的 MissionRunner 告警通知（不强杀任务，不篡改阶段状态）。 */
export function buildStageStalledNotification(input: {
  missionChatId: string
  ledger: MissionLedger
  stage: MissionStage
  notice: TaskStalledNotice
  progress: MissionProgress
}): MissionRunnerNotification {
  const silentMin = Math.max(1, Math.round(input.notice.silentMs / 60_000))
  const toolPart = input.notice.activeToolSummary
    ? `（等待工具：${input.notice.activeToolSummary}）`
    : ''
  const reason = `阶段「${input.stage.title}」(${input.stage.id}) 子任务 ${input.notice.chatId} 已静默 ${silentMin}m 疑似停滞${toolPart}`
  return {
    kind: 'stage_stalled',
    missionChatId: input.missionChatId,
    stageId: input.stage.id,
    stageChatId: input.notice.chatId,
    reason,
    summary: `Mission「${input.ledger.goal.slice(0, 80)}」${reason}`,
    progress: input.progress,
    ledger: input.ledger,
    at: input.notice.stalledSince,
    ...(input.ledger.ownerBotId !== undefined ? { ownerBotId: input.ledger.ownerBotId } : {}),
    ...(input.ledger.ownerPlanChatId !== undefined
      ? { ownerPlanChatId: input.ledger.ownerPlanChatId }
      : {}),
  }
}

/** 构造 Plan Task 显式上报给 HostAgent / Bot 的「需人工决策」摘要。 */
export function buildPlanEscalationSummary(input: {
  missionChatId: string
  planChatId: string
  ledger: MissionLedger
  reason: string
  stageId?: string
  recommendation?: string
}): string {
  const parts: string[] = [
    `[Plan Task 上报 · 需人工决策] Mission「${input.ledger.goal.slice(0, 80)}」(${input.missionChatId})`,
    `来源方案任务：${input.planChatId}`,
    ...(input.stageId !== undefined ? [`关联阶段：${input.stageId}`] : []),
    `决策原因：${input.reason.slice(0, 600)}`,
    ...(input.recommendation !== undefined
      ? [`建议操作：${input.recommendation.slice(0, 400)}`]
      : []),
  ]
  return parts.join(' | ')
}
