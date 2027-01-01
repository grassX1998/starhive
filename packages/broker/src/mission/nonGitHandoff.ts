import {
  areProjectPathsEqual,
  isMissionStageSatisfied,
  type MissionLedger,
  type MissionStage,
  type ProjectVcsKind,
  type TaskApplyCopyResponse,
  type TaskWorkspaceMode,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta } from '../chat/log.js'
import { downgradeInplaceLeaseToReadonly } from '../chat/storage/workspaceLease.js'

export interface MissionProjectInspection {
  vcsKind: ProjectVcsKind
  defaultBranch?: string
  defaultTaskMode?: TaskWorkspaceMode
  autoApplyCopy?: boolean
  copyEligible?: boolean
  copyIneligibleReason?: string
}

/** 找出 DAG 中在同一 projectPath 上存在并行兄弟阶段的所有 stageId（互不为祖先/后代）。 */
export function findParallelSameProjectStageIds(stages: readonly MissionStage[]): Set<string> {
  const byId = new Map<string, MissionStage>()
  for (const s of stages) byId.set(s.id, s)

  const ancestorMemo = new Map<string, Set<string>>()
  const getAncestors = (id: string): Set<string> => {
    const cached = ancestorMemo.get(id)
    if (cached !== undefined) return cached
    const set = new Set<string>()
    const stage = byId.get(id)
    if (stage !== undefined) {
      for (const dep of stage.dependsOn) {
        set.add(dep)
        for (const grand of getAncestors(dep)) set.add(grand)
      }
    }
    ancestorMemo.set(id, set)
    return set
  }

  const parallelIds = new Set<string>()
  for (let i = 0; i < stages.length; i += 1) {
    const a = stages[i]!
    if (a.kind === 'verify' || a.kind === 'time_gate') continue
    const ancA = getAncestors(a.id)
    for (let j = i + 1; j < stages.length; j += 1) {
      const b = stages[j]!
      if (b.kind === 'verify' || b.kind === 'time_gate') continue
      if (!areProjectPathsEqual(a.projectPath, b.projectPath)) continue
      const ancB = getAncestors(b.id)
      if (!ancA.has(b.id) && !ancB.has(a.id)) {
        parallelIds.add(a.id)
        parallelIds.add(b.id)
      }
    }
  }
  return parallelIds
}

/**
 * 校验并自适应归一化非 Git Mission 阶段：
 * - `non-git` 项目默认 `advanceOn = 'completed'`；
 * - 未显式指定 `workspaceMode` 时，串行阶段取 `projectDefaults.defaultTaskMode ?? 'inplace'`；
 * - 并行扇出阶段若满足 `copyEligible` 自动选 `'copy'`，否则清晰报错引导改为串行 `inplace`。
 */
export async function prepareNonGitMissionStages(
  stages: readonly MissionStage[],
  inspectProject: ((projectPath: string) => Promise<MissionProjectInspection | null>) | undefined,
  nowIso: string,
): Promise<{ stages: MissionStage[]; changed: boolean }> {
  if (inspectProject === undefined || stages.length === 0) {
    return { stages: [...stages], changed: false }
  }

  const inspections = new Map<string, MissionProjectInspection | null>()
  for (const stage of stages) {
    if (inspections.has(stage.projectPath)) continue
    const info = await inspectProject(stage.projectPath).catch(() => null)
    inspections.set(stage.projectPath, info)
  }

  const parallelIds = findParallelSameProjectStageIds(stages)
  const blockedByProject = new Map<string, { stageIds: string[]; reason?: string }>()
  let changed = false
  const nextStages: MissionStage[] = []

  for (const stage of stages) {
    if (stage.kind === 'verify' || stage.kind === 'time_gate') {
      nextStages.push(stage)
      continue
    }
    const info = inspections.get(stage.projectPath) ?? null
    if (info === null || info.vcsKind !== 'non-git') {
      nextStages.push(stage)
      continue
    }

    const nextAdvanceOn = stage.advanceOn === 'pr_merged' ? 'completed' : stage.advanceOn
    let nextWorkspaceMode = stage.workspaceMode
    if (nextWorkspaceMode === undefined || nextWorkspaceMode === 'auto') {
      if (parallelIds.has(stage.id)) {
        if (info.copyEligible === true) {
          nextWorkspaceMode = 'copy'
        } else {
          const entry = blockedByProject.get(stage.projectPath) ?? {
            stageIds: [],
            ...(info.copyIneligibleReason !== undefined
              ? { reason: info.copyIneligibleReason }
              : {}),
          }
          entry.stageIds.push(stage.id)
          blockedByProject.set(stage.projectPath, entry)
        }
      } else {
        nextWorkspaceMode =
          info.defaultTaskMode === 'copy' || info.defaultTaskMode === 'inplace'
            ? info.defaultTaskMode
            : 'inplace'
      }
    }

    if (nextAdvanceOn !== stage.advanceOn || nextWorkspaceMode !== stage.workspaceMode) {
      changed = true
      nextStages.push({
        ...stage,
        advanceOn: nextAdvanceOn,
        ...(nextWorkspaceMode !== undefined ? { workspaceMode: nextWorkspaceMode } : {}),
        updatedAt: nowIso,
      })
    } else {
      nextStages.push(stage)
    }
  }

  if (blockedByProject.size > 0) {
    const [projectPath, detail] = blockedByProject.entries().next().value!
    const reasonText = detail.reason ? `（${detail.reason}）` : ''
    throw new Error(
      `非 Git 项目 ${projectPath} 不满足副本隔离条件${reasonText}，无法并行执行写阶段（${detail.stageIds.join('、')}），请改为串行依赖（dependsOn）以使用 inplace 模式`,
    )
  }

  return { stages: nextStages, changed }
}

/** 解析阶段生效的 `autoApplyCopy` 开关：阶段级 > Mission 级 > 项目默认 > false。 */
export function resolveStageEffectiveAutoApplyCopy(
  stage: MissionStage,
  ledger: MissionLedger,
  inspection?: MissionProjectInspection | null,
): boolean {
  return stage.autoApplyCopy ?? ledger.autoApplyCopy ?? inspection?.autoApplyCopy ?? false
}

/** 判断任务详情是否为 `copy` 工作区模式。 */
export function isDetailCopyWorkspace(
  detail: Record<string, unknown> | null | undefined,
  stage: Pick<MissionStage, 'workspaceMode'>,
): boolean {
  const ws = detail?.workspace
  if (ws !== null && typeof ws === 'object' && (ws as { mode?: unknown }).mode === 'copy') {
    return true
  }
  if (detail?.workspaceMode === 'copy') return true
  return stage.workspaceMode === 'copy'
}

/** 判断任务详情中 `copy` 工作区是否已完成回写。 */
export function isDetailCopyApplied(detail: Record<string, unknown> | null | undefined): boolean {
  if (detail === null || detail === undefined) return false
  if (typeof detail.appliedCopyAt === 'string' && detail.appliedCopyAt.length > 0) return true
  const ws = detail.workspace
  if (ws !== null && typeof ws === 'object') {
    const applied = (ws as { appliedCopyAt?: unknown }).appliedCopyAt
    return typeof applied === 'string' && applied.length > 0
  }
  return false
}

/** 构造 `applyCopy` 受阻时的清晰暂停原因。 */
export function formatApplyCopyBlockReason(stageTitle: string, res: TaskApplyCopyResponse): string {
  if (res.message !== undefined && res.message.trim().length > 0) {
    return `阶段「${stageTitle}」自动回写受阻：${res.message.trim()}`
  }
  if (res.blockedReason === 'high_risk_paths') {
    const paths = (res.highRiskMatchedPaths ?? []).slice(0, 5).join('、')
    return `阶段「${stageTitle}」副本变更命中高危路径${paths ? `（${paths}）` : ''}，已暂停 Mission 等待用户确认回写`
  }
  if (res.blockedReason === 'conflicts' || res.conflicts.length > 0) {
    return `阶段「${stageTitle}」副本回写存在 ${res.conflicts.length} 处冲突，已暂停 Mission 等待用户裁决`
  }
  return `阶段「${stageTitle}」副本自动回写被阻断（${res.blockedReason ?? 'unknown'}），请用户确认处理`
}

/**
 * `inplace` 串行交接（决策 5A）：Stage A 达到 `completed` 且存在下游阶段时，
 * 同步降级 Stage A 的独占写租约为只读待回收态，避免下游 Stage B 触发 `INPLACE_LOCKED` 死锁。
 */
export async function downgradeCompletedInplaceStageIfNeeded(args: {
  brokerRoot: string
  ledger: MissionLedger
  stage: MissionStage
  nowIso: string
}): Promise<boolean> {
  const { brokerRoot, ledger, stage, nowIso } = args
  if (stage.chatId === undefined || stage.deviceId !== undefined) return false
  const hasDownstream = (ledger.stages ?? []).some(
    other =>
      other.id !== stage.id &&
      !isMissionStageSatisfied(other) &&
      (other.dependsOn.includes(stage.id) || areProjectPathsEqual(other.projectPath, stage.projectPath)),
  )
  if (!hasDownstream) return false

  const meta = await readChatMeta(brokerRoot, stage.chatId).catch(() => null)
  if (meta === null || meta.workspace?.mode !== 'inplace') return false

  const targetPath = meta.projectPath ?? stage.projectPath
  await downgradeInplaceLeaseToReadonly(brokerRoot, targetPath, stage.chatId).catch(() => false)
  if (meta.workspace.readonly !== true) {
    await patchChatMeta(brokerRoot, stage.chatId, {
      workspace: { ...meta.workspace, readonly: true },
      updatedAt: nowIso,
    }).catch(() => undefined)
  }
  return true
}

export type CopyStageHandoffDecision =
  | { action: 'advance' }
  | { action: 'wait_user'; waitingReason: string }
  | { action: 'pause'; reason: string }

/**
 * `copy` 串行交接决策（决策 5A）：
 * - 已回写或非 copy 模式 -> 直接推进；
 * - 开启 autoApplyCopy 且存在 applyCopyStage -> 自动受控回写，成功推进、冲突/高危暂停；
 * - 未开启 autoApplyCopy -> 保留阶段绑定并等待 `copy_applied` 信号再推进下游。
 */
export async function evaluateCopyStageHandoff(args: {
  ledger: MissionLedger
  stage: MissionStage
  detail: Record<string, unknown> | null | undefined
  inspectProject?: (projectPath: string) => Promise<MissionProjectInspection | null>
  applyCopyStage?: (
    chatId: string,
    options?: { autoApply?: boolean; deviceId?: string },
  ) => Promise<TaskApplyCopyResponse>
}): Promise<CopyStageHandoffDecision> {
  const { ledger, stage, detail, inspectProject, applyCopyStage } = args
  if (!isDetailCopyWorkspace(detail, stage) || isDetailCopyApplied(detail)) {
    return { action: 'advance' }
  }
  const inspection =
    stage.autoApplyCopy === undefined && ledger.autoApplyCopy === undefined && inspectProject !== undefined
      ? await inspectProject(stage.projectPath).catch(() => null)
      : null
  const autoApply = resolveStageEffectiveAutoApplyCopy(stage, ledger, inspection)
  if (!autoApply || stage.chatId === undefined || applyCopyStage === undefined) {
    return {
      action: 'wait_user',
      waitingReason: `阶段「${stage.title}」已完成副本改动，等待用户确认回写主目录后推进下游`,
    }
  }
  const applyRes = await applyCopyStage(stage.chatId, {
    autoApply: true,
    ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
  })
  if (applyRes.applied) return { action: 'advance' }
  return { action: 'pause', reason: formatApplyCopyBlockReason(stage.title, applyRes) }
}
