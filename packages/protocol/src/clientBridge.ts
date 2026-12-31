import type { ClientMode } from './rest/core.js'

export type ClientHostKind = 'desktop' | 'android' | 'browser'

export type DesktopClientMode = ClientMode

export type AutoUpdatePolicy = 'wifi_only' | 'always' | 'manual'

export interface ClientVersionInfo {
  version?: string
  shellVersion?: string
  bundleSource?: 'builtin' | 'bundle'
}

export interface DesktopUpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'installing' | 'error'
  version?: string
  progress?: number
  error?: string
  /** 更新方式：`hot` 为免重装纯 JS 热更新，`shell` 为整包客户端安装更新。 */
  mode?: 'hot' | 'shell'
  /** Android 自动预下载策略（默认 `wifi_only`）。 */
  policy?: AutoUpdatePolicy
  /** 用户已忽略提示的版本号。 */
  dismissedVersion?: string
}

export type DesktopNotificationTarget =
  | { kind: 'chat'; projectKey: string; chatId: string }
  | { kind: 'host'; deviceId: string; projectKey?: string }
  | {
      kind: 'bot'
      botId: string
      reportSeq?: number
      confirmationId?: string
      chatId?: string
    }
  | { kind: 'workspace-settings' }

export type DesktopNotificationChannel = 'confirmations' | 'decisions' | 'replies'

export interface DesktopAttentionNotificationPayload {
  id: string
  title: string
  body: string
  channel?: DesktopNotificationChannel
  target?: DesktopNotificationTarget
  /** 可选同步更新 Dock / App / Tray 角标计数。 */
  badgeCount?: number
}
