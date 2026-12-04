import type {
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  TaskConfirmationCategory,
} from '@starhive/protocol'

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

/** 是否已合并（远端 PR 已合并或本地 Git 已合入）。 */
export function isTaskMerged(t: HostAgentTaskDigest): boolean {
  return t.prState === 'merged' || t.mergedLocally === true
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

/**
 * 判定任务是否存在有效的「开放 PR CI 失败」：
 * 无 PR、已合并或已关闭的 PR 一律返回 false，防止刚切分支时基线历史 CI 误报。
 */
export function hasActivePrCiFailure(t: HostAgentTaskDigest): boolean {
  return (
    t.prNumber !== undefined &&
    (t.prState === undefined || t.prState === 'open') &&
    t.ciState === 'failed'
  )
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

/**
 * 右上角主徽章状态（拆离执行/介入态与远端 CI 态）：
 * 优先级：待决策 > 运行中 > 子任务运行中 > 自动合并中 > 待验收 > 已合并 > 空闲。
 */
export function taskPrimaryStatus(
  t: HostAgentTaskDigest,
  hasPendingConf: boolean,
): HostTaskPrimaryStatus {
  if (t.blockedKind !== undefined) return 'blocked'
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
      return '已合并'
    case 'idle':
      return '空闲'
  }
}

/**
 * 按紧迫度排序：
 * 待决策 (0) > 待验收 (1) > 运行中 (2) > 子任务运行中 (3) > 自动合并中 (4) > 已合并 (5) > 空闲 (6)；
 * 同主态内仅对真实开放 PR 的 CI 失败提权，再按 updatedAt 倒序。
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
  const ciFailA = hasActivePrCiFailure(a) ? 0 : 1
  const ciFailB = hasActivePrCiFailure(b) ? 0 : 1
  if (ciFailA !== ciFailB) return ciFailA - ciFailB
  return b.updatedAt.localeCompare(a.updatedAt)
}

export function matchesTaskFilter(
  status: HostTaskPrimaryStatus,
  filter: HostTaskFilter,
): boolean {
  if (filter === 'all') return true
  if (filter === 'attention') return status === 'blocked' || status === 'unconfirmed'
  if (filter === 'running') {
    return status === 'running' || status === 'subrunning' || status === 'auto_merging'
  }
  return status === 'merged'
}
