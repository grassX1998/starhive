import type { AutoUpdater } from 'electron-updater'

import type { DesktopUpdateState } from './types.js'

export interface DesktopUpdaterController {
  getState(): DesktopUpdateState
  checkForUpdates(): Promise<DesktopUpdateState>
  installAndRestart(): Promise<void>
}

export interface DesktopUpdaterOptions {
  isPackaged: boolean
  onStateChange: (state: DesktopUpdateState) => void
  /** 安装更新重启前先优雅关闭内置 host / 隧道，避免 Windows `Starhive.exe` 文件锁阻塞 NSIS 替换。 */
  onBeforeInstall?: () => Promise<void> | void
  /** 测试可注入假 `electron-updater` 模块。 */
  loadAutoUpdater?: () => Promise<AutoUpdater | null>
}

async function defaultLoadAutoUpdater(): Promise<AutoUpdater | null> {
  const mod = (await import('electron-updater')) as {
    autoUpdater?: AutoUpdater
    default?: { autoUpdater?: AutoUpdater }
  }
  return mod.autoUpdater ?? mod.default?.autoUpdater ?? null
}

/**
 * 封装 `electron-updater`（对接统一 GitHub Releases 的 `latest-mac.yml` / `latest.yml`）：
 * - 兼容 CJS→ESM 互操作（`mod.autoUpdater ?? mod.default?.autoUpdater`）；
 * - 开发态（未打包）自动降级为空操作；
 * - 状态变更实时推送至主窗口渲染层；安装前先停止内置 `desktop-host`。
 */
export function createDesktopUpdater(options: DesktopUpdaterOptions): DesktopUpdaterController {
  let state: DesktopUpdateState = { status: 'idle' }
  let initialized = false
  let updaterInstance: AutoUpdater | null = null

  const updateState = (next: DesktopUpdateState): DesktopUpdateState => {
    state = next
    options.onStateChange(next)
    return next
  }

  const ensureInit = async (): Promise<AutoUpdater | null> => {
    if (!options.isPackaged) return null
    if (initialized) return updaterInstance
    initialized = true
    try {
      const loader = options.loadAutoUpdater ?? defaultLoadAutoUpdater
      const autoUpdater = await loader()
      if (autoUpdater === null) {
        updateState({ status: 'error', error: 'electron-updater autoUpdater export unavailable' })
        return null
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
      return autoUpdater
    } catch (error) {
      updateState({
        status: 'error',
        error: error instanceof Error ? error.message : String(error),
      })
      return null
    }
  }

  return {
    getState: () => state,
    async checkForUpdates(): Promise<DesktopUpdateState> {
      const autoUpdater = await ensureInit()
      if (autoUpdater === null) return state
      try {
        updateState({ status: 'checking' })
        await autoUpdater.checkForUpdates()
        return state
      } catch (error) {
        return updateState({
          status: 'error',
          error: error instanceof Error ? error.message : String(error),
        })
      }
    },
    async installAndRestart(): Promise<void> {
      if (updaterInstance === null || state.status !== 'downloaded') return
      await options.onBeforeInstall?.()
      updaterInstance.quitAndInstall(false, true)
    },
  }
}
