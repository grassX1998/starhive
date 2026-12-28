import type { DeviceSummary, UpdateRecord } from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from 'react'

import { ApiClient, isApiError } from '../api/client'
import type { TerminalRuntime } from '../components/project/terminalTab'
import { findSessionByKey } from '../components/shell/appHelpers'
import type { ConnectionEvent, SocketFactory } from '../conn/types'
import { UiConnection, defaultSocketFactory } from '../conn/UiConnection'
import {
  isUpdateStaleForDevice,
  networkErrorText,
  terminalClosedText,
  terminalFailureText,
  updateHeadline,
} from '../copy'
import { getClientBridge } from '../lib/clientBridge'
import type { Action, AppState } from '../state/appState'
import type { WorkspaceV2Action, WorkspaceV2State } from '../state/workspaceState'
import {
  DESKTOP_BOOTSTRAP_RETRY_BASE_MS,
  DESKTOP_BOOTSTRAP_RETRY_MAX_MS,
  INITIAL_BOOTSTRAP_RETRY,
  RECONNECT_AUTH_PROBE_MIN_INTERVAL_MS,
  clearAllClientCaches,
  hasActiveGatewayUpdate,
  hydrateBootstrapMetaFromCache,
  isManagedShell,
  isTerminalUpdateStatus,
  isTransientDesktopBootstrapError,
  persistDevicesSnapshot,
  persistProjectsSnapshot,
  syncCacheWorkspaceFromGateway,
  updateNotifyKey,
  type BootstrapRetryState,
} from './connectionHelpers'

export type { BootstrapRetryState }

export interface UseAppConnectionParams {
  api: ApiClient
  auth: AppState['auth']
  clientMode?: 'unpaired' | 'paired' | 'attached' | undefined
  createSocket?: SocketFactory
  reconnectBaseMs?: number
  bootstrapRetryBaseMs?: number
  now: () => number
  stateRef: MutableRefObject<AppState>
  wsRef: MutableRefObject<WorkspaceV2State>
  connectionRef: MutableRefObject<UiConnection | null>
  connGenRef: MutableRefObject<number>
  dispatch: Dispatch<Action>
  wsDispatch: Dispatch<WorkspaceV2Action>
  setTerminalRuntime: Dispatch<SetStateAction<Record<string, TerminalRuntime>>>
  showToast: (message: string, actionLabel?: string, action?: () => void) => void
  clearMenu: () => void
}

export function useAppConnection(params: UseAppConnectionParams) {
  const {
    api,
    auth,
    clientMode,
    createSocket,
    reconnectBaseMs,
    bootstrapRetryBaseMs,
    now,
    stateRef,
    wsRef,
    connectionRef,
    connGenRef,
    dispatch,
    wsDispatch,
    setTerminalRuntime,
    showToast,
    clearMenu,
  } = params

  const [connection, setConnection] = useState<UiConnection | null>(null)
  const [loginError, setLoginError] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [bootstrapRetry, setBootstrapRetry] = useState<BootstrapRetryState>(INITIAL_BOOTSTRAP_RETRY)
  const retryBootstrapRef = useRef<(() => void) | null>(null)
  const notifiedRef = useRef(new Set<string>())
  const updatesBootstrappedRef = useRef(false)
  const inFlightSessions = useRef(new Set<string>())
  const lastAuthProbeAtRef = useRef(0)
  const authProbeInFlightRef = useRef(false)

  const probeAuthOnReconnectFailed = useCallback((): void => {
    if (authProbeInFlightRef.current) return
    const nowMs = Date.now()
    if (nowMs - lastAuthProbeAtRef.current < RECONNECT_AUTH_PROBE_MIN_INTERVAL_MS) return
    lastAuthProbeAtRef.current = nowMs
    authProbeInFlightRef.current = true
    void api
      .getGatewayInfo()
      .catch(() => undefined)
      .finally(() => {
        authProbeInFlightRef.current = false
      })
  }, [api])

  const loadProjects = useCallback(
    (gen: number): void => {
      const conn = connectionRef.current
      if (conn === null || !conn.isOpen) return
      wsDispatch({ type: 'projects-load-start', connectionGen: gen })
      void api
        .listProjects()
        .then(result => {
          if (connGenRef.current !== gen) return
          const pushSeq = wsRef.current.pushSeq
          if (result.supported) {
            wsDispatch({
              type: 'projects-loaded',
              connectionGen: gen,
              pushSeq,
              projects: result.projects,
            })
            persistProjectsSnapshot(result.projects)
          } else {
            wsDispatch({ type: 'projects-unsupported', connectionGen: gen, pushSeq })
          }
        })
        .catch(() => {
          if (connGenRef.current !== gen) return
          wsDispatch({ type: 'projects-load-failed', connectionGen: gen })
        })
    },
    [api, connGenRef, connectionRef, wsDispatch, wsRef],
  )

  const refreshSessions = useCallback(
    async (device: DeviceSummary, force: boolean): Promise<void> => {
      if (device.status !== 'online') return
      if (inFlightSessions.current.has(device.deviceId)) return
      const freshness = wsRef.current.sessions[device.deviceId]?.freshness
      if (!force && freshness === 'fresh') return
      inFlightSessions.current.add(device.deviceId)
      try {
        const result = await api.listSessions(device.deviceId)
        wsDispatch({ type: 'sessions', deviceId: device.deviceId, sessions: result.sessions })
      } catch {
        // 离线/暂不可用时不打扰用户；恢复后由 device.status 再次触发。
      } finally {
        inFlightSessions.current.delete(device.deviceId)
      }
    },
    [api, wsDispatch, wsRef],
  )

  const refreshOnline = useCallback(
    (devices: DeviceSummary[], force: boolean): void => {
      for (const device of devices) {
        if (device.status === 'online') void refreshSessions(device, force)
      }
    },
    [refreshSessions],
  )

  const refreshMeta = useCallback((): void => {
    void api.getGatewayInfo().then(info => { syncCacheWorkspaceFromGateway(info); dispatch({ type: 'gateway-info', info }) }).catch(() => undefined)
    void api.listUpdates({ limit: 100 }).then(result => {
      for (const update of result.updates) {
        if (isTerminalUpdateStatus(update.status)) notifiedRef.current.add(updateNotifyKey(update))
      }
      updatesBootstrappedRef.current = true
      dispatch({ type: 'updates', updates: result.updates })
      dispatch({ type: 'gateway-updating', value: hasActiveGatewayUpdate(result.updates) })
    }).catch(() => undefined)
    void api.listArtifacts().then(result => dispatch({ type: 'artifacts', artifacts: result.artifacts })).catch(() => undefined)
  }, [api, dispatch])

  const handleUnauthorized = useCallback(() => {
    connectionRef.current?.dispose()
    connectionRef.current = null
    setConnection(null)
    dispatch({ type: 'auth', auth: 'login', expired: true })
    setLoginError('')
  }, [connectionRef, dispatch])

  useEffect(() => {
    api.setUnauthorizedHandler(handleUnauthorized)
    return () => api.setUnauthorizedHandler(undefined)
  }, [api, handleUnauthorized])

  useEffect(() => {
    let disposed = false
    let succeeded = false
    let inFlight = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    let attempt = 0
    const retryBaseMs = bootstrapRetryBaseMs ?? DESKTOP_BOOTSTRAP_RETRY_BASE_MS

    const bootstrap = async (): Promise<void> => {
      // mesh.v1：`starhive web open` 携带 #login_ticket=<ticket> 时自动核销并立刻清除 URL hash。
      if (typeof window !== 'undefined' && window.location.hash.startsWith('#login_ticket=')) {
        const ticket = decodeURIComponent(window.location.hash.slice('#login_ticket='.length))
        try {
          window.history.replaceState(null, '', `${window.location.pathname}${window.location.search}`)
        } catch {
          // ignore
        }
        if (ticket.length > 0) {
          await api.loginWithTicket(ticket).catch(() => undefined)
        }
      }
      const [result, gwInfo] = await Promise.all([
        api.getDevices(),
        api.getGatewayInfo().catch(() => undefined),
      ])
      if (disposed) return
      succeeded = true
      setBootstrapRetry(INITIAL_BOOTSTRAP_RETRY)
      // 先写入 gatewayInfo（含 clientMode）再切换 authed，彻底杜绝未配对客户端闪现工作台。
      syncCacheWorkspaceFromGateway(gwInfo)
      dispatch({ type: 'gateway-info', info: gwInfo })
      dispatch({ type: 'auth', auth: 'authed' })
      dispatch({ type: 'devices', devices: result.devices })
      wsDispatch({ type: 'devices', devices: result.devices })
      persistDevicesSnapshot(result.devices)
      if (gwInfo?.clientMode !== 'unpaired') {
        refreshMeta()
        refreshOnline(result.devices, true)
      }
    }

    const runBootstrap = (): void => {
      if (disposed || succeeded || inFlight) return
      inFlight = true
      if (attempt > 0) {
        setBootstrapRetry(prev => ({ ...prev, retrying: true, nextRetryAt: null }))
      }
      void bootstrap()
        .catch((error: unknown) => {
          if (disposed) return
          if (isApiError(error) && error.status === 401) {
            dispatch({ type: 'auth', auth: 'login', expired: true })
            return
          }
          // 桌面壳 / Android 宿主冷启动或重启期间返回 502/503/网络错误时退避重试，避免误踢回密码登录页。
          if (isManagedShell() && isTransientDesktopBootstrapError(error)) {
            const delay = Math.min(DESKTOP_BOOTSTRAP_RETRY_MAX_MS, retryBaseMs * 2 ** Math.min(attempt, 4))
            attempt += 1
            const msg = isApiError(error) && error.message.trim().length > 0 ? error.message : networkErrorText()
            setBootstrapRetry({ attempt, retrying: false, nextRetryAt: Date.now() + delay, lastError: msg })
            retryTimer = setTimeout(() => {
              retryTimer = undefined
              if (!disposed) runBootstrap()
            }, delay)
            return
          }
          dispatch({ type: 'auth', auth: 'login' })
          setLoginError(networkErrorText())
        })
        .finally(() => {
          inFlight = false
        })
    }

    const triggerImmediateRetry = (): void => {
      if (disposed || succeeded) return
      if (retryTimer !== undefined) {
        clearTimeout(retryTimer)
        retryTimer = undefined
      }
      hydrateBootstrapMetaFromCache({
      isDisposed: () => disposed,
      hasDevices: () => wsRef.current.devices.length > 0,
      hasProjects: () => wsRef.current.projects.length > 0,
      onDevices: devices => {
        dispatch({ type: 'devices', devices })
        wsDispatch({ type: 'devices', devices })
      },
      onProjects: projects => wsDispatch({ type: 'projects-push', projects }),
    })
    runBootstrap()
    }
    retryBootstrapRef.current = triggerImmediateRetry

    const unsubscribeResume = isManagedShell()
      ? getClientBridge().onAppResume(() => {
          if (!succeeded) triggerImmediateRetry()
        })
      : undefined

    hydrateBootstrapMetaFromCache({
      isDisposed: () => disposed,
      hasDevices: () => wsRef.current.devices.length > 0,
      hasProjects: () => wsRef.current.projects.length > 0,
      onDevices: devices => {
        dispatch({ type: 'devices', devices })
        wsDispatch({ type: 'devices', devices })
      },
      onProjects: projects => wsDispatch({ type: 'projects-push', projects }),
    })
    runBootstrap()
    return () => {
      disposed = true
      retryBootstrapRef.current = null
      unsubscribeResume?.()
      if (retryTimer !== undefined) clearTimeout(retryTimer)
    }
  }, [api, bootstrapRetryBaseMs, dispatch, refreshMeta, refreshOnline, wsDispatch])

  const retryBootstrap = useCallback((): void => {
    retryBootstrapRef.current?.()
  }, [])

  const login = useCallback(
    (token: string): void => {
      if (token === '') { setLoginError('请输入访问令牌。'); return }
      setLoginBusy(true); setLoginError('')
      void api.login(token).then(async () => {
        const result = await api.getDevices()
        dispatch({ type: 'auth', auth: 'authed', expired: false })
        dispatch({ type: 'devices', devices: result.devices })
        wsDispatch({ type: 'devices', devices: result.devices })
        persistDevicesSnapshot(result.devices)
        refreshMeta(); refreshOnline(result.devices, true)
      }).catch((error: unknown) => {
        dispatch({ type: 'auth', auth: 'login', expired: false })
        setLoginError(isApiError(error) && error.status === 401 ? '令牌不正确，请检查后重试。' : networkErrorText())
      }).finally(() => setLoginBusy(false))
    },
    [api, dispatch, refreshMeta, refreshOnline, wsDispatch],
  )

  const logout = useCallback((): void => {
    void api.logout().catch(() => undefined)
    clearAllClientCaches()
    connectionRef.current?.dispose()
    connectionRef.current = null
    setConnection(null)
    notifiedRef.current.clear()
    updatesBootstrappedRef.current = false
    clearMenu()
    dispatch({ type: 'reset' })
    setLoginError('')
  }, [api, clearMenu, connectionRef, dispatch])

  const applyUpdateSideEffects = useCallback(
    (update: UpdateRecord, options?: { syncGatewayUpdating?: boolean }): void => {
      if (options?.syncGatewayUpdating !== false && update.target === 'gateway') {
        dispatch({
          type: 'gateway-updating',
          value: update.status === 'pending' || update.status === 'running',
        })
      }
      if (!isTerminalUpdateStatus(update.status)) {
        return
      }
      const key = updateNotifyKey(update)
      if (notifiedRef.current.has(key)) return
      if (update.target === 'gateway') {
        notifiedRef.current.add(key)
        if (update.status === 'succeeded') {
          showToast(`starhive 已更新到 ${update.to}`, '刷新页面', () => window.location.reload())
        } else {
          showToast(updateHeadline(update))
        }
        return
      }
      const device = wsRef.current.devices.find(item => item.deviceId === update.target)
      if (device !== undefined && isUpdateStaleForDevice(update, device.version)) return
      if (update.status !== 'succeeded' && device?.status === 'offline') return
      notifiedRef.current.add(key)
      showToast(updateHeadline(update, device?.hostname))
    },
    [dispatch, showToast, wsRef],
  )

  const applyDeviceRemoved = useCallback(
    (deviceId: string): void => {
      const modal = stateRef.current.modal
      if (modal !== null && 'deviceId' in modal && modal.deviceId === deviceId) {
        dispatch({ type: 'modal', modal: null })
      }
      dispatch({ type: 'remove-device', deviceId })
      wsDispatch({ type: 'device-removed', deviceId })
      setTerminalRuntime(current => {
        let changed = false
        const next: Record<string, TerminalRuntime> = {}
        for (const [key, value] of Object.entries(current)) {
          if (key.includes(`\u0000${deviceId}\u0000`)) changed = true
          else next[key] = value
        }
        return changed ? next : current
      })
    },
    [dispatch, setTerminalRuntime, stateRef, wsDispatch],
  )

  const handleConnectionEvent = useCallback(
    (event: ConnectionEvent): void => {
      switch (event.type) {
        case 'state': {
          dispatch({ type: 'connection', connection: event.state })
          if (event.state === 'open') {
            connGenRef.current += 1
            wsDispatch({ type: 'connection-open', connectionGen: connGenRef.current })
            loadProjects(connGenRef.current)
          } else if (event.state === 'reconnecting' || event.state === 'idle') {
            wsDispatch({ type: 'connection-closed' })
          }
          break
        }
        case 'devices': {
          dispatch({ type: 'devices', devices: event.devices })
          wsDispatch({ type: 'devices', devices: event.devices })
          persistDevicesSnapshot(event.devices)
          refreshOnline(event.devices, true)
          break
        }
        case 'device': {
          const previous = wsRef.current.devices.find(
            device => device.deviceId === event.device.deviceId,
          )
          if (previous === undefined) {
            showToast(`新设备 ${event.device.hostname} 已上线`)
            dispatch({ type: 'clear-new', deviceId: event.device.deviceId })
          }
          dispatch({ type: 'device', device: event.device })
          wsDispatch({ type: 'device-upsert', device: event.device })
          if (previous?.status !== 'online' && event.device.status === 'online') {
            void refreshSessions(event.device, true)
          }
          break
        }
        case 'device-removed': {
          applyDeviceRemoved(event.deviceId)
          break
        }
        case 'engines-status': {
          wsDispatch({ type: 'device-engines', deviceId: event.deviceId, engines: event.engines })
          break
        }
        case 'projects': {
          wsDispatch({ type: 'projects-push', projects: event.projects })
          persistProjectsSnapshot(event.projects)
          break
        }
        case 'updates': {
          const inFlightIds = new Set(
            stateRef.current.updates
              .filter(item => !isTerminalUpdateStatus(item.status))
              .map(item => item.updateId),
          )
          const bootstrapped = updatesBootstrappedRef.current
          updatesBootstrappedRef.current = true
          dispatch({ type: 'updates', updates: event.updates })
          dispatch({ type: 'gateway-updating', value: hasActiveGatewayUpdate(event.updates) })
          for (const update of event.updates) {
            if (
              !bootstrapped &&
              isTerminalUpdateStatus(update.status) &&
              !inFlightIds.has(update.updateId)
            ) {
              notifiedRef.current.add(updateNotifyKey(update))
              continue
            }
            applyUpdateSideEffects(update, { syncGatewayUpdating: false })
          }
          // 重连后刷新服务元信息，让状态栏版本号与可更新标记同步到最新状态。
          void api
            .getGatewayInfo()
            .then(info => dispatch({ type: 'gateway-info', info }))
            .catch(() => undefined)
          break
        }
        case 'update': {
          dispatch({ type: 'update', update: event.update })
          wsDispatch({ type: 'device-update', update: event.update })
          applyUpdateSideEffects(event.update)
          break
        }
        case 'terminal': {
          const found = findSessionByKey(wsRef.current, event.key)
          const hostname = wsRef.current.devices.find(
            device => device.deviceId === found?.deviceId,
          )?.hostname
          let notice: string | undefined
          if (event.reason !== undefined) {
            notice = terminalClosedText(event.reason, hostname ?? '设备')
          } else if (event.error !== undefined) {
            notice = terminalFailureText(event.error)
          }
          if (event.status === 'ok' || event.status === 'connecting') notice = undefined
          setTerminalRuntime(current => ({
            ...current,
            [event.key]: {
              status: event.status,
              channel: event.channel ?? null,
              ...(notice === undefined ? {} : { notice }),
            },
          }))
          break
        }
        case 'exec-output': {
          dispatch({
            type: 'exec-output',
            deviceId: event.deviceId,
            execId: event.execId,
            stream: event.stream,
            data: event.data,
            truncated: event.truncated,
            at: now(),
          })
          break
        }
        case 'exec-exit': {
          dispatch({
            type: 'exec-exit',
            deviceId: event.deviceId,
            execId: event.execId,
            code: event.code,
            signal: event.signal,
            reason: event.reason,
            at: now(),
          })
          break
        }
        case 'terminal-data':
          break
      }
    },
    [
      api,
      applyDeviceRemoved,
      applyUpdateSideEffects,
      connGenRef,
      dispatch,
      loadProjects,
      now,
      refreshOnline,
      refreshSessions,
      setTerminalRuntime,
      showToast,
      stateRef,
      wsDispatch,
      wsRef,
    ],
  )
  const connectionEventHandler = useRef(handleConnectionEvent)
  connectionEventHandler.current = handleConnectionEvent

  const refreshDevices = useCallback((): void => {
    void api.getDevices().then(result => {
      dispatch({ type: 'devices', devices: result.devices })
      wsDispatch({ type: 'devices', devices: result.devices })
    }).catch(() => {})
  }, [api, dispatch, wsDispatch])

  const refreshGatewayInfo = useCallback((): void => {
    void Promise.all([
      api.getGatewayInfo().catch(() => undefined),
      api.getDevices().catch(() => null),
    ]).then(([info, devRes]) => {
      dispatch({ type: 'gateway-info', info })
      if (info?.clientMode !== 'unpaired' && devRes !== null) {
        dispatch({ type: 'devices', devices: devRes.devices })
        wsDispatch({ type: 'devices', devices: devRes.devices })
        refreshMeta()
        refreshOnline(devRes.devices, true)
      }
    })
  }, [api, dispatch, refreshMeta, refreshOnline, wsDispatch])

  useEffect(() => {
    const bridge = getClientBridge()
    return bridge.onHostRevoked(() => {
      // 吊销后立刻断开当前 WS 并原子清空旧工作区内存与 IDB 缓存，防止重新配对后残留脏数据。
      clearAllClientCaches()
      connectionRef.current?.dispose()
      connectionRef.current = null
      setConnection(null)
      dispatch({ type: 'devices', devices: [] })
      wsDispatch({ type: 'devices', devices: [] })
      wsDispatch({ type: 'projects-push', projects: [] })
      setTerminalRuntime({})
      showToast('当前客户端已被工作区吊销，请重新配对')
      refreshGatewayInfo()
    })
  }, [connectionRef, dispatch, refreshGatewayInfo, setTerminalRuntime, showToast, wsDispatch])

  useEffect(() => {
    // 未配对客户端（unpaired）暂不建立 /ws/ui，待配对切换为 paired/attached 后自动建连并拉取全量状态。
    if (auth !== 'authed' || clientMode === 'unpaired') return
    let cancelled = false
    let activeConn: UiConnection | null = null
    let unsubscribe: (() => void) | null = null

    const openWithUrl = (wsUrl: string): void => {
      if (cancelled) return
      const conn = new UiConnection({
        url: wsUrl,
        createSocket: createSocket ?? defaultSocketFactory,
        reconnectBaseMs: reconnectBaseMs ?? 500,
        onReconnectFailed: probeAuthOnReconnectFailed,
      })
      activeConn = conn
      unsubscribe = conn.subscribe(event => connectionEventHandler.current(event))
      connectionRef.current = conn
      setConnection(conn)
      conn.connect()
    }

    const bridge = getClientBridge()
    if (bridge.kind === 'browser') {
      const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
      openWithUrl(`${scheme}://${window.location.host}/ws/ui`)
    } else {
      void bridge.resolveWsUrl().then(openWithUrl)
    }

    return () => {
      cancelled = true
      unsubscribe?.()
      activeConn?.dispose()
      connectionRef.current = null
      setConnection(null)
    }
  }, [auth, clientMode, connectionRef, createSocket, probeAuthOnReconnectFailed, reconnectBaseMs])

  return {
    connection,
    loginError,
    loginBusy,
    bootstrapRetry,
    retryBootstrap,
    login,
    logout,
    refreshGatewayInfo,
    refreshDevices,
    loadProjects,
    refreshSessions,
    applyUpdateSideEffects,
    applyDeviceRemoved,
  }
}
