import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import { getClientBridge, type DesktopUpdateState } from '../lib/clientBridge'

export interface UseDesktopClientUpdateResult {
  isDesktop: boolean
  appVersion: string | undefined
  updateState: DesktopUpdateState
  checkForUpdates: () => Promise<DesktopUpdateState>
  installUpdate: () => Promise<void>
}

/**
 * 订阅 Electron 桌面客户端自动更新状态：
 * - 初始化同步主进程最新更新状态与客户端版本号；
 * - 当新版本后台下载完成（`downloaded`）时，自动弹出带「立即重启更新」动作按钮的提示；
 * - 浏览器环境自动为空操作。
 */
export function useDesktopClientUpdate(
  showToast?: (message: string, actionLabel?: string, action?: () => void) => void,
): UseDesktopClientUpdateResult {
  const bridge = useMemo(() => getClientBridge(), [])
  const isDesktop = bridge.kind === 'desktop' && bridge.supportsNativeUpdates
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined)
  const [updateState, setUpdateState] = useState<DesktopUpdateState>({ status: 'idle' })
  const notifiedVersionRef = useRef<string | null>(null)
  const showToastRef = useRef(showToast)
  showToastRef.current = showToast

  const installUpdate = useCallback(async (): Promise<void> => {
    if (!isDesktop) return
    await bridge.installUpdate()
    const nextVer = await bridge.getAppVersion().catch(() => undefined)
    if (nextVer !== undefined) setAppVersion(nextVer)
  }, [bridge, isDesktop])

  const checkForUpdates = useCallback(async (): Promise<DesktopUpdateState> => {
    if (!isDesktop) return { status: 'idle' }
    const next = await bridge.checkForUpdates()
    setUpdateState(next)
    return next
  }, [bridge, isDesktop])

  useEffect(() => {
    if (!isDesktop) return
    let active = true

    const handleState = (next: DesktopUpdateState): void => {
      if (!active) return
      setUpdateState(next)
      if (next.status === 'downloaded') {
        const key = `${next.mode ?? 'shell'}:${next.version ?? 'latest'}`
        if (notifiedVersionRef.current !== key) {
          notifiedVersionRef.current = key
          const label = next.version ? `v${next.version}` : '新版本'
          if (next.mode === 'hot') {
            showToastRef.current?.(`桌面客户端 ${label} 热更新已就绪`, '立即热更新', () => {
              void bridge.installUpdate()
            })
          } else {
            showToastRef.current?.(`桌面客户端 ${label} 已下载就绪`, '立即重启更新', () => {
              void bridge.installUpdate()
            })
          }
        }
      }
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

  return {
    isDesktop,
    appVersion,
    updateState,
    checkForUpdates,
    installUpdate,
  }
}
