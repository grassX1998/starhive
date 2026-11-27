import type { ChatSummary, DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MouseEvent as ReactMouseEvent,
  type MutableRefObject,
} from 'react'

import { subscribeChatSeenSeq } from '../components/chat/chatCache'

import type { MenuState } from '../components/ContextMenu'
import type { ProjectWorkspaceHandle } from '../components/project/ProjectWorkspace'
import type { TerminalRuntime } from '../components/project/terminalTab'
import { isAutoMergeWaitingCi } from '../components/chat/SessionStatusIcon'
import { projectMarks, type ProjectMark } from '../components/ProjectStatusDot'
import { buildDeviceMenu, buildProjectMenu, buildShellMenu } from '../components/shell/appMenus'
import {
  hotkeyIdForChat,
  selectSidebarTaskQueue,
  type TaskQueueScope,
} from '../components/sidebar/taskQueue'
import { PROJECT_UI, sessionDisplayNames } from '../copy'
import type { Action, AppState, PrefsPane } from '../state/appState'
import { parseProjectKey } from '../state/projects'
import { terminalKey } from '../state/terminalKey'
import {
  keyForProject,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  type DeviceGroups,
  type WorkspaceV2State,
} from '../state/workspaceState'
import { useHotkeys } from './useHotkeys'

export interface UseAppWorkspaceDerivedParams {
  state: AppState
  ws: WorkspaceV2State
  groupsCache: DeviceGroups[]
  projectChatsByKey?: Record<string, ChatSummary[]>
  chatsByDevice?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  projectOpen?: Record<string, boolean>
  taskQueueOpen?: boolean
  taskQueueScope?: TaskQueueScope
  terminalRuntime: Record<string, TerminalRuntime>
  menu: MenuState | null
  setMenu: (menu: MenuState | null) => void
  canWrite: boolean
  stateRef: MutableRefObject<AppState>
  wsRef: MutableRefObject<WorkspaceV2State>
  dispatch: Dispatch<Action>
  availableVersionFor: (device: DeviceSummary) => string | undefined
  getActiveHandle: () => ProjectWorkspaceHandle | undefined
  activateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  closeLayers: () => void
  openPalette: () => void
  openSettings: (pane?: PrefsPane) => void
  openFolderDialog: (deviceId?: string) => void
  togglePanel: () => void
  copyText: (text: string, message: string) => void
  requestRemoveProject: (key: string) => void
  onNewSession: (deviceId?: string) => void
  onCreateProjectShell: (deviceId: string, path: string, kind: SessionKind, key: string) => Promise<unknown>
  onDeviceUpdate: (deviceId: string, version: string) => void
}

/**
 * 从工作区与壳状态派生视图索引（sessionLabels、projectMarks、mountedKeys 等），
 * 并集中构建全局快捷键与右键菜单处理器，减轻 App.tsx 编排体积。
 */
export function useAppWorkspaceDerived({
  state,
  ws,
  groupsCache,
  projectChatsByKey,
  chatsByDevice,
  loadedChatDevices,
  projectOpen,
  taskQueueOpen = true,
  taskQueueScope = 'tasks',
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
  onActivateProjectChat,
  closeLayers,
  openPalette,
  openSettings,
  openFolderDialog,
  togglePanel,
  copyText,
  requestRemoveProject,
  onNewSession,
  onCreateProjectShell,
  onDeviceUpdate,
}: UseAppWorkspaceDerivedParams) {
  const activeSelection = ws.active
  const showAgentConfig = activeSelection?.type === 'agent-config'
  const showNetworkPolicy = activeSelection?.type === 'network-policy'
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
        const chats = projectChatsByKey?.[group.key] ?? []
        const pending = chats.some(chat => chat.pendingApprovals > 0)
        const running = chats.some(chat => chat.turnState === 'running')
        const subrunning = chats.some(
          chat =>
            chat.turnState !== 'running' &&
            ((chat.runningSubagents ?? 0) > 0 || (chat.runningBgTasks ?? 0) > 0),
        )
        const automerge = chats.some(
          chat =>
            chat.archived !== true &&
            chat.worktree?.cleanedAt === undefined &&
            isAutoMergeWaitingCi(chat.remoteStatus),
        )
        result[group.key] = projectMarks({
          pending,
          disconnected,
          dirty,
          running,
          subrunning,
          automerge,
        })
      }
    }
    for (const orphan of selectOrphanWorkspaces(ws)) {
      result[orphan.key] = projectMarks({ dirty: orphan.workspace.dirty })
    }
    return result
  }, [ws, terminalRuntime, projectChatsByKey])

  const projectOrder = useMemo(() => {
    const groups = groupsCache.filter(group => state.expanded[group.device.deviceId] === true)
    const chosen = groups.length > 0 ? groups : groupsCache
    return chosen.flatMap(group => group.groups.map(item => item.key))
  }, [groupsCache, state.expanded])

  const [seenVersion, setSeenVersion] = useState(0)
  useEffect(() => subscribeChatSeenSeq(() => setSeenVersion(version => version + 1)), [])

  const activeChatKey = useMemo(() => {
    if (ws.active?.type !== 'project') return null
    const chatId = ws.workspaces[ws.active.key]?.activeChatId ?? null
    return chatId === null ? null : `${ws.active.key}\u0000${chatId}`
  }, [ws.active, ws.workspaces])

  const sessionEntries = useMemo(() => {
    if (taskQueueOpen) {
      const queue = selectSidebarTaskQueue({
        groups: groupsCache,
        ...(projectChatsByKey === undefined ? {} : { projectChats: projectChatsByKey }),
        ...(chatsByDevice === undefined ? {} : { deviceChats: chatsByDevice }),
        ...(loadedChatDevices === undefined ? {} : { loadedChatDevices }),
        scope: taskQueueScope,
        activeChatKey,
      })
      const onlineTasks = queue.items.filter(item => !item.offline)
      if (onlineTasks.length > 0) {
        return onlineTasks.map(item => ({
          hotkeyId: item.hotkeyId,
          projectKey: item.projectKey,
          chatId: item.chat.chatId,
        }))
      }
    }
    const groups = groupsCache.filter(
      group => group.device.status === 'online' && state.expanded[group.device.deviceId] === true,
    )
    const entries: Array<{ hotkeyId: string; projectKey: string; chatId: string }> = []
    for (const group of groups) {
      for (const item of group.groups) {
        if (projectOpen !== undefined && projectOpen[item.key] !== true) continue
        const chats = projectChatsByKey?.[item.key] ?? []
        for (const chat of chats) {
          entries.push({
            hotkeyId: hotkeyIdForChat(item.key, chat.chatId),
            projectKey: item.key,
            chatId: chat.chatId,
          })
        }
      }
    }
    return entries
  }, [
    activeChatKey,
    chatsByDevice,
    groupsCache,
    loadedChatDevices,
    projectChatsByKey,
    projectOpen,
    seenVersion,
    state.expanded,
    taskQueueOpen,
    taskQueueScope,
  ])

  const sessionOrder = useMemo(() => sessionEntries.map(entry => entry.hotkeyId), [sessionEntries])

  const mountedKeys = useMemo(() => {
    const keys = new Set<string>()
    if (ws.active?.type === 'project') keys.add(ws.active.key)
    for (const [key, workspace] of Object.entries(ws.workspaces)) {
      if (workspace.dirty) keys.add(key)
    }
    return [...keys]
  }, [ws.active, ws.workspaces])

  useHotkeys({
    paletteOpen: state.paletteOpen,
    menuOpen: menu !== null,
    modalOpen: state.modal !== null,
    onEscape: closeLayers,
    onPalette: openPalette,
    onSettings: () => openSettings('general'),
    onSelectProject: index => {
      const target = sessionEntries[index]
      if (target !== undefined) {
        if (onActivateProjectChat !== undefined) onActivateProjectChat(target.projectKey, target.chatId)
        else activateProject(target.projectKey)
        return
      }
      if (sessionEntries.length === 0) {
        const key = projectOrder[index]
        if (key !== undefined) activateProject(key)
      }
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
      const handle = getActiveHandle()
      if (handle?.createShell !== undefined) {
        handle.createShell()
        return
      }
      const active = wsRef.current.active
      if (active?.type === 'project') {
        const ref = parseProjectKey(active.key)
        const project = wsRef.current.projects.find(item => keyForProject(item) === active.key)
        if (ref !== undefined && project !== undefined) {
          void onCreateProjectShell(ref.deviceId, project.path, 'shell', active.key)
          return
        }
      }
      onNewSession()
    },
    onCloseActive: () => {
      const focused = document.activeElement
      const inShell = focused instanceof Element && focused.closest('.shell-panel') !== null
      if (inShell) getActiveHandle()?.hideActiveShell()
      else getActiveHandle()?.requestCloseActive()
    },
  })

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
        onNewSession: () => onNewSession(deviceId),
        onOpenFolder: () => openFolderDialog(deviceId),
        onRunCommand: () => {
          dispatch({ type: 'exec-device', deviceId })
          dispatch({ type: 'panel', open: true })
        },
        onDeviceInfo: () => dispatch({ type: 'modal', modal: { type: 'device-info', deviceId } }),
        onRenameDevice: () => dispatch({ type: 'modal', modal: { type: 'rename-device', deviceId } }),
        onDeviceUpdate: version => onDeviceUpdate(deviceId, version),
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
          void onCreateProjectShell(ref.deviceId, path, 'shell', key)
        },
        onCopyPath: () => copyText(path, PROJECT_UI.copiedPath(path)),
        onProjectSettings: () => dispatch({ type: 'modal', modal: { type: 'project-scm', key } }),
        onRemoveProject: () => requestRemoveProject(key),
      }),
    )
  }

  const shellMenu = (
    event: ReactMouseEvent,
    session: SessionInfo,
    projectKeyOverride?: string,
  ): void => {
    event.preventDefault()
    if (state.modal !== null) dispatch({ type: 'modal', modal: null })
    const key =
      projectKeyOverride ?? (wsRef.current.active?.type === 'project' ? wsRef.current.active.key : undefined)
    if (key === undefined) return
    const ref = parseProjectKey(key)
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

  const activeDeviceId =
    ws.active?.type === 'project'
      ? activeProjectRef?.deviceId
      : ws.active?.type === 'loose'
        ? ws.active.deviceId
        : undefined

  return {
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
  }
}
