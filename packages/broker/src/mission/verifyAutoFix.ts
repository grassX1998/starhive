import {
  isBlockingVerifyFindingSeverity,
  isMissionStageSatisfied,
  MAX_MISSION_STAGES,
  type MissionLedger,
  type MissionStage,
  type MissionVerifyResult,
  type ProjectVcsKind,
} from '@starhive/protocol'

import { applyMissionResumed, resetStageToPending } from './ledgerTransitions.js'
import { findExecuteLeafStageIds, isVerifyMissionStage } from './verifyStageBuilder.js'

/** 受控自迭代修复的硬轮次上限（防止死循环）。 */
export const MAX_VERIFY_AUTO_FIX_ROUNDS = 2
export const VERIFY_FIX_STAGE_ID_PREFIX = 'verify-fix-'

const VERIFY_FIX_ID_RE = /^verify-fix-(\d+)$/
const MAX_PROMPT_CHARS = 7800

/** 判断阶段 ID 是否为自动验收修复阶段 (`verify-fix-<n>`)。 */
export function isVerifyAutoFixStageId(stageId: string): boolean {
  return VERIFY_FIX_ID_RE.test(stageId)
}

/** 统计账本中已插入的自动验收修复轮次。 */
export function countVerifyAutoFixRounds(stages: readonly MissionStage[]): number {
  let count = 0
  for (const stage of stages) {
    if (isVerifyAutoFixStageId(stage.id)) count += 1
  }
  return count
}

/** 计算允许的最大自动修复轮次（受全局硬上限 2 轮约束）。 */
export function resolveEffectiveMaxFixRounds(ledger: MissionLedger): number {
  const configured = ledger.verificationPolicy?.maxFixRounds ?? MAX_VERIFY_AUTO_FIX_ROUNDS
  return Math.max(0, Math.min(configured, MAX_VERIFY_AUTO_FIX_ROUNDS))
}

function buildFixStagePrompt(input: {
  ledger: MissionLedger
  verifyResult: MissionVerifyResult
  round: number
  maxRounds: number
  isNonGit: boolean
  isGitLocal: boolean
}): string {
  const { ledger, verifyResult, round, maxRounds, isNonGit, isGitLocal } = input
  const blocking = verifyResult.findings.filter(f => isBlockingVerifyFindingSeverity(f.severity))
  const unmetCriteria = (verifyResult.criteriaResults ?? []).filter(c => c.status === 'unmet')
  const acById = new Map((ledger.acceptanceCriteria ?? []).map(ac => [ac.id, ac]))
  const failedChecks = verifyResult.checks.filter(c => c.status === 'fail')
  const executeStages = (ledger.stages ?? []).filter(s => !isVerifyMissionStage(s))

  const sections: string[] = [
    `# Mission 验收失败受控自迭代修复（第 ${round}/${maxRounds} 轮）`,
    '',
    `> Mission 目标：${ledger.goal}`,
    `> 上轮验收结论：[${verifyResult.tier}] FAIL — ${verifyResult.summary}`,
  ]

  if (blocking.length > 0) {
    sections.push(
      '',
      '## 待修复的 P0/P1 阻断性缺陷清单',
      ...blocking.map(
        (f, idx) =>
          `${idx + 1}. **[${f.severity}] ${f.title}**${f.file ? `（\`${f.file}\`）` : ''}\n   ${f.detail}`,
      ),
    )
  }

  if (unmetCriteria.length > 0) {
    sections.push(
      '',
      '## 未满足的验收标准（RTM AC）',
      ...unmetCriteria.map((c, idx) => {
        const ac = acById.get(c.id)
        const meta = ac
          ? `（认领阶段：\`${ac.ownerStageId}\` | 类型：\`${ac.verifyKind}\` | ${ac.mandatory !== false ? '必达' : '可选'}）：${ac.summary}`
          : ''
        const evidence = c.evidence ? `\n   验收反馈证据：${c.evidence.slice(0, 600)}` : ''
        return `${idx + 1}. **${c.id}**${meta}${evidence}`
      }),
    )
  }

  if (failedChecks.length > 0) {
    sections.push(
      '',
      '## 失败检查项与输出证据',
      ...failedChecks.map(c => {
        const cmdPart = c.command ? ` | 命令：\`${c.command}\`` : ''
        const evidencePart = c.evidence ? `\n   输出：${c.evidence.slice(0, 600)}` : ''
        return `- **${c.name}**${cmdPart}${evidencePart}`
      }),
    )
  }

  const prLines: string[] = []
  for (const s of executeStages) {
    const art = s.artifacts
    if (art?.prNumber !== undefined || (art?.changedFiles?.length ?? 0) > 0) {
      const prText =
        art?.prNumber !== undefined
          ? `PR #${art.prNumber}${art.prState ? ` (${art.prState})` : ''}${art.prUrl ? ` ${art.prUrl}` : ''}`
          : '无 PR'
      const files = art?.changedFiles?.slice(0, 12).join(', ')
      const filesPart = files ? ` | 变更文件：${files}` : ''
      prLines.push(`- 阶段「${s.title}」(${s.id})：${prText}${filesPart}`)
    }
  }
  if (prLines.length > 0) {
    sections.push('', '## 原实施阶段 PR 上下文', ...prLines)
  }

  const fixActionSummary =
    blocking.length > 0 && unmetCriteria.length > 0
      ? '逐项修复上述全部 P0/P1 缺陷并补齐未满足的 RTM 验收标准，补充必要的回归测试覆盖；'
      : unmetCriteria.length > 0
        ? '逐项补齐上述未满足的 RTM 验收标准，并补充必要的回归测试覆盖；'
        : '逐项修复上述全部 P0/P1 缺陷，并补充必要的回归测试覆盖；'

  sections.push(
    '',
    '## 修复与交付要求',
    `1. ${fixActionSummary}`,
    '2. 在本地重新运行失败检查项及仓库验证命令，确保全部通过；',
    isNonGit
      ? '3. 完成后汇报修复摘要与验证证据，等待主控重跑终态自动验收。'
      : isGitLocal
        ? '3. 在当前隔离 worktree 分支完成本地提交并汇报修复摘要与验证证据（本地仓无远端，无需 push 或创建 PR），等待主控重跑终态自动验收。'
        : '3. 按仓库交付规范提交修复、创建 PR 并推进合入主分支；PR 合并后 Broker 将自动重跑终态验收。若对齐最新远端基线（`origin/<base>`）后确认缺陷已不存在且全部验收命令全绿，请保持工作区零改动并输出实测证据后结束（无需创建空提交或空 PR），Broker 将自动跳过本修复阶段并重跑终态验收。',
  )

  const text = sections.join('\n')
  return text.length > MAX_PROMPT_CHARS ? `${text.slice(0, MAX_PROMPT_CHARS - 20)}\n…(已截断)` : text
}

export type VerifyAutoFixPlan =
  | {
      action: 'auto_fix'
      round: number
      fixStage: MissionStage
      nextLedger: MissionLedger
    }
  | {
      action: 'pause'
      reason: string
    }

/**
 * 策略 B（显式 opt-in `onFail: 'auto_fix'`）决策器：
 * - 默认策略 A（`onFail !== 'auto_fix'`）直接回落暂停；
 * - 仅当存在结构化 P0/P1 缺陷或 RTM `unmet` AC、已修复轮次未达上限（硬上限 2 轮）、未超 `maxChildTasks` 与阶段数上限时，
 *   构造 `verify-fix-<round>` 实施阶段并重置 `verify` 阶段依赖新修复阶段；
 * - 若无 P0/P1 且无 `unmet`（如仅因 `mandatory` AC 违规 `waived` 或 `criteriaResults` 缺失/格式错误拒判），
 *   回落策略 A 暂停转 Owner Plan Task / 人工处理（可按需调 `rerun_verify` 或 `escalate`）。
 */
export function planVerifyAutoFix(input: {
  ledger: MissionLedger
  verifyStage: MissionStage
  verifyResult?: MissionVerifyResult
  failReason: string
  vcsKind?: ProjectVcsKind
  nowIso: string
}): VerifyAutoFixPlan {
  const { ledger, verifyStage, verifyResult, failReason, vcsKind, nowIso } = input
  if (ledger.verificationPolicy?.onFail !== 'auto_fix') {
    return { action: 'pause', reason: failReason }
  }
  if (!ledger.budget.autoAdvanceEnabled) {
    return { action: 'pause', reason: failReason }
  }
  if (verifyResult === undefined) {
    return { action: 'pause', reason: failReason }
  }
  const blocking = verifyResult.findings.filter(f => isBlockingVerifyFindingSeverity(f.severity))
  const unmetCriteria = (verifyResult.criteriaResults ?? []).filter(c => c.status === 'unmet')
  if (blocking.length === 0 && unmetCriteria.length === 0) {
    return { action: 'pause', reason: failReason }
  }

  const stages = ledger.stages ?? []
  const lastFixStage = [...stages].reverse().find(s => isVerifyAutoFixStageId(s.id))
  if (lastFixStage?.artifacts?.noOp === true) {
    return {
      action: 'pause',
      reason: `上一轮自动修复阶段（${lastFixStage.id}）已判定无有效改动（no-op）但重跑验收仍未通过，已触发反循环保护暂停 Mission，转人工拍板：${failReason}`.slice(
        0,
        1000,
      ),
    }
  }
  const maxRounds = resolveEffectiveMaxFixRounds(ledger)
  const usedRounds = countVerifyAutoFixRounds(stages)
  if (usedRounds >= maxRounds) {
    return {
      action: 'pause',
      reason: `自动修复已达上限（${usedRounds}/${maxRounds} 轮），转人工拍板：${failReason}`.slice(0, 1000),
    }
  }
  if (ledger.budget.childTasksCreated + 2 > ledger.budget.maxChildTasks) {
    return {
      action: 'pause',
      reason: `已达子任务数量上限或剩余预算不足 2 槽（已用 ${ledger.budget.childTasksCreated}/${ledger.budget.maxChildTasks}，每轮自动修复需修复 + 重验 2 槽），无法启动第 ${usedRounds + 1} 轮自动修复，转人工拍板：${failReason}`.slice(
        0,
        1000,
      ),
    }
  }
  if (stages.length >= MAX_MISSION_STAGES) {
    return {
      action: 'pause',
      reason: `Mission 阶段数量已达上限 (${MAX_MISSION_STAGES})，无法插入自动修复阶段：${failReason}`.slice(
        0,
        1000,
      ),
    }
  }

  const nextRound = usedRounds + 1
  const fixStageId = `${VERIFY_FIX_STAGE_ID_PREFIX}${nextRound}`
  if (stages.some(s => s.id === fixStageId)) {
    return { action: 'pause', reason: failReason }
  }

  const executeStages = stages.filter(s => !isVerifyMissionStage(s))
  // 严禁在 inspectProject 瞬态失败（vcsKind === undefined）时仅凭 advanceOn === 'completed' 误判为 non-git 并透传 inplace
  const isNonGit = vcsKind === 'non-git'
  const isGitLocal = vcsKind === 'git-local'
  const advanceOn = isNonGit || isGitLocal ? 'completed' : 'pr_merged'

  // Git 仓（含未知/瞬态失败兜底）强制走 worktree，优先选取非 inplace 的实施阶段继承配置，严禁透传 inplace
  const reversedExec = [...executeStages].reverse()
  const templateStage = isNonGit
    ? executeStages[executeStages.length - 1]
    : reversedExec.find(s => s.workspaceMode !== 'inplace' && s.advanceOn === 'pr_merged') ??
      reversedExec.find(s => s.workspaceMode !== 'inplace') ??
      reversedExec.find(s => s.advanceOn === 'pr_merged') ??
      executeStages[executeStages.length - 1]

  const fixDescription =
    blocking.length > 0 && unmetCriteria.length > 0
      ? `修复验收发现的 ${blocking.length} 项 P0/P1 缺陷与 ${unmetCriteria.length} 项未满足 RTM 验收标准`
      : unmetCriteria.length > 0
        ? `补齐验收未满足的 ${unmetCriteria.length} 项 RTM 验收标准`
        : `修复验收发现的 ${blocking.length} 项 P0/P1 阻断性缺陷`

  const fixStage: MissionStage = {
    id: fixStageId,
    kind: 'execute',
    title: `验收缺陷修复（第 ${nextRound} 轮）`,
    description: fixDescription,
    prompt: buildFixStagePrompt({
      ledger,
      verifyResult,
      round: nextRound,
      maxRounds,
      isNonGit,
      isGitLocal,
    }),
    projectPath: verifyStage.projectPath,
    dependsOn: [...verifyStage.dependsOn],
    status: 'pending',
    advanceOn,
    ...(templateStage?.deliveryOverride !== undefined
      ? { deliveryOverride: templateStage.deliveryOverride }
      : {}),
    ...(templateStage?.baseRef !== undefined ? { baseRef: templateStage.baseRef } : {}),
    ...(templateStage?.engine !== undefined ? { engine: templateStage.engine } : {}),
    ...(templateStage?.model !== undefined ? { model: templateStage.model } : {}),
    ...(!isNonGit
      ? { workspaceMode: 'worktree' as const }
      : templateStage?.workspaceMode !== undefined
        ? { workspaceMode: templateStage.workspaceMode }
        : {}),
    ...(isNonGit && templateStage?.autoApplyCopy !== undefined
      ? { autoApplyCopy: templateStage.autoApplyCopy }
      : {}),
    ...(templateStage?.deviceId !== undefined ? { deviceId: templateStage.deviceId } : {}),
    failureCount: 0,
    updatedAt: nowIso,
  }

  const resetVerify: MissionStage = {
    ...resetStageToPending(verifyStage, nowIso),
    dependsOn: [fixStageId],
  }

  const nextStages: MissionStage[] = []
  for (const s of stages) {
    if (s.id === verifyStage.id) {
      nextStages.push(fixStage, resetVerify)
    } else {
      nextStages.push(s)
    }
  }

  const nextLedger: MissionLedger = {
    ...ledger,
    stages: nextStages,
    updatedAt: nowIso,
  }
  delete nextLedger.pausedReason
  delete nextLedger.waitingReason

  return { action: 'auto_fix', round: nextRound, fixStage, nextLedger }
}

export interface RerunVerifyPlan {
  stagesToStop: MissionStage[]
  unbindChatIds: string[]
  nextLedger: MissionLedger
}

/**
 * 原子构造 `rerun_verify` 账本变更计划：
 * 1. 收集并跳过所有未完成的 `verify-fix-*` 阶段；
 * 2. 重置 `__verify__`（或 `kind: 'verify'`）阶段，清除旧 `chatId` / `artifacts` / `verifyResult`，
 *    并将 `dependsOn` 恢复为最新有效实施叶节点（排除已跳过的 `verify-fix-*`）；
 * 3. 将 Mission 恢复为 `running` 态以供立即派发复验。
 */
export function planRerunVerify(input: {
  ledger: MissionLedger
  reason?: string
  nowIso: string
}): RerunVerifyPlan {
  const { ledger, nowIso } = input
  if (ledger.phase === 'completed' || ledger.phase === 'cancelled') {
    throw new Error(`Mission 已处于终态 (${ledger.phase})，无法重跑验收`)
  }
  if (ledger.phase === 'planning') {
    throw new Error('Mission 尚处于 planning 草案态，请先启动 Mission')
  }
  const stages = ledger.stages ?? []
  const verifyStage = stages.find(isVerifyMissionStage)
  if (verifyStage === undefined) {
    throw new Error('Mission 不存在验收阶段，无法执行 rerun_verify')
  }

  const skipReason = (input.reason?.trim() || '触发 rerun_verify，跳过未完成的自动修复阶段').slice(
    0,
    1000,
  )
  const stagesToStop: MissionStage[] = []
  const unbindChatIds: string[] = []

  const interimStages = stages.map(s => {
    if (isVerifyAutoFixStageId(s.id) && !isMissionStageSatisfied(s)) {
      if (s.chatId !== undefined) {
        stagesToStop.push(s)
        unbindChatIds.push(s.chatId)
      }
      return {
        ...s,
        status: 'skipped' as const,
        summary: skipReason,
        errorReason: skipReason,
        completedAt: nowIso,
        updatedAt: nowIso,
      }
    }
    return s
  })

  if (verifyStage.chatId !== undefined) {
    if (!isMissionStageSatisfied(verifyStage)) {
      stagesToStop.push(verifyStage)
    }
    unbindChatIds.push(verifyStage.chatId)
  }

  // 计算有效实施叶节点（排除 verify 阶段与所有已跳过的 verify-fix-* 阶段）
  const activeExecuteStages = interimStages.filter(
    s => !isVerifyMissionStage(s) && !(isVerifyAutoFixStageId(s.id) && s.status === 'skipped'),
  )
  const verifyDependsOn = findExecuteLeafStageIds(activeExecuteStages)

  const nextStages = interimStages.map(s =>
    s.id === verifyStage.id
      ? { ...resetStageToPending(s, nowIso), dependsOn: verifyDependsOn }
      : s,
  )

  const nextLedger = applyMissionResumed({ ...ledger, stages: nextStages }, nowIso)
  return { stagesToStop, unbindChatIds, nextLedger }
}
