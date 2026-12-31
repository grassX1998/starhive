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
  channel?: 'confirmations' | 'decisions' | 'replies'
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

export interface NativeLocalFilePayload {
  base64: string
  filename: string
  mimeType?: string
}

export interface NativeOpenLocalFileResult {
  opened: boolean
  filename?: string
  reason?: string
}

export interface NativeSaveLocalFileResult {
  saved: boolean
  filename?: string
  location?: string
  viaShareSheet?: boolean
  reason?: string
}

export interface RawDesktopBridge {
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

export interface RawAndroidBridge {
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
  openLocalFile?(payload: NativeLocalFilePayload): Promise<NativeOpenLocalFileResult>
  saveLocalFile?(payload: NativeLocalFilePayload): Promise<NativeSaveLocalFileResult>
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

export interface ClientBridge {
  readonly kind: ClientHostKind
  readonly supportsQrScan: boolean
  readonly supportsLocalBrokerAttach: boolean
  readonly supportsNativeUpdates: boolean
  readonly supportsBackgroundSync: boolean
  readonly supportsNotificationDiagnostics: boolean
  readonly supportsNativeFileOpen: boolean
  readonly supportsNativeFileSave: boolean
  resolveWsUrl(): Promise<string>
  resolveProxyOrigin(): Promise<string | null>
  openExternal(url: string): Promise<void>
  openLocalFile(payload: NativeLocalFilePayload): Promise<NativeOpenLocalFileResult>
  saveLocalFile(payload: NativeLocalFilePayload): Promise<NativeSaveLocalFileResult>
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
