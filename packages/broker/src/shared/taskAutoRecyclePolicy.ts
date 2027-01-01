import type {
  ChatKind,
  ChatTaskWorkspace,
  TaskIntent,
  TaskKind,
  TaskRecyclePolicy,
} from '@starhive/protocol'

/** 默认静置宽限期（`on_idle_grace` / `ops` / Cron 巡检）：10 分钟。 */
export const DEFAULT_IDLE_GRACE_MS = 10 * 60 * 1000

/** 默认阶段完成宽限期（`on_stage_done`：Mission 无 PR 阶段 / Flow 已提取产出子任务 / 已回写 copy 任务）：60 秒。 */
export const DEFAULT_STAGE_DONE_GRACE_MS = 60 * 1000

/** 操作/只读类任务因安全边界熔断滞留提醒阈值：24 小时。 */
export const TASK_RECYCLE_STALL_THRESHOLD_MS = 24 * 60 * 60 * 1000

export type EffectiveAutoRecyclePolicy = 'on_idle_grace' | 'on_stage_done'

/** 判定自动回收资格与滞留提醒所需的最小任务元信息视图（与 `ChatMeta` 结构兼容）。 */
export interface TaskAutoRecycleMeta {
  kind?: ChatKind
  taskKind?: TaskKind
  taskIntent?: TaskIntent
  recyclePolicy?: TaskRecyclePolicy
  cronScout?: boolean
  cronActionMode?: 'plan' | 'report_only' | 'task'
  workspace?: Pick<ChatTaskWorkspace, 'mode' | 'appliedCopyAt'>
  archived?: boolean
  closedAt?: string
  updatedAt: string
}

/**
 * 判定任务是否满足统一 0-Token 自动安全回收资格，并返回生效回收策略：
 * - `recyclePolicy === 'manual'` 永不自动回收；
 * - 显式 `recyclePolicy === 'on_stage_done'` → `'on_stage_done'`（默认 60s）；
 * - 显式 `recyclePolicy === 'on_idle_grace'` → `'on_idle_grace'`（默认 10m）；
 * - `cronScout === true && cronActionMode !== 'task'` / `taskIntent === 'ops'` → `'on_idle_grace'`；
 * - `workspace.mode === 'copy' && appliedCopyAt !== undefined && (taskIntent ?? 'execute') === 'execute'` → `'on_stage_done'`；
 * - 其余（`execute` / `on_merged` / 交互型 `explore` 与 `plan` / `orchestrator` / 普通对话）返回 `null`。
 */
export function resolveTaskAutoRecyclePolicy(
  meta: Omit<TaskAutoRecycleMeta, 'updatedAt'>,
): EffectiveAutoRecyclePolicy | null {
  if (meta.kind !== 'task' || meta.taskKind === 'orchestrator' || meta.recyclePolicy === 'manual') {
    return null
  }
  if (meta.recyclePolicy === 'on_stage_done') return 'on_stage_done'
  if (meta.recyclePolicy === 'on_idle_grace') return 'on_idle_grace'
  if (meta.cronScout === true && meta.cronActionMode !== 'task') return 'on_idle_grace'
  if (meta.taskIntent === 'ops') return 'on_idle_grace'
  if (
    meta.workspace?.mode === 'copy' &&
    meta.workspace.appliedCopyAt !== undefined &&
    (meta.taskIntent ?? 'execute') === 'execute'
  ) {
    return 'on_stage_done'
  }
  return null
}

/** 判定任务是否属于允许 `TaskAutoRecycler` 自动安全回收的范围。 */
export function isAutoRecyclableTaskMeta(meta: Omit<TaskAutoRecycleMeta, 'updatedAt'>): boolean {
  return resolveTaskAutoRecyclePolicy(meta) !== null
}

function defaultGraceMsFor(policy: EffectiveAutoRecyclePolicy): number {
  return policy === 'on_stage_done' ? DEFAULT_STAGE_DONE_GRACE_MS : DEFAULT_IDLE_GRACE_MS
}

/** 判定可自动回收任务是否已熔断滞留超过阈值（`max(24h, 默认宽限期)`，不强删，仅用于状态板与前端轻量提醒）。 */
export function isRecycleStalledTaskMeta(
  meta: TaskAutoRecycleMeta,
  nowMs: number,
  isRunning: boolean,
): boolean {
  if (meta.archived === true || meta.closedAt !== undefined) return false
  if (isRunning) return false
  const policy = resolveTaskAutoRecyclePolicy(meta)
  if (policy === null) return false
  const updatedMs = Date.parse(meta.updatedAt)
  if (!Number.isFinite(updatedMs)) return false
  const thresholdMs = Math.max(TASK_RECYCLE_STALL_THRESHOLD_MS, defaultGraceMsFor(policy))
  return nowMs - updatedMs >= thresholdMs
}
