import type { DeviceSummary, SessionInfo, SessionKind } from '@starhive/protocol'
import type { Dispatch, MouseEvent as ReactMouseEvent, MutableRefObject } from 'react'

import type { MenuState } from '../components/ContextMenu'
import type { ProjectWorkspaceHandle } from '../components/project/ProjectWorkspace'
import { buildDeviceMenu, buildProjectMenu, buildShellMenu } from '../components/shell/appMenus'
import { PROJECT_UI } from '../copy'
import type { Action, AppState, PrefsPane } from '../state/appState'
import { parseProjectKey } from '../state/projects'
import { keyForProject, type WorkspaceV2State } from '../state/workspaceState'
import { useHotkeys } from './useHotkeys'
import type { SessionHotkeyEntry } from './useWorkspaceViewModel'

export interface UseAppHotkeysAndMenusParams {
  state: AppState
  projectOrder: readonly string[]
  sessionEntries: readonly SessionHotkeyEntry[]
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
  onNextAttention?: () => void
  closeLayers: () => void
  openPalette: () => void
  openSettings: (pane?: PrefsPane) => void
  openFolderDialog: (deviceId?: string) => void
  togglePanel: () => void
  copyText: (text: string, message: string) => void
  requestRemoveProject: (key: string) => void
  onNewSession: (deviceId?: string) => void
  onCreateProjectShell: (
    deviceId: string,
    path: string,
    kind: SessionKind,
    key: string,
  ) => Promise<unknown>
  onDeviceUpdate: (deviceId: string, version: string) => void
}

/** 交互层 Hook：注册全局快捷键并构建设备 / 项目 / 终端右键菜单处理器。 */
export function useAppHotkeysAndMenus({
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
  onActivateProjectChat,
  onNextAttention,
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
}: UseAppHotkeysAndMenusParams) {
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
    ...(onNextAttention !== undefined ? { onNextAttention } : {}),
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

  return { deviceMenu, projectMenu, shellMenu }
}
