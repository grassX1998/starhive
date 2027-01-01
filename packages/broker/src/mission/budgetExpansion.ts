import type { MissionControlAction, MissionLedger } from '@starhive/protocol'

import type { Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { applyMissionBudgetExpanded } from './ledgerTransitions.js'
import { computePlanMissionMaxChildTasks } from './ownerPlanBinding.js'

/** Mission `budget.maxChildTasks` 全局硬上限（与 Protocol Schema 一致）。 */
export const MAX_MISSION_CHILD_TASKS_HARD_CAP = 64
/** Owner Plan Task 单次受控扩容最大增幅。 */
export const PLAN_MISSION_MAX_CHILD_TASKS_STEP = 4
/** Owner Plan Task 相对动态基线的累计扩容上限增量。 */
export const PLAN_MISSION_MAX_CHILD_TASKS_BONUS = 8

export type MissionBudgetExpansionPolicy = 'unbounded' | 'plan_bounded'

export interface MissionBudgetExpansionOutcome {
  expanded: boolean
  previousMax: number
  nextMax: number
}

/**
 * 控制面入口前置校验：
 * - 仅允许 `maxChildTasks` 搭配 `action: 'resume' | 'rerun_verify'`；
 * - 必须为 `1..64` 整数；
 * - Plan Task（`plan_bounded`）扩容时必须提供非空 `reason`。
 */
export function assertControlMissionBudgetInput(
  input: {
    action: MissionControlAction
    maxChildTasks?: number
    reason?: string
  },
  policy: MissionBudgetExpansionPolicy = 'unbounded',
): void {
  if (input.maxChildTasks === undefined) return
  if (input.action !== 'resume' && input.action !== 'rerun_verify') {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `仅允许在 resume 或 rerun_verify 操作时扩容 maxChildTasks（当前 action=${input.action}）`,
    )
  }
  if (
    !Number.isInteger(input.maxChildTasks) ||
    input.maxChildTasks < 1 ||
    input.maxChildTasks > MAX_MISSION_CHILD_TASKS_HARD_CAP
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `maxChildTasks 必须为 1..${MAX_MISSION_CHILD_TASKS_HARD_CAP} 之间的整数`,
    )
  }
  if (policy === 'plan_bounded' && (input.reason === undefined || input.reason.trim().length === 0)) {
    throw new BrokerRequestError('BAD_REQUEST', 'Plan Task 扩容 maxChildTasks 时必须提供非空 reason')
  }
}

/**
 * Mission 锁内单调扩容校验与裁决：
 * - `< current` 严格拒绝防缩容（`BAD_REQUEST`）；
 * - `=== current` 幂等放行（`expanded: false`）；
 * - `> current` 按调用方策略校验硬上限与 Plan Task 步长/总上限护栏，超限引导 `escalate`。
 */
export function resolveMissionBudgetExpansion(args: {
  ledger: MissionLedger
  requestedMaxChildTasks?: number
  policy?: MissionBudgetExpansionPolicy
  reason?: string
}): MissionBudgetExpansionOutcome | null {
  const { ledger, requestedMaxChildTasks, policy = 'unbounded', reason } = args
  if (requestedMaxChildTasks === undefined) return null
  if (
    !Number.isInteger(requestedMaxChildTasks) ||
    requestedMaxChildTasks < 1 ||
    requestedMaxChildTasks > MAX_MISSION_CHILD_TASKS_HARD_CAP
  ) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `maxChildTasks 必须为 1..${MAX_MISSION_CHILD_TASKS_HARD_CAP} 之间的整数`,
    )
  }
  const previousMax = ledger.budget.maxChildTasks
  if (requestedMaxChildTasks < previousMax) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      `maxChildTasks 不允许缩容（当前 ${previousMax}，请求 ${requestedMaxChildTasks}）`,
    )
  }
  if (requestedMaxChildTasks === previousMax) {
    return { expanded: false, previousMax, nextMax: previousMax }
  }
  if (policy === 'plan_bounded') {
    if (reason === undefined || reason.trim().length === 0) {
      throw new BrokerRequestError('BAD_REQUEST', 'Plan Task 扩容 maxChildTasks 时必须提供非空 reason')
    }
    const delta = requestedMaxChildTasks - previousMax
    if (delta > PLAN_MISSION_MAX_CHILD_TASKS_STEP) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `Plan Task 单次扩容 maxChildTasks 增幅不能超过 +${PLAN_MISSION_MAX_CHILD_TASKS_STEP}（当前 ${previousMax}，请求 ${requestedMaxChildTasks}，本次最多可扩至 ${Math.min(MAX_MISSION_CHILD_TASKS_HARD_CAP, previousMax + PLAN_MISSION_MAX_CHILD_TASKS_STEP)}）；如需更大额度请调用 control_mission(action="escalate") 请求人工拍板`,
      )
    }
    const baseline = computePlanMissionMaxChildTasks({
      stages: ledger.stages ?? [],
      ...(ledger.verificationPolicy !== undefined
        ? { verificationPolicy: ledger.verificationPolicy }
        : {}),
    })
    const planCap = Math.min(
      MAX_MISSION_CHILD_TASKS_HARD_CAP,
      baseline + PLAN_MISSION_MAX_CHILD_TASKS_BONUS,
    )
    if (requestedMaxChildTasks > planCap) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `Plan Task 扩容 maxChildTasks 超出托管上限（当前 ${previousMax}，请求 ${requestedMaxChildTasks}，上限 ${planCap}）；如需继续扩容请调用 control_mission(action="escalate") 请求人工拍板`,
      )
    }
  }
  return { expanded: true, previousMax, nextMax: requestedMaxChildTasks }
}

/** 将已通过校验的扩容决策原子合入账本并记录结构化审计日志（保持 `childTasksCreated` 单调不减）。 */
export function applyExpandedBudgetWithAudit(args: {
  ledger: MissionLedger
  expansion: MissionBudgetExpansionOutcome | null
  missionChatId: string
  action: 'resume' | 'rerun_verify'
  policy?: MissionBudgetExpansionPolicy
  reason?: string
  nowIso: string
  logger: Logger
}): MissionLedger {
  const { ledger, expansion, missionChatId, action, policy = 'unbounded', reason, nowIso, logger } = args
  if (expansion === null || !expansion.expanded) return ledger
  const next = applyMissionBudgetExpanded(ledger, expansion.nextMax, nowIso)
  const reasonNote = reason !== undefined && reason.trim().length > 0 ? ` reason=${reason.trim().slice(0, 200)}` : ''
  logger.info(
    `mission budget expanded (${missionChatId}, action=${action}, policy=${policy}): maxChildTasks ${expansion.previousMax} -> ${expansion.nextMax} (childTasksCreated=${next.budget.childTasksCreated})${reasonNote}`,
  )
  return next
}
