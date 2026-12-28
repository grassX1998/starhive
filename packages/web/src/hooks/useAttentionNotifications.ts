import { useCallback, useEffect, useMemo, useRef } from 'react'

import {
  isAutoFixingCi,
  isBadgeAttentionItem,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'
import { KIND_LABEL } from '../copy'
import {
  getClientBridge,
  type DesktopAttentionNotificationPayload,
  type DesktopNotificationTarget,
} from '../lib/clientBridge'

const BASE_TITLE = 'Starhive'
export const ATTENTION_NOTIFICATION_COALESCE_MS = 3_000

export type AttentionNotificationCategory =
  | 'decision'
  | 'mission_attention'
  | 'chat:ci_failed'
  | 'join_request'
  | 'plan_approval'

export function notificationCategoryOf(
  entry: UnifiedAttentionItem,
): AttentionNotificationCategory | null {
  if (entry.kind === 'chat') {
    if (entry.item.attentionKind === 'waiting') return 'decision'
    if (entry.item.attentionKind === 'mission_attention') return 'mission_attention'
    if (entry.item.attentionKind === 'ci_failed' && !isAutoFixingCi(entry.item.chat)) {
      return 'chat:ci_failed'
    }
    return null
  }
  if (entry.kind === 'host_attention') {
    return entry.attention.pendingDecisionsCount > 0 ? 'decision' : null
  }
  if (entry.kind === 'join_request') return 'join_request'
  if (entry.severity === 'high' || entry.severity === 'critical') {
    return 'plan_approval'
  }
  return null
}

const CATEGORY_MERGED_LABEL: Record<AttentionNotificationCategory, string> = {
  decision: '待审批',
  mission_attention: 'Mission 待决策/异常',
  'chat:ci_failed': 'CI 失败',
  join_request: '新设备入域申请',
  plan_approval: '高危方案待审',
}

export function mergeCategoryNotifications(
  category: AttentionNotificationCategory,
  payloads: readonly DesktopAttentionNotificationPayload[],
): DesktopAttentionNotificationPayload {
  const first = payloads[0]!
  if (payloads.length === 1) return first
  return {
    id: `${category}:batch:${payloads.length}:${first.id}`,
    title: `${CATEGORY_MERGED_LABEL[category]}（新增 ${payloads.length} 项）`,
    body: `${first.title} 等 ${payloads.length} 项待处理`,
    ...(first.target !== undefined ? { target: first.target } : {}),
  }
}

export function formatAttentionDocumentTitle(count: number): string {
  return count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE
}

/** 仅针对 waiting / mission_attention / 非自动修复中的 ci_failed / 高危 plan_approval / 入域审批生成桌面原生通知负载。 */
export function buildAttentionNotification(
  entry: UnifiedAttentionItem,
): DesktopAttentionNotificationPayload | null {
  if (entry.kind === 'chat') {
    const { item } = entry
    if (item.attentionKind === 'ci_failed' && isAutoFixingCi(item.chat)) return null
    if (
      item.attentionKind !== 'waiting' &&
      item.attentionKind !== 'mission_attention' &&
      item.attentionKind !== 'ci_failed'
    ) {
      return null
    }
    const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
    const targetChatId =
      item.attentionKind === 'mission_attention' && item.boundMission !== undefined
        ? item.boundMission.chatId
        : item.chat.chatId
    return {
      id: entry.id,
      title:
        item.attentionKind === 'waiting'
          ? `待审批 · ${title}`
          : item.attentionKind === 'mission_attention'
            ? `Mission 待决策/异常 · ${title}`
            : `CI 失败 · ${title}`,
      body: `${item.projectName}${item.chat.worktree ? ` (${item.chat.worktree.branch})` : ''}`,
      target: { kind: 'chat', projectKey: item.projectKey, chatId: targetChatId },
    }
  }
  if (entry.kind === 'host_attention') {
    const { attention } = entry
    if (attention.pendingDecisionsCount <= 0) return null
    return {
      id: entry.id,
      title: `待确认 · ${attention.label}`,
      body: `${attention.pendingDecisionsCount} 项待拍板`,
      target:
        attention.sourceKind === 'bot'
          ? { kind: 'bot', botId: attention.targetId }
          : {
              kind: 'host',
              deviceId: attention.targetId,
              ...(attention.projectKey !== undefined ? { projectKey: attention.projectKey } : {}),
            },
    }
  }
  if (entry.kind === 'join_request') {
    const { request } = entry
    return {
      id: entry.id,
      title: `新设备入域申请 · ${request.hostname}`,
      body: `请核对 SAS 验证码 ${request.sasCode}（${request.os}/${request.arch}）`,
      target: { kind: 'workspace-settings' },
    }
  }
  if (entry.severity !== 'high' && entry.severity !== 'critical') {
    return null
  }
  const { item } = entry
  const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
  const category = item.chat.findingMeta?.category
  return {
    id: entry.id,
    title: `高危方案待审 · ${title}`,
    body: `${item.projectName}${category !== undefined ? ` · ${category}` : ''}（请点进 Plan Task 详情审阅）`,
    target: { kind: 'chat', projectKey: item.projectKey, chatId: item.chat.chatId },
  }
}

/**
 * 按 `lastVisitedId` 定位下一条待处理项：
 * - 若上次访问的条目仍在列表内，顺延到其后一项（尽量跳过当前已激活项）；
 * - 若首次触发或上次访问项已解决，优先跳转当前未激活的最高优条目，避免解决榜首后跳项。
 */
export function pickNextAttentionItem(
  items: readonly UnifiedAttentionItem[],
  lastVisitedId: string | null,
  activeId?: string | null,
): UnifiedAttentionItem | undefined {
  if (items.length === 0) return undefined
  if (items.length === 1) return items[0]
  if (lastVisitedId !== null) {
    const lastIdx = items.findIndex(item => item.id === lastVisitedId)
    if (lastIdx >= 0) {
      for (let offset = 1; offset <= items.length; offset += 1) {
        const candidate = items[(lastIdx + offset) % items.length]!
        if (activeId == null || candidate.id !== activeId) return candidate
      }
      return items[(lastIdx + 1) % items.length]
    }
  }
  if (activeId != null) {
    const firstInactive = items.find(item => item.id !== activeId)
    if (firstInactive !== undefined) return firstInactive
  }
  return items[0]
}

export interface UseAttentionNotificationsOptions {
  items: readonly UnifiedAttentionItem[]
  /** 当前已激活的注意力条目 ID（如正在查看的对话或 Bot），Alt+A 优先跳过该项。 */
  activeAttentionId?: string | null
  onOpenProjectChat: (projectKey: string, chatId: string) => void
  onOpenProject: (projectKey: string) => void
  onOpenDevice?: (deviceId: string) => void
  onOpenBot?: (botId: string) => void
  onOpenWorkspaceSettings: () => void
  onToast: (message: string) => void
  /** 同类通知合并窗口（毫秒，默认 3000ms）。 */
  coalesceWindowMs?: number
}

/**
 * 同步 Web `document.title` 未读角标、Electron Dock/Tray 角标与原生通知，
 * 并提供「跳转下一待处理（Alt+A）」、3 秒同类通知合并与通知点击直达导航。
 */
export function useAttentionNotifications(options: UseAttentionNotificationsOptions): {
  jumpToNextAttention: () => void
} {
  const {
    items,
    activeAttentionId = null,
    onOpenProjectChat,
    onOpenProject,
    onOpenDevice,
    onOpenBot,
    onOpenWorkspaceSettings,
    onToast,
    coalesceWindowMs = ATTENTION_NOTIFICATION_COALESCE_MS,
  } = options

  const bridge = useMemo(() => getClientBridge(), [])
  const notifiedIdsRef = useRef<Set<string>>(new Set())
  const seededRef = useRef(false)
  const lastVisitedIdRef = useRef<string | null>(null)
  const pendingBucketsRef = useRef<
    Map<AttentionNotificationCategory, DesktopAttentionNotificationPayload[]>
  >(new Map())
  const bucketTimersRef = useRef<Map<AttentionNotificationCategory, number>>(new Map())

  const navigateTarget = useCallback(
    (target: DesktopNotificationTarget | undefined): void => {
      if (target === undefined) return
      if (target.kind === 'chat') {
        onOpenProjectChat(target.projectKey, target.chatId)
      } else if (target.kind === 'bot') {
        onOpenBot?.(target.botId)
      } else if (target.kind === 'host') {
        if (target.projectKey !== undefined) onOpenProject(target.projectKey)
        else onOpenDevice?.(target.deviceId)
      } else if (target.kind === 'workspace-settings') {
        onOpenWorkspaceSettings()
      }
    },
    [onOpenBot, onOpenDevice, onOpenProject, onOpenProjectChat, onOpenWorkspaceSettings],
  )

  const navigateItem = useCallback(
    (entry: UnifiedAttentionItem): void => {
      if (entry.kind === 'chat') {
        const targetChatId =
          entry.item.attentionKind === 'mission_attention' && entry.item.boundMission !== undefined
            ? entry.item.boundMission.chatId
            : entry.item.chat.chatId
        onOpenProjectChat(entry.item.projectKey, targetChatId)
      } else if (entry.kind === 'host_attention') {
        if (entry.attention.sourceKind === 'bot') onOpenBot?.(entry.attention.targetId)
        else if (entry.attention.projectKey !== undefined) onOpenProject(entry.attention.projectKey)
        else onOpenDevice?.(entry.attention.targetId)
      } else if (entry.kind === 'join_request') {
        onOpenWorkspaceSettings()
      } else {
        onOpenProjectChat(entry.item.projectKey, entry.item.chat.chatId)
      }
    },
    [onOpenBot, onOpenDevice, onOpenProject, onOpenProjectChat, onOpenWorkspaceSettings],
  )

  // 同步 Web document.title 与桌面端 Dock/Tray 角标（低危巡检提案、fixing_ci 与无待拍板提醒不计入角标）
  const badgeItems = useMemo(() => items.filter(isBadgeAttentionItem), [items])
  const badgeCount = badgeItems.length
  useEffect(() => {
    if (typeof document !== 'undefined') {
      document.title = formatAttentionDocumentTitle(badgeCount)
    }
    bridge.setAttentionBadge(badgeCount)
  }, [bridge, badgeCount])

  useEffect(
    () => () => {
      if (typeof document !== 'undefined') document.title = BASE_TITLE
      bridge.setAttentionBadge(0)
      for (const timer of bucketTimersRef.current.values()) window.clearTimeout(timer)
      bucketTimersRef.current.clear()
      pendingBucketsRef.current.clear()
    },
    [bridge],
  )

  // 仅对新增的高优先级待处理项触发 Electron 桌面通知（首次装载静默建基线，3s 内同类事件合并为单条）
  useEffect(() => {
    const currentIds = new Set(items.map(item => item.id))
    if (!seededRef.current) {
      for (const id of currentIds) notifiedIdsRef.current.add(id)
      seededRef.current = true
      return
    }
    for (const entry of items) {
      if (notifiedIdsRef.current.has(entry.id)) continue
      notifiedIdsRef.current.add(entry.id)
      const category = notificationCategoryOf(entry)
      const payload = buildAttentionNotification(entry)
      if (category === null || payload === null) continue
      const bucket = pendingBucketsRef.current.get(category) ?? []
      bucket.push(payload)
      pendingBucketsRef.current.set(category, bucket)
      if (!bucketTimersRef.current.has(category)) {
        const timer = window.setTimeout(() => {
          bucketTimersRef.current.delete(category)
          const batch = pendingBucketsRef.current.get(category)
          pendingBucketsRef.current.delete(category)
          if (batch !== undefined && batch.length > 0) {
            const merged = mergeCategoryNotifications(category, batch)
            bridge.notifyAttention(merged)
          }
        }, coalesceWindowMs)
        bucketTimersRef.current.set(category, timer)
      }
    }
    for (const oldId of notifiedIdsRef.current) {
      if (!currentIds.has(oldId)) notifiedIdsRef.current.delete(oldId)
    }
  }, [bridge, coalesceWindowMs, items])

  useEffect(() => bridge.onNotificationClick(navigateTarget), [bridge, navigateTarget])

  const jumpToNextAttention = useCallback((): void => {
    if (badgeItems.length === 0) {
      lastVisitedIdRef.current = null
      onToast(
        items.length > 0
          ? '当前没有阻塞待处理事项（可在收件箱底部查看静默项）'
          : '当前没有待处理事项',
      )
      return
    }
    const target = pickNextAttentionItem(badgeItems, lastVisitedIdRef.current, activeAttentionId)
    if (target !== undefined) {
      lastVisitedIdRef.current = target.id
      navigateItem(target)
    }
  }, [activeAttentionId, badgeItems, items.length, navigateItem, onToast])

  return { jumpToNextAttention }
}
