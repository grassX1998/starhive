import type { ChatSummary, DeviceSummary, TaskFindingSeverity } from '@starhive/protocol'

import { isStallWarning } from '../components/chat/stallFormat'
import {
  isAutoFixingCi,
  isBadgeAttentionItem,
  type InboxHostAttentionItem,
  type InboxJoinRequestItem,
  type TaskAttentionKind,
  type TaskQueueItem,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'

export type MobileUrgentFilter = 'all' | 'approvals' | 'alerts'
export type MobileUrgentCategory = 'approvals' | 'alerts'

interface MobileUrgentBase {
  id: string
  priority: number
  updatedAtMs: number
  isBlocking: boolean
  category: MobileUrgentCategory
}

export type MobileUrgentInboxItem =
  | (MobileUrgentBase & {
      kind: 'chat'
      item: TaskQueueItem
      attentionKind: TaskAttentionKind | undefined
      autoFixingCi: boolean
    })
  | (MobileUrgentBase & {
      kind: 'host_attention'
      attention: InboxHostAttentionItem
    })
  | (MobileUrgentBase & {
      kind: 'join_request'
      request: InboxJoinRequestItem
    })
  | (MobileUrgentBase & {
      kind: 'plan_approval'
      item: TaskQueueItem
      severity: TaskFindingSeverity
    })
  | (MobileUrgentBase & {
      kind: 'orphan_approval'
      device: DeviceSummary
      chat: ChatSummary
    })
  | (MobileUrgentBase & {
      kind: 'stalled_task'
      device: DeviceSummary
      chat: ChatSummary
    })

export interface MobileUrgentInboxSummary {
  items: MobileUrgentInboxItem[]
  blockingItems: MobileUrgentInboxItem[]
  softItems: MobileUrgentInboxItem[]
  badgeCount: number
  softCount: number
  approvalsCount: number
  alertsCount: number
  blockingApprovalsCount: number
  blockingAlertsCount: number
}

function parseIsoMs(iso: string | undefined): number {
  if (!iso) return 0
  const parsed = Date.parse(iso)
  return Number.isFinite(parsed) ? parsed : 0
}

function fallbackDeviceFor(deviceId: string): DeviceSummary {
  return {
    deviceId,
    hostname: deviceId,
    status: 'offline',
    os: 'linux',
    arch: 'unknown',
    version: '',
    home: '~',
    lastSeenAt: '',
  }
}

/**
 * 聚合移动端全局急件收件箱（5 类急件，严格按 `deviceId\0chatId` 去重）：
 * 1. `unifiedAttention` 中 `kind === 'chat'`（waiting / mission_attention / subtask_attention / ci_failed / pr_closed_unmerged / recycle_stalled）；
 * 2. `host_attention`（Bot/Host 待拍板与待确认汇总）；
 * 3. `join_request`（新设备入域 SAS 审批）；
 * 4. `plan_approval`（巡检/发现型 Plan Task 方案待审）；
 * 5. 兜底补漏：扫描 `chatsByDevice` 未被 `unifiedAttention` 覆盖的孤儿待审批对话与 `isStallWarning` 疑似卡死任务。
 *
 * 红点计数严格沿用 `countBadgeAttentionItems` 4A 降噪口径（外加未被 `unifiedAttention` 覆盖的孤儿待审批），
 * 低危 `plan_approval`、`fixing_ci`、无待拍板的 `host_attention` 与疑似卡死仅归入 `softCount` 柔和提示。
 */
export function buildMobileUrgentInbox(params: {
  devices: readonly DeviceSummary[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  unifiedAttention?: readonly UnifiedAttentionItem[]
  dismissedIds?: ReadonlySet<string>
}): MobileUrgentInboxSummary {
  const { devices, chatsByDevice, unifiedAttention, dismissedIds } = params
  const devMap = new Map(devices.map(d => [d.deviceId, d]))
  const seenChatCoords = new Set<string>()
  const items: MobileUrgentInboxItem[] = []

  for (const entry of unifiedAttention ?? []) {
    if (dismissedIds?.has(entry.id)) continue
    const isBlocking = isBadgeAttentionItem(entry)

    if (entry.kind === 'chat') {
      const coord = `${entry.item.device.deviceId}\u0000${entry.item.chat.chatId}`
      if (seenChatCoords.has(coord)) continue
      seenChatCoords.add(coord)
      if (entry.item.boundMission !== undefined) {
        seenChatCoords.add(`${entry.item.device.deviceId}\u0000${entry.item.boundMission.chatId}`)
      }
      const attentionKind = entry.item.attentionKind
      const autoFixingCi = attentionKind === 'ci_failed' && isAutoFixingCi(entry.item.chat)
      items.push({
        kind: 'chat',
        id: entry.id,
        priority: entry.priority,
        updatedAtMs: entry.updatedAtMs,
        isBlocking,
        category: attentionKind === 'waiting' ? 'approvals' : 'alerts',
        item: entry.item,
        attentionKind,
        autoFixingCi,
      })
      continue
    }

    if (entry.kind === 'host_attention') {
      items.push({
        kind: 'host_attention',
        id: entry.id,
        priority: entry.priority,
        updatedAtMs: entry.updatedAtMs,
        isBlocking,
        category: 'approvals',
        attention: entry.attention,
      })
      continue
    }

    if (entry.kind === 'join_request') {
      items.push({
        kind: 'join_request',
        id: entry.id,
        priority: entry.priority,
        updatedAtMs: entry.updatedAtMs,
        isBlocking,
        category: 'approvals',
        request: entry.request,
      })
      continue
    }

    if (entry.kind === 'plan_approval') {
      const coord = `${entry.item.device.deviceId}\u0000${entry.item.chat.chatId}`
      if (seenChatCoords.has(coord)) continue
      seenChatCoords.add(coord)
      items.push({
        kind: 'plan_approval',
        id: entry.id,
        priority: entry.priority,
        updatedAtMs: entry.updatedAtMs,
        isBlocking,
        category: 'alerts',
        item: entry.item,
        severity: entry.severity,
      })
    }
  }

  for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
    const device = devMap.get(deviceId) ?? fallbackDeviceFor(deviceId)
    for (const chat of chats) {
      if (chat.archived) continue
      const coord = `${deviceId}\u0000${chat.chatId}`
      if (seenChatCoords.has(coord)) continue

      if ((chat.pendingApprovals ?? 0) > 0) {
        const id = `orphan_approval:${deviceId}\u0000${chat.chatId}`
        if (dismissedIds?.has(id)) continue
        seenChatCoords.add(coord)
        items.push({
          kind: 'orphan_approval',
          id,
          priority: 0,
          updatedAtMs: parseIsoMs(chat.updatedAt),
          isBlocking: true,
          category: 'approvals',
          device,
          chat,
        })
        continue
      }

      if (isStallWarning(chat)) {
        const id = `stalled_task:${deviceId}\u0000${chat.chatId}`
        if (dismissedIds?.has(id)) continue
        seenChatCoords.add(coord)
        items.push({
          kind: 'stalled_task',
          id,
          priority: 5,
          updatedAtMs: parseIsoMs(chat.updatedAt),
          isBlocking: false,
          category: 'alerts',
          device,
          chat,
        })
      }
    }
  }

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority
    if (b.updatedAtMs !== a.updatedAtMs) return b.updatedAtMs - a.updatedAtMs
    return a.id.localeCompare(b.id)
  })

  const blockingItems: MobileUrgentInboxItem[] = []
  const softItems: MobileUrgentInboxItem[] = []
  let approvalsCount = 0
  let alertsCount = 0
  let blockingApprovalsCount = 0
  let blockingAlertsCount = 0
  for (const item of items) {
    if (item.isBlocking) {
      blockingItems.push(item)
      if (item.category === 'approvals') blockingApprovalsCount += 1
      else blockingAlertsCount += 1
    } else {
      softItems.push(item)
    }
    if (item.category === 'approvals') approvalsCount += 1
    else alertsCount += 1
  }

  return {
    items,
    blockingItems,
    softItems,
    badgeCount: blockingItems.length,
    softCount: softItems.length,
    approvalsCount,
    alertsCount,
    blockingApprovalsCount,
    blockingAlertsCount,
  }
}

export function filterMobileUrgentInboxItems(
  items: readonly MobileUrgentInboxItem[],
  filter: MobileUrgentFilter,
): MobileUrgentInboxItem[] {
  if (filter === 'all') return [...items]
  return items.filter(item => item.category === filter)
}

export function urgentAlertBadgeLabel(
  kind: TaskAttentionKind | undefined,
  autoFixingCi: boolean,
): string {
  if (kind === 'ci_failed') return autoFixingCi ? 'CI 自动修复中' : 'CI 失败'
  if (kind === 'mission_attention') return 'Mission 待介入'
  if (kind === 'subtask_attention') return '子任务待处理'
  if (kind === 'pr_closed_unmerged') return 'PR 已关闭未合入'
  if (kind === 'recycle_stalled') return '回收受阻'
  return '待处理'
}
