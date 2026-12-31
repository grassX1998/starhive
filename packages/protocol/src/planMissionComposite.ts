import type { TaskOrchestratorRef } from './hostAgentShared.js'
import {
  isMissionProgressRunning,
  type MissionPhase,
  type MissionProgress,
  type TaskKind,
} from './mission.js'
import type { TaskIntent } from './taskWorkspacePrimitives.js'

/**
 * 唯一 Plan↔Mission 折叠器的通用任务输入契约：
 * 同时兼容 `HostAgentTaskDigest` 与 `ChatSummary`（无需额外适配器对象分配）。
 */
export interface PlanMissionFoldableTask {
  chatId: string
  taskKind?: TaskKind | undefined
  taskIntent?: TaskIntent | undefined
  turnState?: string | undefined
  runningSubagents?: number | undefined
  runningBgTasks?: number | undefined
  pendingApprovals?: number | undefined
  blockedKind?: 'question' | 'approval' | 'promotion' | undefined
  blockedSummary?: string | undefined
  managedMissionId?: string | undefined
  ownerPlanChatId?: string | undefined
  missionId?: string | undefined
  missionProgress?: MissionProgress | undefined
  orchestrator?:
    | Pick<TaskOrchestratorRef, 'parentTaskId' | 'parentDeviceId' | 'deviceId' | 'milestoneId'>
    | undefined
  deviceId?: string | undefined
  projectPath?: string | undefined
  archived?: boolean | undefined
  updatedAt?: string | undefined
}

export type PlanMissionFace = 'plan' | 'mission'

export interface ResolveDefaultPlanMissionFaceInput {
  planBlocked?: boolean | undefined
  planPendingApprovals?: number | undefined
  missionPhase?: MissionPhase | undefined
  failedStages?: number | undefined
}

/**
 * 智能默认落面纯函数（Plan↔Mission 复合条目打开时的默认视图面）：
 * - Plan 存在待审批/待作答，或 Mission 处于 `planning` 草案态 -> `'plan'`；
 * - Mission 处于 `running` / `waiting_trigger` / `paused` / `waiting_decision` / `failedStages > 0` / `completed` -> `'mission'`；
 * - 其余场景（如 `cancelled` 或尚无 Mission 进度）回落至 `'plan'`。
 */
export function resolveDefaultPlanMissionFace(
  input: ResolveDefaultPlanMissionFaceInput,
): PlanMissionFace {
  if (input.planBlocked === true || (input.planPendingApprovals ?? 0) > 0) {
    return 'plan'
  }
  if (input.missionPhase === 'planning') {
    return 'plan'
  }
  if (
    (input.failedStages ?? 0) > 0 ||
    input.missionPhase === 'running' ||
    input.missionPhase === 'waiting_trigger' ||
    input.missionPhase === 'paused' ||
    input.missionPhase === 'waiting_decision' ||
    input.missionPhase === 'completed'
  ) {
    return 'mission'
  }
  return 'plan'
}

/** 判定通用任务摘要是否代表 L2 Mission 编排任务。 */
export function isMissionTaskLike(
  task: Pick<PlanMissionFoldableTask, 'taskKind' | 'missionProgress'>,
): boolean {
  return task.taskKind === 'orchestrator' || task.missionProgress !== undefined
}

/** 判定单条通用任务摘要是否处于非阻塞活跃运行态（主 Turn / 子代理 / 后台任务 / 运行中的 Mission）。 */
export function isTaskLikeRunning(
  task: Pick<
    PlanMissionFoldableTask,
    'turnState' | 'blockedKind' | 'runningSubagents' | 'runningBgTasks' | 'taskKind' | 'missionProgress'
  >,
): boolean {
  if (task.blockedKind !== undefined) return false
  if (isMissionTaskLike(task)) {
    return isMissionProgressRunning(task.missionProgress)
  }
  return (
    task.turnState === 'running' ||
    (task.runningSubagents ?? 0) > 0 ||
    (task.runningBgTasks ?? 0) > 0
  )
}

export type PlanMissionCompositeKind = 'composite' | 'mission' | 'task'

export interface FoldedPlanMissionItem<T extends PlanMissionFoldableTask> {
  /** 顶层条目类型：`composite`（Plan↔Mission 复合）、`mission`（独立 Mission）、`task`（普通任务）。 */
  kind: PlanMissionCompositeKind
  /** 顶层代表任务（`composite` 为 Plan，`mission` 为 Mission，`task` 为自身）。 */
  primary: T
  /** 复合条目中的 Plan 任务（仅 `kind === 'composite'` 时存在）。 */
  plan?: T
  /** 复合条目或独立 Mission 的 Mission 任务（`kind === 'composite' | 'mission'` 时存在）。 */
  mission?: T
  /** 收拢到该 Mission 下的阶段子任务列表（按输入顺序保留）。 */
  children: T[]
  /** 归属设备 ID（优先 primary，回落 mission）。 */
  deviceId?: string
  /** 有效 Mission chatId（`composite` / `mission` 时存在）。 */
  missionChatId?: string
  /** 有效 Plan chatId（`composite` 时为 `plan.chatId`；独立 Mission 若携带 `ownerPlanChatId` 亦透出）。 */
  planChatId?: string
  /** 聚合后的 Mission 进度摘要。 */
  missionProgress?: MissionProgress
  /** 聚合非阻塞活跃运行态。 */
  isRunning: boolean
  /** 聚合阻塞态（Plan / Mission / 任意阶段子任务存在 `blockedKind`）。 */
  isBlocked: boolean
  /** 首个阻塞类型（优先级：Plan > Mission > 阶段子任务）。 */
  blockedKind?: 'question' | 'approval' | 'promotion'
  /** 首个阻塞摘要（优先级：Plan > Mission > 阶段子任务）。 */
  blockedSummary?: string
  /** 首个阻塞任务引用（优先级：Plan > Mission > 阶段子任务）。 */
  blockedTask?: T
  /** 聚合待审批/待作答计数（Plan + Mission + 阶段子任务）。 */
  pendingApprovalsCount: number
  /** 运行中的阶段子任务数量。 */
  runningChildrenCount: number
  /** 聚合最新更新时间（ISO8601 字符串最大值）。 */
  updatedAt?: string
  /** 复合条目默认落面（仅 `kind === 'composite'` 时存在）。 */
  defaultFace?: PlanMissionFace
}

export interface FoldPlanMissionOptions<T extends PlanMissionFoldableTask> {
  /** 可选：提取任务所属执行设备 ID（缺省读取 `task.deviceId`）。 */
  getDeviceId?: (task: T) => string | undefined
  /** 可选：是否跳过 `archived === true` 的任务（缺省 false）。 */
  skipArchived?: boolean
}

export interface FoldPlanMissionResult<T extends PlanMissionFoldableTask> {
  items: FoldedPlanMissionItem<T>[]
  /** 按 Plan 坐标索引的绑定 Mission（同时支持 `chatId` 与 `scopedTaskKey(deviceId, chatId)`）。 */
  boundMissionByPlanId: ReadonlyMap<string, T>
  /** 按 Mission 坐标索引的绑定 Plan（同时支持 `chatId` 与 `scopedTaskKey(deviceId, chatId)`）。 */
  boundPlanByMissionId: ReadonlyMap<string, T>
  /** 按 Mission 坐标索引的收拢阶段子任务列表。 */
  childrenByMissionId: ReadonlyMap<string, readonly T[]>
  /** 被折叠进复合条目的 Mission 标识集合（含 `chatId` 与跨设备复合键）。 */
  mergedMissionIds: ReadonlySet<string>
  /** 被收拢到 Mission 下的阶段子任务标识集合（含 `chatId` 与跨设备复合键）。 */
  foldedChildIds: ReadonlySet<string>
}

interface IndexedEntry<T extends PlanMissionFoldableTask> {
  key: string
  chatId: string
  deviceId?: string
  task: T
  isMission: boolean
}

function normalizeDeviceId(deviceId: string | undefined): string | undefined {
  const trimmed = deviceId?.trim()
  return trimmed !== undefined && trimmed.length > 0 ? trimmed : undefined
}

/** 构造跨设备稳定的任务复合索引键（无 deviceId 时直接返回 chatId）。 */
export function scopedTaskKey(deviceId: string | undefined, chatId: string): string {
  const normalized = normalizeDeviceId(deviceId)
  return normalized !== undefined ? `${normalized}\u0000${chatId}` : chatId
}

function taskPendingCount(task: PlanMissionFoldableTask): number {
  if (typeof task.pendingApprovals === 'number' && Number.isFinite(task.pendingApprovals)) {
    return Math.max(0, Math.trunc(task.pendingApprovals))
  }
  return task.blockedKind !== undefined ? 1 : 0
}

function isMissionPausedOrFailed(progress: MissionProgress | undefined): boolean {
  if (progress === undefined) return false
  return (
    progress.phase === 'paused' ||
    progress.phase === 'waiting_decision' ||
    (progress.failedStages ?? 0) > 0
  )
}

function maxUpdatedAt(values: ReadonlyArray<string | undefined>): string | undefined {
  let best: string | undefined
  for (const val of values) {
    if (val === undefined || val.length === 0) continue
    if (best === undefined || val > best) best = val
  }
  return best
}

function pickFirstBlocked<T extends PlanMissionFoldableTask>(
  candidates: ReadonlyArray<T | undefined>,
): T | undefined {
  for (const candidate of candidates) {
    if (candidate !== undefined && candidate.blockedKind !== undefined) return candidate
  }
  return undefined
}

function resolveIndexedTarget<T extends PlanMissionFoldableTask>(
  byKey: ReadonlyMap<string, IndexedEntry<T>>,
  byChatId: ReadonlyMap<string, readonly IndexedEntry<T>[]>,
  targetChatId: string,
  preferredDeviceId: string | undefined,
  fallbackDeviceId: string | undefined,
): IndexedEntry<T> | undefined {
  const preferred = normalizeDeviceId(preferredDeviceId)
  if (preferred !== undefined) {
    const exact = byKey.get(scopedTaskKey(preferred, targetChatId))
    if (exact !== undefined) return exact
  }
  const fallback = normalizeDeviceId(fallbackDeviceId)
  if (fallback !== undefined && fallback !== preferred) {
    const sameDevice = byKey.get(scopedTaskKey(fallback, targetChatId))
    if (sameDevice !== undefined) return sameDevice
  }
  const bucket = byChatId.get(targetChatId)
  if (bucket === undefined || bucket.length === 0) return undefined
  if (bucket.length === 1) return bucket[0]
  // 多设备同名 chatId 碰撞时，优先匹配无 deviceId（本机默认）条目，避免误跨设备配对
  return bucket.find(entry => entry.deviceId === undefined)
}

/**
 * 唯一 Plan↔Mission 纯函数折叠器：
 * 1. 支持 `HostAgentTaskDigest` 与 `ChatSummary` 通用输入，跨项目与跨设备索引配对；
 * 2. 双向匹配 `plan.managedMissionId -> mission` 与 `mission.ownerPlanChatId -> plan`（1:1 唯一配对）；
 * 3. 将归属同集合 Mission 的阶段子任务（`orchestrator.parentTaskId` / `missionId`）收拢至对应 Mission 下；
 * 4. 聚合主/从运行态、阻塞态、待审批计数、最新更新时间与智能默认落面 `defaultFace`。
 */
export function foldPlanMissionTasks<T extends PlanMissionFoldableTask>(
  tasks: readonly T[],
  options?: FoldPlanMissionOptions<T>,
): FoldPlanMissionResult<T> {
  const getDeviceId = options?.getDeviceId ?? ((task: T) => task.deviceId)
  const skipArchived = options?.skipArchived === true

  const entries: IndexedEntry<T>[] = []
  const byKey = new Map<string, IndexedEntry<T>>()
  const byChatId = new Map<string, IndexedEntry<T>[]>()
  const missionEntries: IndexedEntry<T>[] = []
  const missionByKey = new Map<string, IndexedEntry<T>>()
  const missionByChatId = new Map<string, IndexedEntry<T>[]>()

  for (const task of tasks) {
    if (skipArchived && task.archived === true) continue
    const deviceId = normalizeDeviceId(getDeviceId(task))
    const key = scopedTaskKey(deviceId, task.chatId)
    if (byKey.has(key)) continue
    const isMission = isMissionTaskLike(task)
    const entry: IndexedEntry<T> = {
      key,
      chatId: task.chatId,
      ...(deviceId !== undefined ? { deviceId } : {}),
      task,
      isMission,
    }
    entries.push(entry)
    byKey.set(key, entry)
    const bucket = byChatId.get(task.chatId)
    if (bucket !== undefined) bucket.push(entry)
    else byChatId.set(task.chatId, [entry])

    if (isMission) {
      missionEntries.push(entry)
      missionByKey.set(key, entry)
      const mBucket = missionByChatId.get(task.chatId)
      if (mBucket !== undefined) mBucket.push(entry)
      else missionByChatId.set(task.chatId, [entry])
    }
  }

  const boundMissionEntryByPlanKey = new Map<string, IndexedEntry<T>>()
  const boundPlanEntryByMissionKey = new Map<string, IndexedEntry<T>>()
  const mergedMissionKeys = new Set<string>()
  const boundMissionByPlanId = new Map<string, T>()
  const boundPlanByMissionId = new Map<string, T>()
  const mergedMissionIds = new Set<string>()

  const bindPair = (planEntry: IndexedEntry<T>, missionEntry: IndexedEntry<T>): void => {
    boundMissionEntryByPlanKey.set(planEntry.key, missionEntry)
    boundPlanEntryByMissionKey.set(missionEntry.key, planEntry)
    mergedMissionKeys.add(missionEntry.key)
    boundMissionByPlanId.set(planEntry.key, missionEntry.task)
    if (!boundMissionByPlanId.has(planEntry.chatId)) {
      boundMissionByPlanId.set(planEntry.chatId, missionEntry.task)
    }
    boundPlanByMissionId.set(missionEntry.key, planEntry.task)
    if (!boundPlanByMissionId.has(missionEntry.chatId)) {
      boundPlanByMissionId.set(missionEntry.chatId, planEntry.task)
    }
    mergedMissionIds.add(missionEntry.key)
    mergedMissionIds.add(missionEntry.chatId)
  }

  // Pass 1：正向匹配 plan.managedMissionId -> mission
  for (const entry of entries) {
    if (entry.isMission) continue
    const targetMissionId = entry.task.managedMissionId?.trim()
    if (targetMissionId === undefined || targetMissionId.length === 0 || targetMissionId === entry.chatId) {
      continue
    }
    const missionEntry = resolveIndexedTarget(
      missionByKey,
      missionByChatId,
      targetMissionId,
      entry.deviceId,
      undefined,
    )
    if (missionEntry !== undefined && !mergedMissionKeys.has(missionEntry.key)) {
      bindPair(entry, missionEntry)
    }
  }

  // Pass 2：反向匹配 mission.ownerPlanChatId -> plan
  for (const missionEntry of missionEntries) {
    if (mergedMissionKeys.has(missionEntry.key)) continue
    const targetPlanId = missionEntry.task.ownerPlanChatId?.trim()
    if (targetPlanId === undefined || targetPlanId.length === 0 || targetPlanId === missionEntry.chatId) {
      continue
    }
    const planEntry = resolveIndexedTarget(
      byKey,
      byChatId,
      targetPlanId,
      missionEntry.deviceId,
      undefined,
    )
    if (
      planEntry !== undefined &&
      !planEntry.isMission &&
      !boundMissionEntryByPlanKey.has(planEntry.key)
    ) {
      bindPair(planEntry, missionEntry)
    }
  }

  // Pass 3：收拢归属活跃 Mission 的阶段子任务（orchestrator.parentTaskId 优先，missionId 兜底）
  const childrenByMissionKey = new Map<string, IndexedEntry<T>[]>()
  const foldedChildIds = new Set<string>()
  const topEntries: IndexedEntry<T>[] = []

  for (const entry of entries) {
    if (mergedMissionKeys.has(entry.key)) continue
    const parentIdRaw = entry.task.orchestrator?.parentTaskId ?? entry.task.missionId
    const parentId = parentIdRaw?.trim()
    if (parentId !== undefined && parentId.length > 0 && parentId !== entry.chatId) {
      const parentMission = resolveIndexedTarget(
        missionByKey,
        missionByChatId,
        parentId,
        entry.task.orchestrator?.parentDeviceId,
        entry.deviceId,
      )
      if (parentMission !== undefined && parentMission.key !== entry.key) {
        const bucket = childrenByMissionKey.get(parentMission.key)
        if (bucket !== undefined) bucket.push(entry)
        else childrenByMissionKey.set(parentMission.key, [entry])
        foldedChildIds.add(entry.key)
        foldedChildIds.add(entry.chatId)
        continue
      }
    }
    topEntries.push(entry)
  }

  const childrenByMissionId = new Map<string, readonly T[]>()
  for (const missionEntry of missionEntries) {
    const childEntries = childrenByMissionKey.get(missionEntry.key)
    if (childEntries === undefined || childEntries.length === 0) continue
    const childTasks = childEntries.map(c => c.task)
    childrenByMissionId.set(missionEntry.key, childTasks)
    if (!childrenByMissionId.has(missionEntry.chatId)) {
      childrenByMissionId.set(missionEntry.chatId, childTasks)
    }
  }

  // Pass 4：构造顶层折叠结果与聚合状态
  const items: FoldedPlanMissionItem<T>[] = topEntries.map(entry => {
    const boundMissionEntry = boundMissionEntryByPlanKey.get(entry.key)
    const isComposite = boundMissionEntry !== undefined
    const missionEntry = isComposite ? boundMissionEntry : entry.isMission ? entry : undefined
    const kind: PlanMissionCompositeKind = isComposite
      ? 'composite'
      : missionEntry !== undefined
        ? 'mission'
        : 'task'
    const childEntries = missionEntry !== undefined ? (childrenByMissionKey.get(missionEntry.key) ?? []) : []
    const children = childEntries.map(c => c.task)
    const planTask = isComposite ? entry.task : undefined
    const missionTask = missionEntry?.task
    const missionProgress = missionTask?.missionProgress
    const deviceId = entry.deviceId ?? missionEntry?.deviceId

    let runningChildrenCount = 0
    for (const child of children) {
      if (isTaskLikeRunning(child)) runningChildrenCount += 1
    }

    let isRunning = false
    if (isComposite && planTask !== undefined && missionTask !== undefined) {
      const topBlocked = planTask.blockedKind !== undefined || missionTask.blockedKind !== undefined
      if (!topBlocked && !isMissionPausedOrFailed(missionProgress)) {
        isRunning = isTaskLikeRunning(missionTask) || isTaskLikeRunning(planTask)
      }
    } else if (missionTask !== undefined) {
      if (missionTask.blockedKind === undefined && !isMissionPausedOrFailed(missionProgress)) {
        isRunning = isTaskLikeRunning(missionTask)
      }
    } else {
      isRunning = isTaskLikeRunning(entry.task)
    }

    const blockedTask = pickFirstBlocked<T>(
      isComposite
        ? [planTask, missionTask, ...children]
        : [entry.task, ...children],
    )
    const isBlocked = blockedTask !== undefined
    const pendingApprovalsCount =
      (isComposite && planTask !== undefined && missionTask !== undefined
        ? taskPendingCount(planTask) + taskPendingCount(missionTask)
        : taskPendingCount(entry.task)) +
      children.reduce((acc, child) => acc + taskPendingCount(child), 0)

    const updatedAt = maxUpdatedAt([
      entry.task.updatedAt,
      missionTask?.updatedAt,
      ...children.map(c => c.updatedAt),
    ])

    const planChatId = isComposite
      ? entry.chatId
      : missionTask?.ownerPlanChatId?.trim() || undefined

    const defaultFace =
      isComposite && planTask !== undefined
        ? resolveDefaultPlanMissionFace({
            planBlocked: planTask.blockedKind !== undefined,
            planPendingApprovals: taskPendingCount(planTask),
            missionPhase: missionProgress?.phase,
            failedStages: missionProgress?.failedStages,
          })
        : undefined

    return {
      kind,
      primary: entry.task,
      ...(planTask !== undefined ? { plan: planTask } : {}),
      ...(missionTask !== undefined ? { mission: missionTask } : {}),
      children,
      ...(deviceId !== undefined ? { deviceId } : {}),
      ...(missionEntry !== undefined ? { missionChatId: missionEntry.chatId } : {}),
      ...(planChatId !== undefined ? { planChatId } : {}),
      ...(missionProgress !== undefined ? { missionProgress } : {}),
      isRunning,
      isBlocked,
      ...(blockedTask?.blockedKind !== undefined ? { blockedKind: blockedTask.blockedKind } : {}),
      ...(blockedTask?.blockedSummary !== undefined ? { blockedSummary: blockedTask.blockedSummary } : {}),
      ...(blockedTask !== undefined ? { blockedTask } : {}),
      pendingApprovalsCount,
      runningChildrenCount,
      ...(updatedAt !== undefined ? { updatedAt } : {}),
      ...(defaultFace !== undefined ? { defaultFace } : {}),
    }
  })

  return {
    items,
    boundMissionByPlanId,
    boundPlanByMissionId,
    childrenByMissionId,
    mergedMissionIds,
    foldedChildIds,
  }
}
