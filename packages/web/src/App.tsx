import type { SessionKind } from '@starhive/protocol'
import { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'

import { ApiClient } from './api/client'
import { ContextMenu, type MenuState } from './components/ContextMenu'
import { ErrorBoundary } from './components/ErrorBoundary'
import { lazyWithRecovery } from './lazy'

const CommandPalette = lazyWithRecovery(() => import('./components/CommandPalette').then(m => ({ default: m.CommandPalette })))
const HostAgentDrawer = lazyWithRecovery(() => import('./components/hostAgent/HostAgentDrawer').then(m => ({ default: m.HostAgentDrawer })))
import type { EditorGuard } from './components/editor/EditorWorkspace'
import type { ProjectWorkspaceHandle } from './components/project/ProjectWorkspace'
import type { TerminalRuntime } from './components/project/terminalTab'
import { AppArchiveModals } from './components/shell/AppArchiveModals'
import { renderAppEntryGate } from './components/shell/AppEntryGate'
import { seedWorkspaceState } from './components/shell/appHelpers'
import { AppMainContent } from './components/shell/AppMainContent'
import { AppModals } from './components/shell/AppModals'
import { Sidebar } from './components/Sidebar'
import {
  readSidebarTab,
  readSidebarTaskScope,
  type SidebarTab,
  type TaskQueueScope,
} from './components/sidebar/taskQueue'
import { StatusBar } from './components/StatusBar'
import { ToastList } from './components/Toasts'
import { ConnectionError, type SocketFactory } from './conn/types'
import type { UiConnection } from './conn/UiConnection'
import type { ConnectionPhase } from './copy'
import { useAppConnection } from './hooks/useAppConnection'
import { useAppHotkeysAndMenus } from './hooks/useAppHotkeysAndMenus'
import { useAppShellActions } from './hooks/useAppShellActions'
import { useDeviceChats } from './hooks/useDeviceChats'
import { useDesktopClientUpdate } from './hooks/useDesktopClientUpdate'
import { useDeviceOperations } from './hooks/useDeviceOperations'
import { useEnabledEngines } from './hooks/useEnabledEngines'
import { useProjectChatActions } from './hooks/useProjectChatActions'
import { useWorkspaceBootstrap } from './hooks/useV1Migration'
import { useViewportMode } from './hooks/useViewportMode'
import { useWorkspaceViewModel } from './hooks/useWorkspaceViewModel'
import { initialAppState, reducer } from './state/appState'
import {
  readAckedUpdates,
  readProjectHints,
  readProjectOpen,
  writeAckedUpdates,
} from './state/persistence'
import { collectWorktreePaths, stripWorktreeSessionsFromGroups } from './state/projects'
import {
  initialWorkspaceV2State,
  selectAllGroups,
  selectOrphanWorkspaces,
  workspaceV2Reducer,
} from './state/workspaceState'

export interface AppProps {
  api?: ApiClient
  createSocket?: SocketFactory
  now?: () => number
  reconnectBaseMs?: number
}

export function App(props: AppProps): ReactNode {
  const viewportMode = useViewportMode()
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
  const networkPolicyDirtyRef = useRef(false)
  const [networkPolicyDeviceId, setNetworkPolicyDeviceId] = useState<string | undefined>(undefined)
  const [hostAgentOpen, setHostAgentOpen] = useState(false)
  const rawGroupsCache = useMemo(() => selectAllGroups(ws), [ws])

  const showToast = useCallback(
    (message: string, actionLabel?: string, action?: () => void) => {
      dispatch({ type: 'toast', message, actionLabel, action })
    },
    [],
  )
  const desktopClientUpdate = useDesktopClientUpdate(showToast)

  const clearMenu = useCallback(() => setMenu(null), [])

  const registerEditorGuard = useCallback((key: string, guard: EditorGuard | null): void => {
    if (guard === null) editorGuards.current.delete(key)
    else editorGuards.current.set(key, guard)
  }, [])

  const handleDirtyChange = useCallback((key: string, dirty: boolean): void => {
    wsDispatch({ type: 'workspace-dirty', key, dirty })
  }, [])

  const canWrite = state.connection === 'open' && !state.gatewayUpdating

  const {
    patchProject,
    applyActive,
    openAgentConfig,
    openNetworkPolicy,
    activateProject,
    activateLoose,
    cwdForDevice,
    homeForDevice,
    togglePanel,
    copyText,
    closeLayers,
    openPalette,
    openSettings,
    openFolderDialog,
    requestRemoveProject,
    dismissSuggestion,
    getActiveHandle,
    availableVersionFor,
    createLoginTerminalHelper,
  } = useAppShellActions({
    canWrite,
    menu,
    setMenu,
    setHints,
    setNetworkPolicyDeviceId,
    stateRef,
    wsRef,
    workspaceHandles,
    agentConfigDirtyRef,
    networkPolicyDirtyRef,
    dispatch,
    wsDispatch,
    showToast,
  })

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
    refreshGatewayInfo,
    loadProjects,
    refreshSessions,
    applyUpdateSideEffects,
    applyDeviceRemoved,
  } = useAppConnection({
    api,
    auth: state.auth,
    clientMode: state.gatewayInfo?.clientMode,
    createSocket: props.createSocket,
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

  const enabledEnginesByDevice = useEnabledEngines(api, state.auth, connection, ws.devices)

  useWorkspaceBootstrap({
    api,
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

  const requireConnection = (): UiConnection => {
    if (connectionRef.current === null) throw new ConnectionError('INTERNAL', 'connection is not open')
    return connectionRef.current
  }
  const listDirectory = useCallback(async (id: string, p: string) => requireConnection().listDirectory(id, p), [])
  const makeDirectory = useCallback(
    async (id: string, p: string, recursive?: boolean) => requireConnection().makeDirectory(id, p, recursive),
    [],
  )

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

  const handleOpenLoginTerminal = useMemo(
    () => createLoginTerminalHelper(ops.createSession),
    [createLoginTerminalHelper, ops.createSession],
  )

  const toggleDevice = (deviceId: string): void => {
    const opening = stateRef.current.expanded[deviceId] !== true
    dispatch({ type: 'toggle-device', deviceId })
    if (opening) {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device !== undefined) void refreshSessions(device, true)
    }
  }

  const gatewayLatest = state.gatewayInfo?.updateAvailable?.version

  const {
    chatsByDevice,
    projectChatsByKey,
    loadedChatDevices,
    refreshDeviceChats,
    upsertChat,
    removeChat,
    reportChatTasks,
  } = useDeviceChats({
      connection,
      connectionOpen: state.connection === 'open',
      devices: ws.devices,
      projects: ws.projects,
    })
  const worktreePathsByDevice = useMemo(() => {
    const map: Record<string, string[]> = {}
    for (const [deviceId, chats] of Object.entries(chatsByDevice)) {
      const paths = collectWorktreePaths(chats)
      if (paths.length > 0) map[deviceId] = paths
    }
    return map
  }, [chatsByDevice])
  const groupsCache = useMemo(
    () => stripWorktreeSessionsFromGroups(rawGroupsCache, worktreePathsByDevice),
    [rawGroupsCache, worktreePathsByDevice],
  )
  const chatActions = useProjectChatActions({
    connectionRef,
    wsRef,
    workspaceHandles,
    projectChatsByKey,
    chatsByDevice,
    loadedChatDevices,
    now,
    activateProject,
    patchProject,
    upsertChat,
    removeChat,
    refreshDeviceChats,
    refreshSessions,
    showToast,
  })

  const [projectOpen, setProjectOpen] = useState<Record<string, boolean>>(() => readProjectOpen())
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(() => readSidebarTab())
  const [taskQueueScope, setTaskQueueScope] = useState<TaskQueueScope>(() => readSidebarTaskScope())
  const {
    showAgentConfig,
    showNetworkPolicy,
    activePath,
    activeDeviceId,
    looseSession,
    looseDevice,
    sessionLabels,
    sessionsMap,
    projectMarksByKey,
    projectOrder,
    sessionEntries,
    sessionOrder,
    mountedKeys,
  } = useWorkspaceViewModel({
    state,
    ws,
    groupsCache,
    projectChatsByKey,
    chatsByDevice,
    loadedChatDevices,
    projectOpen,
    sidebarTab,
    taskQueueScope,
    terminalRuntime,
  })
  const { deviceMenu, projectMenu, shellMenu } = useAppHotkeysAndMenus({
    state,
    projectOrder,
    sessionEntries,
    menu,
    setMenu,
    canWrite,
    stateRef,
    wsRef,
    dispatch,
    availableVersionFor,
    getActiveHandle,
    activateProject,
    onActivateProjectChat: chatActions.openProjectChat,
    closeLayers,
    openPalette,
    openSettings,
    openFolderDialog,
    togglePanel,
    copyText,
    requestRemoveProject,
    onNewSession: ops.newSession,
    onCreateProjectShell: ops.createProjectShell,
    onDeviceUpdate: ops.deviceUpdate,
  })

  const registerWorkspaceHandle = useCallback(
    (key: string, handle: ProjectWorkspaceHandle | null): void => {
      if (handle === null) workspaceHandles.current.delete(key)
      else workspaceHandles.current.set(key, handle)
    },
    [],
  )

  const connectionPhase: ConnectionPhase = state.connection
  const gated = renderAppEntryGate({
    auth: state.auth,
    viewportMode,
    loginExpired: state.loginExpired,
    loginBusy,
    loginError,
    onLogin: login,
    api,
    connection,
    connectionPhase,
    gatewayInfo: state.gatewayInfo,
    devices: ws.devices,
    projects: ws.projects,
    chatsByDevice,
    sessionsByDevice: sessionsMap,
    canWrite,
    clock,
    toasts: state.toasts,
    onDismissToast: id => dispatch({ type: 'dismiss-toast', id }),
    onRefreshGatewayInfo: refreshGatewayInfo,
    onCreateShell: (deviceId, cwd) => {
      void ops.createSession(deviceId, 'shell', cwd, undefined, false)
    },
    onRefreshChats: refreshDeviceChats,
    onToast: showToast,
    onLogout: logout,
  })
  if (gated !== null) return gated
  const openAddDevice = (): void => {
    if (!canWrite) {
      showToast('正在重新连接，稍候…')
      return
    }
    dispatch({ type: 'modal', modal: { type: 'add-device' } })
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
          projectChats={projectChatsByKey}
          deviceChats={chatsByDevice}
          loadedChatDevices={loadedChatDevices}
          {...(enabledEnginesByDevice === undefined ? {} : { enabledEnginesByDevice })}
          workspaces={ws.workspaces}
          projectOrder={projectOrder}
          sessionOrder={sessionOrder}
          projectOpen={projectOpen}
          onProjectOpenChange={setProjectOpen}
          sidebarTab={sidebarTab}
          onSidebarTabChange={setSidebarTab}
          taskQueueScope={taskQueueScope}
          onTaskQueueScopeChange={setTaskQueueScope}
          hints={hints}
          orphans={selectOrphanWorkspaces(ws).map(orphan => ({
            key: orphan.key,
            scene: orphan.workspace,
          }))}
          onToggleDevice={toggleDevice}
          onActivateProject={activateProject}
          onActivateProjectChat={chatActions.openProjectChat}
          onCreateProjectChat={chatActions.handleCreateProjectChat}
          onStartTaskDraft={chatActions.handleStartTaskDraft}
          onArchiveProjectChat={chatActions.handleArchiveProjectChat}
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
          onAgentConfig={() => openAgentConfig()}
          onNetworkPolicy={() => openNetworkPolicy()}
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
          showNetworkPolicy={showNetworkPolicy}
          {...(networkPolicyDeviceId !== undefined ? { networkPolicyDeviceId } : {})}
          looseSession={looseSession}
          looseDevice={looseDevice}
          sessionLabels={sessionLabels}
          sessionsMap={sessionsMap}
          projectChatsByKey={projectChatsByKey}
          chatsByDevice={chatsByDevice}
          loadedChatDevices={loadedChatDevices}
          {...(enabledEnginesByDevice === undefined ? {} : { enabledEnginesByDevice })}
          terminalRuntime={terminalRuntime}
          mountedKeys={mountedKeys}
          agentConfigDirtyRef={agentConfigDirtyRef}
          networkPolicyDirtyRef={networkPolicyDirtyRef}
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
          onOpenProjectSettings={key => dispatch({ type: 'modal', modal: { type: 'project-scm', key } })}
          onOpenLoginTerminal={handleOpenLoginTerminal}
          draftRequests={chatActions.taskDraftRequests}
          onDraftDismiss={chatActions.dismissTaskDraft}
          onArchiveChat={chatActions.handleArchiveProjectChat}
          onOpenProjectChat={chatActions.openProjectChat}
          onChatListChanged={refreshDeviceChats}
          onReportChatTasks={reportChatTasks}
          onCloseExecPanel={() => dispatch({ type: 'panel', open: false })}
          onSelectExec={id => dispatch({ type: 'exec-select', id })}
          onExecDeviceChange={deviceId => dispatch({ type: 'exec-device', deviceId })}
          onRunExec={ops.runExec}
          onKillExec={ops.killExec}
        />

        <StatusBar
          connection={connectionPhase} gatewayUpdating={state.gatewayUpdating}
          gatewayVersion={state.gatewayInfo?.version} gatewayUpdateAvailable={gatewayLatest}
          deviceId={activeDeviceId} devices={ws.devices}
          projectPath={ws.active?.type === 'project' ? activePath : looseSession?.cwd}
          onOpenHostAgent={() => setHostAgentOpen(true)}
          {...(desktopClientUpdate.isDesktop ? {
            desktopUpdate: desktopClientUpdate.updateState,
            onInstallDesktopUpdate: () => void desktopClientUpdate.installUpdate(),
          } : {})}
          onOpenUpdates={() => openSettings('updates')}
        />
      </div>

      {hostAgentOpen ? (
        <ErrorBoundary variant="modal" resetKey="host-agent" onClose={() => setHostAgentOpen(false)}>
          <Suspense fallback={null}>
            <HostAgentDrawer open={hostAgentOpen} connection={connection} devices={ws.devices} projects={ws.projects} {...(activeDeviceId !== undefined ? { initialDeviceId: activeDeviceId } : {})} {...(ws.active?.type === 'project' && activePath ? { initialProjectPath: activePath } : {})} onClose={() => setHostAgentOpen(false)} onToast={msg => showToast(msg)} />
          </Suspense>
        </ErrorBoundary>
      ) : null}

      <ContextMenu menu={menu} onClose={clearMenu} />

      {state.paletteOpen ? (
        <ErrorBoundary
          variant="modal"
          resetKey="command-palette"
          onClose={() => dispatch({ type: 'palette', open: false })}
        >
          <Suspense fallback={null}>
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
              onAgentConfig={() => openAgentConfig()}
              onToggleSidebar={() => dispatch({ type: 'sidebar', visible: !state.sidebar })}
              onLogout={logout}
              onDeviceInfo={deviceId => dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })}
              onRenameDevice={deviceId => dispatch({ type: 'modal', modal: { type: 'rename-device', deviceId } })}
            />
          </Suspense>
        </ErrorBoundary>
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
        uiConnection={connection}
        canWrite={canWrite}
        clock={clock}
        sessionLabels={sessionLabels}
        editorGuards={editorGuards}
        availableVersionFor={availableVersionFor}
        cwdForDevice={cwdForDevice}
        homeForDevice={homeForDevice}
        listDirectory={listDirectory}
        makeDirectory={makeDirectory}
        dispatch={dispatch}
        wsDispatch={wsDispatch}
        onCreateSession={ops.createSession}
        onAddProject={ops.addProject}
        onPerformRemoveProject={ops.performRemoveProject}
        onRemoveDevice={ops.removeDevice}
        onRenameDevice={ops.renameDevice}
        onDeviceUpdate={ops.deviceUpdate}
        onGatewayUpdate={ops.gatewayUpdate}
        onApplyConfig={ops.applyConfig}
        onReloadConfig={ops.reloadConfig}
        onUploadArtifact={ops.uploadArtifact}
        onLogout={logout}
        onOpenAgentConfig={() => openAgentConfig()}
        onOpenNetworkPolicy={deviceId => openNetworkPolicy(deviceId)}
        onEndSession={ops.endSession}
        onToast={showToast}
      />
      <AppArchiveModals
        connection={connection}
        devices={ws.devices}
        sessionsMap={sessionsMap}
        projectChatsByKey={projectChatsByKey}
        chatsByDevice={chatsByDevice}
        loadedChatDevices={loadedChatDevices}
        archiveConfirm={chatActions.archiveConfirm}
        archivingChat={chatActions.archivingChat}
        taskArchiveTarget={chatActions.taskArchiveTarget}
        homeForDevice={homeForDevice}
        onCancelArchiveConfirm={chatActions.cancelArchiveConfirm}
        onConfirmArchiveChat={() => void chatActions.confirmArchiveChat()}
        onOpenSubtask={chatActions.openProjectChat}
        onSubtasksArchived={chatActions.syncArchivedChats}
        onCancelTaskArchive={chatActions.cancelTaskArchive}
        onTaskArchived={chatActions.handleTaskArchived}
      />

      <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
    </>
  )
}
