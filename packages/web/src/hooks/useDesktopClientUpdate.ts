import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

import {
  getClientBridge,
  type AutoUpdatePolicy,
  type ClientHostKind,
  type DesktopUpdateState,
} from '../lib/clientBridge'
import { isNewerSemver } from '../locales/core'

export interface UseNativeClientUpdateResult {
  hostKind: ClientHostKind
  supportsNativeUpdates: boolean
  appVersion: string | undefined
  shellVersion: string | undefined
  bundleSource: 'builtin' | 'bundle' | undefined
  updateState: DesktopUpdateState
  checkForUpdates: () => Promise<DesktopUpdateState>
  installUpdate: () => Promise<void>
  setAutoUpdatePolicy: (policy: AutoUpdatePolicy) => Promise<DesktopUpdateState>
  dismissUpdateVersion: (version: string) => Promise<DesktopUpdateState>
}

export interface UseDesktopClientUpdateResult {
  isDesktop: boolean
  appVersion: string | undefined
  updateState: DesktopUpdateState
  checkForUpdates: () => Promise<DesktopUpdateState>
  installUpdate: () => Promise<void>
}

/** 仅当目标版本严格大于客户端当前版本时才保留待更新/下载/安装状态，防止降级或同版本误提示。 */
export function filterDesktopUpdateState(
  state: DesktopUpdateState,
  currentVersion: string | undefined,
): DesktopUpdateState {
  if (
    state.status !== 'available' &&
    state.status !== 'downloading' &&
    state.status !== 'downloaded' &&
    state.status !== 'installing'
  ) {
    return state
  }
  if (currentVersion === undefined) return state
  if (!isNewerSemver(state.version, currentVersion)) {
    return {
      status: 'idle',
      ...(state.policy !== undefined ? { policy: state.policy } : {}),
      ...(state.dismissedVersion !== undefined
        ? { dismissedVersion: state.dismissedVersion }
        : {}),
    }
  }
  return state
}

/**
 * 共享原生客户端自动更新 Hook（同时支持 Electron 桌面端与 Android 原生壳）：
 * - 初始化同步宿主最新更新状态、自动下载策略与客户端版本号；
 * - 订阅 `onUpdateState` 实时接收后台静默检查、流式下载进度与安装状态推送；
 * - 浏览器环境自动为空操作。
 */
export function useNativeClientUpdate(): UseNativeClientUpdateResult {
  const bridge = useMemo(() => getClientBridge(), [])
  const supportsNativeUpdates = bridge.supportsNativeUpdates
  const [appVersion, setAppVersion] = useState<string | undefined>(undefined)
  const [shellVersion, setShellVersion] = useState<string | undefined>(undefined)
  const [bundleSource, setBundleSource] = useState<'builtin' | 'bundle' | undefined>(undefined)
  const [rawUpdateState, setRawUpdateState] = useState<DesktopUpdateState>({ status: 'idle' })

  const updateState = useMemo(
    () => filterDesktopUpdateState(rawUpdateState, appVersion),
    [rawUpdateState, appVersion],
  )

  const installUpdate = useCallback(async (): Promise<void> => {
    if (!supportsNativeUpdates) return
    await bridge.installUpdate()
    const nextInfo = await bridge.getVersionInfo().catch(() => undefined)
    if (nextInfo !== undefined) {
      if (nextInfo.version !== undefined) setAppVersion(nextInfo.version)
      if (nextInfo.shellVersion !== undefined) setShellVersion(nextInfo.shellVersion)
      if (nextInfo.bundleSource !== undefined) setBundleSource(nextInfo.bundleSource)
    }
  }, [bridge, supportsNativeUpdates])

  const checkForUpdates = useCallback(async (): Promise<DesktopUpdateState> => {
    if (!supportsNativeUpdates) return { status: 'idle' }
    setRawUpdateState(prev => ({
      ...prev,
      status: 'checking',
      error: undefined,
    }))
    try {
      const next = await bridge.checkForUpdates()
      setRawUpdateState(next)
      return filterDesktopUpdateState(next, appVersion)
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error)
      const errState: DesktopUpdateState = {
        ...rawUpdateState,
        status: 'error',
        error: msg,
      }
      setRawUpdateState(errState)
      return errState
    }
  }, [appVersion, bridge, rawUpdateState, supportsNativeUpdates])

  const setAutoUpdatePolicy = useCallback(
    async (policy: AutoUpdatePolicy): Promise<DesktopUpdateState> => {
      if (!supportsNativeUpdates) return { status: 'idle', policy }
      const next = await bridge.setAutoUpdatePolicy(policy)
      setRawUpdateState(prev => ({ ...prev, ...next, policy: next.policy ?? policy }))
      return next
    },
    [bridge, supportsNativeUpdates],
  )

  const dismissUpdateVersion = useCallback(
    async (version: string): Promise<DesktopUpdateState> => {
      if (!supportsNativeUpdates) return { status: 'idle', dismissedVersion: version }
      const next = await bridge.dismissUpdateVersion(version)
      setRawUpdateState(prev => ({
        ...prev,
        ...next,
        dismissedVersion: next.dismissedVersion ?? version,
      }))
      return next
    },
    [bridge, supportsNativeUpdates],
  )

  useEffect(() => {
    if (!supportsNativeUpdates) return
    let active = true

    const handleState = (next: DesktopUpdateState): void => {
      if (!active) return
      setRawUpdateState(next)
    }

    void bridge.getVersionInfo().then(info => {
      if (!active) return
      setAppVersion(info.version)
      setShellVersion(info.shellVersion)
      setBundleSource(info.bundleSource)
    })
    void bridge.getUpdateState().then(handleState)
    const unsubscribe = bridge.onUpdateState(handleState)

    return () => {
      active = false
      unsubscribe()
    }
  }, [bridge, supportsNativeUpdates])

  return {
    hostKind: bridge.kind,
    supportsNativeUpdates,
    appVersion,
    shellVersion,
    bundleSource,
    updateState,
    checkForUpdates,
    installUpdate,
    setAutoUpdatePolicy,
    dismissUpdateVersion,
  }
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
  const { hostKind, supportsNativeUpdates, appVersion, updateState, checkForUpdates, installUpdate } =
    useNativeClientUpdate()
  const isDesktop = hostKind === 'desktop' && supportsNativeUpdates
  const notifiedVersionRef = useRef<string | null>(null)
  const showToastRef = useRef(showToast)
  showToastRef.current = showToast

  useEffect(() => {
    if (!isDesktop || appVersion === undefined || updateState.status !== 'downloaded') return
    const key = `${updateState.mode ?? 'shell'}:${updateState.version ?? 'latest'}`
    if (notifiedVersionRef.current === key) return
    notifiedVersionRef.current = key
    const label = updateState.version ? `v${updateState.version}` : '新版本'
    if (updateState.mode === 'hot') {
      showToastRef.current?.(`桌面客户端 ${label} 热更新已就绪`, '立即热更新', () => {
        void installUpdate()
      })
    } else {
      showToastRef.current?.(`桌面客户端 ${label} 已下载就绪`, '立即重启更新', () => {
        void installUpdate()
      })
    }
  }, [appVersion, installUpdate, isDesktop, updateState])

  return {
    isDesktop,
    appVersion,
    updateState,
    checkForUpdates: isDesktop ? checkForUpdates : async () => ({ status: 'idle' }),
    installUpdate: isDesktop ? installUpdate : async () => undefined,
  }
}
