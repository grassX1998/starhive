import {
  DEFAULT_MISSION_MAX_AUTO_TURNS,
  DEFAULT_MISSION_MAX_CHILD_TASKS,
  DEFAULT_MISSION_MAX_STAGE_FAILURES,
  MAX_ACTIVE_MISSIONS_PER_PLAN,
  MAX_MISSION_STAGES,
  deriveDefaultRecyclePolicy,
  type MissionBudgetInput,
  type MissionStageInput,
  type TaskIntent,
  type TaskRecyclePolicy,
} from '@starhive/protocol'

import {
  patchChatMeta,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
  type PendingMissionStartAuth,
} from '../chat/log.js'
import { markFindingAdopted } from '../chat/managerParts/taskGovernance.js'
import { readMissionLedger } from '../chat/storage/missionStore.js'
import { BrokerRequestError } from '../shared/errors.js'

/** 一次性 Mission 启动授权令牌 TTL（10 分钟）。 */
export const MISSION_START_AUTH_TTL_MS = 10 * 60_000

export type OwnerPlanMetaUsage = 'task_tool' | 'mission_auth'

/** 校验 ChatMeta 是否具备作为 Mission Owner Plan Task 的硬防线资格。 */
export function assertEligibleOwnerPlanMeta(
  meta: ChatMeta | null,
  planChatId: string,
  options?: { usage?: OwnerPlanMetaUsage },
): asserts meta is ChatMeta {
  const usage = options?.usage ?? 'task_tool'
  if (meta === null) {
    throw new BrokerRequestError(
      'NOT_FOUND',
      usage === 'mission_auth' ? `目标任务不存在：${planChatId}` : `来源 Plan Task 不存在：${planChatId}`,
    )
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '已关闭或已归档的任务不支持签发 authorizeMissionStart 授权令牌'
        : '已关闭或已归档的 Plan Task 禁止提议 Mission',
    )
  }
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator') {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '仅 plan 意图的顶层 Task 支持签发 authorizeMissionStart 授权令牌'
        : '仅 taskIntent === "plan" 的普通 Task 允许提议并绑定 Mission',
    )
  }
  if (meta.taskIntent !== 'plan') {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? `目标任务 ${planChatId} 当前意图为 ${meta.taskIntent ?? 'execute'}，仅 plan 意图的顶层 Task 支持签发 authorizeMissionStart 授权令牌（可同轮传入 taskIntent="plan" 一并切换）`
        : `当前任务意图为 ${meta.taskIntent ?? 'execute'}，仅 plan 意图（taskIntent === "plan"）的顶层 Task 可调用此工具`,
    )
  }
  if (meta.parentTask !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? '跨项目 Subtask 不支持签发 authorizeMissionStart 授权令牌'
        : '跨项目 Subtask 禁止提议 Mission',
    )
  }
  if (meta.missionId !== undefined || meta.orchestrator?.parentTaskId !== undefined) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? 'Mission 阶段子任务不支持签发 authorizeMissionStart 授权令牌'
        : 'Mission 阶段子任务物理禁止嵌套提议 Mission',
    )
  }
  if (meta.cronScout === true) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      usage === 'mission_auth'
        ? 'Cron Scout 巡检任务不支持签发 authorizeMissionStart 授权令牌'
        : 'Cron Scout 巡检任务禁止提议 Mission',
    )
  }
}

/** 为顶层 Plan Task 签发一次性 10 分钟 TTL 的 Mission 启动授权令牌（写入 ChatMeta）。 */
export async function issueMissionStartAuthToken(options: {
  brokerRoot: string
  planChatId: string
  now?: () => Date
  issuedByBotId?: string
  /** 同轮即将通过 task.setIntent 切换的目标意图（如 explore → plan 一步签发）。 */
  expectedNextIntent?: TaskIntent
}): Promise<PendingMissionStartAuth> {
  const nowDate = (options.now ?? (() => new Date()))()
  const nowIso = nowDate.toISOString()
  const expiresAt = new Date(nowDate.getTime() + MISSION_START_AUTH_TTL_MS).toISOString()
  const token: PendingMissionStartAuth = {
    issuedAt: nowIso,
    expiresAt,
    ...(options.issuedByBotId !== undefined && options.issuedByBotId.trim().length > 0
      ? { issuedByBotId: options.issuedByBotId.trim() }
      : {}),
  }
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    const effectiveMeta =
      meta !== null && options.expectedNextIntent !== undefined
        ? { ...meta, taskIntent: options.expectedNextIntent }
        : meta
    assertEligibleOwnerPlanMeta(effectiveMeta, options.planChatId, { usage: 'mission_auth' })
    await patchChatMeta(options.brokerRoot, options.planChatId, {
      pendingMissionStartAuth: token,
      updatedAt: nowIso,
    })
  })
  return token
}

/** 回滚清理指定 issuedAt 的未消费 Mission 启动授权令牌（用于后序派发失败时避免悬挂令牌）。 */
export async function clearPendingMissionStartAuth(options: {
  brokerRoot: string
  planChatId: string
  issuedAt: string
  now?: () => Date
}): Promise<void> {
  const nowIso = (options.now ?? (() => new Date()))().toISOString()
  await withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    if (meta?.pendingMissionStartAuth?.issuedAt !== options.issuedAt) return
    await patchChatMeta(
      options.brokerRoot,
      options.planChatId,
      { updatedAt: nowIso },
      { unset: ['pendingMissionStartAuth'] },
    )
  })
}

/**
 * 原子检查并消费 Plan Task 的一次性 Mission 启动授权令牌：
 * - 若存在且未过期（`Date.parse(expiresAt) > now()`）：清除令牌并返回 `true`；
 * - 若已过期：顺手清除过期标记并返回 `false`；
 * - 若不存在：返回 `false`。
 */
export async function consumeMissionStartAuthToken(options: {
  brokerRoot: string
  planChatId: string
  now?: () => Date
}): Promise<boolean> {
  const nowMs = (options.now ?? (() => new Date()))().getTime()
  const nowIso = new Date(nowMs).toISOString()
  return withChatMetaLock(options.brokerRoot, options.planChatId, async () => {
    const meta = await readChatMeta(options.brokerRoot, options.planChatId)
    const auth = meta?.pendingMissionStartAuth
    if (auth === undefined) return false
    const expiresAtMs = Date.parse(auth.expiresAt)
    const valid = Number.isFinite(expiresAtMs) && expiresAtMs > nowMs
    await patchChatMeta(
      options.brokerRoot,
      options.planChatId,
      { updatedAt: nowIso },
      { unset: ['pendingMissionStartAuth'] },
    )
    return valid
  })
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
