import type { AutoUpdater } from 'electron-updater'

import {
  createMacSelfUpdater,
  isDeveloperIdSignedMacApp,
  resolveMacAppBundlePath,
  type MacSelfUpdaterController,
} from './macSelfUpdater.js'
import type { DesktopUpdateState } from './types.js'

const DEFAULT_INITIAL_CHECK_DELAY_MS = 15_000
const DEFAULT_CHECK_INTERVAL_MS = 4 * 60 * 60 * 1000

export interface DesktopUpdaterController {
  getState(): DesktopUpdateState
  checkForUpdates(): Promise<DesktopUpdateState>
  installAndRestart(): Promise<void>
  startAutoCheck(): void
  stopAutoCheck(): void
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean
  onStateChange: (state: DesktopUpdateState) => void
  /** 安装更新重启前先优雅关闭内置 host / 隧道，避免 Windows `Starhive.exe` 文件锁阻塞 NSIS 替换。 */
  onBeforeInstall?: () => Promise<void> | void
  /** 测试可注入假 `electron-updater` 模块。 */
  loadAutoUpdater?: () => Promise<AutoUpdater | null>
  /** macOS 无证书自更新引擎所需运行时上下文。 */
  platform?: NodeJS.Platform
  arch?: string
  currentVersion?: string
  userDataDir?: string
  execPath?: string
  owner?: string
  repo?: string
  exitApp?: () => void
  /** 自动检查更新初始延迟与周期（毫秒）。 */
  initialDelayMs?: number
  checkIntervalMs?: number
  /** 测试可注入签名检查与 macOS 自更新构造器。 */
  isDeveloperIdSigned?: (appBundlePath: string) => Promise<boolean>
  macSelfUpdaterFactory?: typeof createMacSelfUpdater
}

async function defaultLoadAutoUpdater(): Promise<AutoUpdater | null> {
  const mod = (await import('electron-updater')) as {
    autoUpdater?: AutoUpdater
    default?: { autoUpdater?: AutoUpdater }
  }
  return mod.autoUpdater ?? mod.default?.autoUpdater ?? null
}

/**
 * 桌面客户端更新控制器：
 * - Windows 与已获 Apple Developer ID 签名的 macOS 走标准 `electron-updater`；
 * - 无 Apple 开发者证书 / ad-hoc 签名的 macOS 自动切换到 `macSelfUpdater`（SHA-512 校验 + 原子替换重启）；
 * - 支持启动后自动静默检查与后台定期轮询，状态实时推送到主窗口渲染层。
 */
export function createDesktopUpdater(options: DesktopUpdaterOptions): DesktopUpdaterController {
  let state: DesktopUpdateState = { status: 'idle' }
  let initialized = false
  let updaterInstance: AutoUpdater | null = null
  let macSelfUpdater: MacSelfUpdaterController | null = null
  let initialTimer: NodeJS.Timeout | null = null
  let intervalTimer: NodeJS.Timeout | null = null

  const updateState = (next: DesktopUpdateState): DesktopUpdateState => {
    state = next
    options.onStateChange(next)
    return next
  }

  const canUseMacSelfUpdater = (): boolean =>
    options.platform === 'darwin' &&
    options.loadAutoUpdater === undefined &&
    typeof options.currentVersion === 'string' &&
    typeof options.userDataDir === 'string' &&
    typeof options.execPath === 'string' &&
    typeof options.exitApp === 'function'

  const ensureInit = async (): Promise<'electron' | 'mac-self' | 'none'> => {
    if (!options.isPackaged) return 'none'
    if (initialized) {
      if (macSelfUpdater !== null) return 'mac-self'
      if (updaterInstance !== null) return 'electron'
      return 'none'
    }
    initialized = true

    if (canUseMacSelfUpdater()) {
      const bundlePath = resolveMacAppBundlePath(options.execPath!)
      const checkSigned = options.isDeveloperIdSigned ?? isDeveloperIdSignedMacApp
      const developerSigned = bundlePath !== null ? await checkSigned(bundlePath) : false
      if (!developerSigned) {
        const factory = options.macSelfUpdaterFactory ?? createMacSelfUpdater
        macSelfUpdater = factory({
          currentVersion: options.currentVersion!,
          arch: options.arch ?? process.arch,
          userDataDir: options.userDataDir!,
          execPath: options.execPath!,
          ...(options.owner !== undefined ? { owner: options.owner } : {}),
          ...(options.repo !== undefined ? { repo: options.repo } : {}),
          onStateChange: next => {
            state = next
            options.onStateChange(next)
          },
          ...(options.onBeforeInstall !== undefined
            ? { onBeforeInstall: options.onBeforeInstall }
            : {}),
          exitApp: options.exitApp!,
        })
        return 'mac-self'
      }
    }

    try {
      const loader = options.loadAutoUpdater ?? defaultLoadAutoUpdater
      const autoUpdater = await loader()
      if (autoUpdater === null) {
        updateState({ status: 'error', error: 'electron-updater autoUpdater export unavailable' })
        return 'none'
      }
      updaterInstance = autoUpdater
      autoUpdater.autoDownload = true
      autoUpdater.autoInstallOnAppQuit = true
      autoUpdater.on('checking-for-update', () => updateState({ status: 'checking' }))
      autoUpdater.on('update-available', (info: unknown) => {
        const version = (info as { version?: string })?.version
        updateState({
          status: 'available',
          ...(version !== undefined ? { version } : {}),
        })
      })
      autoUpdater.on('update-not-available', () => updateState({ status: 'idle' }))
      autoUpdater.on('download-progress', (p: unknown) => {
        const percent = Number((p as { percent?: number })?.percent ?? 0)
        updateState({
          status: 'downloading',
          ...(state.version !== undefined ? { version: state.version } : {}),
          progress: Math.round(percent),
        })
      })
      autoUpdater.on('update-downloaded', (info: unknown) => {
        const version = (info as { version?: string })?.version
        updateState({
          status: 'downloaded',
          ...(version !== undefined ? { version } : {}),
          progress: 100,
        })
      })
      autoUpdater.on('error', (err: unknown) => {
        updateState({
          status: 'error',
          error: err instanceof Error ? err.message : String(err),
        })
      })
      return 'electron'
    } catch (error) {
      updateState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
      return 'none'
    }
  }

  const checkForUpdates = async (): Promise<DesktopUpdateState> => {
    const engine = await ensureInit()
    if (engine === 'mac-self' && macSelfUpdater !== null) {
      return macSelfUpdater.checkForUpdates()
    }
    if (engine !== 'electron' || updaterInstance === null) return state
    try {
      updateState({ status: 'checking' })
      await updaterInstance.checkForUpdates()
      return state
    } catch (error) {
      return updateState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
    }
  }

  const runBackgroundCheck = (): void => {
    if (
      state.status === 'checking' ||
      state.status === 'downloading' ||
      state.status === 'downloaded'
    ) {
      return
    }
    void checkForUpdates()
  }

  const stopAutoCheck = (): void => {
    if (initialTimer !== null) {
      clearTimeout(initialTimer)
      initialTimer = null
    }
    if (intervalTimer !== null) {
      clearInterval(intervalTimer)
      intervalTimer = null
    }
  }

  return {
    getState: () => (macSelfUpdater !== null ? macSelfUpdater.getState() : state),
    checkForUpdates,
    async installAndRestart(): Promise<void> {
      stopAutoCheck()
      if (macSelfUpdater !== null) {
        await macSelfUpdater.installAndRestart()
        return
      }
      if (updaterInstance === null || state.status !== 'downloaded') return
      await options.onBeforeInstall?.()
      updaterInstance.quitAndInstall(false, true)
    },
    startAutoCheck(): void {
      if (!options.isPackaged) return
      stopAutoCheck()
      const delay = options.initialDelayMs ?? DEFAULT_INITIAL_CHECK_DELAY_MS
      const interval = options.checkIntervalMs ?? DEFAULT_CHECK_INTERVAL_MS
      initialTimer = setTimeout(() => {
        initialTimer = null
        runBackgroundCheck()
      }, delay)
      initialTimer.unref()
      intervalTimer = setInterval(runBackgroundCheck, interval)
      intervalTimer.unref()
    },
    stopAutoCheck,
  }
}
