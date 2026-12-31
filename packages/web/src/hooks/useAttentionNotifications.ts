import type { HostAgentSummary, HostAgentTaskConfirmation } from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef } from 'react'

import {
  isBadgeAttentionItem,
  resolveAttentionChatTarget,
  type InboxChatApprovalPreview,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'
import {
  getClientBridge,
  type DesktopAttentionNotificationPayload,
  type DesktopNotificationTarget,
} from '../lib/clientBridge'
import {
  ATTENTION_NOTIFICATION_COALESCE_MS,
  BASE_TITLE,
  buildAttentionNotification,
  buildBotReplyNotification,
  collectHighPriorityTaskConfirmationNotifications,
  DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY,
  formatAttentionDocumentTitle,
  mergeCategoryNotifications,
  notificationCategoryOf,
  pickNextAttentionItem,
  readPersistedNotifiedConfirmKeys,
  writePersistedNotifiedConfirmKeys,
  type AttentionNotificationCategory,
} from './attentionNotificationHelpers'

export {
  ATTENTION_NOTIFICATION_COALESCE_MS,
  botReplyNotificationId,
  buildAttentionNotification,
  buildBotReplyNotification,
  buildTaskConfirmationNotification,
  collectHighPriorityTaskConfirmationNotifications,
  DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY,
  formatAttentionDocumentTitle,
  mergeCategoryNotifications,
  notificationCategoryOf,
  pickNextAttentionItem,
  taskConfirmationNotificationId,
  type AttentionNotificationCategory,
} from './attentionNotificationHelpers'

export interface BotNotificationFocus {
  reportSeq?: number
  confirmationId?: string
  chatId?: string
}

export interface UseAttentionNotificationsOptions {
  items: readonly UnifiedAttentionItem[]
  /** 可选：待审批/待回答摘要映射（用于通知标题区分「待回答」与「待审批」）。 */
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  /** 各 Bot 当前摘要（用于监听跨 Bot `turn_end` 新回复提醒）。 */
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  /** 当前正在前台查看的 Bot ID（观看该 Bot 时抑制同 Bot 回复提醒，跨 Bot 时正常提醒）。 */
  activeBotId?: string | null
  /** 各 Bot 当前待确认任务明细（由 `bot.event` (`state_board`) 与 `bot.listSummaries`/`bot.get` 汇总）。 */
  taskConfirmationsByBotId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  /** Bot 展示名称映射（用于通知标题）。 */
  botLabelsById?: Readonly<Record<string, string>>
  /** 离线 Bot 集合（离线时不产生新待确认通知）。 */
  offlineBotIds?: ReadonlySet<string>
  /** 待确认基线是否已完成首次加载（默认 true；false 时暂不建仓也不弹窗）。 */
  confirmationsReady?: boolean
  /** 是否注册原生通知点击监听（移动端由 MobileShell 单一路由，传 false 避免双监听冲突）。默认 true。 */
  handleNotificationClicks?: boolean
  /** 持久化已通知待确认键的 localStorage 键名。 */
  persistStorageKey?: string
  /** 当前已激活的注意力条目 ID（如正在查看的对话或 Bot），Alt+A 优先跳过该项。 */
  activeAttentionId?: string | null
  onOpenProjectChat: (projectKey: string, chatId: string) => void
  onOpenProject: (projectKey: string) => void
  onOpenDevice?: (deviceId: string) => void
  onOpenBot?: (botId: string, focus?: BotNotificationFocus) => void
  onOpenWorkspaceSettings: () => void
  onToast: (message: string) => void
  /** 同类通知合并窗口（毫秒，默认 3000ms）。 */
  coalesceWindowMs?: number
}

/**
 * 同步 Web `document.title` 未读角标、Electron Dock/Tray 角标与原生通知（含高优待确认事项），
 * 并提供「跳转下一待处理（Alt+A）」、3 秒同类通知合并、跨端消解自动撤回与通知点击直达导航。
 */
export function useAttentionNotifications(options: UseAttentionNotificationsOptions): {
  jumpToNextAttention: () => void
} {
  const {
    items,
    chatApprovalPreviews,
    botSummaries,
    activeBotId = null,
    taskConfirmationsByBotId,
    botLabelsById,
    offlineBotIds,
    confirmationsReady = true,
    handleNotificationClicks = true,
    persistStorageKey = DEFAULT_NOTIFIED_CONFIRM_STORAGE_KEY,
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
  const notifiedConfirmKeysRef = useRef<Set<string> | null>(null)
  if (notifiedConfirmKeysRef.current === null) {
    notifiedConfirmKeysRef.current = readPersistedNotifiedConfirmKeys(persistStorageKey)
  }
  const confirmSeededRef = useRef(false)
  const lastReplySeqByBotRef = useRef<Map<string, number>>(new Map())
  const replySeededRef = useRef(false)
  const lastVisitedIdRef = useRef<string | null>(null)
  const pendingBucketsRef = useRef<
    Map<AttentionNotificationCategory, DesktopAttentionNotificationPayload[]>
  >(new Map())
  const bucketTimersRef = useRef<Map<AttentionNotificationCategory, number>>(new Map())
  /** 已发出且仍处于活跃态的通知：`postedNotifId -> Set<sourceItemId>`。 */
  const activePostedMapRef = useRef<Map<string, Set<string>>>(new Map())

  const activeConfirmations = useMemo(
    () =>
      collectHighPriorityTaskConfirmationNotifications({
        ...(taskConfirmationsByBotId !== undefined ? { confirmationsByBotId: taskConfirmationsByBotId } : {}),
        ...(botLabelsById !== undefined ? { botLabelsById } : {}),
        ...(offlineBotIds !== undefined ? { offlineBotIds } : {}),
      }),
    [botLabelsById, offlineBotIds, taskConfirmationsByBotId],
  )

  const enqueueNotification = useCallback(
    (category: AttentionNotificationCategory, payload: DesktopAttentionNotificationPayload): void => {
      const bucket = pendingBucketsRef.current.get(category) ?? []
      if (!bucket.some(item => item.id === payload.id)) {
        bucket.push(payload)
        pendingBucketsRef.current.set(category, bucket)
      }
      if (!bucketTimersRef.current.has(category)) {
        const timer = window.setTimeout(() => {
          bucketTimersRef.current.delete(category)
          const batch = pendingBucketsRef.current.get(category)
          pendingBucketsRef.current.delete(category)
          if (batch !== undefined && batch.length > 0) {
            const merged = mergeCategoryNotifications(category, batch)
            activePostedMapRef.current.set(
              merged.id,
              new Set(batch.map(item => item.id)),
            )
            bridge.notifyAttention(merged)
          }
        }, coalesceWindowMs)
        bucketTimersRef.current.set(category, timer)
      }
    },
    [bridge, coalesceWindowMs],
  )

  const navigateTarget = useCallback(
    (target: DesktopNotificationTarget | undefined): void => {
      if (target === undefined) return
      if (target.kind === 'chat') {
        onOpenProjectChat(target.projectKey, target.chatId)
      } else if (target.kind === 'bot') {
        const hasFocus =
          target.reportSeq !== undefined ||
          target.confirmationId !== undefined ||
          target.chatId !== undefined
        if (hasFocus) {
          onOpenBot?.(target.botId, {
            ...(target.reportSeq !== undefined ? { reportSeq: target.reportSeq } : {}),
            ...(target.confirmationId !== undefined ? { confirmationId: target.confirmationId } : {}),
            ...(target.chatId !== undefined ? { chatId: target.chatId } : {}),
          })
        } else {
          onOpenBot?.(target.botId)
        }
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
        const { chatId: targetChatId } = resolveAttentionChatTarget(entry.item)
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

  // 仅对新增的高优先级待处理项与高优待确认事项触发原生通知（首次静默建基线，3s 同类合并，消解自动撤回）
  useEffect(() => {
    const currentItemIds = new Set(items.map(item => item.id))
    const currentConfirmIds = new Set(activeConfirmations.map(item => item.id))
    const allActiveIds = new Set<string>([...currentItemIds, ...currentConfirmIds])

    // 1. 清理合并等待队列中已消解的条目
    for (const [category, bucket] of pendingBucketsRef.current.entries()) {
      const remaining = bucket.filter(item => allActiveIds.has(item.id))
      if (remaining.length === 0) {
        pendingBucketsRef.current.delete(category)
      } else if (remaining.length !== bucket.length) {
        pendingBucketsRef.current.set(category, remaining)
      }
    }

    // 2. 跨端消解自动撤回已发出的状态栏通知
    for (const [notifId, sourceIds] of activePostedMapRef.current.entries()) {
      for (const srcId of Array.from(sourceIds)) {
        if (!allActiveIds.has(srcId)) sourceIds.delete(srcId)
      }
      if (sourceIds.size === 0) {
        activePostedMapRef.current.delete(notifId)
        bridge.cancelAttentionNotification(notifId)
      }
    }

    // 3. 原有 UnifiedAttentionItem 通知（首次静默建基线）
    if (!seededRef.current) {
      for (const id of currentItemIds) notifiedIdsRef.current.add(id)
      seededRef.current = true
    } else {
      for (const entry of items) {
        if (notifiedIdsRef.current.has(entry.id)) continue
        notifiedIdsRef.current.add(entry.id)
        const category = notificationCategoryOf(entry)
        const payload = buildAttentionNotification(entry, chatApprovalPreviews)
        if (category === null || payload === null) continue
        enqueueNotification(category, payload)
      }
      for (const oldId of Array.from(notifiedIdsRef.current)) {
        if (!currentItemIds.has(oldId)) notifiedIdsRef.current.delete(oldId)
      }
    }

    // 4. pendingTaskConfirmations 高优待确认通知（首次基线建仓 + 持久化去重键）
    if (confirmationsReady) {
      const seenKeys = notifiedConfirmKeysRef.current!
      let persistedDirty = false
      if (!confirmSeededRef.current) {
        for (const item of activeConfirmations) {
          if (!seenKeys.has(item.id)) {
            seenKeys.add(item.id)
            persistedDirty = true
          }
        }
        confirmSeededRef.current = true
      } else {
        for (const item of activeConfirmations) {
          if (seenKeys.has(item.id)) continue
          seenKeys.add(item.id)
          persistedDirty = true
          enqueueNotification('task_confirmation', item.payload)
        }
      }
      if (persistedDirty) {
        writePersistedNotifiedConfirmKeys(seenKeys, persistStorageKey)
      }
    }
  }, [
    activeConfirmations,
    bridge,
    chatApprovalPreviews,
    confirmationsReady,
    enqueueNotification,
    items,
    persistStorageKey,
  ])

  // 监听跨 Bot 回复完成（turn_end / lastAssistantReply）：
  // 首次静默建基线；后续任意非当前观看（或页面不可见）Bot 产出新回复且未与同 seq 待确认重复时即时发 `replies` 提醒。
  useEffect(() => {
    if (botSummaries === undefined) return
    if (!confirmationsReady) {
      replySeededRef.current = false
      lastReplySeqByBotRef.current.clear()
      return
    }
    const seqMap = lastReplySeqByBotRef.current
    if (!replySeededRef.current) {
      for (const [botId, summary] of Object.entries(botSummaries)) {
        if (offlineBotIds?.has(botId) === true) continue
        seqMap.set(botId, summary.lastAssistantReply?.seq ?? 0)
      }
      replySeededRef.current = true
      return
    }
    const isPageVisible = typeof document === 'undefined' || document.visibilityState === 'visible'
    for (const [botId, summary] of Object.entries(botSummaries)) {
      if (offlineBotIds?.has(botId) === true) continue
      const reply = summary.lastAssistantReply
      const seq = reply?.seq ?? 0
      const prevSeq = seqMap.get(botId)
      if (prevSeq === undefined) {
        seqMap.set(botId, seq)
        continue
      }
      if (reply === undefined || seq <= prevSeq) continue
      seqMap.set(botId, seq)
      if (isPageVisible && activeBotId === botId) continue
      const hasMatchingConfirmation = activeConfirmations.some(
        item => item.botId === botId && item.confirmation.reportSeq === seq,
      )
      if (hasMatchingConfirmation) continue
      const payload = buildBotReplyNotification(botId, botLabelsById?.[botId] ?? botId, reply)
      if (payload !== null) {
        bridge.notifyAttention(payload)
      }
    }
  }, [activeBotId, activeConfirmations, botLabelsById, botSummaries, bridge, confirmationsReady, offlineBotIds])

  useEffect(() => {
    if (!handleNotificationClicks) return
    return bridge.onNotificationClick(navigateTarget)
  }, [bridge, handleNotificationClicks, navigateTarget])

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
    } else {
      onToast('当前已在唯一待处理事项中')
    }
  }, [activeAttentionId, badgeItems, items.length, navigateItem, onToast])

  return { jumpToNextAttention }
}
