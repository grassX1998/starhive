import {
  DEFAULT_ENGINE,
  STARHIVE_BOT_ID,
  isStandaloneMissionOrchestrator,
  isTaskOwnedByBot,
  listActiveScenarioBotIdsFromBots,
  type BotDefinition,
  type BotKind,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
} from '@starhive/protocol'

import {
  classifyConfirmationQuickAction,
  type ConfirmationQuickAction,
} from '../components/hostAgent/HostAgentConfirmationActions'
import {
  countBadgeAttentionItems,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'

export interface HostAttentionExplicitItem {
  item: HostAgentTaskConfirmation
  action: Extract<ConfirmationQuickAction, { kind: 'explicit' }>
}

export interface HostAttentionPrefillItem {
  item: HostAgentTaskConfirmation
  action: Extract<ConfirmationQuickAction, { kind: 'plan_prefill_fallback' }>
}

export interface HostAttentionBatchClassification {
  explicit: HostAttentionExplicitItem[]
  prefill: HostAttentionPrefillItem[]
  blockedCount: number
}

/**
 * 严格复用 `classifyConfirmationQuickAction` 的 Fail-Closed 批量分类：
 * - `tainted === true`、不可推荐分类、`high/critical` 级别 `plan_approval` 一律归入 `blockedCount`，绝不暴露直发；
 * - 无显式 `recommendedAction` 的普通 `plan_approval` 仅归入 `prefill`，绝不盲发。
 */
export function classifyHostAttentionBatchAction(
  confirmations: readonly HostAgentTaskConfirmation[] | undefined,
): HostAttentionBatchClassification {
  const explicit: HostAttentionExplicitItem[] = []
  const prefill: HostAttentionPrefillItem[] = []
  let blockedCount = 0
  for (const item of confirmations ?? []) {
    if (item.state !== 'pending') continue
    const action = classifyConfirmationQuickAction(item)
    if (action.kind === 'explicit') {
      explicit.push({ item, action })
    } else if (action.kind === 'plan_prefill_fallback') {
      prefill.push({ item, action })
    } else {
      blockedCount += 1
    }
  }
  return { explicit, prefill, blockedCount }
}

export function countMobilePendingApprovals(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  unifiedAttention?: readonly UnifiedAttentionItem[],
): number {
  if (unifiedAttention !== undefined) {
    return countBadgeAttentionItems(unifiedAttention)
  }
  let total = 0
  for (const chats of Object.values(chatsByDevice)) {
    for (const c of chats) {
      if (!c.archived && (c.pendingApprovals ?? 0) > 0) total += 1
    }
  }
  return total
}

export function countMobileBotAttention(
  bots: readonly BotDefinition[],
  botSummaries: Readonly<Record<string, HostAgentSummary>>,
  offlineBotIds: ReadonlySet<string>,
): number {
  let total = 0
  for (const bot of bots) {
    if (bot.archived === true || offlineBotIds.has(bot.id)) continue
    const summary = botSummaries[bot.id]
    if (!summary) continue
    total += summary.pendingDecisionsCount + (summary.unconfirmedTasksCount ?? 0)
  }
  return total
}

export function blurFocusedInput(): boolean {
  const el = document.activeElement
  if (
    el instanceof HTMLInputElement ||
    el instanceof HTMLTextAreaElement ||
    el instanceof HTMLSelectElement ||
    (el instanceof HTMLElement && el.isContentEditable)
  ) {
    el.blur()
    return true
  }
  return false
}

export interface MobileBotTaskStats {
  total: number
  activeCount: number
  runningCount: number
  pendingApprovalCount: number
}

/**
 * 移动端 Bot 任务归属判定：
 * - 复用 `@starhive/protocol` 的 `isTaskOwnedByBot` 与活跃 Scenario Bot 集合；
 * - 由于移动端底栏已移除独立「任务」Tab，无主手动任务与独立 Mission 兜底归属 `bot:starhive`（`kind === 'starhive'`）。
 */
export function isMobileChatOwnedByBot(
  chat: Pick<ChatSummary, 'orchestrator'>,
  botId: string,
  botKind: BotKind,
  activeScenarioBotIds: ReadonlySet<string>,
): boolean {
  const isStarhive = botKind === 'starhive' || botId === STARHIVE_BOT_ID
  if (isStarhive && isStandaloneMissionOrchestrator(chat.orchestrator)) {
    return true
  }
  return isTaskOwnedByBot(chat.orchestrator, {
    botId,
    botKind,
    listActiveScenarioBotIds: () => activeScenarioBotIds,
  })
}

function normalizeBoardTurnState(raw: string): ChatSummary['turnState'] {
  if (raw === 'idle' || raw === 'running' || raw === 'interrupted' || raw === 'unknown') {
    return raw
  }
  return 'idle'
}

function buildFallbackChatSummaryFromBoardDigest(digest: HostAgentTaskDigest): ChatSummary {
  const summary: ChatSummary = {
    chatId: digest.chatId,
    engine: digest.engine,
    cwd: digest.projectPath,
    projectPath: digest.projectPath,
    mode: 'default',
    kind: 'task',
    turnState: normalizeBoardTurnState(digest.turnState),
    pendingApprovals: digest.blockedKind !== undefined ? 1 : 0,
    lastSeq: 0,
    title: digest.title,
    createdAt: digest.updatedAt,
    updatedAt: digest.updatedAt,
  }
  if (digest.orchestrator !== undefined) summary.orchestrator = digest.orchestrator
  if (digest.taskKind !== undefined) summary.taskKind = digest.taskKind
  if (digest.taskIntent !== undefined) summary.taskIntent = digest.taskIntent
  if (digest.recyclePolicy !== undefined) summary.recyclePolicy = digest.recyclePolicy
  if (digest.deliveryMode !== undefined) summary.deliveryMode = digest.deliveryMode
  if (digest.autoRecycleAt !== undefined) summary.autoRecycleAt = digest.autoRecycleAt
  if (digest.recycleStalled !== undefined) summary.recycleStalled = digest.recycleStalled
  if (digest.managedMissionId !== undefined) summary.managedMissionId = digest.managedMissionId
  if (digest.missionProgress !== undefined) summary.missionProgress = digest.missionProgress
  if (digest.stallLevel !== undefined) summary.stallLevel = digest.stallLevel
  if (digest.stalledSince !== undefined) summary.stalledSince = digest.stalledSince
  if (digest.runningSubagents !== undefined) summary.runningSubagents = digest.runningSubagents
  if (digest.runningBgTasks !== undefined) summary.runningBgTasks = digest.runningBgTasks
  return summary
}

/**
 * 将 Bot 实时状态板 `session.board?.activeTasks` 合入移动端 `chatsByDevice`：
 * - 已有同 `chatId` 但缺 `orchestrator`（如远端 Broker 尚未升级重启）时补齐 `orchestrator`；
 * - 尚未出现在 `chatsByDevice` 的归属活跃任务构造轻量 `ChatSummary` 合入目标设备（缺省 `deviceId` 回落 `bot.hostDeviceId`），
 *   确保移动端「任务」Tab 与桌面端状态板口径一致。
 */
export function mergeBotBoardTasksIntoMobileChats(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  boardTasks: readonly HostAgentTaskDigest[] | undefined,
  bot: Pick<BotDefinition, 'id' | 'kind' | 'hostDeviceId'> | undefined,
  allBots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): Record<string, readonly ChatSummary[]> {
  if (bot === undefined || boardTasks === undefined || boardTasks.length === 0) {
    return chatsByDevice
  }
  const activeScenarioBotIds = listActiveScenarioBotIdsFromBots(allBots)
  const ownedTasks = boardTasks.filter(task =>
    isMobileChatOwnedByBot({ orchestrator: task.orchestrator }, bot.id, bot.kind, activeScenarioBotIds),
  )
  if (ownedTasks.length === 0) return chatsByDevice

  const merged: Record<string, ChatSummary[]> = {}
  const existingByChatId = new Map<string, { deviceId: string; index: number }>()
  for (const [deviceId, list] of Object.entries(chatsByDevice)) {
    const copy = [...list]
    merged[deviceId] = copy
    for (let i = 0; i < copy.length; i += 1) {
      const item = copy[i]!
      if (!existingByChatId.has(item.chatId)) {
        existingByChatId.set(item.chatId, { deviceId, index: i })
      }
    }
  }

  let changed = false
  for (const digest of ownedTasks) {
    const hit = existingByChatId.get(digest.chatId)
    if (hit !== undefined) {
      const list = merged[hit.deviceId]!
      const existing = list[hit.index]!
      if (existing.orchestrator === undefined && digest.orchestrator !== undefined) {
        list[hit.index] = { ...existing, orchestrator: digest.orchestrator }
        changed = true
      }
      continue
    }
    const targetDeviceId = digest.deviceId ?? bot.hostDeviceId
    if (!targetDeviceId) continue
    const list = merged[targetDeviceId] ?? []
    merged[targetDeviceId] = list
    existingByChatId.set(digest.chatId, { deviceId: targetDeviceId, index: list.length })
    list.push(buildFallbackChatSummaryFromBoardDigest(digest))
    changed = true
  }

  return changed ? merged : chatsByDevice
}

/** 按指定 Bot 过滤移动端各设备未归档任务列表。 */
export function filterMobileChatsForBot(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  bot: Pick<BotDefinition, 'id' | 'kind'> | undefined,
  allBots: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): Record<string, readonly ChatSummary[]> {
  if (bot === undefined) return {}
  const activeScenarioBotIds = listActiveScenarioBotIdsFromBots(allBots)
  const filtered: Record<string, ChatSummary[]> = {}
  for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
    const matched = chats.filter(
      chat => !chat.archived && isMobileChatOwnedByBot(chat, bot.id, bot.kind, activeScenarioBotIds),
    )
    if (matched.length > 0) {
      filtered[deviceId] = matched
    }
  }
  return filtered
}

/** 汇总移动端归属某 Bot 的任务统计（用于「任务」Tab 角标与 Bot 列表卡片联动）。 */
export function summarizeMobileBotTasks(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
): MobileBotTaskStats {
  let total = 0
  let activeCount = 0
  let runningCount = 0
  let pendingApprovalCount = 0
  for (const chats of Object.values(chatsByDevice)) {
    for (const chat of chats) {
      if (chat.archived) continue
      total += 1
      const hasPending = (chat.pendingApprovals ?? 0) > 0
      const isRunning = chat.turnState === 'running'
      if (hasPending) pendingApprovalCount += 1
      if (isRunning) runningCount += 1
      if (hasPending || isRunning) activeCount += 1
    }
  }
  return { total, activeCount, runningCount, pendingApprovalCount }
}

export function resolveMobileTaskRoute(params: {
  chatsByDevice: Record<string, readonly ChatSummary[]>
  devices: readonly DeviceSummary[]
  chatId: string
  projectPath?: string
  deviceId?: string
}): { deviceId: string; chat: ChatSummary } | null {
  const { chatsByDevice, devices, chatId, projectPath, deviceId } = params
  const entries = Object.entries(chatsByDevice)
  const hit =
    (deviceId !== undefined
      ? entries.find(([d]) => d === deviceId)?.[1].find(c => c.chatId === chatId)
      : undefined) ?? entries.flatMap(([, list]) => list).find(c => c.chatId === chatId)
  if (hit !== undefined) {
    const ownerDev = entries.find(([, list]) => list.includes(hit))?.[0] ?? deviceId ?? ''
    return { deviceId: ownerDev, chat: hit }
  }
  const fallbackDeviceId = deviceId ?? devices[0]?.deviceId
  if (fallbackDeviceId === undefined) return null
  const home = devices.find(d => d.deviceId === fallbackDeviceId)?.home ?? '~'
  const nowIso = new Date().toISOString()
  return {
    deviceId: fallbackDeviceId,
    chat: {
      chatId,
      engine: DEFAULT_ENGINE,
      cwd: projectPath ?? home,
      mode: 'default',
      kind: 'task',
      turnState: 'running',
      pendingApprovals: 0,
      lastSeq: 0,
      title: '调研 Task',
      createdAt: nowIso,
      updatedAt: nowIso,
    },
  }
}
