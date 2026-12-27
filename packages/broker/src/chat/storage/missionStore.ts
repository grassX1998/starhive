import {
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  missionAcceptanceCriterionSchema,
  missionLedgerSchema,
  resolveMissionStageAdvanceOn,
  resolveMissionStagePrompt,
  resolveMissionStageWorkspaceMode,
  validateMissionAcceptanceCriteria,
  validateMissionStagesDag,
  type MissionAcceptanceCriterionInput,
  type MissionBudgetInput,
  type MissionLedger,
  type MissionStageInput,
  type MissionVerificationPolicy,
  type TaskDeliveryOverride,
} from '@starhive/protocol'

import { withChatMetaLock } from './meta-store.js'
import { chatPaths, ensureChatDir, readRawObject, writeJsonAtomic } from './paths.js'

export interface CreateInitialMissionOptions {
  goal: string
  scopeProjects?: readonly string[]
  budget?: MissionBudgetInput
  stages?: readonly MissionStageInput[]
  acceptanceCriteria?: readonly MissionAcceptanceCriterionInput[]
  deliveryOverride?: TaskDeliveryOverride
  autoApplyCopy?: boolean
  verificationPolicy?: MissionVerificationPolicy
  maxStageFailures?: number
  ownerBotId?: string
  ownerPlanChatId?: string
  nowIso: string
}

/** 构造新建 L2 Orchestrator Task 的初始进度账本。 */
export function createInitialMissionLedger(options: CreateInitialMissionOptions): MissionLedger {
  const budgetInput = options.budget
  const stages =
    options.stages !== undefined && options.stages.length > 0
      ? options.stages.map(s => {
          const desc = s.description?.trim()
          if (s.projectPath === undefined || s.projectPath.trim().length === 0) {
            throw new Error(`阶段 ${s.id} 缺少已解析的 projectPath`)
          }
          const workspaceMode = resolveMissionStageWorkspaceMode(s)
          return {
            id: s.id,
            ...(s.kind !== undefined ? { kind: s.kind } : {}),
            title: s.title,
            ...(desc !== undefined && desc.length > 0 ? { description: desc } : {}),
            prompt: resolveMissionStagePrompt(s),
            ...(s.workspaceTarget !== undefined ? { workspaceTarget: s.workspaceTarget } : {}),
            projectPath: s.projectPath,
            dependsOn: s.dependsOn ?? [],
            ...(s.allowParallelRoot !== undefined ? { allowParallelRoot: s.allowParallelRoot } : {}),
            status: 'pending' as const,
            advanceOn: resolveMissionStageAdvanceOn(s),
            ...(s.timeGate !== undefined ? { timeGate: s.timeGate } : {}),
            ...(s.deliveryOverride !== undefined ? { deliveryOverride: s.deliveryOverride } : {}),
            ...(s.baseRef !== undefined ? { baseRef: s.baseRef } : {}),
            ...(s.branch !== undefined ? { branch: s.branch } : {}),
            ...(s.engine !== undefined ? { engine: s.engine } : {}),
            ...(s.model !== undefined ? { model: s.model } : {}),
            ...(workspaceMode !== undefined ? { workspaceMode } : {}),
            ...(s.autoApplyCopy !== undefined ? { autoApplyCopy: s.autoApplyCopy } : {}),
            ...(s.deviceId !== undefined ? { deviceId: s.deviceId } : {}),
            failureCount: 0,
            updatedAt: options.nowIso,
          }
        })
      : undefined
  if (stages !== undefined) {
    const dag = validateMissionStagesDag(
      stages,
      options.deliveryOverride !== undefined
        ? { missionDeliveryOverride: options.deliveryOverride }
        : undefined,
    )
    if (!dag.ok) throw new Error(dag.error)
  }
  const acceptanceCriteria =
    options.acceptanceCriteria !== undefined && options.acceptanceCriteria.length > 0
      ? options.acceptanceCriteria.map(ac => missionAcceptanceCriterionSchema.parse(ac))
      : undefined
  if (acceptanceCriteria !== undefined) {
    const rtm = validateMissionAcceptanceCriteria(acceptanceCriteria, stages ?? [])
    if (!rtm.ok) throw new Error(rtm.error)
  }
  return missionLedgerSchema.parse({
    schemaVersion: 1,
    goal: options.goal.trim().slice(0, 4000) || '长程编排任务',
    phase: 'planning',
    milestones: [],
    ...(stages !== undefined ? { stages } : {}),
    ...(acceptanceCriteria !== undefined ? { acceptanceCriteria } : {}),
    ...(options.deliveryOverride !== undefined ? { deliveryOverride: options.deliveryOverride } : {}),
    ...(options.autoApplyCopy !== undefined ? { autoApplyCopy: options.autoApplyCopy } : {}),
    ...(options.verificationPolicy !== undefined
      ? { verificationPolicy: options.verificationPolicy }
      : {}),
    ...(options.maxStageFailures !== undefined ? { maxStageFailures: options.maxStageFailures } : {}),
    ...(options.ownerBotId !== undefined ? { ownerBotId: options.ownerBotId } : {}),
    ...(options.ownerPlanChatId !== undefined ? { ownerPlanChatId: options.ownerPlanChatId } : {}),
    ...(options.scopeProjects !== undefined && options.scopeProjects.length > 0
      ? { scopeProjects: [...options.scopeProjects] }
      : {}),
    budget: {
      maxAutoTurns: budgetInput?.maxAutoTurns ?? DEFAULT_MISSION_MAX_AUTO_TURNS,
      autoTurnsUsed: 0,
      maxChildTasks: budgetInput?.maxChildTasks ?? DEFAULT_MISSION_MAX_CHILD_TASKS,
      childTasksCreated: 0,
      autoAdvanceEnabled: budgetInput?.autoAdvanceEnabled ?? true,
      ...(budgetInput?.expiresAt !== undefined ? { expiresAt: budgetInput.expiresAt } : {}),
    },
    updatedAt: options.nowIso,
  })
}

/** 读取 `<chatDir>/mission.json`；不存在或损坏时返回 `null`。 */
export async function readMissionLedger(
  root: string,
  chatId: string,
): Promise<MissionLedger | null> {
  const raw = await readRawObject(chatPaths(root, chatId).missionPath)
  if (raw === null) return null
  const parsed = missionLedgerSchema.safeParse(raw)
  return parsed.success ? parsed.data : null
}

/** 原子写入 `<chatDir>/mission.json`（文件权限 0600）。 */
export async function writeMissionLedger(
  root: string,
  chatId: string,
  ledger: MissionLedger,
): Promise<MissionLedger> {
  const validated = missionLedgerSchema.parse(ledger)
  const paths = await ensureChatDir(root, chatId)
  await writeJsonAtomic(paths.missionPath, validated)
  return validated
}

/** 在同 chatId 互斥锁下读-改-写 `mission.json`，避免并发事件更新丢写。 */
export async function patchMissionLedger(
  root: string,
  chatId: string,
  updater: (current: MissionLedger) => MissionLedger,
): Promise<MissionLedger | null> {
  return withChatMetaLock(root, chatId, async () => {
    const current = await readMissionLedger(root, chatId)
    if (current === null) return null
    const next = missionLedgerSchema.parse(updater(current))
    const paths = await ensureChatDir(root, chatId)
    await writeJsonAtomic(paths.missionPath, next)
    return next
  })
}
