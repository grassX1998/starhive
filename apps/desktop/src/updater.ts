import type { AutoUpdater } from 'electron-updater'

import type { DesktopBundleUpdaterController } from './bundleManager.js'
import {
  createMacSelfUpdater,
  isDeveloperIdSignedMacApp,
  resolveMacAppBundlePath,
  type MacSelfUpdaterController,
} from './macSelfUpdater.js'
import type { DesktopUpdateState } from './types.js'
import { compareSemverStrict } from './updateUtils.js'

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
  /** 可选纯 JS 业务包热更新引擎（优先尝试热更新，仅在不兼容当前壳时回退整包更新）。 */
  bundleUpdater?: DesktopBundleUpdaterController
  /** 受信 Ed25519 公钥：非空时整包自更新器也强制验签（防止 404 降级至未签名更新）。 */
  trustedPublicKeys?: readonly string[]
  /** 可选 fetch 实现（主进程注入隔离 updater partition + 代理共享 fetch）。 */
  fetchImpl?: typeof fetch
  /** 返回当前更新实际出网方式标签（发布源代理 / 系统代理 / 直连）。 */
  describeRoute?: () => string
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
  let activeSource: 'bundle' | 'shell' = 'shell'
  let initPromise: Promise<'electron' | 'mac-self' | 'none'> | null = null
  let updaterInstance: AutoUpdater | null = null
  let macSelfUpdater: MacSelfUpdaterController | null = null
  let initialTimer: NodeJS.Timeout | null = null
  let intervalTimer: NodeJS.Timeout | null = null

  const updateState = (next: DesktopUpdateState): DesktopUpdateState => {
    state = next
    options.onStateChange(next)
    return next
  }

  const effectiveTrustedKeys =
    options.trustedPublicKeys ?? options.bundleUpdater?.trustedPublicKeys ?? []

  const getShellState = (): DesktopUpdateState =>
    macSelfUpdater !== null ? macSelfUpdater.getState() : state

  const getCurrentState = (): DesktopUpdateState => {
    if (activeSource === 'bundle' && options.bundleUpdater !== undefined) {
      return options.bundleUpdater.getState()
    }
    return getShellState()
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
    if (macSelfUpdater !== null) return 'mac-self'
    if (updaterInstance !== null) return 'electron'
    if (initPromise !== null) return initPromise

    const runInit = async (): Promise<'electron' | 'mac-self' | 'none'> => {
      if (canUseMacSelfUpdater()) {
        try {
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
              ...(effectiveTrustedKeys.length > 0 ? { trustedPublicKeys: effectiveTrustedKeys } : {}),
              ...(options.fetchImpl !== undefined ? { fetchImpl: options.fetchImpl } : {}),
              ...(options.describeRoute !== undefined ? { describeRoute: options.describeRoute } : {}),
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
        } catch (error) {
          updateState({
            status: 'error',
            error: error instanceof Error ? error.message : String(error),
          })
          return 'none'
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
        const isNewerThanCurrent = (version: string | undefined): boolean => {
          if (options.currentVersion === undefined) return true
          if (version === undefined) return false
          const cmp = compareSemverStrict(version, options.currentVersion)
          return cmp !== null && cmp > 0
        }
        autoUpdater.on('checking-for-update', () => updateState({ status: 'checking' }))
        autoUpdater.on('update-available', (info: unknown) => {
          const version = (info as { version?: string })?.version
          if (!isNewerThanCurrent(version)) {
            updateState({ status: 'idle' })
            return
          }
          updateState({
            status: 'available',
            ...(version !== undefined ? { version } : {}),
          })
        })
        autoUpdater.on('update-not-available', () => updateState({ status: 'idle' }))
        autoUpdater.on('download-progress', (p: unknown) => {
          if (state.status !== 'available' && state.status !== 'downloading') return
          const percent = Number((p as { percent?: number })?.percent ?? 0)
          updateState({
            status: 'downloading',
            ...(state.version !== undefined ? { version: state.version } : {}),
            progress: Math.round(percent),
          })
        })
        autoUpdater.on('update-downloaded', (info: unknown) => {
          const version = (info as { version?: string })?.version
          if (!isNewerThanCurrent(version)) {
            updateState({ status: 'idle' })
            return
          }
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

    initPromise = runInit().finally(() => {
      initPromise = null
    })
    return initPromise
  }

  const checkForUpdates = async (): Promise<DesktopUpdateState> => {
    if (!options.isPackaged) return getCurrentState()

    // 若整包更新器已有已下载待安装或正在安装的版本，直接复推状态并返回，不覆写为 checking。
    const preShellState = getShellState()
    if (
      activeSource === 'shell' &&
      (preShellState.status === 'downloaded' || preShellState.status === 'installing')
    ) {
      options.onStateChange(preShellState)
      return preShellState
    }

    // 1. 优先尝试跨平台纯 JS 热更新包（免下载 mac/win 安装包、秒级原地切换）
    let fellBackFromBundle = false
    if (options.bundleUpdater !== undefined) {
      activeSource = 'bundle'
      const outcome = await options.bundleUpdater.checkAndDownload()
      if (
        outcome.kind === 'up-to-date' ||
        outcome.kind === 'downloaded' ||
        outcome.kind === 'error'
      ) {
        const bundleState = options.bundleUpdater.getState()
        if (outcome.kind === 'downloaded') options.onStateChange(bundleState)
        return bundleState
      }
      // requires-shell-update 或 unavailable：无缝回退到整包壳更新器并同步一次当前壳状态
      activeSource = 'shell'
      fellBackFromBundle = true
      const currentShell = getShellState()
      if (currentShell.status === 'downloaded') {
        options.onStateChange(currentShell)
        return currentShell
      }
      options.onStateChange(currentShell)
    }

    // 2. 整包壳更新（Windows NSIS / macOS Developer ID / macOS 无证书自更新）
    const engine = await ensureInit()
    if (engine === 'mac-self' && macSelfUpdater !== null) {
      const macState = await macSelfUpdater.checkForUpdates()
      if (fellBackFromBundle) options.onStateChange(macState)
      return macState
    }
    if (engine !== 'electron' || updaterInstance === null) {
      if (fellBackFromBundle) options.onStateChange(state)
      return state
    }
    if (state.status === 'downloaded') {
      options.onStateChange(state)
      return state
    }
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
    const current = getCurrentState()
    if (
      current.status === 'checking' ||
      current.status === 'downloading' ||
      current.status === 'downloaded' ||
      current.status === 'installing'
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
    getState: getCurrentState,
    checkForUpdates,
    async installAndRestart(): Promise<void> {
      if (options.bundleUpdater?.hasDownloadedUpdate()) {
        activeSource = 'bundle'
        await options.bundleUpdater.applyDownloadedBundle()
        return
      }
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
