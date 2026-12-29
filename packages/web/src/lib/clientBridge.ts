/**
 * 统一宿主桥接层：屏蔽 Electron 桌面壳（`window.__STARHIVE_DESKTOP__`）、
 * Android Capacitor 原生层（`window.__STARHIVE_ANDROID__`）与普通浏览器的运行差异。
 */

export type ClientHostKind = 'desktop' | 'android' | 'browser'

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

export interface DesktopAttentionNotificationPayload {
  id: string
  title: string
  body: string
  channel?: 'confirmations' | 'decisions'
  target?: DesktopNotificationTarget
  badgeCount?: number
}

export type AndroidNotificationChannel = 'confirmations' | 'decisions' | 'replies' | 'urgent' | 'bg_sync'

export type AndroidOemRomFamily = 'hyperos' | 'coloros' | 'originos' | 'harmonyos' | 'other'
export type DeviceRingerMode = 'normal' | 'vibrate' | 'silent'

export interface NativeNotificationSettings {
  backgroundSyncEnabled: boolean
  confirmationsEnabled: boolean
  decisionsEnabled: boolean
  repliesEnabled?: boolean
  permissionGranted: boolean
  notificationsEnabled?: boolean
  urgentChannelId?: string
  urgentChannelImportance?: number
  urgentChannelCanHeadsUp?: boolean
  urgentChannelMuted?: boolean
  urgentChannelVibrationEnabled?: boolean
  urgentChannelSoundEnabled?: boolean
  deviceRingerMode?: DeviceRingerMode
  dndActive?: boolean
  oemRomFamily?: AndroidOemRomFamily
  batteryOptimizationIgnored: boolean
  serviceRunning: boolean
  wsState?: 'connected' | 'connecting' | 'disconnected' | 'offline'
  activeNodeLabel?: string
  lastSyncAtMs?: number
  lastError?: string
  lastErrorAtMs?: number
  wakeupChannelMode?: 'fcm' | 'local_live'
  bgPingIntervalSec?: number
}

export interface NativeNotificationSettingsPatch {
  backgroundSyncEnabled?: boolean
  confirmationsEnabled?: boolean
  decisionsEnabled?: boolean
  repliesEnabled?: boolean
}

export interface TestNotificationOptions {
  delayMs?: number
}

export interface TestNotificationResult {
  sent: boolean
  reason?: string
  scheduledDelayMs?: number
}

export type AndroidPowerMode = 'smart' | 'extreme' | 'realtime'
export type AndroidPowerTier = 'L2_FOREGROUND' | 'L1_LOW_POWER_LIVE' | 'L0_DEEP_SLEEP'

export interface NativePowerModeState {
  mode: AndroidPowerMode
  tier: AndroidPowerTier
  runningTasksCount: number
  isCharging: boolean
  lanBypassActive: boolean
  hasHealthyWakeupChannel?: boolean
}

export type ConnectionMode = 'lan' | 'embedded' | 'external' | 'none'

export interface TailnetProbeInfo {
  checked: boolean
  reachable: boolean
  mode?: ConnectionMode
  embeddedAvailable?: boolean
  tailnetIp?: string
  activeNodeLabel?: string
  latencyMs?: number
  hint?: string
  pairingProgress?: string
}

interface RawDesktopBridge {
  platform: string
  arch: string
  getBackendInfo(): Promise<{
    platform: string
    arch: string
    version: string
    shellVersion?: string
    bundleSource?: 'builtin' | 'bundle'
    isPackaged: boolean
    wsBaseUrl: string | null
    proxyOrigin?: string | null
    mode: 'unpaired' | 'paired' | 'attached'
    localBrokerAvailable: boolean
  }>
  openExternal(url: string): Promise<boolean>
  probeLocalBroker(): Promise<{
    available: boolean
    brokerRoot: string
    deviceId?: string
  }>
  attachLocalBroker(brokerRoot?: string): Promise<{ ok: boolean; error?: string }>
  restartHost(): Promise<{ ok: boolean; error?: string }>
  getUpdateState?(): Promise<DesktopUpdateState>
  checkForUpdates(): Promise<DesktopUpdateState>
  installUpdate(): Promise<void>
  onUpdateState?(listener: (state: DesktopUpdateState) => void): () => void
  onHostRevoked?(listener: (reason: string) => void): () => void
  setAttentionBadge?(count: number): Promise<number>
  showNotification?(payload: DesktopAttentionNotificationPayload): Promise<boolean>
  notifyAttention?(
    payload: DesktopAttentionNotificationPayload,
  ): Promise<{ notified: boolean; badgeCount?: number }>
  cancelAttentionNotification?(id: string): Promise<{ cancelled: boolean } | boolean>
  getNotificationSettings?(): Promise<NativeNotificationSettings>
  setNotificationSettings?(patch: NativeNotificationSettingsPatch): Promise<NativeNotificationSettings>
  sendTestNotification?(options?: TestNotificationOptions): Promise<TestNotificationResult>
  getPowerMode?(): Promise<NativePowerModeState>
  setPowerMode?(mode: AndroidPowerMode): Promise<NativePowerModeState>
  openBatteryOptimizationSettings?(): Promise<boolean>
  openNotificationChannelSettings?(channel?: AndroidNotificationChannel): Promise<boolean>
  onNotificationClick?(listener: (target?: DesktopNotificationTarget) => void): () => void
}

interface RawAndroidBridge {
  platform: 'android'
  getBackendInfo(): Promise<{
    version: string
    shellVersion?: string
    bundleSource?: 'builtin' | 'bundle'
    wsBaseUrl: string | null
    mode: 'unpaired' | 'paired'
    activeNodeLabel?: string
  }>
  scanQrCode(): Promise<{ text: string } | null>
  probeTailnet(): Promise<TailnetProbeInfo>
  openTailscaleApp?(): Promise<boolean>
  openExternal(url: string): Promise<boolean>
  syncStatusBarTheme?(theme: 'light' | 'dark'): Promise<void>
  haptic?(kind: 'light' | 'medium' | 'success' | 'warning'): Promise<void>
  getUpdateState?(): Promise<DesktopUpdateState>
  checkForUpdates(): Promise<DesktopUpdateState>
  installUpdate(): Promise<void>
  setAutoUpdatePolicy?(policy: AutoUpdatePolicy): Promise<DesktopUpdateState>
  dismissUpdateVersion?(version: string): Promise<DesktopUpdateState>
  onUpdateState?(listener: (state: DesktopUpdateState) => void): () => void
  notifyAttention?(
    payload: DesktopAttentionNotificationPayload,
  ): Promise<{ notified: boolean; badgeCount?: number }>
  cancelAttentionNotification?(id: string): Promise<{ cancelled: boolean } | boolean>
  getNotificationSettings?(): Promise<NativeNotificationSettings>
  setNotificationSettings?(patch: NativeNotificationSettingsPatch): Promise<NativeNotificationSettings>
  sendTestNotification?(options?: TestNotificationOptions): Promise<TestNotificationResult>
  getPowerMode?(): Promise<NativePowerModeState>
  setPowerMode?(mode: AndroidPowerMode): Promise<NativePowerModeState>
  openBatteryOptimizationSettings?(): Promise<boolean>
  openNotificationChannelSettings?(channel?: AndroidNotificationChannel): Promise<boolean>
  onNotificationClick?(listener: (target?: DesktopNotificationTarget) => void): () => void
  onBackButton?(listener: () => boolean): () => void
  onAppResume?(listener: () => void): () => void
  onHostRevoked?(listener: (reason: string) => void): () => void
  exitApp?(): void
}

declare global {
  interface Window {
    __STARHIVE_DESKTOP__?: RawDesktopBridge
    __STARHIVE_ANDROID__?: RawAndroidBridge
  }
}

export interface ClientBridge {
  readonly kind: ClientHostKind
  readonly supportsQrScan: boolean
  readonly supportsLocalBrokerAttach: boolean
  readonly supportsNativeUpdates: boolean
  readonly supportsBackgroundSync: boolean
  readonly supportsNotificationDiagnostics: boolean
  resolveWsUrl(): Promise<string>
  resolveProxyOrigin(): Promise<string | null>
  openExternal(url: string): Promise<void>
  scanQrCode(): Promise<string | null>
  probeTailnet(): Promise<TailnetProbeInfo>
  openTailscaleApp(): Promise<void>
  probeLocalBroker(): Promise<{ available: boolean; brokerRoot?: string; deviceId?: string }>
  attachLocalBroker(brokerRoot?: string): Promise<{ ok: boolean; error?: string }>
  getAppVersion(): Promise<string | undefined>
  getVersionInfo(): Promise<ClientVersionInfo>
  getUpdateState(): Promise<DesktopUpdateState>
  checkForUpdates(): Promise<DesktopUpdateState>
  installUpdate(): Promise<void>
  setAutoUpdatePolicy(policy: AutoUpdatePolicy): Promise<DesktopUpdateState>
  dismissUpdateVersion(version: string): Promise<DesktopUpdateState>
  onUpdateState(listener: (state: DesktopUpdateState) => void): () => void
  syncStatusBarTheme(theme: 'light' | 'dark'): void
  haptic(kind: 'light' | 'medium' | 'success' | 'warning'): void
  onBackButton(listener: () => boolean): () => void
  onAppResume(listener: () => void): () => void
  onHostRevoked(listener: (reason: string) => void): () => void
  setAttentionBadge(count: number): void
  showNotification(payload: DesktopAttentionNotificationPayload): void
  notifyAttention(payload: DesktopAttentionNotificationPayload): void
  cancelAttentionNotification(id: string): void
  getNotificationSettings(): Promise<NativeNotificationSettings>
  setNotificationSettings(patch: NativeNotificationSettingsPatch): Promise<NativeNotificationSettings>
  sendTestNotification(options?: TestNotificationOptions): Promise<TestNotificationResult>
  getPowerMode(): Promise<NativePowerModeState>
  setPowerMode(mode: AndroidPowerMode): Promise<NativePowerModeState>
  openBatteryOptimizationSettings(): Promise<boolean>
  openNotificationChannelSettings(channel?: AndroidNotificationChannel): Promise<boolean>
  onNotificationClick(listener: (target?: DesktopNotificationTarget) => void): () => void
  exitApp(): void
}

const WEB_NOTIFICATION_SETTINGS_KEY = 'starhive:web-notification-settings:v1'

function readWebNotificationSettings(): NativeNotificationSettings {
  let confirmationsEnabled = true
  let decisionsEnabled = true
  let repliesEnabled = true
  if (typeof window !== 'undefined') {
    try {
      const raw = window.localStorage.getItem(WEB_NOTIFICATION_SETTINGS_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as Partial<NativeNotificationSettings>
        if (typeof parsed.confirmationsEnabled === 'boolean') confirmationsEnabled = parsed.confirmationsEnabled
        if (typeof parsed.decisionsEnabled === 'boolean') decisionsEnabled = parsed.decisionsEnabled
        if (typeof parsed.repliesEnabled === 'boolean') repliesEnabled = parsed.repliesEnabled
      }
    } catch { /* ignore */ }
  }
  const permissionGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted'
  return {
    backgroundSyncEnabled: false,
    confirmationsEnabled,
    decisionsEnabled,
    repliesEnabled,
    permissionGranted,
    batteryOptimizationIgnored: false,
    serviceRunning: false,
  }
}

function writeWebNotificationSettings(patch: NativeNotificationSettingsPatch): NativeNotificationSettings {
  const current = readWebNotificationSettings()
  const next: NativeNotificationSettings = {
    ...current,
    confirmationsEnabled: patch.confirmationsEnabled ?? current.confirmationsEnabled,
    decisionsEnabled: patch.decisionsEnabled ?? current.decisionsEnabled,
    repliesEnabled: patch.repliesEnabled ?? current.repliesEnabled,
  }
  if (typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(
        WEB_NOTIFICATION_SETTINGS_KEY,
        JSON.stringify({
          confirmationsEnabled: next.confirmationsEnabled,
          decisionsEnabled: next.decisionsEnabled,
          repliesEnabled: next.repliesEnabled,
        }),
      )
    } catch { /* ignore */ }
  }
  return next
}

function defaultWsUrlFromLocation(): string {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/ws/ui`
}

export function detectHostKind(): ClientHostKind {
  if (typeof window === 'undefined') return 'browser'
  if (window.__STARHIVE_DESKTOP__ !== undefined) return 'desktop'
  if (window.__STARHIVE_ANDROID__ !== undefined) return 'android'
  return 'browser'
}

/**
 * 首帧前将桌面壳宿主的平台标识同步到 `<html data-desktop-platform="...">`，
 * 以便 CSS 为 macOS `hiddenInset` 窗口红绿灯预留安全区与拖动条。
 */
export function initDesktopPlatformAttr(): void {
  if (typeof window === 'undefined' || typeof document === 'undefined') return
  const platform = window.__STARHIVE_DESKTOP__?.platform
  if (typeof platform === 'string' && platform.length > 0) {
    document.documentElement.dataset.desktopPlatform = platform
  } else {
    delete document.documentElement.dataset.desktopPlatform
  }
}

export function getClientBridge(): ClientBridge {
  const kind = detectHostKind()
  const desktop = typeof window !== 'undefined' ? window.__STARHIVE_DESKTOP__ : undefined
  const android = typeof window !== 'undefined' ? window.__STARHIVE_ANDROID__ : undefined

  return {
    kind,
    supportsQrScan: kind === 'android' && typeof android?.scanQrCode === 'function',
    supportsLocalBrokerAttach: kind === 'desktop' && typeof desktop?.attachLocalBroker === 'function',
    supportsNativeUpdates:
      (kind === 'desktop' && typeof desktop?.checkForUpdates === 'function') ||
      (kind === 'android' && typeof android?.checkForUpdates === 'function'),
    supportsBackgroundSync:
      kind === 'android' &&
      typeof android?.getNotificationSettings === 'function' &&
      typeof android?.setNotificationSettings === 'function',
    supportsNotificationDiagnostics:
      kind === 'android' && typeof android?.sendTestNotification === 'function',

    async resolveWsUrl(): Promise<string> {
      if (desktop !== undefined) {
        try {
          const info = await desktop.getBackendInfo()
          if (info.wsBaseUrl) return `${info.wsBaseUrl.replace(/\/$/, '')}/ws/ui`
        } catch {
          // 回落默认地址
        }
      }
      if (android !== undefined) {
        try {
          const info = await android.getBackendInfo()
          if (info.wsBaseUrl) return `${info.wsBaseUrl.replace(/\/$/, '')}/ws/ui`
        } catch {
          // 回落默认地址
        }
      }
      return defaultWsUrlFromLocation()
    },

    async resolveProxyOrigin(): Promise<string | null> {
      if (desktop === undefined) return null
      try {
        const info = await desktop.getBackendInfo()
        const origin = info.proxyOrigin?.trim()
        return origin && origin.length > 0 ? origin.replace(/\/$/, '') : null
      } catch {
        return null
      }
    },

    async openExternal(url: string): Promise<void> {
      if (desktop !== undefined) {
        await desktop.openExternal(url)
        return
      }
      if (android !== undefined) {
        await android.openExternal(url)
        return
      }
      window.open(url, '_blank', 'noopener,noreferrer')
    },

    async scanQrCode(): Promise<string | null> {
      if (android === undefined || typeof android.scanQrCode !== 'function') return null
      const res = await android.scanQrCode()
      return res?.text?.trim() || null
    },

    async probeTailnet(): Promise<TailnetProbeInfo> {
      if (android !== undefined && typeof android.probeTailnet === 'function') {
        return android.probeTailnet()
      }
      return {
        checked: false,
        reachable: true,
        hint: '请确认当前设备已通过 Tailscale 加入 Starhive 私有网络，提交令牌时会自动验证节点可达性',
      }
    },

    async openTailscaleApp(): Promise<void> {
      if (android?.openTailscaleApp) {
        await android.openTailscaleApp()
        return
      }
      await this.openExternal('https://tailscale.com/download')
    },

    async probeLocalBroker(): Promise<{ available: boolean; brokerRoot?: string; deviceId?: string }> {
      if (desktop === undefined) return { available: false }
      try {
        return await desktop.probeLocalBroker()
      } catch {
        return { available: false }
      }
    },

    async attachLocalBroker(brokerRoot?: string): Promise<{ ok: boolean; error?: string }> {
      if (desktop === undefined) return { ok: false, error: '当前环境不支持挂载本机 Broker' }
      return desktop.attachLocalBroker(brokerRoot)
    },

    async getAppVersion(): Promise<string | undefined> {
      const info = await this.getVersionInfo()
      return info.version
    },

    async getVersionInfo(): Promise<ClientVersionInfo> {
      if (desktop !== undefined) {
        try {
          const info = await desktop.getBackendInfo()
          return {
            ...(info.version ? { version: info.version } : {}),
            ...(info.shellVersion ? { shellVersion: info.shellVersion } : {}),
            ...(info.bundleSource ? { bundleSource: info.bundleSource } : {}),
          }
        } catch {
          return {}
        }
      }
      if (android !== undefined) {
        try {
          const info = await android.getBackendInfo()
          return {
            ...(info.version ? { version: info.version } : {}),
            ...(info.shellVersion ? { shellVersion: info.shellVersion } : {}),
            ...(info.bundleSource ? { bundleSource: info.bundleSource } : {}),
          }
        } catch {
          return {}
        }
      }
      return {}
    },

    async getUpdateState(): Promise<DesktopUpdateState> {
      if (desktop?.getUpdateState !== undefined) {
        try {
          return await desktop.getUpdateState()
        } catch {
          return { status: 'idle' }
        }
      }
      if (android?.getUpdateState !== undefined) {
        try {
          return await android.getUpdateState()
        } catch {
          return { status: 'idle' }
        }
      }
      return { status: 'idle' }
    },

    async checkForUpdates(): Promise<DesktopUpdateState> {
      if (desktop !== undefined) return desktop.checkForUpdates()
      if (android !== undefined) return android.checkForUpdates()
      return { status: 'idle' }
    },

    async installUpdate(): Promise<void> {
      if (desktop !== undefined) await desktop.installUpdate()
      else if (android !== undefined) await android.installUpdate()
    },

    async setAutoUpdatePolicy(policy: AutoUpdatePolicy): Promise<DesktopUpdateState> {
      if (android?.setAutoUpdatePolicy !== undefined) {
        return android.setAutoUpdatePolicy(policy)
      }
      return { status: 'idle', policy }
    },

    async dismissUpdateVersion(version: string): Promise<DesktopUpdateState> {
      if (android?.dismissUpdateVersion !== undefined) {
        return android.dismissUpdateVersion(version)
      }
      return { status: 'idle', dismissedVersion: version }
    },

    onUpdateState(listener: (state: DesktopUpdateState) => void): () => void {
      if (desktop?.onUpdateState !== undefined) return desktop.onUpdateState(listener)
      if (android?.onUpdateState !== undefined) return android.onUpdateState(listener)
      return () => undefined
    },

    syncStatusBarTheme(theme: 'light' | 'dark'): void {
      void android?.syncStatusBarTheme?.(theme)
    },

    haptic(kindVal: 'light' | 'medium' | 'success' | 'warning'): void {
      void android?.haptic?.(kindVal)
    },

    onBackButton(listener: () => boolean): () => void {
      if (android?.onBackButton) return android.onBackButton(listener)
      return () => undefined
    },

    onAppResume(listener: () => void): () => void {
      if (android?.onAppResume) return android.onAppResume(listener)
      const onVis = (): void => {
        if (document.visibilityState === 'visible') listener()
      }
      document.addEventListener('visibilitychange', onVis)
      return () => document.removeEventListener('visibilitychange', onVis)
    },

    onHostRevoked(listener: (reason: string) => void): () => void {
      if (desktop?.onHostRevoked) return desktop.onHostRevoked(listener)
      if (android?.onHostRevoked) return android.onHostRevoked(listener)
      return () => undefined
    },

    setAttentionBadge(count: number): void {
      void desktop?.setAttentionBadge?.(count)
    },

    showNotification(payload: DesktopAttentionNotificationPayload): void {
      if (desktop?.notifyAttention !== undefined) {
        void desktop.notifyAttention(payload)
        return
      }
      if (android?.notifyAttention !== undefined) {
        void android.notifyAttention(payload)
        return
      }
      void desktop?.showNotification?.(payload)
    },

    notifyAttention(payload: DesktopAttentionNotificationPayload): void {
      if (desktop?.notifyAttention !== undefined) {
        void desktop.notifyAttention(payload)
        return
      }
      if (android?.notifyAttention !== undefined) {
        void android.notifyAttention(payload)
        return
      }
      if (payload.badgeCount !== undefined) void desktop?.setAttentionBadge?.(payload.badgeCount)
      void desktop?.showNotification?.(payload)
    },

    cancelAttentionNotification(id: string): void {
      const trimmed = id.trim()
      if (trimmed.length === 0) return
      if (android?.cancelAttentionNotification !== undefined) {
        void android.cancelAttentionNotification(trimmed)
        return
      }
      void desktop?.cancelAttentionNotification?.(trimmed)
    },

    async getNotificationSettings(): Promise<NativeNotificationSettings> {
      if (android?.getNotificationSettings !== undefined) {
        return android.getNotificationSettings()
      }
      return readWebNotificationSettings()
    },

    async setNotificationSettings(
      patch: NativeNotificationSettingsPatch,
    ): Promise<NativeNotificationSettings> {
      if (android?.setNotificationSettings !== undefined) return android.setNotificationSettings(patch)
      return writeWebNotificationSettings(patch)
    },
    async sendTestNotification(options?: TestNotificationOptions): Promise<TestNotificationResult> {
      if (android !== undefined) {
        if (typeof android.sendTestNotification === 'function') {
          return options ? android.sendTestNotification(options) : android.sendTestNotification()
        }
        return { sent: false, reason: 'shell_outdated' }
      }
      if (typeof Notification === 'undefined') return { sent: false, reason: 'unsupported' }
      if (Notification.permission !== 'granted') return { sent: false, reason: 'permission_denied' }
      try {
        new Notification('Starhive 测试通知', { body: '浏览器本地通知链路正常' })
        return { sent: true }
      } catch {
        return { sent: false, reason: 'post_failed' }
      }
    },

    async getPowerMode(): Promise<NativePowerModeState> {
      if (android?.getPowerMode !== undefined) {
        return android.getPowerMode()
      }
      return {
        mode: 'smart',
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }
    },

    async setPowerMode(mode: AndroidPowerMode): Promise<NativePowerModeState> {
      if (android?.setPowerMode !== undefined) {
        return android.setPowerMode(mode)
      }
      return {
        mode,
        tier: 'L2_FOREGROUND',
        runningTasksCount: 0,
        isCharging: false,
        lanBypassActive: false,
      }
    },

    async openBatteryOptimizationSettings(): Promise<boolean> {
      if (android?.openBatteryOptimizationSettings !== undefined) {
        return android.openBatteryOptimizationSettings()
      }
      return false
    },

    async openNotificationChannelSettings(
      channel?: AndroidNotificationChannel,
    ): Promise<boolean> {
      if (android?.openNotificationChannelSettings !== undefined) {
        return android.openNotificationChannelSettings(channel)
      }
      return false
    },

    onNotificationClick(listener: (target?: DesktopNotificationTarget) => void): () => void {
      if (desktop?.onNotificationClick) return desktop.onNotificationClick(listener)
      if (android?.onNotificationClick) return android.onNotificationClick(listener)
      return () => undefined
    },

    exitApp(): void {
      android?.exitApp?.()
    },
  }
}
