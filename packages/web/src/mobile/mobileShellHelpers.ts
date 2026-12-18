import {
  DEFAULT_ENGINE,
  type BotDefinition,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
} from '@starhive/protocol'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'

export function countMobilePendingApprovals(
  chatsByDevice: Record<string, readonly ChatSummary[]>,
  unifiedAttention?: readonly UnifiedAttentionItem[],
): number {
  let total = 0
  for (const chats of Object.values(chatsByDevice)) {
    for (const c of chats) {
      if (!c.archived) total += c.pendingApprovals ?? 0
    }
  }
  for (const entry of unifiedAttention ?? []) {
    if (entry.kind === 'host_attention') {
      total += entry.attention.pendingDecisionsCount + entry.attention.unconfirmedTasksCount
    } else if (entry.kind === 'join_request') {
      total += 1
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
    if (bot.archived === true || bot.kind === 'host' || offlineBotIds.has(bot.id)) continue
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
