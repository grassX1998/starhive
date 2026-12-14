import type { DesktopAttentionNotificationPayload, DesktopNotificationTarget } from './types.js'
import { formatTrayTooltip } from './trayAndMenu.js'

export function normalizeAttentionCount(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) return 0
  return Math.min(999, Math.floor(raw))
}

function sanitizeTarget(raw: unknown): DesktopNotificationTarget | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined
  const obj = raw as Record<string, unknown>
  if (
    obj.kind === 'chat' &&
    typeof obj.projectKey === 'string' &&
    obj.projectKey.length > 0 &&
    typeof obj.chatId === 'string' &&
    obj.chatId.length > 0
  ) {
    return {
      kind: 'chat',
      projectKey: obj.projectKey.slice(0, 512),
      chatId: obj.chatId.slice(0, 128),
    }
  }
  if (obj.kind === 'host' && typeof obj.deviceId === 'string' && obj.deviceId.length > 0) {
    const projectKey =
      typeof obj.projectKey === 'string' && obj.projectKey.length > 0
        ? obj.projectKey.slice(0, 512)
        : undefined
    return {
      kind: 'host',
      deviceId: obj.deviceId.slice(0, 128),
      ...(projectKey !== undefined ? { projectKey } : {}),
    }
  }
  if (obj.kind === 'bot' && typeof obj.botId === 'string' && obj.botId.length > 0) {
    return {
      kind: 'bot',
      botId: obj.botId.slice(0, 128),
    }
  }
  if (obj.kind === 'workspace-settings') {
    return { kind: 'workspace-settings' }
  }
  return undefined
}

export function sanitizeNotificationPayload(
  raw: unknown,
): DesktopAttentionNotificationPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.title !== 'string' || obj.title.trim().length === 0) return null
  const id = typeof obj.id === 'string' && obj.id.length > 0 ? obj.id.slice(0, 160) : 'default'
  const title = obj.title.trim().slice(0, 120)
  const body = typeof obj.body === 'string' ? obj.body.trim().slice(0, 240) : ''
  const target = sanitizeTarget(obj.target)
  return { id, title, body, ...(target !== undefined ? { target } : {}) }
}

export interface AttentionPlatformHost {
  platform: NodeJS.Platform
  setDockBadge?: (text: string) => void
  setAppBadgeCount?: (count: number) => void
  updateTray?: (tooltip: string, count: number) => void
}

/** 同步待处理角标到 macOS Dock、Linux/Windows 应用角标与系统托盘。 */
export function applyDesktopAttentionBadge(
  host: AttentionPlatformHost,
  rawCount: unknown,
): number {
  const count = normalizeAttentionCount(rawCount)
  try {
    if (host.platform === 'darwin') {
      host.setDockBadge?.(count > 0 ? String(count) : '')
    } else {
      host.setAppBadgeCount?.(count)
    }
  } catch {
    // 部分无角标支持的桌面环境静默降级
  }
  try {
    host.updateTray?.(formatTrayTooltip(count), count)
  } catch {
    // 托盘不可用时静默降级
  }
  return count
}
