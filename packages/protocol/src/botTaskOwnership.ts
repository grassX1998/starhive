import {
  STARHIVE_BOT_ID,
  type BotDefinition,
  type BotKind,
} from './bot.js'
import {
  isHighPriorityTaskConfirmation,
  type HostAgentTaskConfirmation,
} from './hostAgentConfirmations.js'
import {
  isHostAgentTaskRunning,
  type HostAgentPendingDecision,
  type HostAgentStateBoard,
  type HostAgentTaskDigest,
} from './hostAgentCore.js'
import type { TaskOrchestratorRef } from './hostAgentShared.js'

export interface BotTaskOwnershipFilter {
  botId: string
  botKind: BotKind
  /** 返回当前活跃（未归档）Scenario Bot ID 集合；用于排除活跃 Scenario Bot 任务并将已归档 Bot 残留任务回落至兜底 Bot。 */
  listActiveScenarioBotIds?: () => ReadonlySet<string>
}

export interface BotScopedSubtasks {
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations: readonly HostAgentTaskConfirmation[]
}

export interface BotBoardTaskCounts {
  activeTasksCount: number
  runningTasksCount: number
  pendingDecisionsCount: number
  unconfirmedTasksCount: number
}

/** 从 Bot 注册表快照提取所有活跃（未归档）Scenario Bot 的 ID 集合。 */
export function listActiveScenarioBotIdsFromBots(
  bots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): ReadonlySet<string> {
  const ids = new Set<string>()
  for (const bot of bots) {
    if (bot.kind === 'scenario' && bot.archived !== true) {
      ids.add(bot.id)
    }
  }
  return ids
}

/** 根据规范 Bot ID 前缀推导 BotKind（供仅有 botId 的场景复用统一归属逻辑）。 */
export function inferBotKindFromId(botId: string): BotKind {
  if (botId === STARHIVE_BOT_ID) return 'starhive'
  return 'scenario'
}

/** 判定是否为跨项目 Subtask 的隔离总控标识（仅回传父 Task，永不归属或唤醒任何 Bot）。 */
export function isSubtaskOrchestrator(
  orchestrator: TaskOrchestratorRef | undefined,
): boolean {
  if (orchestrator === undefined) return false
  return orchestrator.hostId.startsWith('subtask:')
}

/** 判定是否为无 Bot 归属的独立 Mission（或其阶段子任务）；此类任务不落入 `bot:starhive` 兜底列表。 */
export function isStandaloneMissionOrchestrator(
  orchestrator: TaskOrchestratorRef | undefined,
): boolean {
  if (orchestrator === undefined) return false
  const ownerBotId = orchestrator.botId?.trim() || undefined
  if (ownerBotId !== undefined) return false
  return (
    (orchestrator.parentTaskId !== undefined && orchestrator.parentTaskId.trim().length > 0) ||
    orchestrator.hostId.startsWith('mission:')
  )
}

/** 判定任务是否由指定 Bot 跨 Bot 委托出去（仅用于元数据识别与防重复回收，不再将任务双份计入委托方状态板）。 */
export function isDelegatedTaskForBot(
  orchestrator: TaskOrchestratorRef | undefined,
  botId: string,
): boolean {
  const delegatedFrom = orchestrator?.delegatedFromBotId?.trim() || undefined
  if (delegatedFrom === undefined || delegatedFrom !== botId) return false
  const ownerBotId = orchestrator?.botId?.trim() || undefined
  return ownerBotId !== botId
}

/**
 * 统一判定任务是否归属于指定 Bot（供后端 stateBoard/summary 聚合与前端左侧卡片、右侧「子任务」面板共用）：
 * - 跨项目 Subtask（`isSubtask` / `isSubtaskOrchestrator`）与无 Bot 归属的独立 Mission：不归属任何 Bot；
 * - 跨 Bot 委托任务仅归属执行方 `orchestrator.botId`，不再因 `delegatedFromBotId` 双份混入委托方列表；
 * - `scenario` Bot：严格仅匹配 `orchestrator.botId === filter.botId`；
 * - `starhive`（`bot:starhive`）：匹配自身、无 `botId` 的手动/遗留任务、历史 `bot:host:*` 残留任务，
 *   以及原归属已归档（非活跃）Scenario Bot 的残留兜底任务；严格排除所有活跃 Scenario Bot 的任务。
 */
export function isTaskOwnedByBot(
  orchestrator: TaskOrchestratorRef | undefined,
  filter: BotTaskOwnershipFilter,
  opts?: { isSubtask?: boolean },
): boolean {
  if (
    opts?.isSubtask === true ||
    isSubtaskOrchestrator(orchestrator) ||
    isStandaloneMissionOrchestrator(orchestrator)
  ) {
    return false
  }
  const ownerBotId = orchestrator?.botId?.trim() || undefined
  if (filter.botKind === 'starhive' || filter.botId === STARHIVE_BOT_ID) {
    if (ownerBotId === undefined || ownerBotId === STARHIVE_BOT_ID) return true
    if (ownerBotId.startsWith('bot:host:')) return true
    if (filter.listActiveScenarioBotIds !== undefined) {
      return !filter.listActiveScenarioBotIds().has(ownerBotId)
    }
    return false
  }
  return ownerBotId === filter.botId
}

/**
 * 判定指定任务的控制事件是否允许自动唤醒目标 Bot 的 LLM event Turn：
 * - 跨项目 Subtask、独立 Mission 以及无 `orchestrator.botId` 的手动普通任务：仅刷新状态板与前端展示，绝不自动唤醒 LLM；
 * - `scenario` Bot：仅允许显式归属自身的任务（`orchestrator.botId === filter.botId`）；
 * - `starhive` Bot：仅允许显式归属 `bot:starhive` 的任务、历史 `bot:host:*` 以及原归属已归档 Scenario Bot 的残留任务。
 */
export function shouldTaskWakeBot(
  orchestrator: TaskOrchestratorRef | undefined,
  filter: BotTaskOwnershipFilter,
  opts?: { isSubtask?: boolean },
): boolean {
  if (
    opts?.isSubtask === true ||
    isSubtaskOrchestrator(orchestrator) ||
    isStandaloneMissionOrchestrator(orchestrator)
  ) {
    return false
  }
  const ownerBotId = orchestrator?.botId?.trim() || undefined
  if (ownerBotId === undefined) return false
  if (filter.botKind === 'starhive' || filter.botId === STARHIVE_BOT_ID) {
    if (ownerBotId === STARHIVE_BOT_ID) return true
    if (ownerBotId.startsWith('bot:host:')) return true
    if (filter.listActiveScenarioBotIds !== undefined) {
      return !filter.listActiveScenarioBotIds().has(ownerBotId)
    }
    return false
  }
  return ownerBotId === filter.botId
}

/**
 * 按统一 Bot 任务归属规则从状态板筛选归属当前 Bot 的子任务，
 * 并同步过滤关联的待决策项与待确认项。
 */
export function filterBotOwnedSubtasks(
  board: HostAgentStateBoard | null,
  filter: BotTaskOwnershipFilter,
): BotScopedSubtasks {
  if (board === null) return { tasks: [], decisions: [], confirmations: [] }
  const tasks = board.activeTasks.filter(task => isTaskOwnedByBot(task.orchestrator, filter))
  const chatIds = new Set(tasks.map(task => task.chatId))
  const decisions = tasks.length > 0 ? board.pendingDecisions.filter(d => chatIds.has(d.chatId)) : []
  const confirmations = (board.pendingTaskConfirmations ?? []).filter(
    c => chatIds.has(c.taskRef.chatId) || c.retainAfterArchive === true,
  )
  return { tasks, decisions, confirmations }
}

/**
 * 按同一份已过滤的子任务切片统计左侧卡片徽标与状态摘要所需的 4 项任务计数：
 * - 归属同切片 Mission 的阶段子任务不重复计入顶层任务数；
 * - 已绑定到同切片 Plan Task（`managedMissionId` / `ownerPlanChatId`）的 Mission 合并为 1 条顶层条目，
 *   并将其运行态叠加计入 `runningTasksCount`。
 */
export function summarizeBotBoardCounts(slice: BotScopedSubtasks): BotBoardTaskCounts {
  const decisionChatIds = new Set(slice.decisions.map(d => d.chatId))
  const unconfirmedTasksCount = slice.confirmations.filter(
    c =>
      c.state === 'pending' &&
      !(c.category === 'decision_needed' && decisionChatIds.has(c.taskRef.chatId)) &&
      isHighPriorityTaskConfirmation(c),
  ).length
  const missionById = new Map<string, HostAgentTaskDigest>()
  const taskById = new Map<string, HostAgentTaskDigest>()
  for (const t of slice.tasks) {
    taskById.set(t.chatId, t)
    if (t.taskKind === 'orchestrator' || t.missionProgress !== undefined) {
      missionById.set(t.chatId, t)
    }
  }
  const boundMissionByPlanId = new Map<string, HostAgentTaskDigest>()
  const mergedMissionIds = new Set<string>()
  for (const t of slice.tasks) {
    if (t.managedMissionId !== undefined && t.managedMissionId !== t.chatId) {
      const m = missionById.get(t.managedMissionId)
      if (m !== undefined) {
        boundMissionByPlanId.set(t.chatId, m)
        mergedMissionIds.add(m.chatId)
      }
    }
  }
  for (const m of missionById.values()) {
    if (mergedMissionIds.has(m.chatId)) continue
    const planId = m.ownerPlanChatId
    if (planId !== undefined && planId !== m.chatId) {
      const plan = taskById.get(planId)
      if (
        plan !== undefined &&
        !missionById.has(planId) &&
        !boundMissionByPlanId.has(planId)
      ) {
        boundMissionByPlanId.set(planId, m)
        mergedMissionIds.add(m.chatId)
      }
    }
  }
  let activeTasksCount = 0
  let runningTasksCount = 0
  for (const t of slice.tasks) {
    if (mergedMissionIds.has(t.chatId)) continue
    const parentId = t.orchestrator?.parentTaskId
    if (parentId !== undefined && parentId !== t.chatId && missionById.has(parentId)) continue
    activeTasksCount += 1
    const bound = boundMissionByPlanId.get(t.chatId)
    if (bound !== undefined) {
      const blocked = t.blockedKind !== undefined || bound.blockedKind !== undefined
      if (!blocked) {
        const pausedOrFailed =
          bound.missionProgress?.phase === 'paused' ||
          bound.missionProgress?.phase === 'waiting_decision' ||
          (bound.missionProgress?.failedStages ?? 0) > 0
        if (!pausedOrFailed && (isHostAgentTaskRunning(bound) || isHostAgentTaskRunning(t))) {
          runningTasksCount += 1
        }
      }
    } else if (isHostAgentTaskRunning(t)) {
      runningTasksCount += 1
    }
  }
  return {
    activeTasksCount,
    runningTasksCount,
    pendingDecisionsCount: slice.decisions.length,
    unconfirmedTasksCount,
  }
}
