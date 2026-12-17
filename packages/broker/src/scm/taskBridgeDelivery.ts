import {
  applyTaskIntentToDeliveryPolicy,
  evaluateBlastRadius,
  evaluateHighRiskPaths,
  resolveEffectiveDeliveryPolicy,
  type EffectiveDeliveryPolicy,
  type ProjectDeliveryMode,
  type TaskDeliveryState,
  type TaskMergeMethod,
  type TaskPrInfo,
} from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import { isWritableWorktreeTaskMeta } from './autopilotActions.js'
import type { DeliveryAutopilot } from './deliveryAutopilot.js'
import { ScmError } from './errors.js'
import type { ScmManager } from './manager.js'
import type { TaskMonitor } from './taskMonitor.js'

export interface BridgePrCreateResult {
  pr: TaskPrInfo
  delivery: TaskDeliveryState | null
  effectiveDeliveryMode: ProjectDeliveryMode
  downgradedToDraft?: boolean
  downgradeReason?: string
  highRiskMatchedPaths?: string[]
}

function isValidMergeMethod(value: unknown): value is TaskMergeMethod {
  return value === 'squash' || value === 'merge' || value === 'rebase'
}

export function assertWritableBridgeWriteAllowed(
  meta: ChatMeta,
  action: 'push' | 'pr.create' | 'pr.update',
): void {
  const actionLabel =
    action === 'push' ? '执行 push' : action === 'pr.create' ? '创建 PR' : '更新 PR 或交付托管'
  if (meta.taskIntent === 'explore') {
    throw new ScmError(
      'BAD_REQUEST',
      `当前任务处于只读调研模式（explore），禁止${actionLabel}；如需提交代码请先将任务意图切换为 execute`,
    )
  }
  if (action === 'pr.create' && meta.taskIntent === 'plan') {
    throw new ScmError(
      'BAD_REQUEST',
      '当前任务处于方案设计阶段（plan），当前不启用 PR 交付，禁止直接创建 PR；请先将任务意图切换为 execute 后再交付',
    )
  }
  if (meta.taskIntent === 'ops') {
    throw new ScmError(
      'BAD_REQUEST',
      `当前任务处于设备运维模式（ops），无远端代码交付流程，禁止${actionLabel}`,
    )
  }
  if (!isWritableWorktreeTaskMeta(meta)) {
    throw new ScmError(
      'BAD_REQUEST',
      `当前任务工作区为只读或未绑定独立 Worktree，禁止${actionLabel}`,
    )
  }
}

export async function resolveTaskEffectiveDeliveryPolicy(
  scm: ScmManager,
  meta: Pick<ChatMeta, 'projectPath' | 'deliveryOverride' | 'taskIntent' | 'triggerOrigin'>,
): Promise<EffectiveDeliveryPolicy> {
  const [projectDefaults, nodeDefaults] = await Promise.all([
    meta.projectPath !== undefined
      ? scm
          .getProjectTaskDefaults(meta.projectPath)
          .then(d => d?.deliveryDefaults)
          .catch(() => undefined)
      : Promise.resolve(undefined),
    typeof scm.nodeDeliveryGet === 'function'
      ? scm
          .nodeDeliveryGet()
          .then(d => d.deliveryDefaults)
          .catch(() => undefined)
      : Promise.resolve(undefined),
  ])
  return applyTaskIntentToDeliveryPolicy(
    resolveEffectiveDeliveryPolicy(
      projectDefaults,
      meta.deliveryOverride,
      nodeDefaults,
      meta.triggerOrigin !== undefined ? { triggerOrigin: meta.triggerOrigin } : undefined,
    ),
    meta.taskIntent,
  )
}

export async function executeBridgePrCreate(args: {
  scm: ScmManager
  getTaskMonitor: () => TaskMonitor | null
  getDeliveryAutopilot: () => DeliveryAutopilot | null
  logger: Logger
  chatId: string
  meta: ChatMeta & { worktree: NonNullable<ChatMeta['worktree']> }
  git: GitManager
  payload: Record<string, unknown>
}): Promise<BridgePrCreateResult> {
  const { scm, getTaskMonitor, getDeliveryAutopilot, logger, chatId, meta, git, payload } = args
  const title = typeof payload.title === 'string' ? payload.title.trim() : ''
  if (title.length === 0) throw new ScmError('BAD_REQUEST', 'PR 标题不能为空')

  const body = typeof payload.body === 'string' ? payload.body : undefined
  const rawBaseBranch = typeof payload.baseBranch === 'string' ? payload.baseBranch.trim() : ''
  const baseBranch = rawBaseBranch.length > 0 ? rawBaseBranch : undefined
  const payloadDraft = typeof payload.draft === 'boolean' ? payload.draft : undefined
  const payloadAutoMerge = typeof payload.autoMerge === 'boolean' ? payload.autoMerge : undefined
  const mergeMethod = isValidMergeMethod(payload.mergeMethod) ? payload.mergeMethod : undefined
  const payloadAutoFixCi = typeof payload.autoFixCi === 'boolean' ? payload.autoFixCi : undefined
  const payloadAutoResolveConflict =
    typeof payload.autoResolveConflict === 'boolean' ? payload.autoResolveConflict : undefined

  const effective = await resolveTaskEffectiveDeliveryPolicy(scm, meta)
  const wantDraft = payloadDraft ?? effective.draft
  const wantAutoMerge = payloadAutoMerge ?? effective.autoMerge
  const wantAutoFixCi = payloadAutoFixCi ?? effective.autoFixCi
  const wantAutoResolveConflict = payloadAutoResolveConflict ?? effective.autoFixConflict

  // 确定性高危路径与 Blast Radius 体量门禁：
  // - 高危路径检查仅对外部触发来源（triggerOrigin === 'external'）生效；
  // - Blast Radius 体量门禁对外部触发默认 20 文件 / 1000 行（显式设 0 关闭），
  //   或任意来源显式配置了非零 maxAutoMergeFiles / maxAutoMergeDiffLines 时生效。
  const enforceHighRiskGuard = meta.triggerOrigin === 'external'
  const hasBlastRadiusLimit =
    (effective.maxAutoMergeFiles !== undefined && effective.maxAutoMergeFiles > 0) ||
    (effective.maxAutoMergeDiffLines !== undefined && effective.maxAutoMergeDiffLines > 0)
  const shouldInspectDiff = enforceHighRiskGuard || hasBlastRadiusLimit
  const diffBaseRef = baseBranch ?? meta.worktree.baseBranch
  let downgradedToDraft = false
  let downgradeReason: string | undefined
  let highRiskMatchedPaths: string[] = []

  if (shouldInspectDiff && typeof git.diffBranch === 'function') {
    try {
      const diff = await git.diffBranch({ root: meta.worktree.path, baseRef: diffBaseRef })
      const downgradeReasons: string[] = []
      if (enforceHighRiskGuard) {
        const changedPaths: string[] = []
        for (const file of diff.files) {
          changedPaths.push(file.path)
          if (file.origPath !== undefined) changedPaths.push(file.origPath)
        }
        const riskEval = evaluateHighRiskPaths(changedPaths, effective.highRiskPaths)
        if (riskEval.highRisk) {
          downgradedToDraft = true
          if (riskEval.reason !== undefined) downgradeReasons.push(riskEval.reason)
          highRiskMatchedPaths = riskEval.matches.map(m => m.path)
        }
      }
      if (hasBlastRadiusLimit) {
        const totalDiffLines = diff.files.reduce(
          (sum, file) => sum + Math.max(0, file.additions) + Math.max(0, file.deletions),
          0,
        )
        const blastEval = evaluateBlastRadius({
          changedFilesCount: diff.files.length,
          totalDiffLines,
          ...(effective.maxAutoMergeFiles !== undefined
            ? { maxAutoMergeFiles: effective.maxAutoMergeFiles }
            : {}),
          ...(effective.maxAutoMergeDiffLines !== undefined
            ? { maxAutoMergeDiffLines: effective.maxAutoMergeDiffLines }
            : {}),
        })
        if (blastEval.exceeded) {
          downgradedToDraft = true
          if (blastEval.reason !== undefined) downgradeReasons.push(blastEval.reason)
        }
      }
      if (downgradeReasons.length > 0) {
        const joined = downgradeReasons.join('；')
        downgradeReason = joined.length <= 512 ? joined : `${joined.slice(0, 509)}...`
      }
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      logger.warn(`taskBridge pr.create guard diff check failed for ${chatId}: ${msg}`)
      if (wantAutoMerge || effective.mode === 'autopilot') {
        downgradedToDraft = true
        downgradeReason = `无法检查变更文件高危路径与体量红线（${msg.slice(0, 180)}），为安全起见已降级为 Draft PR 并禁用自动合并`
      }
    }
  }

  const finalDraft = downgradedToDraft ? true : wantDraft
  const finalAutoMerge = finalDraft ? false : wantAutoMerge

  const created = await scm.prCreate({
    chatId,
    title,
    ...(body !== undefined ? { body } : {}),
    ...(baseBranch !== undefined ? { baseBranch } : {}),
    ...(finalDraft ? { draft: true } : wantDraft === false ? { draft: false } : {}),
    ...(finalAutoMerge ? { autoMerge: true } : payloadAutoMerge === false ? { autoMerge: false } : {}),
    ...(mergeMethod !== undefined ? { mergeMethod } : {}),
    ...(wantAutoFixCi ? { autoFixCi: true } : payloadAutoFixCi === false ? { autoFixCi: false } : {}),
    ...(wantAutoResolveConflict
      ? { autoResolveConflict: true }
      : payloadAutoResolveConflict === false
        ? { autoResolveConflict: false }
        : {}),
  })

  let delivery: TaskDeliveryState | null = null
  const autopilot = getDeliveryAutopilot()
  if (
    autopilot !== null &&
    (downgradedToDraft || finalAutoMerge || wantAutoFixCi || wantAutoResolveConflict)
  ) {
    delivery = await autopilot.configureAfterPr(chatId, {
      autoMerge: finalAutoMerge,
      ...(mergeMethod !== undefined ? { mergeMethod } : {}),
      autoFixCi: wantAutoFixCi,
      autoResolveConflict: wantAutoResolveConflict,
      prNumber: created.pr.number,
      ...(created.remoteStatus.headSha !== undefined ? { headSha: created.remoteStatus.headSha } : {}),
      ...(downgradedToDraft && downgradeReason !== undefined
        ? {
            downgradeReason,
            ...(highRiskMatchedPaths.length > 0 ? { highRiskMatchedPaths } : {}),
          }
        : {}),
    })
  }

  getTaskMonitor()?.triggerForChat(chatId)

  return {
    pr: created.pr,
    delivery,
    effectiveDeliveryMode: effective.mode,
    ...(downgradedToDraft
      ? {
          downgradedToDraft: true,
          ...(downgradeReason !== undefined ? { downgradeReason } : {}),
          ...(highRiskMatchedPaths.length > 0 ? { highRiskMatchedPaths } : {}),
        }
      : {}),
  }
}
