import type {
  BotScopedSubtasks,
  ChatSummary,
  DeviceSummary,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  PlanMissionFace,
} from '@starhive/protocol'

import {
  compareTaskUrgency,
  groupMissionTasks,
  hasActivePrCiFailure,
  isAwaitingReviewTask,
  isTaskCompletedForArchive,
  isTaskMerged,
  isTaskPrClosedUnmerged,
  isTaskRecycleStalled,
  isTaskRunning,
  isTaskRunningStalled,
  partitionHostTasks,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf,
  taskNeedsAttention,
  taskPrimaryStatus,
  type HostTaskGroupKey,
  type HostTaskPrimaryStatus,
  type SecondaryCiBadge,
} from '../components/hostAgent/taskDigestStatus'

export type MobileTaskFilter = 'all' | 'attention' | 'running' | 'completed'

export interface MobileTaskEntry {
  device: DeviceSummary
  chat: ChatSummary
  digest: HostAgentTaskDigest
  status: HostTaskPrimaryStatus
  primaryLabel: string
  confirmation?: HostAgentTaskConfirmation
  confBadgeLabel: string | null
  ciBadge: SecondaryCiBadge | null
  prCiFailed: boolean
  prClosedUnmerged: boolean
  recycleStalled: boolean
  runningStalled: boolean
  awaitingReview: boolean
  canQuickArchive: boolean
  /** 若为 Plan↔Mission 复合条目，保存合并进来的 Mission 摘要（供归档/跳转）。 */
  boundMission?: HostAgentTaskDigest
  /** 若为 Plan↔Mission 复合条目，保存 Protocol 计算的智能默认落面。 */
  defaultFace?: PlanMissionFace
  /** 若为 Mission 顶层条目，保存被折叠的阶段子任务列表。 */
  missionChildren: MobileTaskEntry[]
}

export interface MobileTaskGroup {
  key: HostTaskGroupKey
  label: string
  items: MobileTaskEntry[]
}

export interface MobileTaskPartitionCounts {
  all: number
  attention: number
  running: number
  completed: number
  merged: number
}

export interface MobileTaskPartitionResult {
  allItems: MobileTaskEntry[]
  filteredItems: MobileTaskEntry[]
  groups: MobileTaskGroup[]
  counts: MobileTaskPartitionCounts
  /** 可用于顶栏「一键归档已合并 (N)」的已合并顶层任务列表。 */
  mergedDigests: HostAgentTaskDigest[]
}

function buildDigestFromChat(
  device: DeviceSummary,
  chat: ChatSummary,
  boardDigest?: HostAgentTaskDigest,
): HostAgentTaskDigest {
  if (boardDigest !== undefined) {
    const blockedKind =
      boardDigest.blockedKind ?? ((chat.pendingApprovals ?? 0) > 0 ? 'approval' : undefined)
    const managedMissionId = boardDigest.managedMissionId ?? chat.managedMissionId
    const ownerPlanChatId = boardDigest.ownerPlanChatId ?? chat.ownerPlanChatId
    return {
      ...boardDigest,
      deviceId: boardDigest.deviceId ?? device.deviceId,
      deviceHostname: boardDigest.deviceHostname ?? device.hostname,
      ...(blockedKind !== undefined ? { blockedKind } : {}),
      ...(managedMissionId !== undefined ? { managedMissionId } : {}),
      ...(ownerPlanChatId !== undefined ? { ownerPlanChatId } : {}),
    }
  }
  const title = chat.title?.trim() || `${chat.engine} 对话`
  const digest: HostAgentTaskDigest = {
    chatId: chat.chatId,
    deviceId: device.deviceId,
    deviceHostname: device.hostname,
    projectPath: chat.projectPath ?? chat.cwd,
    title,
    engine: chat.engine,
    turnState: device.status === 'online' ? chat.turnState : 'offline',
    updatedAt: chat.updatedAt,
  }
  if ((chat.pendingApprovals ?? 0) > 0) digest.blockedKind = 'approval'
  if (chat.orchestrator !== undefined) digest.orchestrator = chat.orchestrator
  if (chat.taskKind !== undefined) digest.taskKind = chat.taskKind
  if (chat.taskIntent !== undefined) digest.taskIntent = chat.taskIntent
  if (chat.recyclePolicy !== undefined) digest.recyclePolicy = chat.recyclePolicy
  if (chat.deliveryMode !== undefined) digest.deliveryMode = chat.deliveryMode
  if (chat.autoRecycleAt !== undefined) digest.autoRecycleAt = chat.autoRecycleAt
  if (chat.recycleStalled !== undefined) digest.recycleStalled = chat.recycleStalled
  if (chat.managedMissionId !== undefined) digest.managedMissionId = chat.managedMissionId
  if (chat.ownerPlanChatId !== undefined) digest.ownerPlanChatId = chat.ownerPlanChatId
  if (chat.missionProgress !== undefined) digest.missionProgress = chat.missionProgress
  if (chat.stallLevel !== undefined) digest.stallLevel = chat.stallLevel
  if (chat.stalledSince !== undefined) digest.stalledSince = chat.stalledSince
  if (chat.lastActivityAt !== undefined) digest.lastActivityAt = chat.lastActivityAt
  if (chat.runningSince !== undefined) digest.runningSince = chat.runningSince
  if (chat.activeToolSummary !== undefined) digest.activeToolSummary = chat.activeToolSummary
  if (chat.stallMutedTurnId !== undefined) digest.stallMutedTurnId = chat.stallMutedTurnId
  if (chat.runningSubagents !== undefined) digest.runningSubagents = chat.runningSubagents
  if (chat.runningBgTasks !== undefined) digest.runningBgTasks = chat.runningBgTasks
  return digest
}

function decorateEntry(params: {
  digest: HostAgentTaskDigest
  sourceByChatId: ReadonlyMap<string, { device: DeviceSummary; chat: ChatSummary }>
  confByChatId: ReadonlyMap<string, HostAgentTaskConfirmation>
  boundMission?: HostAgentTaskDigest
  defaultFace?: PlanMissionFace
  missionChildren?: MobileTaskEntry[]
}): MobileTaskEntry | null {
  const { digest, sourceByChatId, confByChatId, boundMission, defaultFace, missionChildren = [] } =
    params
  const source = sourceByChatId.get(digest.chatId)
  if (source === undefined) return null
  const directConf = confByChatId.get(digest.chatId)
  const boundConf = boundMission !== undefined ? confByChatId.get(boundMission.chatId) : undefined
  const conf =
    directConf?.state === 'pending'
      ? directConf
      : boundConf?.state === 'pending'
        ? boundConf
        : (directConf ?? boundConf)
  const hasPendingConf = conf?.state === 'pending'
  const status = taskPrimaryStatus(digest, hasPendingConf)
  const primaryLabel = primaryBadgeLabel(digest, status, conf)
  const confBadgeLabel = secondaryConfirmationBadgeOf(status, conf)
  const ciBadge = secondaryCiBadgeOf(digest)
  const prCiFailed = hasActivePrCiFailure(digest)
  const prClosedUnmerged = isTaskPrClosedUnmerged(digest)
  const recycleStalled = isTaskRecycleStalled(digest)
  const runningStalled = isTaskRunningStalled(digest)
  const awaitingReview = isAwaitingReviewTask(digest, hasPendingConf)
  const canQuickArchive =
    isTaskCompletedForArchive(digest, status) ||
    prClosedUnmerged ||
    recycleStalled ||
    awaitingReview

  return {
    device: source.device,
    chat: source.chat,
    digest,
    status,
    primaryLabel,
    ...(conf !== undefined ? { confirmation: conf } : {}),
    confBadgeLabel,
    ciBadge,
    prCiFailed,
    prClosedUnmerged,
    recycleStalled,
    runningStalled,
    awaitingReview,
    canQuickArchive,
    ...(boundMission !== undefined ? { boundMission } : {}),
    ...(defaultFace !== undefined ? { defaultFace } : {}),
    missionChildren,
  }
}

export function matchesMobileTaskFilter(
  entry: Pick<MobileTaskEntry, 'digest' | 'status' | 'confirmation'>,
  filter: MobileTaskFilter,
): boolean {
  if (filter === 'all') return true
  const hasPendingConf = entry.confirmation?.state === 'pending'
  if (filter === 'attention') return taskNeedsAttention(entry.digest, hasPendingConf)
  if (filter === 'running') return isTaskRunning(entry.digest)
  return isTaskCompletedForArchive(entry.digest, entry.status)
}

/**
 * 对齐桌面端 `HostControlPanel` 的移动端非归档任务分区引擎：
 * 1. 结合 `chatsByDevice` 与 `boardSubtasks` 构造富语义 `HostAgentTaskDigest`；
 * 2. 复用 `groupMissionTasks` 折叠 Mission 阶段子任务并合并 Plan↔Mission 复合条目；
 * 3. 复用 `compareTaskUrgency` 与 `partitionHostTasks` 输出 5 级注意力分组（仅返回非空组）；
 * 4. 提供「全部 / 待处理 / 运行中 / 已完成未归档」筛选计数与可一键归档的已合并任务集合。
 */
export function partitionMobileTasks(params: {
  devices: readonly DeviceSummary[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  boardSubtasks?: BotScopedSubtasks | undefined
  filter: MobileTaskFilter
}): MobileTaskPartitionResult {
  const { devices, chatsByDevice, boardSubtasks, filter } = params
  const devMap = new Map(devices.map(d => [d.deviceId, d]))
  const boardDigestByChatId = new Map<string, HostAgentTaskDigest>()
  for (const t of boardSubtasks?.tasks ?? []) {
    boardDigestByChatId.set(t.chatId, t)
  }
  const confByChatId = new Map<string, HostAgentTaskConfirmation>()
  for (const c of boardSubtasks?.confirmations ?? []) {
    if (c.state !== 'resolved') confByChatId.set(c.taskRef.chatId, c)
  }

  const sourceByChatId = new Map<string, { device: DeviceSummary; chat: ChatSummary }>()
  const rawDigests: HostAgentTaskDigest[] = []
  for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
    const device = devMap.get(deviceId)
    if (device === undefined) continue
    for (const chat of chats) {
      if (chat.archived) continue
      if (sourceByChatId.has(chat.chatId)) continue
      sourceByChatId.set(chat.chatId, { device, chat })
      rawDigests.push(buildDigestFromChat(device, chat, boardDigestByChatId.get(chat.chatId)))
    }
  }

  const grouped = groupMissionTasks(
    rawDigests,
    chatId => confByChatId.get(chatId)?.state === 'pending',
  )
  const hasPendingConfOf = (chatId: string): boolean => {
    const direct = confByChatId.get(chatId)
    const bound = grouped.boundMissionByPlanId.get(chatId)
    const boundConf = bound !== undefined ? confByChatId.get(bound.chatId) : undefined
    return direct?.state === 'pending' || boundConf?.state === 'pending'
  }

  const sortedTopDigests = [...grouped.topLevelTasks].sort((a, b) =>
    compareTaskUrgency(a, hasPendingConfOf(a.chatId), b, hasPendingConfOf(b.chatId)),
  )

  const entryByChatId = new Map<string, MobileTaskEntry>()
  const allItems: MobileTaskEntry[] = []
  for (const digest of sortedTopDigests) {
    const rollup = grouped.childrenByMissionId.get(digest.chatId)
    const childrenEntries: MobileTaskEntry[] = []
    if (rollup !== undefined) {
      const sortedChildren = [...rollup.children].sort((a, b) =>
        compareTaskUrgency(
          a,
          confByChatId.get(a.chatId)?.state === 'pending',
          b,
          confByChatId.get(b.chatId)?.state === 'pending',
        ),
      )
      for (const childDigest of sortedChildren) {
        const childEntry = decorateEntry({
          digest: childDigest,
          sourceByChatId,
          confByChatId,
        })
        if (childEntry !== null) childrenEntries.push(childEntry)
      }
    }
    const boundMission = grouped.boundMissionByPlanId.get(digest.chatId)
    const defaultFace = grouped.defaultFaceByPlanId.get(digest.chatId)
    const entry = decorateEntry({
      digest,
      sourceByChatId,
      confByChatId,
      ...(boundMission !== undefined ? { boundMission } : {}),
      ...(defaultFace !== undefined ? { defaultFace } : {}),
      missionChildren: childrenEntries,
    })
    if (entry !== null) {
      entryByChatId.set(digest.chatId, entry)
      allItems.push(entry)
    }
  }

  let attention = 0
  let running = 0
  let completed = 0
  const mergedDigests: HostAgentTaskDigest[] = []
  for (const entry of allItems) {
    const hasPendingConf = entry.confirmation?.state === 'pending'
    if (taskNeedsAttention(entry.digest, hasPendingConf)) attention += 1
    if (isTaskRunning(entry.digest)) running += 1
    if (isTaskCompletedForArchive(entry.digest, entry.status)) completed += 1
    if (isTaskMerged(entry.digest)) {
      mergedDigests.push(entry.boundMission ?? entry.digest)
    }
  }

  const filteredItems = allItems.filter(entry => matchesMobileTaskFilter(entry, filter))
  const filteredDigests = filteredItems.map(entry => entry.digest)
  const rawGroups = partitionHostTasks(filteredDigests, hasPendingConfOf)
  const groups: MobileTaskGroup[] = rawGroups.map(group => ({
    key: group.key,
    label: group.label,
    items: group.tasks
      .map(t => entryByChatId.get(t.chatId))
      .filter((item): item is MobileTaskEntry => item !== undefined),
  }))

  return {
    allItems,
    filteredItems,
    groups,
    counts: {
      all: allItems.length,
      attention,
      running,
      completed,
      merged: mergedDigests.length,
    },
    mergedDigests,
  }
}
