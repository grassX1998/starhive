import type {
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  TaskConfirmationCategory,
  TaskWorkspaceMode,
} from '@starhive/protocol'

import { isStallWarning } from '../chat/stallFormat'

export type HostTaskPrimaryStatus =
  | 'blocked'
  | 'running'
  | 'subrunning'
  | 'auto_merging'
  | 'unconfirmed'
  | 'merged'
  | 'idle'

export type HostTaskFilter = 'all' | 'attention' | 'running' | 'merged'

export type SecondaryCiTone = 'err' | 'run' | 'ok' | 'neutral'

export interface SecondaryCiBadge {
  label: string
  tone: SecondaryCiTone
}

export interface HostTaskCounts {
  attention: number
  running: number
  merged: number
  total: number
}

export const CONF_LABEL: Record<TaskConfirmationCategory, string> = {
  decision_needed: '待拍板',
  review_result: '待验收',
  plan_approval: '方案待审',
  pr_merge: 'PR 待确认',
  ci_or_error: 'CI 异常',
  recycle_confirm: '待回收',
}

/** 汇总任务当前活跃的子 Agent 与后台任务总数。 */
export function taskBackgroundCount(t: HostAgentTaskDigest): number {
  return (t.runningSubagents ?? 0) + (t.runningBgTasks ?? 0)
}

/** 生成子任务/后台任务运行态明细文案。 */
export function taskBackgroundDetail(t: HostAgentTaskDigest): string | undefined {
  const sub = t.runningSubagents ?? 0
  const bg = t.runningBgTasks ?? 0
  const parts: string[] = []
  if (sub > 0) parts.push(`${sub} 个子 Agent`)
  if (bg > 0) parts.push(`${bg} 个后台任务`)
  return parts.length > 0 ? `${parts.join(' · ')}运行中` : undefined
}

/** 判断是否为 L2 编排型 Mission 任务。 */
export function isMissionDigest(
  t: Pick<HostAgentTaskDigest, 'taskKind' | 'missionProgress'>,
): boolean {
  return t.taskKind === 'orchestrator' || t.missionProgress !== undefined
}

/** 判定 Mission 是否处于暂停、待决策或含失败阶段（需人工介入）。 */
export function isMissionPausedOrFailed(
  t: Pick<HostAgentTaskDigest, 'taskKind' | 'missionProgress'>,
): boolean {
  if (!isMissionDigest(t) || t.missionProgress === undefined) return false
  return (
    t.missionProgress.phase === 'paused' ||
    t.missionProgress.phase === 'waiting_decision' ||
    (t.missionProgress.failedStages ?? 0) > 0
  )
}

/** 判定 Mission 是否处于自动推进运行态。 */
export function isMissionRunning(
  t: Pick<HostAgentTaskDigest, 'taskKind' | 'missionProgress'>,
): boolean {
  if (!isMissionDigest(t) || t.missionProgress === undefined) return false
  if (isMissionPausedOrFailed(t)) return false
  if (t.missionProgress.phase === 'completed' || t.missionProgress.phase === 'cancelled') {
    return false
  }
  return (
    t.missionProgress.phase === 'running' ||
    t.missionProgress.phase === 'waiting_trigger' ||
    (t.missionProgress.runningStages ?? 0) > 0
  )
}

export type HostTaskGroupKey = 'attention' | 'running' | 'review' | 'idle' | 'completed'

export interface HostTaskGroup {
  key: HostTaskGroupKey
  label: string
  tasks: HostAgentTaskDigest[]
}

export const HOST_TASK_GROUP_LABELS: Record<HostTaskGroupKey, string> = {
  attention: '待处理 / 待确认',
  running: '运行中',
  review: '待拍板 / 调研完成',
  idle: '进行中 / 空闲',
  completed: '已完成未归档',
}

/** 判定任务是否存在需人工介入的异常/兜底态（开放 PR CI 失败、PR 已关闭未合并、回收滞留 >24h）。 */
export function hasTaskAttentionIssue(t: HostAgentTaskDigest): boolean {
  return hasActivePrCiFailure(t) || isTaskPrClosedUnmerged(t) || isTaskRecycleStalled(t)
}

/** 判定任务是否处于明确待回收终态（已合并 / Mission 已完成 / ops / 已进入自动回收倒计时）。 */
export function isTaskCompletedForArchive(
  t: HostAgentTaskDigest,
  status: HostTaskPrimaryStatus,
): boolean {
  if (isTaskMerged(t)) return true
  return status === 'idle' && (t.taskIntent === 'ops' || t.autoRecycleAt !== undefined)
}

/** 判定任务是否处于已完成但待人工审阅/拍板的只读调研或方案阶段（不计入运行态焦虑）。 */
export function isAwaitingReviewTask(
  t: HostAgentTaskDigest,
  hasPendingConf: boolean,
): boolean {
  const status = taskPrimaryStatus(t, hasPendingConf)
  if (status !== 'idle') return false
  if (hasTaskAttentionIssue(t) || t.autoRecycleAt !== undefined) return false
  return t.taskIntent === 'explore' || t.taskIntent === 'plan'
}

/** 将已排序任务按 5 个严格语义分区聚合（仅返回非空分组）。 */
export function partitionHostTasks(
  tasks: readonly HostAgentTaskDigest[],
  hasPendingConfOf: (chatId: string) => boolean,
): HostTaskGroup[] {
  const buckets: Record<HostTaskGroupKey, HostAgentTaskDigest[]> = {
    attention: [],
    running: [],
    review: [],
    idle: [],
    completed: [],
  }
  for (const t of tasks) {
    const hasPendingConf = hasPendingConfOf(t.chatId)
    const status = taskPrimaryStatus(t, hasPendingConf)
    if (status === 'blocked' || status === 'unconfirmed') {
      buckets.attention.push(t)
    } else if (status === 'running' || status === 'subrunning' || status === 'auto_merging') {
      buckets.running.push(t)
    } else if (hasTaskAttentionIssue(t)) {
      buckets.attention.push(t)
    } else if (isTaskCompletedForArchive(t, status)) {
      buckets.completed.push(t)
    } else if (status === 'idle' && (t.taskIntent === 'explore' || t.taskIntent === 'plan')) {
      buckets.review.push(t)
    } else {
      buckets.idle.push(t)
    }
  }
  const order: readonly HostTaskGroupKey[] = ['attention', 'running', 'review', 'idle', 'completed']
  return order
    .filter(key => buckets[key].length > 0)
    .map(key => ({ key, label: HOST_TASK_GROUP_LABELS[key], tasks: buckets[key] }))
}

/** 是否已通过非 Git 隔离副本回写主目录且当前无未回写变更。 */
export function isTaskCopyApplied(
  t: Pick<HostAgentTaskDigest, 'workspaceMode' | 'appliedCopyAt' | 'hasUnappliedCopyChanges'>,
): boolean {
  return (
    t.workspaceMode === 'copy' &&
    t.appliedCopyAt !== undefined &&
    t.hasUnappliedCopyChanges !== true
  )
}

/** 统一判定任务是否已交付（PR 已合并、本地 Git 已合入，或 copy 副本已回写且无未回写改动）。 */
export function isTaskDelivered(
  t: Pick<
    HostAgentTaskDigest,
    'prState' | 'mergedLocally' | 'workspaceMode' | 'appliedCopyAt' | 'hasUnappliedCopyChanges'
  >,
): boolean {
  return t.prState === 'merged' || t.mergedLocally === true || isTaskCopyApplied(t)
}

/** 统一工作区模式徽标文案。 */
export function workspaceModeBadgeLabel(mode?: TaskWorkspaceMode): string | null {
  if (mode === 'copy') return '副本隔离'
  if (mode === 'inplace') return '主目录'
  if (mode === 'worktree') return 'Worktree'
  return null
}

/** 是否已合并/已交付（远端 PR 已合并、本地 Git 已合入、copy 副本已回写，或 Mission 已完成可回收）。 */
export function isTaskMerged(t: HostAgentTaskDigest): boolean {
  if (isMissionDigest(t) && t.missionProgress?.phase === 'completed') return true
  return isTaskDelivered(t)
}

/** 是否为 PR 已关闭且未合并（需用户确认回收，严禁自动强删）。 */
export function isTaskPrClosedUnmerged(t: HostAgentTaskDigest): boolean {
  return t.prState === 'closed' && t.mergedLocally !== true
}

/** 是否为可自动回收类任务熔断滞留超过 24 小时。 */
export function isTaskRecycleStalled(t: HostAgentTaskDigest): boolean {
  return t.recycleStalled === true
}

/** 是否为运行中任务长时间无活跃输出（疑似卡死 warn / critical）。 */
export function isTaskRunningStalled(t: HostAgentTaskDigest): boolean {
  return isStallWarning(t)
}

/**
 * 判定任务是否处于「PR 自动合并中」：
 * - 存在开放且非 Draft 的 PR，尚未合并；
 * - 显式开启 autoMerge；
 * - 交付阶段非 paused/off/merged，且 CI 未处于 failed/cancelled。
 */
export function isTaskAutoMerging(t: HostAgentTaskDigest): boolean {
  if (isTaskMerged(t)) return false
  if (t.prNumber === undefined) return false
  if (t.prState !== undefined && t.prState !== 'open') return false
  if (t.prDraft === true) return false
  if (t.autoMerge !== true) return false
  if (
    t.deliveryPhase === 'paused' ||
    t.deliveryPhase === 'off' ||
    t.deliveryPhase === 'merged'
  ) {
    return false
  }
  if (t.ciState === 'failed' || t.ciState === 'cancelled') return false
  return true
}

const ACTIVE_DELIVERY_PHASES = new Set(['watching', 'fixing_ci', 'resolving_conflict', 'merging'])

/** 判定任务当前是否处于自动交付托管中（可被急停或批量暂停）。 */
export function isTaskDeliveryActive(t: HostAgentTaskDigest): boolean {
  if (isTaskMerged(t)) return false
  if (t.prNumber === undefined) return false
  if (t.prState !== undefined && t.prState !== 'open') return false
  if (t.prDraft === true) return false
  if (t.deliveryPhase !== undefined) {
    return ACTIVE_DELIVERY_PHASES.has(t.deliveryPhase)
  }
  return isTaskAutoMerging(t)
}

/** 判定任务是否关联尚未合入/关闭的开放 PR。 */
export function hasOpenPr(t: HostAgentTaskDigest): boolean {
  return t.prNumber !== undefined && (t.prState === undefined || t.prState === 'open')
}

/**
 * 判定任务是否存在有效的「开放 PR CI 失败」：
 * 无 PR、已合并或已关闭的 PR 一律返回 false，防止刚切分支时基线历史 CI 误报。
 */
export function hasActivePrCiFailure(t: HostAgentTaskDigest): boolean {
  return hasOpenPr(t) && t.ciState === 'failed'
}

/** 提取次级远端 CI 标签（仅在存在开放 PR 且 CI 状态有效时展示）。 */
export function secondaryCiBadgeOf(t: HostAgentTaskDigest): SecondaryCiBadge | null {
  if (t.prNumber === undefined) return null
  if (t.prState !== undefined && t.prState !== 'open') return null
  switch (t.ciState) {
    case 'failed':
      return { label: 'CI 失败', tone: 'err' }
    case 'running':
      return { label: 'CI 运行中', tone: 'run' }
    case 'pending':
      return { label: 'CI 排队中', tone: 'run' }
    case 'passed':
      return { label: 'CI 通过', tone: 'ok' }
    case 'cancelled':
      return { label: 'CI 已取消', tone: 'neutral' }
    default:
      return null
  }
}

/** 判断是否为 Plan Task ↔ Mission 复合条目（持有 managedMissionId 且合并了 missionProgress）。 */
export function isPlanMissionCompositeDigest(
  t: Pick<HostAgentTaskDigest, 'managedMissionId' | 'missionProgress'>,
): boolean {
  return t.managedMissionId !== undefined && t.missionProgress !== undefined
}

/**
 * 右上角主徽章状态（拆离执行/介入态与远端 CI 态）：
 * 优先级：待决策 > 运行中 > 子任务运行中 > 自动合并中 > 待验收 > 已合并 > 空闲。
 */
export function taskPrimaryStatus(
  t: HostAgentTaskDigest,
  hasPendingConf: boolean,
): HostTaskPrimaryStatus {
  if (t.blockedKind !== undefined) return 'blocked'
  if (isMissionDigest(t)) {
    if (isMissionPausedOrFailed(t)) return 'unconfirmed'
    if (isMissionRunning(t)) return 'running'
    if (isPlanMissionCompositeDigest(t)) {
      if (t.turnState === 'running') return 'running'
      if (taskBackgroundCount(t) > 0) return 'subrunning'
    }
    if (hasPendingConf) return 'unconfirmed'
    if (t.missionProgress?.phase === 'completed') return 'merged'
    return 'idle'
  }
  if (t.turnState === 'running') return 'running'
  if (taskBackgroundCount(t) > 0) return 'subrunning'
  if (isTaskAutoMerging(t)) return 'auto_merging'
  if (hasPendingConf) return 'unconfirmed'
  if (isTaskMerged(t)) return 'merged'
  return 'idle'
}

/** 主徽章展示文案。 */
export function primaryBadgeLabel(
  t: HostAgentTaskDigest,
  status: HostTaskPrimaryStatus,
  conf?: HostAgentTaskConfirmation,
): string {
  if (isMissionDigest(t)) {
    switch (status) {
      case 'blocked':
        return t.blockedKind === 'approval' ? '阶段待审批' : '阶段待作答'
      case 'unconfirmed':
        if ((t.missionProgress?.failedStages ?? 0) > 0) return '阶段失败'
        if (t.missionProgress?.phase === 'paused') return '已暂停'
        if (t.missionProgress?.phase === 'waiting_decision') return '待决策'
        return conf !== undefined ? CONF_LABEL[conf.category] : '待处理'
      case 'running':
        if (t.missionProgress?.phase === 'waiting_trigger') return '等待触发'
        return isMissionRunning(t) ? '推进中' : '运行中'
      case 'subrunning':
        return `子任务运行中 (${taskBackgroundCount(t)})`
      case 'merged':
        return '已完成'
      default:
        if (t.turnState === 'offline') return '离线'
        return t.missionProgress?.phase === 'planning' ? '规划中' : '空闲'
    }
  }
  switch (status) {
    case 'blocked':
      return t.blockedKind === 'approval' ? '待审批' : '待作答'
    case 'running':
      return '运行中'
    case 'subrunning':
      return `子任务运行中 (${taskBackgroundCount(t)})`
    case 'auto_merging':
      return '自动合并中'
    case 'unconfirmed':
      return conf !== undefined ? CONF_LABEL[conf.category] : '待验收'
    case 'merged':
      return isTaskCopyApplied(t) && t.prState !== 'merged' && t.mergedLocally !== true
        ? '已回写'
        : '已合并'
    case 'idle':
      if (t.turnState === 'offline') return '离线'
      if (hasOpenPr(t)) return t.prDraft === true ? 'PR 草稿' : 'PR 待合并'
      if (t.taskIntent === 'plan') {
        return t.managedMissionId !== undefined ? '已孵化方案' : '方案待拍板'
      }
      if (t.taskIntent === 'explore') return '调研完成'
      return '空闲'
  }
}

/**
 * 提取与主执行态并列展示的次级待确认徽标：
 * 仅当主徽章已由运行态占据（running / subrunning / auto_merging）且任务仍挂有 pending 待确认时返回，
 * 避免「运行中」与「PR 待确认 / 待验收」互相遮盖。
 */
export function secondaryConfirmationBadgeOf(
  status: HostTaskPrimaryStatus,
  conf?: HostAgentTaskConfirmation,
): string | null {
  if (conf === undefined || conf.state !== 'pending') return null
  if (status === 'blocked' || status === 'unconfirmed') return null
  return CONF_LABEL[conf.category]
}

/** 判定任务是否需要关注（阻塞待决策、挂有未消解待确认、Mission 暂停/失败，或非运行态下存在开放 PR CI 失败/PR 已关闭未合并/回收滞留）。 */
export function taskNeedsAttention(t: HostAgentTaskDigest, hasPendingConf: boolean): boolean {
  if (t.blockedKind !== undefined || hasPendingConf || isMissionPausedOrFailed(t)) return true
  if (isTaskRunning(t)) return false
  return hasTaskAttentionIssue(t)
}

/** 判定任务是否处于活跃执行态（主 Turn / 后台子任务 / PR 自动合并 / 运行中的 Mission；阻塞态除外）。 */
export function isTaskRunning(t: HostAgentTaskDigest): boolean {
  if (t.blockedKind !== undefined) return false
  if (isMissionDigest(t)) {
    if (isMissionRunning(t)) return true
    if (isPlanMissionCompositeDigest(t) && !isMissionPausedOrFailed(t)) {
      return t.turnState === 'running' || taskBackgroundCount(t) > 0
    }
    return false
  }
  return t.turnState === 'running' || taskBackgroundCount(t) > 0 || isTaskAutoMerging(t)
}

/**
 * 按紧迫度排序：
 * 待决策 (0) > 待验收 (1) > 运行中 (2) > 子任务运行中 (3) > 自动合并中 (4) > 已合并 (5) > 空闲 (6)；
 * 同主态内优先将挂有待确认的任务排前，再对真实开放 PR 的 CI 失败提权，最后按 updatedAt 倒序。
 */
const URGENCY_RANK: Record<HostTaskPrimaryStatus, number> = {
  blocked: 0,
  unconfirmed: 1,
  running: 2,
  subrunning: 3,
  auto_merging: 4,
  merged: 5,
  idle: 6,
}

export function compareTaskUrgency(
  a: HostAgentTaskDigest,
  confA: boolean,
  b: HostAgentTaskDigest,
  confB: boolean,
): number {
  const statusA = taskPrimaryStatus(a, confA)
  const statusB = taskPrimaryStatus(b, confB)
  const rankDiff = URGENCY_RANK[statusA] - URGENCY_RANK[statusB]
  if (rankDiff !== 0) return rankDiff
  if (confA !== confB) return confA ? -1 : 1
  const ciFailA = hasActivePrCiFailure(a) ? 0 : 1
  const ciFailB = hasActivePrCiFailure(b) ? 0 : 1
  if (ciFailA !== ciFailB) return ciFailA - ciFailB
  return b.updatedAt.localeCompare(a.updatedAt)
}

/**
 * 活跃任务面板筛选判定（双维独立、非互斥）：
 * - attention（待确认）：阻塞待决策 或 挂有待确认（含运行中且挂待确认的任务）；
 * - running（运行）：主 Turn 运行中 / 后台子任务运行中 / PR 自动合并中（即使挂待确认也不漏算）；
 * - merged（回收）：PR 已合并或本地已合入（即使挂待回收确认也不漏算）。
 */
export function matchesTaskFilter(
  t: HostAgentTaskDigest,
  hasPendingConf: boolean,
  filter: HostTaskFilter,
): boolean {
  if (filter === 'all') return true
  if (filter === 'attention') return taskNeedsAttention(t, hasPendingConf)
  if (filter === 'running') return isTaskRunning(t)
  return isTaskMerged(t)
}

/** 汇总顶部 KPI 四格计数（待确认 / 运行 / 回收 / 全部；双维独立不互斥）。 */
export function countHostTasks(
  tasks: readonly HostAgentTaskDigest[],
  hasPendingConfOf: (chatId: string) => boolean,
): HostTaskCounts {
  let attention = 0
  let running = 0
  let merged = 0
  for (const t of tasks) {
    const hasPendingConf = hasPendingConfOf(t.chatId)
    if (taskNeedsAttention(t, hasPendingConf)) attention += 1
    if (isTaskRunning(t)) running += 1
    if (isTaskMerged(t)) merged += 1
  }
  return { attention, running, merged, total: tasks.length }
}

export interface MissionChildrenRollup {
  children: HostAgentTaskDigest[]
  blockedChild?: HostAgentTaskDigest
  runningCount: number
  attentionCount: number
}

export interface GroupedHostTasks {
  topLevelTasks: HostAgentTaskDigest[]
  childrenByMissionId: ReadonlyMap<string, MissionChildrenRollup>
  /** 方案 1 复合条目：planChatId -> 合并进来的活跃 Mission Digest。 */
  boundMissionByPlanId: ReadonlyMap<string, HostAgentTaskDigest>
}

/**
 * 将归属同列表内 Mission 的阶段子任务（`orchestrator.parentTaskId`）收拢到所属 Mission 下，
 * 并将 Plan Task ↔ Mission 绑定对（`managedMissionId` / `ownerPlanChatId`）合并为单一复合条目，
 * 同时将子阶段的阻塞态聚合上浮至父条目，避免顶层重复展示与重复计数。
 */
export function groupMissionTasks(
  tasks: readonly HostAgentTaskDigest[],
  hasPendingConfOf: (chatId: string) => boolean,
): GroupedHostTasks {
  const missionById = new Map<string, HostAgentTaskDigest>()
  const taskById = new Map<string, HostAgentTaskDigest>()
  for (const t of tasks) {
    taskById.set(t.chatId, t)
    if (isMissionDigest(t)) missionById.set(t.chatId, t)
  }
  if (missionById.size === 0) {
    return { topLevelTasks: [...tasks], childrenByMissionId: new Map(), boundMissionByPlanId: new Map() }
  }
  const boundMissionByPlanId = new Map<string, HostAgentTaskDigest>()
  const mergedMissionIds = new Set<string>()
  for (const t of tasks) {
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
      if (plan !== undefined && !isMissionDigest(plan) && !boundMissionByPlanId.has(planId)) {
        boundMissionByPlanId.set(planId, m)
        mergedMissionIds.add(m.chatId)
      }
    }
  }
  const childrenMap = new Map<string, HostAgentTaskDigest[]>()
  const rawTop: HostAgentTaskDigest[] = []
  for (const t of tasks) {
    if (mergedMissionIds.has(t.chatId)) continue
    const parentId = t.orchestrator?.parentTaskId
    if (parentId !== undefined && parentId !== t.chatId && missionById.has(parentId)) {
      const bucket = childrenMap.get(parentId)
      if (bucket !== undefined) bucket.push(t)
      else childrenMap.set(parentId, [t])
    } else {
      rawTop.push(t)
    }
  }
  const rollupMap = new Map<string, MissionChildrenRollup>()
  const topLevelTasks = rawTop.map(t => {
    const boundMission = boundMissionByPlanId.get(t.chatId)
    const effectiveMissionId = boundMission?.chatId ?? t.chatId
    const children = childrenMap.get(effectiveMissionId)
    let mergedTask: HostAgentTaskDigest =
      boundMission !== undefined
        ? {
            ...t,
            managedMissionId: boundMission.chatId,
            ...(boundMission.missionProgress !== undefined
              ? { missionProgress: boundMission.missionProgress }
              : {}),
            ...(t.blockedKind === undefined && boundMission.blockedKind !== undefined
              ? {
                  blockedKind: boundMission.blockedKind,
                  ...(boundMission.blockedSummary !== undefined
                    ? { blockedSummary: boundMission.blockedSummary }
                    : {}),
                }
              : {}),
            updatedAt:
              boundMission.updatedAt > t.updatedAt ? boundMission.updatedAt : t.updatedAt,
          }
        : t
    if (children === undefined || children.length === 0) return mergedTask
    let blockedChild: HostAgentTaskDigest | undefined
    let runningCount = 0
    let attentionCount = 0
    for (const child of children) {
      const childConf = hasPendingConfOf(child.chatId)
      if (child.blockedKind !== undefined || childConf) {
        attentionCount += 1
        if (blockedChild === undefined || (blockedChild.blockedKind === undefined && child.blockedKind !== undefined)) {
          blockedChild = child
        }
      }
      if (isTaskRunning(child)) runningCount += 1
    }
    rollupMap.set(t.chatId, {
      children,
      ...(blockedChild !== undefined ? { blockedChild } : {}),
      runningCount,
      attentionCount,
    })
    if (blockedChild?.blockedKind !== undefined && mergedTask.blockedKind === undefined) {
      mergedTask = {
        ...mergedTask,
        blockedKind: blockedChild.blockedKind,
        blockedSummary: `阶段「${blockedChild.title}」：${blockedChild.blockedSummary ?? (blockedChild.blockedKind === 'approval' ? '等待审批' : '等待回答')}`,
      }
    }
    return mergedTask
  })
  return { topLevelTasks, childrenByMissionId: rollupMap, boundMissionByPlanId }
}

/** 计算与 HostControlPanel 完全一致的顶层任务 4 格 KPI 计数（含项目筛选与 Mission 合并规则）。 */
export function computeHostTaskOverviewCounts(
  tasks: readonly HostAgentTaskDigest[],
  confirmations: readonly HostAgentTaskConfirmation[] | undefined,
  focusedProjectPath?: string | null,
): HostTaskCounts {
  const normFocus = focusedProjectPath ? focusedProjectPath.replace(/[\\/]+$/, '') : null
  const filtered =
    normFocus === null
      ? tasks
      : tasks.filter(t => t.projectPath.replace(/[\\/]+$/, '') === normFocus)
  const confByChat = new Map<string, HostAgentTaskConfirmation>()
  for (const c of confirmations ?? []) {
    if (c.state !== 'resolved') confByChat.set(c.taskRef.chatId, c)
  }
  const grouped = groupMissionTasks(filtered, chatId => confByChat.get(chatId)?.state === 'pending')
  const hasPendingConfOf = (chatId: string): boolean => {
    const direct = confByChat.get(chatId)
    const bound = grouped.boundMissionByPlanId.get(chatId)
    const boundConf = bound !== undefined ? confByChat.get(bound.chatId) : undefined
    return direct?.state === 'pending' || boundConf?.state === 'pending'
  }
  return countHostTasks(grouped.topLevelTasks, hasPendingConfOf)
}
