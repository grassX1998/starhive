import type {
  DeviceSummary,
  Project,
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
import { AgentConfigView } from './components/agent/AgentConfigView'
import type { AgentSection } from './components/agent/agentModel'
import { CommandPalette } from './components/CommandPalette'
import { ContextMenu, type MenuEntry, type MenuState } from './components/ContextMenu'
import { DeviceInfoDialog } from './components/DeviceInfoDialog'
import type { EditorGuard } from './components/editor/EditorWorkspace'
import { EmptyState } from './components/EmptyState'
import { ExecPanel } from './components/ExecPanel'
import { Login } from './components/Login'
import { Modal } from './components/Modal'
import { NewSessionDialog } from './components/NewSessionDialog'
import { OpenFolderDialog } from './components/OpenFolderDialog'
import type { WorkspaceState } from './state/workspaceState'
import { LooseSessionView } from './components/project/LooseSessionView'
import {
  ProjectWorkspace,
  type ProjectWorkspaceHandle,
} from './components/project/ProjectWorkspace'
import type { TerminalRuntime } from './components/project/terminalTab'
import { projectMarks, type ProjectMark } from './components/ProjectStatusDot'
import { SettingsWindow } from './components/SettingsWindow'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { ToastList } from './components/Toasts'
import {
  AGENT_UI,
  APP_UI,
  PROJECT_UI,
  apiErrorText,
  basename,
  deviceCapAvailable,
  networkErrorText,
  sessionDisplayName,
  sessionDisplayNames,
  sessionKindAvailable,
  sessionKindMissingText,
  terminalClosedText,
  terminalFailureText,
  updateHeadline,
  type ConnectionPhase,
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
  initialAppState,
  reducer,
  type ExecRun,
  type ModalState,
  type PrefsPane,
} from './state/appState'
import { planMigration, runMigration } from './state/migrateV1'
import {
  patchWorkspace,
  projectHintKey,
  readActive,
  readAckedUpdates,
  readCwd,
  readMigrationMarker,
  readProjectHints,
  readV1Dock,
  readV1Tabs,
  readWorkspace,
  readWorkspaces,
  writeAckedUpdates,
  writeActive,
  writeAgentConfigSection,
  writeCwd,
  writeMigrationMarker,
  writeProjectHints,
  writeWorkspace,
} from './state/persistence'
import {
  normalizeProjectPath,
  projectForCwd,
  parseProjectKey,
} from './state/projects'
import {
  createWorkspaceState,
  initialWorkspaceV2State,
  keyForProject,
  selectAllGroups,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  workspaceV2Reducer,
  type ActiveSelection,
  type WorkspacePatch,
  type WorkspaceV2State,
} from './state/workspaceState'
import { terminalKey } from './state/terminalKey'

export interface AppProps {
  api?: ApiClient
  createSocket?: SocketFactory
  /** 项目 REST 使用的 fetch；测试注入。 */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  now?: () => number
  reconnectBaseMs?: number
}

function humanError(error: unknown): string {
  if (error instanceof ConnectionError) return apiErrorText(0, error.code)
  if (isApiError(error)) return apiErrorText(error.status, error.code)
  return networkErrorText()
}

function seedWorkspaceState(): WorkspaceV2State {
  try {
    const stored = readWorkspaces()
    const workspaces: Record<string, WorkspaceState> = {}
    for (const [key, scene] of Object.entries(stored)) {
      workspaces[key] = createWorkspaceState(scene)
    }
    return { ...initialWorkspaceV2State, workspaces }
  } catch {
    return initialWorkspaceV2State
  }
}

function findSessionByKey(
  state: WorkspaceV2State,
  key: string,
): { deviceId: string; session: SessionInfo } | undefined {
  for (const [deviceId, snapshot] of Object.entries(state.sessions)) {
    for (const session of snapshot.sessions) {
      if (terminalKey(deviceId, session.name) === key) return { deviceId, session }
    }
  }
  return undefined
}

export function App(props: AppProps): ReactNode {
  const [state, dispatch] = useReducer(reducer, initialAppState, value => ({
    ...value,
    ackedUpdates: readAckedUpdates(),
  }))
  const [ws, wsDispatch] = useReducer(workspaceV2Reducer, initialWorkspaceV2State, seedWorkspaceState)
  const [loginError, setLoginError] = useState('')
  const [loginBusy, setLoginBusy] = useState(false)
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [connection, setConnection] = useState<UiConnection | null>(null)
  const [terminalRuntime, setTerminalRuntime] = useState<Record<string, TerminalRuntime>>({})
  const [closingEditor, setClosingEditor] = useState(false)
  const [hints, setHints] = useState<string[]>(() => {
    try {
      return readProjectHints()
    } catch {
      return []
    }
  })

  const apiRef = useRef<ApiClient | null>(null)
  if (apiRef.current === null) apiRef.current = props.api ?? new ApiClient()
  const api = apiRef.current

  const now = useCallback(() => props.now?.() ?? Date.now(), [props.now])
  const [clock, setClock] = useState(now)
  const stateRef = useRef(state)
  stateRef.current = state
  const wsRef = useRef(ws)
  wsRef.current = ws
  const connectionRef = useRef<UiConnection | null>(null)
  const notifiedRef = useRef(new Set<string>())
  const inFlightSessions = useRef(new Set<string>())
  const execSeq = useRef(0)
  const editorGuards = useRef(new Map<string, EditorGuard>())
  const workspaceHandles = useRef(new Map<string, ProjectWorkspaceHandle>())
  const connGenRef = useRef(0)
  const activeInitRef = useRef(false)
  const migrationRef = useRef(false)
  const agentConfigDirtyRef = useRef(false)
  const groupsCache = useMemo(() => selectAllGroups(ws), [ws])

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

  const handleDirtyChange = useCallback((key: string, dirty: boolean): void => {
    wsDispatch({ type: 'workspace-dirty', key, dirty })
  }, [])

  const patchProject = useCallback(
    (key: string, patch: WorkspacePatch): void => {
      wsDispatch({ type: 'workspace-patch', key, patch })
      try {
        patchWorkspace(key, patch)
      } catch {
        showToast('布局或现场未能保存到浏览器')
      }
    },
    [showToast],
  )

  /** 离开 Agent 配置前确认未保存更改；返回 false 表示用户取消。 */
  const confirmLeaveAgentConfig = useCallback((): boolean => {
    if (wsRef.current.active?.type !== 'agent-config') return true
    if (!agentConfigDirtyRef.current) return true
    if (typeof window.confirm !== 'function') return true
    return window.confirm(AGENT_UI.common.leavingDirty)
  }, [])

  const applyActive = useCallback((selection: ActiveSelection): boolean => {
    if (selection === null) return false
    if (selection.type === 'agent-config') {
      wsDispatch({ type: 'activate-agent-config' })
      return true
    }
    if (selection.type === 'project') {
      const known =
        wsRef.current.projects.some(project => keyForProject(project) === selection.key) ||
        wsRef.current.workspaces[selection.key] !== undefined
      if (!known) return false
      wsDispatch({ type: 'activate-project', key: selection.key })
      return true
    }
    if (!wsRef.current.devices.some(device => device.deviceId === selection.deviceId)) return false
    wsDispatch({
      type: 'activate-loose',
      deviceId: selection.deviceId,
      session: selection.session,
    })
    return true
  }, [])

  const openAgentConfig = useCallback((section?: AgentSection): void => {
    if (section !== undefined) writeAgentConfigSection(section)
    wsDispatch({ type: 'activate-agent-config' })
    writeActive({ type: 'agent-config' })
  }, [])

  const activateProject = useCallback(
    (key: string): void => {
      if (!confirmLeaveAgentConfig()) return
      const known =
        wsRef.current.projects.some(project => keyForProject(project) === key) ||
        wsRef.current.workspaces[key] !== undefined
      if (!known) return
      if (wsRef.current.workspaces[key] === undefined) {
        try {
          const scene = readWorkspace(key)
          if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
        } catch {
          // 读不到现场时按默认布局进入。
        }
      }
      wsDispatch({ type: 'activate-project', key })
      writeActive({ type: 'project', key })
    },
    [confirmLeaveAgentConfig],
  )

  const activateLoose = useCallback(
    (deviceId: string, session: SessionInfo): void => {
      if (!confirmLeaveAgentConfig()) return
      wsDispatch({ type: 'activate-loose', deviceId, session: session.name })
      writeActive({ type: 'loose', deviceId, session: session.name })
    },
    [confirmLeaveAgentConfig],
  )

  useEffect(() => {
    const timer = setInterval(() => setClock(now()), 30_000)
    return () => clearInterval(timer)
  }, [now])

  const loadProjects = useCallback(
    (gen: number): void => {
      const conn = connectionRef.current
      if (conn === null || !conn.isOpen) return
      wsDispatch({ type: 'projects-load-start', connectionGen: gen })
      void conn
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
          } else {
            wsDispatch({ type: 'projects-unsupported', connectionGen: gen, pushSeq })
          }
        })
        .catch(() => {
          if (connGenRef.current !== gen) return
          wsDispatch({ type: 'projects-load-failed', connectionGen: gen })
        })
    },
    [],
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
        dispatch({ type: 'sessions', deviceId: device.deviceId, sessions: result.sessions })
        wsDispatch({ type: 'sessions', deviceId: device.deviceId, sessions: result.sessions })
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
    void api.getGatewayInfo().then(info => dispatch({ type: 'gateway-info', info })).catch(() => undefined)
    void api.listUpdates({ limit: 100 }).then(result => dispatch({ type: 'updates', updates: result.updates })).catch(() => undefined)
    void api.listArtifacts().then(result => dispatch({ type: 'artifacts', artifacts: result.artifacts })).catch(() => undefined)
    void api.getConfig().then(config => dispatch({ type: 'config', config })).catch(() => undefined)
  }, [api])

  const handleUnauthorized = useCallback(() => {
    connectionRef.current?.dispose()
    connectionRef.current = null
    setConnection(null)
    dispatch({ type: 'auth', auth: 'login', expired: true })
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
        wsDispatch({ type: 'devices', devices: result.devices })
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
        wsDispatch({ type: 'devices', devices: result.devices })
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
        dispatch({
          type: 'gateway-updating',
          value: update.status === 'pending' || update.status === 'running',
        })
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

  const applyDeviceRemoved = useCallback((deviceId: string): void => {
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
  }, [])

  const removeDevice = useCallback(
    (deviceId: string): void => {
      if (stateRef.current.modal?.type === 'remove-device') {
        // 防重复点击由按钮 disabled 控制。
      }
      const hostname = stateRef.current.devices.find(device => device.deviceId === deviceId)?.hostname
      void api
        .removeDevice(deviceId)
        .then(() => {
          applyDeviceRemoved(deviceId)
          showToast(hostname === undefined ? '设备已移除' : `${hostname} 已移除`)
        })
        .catch((error: unknown) => showToast(humanError(error)))
    },
    [api, applyDeviceRemoved, showToast],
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
          const list = wsRef.current.devices.some(
            device => device.deviceId === event.device.deviceId,
          )
            ? wsRef.current.devices.map(device =>
                device.deviceId === event.device.deviceId ? event.device : device,
              )
            : [...wsRef.current.devices, event.device]
          wsDispatch({ type: 'devices', devices: list })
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
          const current = stateRef.current.devices.find(
            device => device.deviceId === event.deviceId,
          )
          if (current !== undefined) {
            const updated = { ...current, engines: event.engines }
            dispatch({ type: 'device', device: updated })
            wsDispatch({
              type: 'devices',
              devices: wsRef.current.devices.map(device =>
                device.deviceId === event.deviceId ? updated : device,
              ),
            })
          }
          break
        }
        case 'projects': {
          wsDispatch({ type: 'projects-push', projects: event.projects })
          break
        }
        case 'updates': {
          dispatch({ type: 'updates', updates: event.updates })
          for (const update of event.updates) applyUpdateSideEffects(update)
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
    [applyDeviceRemoved, applyUpdateSideEffects, loadProjects, now, refreshOnline, refreshSessions, showToast],
  )
  const connectionEventHandler = useRef(handleConnectionEvent)
  connectionEventHandler.current = handleConnectionEvent

  useEffect(() => {
    if (state.auth !== 'authed') return
    const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
    const conn = new UiConnection({
      url: `${scheme}://${window.location.host}/ws/ui`,
      createSocket: props.createSocket ?? defaultSocketFactory,
      ...(props.fetch === undefined ? {} : { fetchImpl: props.fetch }),
      reconnectBaseMs: props.reconnectBaseMs ?? 500,
    })
    const unsubscribe = conn.subscribe(event => connectionEventHandler.current(event))
    connectionRef.current = conn
    setConnection(conn)
    conn.connect()
    return () => {
      unsubscribe()
      conn.dispose()
      connectionRef.current = null
      setConnection(null)
    }
  }, [state.auth, props.createSocket, props.fetch, props.reconnectBaseMs])

  useEffect(() => {
    writeAckedUpdates(state.ackedUpdates)
  }, [state.ackedUpdates])

  // 启动后：等设备快照与项目列表（或「不支持」）到位，恢复本窗口选中项。
  useEffect(() => {
    if (state.auth !== 'authed' || activeInitRef.current) return
    if (ws.projectsSync === 'unloaded' || ws.projectsSync === 'loading') return
    if (state.devices.length === 0) return
    activeInitRef.current = true
    let stored: ActiveSelection = null
    try {
      stored = readActive()
    } catch {
      stored = null
    }
    if (stored !== null && applyActive(stored)) return
    const first = ws.projects[0]
    if (first !== undefined) wsDispatch({ type: 'activate-project', key: keyForProject(first) })
  }, [state.auth, state.devices.length, ws.projectsSync, ws.projects, applyActive])

  // 项目列表到位后补齐本浏览器保存的现场（只在缺失时写，不覆盖已加载的值）。
  useEffect(() => {
    if (ws.projectsSync !== 'ready') return
    for (const project of ws.projects) {
      const key = keyForProject(project)
      if (ws.workspaces[key] !== undefined) continue
      try {
        const scene = readWorkspace(key)
        if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
      } catch {
        // 读不到就按默认布局。
      }
    }
  }, [ws.projectsSync, ws.projects, ws.workspaces])

  // v1 → v2 迁移：鉴权 + 设备快照 + hub 项目快照都到位后执行一次；unsupported 不迁移。
  useEffect(() => {
    if (state.auth !== 'authed' || migrationRef.current) return
    if (state.devices.length === 0) return
    if (ws.projectsSync === 'unloaded' || ws.projectsSync === 'loading') return
    migrationRef.current = true
    let marker = false
    try {
      marker = readMigrationMarker()
    } catch {
      return
    }
    if (marker) return
    const conn = connectionRef.current
    if (conn === null) return
    let v1Tabs
    let dock
    let existing
    try {
      v1Tabs = readV1Tabs()
      dock = readV1Dock()
      existing = readWorkspaces()
    } catch {
      return
    }
    const hub = ws.projectsSync === 'unsupported' ? 'unsupported' : ws.projects
    const plan = planMigration(v1Tabs, dock, state.devices, hub, {
      workspaces: existing,
      active: readActive(),
    })
    if (!plan.ready) return
    void runMigration(
      plan,
      {
        listProjects: () => conn.listProjects(),
        addProject: (deviceId, path) => conn.addProject(deviceId, path),
      },
      {
        readWorkspace,
        writeWorkspace,
        readActive,
        writeActive,
        readMigrationMarker,
        writeMigrationMarker,
      },
    )
      .then(outcome => {
        if (outcome.added.length > 0) loadProjects(connGenRef.current)
        for (const key of outcome.written) {
          try {
            const scene = readWorkspace(key)
            if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
          } catch {
            // 单项坏数据跳过。
          }
        }
        if (wsRef.current.active === null && plan.active !== null) applyActive(plan.active)
      })
      .catch(() => undefined)
  }, [state.auth, state.devices, ws.projectsSync, ws.projects, applyActive, loadProjects])

  const cwdForDevice = useCallback((deviceId: string): string => {
    const remembered = readCwd(deviceId)
    if (remembered !== undefined) return remembered
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    if (device?.home !== undefined) return device.home
    return wsRef.current.sessions[deviceId]?.sessions[0]?.cwd ?? ''
  }, [])

  const homeForDevice = useCallback((deviceId: string): string => {
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    if (device?.home !== undefined) return device.home
    return wsRef.current.sessions[deviceId]?.sessions[0]?.cwd ?? ''
  }, [])

  const listDirectory = useCallback((deviceId: string, path: string) => {
    const conn = connectionRef.current
    if (conn === null) {
      return Promise.reject(new ConnectionError('INTERNAL', 'connection is not open'))
    }
    return conn.listDirectory(deviceId, path)
  }, [])

  const canWrite = state.connection === 'open' && !state.gatewayUpdating

  const createProjectShell = useCallback(
    async (
      deviceId: string,
      path: string,
      kind: SessionKind,
      key: string,
    ): Promise<SessionInfo | undefined> => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return undefined
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return undefined
      }
      if (!sessionKindAvailable(device, kind)) {
        showToast(sessionKindMissingText(kind) ?? '这台设备上无法创建这个会话')
        return undefined
      }
      try {
        const result = await api.createSession(deviceId, { kind, cwd: path })
        writeCwd(deviceId, result.session.cwd)
        dispatch({ type: 'add-session', deviceId, session: result.session })
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        const identity = { name: result.session.name, createdAt: result.session.createdAt }
        if (result.session.kind === 'shell') {
          const hidden = (wsRef.current.workspaces[key]?.hiddenShells ?? []).filter(
            shell => !(shell.name === result.session.name && shell.createdAt === result.session.createdAt),
          )
          patchProject(key, {
            activeShell: identity,
            hiddenShells: hidden,
            layout: { shellCollapsed: false },
          })
        } else {
          patchProject(key, {
            activeChatTerminal: identity,
            layout: { chatCollapsed: false },
          })
        }
        return result.session
      } catch (error) {
        showToast(humanError(error))
        return undefined
      }
    },
    [api, canWrite, patchProject, showToast],
  )

  const createLooseSession = useCallback(
    async (deviceId: string, kind: SessionKind, cwd: string): Promise<void> => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      try {
        const result = await api.createSession(deviceId, { kind, cwd })
        writeCwd(deviceId, result.session.cwd)
        dispatch({ type: 'add-session', deviceId, session: result.session })
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        activateLoose(deviceId, result.session)
      } catch (error) {
        showToast(humanError(error))
      }
    },
    [activateLoose, api, canWrite, showToast],
  )

  const newSession = useCallback(
    (deviceId?: string): void => {
      if (!canWrite) {
        showToast('正在重新连接，稍候…')
        return
      }
      let target = deviceId
      if (target === undefined && wsRef.current.active?.type === 'loose') {
        target = wsRef.current.active.deviceId
      }
      if (
        target === undefined &&
        !wsRef.current.devices.some(device => device.status === 'online')
      ) {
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
          dispatch({ type: 'modal', modal: { type: 'new-session', deviceId, error: message } })
        } else {
          showToast(message)
        }
      }
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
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
        const list = [
          ...(wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            session => session.name !== result.session.name,
          ),
          result.session,
        ]
        wsDispatch({ type: 'sessions', deviceId, sessions: list })
        dispatch({ type: 'modal', modal: null })
        activateLoose(deviceId, result.session)
      } catch (error) {
        fail(humanError(error))
      }
    },
    [activateLoose, api, showToast],
  )

  const createFromEmpty = (deviceId: string, kind: SessionKind): void => {
    const cwd = cwdForDevice(deviceId)
    if (cwd === '') {
      dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
      showToast('请先填写工作目录')
      return
    }
    void createLooseSession(deviceId, kind, cwd)
  }

  const quickCreate = useCallback(
    (kind: SessionKind): void => {
      const active = wsRef.current.active
      if (active?.type === 'project') {
        const ref = parseProjectKey(active.key)
        const project = wsRef.current.projects.find(
          item => keyForProject(item) === active.key,
        )
        if (ref !== undefined && project !== undefined) {
          void createProjectShell(ref.deviceId, project.path, kind, active.key)
          return
        }
      }
      const devices = wsRef.current.devices.filter(device => device.status === 'online')
      if (devices.length === 0) {
        showToast(APP_UI.noOnlineDevice)
        return
      }
      const device =
        (active?.type === 'loose'
          ? devices.find(item => item.deviceId === active.deviceId)
          : undefined) ?? devices[0]
      if (device === undefined) return
      void createLooseSession(device.deviceId, kind, cwdForDevice(device.deviceId))
    },
    [createLooseSession, createProjectShell, cwdForDevice, showToast],
  )

  const endSession = useCallback(
    (deviceId: string, session: string): void => {
      void api
        .killSession(deviceId, session)
        .then(() => {
          dispatch({ type: 'remove-session', deviceId, name: session })
          const list = (wsRef.current.sessions[deviceId]?.sessions ?? []).filter(
            item => item.name !== session,
          )
          wsDispatch({ type: 'sessions', deviceId, sessions: list })
          dispatch({ type: 'modal', modal: null })
          setTerminalRuntime(current => {
            const next = { ...current }
            delete next[terminalKey(deviceId, session)]
            return next
          })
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
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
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
    notifiedRef.current.clear()
    setMenu(null)
    dispatch({ type: 'reset' })
    setLoginError('')
  }

  const togglePanel = useCallback((): void => {
    const open = !stateRef.current.panel
    if (open) {
      const deviceId =
        wsRef.current.active?.type === 'loose'
          ? wsRef.current.active.deviceId
          : wsRef.current.devices.find(device => device.status === 'online')?.deviceId ?? null
      dispatch({ type: 'exec-device', deviceId })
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

  const addProject = useCallback(
    (deviceId: string, path: string): void => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined) return
      if (device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      const normalized = normalizeProjectPath(path, device.home)
      if (normalized.status === 'deferred') {
        showToast('无法确定设备主目录，稍后再试')
        return
      }
      if (normalized.status !== 'ok') {
        showToast('请填写设备的绝对路径')
        return
      }
      if (!canWrite || connectionRef.current === null || !connectionRef.current.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      if (wsRef.current.projectsSync === 'unsupported') {
        showToast(PROJECT_UI.projectUnsupported)
        return
      }
      const conn = connectionRef.current
      void conn
        .addProject(deviceId, normalized.path)
        .then(project => {
          wsDispatch({
            type: 'project-added',
            project,
            pushSeq: wsRef.current.pushSeq,
          })
          const key = keyForProject(project)
          try {
            const scene = readWorkspace(key)
            if (scene !== undefined) wsDispatch({ type: 'workspace-patch', key, patch: scene })
          } catch {
            // 忽略坏现场。
          }
          wsDispatch({ type: 'activate-project', key })
          writeActive({ type: 'project', key })
          writeCwd(deviceId, project.path)
        })
        .catch((error: unknown) => {
          showToast(
            isApiError(error) || error instanceof ConnectionError
              ? humanError(error)
              : PROJECT_UI.addProjectFailed,
          )
        })
    },
    [canWrite, showToast],
  )

  const performRemoveProject = useCallback(
    (key: string): void => {
      const ref = parseProjectKey(key)
      if (ref === undefined) return
      const conn = connectionRef.current
      if (conn === null || !conn.isOpen) {
        showToast(APP_UI.reconnectWait)
        return
      }
      void conn
        .removeProject(ref.deviceId, ref.path)
        .then(() => {
          wsDispatch({
            type: 'project-removed',
            deviceId: ref.deviceId,
            path: ref.path,
            pushSeq: wsRef.current.pushSeq,
          })
        })
        .catch((error: unknown) => {
          showToast(
            error instanceof ConnectionError || isApiError(error)
              ? humanError(error)
              : PROJECT_UI.removeProjectFailed,
          )
        })
    },
    [showToast],
  )

  const requestRemoveProject = useCallback(
    (key: string): void => {
      const dirty = wsRef.current.workspaces[key]?.dirty === true
      dispatch({ type: 'modal', modal: { type: 'remove-project', key, dirty } })
    },
    [],
  )

  const toggleDevice = (deviceId: string): void => {
    const opening = stateRef.current.expanded[deviceId] !== true
    dispatch({ type: 'toggle-device', deviceId })
    if (opening) {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device !== undefined) void refreshSessions(device, true)
    }
  }

  const dismissSuggestion = useCallback((deviceId: string, path: string): void => {
    const hint = projectHintKey(deviceId, path)
    setHints(current => {
      if (current.includes(hint)) return current
      const next = [...current, hint]
      try {
        writeProjectHints(next)
      } catch {
        // 纯偏好，写入失败只影响下次启动。
      }
      return next
    })
  }, [])

  const openSessionAnywhere = useCallback(
    (deviceId: string, session: SessionInfo): void => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device === undefined || device.status !== 'online') {
        showToast(APP_UI.deviceOffline)
        return
      }
      const project = projectForCwd(wsRef.current.projects, deviceId, session.cwd, device.home)
      if (project === undefined) {
        activateLoose(deviceId, session)
        return
      }
      const key = keyForProject(project)
      activateProject(key)
      const identity = { name: session.name, createdAt: session.createdAt }
      if (session.kind === 'shell') {
        patchProject(key, {
          activeShell: identity,
          hiddenShells: (wsRef.current.workspaces[key]?.hiddenShells ?? []).filter(
            shell => !(shell.name === session.name && shell.createdAt === session.createdAt),
          ),
          layout: { shellCollapsed: false },
        })
      } else {
        patchProject(key, {
          activeChatTerminal: identity,
          layout: { chatCollapsed: false },
        })
      }
    },
    [activateLoose, activateProject, patchProject, showToast],
  )

  const activeSelection = ws.active
  const showAgentConfig = activeSelection?.type === 'agent-config'
  const activeProjectRef =
    activeSelection?.type === 'project' ? parseProjectKey(activeSelection.key) : undefined
  const activeProject =
    activeSelection?.type === 'project'
      ? ws.projects.find(project => keyForProject(project) === activeSelection.key)
      : undefined
  const activePath = activeProject?.path ?? activeProjectRef?.path
  const activeDevice =
    activeProjectRef === undefined
      ? undefined
      : ws.devices.find(device => device.deviceId === activeProjectRef.deviceId)

  const looseSession =
    activeSelection?.type === 'loose'
      ? ws.sessions[activeSelection.deviceId]?.sessions.find(
          session => session.name === activeSelection.session,
        )
      : undefined
  const looseDevice =
    activeSelection?.type === 'loose'
      ? ws.devices.find(device => device.deviceId === activeSelection.deviceId)
      : undefined

  const sessionLabels = useMemo(() => {
    const labels = new Map<string, string>()
    for (const device of ws.devices) {
      const sessions = ws.sessions[device.deviceId]?.sessions ?? []
      const names = sessionDisplayNames(sessions)
      for (const [name, label] of names) labels.set(terminalKey(device.deviceId, name), label)
    }
    return labels
  }, [ws.devices, ws.sessions])

  const sessionsMap = useMemo(() => {
    const map: Record<string, SessionInfo[]> = {}
    for (const device of ws.devices) map[device.deviceId] = ws.sessions[device.deviceId]?.sessions ?? []
    return map
  }, [ws.devices, ws.sessions])

  const projectMarksByKey = useMemo(() => {
    const result: Record<string, ProjectMark[]> = {}
    for (const device of ws.devices) {
      for (const group of selectDeviceGroups(ws, device.deviceId).groups) {
        const dirty = ws.workspaces[group.key]?.dirty === true
        const disconnected = group.sessions.some(session => {
          const runtime = terminalRuntime[terminalKey(device.deviceId, session.name)]
          return runtime !== undefined && (runtime.status === 'slow' || runtime.status === 'error')
        })
        result[group.key] = projectMarks({ dirty, disconnected })
      }
    }
    for (const orphan of selectOrphanWorkspaces(ws)) {
      result[orphan.key] = projectMarks({ dirty: orphan.workspace.dirty })
    }
    return result
  }, [ws, terminalRuntime])

  const projectOrder = useMemo(() => {
    const groups = groupsCache.filter(group => state.expanded[group.device.deviceId] === true)
    const chosen = groups.length > 0 ? groups : groupsCache
    return chosen.flatMap(group => group.groups.map(item => item.key))
  }, [groupsCache, state.expanded])

  const mountedKeys = useMemo(() => {
    const keys = new Set<string>()
    if (ws.active?.type === 'project') keys.add(ws.active.key)
    for (const [key, workspace] of Object.entries(ws.workspaces)) {
      if (workspace.dirty) keys.add(key)
    }
    return [...keys]
  }, [ws.active, ws.workspaces])

  const getActiveHandle = useCallback((): ProjectWorkspaceHandle | undefined => {
    const active = wsRef.current.active
    if (active?.type !== 'project') return undefined
    return workspaceHandles.current.get(active.key)
  }, [])

  useHotkeys({
    paletteOpen: state.paletteOpen,
    menuOpen: menu !== null,
    modalOpen: state.modal !== null,
    onEscape: closeLayers,
    onPalette: openPalette,
    onSettings: () => openSettings('general'),
    onSelectProject: index => {
      const key = projectOrder[index]
      if (key !== undefined) activateProject(key)
    },
    onToggleSidebar: () => dispatch({ type: 'sidebar', visible: !stateRef.current.sidebar }),
    onToggleChat: () => getActiveHandle()?.toggleChat(),
    onFocusChat: () => getActiveHandle()?.focusChat(),
    onToggleTree: () => getActiveHandle()?.toggleTree(),
    onToggleShell: () => {
      const handle = getActiveHandle()
      if (handle !== undefined) handle.toggleShell()
      else togglePanel()
    },
    onNewTerminal: () => {
      const active = wsRef.current.active
      if (active?.type === 'project') {
        const ref = parseProjectKey(active.key)
        const project = wsRef.current.projects.find(item => keyForProject(item) === active.key)
        if (ref !== undefined && project !== undefined) {
          void createProjectShell(ref.deviceId, project.path, 'shell', active.key)
          return
        }
      }
      newSession()
    },
    onCloseActive: () => {
      const focused = document.activeElement
      const inShell = focused instanceof Element && focused.closest('.shell-panel') !== null
      if (inShell) getActiveHandle()?.hideActiveShell()
      else getActiveHandle()?.requestCloseActive()
    },
  })

  const gatewayLatest = state.gatewayInfo?.updateAvailable?.version
  const availableVersionFor = useCallback(
    (device: DeviceSummary): string | undefined => device.updateAvailable?.version,
    [],
  )

  const deviceMenu = (event: ReactMouseEvent, deviceId: string): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const device = stateRef.current.devices.find(item => item.deviceId === deviceId)
    if (device === undefined) return
    const online = device.status === 'online' && state.connection === 'open'
    const available = availableVersionFor(device)
    const items: MenuEntry[] = [
      {
        label: '新建终端…',
        icon: 'plus',
        disabled: !online || !canWrite,
        onSelect: () => newSession(deviceId),
      },
      {
        label: APP_UI.openFolderMenu,
        icon: 'folder',
        disabled: !online || !canWrite,
        onSelect: () => openFolderDialog(deviceId),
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

  const projectMenu = (event: ReactMouseEvent, key: string): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const ref = parseProjectKey(key)
    if (ref === undefined) return
    const project = wsRef.current.projects.find(item => keyForProject(item) === key)
    const path = project?.path ?? ref.path
    const device = wsRef.current.devices.find(item => item.deviceId === ref.deviceId)
    const online = device?.status === 'online' && state.connection === 'open'
    const items: MenuEntry[] = [
      {
        label: PROJECT_UI.openTerminal,
        icon: 'shell',
        disabled: !online || !canWrite,
        onSelect: () => {
          void createProjectShell(ref.deviceId, path, 'shell', key)
        },
      },
      {
        label: PROJECT_UI.copyPath,
        icon: 'copy',
        onSelect: () => copyText(path, PROJECT_UI.copiedPath(path)),
      },
      { separator: true },
      {
        label: PROJECT_UI.removeProject,
        icon: 'x',
        danger: true,
        disabled: !online,
        onSelect: () => requestRemoveProject(key),
      },
    ]
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: PROJECT_UI.projectMenu,
      items,
    })
  }

  const shellMenu = (event: ReactMouseEvent, session: SessionInfo): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const active = wsRef.current.active
    if (active?.type !== 'project') return
    const ref = parseProjectKey(active.key)
    if (ref === undefined) return
    const device = wsRef.current.devices.find(item => item.deviceId === ref.deviceId)
    const online = device?.status === 'online' && state.connection === 'open'
    setMenu({
      x: event.clientX,
      y: event.clientY,
      label: `${sessionDisplayName(session)} 的操作`,
      items: [
        {
          label: '复制工作目录',
          icon: 'copy',
          onSelect: () => copyText(session.cwd, PROJECT_UI.copiedPath(session.cwd)),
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
              modal: { type: 'end-session', deviceId: ref.deviceId, session: session.name },
            }),
        },
      ],
    })
  }

  const registerWorkspaceHandle = useCallback(
    (key: string, handle: ProjectWorkspaceHandle | null): void => {
      if (handle === null) workspaceHandles.current.delete(key)
      else workspaceHandles.current.set(key, handle)
    },
    [],
  )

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

  const modal: ModalState = state.modal
  const connectionPhase: ConnectionPhase = state.connection
  const renderProjectWorkspace = (key: string, active: boolean): ReactNode => {
    const ref = parseProjectKey(key)
    if (ref === undefined) return null
    const project = ws.projects.find(item => keyForProject(item) === key)
    const path = project?.path ?? ref.path
    const name = basename(path)
    const device = ws.devices.find(item => item.deviceId === ref.deviceId)
    const scene = ws.workspaces[key] ?? createWorkspaceState()
    const group = selectDeviceGroups(ws, ref.deviceId).groups.find(item => item.key === key)
    const sessions = group?.sessions ?? []
    const writable =
      canWrite && device?.status === 'online' && scene.localReason !== 'device-deleted'
    return (
      <ProjectWorkspace
        key={key}
        ref={handle => registerWorkspaceHandle(key, handle)}
        projectKey={key}
        project={project}
        deviceId={ref.deviceId}
        path={path}
        name={name}
        device={device}
        scene={scene}
        sessions={sessions}
        projects={ws.projects}
        labels={sessionLabels}
        runtime={terminalRuntime}
        connection={connection}
        connectionOpen={state.connection === 'open'}
        canWrite={writable}
        sidebarVisible={state.sidebar}
        active={active}
        onPatch={patch => patchProject(key, patch)}
        onDirtyChange={handleDirtyChange}
        registerGuard={registerEditorGuard}
        onToast={showToast}
        onCreateShell={kind => {
          void createProjectShell(ref.deviceId, path, kind, key)
        }}
        onReconnect={terminalKeyValue => connectionRef.current?.reopenTerminal(terminalKeyValue)}
        onShellMenu={shellMenu}
        onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
        onDeviceUpdate={(deviceId, version) => deviceUpdate(deviceId, version)}
        onOpenUpdates={() => openSettings('updates')}
        onOpenEngineSettings={() => openAgentConfig('engines')}
      />
    )
  }

  return (
    <>
      <div className={`app${state.sidebar ? '' : ' noside'}`}>
        <Sidebar
          devices={ws.devices}
          groups={groupsCache}
          expanded={state.expanded}
          newDeviceIds={state.newDeviceIds}
          updates={state.updates}
          ackedUpdates={state.ackedUpdates}
          availableVersionFor={availableVersionFor}
          connection={connectionPhase}
          now={clock}
          canWrite={canWrite}
          active={ws.active}
          projectMarks={projectMarksByKey}
          projectOrder={projectOrder}
          hints={hints}
          orphans={selectOrphanWorkspaces(ws).map(orphan => ({
            key: orphan.key,
            scene: orphan.workspace,
          }))}
          onToggleDevice={toggleDevice}
          onActivateProject={activateProject}
          onActivateLoose={activateLoose}
          onOpenFolder={deviceId => openFolderDialog(deviceId)}
          onAddProject={(deviceId, path) => addProject(deviceId, path)}
          onDismissSuggestion={dismissSuggestion}
          onProjectMenu={projectMenu}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
          onDeviceMenu={deviceMenu}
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
          onAgentConfig={openAgentConfig}
          onPalette={openPalette}
          onUnsupported={message => showToast(message)}
        />

        <main className="main">
          <div className="work">
            {ws.active?.type === 'loose' && looseSession !== undefined ? (
              <LooseSessionView
                deviceId={ws.active.deviceId}
                session={looseSession}
                device={looseDevice}
                label={
                  sessionLabels.get(terminalKey(ws.active.deviceId, looseSession.name)) ??
                  sessionDisplayName(looseSession)
                }
                connection={connection}
                connectionOpen={state.connection === 'open'}
                runtime={terminalRuntime[terminalKey(ws.active.deviceId, looseSession.name)]}
                sidebarVisible={state.sidebar}
                onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
                onOpenAsProject={(deviceId, path) => addProject(deviceId, path)}
                onReconnect={key => connectionRef.current?.reopenTerminal(key)}
              />
            ) : null}
            {showAgentConfig ? (
              <AgentConfigView
                api={api}
                devices={ws.devices}
                connection={connection}
                connectionPhase={connectionPhase}
                canWrite={canWrite}
                sidebarVisible={state.sidebar}
                onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
                onToast={showToast}
                onDirtyChange={dirty => {
                  agentConfigDirtyRef.current = dirty
                }}
              />
            ) : null}
            {ws.active?.type === 'project' ||
            showAgentConfig ||
            (ws.active?.type === 'loose' && looseSession !== undefined) ? null : (
              <EmptyState
                devices={ws.devices}
                sessions={sessionsMap}
                connection={connectionPhase}
                canWrite={canWrite}
                sidebarVisible={state.sidebar}
                creatingKind={null}
                creatingDeviceId={null}
                cwdForDevice={cwdForDevice}
                onSelectDevice={() => undefined}
                onOpenSession={openSessionAnywhere}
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
            )}
            {mountedKeys.length > 0 ? (
              <div
                className="workspace-stack"
                style={ws.active?.type === 'project' ? undefined : { display: 'none' }}
              >
                {mountedKeys.map(key =>
                  renderProjectWorkspace(
                    key,
                    ws.active?.type === 'project' && ws.active.key === key,
                  ),
                )}
              </div>
            ) : null}
          </div>
          {state.panel ? (
            <ExecPanel
              execs={state.execs}
              selectedId={state.execSelected}
              execDevice={state.execDevice}
              devices={ws.devices}
              connection={connectionPhase}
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
          connection={connectionPhase}
          gatewayUpdating={state.gatewayUpdating}
          gatewayVersion={state.gatewayInfo?.version}
          gatewayUpdateAvailable={gatewayLatest}
          deviceId={
            ws.active?.type === 'project'
              ? activeProjectRef?.deviceId
              : ws.active?.type === 'loose'
                ? ws.active.deviceId
                : undefined
          }
          projectPath={ws.active?.type === 'project' ? activePath : looseSession?.cwd}
          devices={ws.devices}
          onTogglePanel={togglePanel}
          onOpenUpdates={() => openSettings('updates')}
        />
      </div>

      <ContextMenu menu={menu} onClose={() => setMenu(null)} />

      {state.paletteOpen ? (
        <CommandPalette
          devices={ws.devices}
          sessions={sessionsMap}
          projects={ws.projects}
          connection={connectionPhase}
          activeDeviceId={
            ws.active?.type === 'project'
              ? activeProjectRef?.deviceId
              : ws.active?.type === 'loose'
                ? ws.active.deviceId
                : undefined
          }
          onClose={() => dispatch({ type: 'palette', open: false })}
          onActivateProject={activateProject}
          onOpenSession={openSessionAnywhere}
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
          onAgentConfig={openAgentConfig}
          onToggleSidebar={() => dispatch({ type: 'sidebar', visible: !state.sidebar })}
          onLogout={logout}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
        />
      ) : null}

      {modal?.type === 'new-session' ? (
        <NewSessionDialog
          devices={ws.devices}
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
          devices={ws.devices}
          initialDeviceId={modal.deviceId}
          cwdForDevice={cwdForDevice}
          homeForDevice={homeForDevice}
          listDirectory={listDirectory}
          error={modal.error}
          onClose={() => dispatch({ type: 'modal', modal: null })}
          onOpen={(deviceId, path) => {
            dispatch({ type: 'modal', modal: null })
            addProject(deviceId, path)
          }}
        />
      ) : null}

      {modal?.type === 'remove-project'
        ? (() => {
            const ref = parseProjectKey(modal.key)
            const path = ref?.path ?? modal.key
            const name = basename(path)
            const guard = editorGuards.current.get(modal.key)
            return (
              <Modal
                label={PROJECT_UI.removeProject}
                onClose={() => dispatch({ type: 'modal', modal: null })}
              >
                <div className="dh">
                  <h2>{PROJECT_UI.removeTitle(name)}</h2>
                </div>
                <div className="db">
                  <p style={{ margin: 0 }}>{PROJECT_UI.removeBody}</p>
                  {modal.dirty ? (
                    <p className="muted small" style={{ marginTop: 8 }}>
                      {PROJECT_UI.removeDirtyBody}
                    </p>
                  ) : null}
                </div>
                <div className="df">
                  <button
                    type="button"
                    className="btn"
                    onClick={() => dispatch({ type: 'modal', modal: null })}
                  >
                    {PROJECT_UI.removeCancel}
                  </button>
                  {modal.dirty ? (
                    <button
                      type="button"
                      className="btn"
                      onClick={() => {
                        wsDispatch({ type: 'workspace-dirty', key: modal.key, dirty: false })
                        dispatch({ type: 'modal', modal: null })
                        performRemoveProject(modal.key)
                      }}
                    >
                      {PROJECT_UI.removeDiscard}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={modal.dirty ? 'btn pri' : 'btn danger'}
                    disabled={modal.dirty && closingEditor}
                    onClick={() => {
                      if (!modal.dirty) {
                        dispatch({ type: 'modal', modal: null })
                        performRemoveProject(modal.key)
                        return
                      }
                      if (guard === undefined) {
                        dispatch({ type: 'modal', modal: null })
                        performRemoveProject(modal.key)
                        return
                      }
                      setClosingEditor(true)
                      void guard
                        .saveAll()
                        .then(ok => {
                          if (ok) {
                            dispatch({ type: 'modal', modal: null })
                            performRemoveProject(modal.key)
                          }
                        })
                        .finally(() => setClosingEditor(false))
                    }}
                  >
                    {closingEditor ? <span className="spin" /> : null}
                    {modal.dirty ? PROJECT_UI.removeSave : PROJECT_UI.removeProject}
                  </button>
                </div>
              </Modal>
            )
          })()
        : null}

      {modal?.type === 'device-info'
        ? (() => {
            const device = ws.devices.find(item => item.deviceId === modal.deviceId)
            if (device === undefined) return null
            return (
              <DeviceInfoDialog
                device={device}
                connection={connectionPhase}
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
                  dispatch({
                    type: 'modal',
                    modal: { type: 'remove-device', deviceId: device.deviceId },
                  })
                }
              />
            )
          })()
        : null}

      {modal?.type === 'remove-device'
        ? (() => {
            const device = ws.devices.find(item => item.deviceId === modal.deviceId)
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
                    onClick={() => removeDevice(modal.deviceId)}
                  >
                    移除设备
                  </button>
                </div>
              </Modal>
            )
          })()
        : null}

      {modal?.type === 'add-device' ? (
        <AddDeviceDialog
          devices={ws.devices}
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
          devices={ws.devices}
          config={state.config}
          gatewayInfo={state.gatewayInfo}
          gatewayUpdating={state.gatewayUpdating}
          updates={state.updates}
          artifacts={state.artifacts}
          connection={connectionPhase}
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
          onOpenAgentConfig={() => {
            dispatch({ type: 'modal', modal: null })
            openAgentConfig()
          }}
        />
      ) : null}

      {modal?.type === 'end-session'
        ? (() => {
            const session = ws.sessions[modal.deviceId]?.sessions.find(
              item => item.name === modal.session,
            )
            const device = ws.devices.find(item => item.deviceId === modal.deviceId)
            const display =
              sessionLabels.get(terminalKey(modal.deviceId, modal.session)) ??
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
