import type {
  ChatEngine,
  DeviceSummary,
  SessionInfo,
  SessionKind,
  UpdateRecord,
} from '@starhive/protocol'
import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from 'react'

import { ApiClient, fileToBase64, fileToText, isApiError } from './api/client'
import type { BrokerConfigParams } from './api/types'
import { AddDeviceDialog } from './components/AddDeviceDialog'
import { ChatWorkspace } from './components/chat/ChatWorkspace'
import { CommandPalette } from './components/CommandPalette'
import { ContextMenu, type MenuEntry, type MenuState } from './components/ContextMenu'
import { DeviceInfoDialog } from './components/DeviceInfoDialog'
import { EditorWorkspace, type EditorGuard } from './components/editor/EditorWorkspace'
import { EmptyState } from './components/EmptyState'
import { ExecPanel } from './components/ExecPanel'
import { Login } from './components/Login'
import { Modal } from './components/Modal'
import { NewSessionDialog } from './components/NewSessionDialog'
import { OpenFolderDialog } from './components/OpenFolderDialog'
import { SettingsWindow } from './components/SettingsWindow'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { Tabs } from './components/Tabs'
import { TerminalHost } from './components/project/TerminalHost'
import { ToastList } from './components/Toasts'
import {
  APP_UI,
  KIND_LABEL,
  apiErrorText,
  basename,
  chatEntryUnavailableText,
  deviceCapAvailable,
  folderEntryUnavailableText,
  networkErrorText,
  sessionDisplayName,
  sessionDisplayNames,
  sessionKindAvailable,
  sessionKindMissingText,
  terminalClosedText,
  terminalFailureText,
  updateHeadline,
} from './copy'
import {
  ConnectionError,
  UiConnection,
  defaultSocketFactory,
  type ConnectionEvent,
  type SocketFactory,
} from './conn/UiConnection'
import { useHotkeys } from './hooks/useHotkeys'
import { Icon } from './icons'
import {
  chatTabKey,
  editorTabKey,
  initialAppState,
  reducer,
  tabKey,
  tabLabel,
  type ChatTab,
  type EditorTab,
  type ExecRun,
  type ModalState,
  type PrefsPane,
  type Tab,
  type TerminalTab,
} from './state/appState'
import {
  clearTabs,
  readAckedUpdates,
  readCwd,
  readTabs,
  writeAckedUpdates,
  writeCwd,
  writeTabs,
} from './state/persistence'

export interface AppProps {
  api?: ApiClient
  createSocket?: SocketFactory
  now?: () => number
  reconnectBaseMs?: number
}

function humanError(error: unknown): string {
  if (error instanceof ConnectionError) return apiErrorText(0, error.code)
  if (isApiError(error)) return apiErrorText(error.status, error.code)
  return networkErrorText()
}

export function App(props: AppProps): ReactNode {
  const [state, dispatch] = useReducer(reducer, initialAppState, value => ({
    ...value,
    ackedUpdates: readAckedUpdates(),
  }))
  const [loginError, setLoginError] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [creating, setCreating] = useState<{ deviceId: string; kind: SessionKind } | null>(null)
  const [removingDevice, setRemovingDevice] = useState<string | null>(null)
  const [connection, setConnection] = useState<UiConnection | null>(null)
  const [dirtyEditors, setDirtyEditors] = useState<Record<string, boolean>>({})
  const [closingEditor, setClosingEditor] = useState(false)

  const apiRef = useRef<ApiClient | null>(null)
  if (apiRef.current === null) apiRef.current = props.api ?? new ApiClient()
  const api = apiRef.current

  const now = useCallback(() => props.now?.() ?? Date.now(), [props.now])
  const [clock, setClock] = useState(now)
  const stateRef = useRef(state)
  stateRef.current = state
  const connectionRef = useRef<UiConnection | null>(null)
  const restoredRef = useRef(false)
  const notifiedRef = useRef(new Set<string>())
  const inFlightSessions = useRef(new Set<string>())
  const lastStatusRef = useRef(new Map<string, string>())
  const execSeq = useRef(0)
  const editorGuards = useRef(new Map<string, EditorGuard>())

  const showToast = useCallback(
    (message: string, actionLabel?: string, action?: () => void) => {
      dispatch({ type: 'toast', message, actionLabel, action })
    },
    [],
  )

  const registerEditorGuard = useCallback((key: string, guard: EditorGuard | null): void => {
    if (guard === null) editorGuards.current.delete(key)
    else editorGuards.current.set(key, guard)
  }, [])

  const onEditorDirtyChange = useCallback((key: string, dirty: boolean): void => {
    setDirtyEditors(current =>
      current[key] === dirty ? current : { ...current, [key]: dirty },
    )
  }, [])

  useEffect(() => {
    const timer = setInterval(() => setClock(now()), 30_000)
    return () => clearInterval(timer)
  }, [now])

  const refreshSessions = useCallback(
    async (device: DeviceSummary, force: boolean): Promise<void> => {
      if (device.status !== 'online') return
      if (inFlightSessions.current.has(device.deviceId)) return
      if (!force && stateRef.current.sessionsLoaded[device.deviceId] === true) return
      inFlightSessions.current.add(device.deviceId)
      try {
        const result = await api.listSessions(device.deviceId)
        dispatch({ type: 'sessions', deviceId: device.deviceId, sessions: result.sessions })
      } catch {
        // 离线/暂不可用时不打扰用户；恢复后由 device.status 再次触发。
      } finally {
        inFlightSessions.current.delete(device.deviceId)
      }
    },
    [api],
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
    void api
      .getGatewayInfo()
      .then(info => dispatch({ type: 'gateway-info', info }))
      .catch(() => undefined)
    void api
      .listUpdates({ limit: 100 })
      .then(result => dispatch({ type: 'updates', updates: result.updates }))
      .catch(() => undefined)
    void api
      .listArtifacts()
      .then(result => dispatch({ type: 'artifacts', artifacts: result.artifacts }))
      .catch(() => undefined)
    void api
      .getConfig()
      .then(config => dispatch({ type: 'config', config }))
      .catch(() => undefined)
  }, [api])

  const handleUnauthorized = useCallback(() => {
    connectionRef.current?.dispose()
    connectionRef.current = null
    setConnection(null)
    restoredRef.current = false
    clearTabs()
    dispatch({ type: 'auth', auth: 'login', expired: true })
    dispatch({ type: 'tabs', tabs: [] })
    setLoginError('')
  }, [])

  useEffect(() => {
    api.setUnauthorizedHandler(handleUnauthorized)
    return () => api.setUnauthorizedHandler(undefined)
  }, [api, handleUnauthorized])

  useEffect(() => {
    let disposed = false
    void api
      .getDevices()
      .then(result => {
        if (disposed) return
        dispatch({ type: 'auth', auth: 'authed' })
        dispatch({ type: 'devices', devices: result.devices })
        refreshMeta()
        refreshOnline(result.devices, true)
      })
      .catch((error: unknown) => {
        if (disposed) return
        if (isApiError(error) && error.status === 401) {
          dispatch({ type: 'auth', auth: 'login', expired: true })
          return
        }
        dispatch({ type: 'auth', auth: 'login' })
        setLoginError(networkErrorText())
      })
    return () => {
      disposed = true
    }
  }, [api, refreshMeta, refreshOnline])

  const login = (token: string): void => {
    if (token === '') {
      setLoginError('请输入访问令牌。')
      return
    }
    setLoginBusy(true)
    setLoginError('')
    void api
      .login(token)
      .then(async () => {
        const result = await api.getDevices()
        dispatch({ type: 'auth', auth: 'authed', expired: false })
        dispatch({ type: 'devices', devices: result.devices })
        refreshMeta()
        refreshOnline(result.devices, true)
      })
      .catch((error: unknown) => {
        dispatch({ type: 'auth', auth: 'login', expired: false })
        setLoginError(
          isApiError(error) && error.status === 401
            ? '令牌不正确，请检查后重试。'
            : networkErrorText(),
        )
      })
      .finally(() => setLoginBusy(false))
  }

  const applyUpdateSideEffects = useCallback(
    (update: UpdateRecord): void => {
      if (update.target === 'gateway') {
        if (update.status === 'pending' || update.status === 'running') {
          dispatch({ type: 'gateway-updating', value: true })
        } else {
          dispatch({ type: 'gateway-updating', value: false })
        }
      }
      if (
        update.status !== 'succeeded' &&
        update.status !== 'rolled_back' &&
        update.status !== 'failed' &&
        update.status !== 'halted' &&
        update.status !== 'unknown'
      ) {
        return
      }
      const key = `${update.updateId}\u0000${update.status}`
      if (notifiedRef.current.has(key)) return
      notifiedRef.current.add(key)
      if (update.target === 'gateway') {
        if (update.status === 'succeeded') {
          showToast(`starhive 已更新到 ${update.to}`, '刷新页面', () => window.location.reload())
        } else {
          showToast(updateHeadline(update))
        }
        return
      }
      const hostname = stateRef.current.devices.find(
        device => device.deviceId === update.target,
      )?.hostname
      showToast(updateHeadline(update, hostname))
    },
    [showToast],
  )

  /** REST 成功后与（未来的）设备移除推送共用同一条本地清理路径。 */
  const applyDeviceRemoved = useCallback((deviceId: string): void => {
    for (const tab of stateRef.current.tabs) {
      if (tab.deviceId === deviceId) connectionRef.current?.removeTerminal(tab.key, false)
    }
    const modal = stateRef.current.modal
    if (modal !== null && 'deviceId' in modal && modal.deviceId === deviceId) {
      dispatch({ type: 'modal', modal: null })
    }
    dispatch({ type: 'remove-device', deviceId })
  }, [])

  const removeDevice = useCallback(
    (deviceId: string): void => {
      if (removingDevice !== null) return
      const hostname = stateRef.current.devices.find(device => device.deviceId === deviceId)?.hostname
      setRemovingDevice(deviceId)
      void api
        .removeDevice(deviceId)
        .then(() => {
          applyDeviceRemoved(deviceId)
          showToast(hostname === undefined ? '设备已移除' : `${hostname} 已移除`)
        })
        .catch((error: unknown) => showToast(humanError(error)))
        .finally(() => setRemovingDevice(null))
    },
    [api, applyDeviceRemoved, removingDevice, showToast],
  )

  const handleConnectionEvent = useCallback(
    (event: ConnectionEvent): void => {
      switch (event.type) {
        case 'state': {
          dispatch({ type: 'connection', connection: event.state })
          break
        }
        case 'devices': {
          dispatch({ type: 'devices', devices: event.devices })
          refreshOnline(event.devices, true)
          break
        }
        case 'device': {
          const previous = stateRef.current.devices.find(
            device => device.deviceId === event.device.deviceId,
          )
          if (previous === undefined) {
            showToast(`新设备 ${event.device.hostname} 已上线`)
            dispatch({ type: 'clear-new', deviceId: event.device.deviceId })
          }
          dispatch({ type: 'device', device: event.device })
          if (previous?.status !== 'online' && event.device.status === 'online') {
            void refreshSessions(event.device, true)
          }
          break
        }
        case 'device-removed': {
          applyDeviceRemoved(event.deviceId)
          break
        }
        case 'updates': {
          dispatch({ type: 'updates', updates: event.updates })
          for (const update of event.updates) applyUpdateSideEffects(update)
          break
        }
        case 'update': {
          dispatch({ type: 'update', update: event.update })
          applyUpdateSideEffects(event.update)
          break
        }
        case 'terminal': {
          const tab = stateRef.current.tabs.find(item => item.key === event.key)
          const hostname = stateRef.current.devices.find(
            device => device.deviceId === tab?.deviceId,
          )?.hostname
          let notice: string | undefined
          if (event.reason !== undefined) {
            notice = terminalClosedText(event.reason, hostname ?? '设备')
          } else if (event.error !== undefined) {
            notice = terminalFailureText(event.error)
          }
          if (event.status === 'ok' || event.status === 'connecting') notice = undefined
          dispatch({
            type: 'update-tab',
            key: event.key,
            patch: {
              status: event.status,
              channel: event.channel ?? null,
              notice,
            },
          })
          if (
            event.status === 'gone' &&
            tab !== undefined &&
            tab.type === 'terminal' &&
            (event.reason === 'session_gone' || event.error?.code === 'NOT_FOUND')
          ) {
            dispatch({ type: 'remove-session', deviceId: tab.deviceId, name: tab.session })
          }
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
    [applyDeviceRemoved, applyUpdateSideEffects, now, refreshOnline, refreshSessions, showToast],
  )
  const connectionEventHandler = useRef(handleConnectionEvent)
  connectionEventHandler.current = handleConnectionEvent

  useEffect(() => {
    if (state.auth !== 'authed') return
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const conn = new UiConnection({
      url: `${scheme}://${window.location.host}/ws/ui`,
      createSocket: props.createSocket ?? defaultSocketFactory,
      reconnectBaseMs: props.reconnectBaseMs ?? 500,
    })
    const unsubscribe = conn.subscribe(event => connectionEventHandler.current(event))
    connectionRef.current = conn
    setConnection(conn)
    for (const tab of stateRef.current.tabs) {
      if (tab.type !== 'terminal') continue
      conn.addTerminal({
        key: tab.key,
        deviceId: tab.deviceId,
        session: tab.session,
        cols: 80,
        rows: 24,
      })
    }
    conn.connect()
    return () => {
      unsubscribe()
      conn.dispose()
      connectionRef.current = null
      setConnection(null)
    }
  }, [state.auth, api, props.createSocket, props.reconnectBaseMs])

  /** 恢复刷新前的标签集合；已关闭的标签不在 sessionStorage 里，不会被复活。 */
  useEffect(() => {
    if (state.auth !== 'authed' || restoredRef.current || state.devices.length === 0) return
    restoredRef.current = true
    if (state.tabs.length > 0) return
    const persisted = readTabs()
    if (persisted.length === 0) return
    const tabs: Tab[] = []
    for (const item of persisted) {
      const device = state.devices.find(entry => entry.deviceId === item.deviceId)
      if (device === undefined) continue
      if (item.type === 'editor') {
        tabs.push({
          type: 'editor',
          key: editorTabKey(item.deviceId, item.rootPath),
          deviceId: item.deviceId,
          rootPath: item.rootPath,
          label: item.label,
        })
        continue
      }
      if (item.type === 'chat') {
        tabs.push({
          type: 'chat',
          key: chatTabKey(item.deviceId, item.chatId),
          deviceId: item.deviceId,
          chatId: item.chatId,
          engine: item.engine,
          cwd: item.cwd,
          label: item.label,
        })
        continue
      }
      const key = tabKey(item.deviceId, item.session)
      tabs.push({
        type: 'terminal',
        key,
        deviceId: item.deviceId,
        session: item.session,
        kind: item.kind,
        cwd: item.cwd,
        displayName: item.displayName,
        status: device.status === 'online' ? 'reconnecting' : 'offline',
        channel: null,
      })
      connectionRef.current?.addTerminal({
        key,
        deviceId: item.deviceId,
        session: item.session,
        cols: 80,
        rows: 24,
      })
    }
    if (tabs.length > 0) dispatch({ type: 'tabs', tabs })
  }, [state.auth, state.devices, state.tabs.length])

  useEffect(() => {
    if (state.auth === 'authed') writeTabs(state.tabs)
  }, [state.auth, state.tabs])

  useEffect(() => {
    writeAckedUpdates(state.ackedUpdates)
  }, [state.ackedUpdates])

  const cwdForDevice = useCallback(
    (deviceId: string): string => {
      const remembered = readCwd(deviceId)
      if (remembered !== undefined) return remembered
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device?.home !== undefined) return device.home
      return stateRef.current.sessions[deviceId]?.[0]?.cwd ?? ''
    },
    [],
  )

  const homeForDevice = useCallback((deviceId: string): string => {
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    if (device?.home !== undefined) return device.home
    return stateRef.current.sessions[deviceId]?.[0]?.cwd ?? ''
  }, [])

  const openTab = useCallback((deviceId: string, session: SessionInfo): void => {
    const key = tabKey(deviceId, session.name)
    if (stateRef.current.tabs.some(tab => tab.key === key)) {
      dispatch({ type: 'activate-tab', key })
      return
    }
    const tab: TerminalTab = {
      type: 'terminal',
      key,
      deviceId,
      session: session.name,
      kind: session.kind,
      cwd: session.cwd,
      displayName: sessionDisplayName(session),
      status: connectionRef.current?.isOpen === true ? 'connecting' : 'reconnecting',
      channel: null,
    }
    dispatch({ type: 'open-tab', tab })
    connectionRef.current?.addTerminal({
      key,
      deviceId,
      session: session.name,
      cols: 80,
      rows: 24,
    })
  }, [])

  const openSession = useCallback(
    (deviceId: string, session: SessionInfo): void => {
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(`${device?.hostname ?? '设备'} 离线，恢复后可打开`)
        return
      }
      openTab(deviceId, session)
    },
    [openTab, showToast],
  )

  const canWrite = state.connection === 'open' && !state.gatewayUpdating

  const forceCloseTab = useCallback((key: string): void => {
    const tab = stateRef.current.tabs.find(item => item.key === key)
    if (tab === undefined) return
    if (tab.type === 'terminal') connectionRef.current?.removeTerminal(key, true)
    editorGuards.current.delete(key)
    setDirtyEditors(current => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
    dispatch({ type: 'close-tab', key })
  }, [])

  const openEditorTab = useCallback(
    (deviceId: string, rootPath: string): void => {
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      if (!deviceCapAvailable(device, 'fs')) {
        showToast(APP_UI.deviceOutdatedFolder(device.hostname))
        return
      }
      if (connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      const key = editorTabKey(deviceId, rootPath)
      if (stateRef.current.tabs.some(tab => tab.key === key)) {
        dispatch({ type: 'activate-tab', key })
        return
      }
      const tab: EditorTab = {
        type: 'editor',
        key,
        deviceId,
        rootPath,
        label: basename(rootPath),
      }
      dispatch({ type: 'open-tab', tab })
    },
    [showToast],
  )

  const openFolder = useCallback(
    (deviceId?: string, path?: string): void => {
      const devices = stateRef.current.devices
      const active = stateRef.current.tabs.find(tab => tab.key === stateRef.current.activeTab)
      const target =
        devices.find(item => item.deviceId === deviceId) ??
        devices.find(item => item.deviceId === active?.deviceId) ??
        devices.find(item => item.status === 'online')
      if (target === undefined) {
        dispatch({ type: 'modal', modal: { type: 'add-device' } })
        return
      }
      if (target.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      if (!deviceCapAvailable(target, 'fs')) {
        showToast(APP_UI.deviceOutdatedFolder(target.hostname))
        return
      }
      const rootPath = path ?? cwdForDevice(target.deviceId)
      if (rootPath.trim() === '') {
        dispatch({ type: 'modal', modal: { type: 'open-folder', deviceId: target.deviceId } })
        return
      }
      openEditorTab(target.deviceId, rootPath.trim())
    },
    [cwdForDevice, openEditorTab, showToast],
  )

  const openFolderDialog = useCallback(
    (deviceId?: string): void => {
      if (!canWrite) {
        showToast(APP_UI.reconnectWait)
        return
      }
      dispatch({ type: 'modal', modal: { type: 'open-folder', deviceId } })
    },
    [canWrite, showToast],
  )

  const openChat = useCallback(
    (deviceId: string | undefined, engine: ChatEngine): void => {
      const devices = stateRef.current.devices
      const active = stateRef.current.tabs.find(tab => tab.key === stateRef.current.activeTab)
      const target =
        devices.find(item => item.deviceId === deviceId) ??
        devices.find(item => item.deviceId === active?.deviceId && item.status === 'online') ??
        devices.find(item => item.status === 'online')
      if (target === undefined) {
        showToast(APP_UI.noOnlineDevice)
        return
      }
      if (!deviceCapAvailable(target, 'chat')) {
        showToast(APP_UI.deviceOutdatedChat(target.hostname))
        return
      }
      if (!sessionKindAvailable(target, engine)) {
        showToast(sessionKindMissingText(engine) ?? APP_UI.cannotCreateChat)
        return
      }
      if (target.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      const chatId = `preview${engine}`.slice(0, 12)
      const key = chatTabKey(target.deviceId, chatId)
      if (stateRef.current.tabs.some(tab => tab.key === key)) {
        dispatch({ type: 'activate-tab', key })
        return
      }
      const cwd = cwdForDevice(target.deviceId)
      const tab: ChatTab = {
        type: 'chat',
        key,
        deviceId: target.deviceId,
        chatId,
        engine,
        cwd,
        label: `${KIND_LABEL[engine]} · ${basename(cwd)}`,
      }
      dispatch({ type: 'open-tab', tab })
    },
    [cwdForDevice, showToast],
  )

  const closeTab = useCallback(
    (key: string): void => {
      const tab = stateRef.current.tabs.find(item => item.key === key)
      if (tab === undefined) return
      if (tab.type === 'editor') {
        const guard = editorGuards.current.get(key)
        if (guard?.hasDirty() === true) {
          dispatch({ type: 'modal', modal: { type: 'close-editor', key } })
          return
        }
      }
      forceCloseTab(key)
    },
    [forceCloseTab],
  )

  const newSession = useCallback(
    (deviceId?: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      const devices = stateRef.current.devices
      let target = deviceId
      if (target === undefined) {
        const active = stateRef.current.tabs.find(tab => tab.key === stateRef.current.activeTab)
        if (active !== undefined && devices.some(d => d.deviceId === active.deviceId && d.status === 'online')) {
          target = active.deviceId
        }
      }
      if (target === undefined && !devices.some(device => device.status === 'online')) {
        dispatch({ type: 'modal', modal: { type: 'add-device' } })
        return
      }
      dispatch({ type: 'modal', modal: { type: 'new-session', deviceId: target } })
    },
    [canWrite, showToast],
  )

  const createSession = useCallback(
    async (
      deviceId: string,
      kind: SessionKind,
      cwd: string,
      name: string | undefined,
      fromDialog: boolean,
    ): Promise<void> => {
      const fail = (message: string): void => {
        if (fromDialog) {
          dispatch({
            type: 'modal',
            modal: { type: 'new-session', deviceId, error: message },
          })
        } else {
          showToast(message)
        }
      }
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        fail('设备离线，恢复后再试。')
        return
      }
      if (connectionRef.current === null || !connectionRef.current.isOpen) {
        fail('正在重新连接，稍候…')
        return
      }
      try {
        const result = await api.createSession(deviceId, {
          kind,
          cwd,
          ...(name === undefined ? {} : { name }),
        })
        writeCwd(deviceId, result.session.cwd)
        dispatch({ type: 'add-session', deviceId, session: result.session })
        if (stateRef.current.expanded[deviceId] !== true) {
          dispatch({ type: 'toggle-device', deviceId })
        }
        dispatch({ type: 'modal', modal: null })
        openTab(deviceId, result.session)
      } catch (error) {
        fail(humanError(error))
      }
    },
    [api, openTab, showToast],
  )

  const createFromEmpty = (deviceId: string, kind: SessionKind): void => {
    const cwd = cwdForDevice(deviceId)
    if (cwd === '') {
      dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
      showToast('请先填写工作目录')
      return
    }
    setCreating({ deviceId, kind })
    void createSession(deviceId, kind, cwd, undefined, false).finally(() => setCreating(null))
  }

  const quickCreate = useCallback(
    (kind: SessionKind): void => {
      const devices = stateRef.current.devices.filter(device => device.status === 'online')
      if (devices.length === 0) {
        showToast(APP_UI.noOnlineDevice)
        return
      }
      const active = stateRef.current.tabs.find(tab => tab.key === stateRef.current.activeTab)
      const device = devices.find(item => item.deviceId === active?.deviceId) ?? devices[0]
      if (device === undefined) return
      if (!sessionKindAvailable(device, kind)) {
        showToast(sessionKindMissingText(kind) ?? '这台设备上无法创建这个会话')
        return
      }
      const cwd = cwdForDevice(device.deviceId)
      if (cwd === '') {
        dispatch({ type: 'modal', modal: { type: 'new-session', deviceId: device.deviceId } })
        return
      }
      setCreating({ deviceId: device.deviceId, kind })
      void createSession(device.deviceId, kind, cwd, undefined, false).finally(() => setCreating(null))
    },
    [createSession, cwdForDevice, showToast],
  )

  const endSession = useCallback(
    (deviceId: string, session: string): void => {
      void api
        .killSession(deviceId, session)
        .then(() => {
          for (const tab of stateRef.current.tabs) {
            if (tab.type === 'terminal' && tab.deviceId === deviceId && tab.session === session) {
              connectionRef.current?.removeTerminal(tab.key, false)
              dispatch({ type: 'close-tab', key: tab.key })
            }
          }
          dispatch({ type: 'remove-session', deviceId, name: session })
          dispatch({ type: 'modal', modal: null })
          showToast('会话已结束')
        })
        .catch((error: unknown) => {
          showToast(humanError(error))
        })
    },
    [api, showToast],
  )

  const deviceUpdate = useCallback(
    (deviceId: string, version: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      if (stateRef.current.gatewayUpdating) {
        showToast('starhive 服务正在更新，稍后再试')
        return
      }
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast('设备离线，恢复后再试。')
        return
      }
      void api
        .createUpdate(deviceId, version)
        .then(result => {
          dispatch({ type: 'update', update: result.update })
          applyUpdateSideEffects(result.update)
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, applyUpdateSideEffects, canWrite, showToast],
  )

  const gatewayUpdate = useCallback(
    (version: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      const busyDevice = stateRef.current.updates.some(
        update =>
          update.target !== 'gateway' &&
          (update.status === 'pending' || update.status === 'running'),
      )
      if (busyDevice) {
        showToast('有设备正在更新，完成后再更新 starhive')
        return
      }
      void api
        .createUpdate('gateway', version)
        .then(result => {
          dispatch({ type: 'update', update: result.update })
          dispatch({ type: 'gateway-updating', value: true })
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, canWrite, showToast],
  )

  const runExec = useCallback(
    (cmd: string): void => {
      const deviceId =
        stateRef.current.execDevice ??
        stateRef.current.devices.find(device => device.status === 'online')?.deviceId
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online' || !canWrite) {
        showToast('设备离线，恢复后再试。')
        return
      }
      if (deviceId === undefined) return
      execSeq.current += 1
      const clientId = `exec-${execSeq.current}`
      const run: ExecRun = {
        id: clientId,
        clientId,
        deviceId,
        cmd,
        status: 'running',
        output: [],
        truncated: false,
        startedAt: now(),
      }
      dispatch({ type: 'exec-start', run })
      void api
        .exec(deviceId, { cmd })
        .then(result => dispatch({ type: 'exec-id', clientId, execId: result.execId }))
        .catch((error: unknown) => {
          dispatch({ type: 'exec-status', id: clientId, status: 'error' })
          showToast(humanError(error))
        })
    },
    [api, canWrite, now, showToast],
  )

  const killExec = useCallback(
    (run: ExecRun): void => {
      if (run.execId === undefined) {
        dispatch({ type: 'exec-status', id: run.id, status: 'killed' })
        return
      }
      void api
        .killExec(run.deviceId, run.execId)
        .then(() => dispatch({ type: 'exec-status', id: run.id, status: 'killed' }))
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, showToast],
  )

  const applyConfig = useCallback(
    async (params: BrokerConfigParams): Promise<void> => {
      try {
        const config = await api.updateConfig(params)
        dispatch({ type: 'config', config })
        showToast('设置已应用')
      } catch (error) {
        showToast(humanError(error))
        throw error
      }
    },
    [api, showToast],
  )

  const reloadConfig = useCallback(async (): Promise<void> => {
    try {
      const config = await api.reloadConfig()
      dispatch({ type: 'config', config })
      showToast('已从配置文件重新载入')
    } catch (error) {
      showToast(humanError(error))
      throw error
    }
  }, [api, showToast])

  const uploadArtifact = useCallback(
    async (files: { tgz: File; manifest: File; signature: File }): Promise<void> => {
      try {
        const result = await api.uploadArtifact({
          tgzBase64: await fileToBase64(files.tgz),
          manifestBase64: await fileToBase64(files.manifest),
          signature: await fileToText(files.signature),
        })
        dispatch({ type: 'artifact', artifact: result.artifact })
        showToast(
          `已上传 ${result.artifact.kind === 'gateway' ? 'starhive 服务' : '设备端'} ${result.artifact.version}`,
        )
      } catch (error) {
        showToast(humanError(error))
        throw error
      }
    },
    [api, showToast],
  )

  const logout = (): void => {
    void api.logout().catch(() => undefined)
    connectionRef.current?.dispose()
    connectionRef.current = null
    setConnection(null)
    restoredRef.current = false
    notifiedRef.current.clear()
    clearTabs()
    setMenu(null)
    dispatch({ type: 'reset' })
    setLoginError('')
  }

  const togglePanel = useCallback((): void => {
    const open = !stateRef.current.panel
    if (open) {
      const active = stateRef.current.tabs.find(tab => tab.key === stateRef.current.activeTab)
      const activeDevice = stateRef.current.devices.find(
        device => device.deviceId === active?.deviceId && device.status === 'online',
      )
      const fallback =
        stateRef.current.execDevice ??
        activeDevice?.deviceId ??
        stateRef.current.devices.find(device => device.status === 'online')?.deviceId ??
        null
      dispatch({ type: 'exec-device', deviceId: fallback })
    }
    dispatch({ type: 'panel', open })
  }, [])

  const copyText = useCallback(
    (text: string, message: string): void => {
      const write = navigator.clipboard?.writeText(text)
      if (write === undefined) {
        showToast('复制失败，请手动选择')
        return
      }
      void write.then(
        () => showToast(message),
        () => showToast('复制失败，请手动选择'),
      )
    },
    [showToast],
  )

  const closeLayers = useCallback((): void => {
    if (menu !== null) {
      setMenu(null)
      return
    }
    if (stateRef.current.paletteOpen) {
      dispatch({ type: 'palette', open: false })
      return
    }
    if (stateRef.current.modal !== null) dispatch({ type: 'modal', modal: null })
  }, [menu])

  const openPalette = useCallback((): void => {
    if (stateRef.current.paletteOpen) {
      dispatch({ type: 'palette', open: false })
      return
    }
    setMenu(null)
    dispatch({ type: 'modal', modal: null })
    dispatch({ type: 'palette', open: true })
  }, [])

  const openSettings = useCallback((pane: PrefsPane = 'general'): void => {
    setMenu(null)
    dispatch({ type: 'palette', open: false })
    dispatch({ type: 'modal', modal: { type: 'prefs', pane } })
  }, [])

  useHotkeys({
    paletteOpen: state.paletteOpen,
    menuOpen: menu !== null,
    modalOpen: state.modal !== null,
    onEscape: closeLayers,
    onPalette: openPalette,
    onNewSession: () => newSession(),
    onCloseTab: () => {
      if (stateRef.current.activeTab !== null) closeTab(stateRef.current.activeTab)
    },
    onTogglePanel: togglePanel,
    onToggleSidebar: () => dispatch({ type: 'sidebar', visible: !stateRef.current.sidebar }),
    onSettings: () => openSettings('general'),
    onSelectTab: index => {
      const tab = stateRef.current.tabs[index]
      if (tab !== undefined) dispatch({ type: 'activate-tab', key: tab.key })
    },
  })

  const gatewayLatest = state.gatewayInfo?.updateAvailable?.version

  /** 可用更新由服务端按上传时间与协议兼容判定，前端不再比较版本后缀。 */
  const availableVersionFor = useCallback(
    (device: DeviceSummary): string | undefined => device.updateAvailable?.version,
    [],
  )

  /** 显示名冲突时按创建时间稳定区分；标签随会话列表变化实时重算。 */
  const sessionLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const [deviceId, list] of Object.entries(state.sessions)) {
      for (const [name, label] of sessionDisplayNames(list)) {
        labels.set(tabKey(deviceId, name), label)
      }
    }
    return labels
  }, [state.sessions])

  const resolvedTabs = useMemo(
    () =>
      state.tabs.map((tab): Tab =>
        tab.type === 'terminal'
          ? { ...tab, displayName: sessionLabels.get(tab.key) ?? tab.displayName }
          : tab,
      ),
    [state.tabs, sessionLabels],
  )

  const toggleDevice = (deviceId: string): void => {
    const opening = stateRef.current.expanded[deviceId] !== true
    dispatch({ type: 'toggle-device', deviceId })
    if (opening) {
      const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
      if (device !== undefined) void refreshSessions(device, true)
    }
  }

  const deviceMenu = (event: ReactMouseEvent, deviceId: string): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    if (device === undefined) return
    const online = device.status === 'online' && state.connection === 'open'
    const available = availableVersionFor(device)
    const items: MenuEntry[] = [
      {
        label: '新会话…',
        icon: 'plus',
        disabled: !online || !canWrite,
        onSelect: () => newSession(deviceId),
      },
      {
        label: APP_UI.openFolderMenu,
        icon: 'folder',
        disabled: !online || !canWrite,
        onSelect: () => openFolder(deviceId),
      },
      {
        label: APP_UI.newChatMenuShort,
        icon: 'claude',
        disabled: !online || !canWrite || !deviceCapAvailable(device, 'chat'),
        onSelect: () => openChat(deviceId, 'claude'),
      },
      {
        label: '运行命令…',
        icon: 'run',
        disabled: !online || !canWrite,
        onSelect: () => {
          dispatch({ type: 'exec-device', deviceId })
          dispatch({ type: 'panel', open: true })
        },
      },
      { separator: true },
      {
        label: '设备信息',
        icon: 'info',
        onSelect: () => dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } }),
      },
    ]
    if (available !== undefined) {
      items.push({
        label: `更新到 ${available}`,
        icon: 'up',
        disabled: !online || state.gatewayUpdating || !canWrite,
        onSelect: () => deviceUpdate(deviceId, available),
      })
    }
    items.push({
      label: '复制设备 ID',
      icon: 'copy',
      onSelect: () => copyText(deviceId, '已复制设备 ID'),
    })
    setMenu({ x: event.clientX, y: event.clientY, label: `${device.hostname} 的操作`, items })
  }

  const sessionMenu = (
    event: ReactMouseEvent,
    deviceId: string,
    session: SessionInfo,
  ): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    const online = device?.status === 'online' && state.connection === 'open'
    const label =
      sessionLabels.get(tabKey(deviceId, session.name)) ?? sessionDisplayName(session)
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: `${label} 的操作`,
      items: [
        {
          label: '打开终端',
          icon: 'shell',
          disabled: !online,
          onSelect: () => openSession(deviceId, session),
        },
        {
          label: '复制工作目录',
          icon: 'copy',
          onSelect: () => copyText(session.cwd, `已复制 ${session.cwd}`),
        },
        { separator: true },
        {
          label: '在设备上结束会话…',
          icon: 'trash',
          danger: true,
          disabled: !online,
          onSelect: () =>
            dispatch({
              type: 'modal',
              modal: { type: 'end-session', deviceId, session: session.name },
            }),
        },
      ],
    })
  }

  const tabMenu = (event: ReactMouseEvent, key: string): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const tab = stateRef.current.tabs.find(item => item.key === key)
    if (tab === undefined) return
    const device = stateRef.current.devices.find(item => item.deviceId === tab.deviceId)
    const online = device?.status === 'online' && state.connection === 'open'
    const label = tab.type === 'terminal' ? (sessionLabels.get(key) ?? tab.displayName) : tabLabel(tab)
    const items: MenuEntry[] = [
      { label: '关闭标签', icon: 'x', onSelect: () => closeTab(key) },
      {
        label: '关闭其他标签',
        icon: 'x',
        disabled: state.tabs.length < 2,
        onSelect: () => {
          const others = stateRef.current.tabs.filter(other => other.key !== key)
          const dirty = others.find(
            other =>
              other.type === 'editor' &&
              editorGuards.current.get(other.key)?.hasDirty() === true,
          )
          if (dirty !== undefined) {
            showToast(APP_UI.closeOthersDirty)
            return
          }
          for (const other of others) forceCloseTab(other.key)
          dispatch({ type: 'activate-tab', key })
        },
      },
      { separator: true },
    ]
    if (tab.type === 'terminal') {
      items.push({
        label: '在设备上结束会话…',
        icon: 'trash',
        danger: true,
        disabled: !online,
        onSelect: () =>
          dispatch({
            type: 'modal',
            modal: { type: 'end-session', deviceId: tab.deviceId, session: tab.session },
          }),
      })
    } else if (tab.type === 'editor') {
      items.push({
        label: APP_UI.copyFolderPath,
        icon: 'copy',
        onSelect: () => copyText(tab.rootPath, APP_UI.folderPathCopied(tab.rootPath)),
      })
    }
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: `${label} 的标签操作`,
      items,
    })
  }

  if (state.auth === 'checking') {
    return (
      <div className="login">
        <div className="card" role="status">
          <span className="spin" aria-hidden="true" /> 正在连接 starhive…
        </div>
      </div>
    )
  }

  if (state.auth === 'login') {
    return (
      <>
        <Login expired={state.loginExpired} busy={loginBusy} error={loginError} onSubmit={login} />
        <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
      </>
    )
  }

  const activeTab = state.tabs.find(tab => tab.key === state.activeTab)
  const modal: ModalState = state.modal

  const renderStrip = (tab: TerminalTab): ReactNode => {
    if (state.connection !== 'open') {
      return (
        <div className="strip" role="status">
          <span className="spin" aria-hidden="true" />
          重连中…
          <span className="grow" />
        </div>
      )
    }
    const device = state.devices.find(item => item.deviceId === tab.deviceId)
    const reconnectDisabled = device?.status !== 'online'
    if (tab.status === 'slow') {
      return (
        <div className="strip err" role="alert">
          <Icon name="alert" />
          输出过快，连接已断开
          <span className="grow" />
          <button
            type="button"
            className="btn sm"
            disabled={reconnectDisabled}
            onClick={() => connectionRef.current?.reopenTerminal(tab.key)}
          >
            重新连接
          </button>
        </div>
      )
    }
    if (tab.status === 'error') {
      return (
        <div className="strip err" role="alert">
          <Icon name="alert" />
          连接出错
          <span className="grow" />
          <button
            type="button"
            className="btn sm"
            disabled={reconnectDisabled}
            onClick={() => connectionRef.current?.reopenTerminal(tab.key)}
          >
            重新连接
          </button>
        </div>
      )
    }
    if (tab.status === 'gone') {
      return (
        <div className="strip" role="status">
          <Icon name="info" />
          这个会话已在设备上结束
          <span className="grow" />
          <button type="button" className="btn sm" onClick={() => closeTab(tab.key)}>
            关闭标签
          </button>
        </div>
      )
    }
    if (tab.status === 'offline') {
      return (
        <div className="strip" role="status">
          <span className="dot off" aria-hidden="true" />
          {tab.notice ?? `${device?.hostname ?? '设备'} 已离线，恢复后会自动重连`}
          <span className="grow" />
        </div>
      )
    }
    if (tab.status === 'reconnecting' || tab.status === 'connecting') {
      return (
        <div className="strip" role="status">
          <span className="spin" aria-hidden="true" />
          {tab.notice ?? (tab.status === 'connecting' ? '正在连接…' : '重连中…')}
          <span className="grow" />
        </div>
      )
    }
    return null
  }

  return (
    <>
      <div className={`app${state.sidebar ? '' : ' noside'}`}>
        <Sidebar
          devices={state.devices}
          sessions={state.sessions}
          expanded={state.expanded}
          tabs={state.tabs}
          activeTab={state.activeTab}
          newDeviceIds={state.newDeviceIds}
          updates={state.updates}
          ackedUpdates={state.ackedUpdates}
          availableVersionFor={availableVersionFor}
          connection={state.connection}
          now={clock}
          canWrite={canWrite}
          onToggleDevice={toggleDevice}
          onOpenSession={openSession}
          onNewSession={newSession}
          onOpenFolder={deviceId => openFolder(deviceId)}
          onNewChat={(deviceId, engine) => openChat(deviceId, engine)}
          onActivateTab={key => dispatch({ type: 'activate-tab', key })}
          onUnsupported={message => showToast(message)}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
          onDeviceMenu={deviceMenu}
          onSessionMenu={sessionMenu}
          onDeviceUpdate={(deviceId, version) => deviceUpdate(deviceId, version)}
          onClearNew={deviceId => dispatch({ type: 'clear-new', deviceId })}
          onAddDevice={() => {
            if (!canWrite) {
              showToast('正在重新连接，稍候…')
              return
            }
            dispatch({ type: 'modal', modal: { type: 'add-device' } })
          }}
          onSettings={() => openSettings('general')}
          onPalette={openPalette}
        />

        <main className="main">
          <Tabs
            tabs={resolvedTabs}
            activeTab={state.activeTab}
            devices={state.devices}
            connection={state.connection}
            sidebarVisible={state.sidebar}
            canWrite={canWrite}
            dirtyEditors={dirtyEditors}
            onActivate={key => dispatch({ type: 'activate-tab', key })}
            onClose={closeTab}
            onNewSession={() => newSession()}
            onOpenFolder={() => openFolderDialog()}
            onNewChat={engine => openChat(undefined, engine)}
            onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
            onTabMenu={tabMenu}
          />
          <div className="work">
            {state.tabs.length === 0 ? (
              <EmptyState
                devices={state.devices}
                sessions={state.sessions}
                connection={state.connection}
                canWrite={canWrite}
                sidebarVisible={state.sidebar}
                creatingKind={creating?.kind ?? null}
                creatingDeviceId={creating?.deviceId ?? null}
                cwdForDevice={cwdForDevice}
                onSelectDevice={() => undefined}
                onOpenSession={openSession}
                onCreate={createFromEmpty}
                onAddDevice={() => {
                  if (!canWrite) {
                    showToast('正在重新连接，稍候…')
                    return
                  }
                  dispatch({ type: 'modal', modal: { type: 'add-device' } })
                }}
                onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
                onMoreOptions={deviceId =>
                  dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
                }
              />
            ) : (
              <>
                {activeTab?.type === 'terminal' ? renderStrip(activeTab) : null}
                <div className="workspace-stack">
                  {connection === null
                    ? null
                    : resolvedTabs
                        .filter((tab): tab is TerminalTab => tab.type === 'terminal')
                        .map(tab => (
                          <TerminalHost
                            key={tab.key}
                            tab={tab}
                            connection={connection}
                            visible={tab.key === state.activeTab}
                          />
                        ))}
                  {resolvedTabs
                    .filter((tab): tab is EditorTab => tab.type === 'editor')
                    .map(tab => (
                      <EditorWorkspace
                        key={tab.key}
                        tab={tab}
                        active={tab.key === state.activeTab}
                        connection={connection}
                        connectionOpen={state.connection === 'open'}
                        device={state.devices.find(item => item.deviceId === tab.deviceId)}
                        canWrite={canWrite}
                        onDirtyChange={onEditorDirtyChange}
                        registerGuard={registerEditorGuard}
                        onToast={showToast}
                      />
                    ))}
                  {resolvedTabs
                    .filter((tab): tab is ChatTab => tab.type === 'chat')
                    .map(tab => (
                      <ChatWorkspace
                        key={tab.key}
                        tab={tab}
                        active={tab.key === state.activeTab}
                        device={state.devices.find(item => item.deviceId === tab.deviceId)}
                      />
                    ))}
                </div>
              </>
            )}
          </div>
          {state.panel ? (
            <ExecPanel
              execs={state.execs}
              selectedId={state.execSelected}
              execDevice={state.execDevice}
              devices={state.devices}
              connection={state.connection}
              canWrite={canWrite}
              onClose={() => dispatch({ type: 'panel', open: false })}
              onSelect={id => dispatch({ type: 'exec-select', id })}
              onDeviceChange={deviceId => dispatch({ type: 'exec-device', deviceId })}
              onRun={runExec}
              onKill={killExec}
            />
          ) : null}
        </main>

        <StatusBar
          connection={state.connection}
          gatewayUpdating={state.gatewayUpdating}
          gatewayVersion={state.gatewayInfo?.version}
          gatewayUpdateAvailable={gatewayLatest}
          currentTab={activeTab}
          devices={state.devices}
          onTogglePanel={togglePanel}
          onOpenUpdates={() => openSettings('updates')}
        />
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      {state.paletteOpen ? (
        <CommandPalette
          devices={state.devices}
          sessions={state.sessions}
          connection={state.connection}
          activeDeviceId={activeTab?.deviceId}
          onClose={() => dispatch({ type: 'palette', open: false })}
          onOpenSession={openSession}
          onQuickCreate={quickCreate}
          onOpenFolder={deviceId => openFolderDialog(deviceId)}
          onRunPanel={togglePanel}
          onAddDevice={() => {
            if (!canWrite) {
              showToast('正在重新连接，稍候…')
              return
            }
            dispatch({ type: 'modal', modal: { type: 'add-device' } })
          }}
          onSettings={openSettings}
          onToggleSidebar={() => dispatch({ type: 'sidebar', visible: !state.sidebar })}
          onLogout={logout}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
        />
      ) : null}

      {modal?.type === 'new-session' ? (
        <NewSessionDialog
          devices={state.devices}
          initialDeviceId={modal.deviceId}
          cwdForDevice={cwdForDevice}
          homeForDevice={homeForDevice}
          busyKind={modal.busyKind ?? null}
          error={modal.error}
          onClose={() => dispatch({ type: 'modal', modal: null })}
          onCreate={(deviceId, kind, cwd, name) => {
            dispatch({
              type: 'modal',
              modal: { type: 'new-session', deviceId, busyKind: kind },
            })
            void createSession(deviceId, kind, cwd, name, true)
          }}
        />
      ) : null}

      {modal?.type === 'open-folder' ? (
        <OpenFolderDialog
          devices={state.devices}
          initialDeviceId={modal.deviceId}
          cwdForDevice={cwdForDevice}
          homeForDevice={homeForDevice}
          error={modal.error}
          onClose={() => dispatch({ type: 'modal', modal: null })}
          onOpen={(deviceId, path) => {
            dispatch({ type: 'modal', modal: null })
            openEditorTab(deviceId, path)
          }}
        />
      ) : null}

      {modal?.type === 'close-editor'
        ? (() => {
            const tab = state.tabs.find(item => item.key === modal.key)
            if (tab === undefined || tab.type !== 'editor') return null
            const guard = editorGuards.current.get(modal.key)
            return (
              <Modal label={APP_UI.editorCloseTitle} onClose={() => dispatch({ type: 'modal', modal: null })}>
                <div className="dh">
                  <h2>{APP_UI.editorCloseHeading(tab.label)}</h2>
                </div>
                <div className="db">
                  <p style={{ margin: 0 }}>{APP_UI.editorCloseBody}</p>
                </div>
                <div className="df">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => dispatch({ type: 'modal', modal: null })}
                  >
                    {APP_UI.cancel}
                  </button>
                  <button
                    type="button"
                    className="btn"
                    onClick={() => {
                      dispatch({ type: 'modal', modal: null })
                      forceCloseTab(modal.key)
                    }}
                  >
                    {APP_UI.noSave}
                  </button>
                  <button
                    type="button"
                    className="btn pri"
                    disabled={closingEditor}
                    onClick={() => {
                      if (guard === undefined) {
                        dispatch({ type: 'modal', modal: null })
                        forceCloseTab(modal.key)
                        return
                      }
                      setClosingEditor(true)
                      void guard
                        .saveAll()
                        .then(ok => {
                          if (ok) {
                            dispatch({ type: 'modal', modal: null })
                            forceCloseTab(modal.key)
                          }
                        })
                        .finally(() => setClosingEditor(false))
                    }}
                  >
                    {closingEditor ? <span className="spin" /> : null}
                    {APP_UI.saveAndClose}
                  </button>
                </div>
              </Modal>
            )
          })()
        : null}

      {modal?.type === 'device-info'
        ? (() => {
            const device = state.devices.find(item => item.deviceId === modal.deviceId)
            if (device === undefined) return null
            return (
              <DeviceInfoDialog
                device={device}
                connection={state.connection}
                config={state.config}
                updates={state.updates}
                ackedUpdates={state.ackedUpdates}
                availableVersion={availableVersionFor(device)}
                gatewayUpdating={state.gatewayUpdating}
                now={clock}
                onClose={() => dispatch({ type: 'modal', modal: null })}
                onUpdate={version => deviceUpdate(device.deviceId, version)}
                onAck={updateId => dispatch({ type: 'ack-update', updateId })}
                onNewSession={() => {
                  dispatch({
                    type: 'modal',
                    modal: { type: 'new-session', deviceId: device.deviceId },
                  })
                }}
                onRunCommand={() => {
                  dispatch({ type: 'modal', modal: null })
                  dispatch({ type: 'exec-device', deviceId: device.deviceId })
                  dispatch({ type: 'panel', open: true })
                }}
                onRemove={() =>
                  dispatch({ type: 'modal', modal: { type: 'remove-device', deviceId: device.deviceId } })
                }
              />
            )
          })()
        : null}

      {modal?.type === 'remove-device'
        ? (() => {
            const device = state.devices.find(item => item.deviceId === modal.deviceId)
            return (
              <Modal label="移除设备" onClose={() => dispatch({ type: 'modal', modal: null })}>
                <div className="dh">
                  <h2>移除设备「{device?.hostname ?? '设备'}」？</h2>
                </div>
                <div className="db">
                  <p style={{ margin: 0 }}>
                    该设备将无法再连接，需重新安装才能接入；设备上已打开的会话不受影响。
                  </p>
                </div>
                <div className="df">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => dispatch({ type: 'modal', modal: null })}
                  >
                    {APP_UI.cancel}
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    disabled={removingDevice === modal.deviceId}
                    onClick={() => removeDevice(modal.deviceId)}
                  >
                    {removingDevice === modal.deviceId ? <span className="spin" /> : null}
                    移除设备
                  </button>
                </div>
              </Modal>
            )
          })()
        : null}

      {modal?.type === 'add-device' ? (
        <AddDeviceDialog
          devices={state.devices}
          tailnetEntries={state.gatewayInfo?.tailnet?.entries}
          createToken={options => api.createJoinToken(options)}
          onClose={() => dispatch({ type: 'modal', modal: null })}
          onStartSession={deviceId => {
            dispatch({ type: 'clear-new', deviceId })
            dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
          }}
        />
      ) : null}

      {modal?.type === 'prefs' ? (
        <SettingsWindow
          pane={modal.pane}
          devices={state.devices}
          config={state.config}
          gatewayInfo={state.gatewayInfo}
          gatewayUpdating={state.gatewayUpdating}
          updates={state.updates}
          artifacts={state.artifacts}
          connection={state.connection}
          canWrite={canWrite}
          now={clock}
          availableVersionFor={availableVersionFor}
          onClose={() => dispatch({ type: 'modal', modal: null })}
          onPane={pane => dispatch({ type: 'modal', modal: { type: 'prefs', pane } })}
          onApplyConfig={applyConfig}
          onReloadConfig={reloadConfig}
          onGatewayUpdate={gatewayUpdate}
          onDeviceUpdate={(deviceId, version) => deviceUpdate(deviceId, version)}
          onUpload={uploadArtifact}
          onLogout={logout}
        />
      ) : null}

      {modal?.type === 'end-session'
        ? (() => {
            const session = state.sessions[modal.deviceId]?.find(
              item => item.name === modal.session,
            )
            const device = state.devices.find(item => item.deviceId === modal.deviceId)
            const display =
              sessionLabels.get(tabKey(modal.deviceId, modal.session)) ??
              (session === undefined ? modal.session : sessionDisplayName(session))
            return (
              <Modal label="结束会话" onClose={() => dispatch({ type: 'modal', modal: null })}>
                <div className="dh">
                  <h2>结束会话「{display}」？</h2>
                </div>
                <div className="db">
                  <p style={{ margin: 0 }}>会话里正在运行的程序会被停止，无法恢复。</p>
                  <p className="muted small">
                    只想离开的话，关闭标签即可，会话会继续在 {device?.hostname ?? '设备'} 上运行。
                  </p>
                </div>
                <div className="df">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => dispatch({ type: 'modal', modal: null })}
                  >
                    {APP_UI.cancel}
                  </button>
                  <button
                    type="button"
                    className="btn danger"
                    onClick={() => endSession(modal.deviceId, modal.session)}
                  >
                    结束会话
                  </button>
                </div>
              </Modal>
            )
          })()
        : null}

      <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
    </>
  )
}
