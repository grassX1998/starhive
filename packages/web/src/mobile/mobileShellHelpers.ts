import {
  DEFAULT_ENGINE,
  type BotDefinition,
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
