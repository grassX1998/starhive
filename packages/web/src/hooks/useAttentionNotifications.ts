import { useCallback, useEffect, useMemo, useRef } from 'react'

import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import { KIND_LABEL } from '../copy'
import {
  getClientBridge,
  type DesktopAttentionNotificationPayload,
  type DesktopNotificationTarget,
} from '../lib/clientBridge'

const BASE_TITLE = 'Starhive'

export function formatAttentionDocumentTitle(count: number): string {
  return count > 0 ? `(${count}) ${BASE_TITLE}` : BASE_TITLE
}

/** 仅针对 waiting / ci_failed / 高危 proposal / 入域审批生成桌面原生通知负载。 */
export function buildAttentionNotification(
  entry: UnifiedAttentionItem,
): DesktopAttentionNotificationPayload | null {
  if (entry.kind === 'chat') {
    const { item } = entry
    if (item.attentionKind !== 'waiting' && item.attentionKind !== 'ci_failed') return null
    const title = item.chat.title ?? KIND_LABEL[item.chat.engine]
    return {
      id: entry.id,
      title: item.attentionKind === 'waiting' ? `待审批 · ${title}` : `CI 失败 · ${title}`,
      body: `${item.projectName}${item.chat.worktree ? ` (${item.chat.worktree.branch})` : ''}`,
      target: { kind: 'chat', projectKey: item.projectKey, chatId: item.chat.chatId },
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
  const { proposal } = entry
  if (proposal.proposal.severity !== 'high' && proposal.proposal.severity !== 'critical') {
    return null
  }
  return {
    id: entry.id,
    title: `高危提案 · ${proposal.proposal.title}`,
    body: proposal.proposal.summary,
    target: {
      kind: 'host',
      deviceId: proposal.deviceId,
      ...(proposal.projectKey !== undefined ? { projectKey: proposal.projectKey } : {}),
    },
  }
}

export interface UseAttentionNotificationsOptions {
  items: readonly UnifiedAttentionItem[]
  onOpenProjectChat: (projectKey: string, chatId: string) => void
  onOpenProject: (projectKey: string) => void
  onOpenDeviceHost: (deviceId: string) => void
  onOpenWorkspaceSettings: () => void
  onToast: (message: string) => void
}

/**
 * 同步 Web `document.title` 未读角标、Electron Dock/Tray 角标与原生通知，
 * 并提供「跳转下一待处理（Alt+A）」与通知点击直达导航。
 */
export function useAttentionNotifications(options: UseAttentionNotificationsOptions): {
  jumpToNextAttention: () => void
} {
  const {
    items,
    onOpenProjectChat,
    onOpenProject,
    onOpenDeviceHost,
    onOpenWorkspaceSettings,
    onToast,
  } = options

  const bridge = useMemo(() => getClientBridge(), [])
  const notifiedIdsRef = useRef<Set<string>>(new Set())
  const seededRef = useRef(false)
  const cursorRef = useRef(0)

  const navigateTarget = useCallback(
    (target: DesktopNotificationTarget | undefined): void => {
      if (target === undefined) return
      if (target.kind === 'chat') {
        onOpenProjectChat(target.projectKey, target.chatId)
      } else if (target.kind === 'host') {
        if (target.projectKey !== undefined) onOpenProject(target.projectKey)
        else onOpenDeviceHost(target.deviceId)
      } else if (target.kind === 'workspace-settings') {
        onOpenWorkspaceSettings()
      }
    },
    [onOpenDeviceHost, onOpenProject, onOpenProjectChat, onOpenWorkspaceSettings],
  )

  const navigateItem = useCallback(
    (entry: UnifiedAttentionItem): void => {
      if (entry.kind === 'chat') {
        onOpenProjectChat(entry.item.projectKey, entry.item.chat.chatId)
      } else if (entry.kind === 'join_request') {
        onOpenWorkspaceSettings()
      } else if (entry.proposal.projectKey !== undefined) {
        onOpenProject(entry.proposal.projectKey)
      } else {
        onOpenDeviceHost(entry.proposal.deviceId)
      }
    },
    [onOpenDeviceHost, onOpenProject, onOpenProjectChat, onOpenWorkspaceSettings],
  )

  // 同步 Web document.title 与桌面端 Dock/Tray 角标
  useEffect(() => {
    const count = items.length
    if (typeof document !== 'undefined') {
      document.title = formatAttentionDocumentTitle(count)
    }
    bridge.setAttentionBadge(count)
  }, [bridge, items.length])

  useEffect(
    () => () => {
      if (typeof document !== 'undefined') document.title = BASE_TITLE
      bridge.setAttentionBadge(0)
    },
    [bridge],
  )

  // 仅对新增的高优先级待处理项触发 Electron 桌面通知（首次装载静默建基线防刷屏）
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
      const payload = buildAttentionNotification(entry)
      if (payload !== null) bridge.showNotification(payload)
    }
    for (const oldId of notifiedIdsRef.current) {
      if (!currentIds.has(oldId)) notifiedIdsRef.current.delete(oldId)
    }
  }, [bridge, items])

  useEffect(() => bridge.onNotificationClick(navigateTarget), [bridge, navigateTarget])

  const jumpToNextAttention = useCallback((): void => {
    if (items.length === 0) {
      onToast('当前没有待处理事项')
      return
    }
    const idx = cursorRef.current % items.length
    const target = items[idx]
    cursorRef.current = (idx + 1) % items.length
    if (target !== undefined) navigateItem(target)
  }, [items, navigateItem, onToast])

  return { jumpToNextAttention }
}
