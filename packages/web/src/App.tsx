import type { ChatEngine, ChatSummary, DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import { Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState, type ReactNode } from 'react'

import { ApiClient } from './api/client'
import type { AgentSection } from './components/agent/agentModel'
import { ChatArchiveConfirmModal } from './components/chat/ChatColumnViews'
import { TaskArchiveDialog } from './components/chat/TaskArchiveDialog'
import { engineState, modesForEngine, writeLastEngine } from './components/chat/chatCache'
import { ContextMenu, type MenuState } from './components/ContextMenu'
import { ErrorBoundary } from './components/ErrorBoundary'
import { lazyWithRecovery } from './lazy'

const CommandPalette = lazyWithRecovery(() =>
  import('./components/CommandPalette').then(module => ({ default: module.CommandPalette })),
)
import type { EditorGuard } from './components/editor/EditorWorkspace'
import { Login } from './components/Login'
import type { ProjectWorkspaceHandle } from './components/project/ProjectWorkspace'
import type { TerminalRuntime } from './components/project/terminalTab'
import { seedWorkspaceState } from './components/shell/appHelpers'
import { AppMainContent } from './components/shell/AppMainContent'
import { AppModals } from './components/shell/AppModals'
import { readProjectOpen, Sidebar } from './components/Sidebar'
import { resolveSubtasksForParent } from './components/sidebar/subtaskGraph'
import {
  readSidebarTaskOpen,
  readSidebarTaskScope,
  type TaskQueueScope,
} from './components/sidebar/taskQueue'
import { StatusBar } from './components/StatusBar'
import { ToastList } from './components/Toasts'
import { ConnectionError, type SocketFactory, type UiConnection } from './conn/UiConnection'
import { AGENT_UI, APP_UI, CHAT_UI, KIND_LABEL, TASK_UI, type ConnectionPhase } from './copy'
import { useAppConnection } from './hooks/useAppConnection'
import { useAppWorkspaceDerived } from './hooks/useAppWorkspaceDerived'
import { useDeviceChats } from './hooks/useDeviceChats'
import { useDeviceOperations } from './hooks/useDeviceOperations'
import { useEnabledEngines } from './hooks/useEnabledEngines'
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
import {
  collectWorktreePaths,
  filterSessionsForRoot,
  parseProjectKey,
  stripWorktreeSessionsFromGroups,
} from './state/projects'
import {
  initialWorkspaceV2State,
  keyForProject,
  selectAllGroups,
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
  const networkPolicyDirtyRef = useRef(false)
  const [networkPolicyDeviceId, setNetworkPolicyDeviceId] = useState<string | undefined>(undefined)
  const rawGroupsCache = useMemo(() => selectAllGroups(ws), [ws])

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
    const activeType = wsRef.current.active?.type
    const msg =
      activeType === 'agent-config' && agentConfigDirtyRef.current
        ? AGENT_UI.common.leavingDirty
        : activeType === 'network-policy' && networkPolicyDirtyRef.current
          ? '网络策略有尚未发布的草稿变更，离开将丢失草稿，确定离开吗？'
          : null
    return msg === null || typeof window.confirm !== 'function' || window.confirm(msg)
  }, [])

  const applyActive = useCallback((selection: ActiveSelection): boolean => {
    if (selection === null) return false
    if (selection.type === 'agent-config' || selection.type === 'network-policy') {
      wsDispatch({ type: selection.type === 'agent-config' ? 'activate-agent-config' : 'activate-network-policy' })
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
    wsDispatch({ type: 'activate-loose', deviceId: selection.deviceId, session: selection.session })
    return true
  }, [])

  const openAgentConfig = useCallback((section?: AgentSection): void => {
    if (wsRef.current.active?.type !== 'agent-config' && !confirmLeaveAgentConfig()) return
    if (typeof section === 'string') writeAgentConfigSection(section)
    wsDispatch({ type: 'activate-agent-config' })
    writeActive({ type: 'agent-config' })
  }, [confirmLeaveAgentConfig])

  const openNetworkPolicy = useCallback((deviceId?: string): void => {
    if (wsRef.current.active?.type !== 'network-policy' && !confirmLeaveAgentConfig()) return
    setNetworkPolicyDeviceId(deviceId)
    wsDispatch({ type: 'activate-network-policy' })
    writeActive({ type: 'network-policy' })
  }, [confirmLeaveAgentConfig])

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

  const enabledEnginesByDevice = useEnabledEngines(api, state.auth, connection, ws.devices)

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

  const requireConnection = (): UiConnection => {
    if (connectionRef.current === null) throw new ConnectionError('INTERNAL', 'connection is not open')
    return connectionRef.current
  }
  const listDirectory = useCallback(async (id: string, p: string) => requireConnection().listDirectory(id, p), [])
  const makeDirectory = useCallback(
    async (id: string, p: string, recursive?: boolean) => requireConnection().makeDirectory(id, p, recursive),
    [],
  )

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

  const handleOpenLoginTerminal = useCallback(
    async (deviceId: string, _engine: ChatEngine, cmd: string): Promise<void> => {
      const targetDevice = wsRef.current.devices.find(item => item.deviceId === deviceId)
      const cwd = cwdForDevice(deviceId) || '~'
      await ops.createSession(deviceId, 'shell', cwd, undefined, false)
      showToast(AGENT_UI.enginesV2.loginToast(targetDevice?.hostname ?? deviceId, cmd))
    },
    [cwdForDevice, ops, showToast],
  )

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

  const getActiveHandle = useCallback((): ProjectWorkspaceHandle | undefined => {
    const active = wsRef.current.active
    if (active?.type !== 'project') return undefined
    return workspaceHandles.current.get(active.key)
  }, [])

  const gatewayLatest = state.gatewayInfo?.updateAvailable?.version
  const availableVersionFor = useCallback(
    (device: DeviceSummary): string | undefined => device.updateAvailable?.version,
    [],
  )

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
  const [archiveConfirm, setArchiveConfirm] = useState<{
    key: string
    deviceId: string
    chat: ChatSummary
    label: string
  } | null>(null)
  const [archivingChat, setArchivingChat] = useState(false)
  const [taskArchiveTarget, setTaskArchiveTarget] = useState<{
    key: string
    deviceId: string
    chat: ChatSummary
  } | null>(null)
  const [taskDraftRequests, setTaskDraftRequests] = useState<Record<string, { seq: number }>>({})
  const draftSeqRef = useRef(0)

  const handleStartTaskDraft = useCallback(
    (key: string): void => {
      draftSeqRef.current += 1
      const seq = draftSeqRef.current
      activateProject(key)
      patchProject(key, { layout: { chatCollapsed: false } })
      setTaskDraftRequests(current => ({ ...current, [key]: { seq } }))
      window.setTimeout(() => {
        workspaceHandles.current.get(key)?.focusChat()
      }, 0)
    },
    [activateProject, patchProject],
  )

  const dismissTaskDraft = useCallback((key: string): void => {
    setTaskDraftRequests(current => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])

  const handleCreateProjectChat = useCallback(
    (key: string, engine: ChatEngine): void => {
      const conn = connectionRef.current
      const ref = parseProjectKey(key)
      if (conn === null || ref === undefined) return
      const device = wsRef.current.devices.find(item => item.deviceId === ref.deviceId)
      if (device === undefined || device.status !== 'online') return
      if (engineState(device, engine) !== 'ready') {
        showToast(CHAT_UI.engineNotReady)
        return
      }
      void conn
        .createChat(ref.deviceId, engine, ref.path)
        .then(result => {
          writeLastEngine(engine)
          const nowIso = new Date(now()).toISOString()
          upsertChat(ref.deviceId, {
            chatId: result.chatId,
            engine,
            cwd: ref.path,
            mode: modesForEngine(engine)[0] ?? 'default',
            turnState: 'idle',
            pendingApprovals: 0,
            createdAt: nowIso,
            updatedAt: nowIso,
            lastSeq: 0,
          })
          activateProject(key)
          patchProject(key, {
            activeChatId: result.chatId,
            layout: { chatCollapsed: false },
          })
          refreshDeviceChats(ref.deviceId)
          window.setTimeout(() => {
            workspaceHandles.current.get(key)?.focusChat()
          }, 0)
        })
        .catch(() => showToast(CHAT_UI.createFailed))
    },
    [activateProject, connectionRef, now, patchProject, refreshDeviceChats, showToast, upsertChat, wsRef],
  )

  const syncArchivedChats = useCallback(
    (entries: ReadonlyArray<{ nodeId: string; projectKey: string; chatId: string }>): void => {
      const affectedDevices = new Set<string>()
      for (const entry of entries) {
        removeChat(entry.nodeId, entry.chatId)
        affectedDevices.add(entry.nodeId)
        if (wsRef.current.workspaces[entry.projectKey]?.activeChatId === entry.chatId) {
          const remaining = (projectChatsByKey[entry.projectKey] ?? []).filter(
            item => item.chatId !== entry.chatId && item.archived !== true,
          )
          patchProject(entry.projectKey, { activeChatId: remaining[0]?.chatId ?? null })
        }
      }
      for (const targetDeviceId of affectedDevices) {
        refreshDeviceChats(targetDeviceId)
        const device = wsRef.current.devices.find(item => item.deviceId === targetDeviceId)
        if (device !== undefined) void refreshSessions(device, true)
      }
    },
    [patchProject, projectChatsByKey, refreshDeviceChats, refreshSessions, removeChat, wsRef],
  )

  const performArchiveChat = useCallback(
    async (key: string, deviceId: string, chat: ChatSummary): Promise<void> => {
      const conn = connectionRef.current
      if (conn === null) return
      if (chat.closedAt === undefined) {
        try {
          await conn.closeChat(deviceId, chat.chatId)
        } catch {
          showToast(CHAT_UI.closeChatFailed)
          return
        }
      }
      try {
        await conn.chatArchive(deviceId, chat.chatId, true)
      } catch {
        showToast(CHAT_UI.historyArchiveFailed)
        return
      }
      removeChat(deviceId, chat.chatId)
      const currentActive = wsRef.current.workspaces[key]?.activeChatId
      if (currentActive === chat.chatId) {
        const remaining = (projectChatsByKey[key] ?? []).filter(
          item => item.chatId !== chat.chatId && item.archived !== true,
        )
        patchProject(key, { activeChatId: remaining[0]?.chatId ?? null })
      }
      refreshDeviceChats(deviceId)
    },
    [connectionRef, patchProject, projectChatsByKey, refreshDeviceChats, removeChat, showToast, wsRef],
  )

  const handleArchiveProjectChat = useCallback(
    (key: string, chat: ChatSummary): void => {
      const ref = parseProjectKey(key)
      if (ref === undefined) return
      if (chat.kind === 'task' && chat.worktree !== undefined) {
        setTaskArchiveTarget({ key, deviceId: ref.deviceId, chat })
        return
      }
      const label = chat.title ?? KIND_LABEL[chat.engine]
      if (chat.closedAt === undefined && (chat.turnState === 'running' || chat.pendingApprovals > 0 || (chat.runningSubagents ?? 0) > 0 || (chat.runningBgTasks ?? 0) > 0)) {
        setArchiveConfirm({ key, deviceId: ref.deviceId, chat, label })
        return
      }
      void performArchiveChat(key, ref.deviceId, chat)
    },
    [performArchiveChat],
  )

  const confirmArchiveChat = useCallback(async (): Promise<void> => {
    const target = archiveConfirm
    if (target === null || archivingChat) return
    setArchivingChat(true)
    try {
      await performArchiveChat(target.key, target.deviceId, target.chat)
      setArchiveConfirm(null)
    } finally {
      setArchivingChat(false)
    }
  }, [archiveConfirm, archivingChat, performArchiveChat])

  const [projectOpen, setProjectOpen] = useState<Record<string, boolean>>(() => readProjectOpen())
  const [taskQueueOpen, setTaskQueueOpen] = useState<boolean>(() => readSidebarTaskOpen())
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
    sessionOrder,
    mountedKeys,
    deviceMenu,
    projectMenu,
    shellMenu,
  } = useAppWorkspaceDerived({
    state,
    ws,
    groupsCache,
    projectChatsByKey,
    chatsByDevice,
    loadedChatDevices,
    projectOpen,
    taskQueueOpen,
    taskQueueScope,
    terminalRuntime,
    menu,
    setMenu,
    canWrite,
    stateRef,
    wsRef,
    dispatch,
    availableVersionFor,
    getActiveHandle,
    activateProject,
    onActivateProjectChat: (key, chatId) => {
      dismissTaskDraft(key)
      activateProject(key)
      patchProject(key, {
        activeChatId: chatId,
        layout: { chatCollapsed: false },
      })
    },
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

  const openProjectChat = (key: string, chatId: string): void => {
    dismissTaskDraft(key)
    activateProject(key)
    patchProject(key, { activeChatId: chatId, layout: { chatCollapsed: false } })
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
          taskQueueOpen={taskQueueOpen}
          onTaskQueueOpenChange={setTaskQueueOpen}
          taskQueueScope={taskQueueScope}
          onTaskQueueScopeChange={setTaskQueueScope}
          hints={hints}
          orphans={selectOrphanWorkspaces(ws).map(orphan => ({
            key: orphan.key,
            scene: orphan.workspace,
          }))}
          onToggleDevice={toggleDevice}
          onActivateProject={activateProject}
          onActivateProjectChat={openProjectChat}
          onCreateProjectChat={handleCreateProjectChat}
          onStartTaskDraft={handleStartTaskDraft}
          onArchiveProjectChat={handleArchiveProjectChat}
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
          draftRequests={taskDraftRequests}
          onDraftDismiss={dismissTaskDraft}
          onArchiveChat={handleArchiveProjectChat}
          onOpenProjectChat={openProjectChat}
          onChatListChanged={refreshDeviceChats}
          onReportChatTasks={reportChatTasks}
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
      {archiveConfirm === null ? null : (
        <ChatArchiveConfirmModal
          label={archiveConfirm.label}
          runningSubagents={archiveConfirm.chat.runningSubagents ?? 0}
          runningBgTasks={archiveConfirm.chat.runningBgTasks ?? 0}
          archiving={archivingChat}
          onCancel={() => setArchiveConfirm(null)}
          onConfirm={() => void confirmArchiveChat()}
        />
      )}

      {taskArchiveTarget === null ? null : (
        <TaskArchiveDialog
          connection={connection}
          deviceId={taskArchiveTarget.deviceId}
          chat={taskArchiveTarget.chat}
          terminalCount={
            taskArchiveTarget.chat.worktree === undefined
              ? 0
              : filterSessionsForRoot(
                  sessionsMap[taskArchiveTarget.deviceId] ?? [],
                  taskArchiveTarget.chat.worktree.path,
                  homeForDevice(taskArchiveTarget.deviceId),
                ).length
          }
          sharedForkCount={
            (chatsByDevice[taskArchiveTarget.deviceId] ?? []).filter(
              other =>
                other.chatId !== taskArchiveTarget.chat.chatId &&
                other.archived !== true &&
                other.worktree !== undefined &&
                other.worktree.cleanedAt === undefined &&
                other.worktree.path === taskArchiveTarget.chat.worktree?.path,
            ).length
          }
          subtaskRollup={resolveSubtasksForParent({
            parentNodeId: taskArchiveTarget.deviceId,
            parentChat: taskArchiveTarget.chat,
            allProjectChats: projectChatsByKey,
            allDeviceChats: chatsByDevice,
            loadedDeviceIds: loadedChatDevices,
            devices: ws.devices,
          })}
          onOpenSubtask={openProjectChat}
          onSubtasksArchived={syncArchivedChats}
          onCancel={() => setTaskArchiveTarget(null)}
          onArchived={(result, meta) => {
            const { key, deviceId, chat } = taskArchiveTarget
            const archivedSubtasks = meta?.archivedSubtasks ?? []
            showToast(
              TASK_UI.archiveSuccessToast(
                chat.worktree?.branch ?? chat.title ?? KIND_LABEL[chat.engine],
                result.cleanup.sharedByOthers,
                archivedSubtasks.length,
              ),
            )
            syncArchivedChats([{ nodeId: deviceId, projectKey: key, chatId: chat.chatId }, ...archivedSubtasks])
            setTaskArchiveTarget(null)
          }}
        />
      )}

      <ToastList toasts={state.toasts} onDismiss={id => dispatch({ type: 'dismiss-toast', id })} />
    </>
  )
}
