import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getClientBridge, type DesktopUpdateState } from '../lib/clientBridge'
import { isNewerSemver } from '../locales/core'

export interface UseDesktopClientUpdateResult {
  isDesktop: boolean
  appVersion: string | undefined
  updateState: DesktopUpdateState
  checkForUpdates: () => Promise<DesktopUpdateState>
  installUpdate: () => Promise<void>
}

/** 仅当目标版本严格大于客户端当前版本时才保留待更新/下载状态，防止降级或同版本误提示。 */
export function filterDesktopUpdateState(
  state: DesktopUpdateState,
  currentVersion: string | undefined,
): DesktopUpdateState {
  if (
    state.status !== 'available' &&
    state.status !== 'downloading' &&
    state.status !== 'downloaded'
  ) {
    return state
  }
  if (currentVersion === undefined) return state
  if (!isNewerSemver(state.version, currentVersion)) {
    return { status: 'idle' }
  }
  return state
}

/**
 * 订阅 Electron 桌面客户端自动更新状态：
 * - 初始化同步主进程最新更新状态与客户端版本号；
 * - 当新版本后台下载完成（`downloaded`）且严格高于当前客户端版本时，弹出更新提示；
 * - 浏览器环境自动为空操作。
 */
export function useDesktopClientUpdate(
  showToast?: (message: string, actionLabel?: string, action?: () => void) => void,
): UseDesktopClientUpdateResult {
  const bridge = useMemo(() => getClientBridge(), [])
  const isDesktop = bridge.kind === 'desktop' && bridge.supportsNativeUpdates
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined)
  const [rawUpdateState, setRawUpdateState] = useState<DesktopUpdateState>({ status: 'idle' })
  const notifiedVersionRef = useRef<string | null>(null)
  const showToastRef = useRef(showToast)
  showToastRef.current = showToast

  const updateState = useMemo(
    () => filterDesktopUpdateState(rawUpdateState, appVersion),
    [rawUpdateState, appVersion],
  )

  const installUpdate = useCallback(async (): Promise<void> => {
    if (!isDesktop) return
    await bridge.installUpdate()
    const nextVer = await bridge.getAppVersion().catch(() => undefined)
    if (nextVer !== undefined) setAppVersion(nextVer)
  }, [bridge, isDesktop])

  const checkForUpdates = useCallback(async (): Promise<DesktopUpdateState> => {
    if (!isDesktop) return { status: 'idle' }
    const next = await bridge.checkForUpdates()
    setRawUpdateState(next)
    return filterDesktopUpdateState(next, appVersion)
  }, [appVersion, bridge, isDesktop])

  useEffect(() => {
    if (!isDesktop) return
    let active = true

    const handleState = (next: DesktopUpdateState): void => {
      if (!active) return
      setRawUpdateState(next)
    }

    void bridge.getAppVersion().then(ver => {
      if (active) setAppVersion(ver)
    })
    void bridge.getUpdateState().then(handleState)
    const unsubscribe = bridge.onUpdateState(handleState)

    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge, isDesktop])

  useEffect(() => {
    if (!isDesktop || appVersion === undefined || updateState.status !== 'downloaded') return
    const key = `${updateState.mode ?? 'shell'}:${updateState.version ?? 'latest'}`
    if (notifiedVersionRef.current === key) return
    notifiedVersionRef.current = key
    const label = updateState.version ? `v${updateState.version}` : '新版本'
    if (updateState.mode === 'hot') {
      showToastRef.current?.(`桌面客户端 ${label} 热更新已就绪`, '立即热更新', () => {
        void bridge.installUpdate()
      })
    } else {
      showToastRef.current?.(`桌面客户端 ${label} 已下载就绪`, '立即重启更新', () => {
        void bridge.installUpdate()
      })
    }
  }, [appVersion, bridge, isDesktop, updateState])

  return {
    isDesktop,
    appVersion,
    updateState,
    checkForUpdates,
    installUpdate,
  }
}
