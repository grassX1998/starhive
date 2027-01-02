import { STARHIVE_BOT_ID, type SessionKind } from '@starhive/protocol'
import { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'

import { ApiClient } from './api/client'
import { BotEditorModal } from './components/bot/BotEditorModal'
import { useBotShellController } from './components/bot/useBotShellController'
import { BotForwardContext, useBotForwardController } from './components/chat/BotForwardContext'
import { SubscriptionAccountsProvider } from './components/chat/SubscriptionAccountsContext'
import { ContextMenu, type MenuState } from './components/ContextMenu'
import { ErrorBoundary } from './components/ErrorBoundary'
import { lazyWithRecovery } from './lazy'

const CommandPalette = lazyWithRecovery(() => import('./components/CommandPalette').then(m => ({ default: m.CommandPalette })))
import type { EditorGuard } from './components/editor/EditorWorkspace'
import type { ProjectWorkspaceHandle } from './components/project/ProjectWorkspace'
import type { TerminalRuntime } from './components/project/terminalTab'
import { AppArchiveModals } from './components/shell/AppArchiveModals'
import { renderAppEntryGate } from './components/shell/AppEntryGate'
import { BootstrapRecoveryBar } from './components/shell/BootstrapRecoveryBar'
import { seedWorkspaceState } from './components/shell/appHelpers'
import { AppMainContent } from './components/shell/AppMainContent'
import { AppModals } from './components/shell/AppModals'
import { Sidebar } from './components/Sidebar'
import {
  countBadgeAttentionItems,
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
import { useAttentionNotifications } from './hooks/useAttentionNotifications'
import { useDeviceChats } from './hooks/useDeviceChats'
import { useDesktopClientUpdate } from './hooks/useDesktopClientUpdate'
import { useDeviceOperations } from './hooks/useDeviceOperations'
import { useEnabledEngines } from './hooks/useEnabledEngines'
import { useSubscriptionAccounts } from './hooks/useSubscriptionAccounts'
import { useHostAgentInbox } from './hooks/useHostAgentInbox'
import { useProjectChatActions } from './hooks/useProjectChatActions'
import { useWorkspaceBootstrap } from './hooks/useWorkspaceBootstrap'
import { useViewportMode } from './hooks/useViewportMode'
import {
  collectPendingHostAttention,
  useWorkspaceViewModel,
} from './hooks/useWorkspaceViewModel'
import { initialAppState, reducer, type ToastTone } from './state/appState'
import { readAckedUpdates, readProjectHints, writeAckedUpdates } from './state/persistence'
import { collectWorktreePaths, stripWorktreeSessionsFromGroups } from './state/projects'
import { resolveWorkspacePermissions } from './state/workspacePermissions'
import { initialWorkspaceV2State, selectAllGroups, selectOrphanWorkspaces, workspaceV2Reducer } from './state/workspaceState'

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
  const fixedClock = props.now !== undefined ? props.now() : undefined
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
  const rawGroupsCache = useMemo(() => selectAllGroups(ws), [ws])

  const showToast = useCallback(
    (message: string, actionLabel?: string, action?: () => void, tone?: ToastTone) => {
      dispatch({ type: 'toast', message, actionLabel, action, ...(tone !== undefined ? { tone } : {}) })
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

  const canWrite = state.connection === 'open'

  const {
    patchProject,
    applyActive,
    openAgentConfig,
    openNetworkPolicy,
    activateDevice,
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

  const {
    connection,
    loginError,
    loginBusy,
    bootstrapRetry,
    retryBootstrap,
    login, logout, refreshGatewayInfo, refreshDevices, loadProjects,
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
  const subscriptionAccounts = useSubscriptionAccounts(api, state.auth, connection, ws.devices)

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

  const handleActivateDevice = useCallback(
    (deviceId: string, focusProjectPath?: string): void => {
      activateDevice(deviceId, focusProjectPath)
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device !== undefined) void refreshSessions(device, true)
    },
    [activateDevice, refreshSessions],
  )

  const {
    chatsByDevice,
    projectChatsByKey,
    loadedChatDevices,
    refreshDeviceChats,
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
    activateProject,
    patchProject,
    removeChat,
    refreshDeviceChats,
    refreshSessions,
    showToast,
  })
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(() => readSidebarTab())
  const [taskQueueScope, setTaskQueueScope] = useState<TaskQueueScope>(() => readSidebarTaskScope())
  const openProject = useCallback((key: string): void => { chatActions.dismissTaskDraft(key); activateProject(key) }, [activateProject, chatActions])
  const botShell = useBotShellController({ api, auth: state.auth, connection, connectionOpen: state.connection === 'open', active: ws.active, projects: ws.projects, wsDispatch, openProjectChat: chatActions.openProjectChat, openProject, addProject: ops.addProject, onToast: showToast })
  const starhiveHostDeviceId = useMemo(() => botShell.bots.find(b => b.archived !== true && (b.id === STARHIVE_BOT_ID || b.kind === 'starhive'))?.hostDeviceId, [botShell.bots])
  const inbox = useHostAgentInbox({
    api, auth: state.auth, connection, connectionOpen: state.connection === 'open',
    devices: ws.devices, chatsByDevice,
    ...(starhiveHostDeviceId !== undefined ? { starhiveHostDeviceId } : {}),
    onRefreshDeviceChats: refreshDeviceChats,
    onOpenProjectChat: chatActions.openProjectChat,
    onToast: showToast,
  })
  const workspacePerms = resolveWorkspacePermissions({ connectionCanWrite: canWrite, gatewayWorkspace: state.gatewayInfo?.workspace, workspaceStatus: inbox.workspaceStatus })
  const botForward = useBotForwardController({ bots: botShell.bots, offlineBotIds: botShell.offlineBotIds, activateBot: botShell.activateBot, onToast: showToast })
  useWorkspaceBootstrap({
    auth: state.auth,
    devices: ws.devices,
    bots: botShell.bots,
    botsLoaded: botShell.loaded,
    ws,
    wsRef,
    wsDispatch,
    applyActive,
  })
  const pendingHostAttention = useMemo(
    () =>
      collectPendingHostAttention({
        projects: ws.projects,
        bots: botShell.bots, botSummaries: botShell.summaries, offlineBotIds: botShell.offlineBotIds,
      }),
    [botShell.bots, botShell.offlineBotIds, botShell.summaries, ws.projects],
  )
  const {
    showAgentConfig, showNetworkPolicy, activePath, activeDeviceId, looseSession, looseDevice,
    sessionLabels, sessionsMap, projectMarksByKey, projectOrder, botOrder,
    unifiedAttention, activeAttentionId, mountedKeys,
  } = useWorkspaceViewModel({
    state, ws, groupsCache, projectChatsByKey, chatsByDevice, loadedChatDevices,
    bots: botShell.bots, botSummaries: botShell.summaries, offlineBotIds: botShell.offlineBotIds,
    sidebarTab, taskQueueScope, pendingHostAttention,
    pendingJoinRequests: inbox.pendingJoinRequests, terminalRuntime,
  })
  const openWorkspaceSettings = useCallback((): void => openSettings('workspace'), [openSettings])
  const botLabelsById = useMemo(
    () => Object.fromEntries(botShell.bots.map(b => [b.id, b.name])),
    [botShell.bots],
  )
  const [mobileActiveBotId, setMobileActiveBotId] = useState<string | null>(null)
  const { jumpToNextAttention } = useAttentionNotifications({
    items: unifiedAttention, activeAttentionId, chatApprovalPreviews: inbox.approvalPreviewsByChat,
    botSummaries: botShell.summaries,
    activeBotId: viewportMode === 'mobile' ? mobileActiveBotId : (ws.active?.type === 'bot' ? ws.active.botId : null),
    taskConfirmationsByBotId: botShell.confirmationsByBotId, botLabelsById,
    offlineBotIds: botShell.offlineBotIds, confirmationsReady: botShell.confirmationsReady,
    handleNotificationClicks: viewportMode !== 'mobile',
    onOpenProjectChat: chatActions.openProjectChat, onOpenProject: openProject,
    onOpenDevice: handleActivateDevice, onOpenBot: botShell.activateBot,
    onOpenWorkspaceSettings: openWorkspaceSettings, onToast: showToast,
  })
  const { deviceMenu, projectMenu, shellMenu } = useAppHotkeysAndMenus({
    state, sidebarTab, botOrder, projectOrder, menu, setMenu, canWrite, stateRef, wsRef, dispatch,
    availableVersionFor, getActiveHandle, activateProject, onActivateBot: botShell.activateBot,
    onNextAttention: jumpToNextAttention, closeLayers, openPalette, openSettings, openFolderDialog,
    togglePanel, copyText, requestRemoveProject, onNewSession: ops.newSession,
    onCreateProjectShell: ops.createProjectShell, onDeviceUpdate: ops.deviceUpdate,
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
    auth: state.auth, viewportMode, loginExpired: state.loginExpired, loginBusy, loginError,
    bootstrapRetry, onRetryBootstrap: retryBootstrap,
    onLogin: login, api, connection, connectionPhase, gatewayInfo: state.gatewayInfo,
    devices: ws.devices, projects: ws.projects, chatsByDevice, sessionsByDevice: sessionsMap,
    bots: botShell.bots, botSummaries: botShell.summaries,
    offlineBotIds: botShell.offlineBotIds, onActiveBotChange: setMobileActiveBotId,
    unifiedAttention,
    chatApprovalPreviews: inbox.approvalPreviewsByChat,
    ...(enabledEnginesByDevice === undefined ? {} : { enabledEnginesByDevice }),
    canWrite, clock: fixedClock ?? now(), toasts: state.toasts,
    onDismissToast: id => dispatch({ type: 'dismiss-toast', id }),
    onRefreshGatewayInfo: refreshGatewayInfo, onRefreshDevices: refreshDevices,
    onCreateShell: (deviceId, cwd) => { void ops.createSession(deviceId, 'shell', cwd, undefined, false) },
    onRefreshChats: refreshDeviceChats, onToast: showToast, onLogout: logout,
  })
  if (gated !== null) return <SubscriptionAccountsProvider value={subscriptionAccounts.accounts}>{gated}</SubscriptionAccountsProvider>
  const openSettingsGeneral = (): void => openSettings('general')
  const openSettingsUpdates = (): void => openSettings('updates')
  const openAgentDefault = (): void => openAgentConfig()
  const openNetworkDefault = (): void => openNetworkPolicy()
  const openMoreSessionOptions = (deviceId: string): void => dispatch({ type: 'modal', modal: { type: 'new-session', deviceId } })
  const openProjectSettings = (key: string): void => dispatch({ type: 'modal', modal: { type: 'project-scm', key } })
  const openAddDevice = (): void => { if (!canWrite) { showToast('正在重新连接，稍候…'); return }; dispatch({ type: 'modal', modal: { type: 'add-device' } }) }
  const openDeviceInfo = (deviceId: string): void => dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } })
  const openRunCommand = (deviceId: string): void => { dispatch({ type: 'exec-device', deviceId }); dispatch({ type: 'panel', open: true }) }
  const activeBotDecisionDeckVisible = ws.active?.type === 'bot' && !botShell.offlineBotIds.has(ws.active.botId) && (botShell.summaries[ws.active.botId]?.pendingDecisionsCount ?? 0) > 0

  return (
    <SubscriptionAccountsProvider value={subscriptionAccounts.accounts}>
    <BotForwardContext.Provider value={botForward.contextValue}>
      <BootstrapRecoveryBar api={api} bootstrapRetry={bootstrapRetry} onRetryNow={retryBootstrap} onPaired={refreshGatewayInfo} onToast={showToast} />
      <div className={`app${state.sidebar ? '' : ' noside'}`}>
        <Sidebar
          devices={ws.devices}
          groups={groupsCache}
          newDeviceIds={state.newDeviceIds}
          updates={state.updates}
          ackedUpdates={state.ackedUpdates}
          availableVersionFor={availableVersionFor}
          connection={connectionPhase}
          {...(fixedClock !== undefined ? { now: fixedClock } : {})}
          canWrite={canWrite}
          active={ws.active}
          projectMarks={projectMarksByKey}
          projectChats={projectChatsByKey}
          deviceChats={chatsByDevice}
          bots={botShell.bots}
          botSummaries={botShell.summaries}
          offlineBotIds={botShell.offlineBotIds}
          onActivateBot={botShell.activateBot}
          onCreateBot={botShell.openCreateModal}
          onEditBot={botShell.openEditModal}
          loadedChatDevices={loadedChatDevices}
          workspaces={ws.workspaces}
          sidebarTab={sidebarTab}
          onSidebarTabChange={setSidebarTab}
          taskQueueScope={taskQueueScope}
          onTaskQueueScopeChange={setTaskQueueScope}
          orphans={selectOrphanWorkspaces(ws).map(orphan => ({
            key: orphan.key,
            scene: orphan.workspace,
          }))}
          onActivateDevice={handleActivateDevice}
          onActivateProject={openProject}
          onProjectMenu={projectMenu}
          onActivateProjectChat={chatActions.openProjectChat}
          onArchiveProjectChat={chatActions.handleArchiveProjectChat}
          onOpenFolder={openFolderDialog}
          onDeviceInfo={openDeviceInfo}
          onDeviceMenu={deviceMenu}
          onDeviceUpdate={ops.deviceUpdate}
          onRefreshDevices={refreshDevices}
          onClearNew={deviceId => dispatch({ type: 'clear-new', deviceId })}
          onAddDevice={openAddDevice}
          onSettings={openSettingsGeneral}
          onAgentConfig={openAgentDefault}
          onNetworkPolicy={openNetworkDefault}
          onPalette={openPalette}
          onUnsupported={showToast}
          unifiedAttention={unifiedAttention} deemphasizeAlerts={activeBotDecisionDeckVisible}
          canManageWorkspace={workspacePerms.canWriteWorkspace} canApproveJoin={workspacePerms.canApproveJoin} canRejectJoin={workspacePerms.canRejectJoin}
          inboxBusyIds={inbox.busyIds} chatApprovalPreviews={inbox.approvalPreviewsByChat}
          onOpenWorkspaceSettings={openWorkspaceSettings}
          onQuickApproveChat={(item, decision) => void inbox.quickApproveChat(item, decision)}
          onApproveJoinRequest={(id, host) => void inbox.approveJoinRequest(id, host)}
          onRejectJoinRequest={(id, host) => void inbox.rejectJoinRequest(id, host)}
        />

        <AppMainContent
          api={api}
          ws={ws}
          state={state}
          connection={connection} connectionPhase={connectionPhase} canWrite={canWrite} isWorkspaceRoot={workspacePerms.isRoot}
          showAgentConfig={showAgentConfig} showNetworkPolicy={showNetworkPolicy}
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
          onCreateProjectShell={(deviceId, path, kind, key) => { void ops.createProjectShell(deviceId, path, kind, key) }}
          onReconnectTerminal={key => connectionRef.current?.reopenTerminal(key)}
          onShellMenu={shellMenu}
          onShowSidebar={() => dispatch({ type: 'sidebar', visible: true })}
          onAddProject={ops.addProject}
          onOpenSessionAnywhere={ops.openSessionAnywhere}
          onCreateFromEmpty={createFromEmpty}
          onAddDevice={openAddDevice}
          onMoreSessionOptions={openMoreSessionOptions}
          onDeviceUpdate={ops.deviceUpdate}
          onOpenUpdates={openSettingsUpdates}
          onOpenEngineSettings={openAgentConfig}
          onOpenProjectSettings={openProjectSettings}
          onOpenLoginTerminal={handleOpenLoginTerminal}
          draftRequests={chatActions.taskDraftRequests}
          onDraftDismiss={chatActions.dismissTaskDraft}
          onArchiveChat={chatActions.handleArchiveProjectChat}
          onTasksArchived={chatActions.syncArchivedChats}
          onOpenProjectChat={chatActions.openProjectChat}
          onOpenProjectFile={(projectKey, filePath) => {
            activateProject(projectKey, { keepActiveChat: true })
            patchProject(projectKey, { activeFile: filePath })
          }}
          onActivateProject={openProject}
          onChatListChanged={refreshDeviceChats}
          {...(fixedClock !== undefined ? { now: fixedClock } : {})}
          availableVersionFor={availableVersionFor}
          projectMarks={projectMarksByKey}
          hints={hints}
          onOpenFolder={openFolderDialog}
          onDismissSuggestion={dismissSuggestion}
          onStartTaskDraft={chatActions.handleStartTaskDraft}
          onProjectMenu={projectMenu}
          onDeviceInfo={openDeviceInfo}
          onNewSession={ops.newSession}
          onRunCommand={openRunCommand}
          onActivateLoose={activateLoose}
          onUnsupported={showToast}
          onReportChatTasks={reportChatTasks}
          onCloseExecPanel={() => dispatch({ type: 'panel', open: false })}
          onSelectExec={id => dispatch({ type: 'exec-select', id })}
          onExecDeviceChange={deviceId => dispatch({ type: 'exec-device', deviceId })}
          onRunExec={ops.runExec}
          onKillExec={ops.killExec}
          bots={botShell.bots} returnToBot={botShell.returnToBot} botFocusIntent={botShell.botFocusIntent} onActivateBot={botShell.activateBot}
          onCreateBot={botShell.openCreateModal}
          onEditBot={botShell.openEditModal}
          onOpenBotProjectChat={botShell.openBotProjectChat}
          onOpenBotProject={botShell.openBotProject}
          pendingBotForward={botForward.pendingForward}
          onConsumeBotForward={botForward.consumePendingForward}
        />

        <StatusBar
          connection={connectionPhase}
          gatewayVersion={state.gatewayInfo?.version}
          deviceId={activeDeviceId} devices={ws.devices}
          projectPath={ws.active?.type === 'project' ? activePath : looseSession?.cwd}
          attentionCount={countBadgeAttentionItems(unifiedAttention)}
          onNextAttention={jumpToNextAttention}
          {...(desktopClientUpdate.isDesktop ? {
            ...(desktopClientUpdate.appVersion !== undefined ? { desktopVersion: desktopClientUpdate.appVersion } : {}),
            desktopUpdate: desktopClientUpdate.updateState,
            onInstallDesktopUpdate: () => void desktopClientUpdate.installUpdate(),
          } : {})}
          onOpenUpdates={() => openSettings('updates')}
        />
      </div>

      <ContextMenu menu={menu} onClose={clearMenu} />

      {state.paletteOpen ? (
        <ErrorBoundary
          variant="modal"
          resetKey="command-palette"
          onClose={() => dispatch({ type: 'palette', open: false })}
        >
          <Suspense fallback={null}>
            <CommandPalette
              devices={ws.devices} sessions={sessionsMap} projects={ws.projects} projectChats={projectChatsByKey}
              bots={botShell.bots} offlineBotIds={botShell.offlineBotIds}
              unifiedAttention={unifiedAttention}
              chatApprovalPreviews={inbox.approvalPreviewsByChat}
              pendingHostAttention={pendingHostAttention}
              pendingJoinRequests={inbox.pendingJoinRequests}
              connection={connectionPhase} activeDeviceId={activeDeviceId}
              {...(ws.active?.type === 'project' ? { activeProjectKey: ws.active.key } : {})}
              onClose={() => dispatch({ type: 'palette', open: false })}
              onActivateProject={activateProject} onOpenProjectChat={chatActions.openProjectChat}
              onOpenDevice={handleActivateDevice} onOpenBot={botShell.activateBot}
              onCreateTask={chatActions.handleStartTaskDraft} onNextAttention={jumpToNextAttention}
              onOpenSession={ops.openSessionAnywhere} onQuickCreate={ops.quickCreate}
              onOpenFolder={openFolderDialog} onRunPanel={togglePanel} onAddDevice={openAddDevice}
              onSettings={openSettings} onAgentConfig={() => openAgentConfig()}
              onToggleSidebar={() => dispatch({ type: 'sidebar', visible: !state.sidebar })}
              onLogout={logout} onDeviceInfo={openDeviceInfo}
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
        updates={state.updates}
        artifacts={state.artifacts}
        ackedUpdates={state.ackedUpdates}
        connectionPhase={connectionPhase}
        uiConnection={connection}
        canWrite={canWrite}
        workspacePerms={workspacePerms}
        clock={fixedClock ?? now()}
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

      {botShell.editor.open ? (
        <BotEditorModal {...(botShell.editor.editing !== undefined ? { editing: botShell.editor.editing } : {})} allBots={botShell.bots} devices={ws.devices} projects={ws.projects} onSubmit={botShell.handleSubmitBot} onArchive={botShell.handleArchiveBot} onClose={botShell.closeModal} />
      ) : null}
      <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
    </BotForwardContext.Provider>
    </SubscriptionAccountsProvider>
  )
}
