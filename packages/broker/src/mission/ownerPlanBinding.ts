import {
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  DEFAULT_MISSION_MAX_STAGE_FAILURES,
  MAX_ACTIVE_MISSIONS_PER_PLAN,
  MAX_MISSION_STAGES,
  deriveDefaultRecyclePolicy,
  type MissionBudgetInput,
  type MissionStageInput,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import { patchChatMeta, readChatMeta, withChatMetaLock, type ChatMeta } from '../chat/log.js'
import { markFindingAdopted } from '../chat/managerParts/taskGovernance.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { BrokerRequestError } from '../shared/errors.js'

/** 校验 ChatMeta 是否具备作为 Mission Owner Plan Task 的硬防线资格。 */
export function assertEligibleOwnerPlanMeta(
  meta: ChatMeta | null,
  planChatId: string,
): asserts meta is ChatMeta {
  if (meta === null) {
    throw new BrokerRequestError('NOT_FOUND', `来源 Plan Task 不存在：${planChatId}`)
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new BrokerRequestError('BAD_REQUEST', '已关闭或已归档的 Plan Task 禁止提议 Mission')
  }
  if (meta.kind !== 'task' || meta.taskIntent !== 'plan' || meta.taskKind === 'orchestrator') {
    throw new BrokerRequestError('BAD_REQUEST', '仅 taskIntent === "plan" 的普通 Task 允许提议并绑定 Mission')
  }
  if (meta.parentTask !== undefined) {
    throw new BrokerRequestError('BAD_REQUEST', '跨项目 Subtask 禁止提议 Mission')
  }
  if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
    throw new BrokerRequestError('BAD_REQUEST', 'Mission 阶段子任务物理禁止嵌套提议 Mission')
  }
  if (meta.cronScout === true) {
    throw new BrokerRequestError('BAD_REQUEST', 'Cron Scout 巡检任务禁止提议 Mission')
  }
}

/** 校验单个 Plan Task 最多绑定 MAX_ACTIVE_MISSIONS_PER_PLAN (=1) 个活跃 Mission。 */
export async function assertNoActiveManagedMission(
  brokerRoot: string,
  meta: ChatMeta,
): Promise<void> {
  if (meta.managedMissionId === undefined) return
  const existing = await readMissionLedger(brokerRoot, meta.managedMissionId)
  if (existing !== null && existing.phase !== 'completed' && existing.phase !== 'cancelled') {
    throw new BrokerRequestError(
      'CONFLICT',
      `单个 Plan Task 最多绑定 ${MAX_ACTIVE_MISSIONS_PER_PLAN} 个活跃 Mission，当前已绑定 ${meta.managedMissionId}（${existing.phase}）`,
    )
  }
}

/** 校验 Plan Task 提议 Mission 的预算与阶段硬上限。 */
export function assertPlanMissionBudgetGuard(input: {
  stages: readonly MissionStageInput[]
  budget?: MissionBudgetInput
  maxStageFailures?: number
}): void {
  if (input.stages.length === 0) {
    throw new BrokerRequestError('BAD_REQUEST', 'Mission 至少需要定义一个阶段 (stages)')
  }
  if (input.stages.length > MAX_MISSION_STAGES) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Mission 阶段数量超出上限（最多 ${MAX_MISSION_STAGES} 个，当前 ${input.stages.length} 个）`,
    )
  }
  if (
    input.budget?.maxChildTasks !== undefined &&
    input.budget.maxChildTasks > DEFAULT_MISSION_MAX_CHILD_TASKS
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxChildTasks 超出上限（最多 ${DEFAULT_MISSION_MAX_CHILD_TASKS}）`,
    )
  }
  if (
    input.budget?.maxAutoTurns !== undefined &&
    input.budget.maxAutoTurns > DEFAULT_MISSION_MAX_AUTO_TURNS
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxAutoTurns 超出上限（最多 ${DEFAULT_MISSION_MAX_AUTO_TURNS}）`,
    )
  }
  if (
    input.maxStageFailures !== undefined &&
    input.maxStageFailures > DEFAULT_MISSION_MAX_STAGE_FAILURES
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `Plan Task 提议 Mission 的 maxStageFailures 超出上限（最多 ${DEFAULT_MISSION_MAX_STAGE_FAILURES}）`,
    )
  }
}

/** 原子绑定 Plan Task -> Mission，并锁定 recyclePolicy = 'manual' 防止误回收。 */
export async function bindPlanTaskToMission(options: {
  brokerRoot: string
  planChatId: string
  missionChatId: string
  nowIso: string
  onRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  invalidateChatSummary?: (chatId: string) => void
}): Promise<void> {
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    assertEligibleOwnerPlanMeta(meta, options.planChatId)
    await assertNoActiveManagedMission(options.brokerRoot, meta)
    const adoptedFindingMeta = markFindingAdopted(meta.findingMeta, options.nowIso)
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      managedMissionId: options.missionChatId,
      recyclePolicy: 'manual',
      ...(adoptedFindingMeta !== undefined ? { findingMeta: adoptedFindingMeta } : {}),
      updatedAt: options.nowIso,
    })
  })
  options.onRecyclePolicyChanged?.(options.planChatId, 'manual')
  options.invalidateChatSummary?.(options.planChatId)
}

/** Mission 到达 completed/cancelled 终态后，释放归属 Plan Task 的 manual 回收锁。 */
export async function releasePlanTaskMissionLock(options: {
  brokerRoot: string
  planChatId: string
  missionChatId: string
  nowIso: string
  onRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  invalidateChatSummary?: (chatId: string) => void
}): Promise<boolean> {
  let restoredPolicy: TaskRecyclePolicy | null = null
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    if (meta === null || meta.archived === true || meta.closedAt !== undefined) return
    if (meta.managedMissionId !== options.missionChatId) return
    if (meta.recyclePolicy !== 'manual') return
    const nextPolicy = deriveDefaultRecyclePolicy(meta.taskIntent ?? 'plan')
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      recyclePolicy: nextPolicy,
      updatedAt: options.nowIso,
    })
    restoredPolicy = nextPolicy
  })
  if (restoredPolicy !== null) {
    options.onRecyclePolicyChanged?.(options.planChatId, restoredPolicy)
    options.invalidateChatSummary?.(options.planChatId)
    return true
  }
  return false
}
