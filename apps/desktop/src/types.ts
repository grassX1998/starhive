/**
 * `apps/desktop` 内部 L0 类型契约：
 * - 与 Electron 原语解耦，便于无 GUI / 无 Electron 二进制的 CI 环境严格做单测与类型检查；
 * - 与 `packages/broker/src/desktopHostEntry.ts` 的 IPC 协议完全对齐，但不运行时导入 `@starhive/broker`。
 */

export interface DesktopDeviceIdentity {
  deviceId: string
  sign: {
    pubKey: string
    privKey: string
  }
  box: {
    pubKey: string
    privKey: string
  }
}

export type DesktopClientMode = 'unpaired' | 'paired' | 'attached'

export type DesktopHostInbound =
  | {
      type: 'desktop-init'
      root: string
      webDir: string
      version: string
      secret: string
      identity?: DesktopDeviceIdentity
      localBrokerAvailable?: boolean
      requirePersistAck?: boolean
    }
  | { type: 'persist-identity-ack'; requestId: string; ok: boolean; error?: string }
  | { type: 'shutdown' }

export type DesktopHostOutbound =
  | { type: 'starting' }
  | {
      type: 'ready'
      port: number
      origin: string
      mode: DesktopClientMode
      workspaceId?: string
      deviceId?: string
    }
  | { type: 'persist-identity'; requestId: string; identity: DesktopDeviceIdentity }
  | { type: 'device-revoked'; reason: string }
  | { type: 'shutdown-complete' }
  | { type: 'fatal'; message: string }

/** Electron `safeStorage` 最小抽象接口（macOS Keychain / Windows DPAPI）。 */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean
  encryptString(plainText: string): Buffer
  decryptString(encrypted: Buffer): string
}

export interface DesktopBackendTarget {
  port: number
  origin: string
  /** 渲染层连接的回环 WebSocket 源（如 `ws://127.0.0.1:<port>`）；attached 模式下指向主进程本地 WS 隧道。 */
  wsOrigin: string
  wsPort: number
  /** 渲染层嵌入 `/proxy/<id>/*` 用的本地回环 HTTP 隧道源（如 `http://127.0.0.1:<tunnelPort>`）。 */
  proxyOrigin?: string
  mode: DesktopClientMode
  /** 仅存主进程内存的 HTTP API Cookie 头（`starhive_desktop_session=...` 或 `starhive_session=...`）。 */
  cookieHeader: string
  /** 仅存主进程内存的回环 WS 隧道认证 Cookie 头（与 `wsPort` 绑定）。 */
  wsCookieHeader: string
  /** 后端 HTTP 协议（内置 desktop-host 为 `http:`，本机常驻 broker 为自签 `https:`）。 */
  backendProtocol: 'http:' | 'https:'
  /** 本机常驻 broker 证书 SPKI SHA-256 指纹（`sha256//...`），`https:` 时强制钉扎校验。 */
  serverPin?: string
  workspaceId?: string
  deviceId?: string
}

export interface DesktopUpdateState {
  status: 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'error'
  version?: string
  progress?: number
  error?: string
  /** 更新方式：`hot` 为免重装纯 JS 热更新，`shell` 为整包客户端安装更新。 */
  mode?: 'hot' | 'shell'
}

export type DesktopNotificationTarget =
  | { kind: 'chat'; projectKey: string; chatId: string }
  | { kind: 'host'; deviceId: string; projectKey?: string }
  | { kind: 'bot'; botId: string }
  | { kind: 'workspace-settings' }

export interface DesktopAttentionNotificationPayload {
  id: string
  title: string
  body: string
  target?: DesktopNotificationTarget
}

export interface DesktopNotifyAttentionPayload extends DesktopAttentionNotificationPayload {
  /** 可选同步更新 Dock / App / Tray 角标计数。 */
  badgeCount?: number
}

export interface DesktopWindowBounds {
  x?: number
  y?: number
  width: number
  height: number
  isMaximized?: boolean
}

export interface DesktopBridgePublicInfo {
  platform: NodeJS.Platform
  arch: string
  version: string
  shellVersion?: string
  bundleSource?: 'builtin' | 'bundle'
  isPackaged: boolean
  wsBaseUrl: string | null
  proxyOrigin: string | null
  mode: DesktopClientMode
  localBrokerAvailable: boolean
}
