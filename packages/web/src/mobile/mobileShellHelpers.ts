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
