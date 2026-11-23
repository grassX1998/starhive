import type { DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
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

import { ApiClient } from './api/client'
import type { AgentSection } from './components/agent/agentModel'
import { CommandPalette } from './components/CommandPalette'
import { ContextMenu, type MenuState } from './components/ContextMenu'
import type { EditorGuard } from './components/editor/EditorWorkspace'
import { Login } from './components/Login'
import type { ProjectWorkspaceHandle } from './components/project/ProjectWorkspace'
import type { TerminalRuntime } from './components/project/terminalTab'
import { projectMarks, type ProjectMark } from './components/ProjectStatusDot'
import { seedWorkspaceState } from './components/shell/appHelpers'
import { AppMainContent } from './components/shell/AppMainContent'
import { buildDeviceMenu, buildProjectMenu, buildShellMenu } from './components/shell/appMenus'
import { AppModals } from './components/shell/AppModals'
import { Sidebar } from './components/Sidebar'
import { StatusBar } from './components/StatusBar'
import { ToastList } from './components/Toasts'
import { ConnectionError, type SocketFactory, type UiConnection } from './conn/UiConnection'
import { AGENT_UI, APP_UI, PROJECT_UI, sessionDisplayNames, type ConnectionPhase } from './copy'
import { useAppConnection } from './hooks/useAppConnection'
import { useDeviceOperations } from './hooks/useDeviceOperations'
import { useHotkeys } from './hooks/useHotkeys'
import { useWorkspaceBootstrap } from './hooks/useV1Migration'
import { initialAppState, reducer, type PrefsPane } from './state/appState'
import {
  patchWorkspace,
  projectHintKey,
  readAckedUpdates,
  readCwd,
  readProjectHints,
  readWorkspace,
  writeAckedUpdates,
  writeActive,
  writeAgentConfigSection,
  writeProjectHints,
} from './state/persistence'
import { parseProjectKey } from './state/projects'
import { terminalKey } from './state/terminalKey'
import {
  initialWorkspaceV2State,
  keyForProject,
  selectAllGroups,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  workspaceV2Reducer,
  type ActiveSelection,
  type WorkspacePatch,
} from './state/workspaceState'

export interface AppProps {
  api?: ApiClient
  createSocket?: SocketFactory
  /** 项目 REST 使用的 fetch；测试注入。 */
  fetch?: (input: string, init?: RequestInit) => Promise<Response>
  now?: () => number
  reconnectBaseMs?: number
}

export function App(props: AppProps): ReactNode {
  const [state, dispatch] = useReducer(reducer, initialAppState, value => ({
    ...value,
    ackedUpdates: readAckedUpdates(),
  }))
  const [ws, wsDispatch] = useReducer(
    workspaceV2Reducer,
    initialWorkspaceV2State,
    seedWorkspaceState,
  )
  const [menu, setMenu] = useState<MenuState | null>(null)
  const [terminalRuntime, setTerminalRuntime] = useState<Record<string, TerminalRuntime>>({})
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
  const editorGuards = useRef(new Map<string, EditorGuard>())
  const workspaceHandles = useRef(new Map<string, ProjectWorkspaceHandle>())
  const connGenRef = useRef(0)
  const agentConfigDirtyRef = useRef(false)
  const groupsCache = useMemo(() => selectAllGroups(ws), [ws])

  const showToast = useCallback(
    (message: string, actionLabel?: string, action?: () => void) => {
      dispatch({ type: 'toast', message, actionLabel, action })
    },
    [],
  )

  const clearMenu = useCallback(() => setMenu(null), [])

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

  const {
    connection,
    loginError,
    loginBusy,
    login,
    logout,
    loadProjects,
    refreshSessions,
    applyUpdateSideEffects,
    applyDeviceRemoved,
  } = useAppConnection({
    api,
    auth: state.auth,
    createSocket: props.createSocket,
    fetch: props.fetch,
    reconnectBaseMs: props.reconnectBaseMs,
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
  })

  useEffect(() => {
    writeAckedUpdates(state.ackedUpdates)
  }, [state.ackedUpdates])

  useWorkspaceBootstrap({
    auth: state.auth,
    devices: ws.devices,
    ws,
    wsRef,
    connectionRef,
    connGenRef,
    wsDispatch,
    applyActive,
    loadProjects,
  })

  const cwdForDevice = useCallback((deviceId: string): string => {
    const remembered = readCwd(deviceId)
    if (remembered !== undefined) return remembered
    const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
    if (device?.home !== undefined) return device.home
    return wsRef.current.sessions[deviceId]?.sessions[0]?.cwd ?? ''
  }, [])

  const homeForDevice = useCallback((deviceId: string): string => {
    const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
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

  const ops = useDeviceOperations({
    api,
    canWrite,
    now,
    stateRef,
    wsRef,
    connectionRef,
    dispatch,
    wsDispatch,
    setTerminalRuntime,
    showToast,
    patchProject,
    activateProject,
    activateLoose,
    cwdForDevice,
    applyUpdateSideEffects,
    applyDeviceRemoved,
  })

  const createFromEmpty = (deviceId: string, kind: SessionKind): void => {
    const cwd = cwdForDevice(deviceId)
    if (cwd === '') {
      dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
      showToast('请先填写工作目录')
      return
    }
    void ops.createLooseSession(deviceId, kind, cwd)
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

  const requestRemoveProject = useCallback((key: string): void => {
    const dirty = wsRef.current.workspaces[key]?.dirty === true
    dispatch({ type: 'modal', modal: { type: 'remove-project', key, dirty } })
  }, [])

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

  const activeSelection = ws.active
  const showAgentConfig = activeSelection?.type === 'agent-config'
  const activeProjectRef =
    activeSelection?.type === 'project' ? parseProjectKey(activeSelection.key) : undefined
  const activeProject =
    activeSelection?.type === 'project'
      ? ws.projects.find(project => keyForProject(project) === activeSelection.key)
      : undefined
  const activePath = activeProject?.path ?? activeProjectRef?.path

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
          void ops.createProjectShell(ref.deviceId, project.path, 'shell', active.key)
          return
        }
      }
      ops.newSession()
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
    const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
    if (device === undefined) return
    setMenu(
      buildDeviceMenu({
        x: event.clientX,
        y: event.clientY,
        device,
        online: device.status === 'online' && state.connection === 'open',
        canWrite,
        gatewayUpdating: state.gatewayUpdating,
        availableVersion: availableVersionFor(device),
        onNewSession: () => ops.newSession(deviceId),
        onOpenFolder: () => openFolderDialog(deviceId),
        onRunCommand: () => {
          dispatch({ type: 'exec-device', deviceId })
          dispatch({ type: 'panel', open: true })
        },
        onDeviceInfo: () => dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } }),
        onDeviceUpdate: version => ops.deviceUpdate(deviceId, version),
        onCopyId: () => copyText(deviceId, '已复制设备 ID'),
      }),
    )
  }

  const projectMenu = (event: ReactMouseEvent, key: string): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const ref = parseProjectKey(key)
    if (ref === undefined) return
    const project = wsRef.current.projects.find(item => keyForProject(item) === key)
    const path = project?.path ?? ref.path
    const device = wsRef.current.devices.find(item => item.deviceId === ref.deviceId)
    setMenu(
      buildProjectMenu({
        x: event.clientX,
        y: event.clientY,
        online: device?.status === 'online' && state.connection === 'open',
        canWrite,
        onOpenTerminal: () => {
          void ops.createProjectShell(ref.deviceId, path, 'shell', key)
        },
        onCopyPath: () => copyText(path, PROJECT_UI.copiedPath(path)),
        onRemoveProject: () => requestRemoveProject(key),
      }),
    )
  }

  const shellMenu = (event: ReactMouseEvent, session: SessionInfo): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const active = wsRef.current.active
    if (active?.type !== 'project') return
    const ref = parseProjectKey(active.key)
    if (ref === undefined) return
    const device = wsRef.current.devices.find(item => item.deviceId === ref.deviceId)
    setMenu(
      buildShellMenu({
        x: event.clientX,
        y: event.clientY,
        session,
        online: device?.status === 'online' && state.connection === 'open',
        onCopyCwd: () => copyText(session.cwd, PROJECT_UI.copiedPath(session.cwd)),
        onEndSession: () =>
          dispatch({
            type: 'modal',
            modal: { type: 'end-session', deviceId: ref.deviceId, session: session.name },
          }),
      }),
    )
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

  const connectionPhase: ConnectionPhase = state.connection
  const openAddDevice = (): void => {
    if (!canWrite) {
      showToast('正在重新连接，稍候…')
      return
    }
    dispatch({ type: 'modal', modal: { type: 'add-device' } })
  }

  const activeDeviceId =
    ws.active?.type === 'project'
      ? activeProjectRef?.deviceId
      : ws.active?.type === 'loose'
        ? ws.active.deviceId
        : undefined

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
          onAddProject={(deviceId, path) => ops.addProject(deviceId, path)}
          onDismissSuggestion={dismissSuggestion}
          onProjectMenu={projectMenu}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
          onDeviceMenu={deviceMenu}
          onDeviceUpdate={(deviceId, version) => ops.deviceUpdate(deviceId, version)}
          onClearNew={deviceId => dispatch({ type: 'clear-new', deviceId })}
          onAddDevice={openAddDevice}
          onSettings={() => openSettings('general')}
          onAgentConfig={openAgentConfig}
          onPalette={openPalette}
          onUnsupported={message => showToast(message)}
        />

        <AppMainContent
          api={api}
          ws={ws}
          state={state}
          connection={connection}
          connectionPhase={connectionPhase}
          canWrite={canWrite}
          showAgentConfig={showAgentConfig}
          looseSession={looseSession}
          looseDevice={looseDevice}
          sessionLabels={sessionLabels}
          sessionsMap={sessionsMap}
          terminalRuntime={terminalRuntime}
          mountedKeys={mountedKeys}
          agentConfigDirtyRef={agentConfigDirtyRef}
          cwdForDevice={cwdForDevice}
          onRegisterWorkspaceHandle={registerWorkspaceHandle}
          onPatchProject={patchProject}
          onDirtyChange={handleDirtyChange}
          onRegisterEditorGuard={registerEditorGuard}
          onToast={showToast}
          onCreateProjectShell={(deviceId, path, kind, key) => {
            void ops.createProjectShell(deviceId, path, kind, key)
          }}
          onReconnectTerminal={key => connectionRef.current?.reopenTerminal(key)}
          onShellMenu={shellMenu}
          onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
          onAddProject={(deviceId, path) => ops.addProject(deviceId, path)}
          onOpenSessionAnywhere={ops.openSessionAnywhere}
          onCreateFromEmpty={createFromEmpty}
          onAddDevice={openAddDevice}
          onMoreSessionOptions={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
          }
          onDeviceUpdate={(deviceId, version) => ops.deviceUpdate(deviceId, version)}
          onOpenUpdates={() => openSettings('updates')}
          onOpenEngineSettings={openAgentConfig}
          onCloseExecPanel={() => dispatch({ type: 'panel', open: false })}
          onSelectExec={id => dispatch({ type: 'exec-select', id })}
          onExecDeviceChange={deviceId => dispatch({ type: 'exec-device', deviceId })}
          onRunExec={ops.runExec}
          onKillExec={ops.killExec}
        />

        <StatusBar
          connection={connectionPhase}
          gatewayUpdating={state.gatewayUpdating}
          gatewayVersion={state.gatewayInfo?.version}
          gatewayUpdateAvailable={gatewayLatest}
          deviceId={activeDeviceId}
          projectPath={ws.active?.type === 'project' ? activePath : looseSession?.cwd}
          devices={ws.devices}
          onTogglePanel={togglePanel}
          onOpenUpdates={() => openSettings('updates')}
        />
      </div>

      <ContextMenu menu={menu} onClose={clearMenu} />

      {state.paletteOpen ? (
        <CommandPalette
          devices={ws.devices}
          sessions={sessionsMap}
          projects={ws.projects}
          connection={connectionPhase}
          activeDeviceId={activeDeviceId}
          onClose={() => dispatch({ type: 'palette', open: false })}
          onActivateProject={activateProject}
          onOpenSession={ops.openSessionAnywhere}
          onQuickCreate={ops.quickCreate}
          onOpenFolder={deviceId => openFolderDialog(deviceId)}
          onRunPanel={togglePanel}
          onAddDevice={openAddDevice}
          onSettings={openSettings}
          onAgentConfig={openAgentConfig}
          onToggleSidebar={() => dispatch({ type: 'sidebar', visible: !state.sidebar })}
          onLogout={logout}
          onDeviceInfo={deviceId =>
            dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
          }
        />
      ) : null}

      <AppModals
        modal={state.modal}
        api={api}
        ws={ws}
        config={state.config}
        gatewayInfo={state.gatewayInfo}
        gatewayUpdating={state.gatewayUpdating}
        updates={state.updates}
        artifacts={state.artifacts}
        ackedUpdates={state.ackedUpdates}
        connectionPhase={connectionPhase}
        canWrite={canWrite}
        clock={clock}
        sessionLabels={sessionLabels}
        editorGuards={editorGuards}
        availableVersionFor={availableVersionFor}
        cwdForDevice={cwdForDevice}
        homeForDevice={homeForDevice}
        listDirectory={listDirectory}
        dispatch={dispatch}
        wsDispatch={wsDispatch}
        onCreateSession={ops.createSession}
        onAddProject={ops.addProject}
        onPerformRemoveProject={ops.performRemoveProject}
        onRemoveDevice={ops.removeDevice}
        onDeviceUpdate={ops.deviceUpdate}
        onGatewayUpdate={ops.gatewayUpdate}
        onApplyConfig={ops.applyConfig}
        onReloadConfig={ops.reloadConfig}
        onUploadArtifact={ops.uploadArtifact}
        onLogout={logout}
        onOpenAgentConfig={openAgentConfig}
        onEndSession={ops.endSession}
      />

      <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
    </>
  )
}
