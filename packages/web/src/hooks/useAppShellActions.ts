import {
  isHiddenSystemWorkspacePath,
  type ChatEngine,
  type DeviceSummary,
  type SessionInfo,
  type SessionKind,
} from '@starhive/protocol'
import { useCallback, type Dispatch, type MutableRefObject, type SetStateAction } from 'react'

import type { MenuState } from '../components/ContextMenu'
import type { ProjectWorkspaceHandle } from '../components/project/ProjectWorkspace'
import { AGENT_UI, APP_UI } from '../copy'
import { copyTextToClipboard } from '../lib/clipboard'
import type { AgentSection } from '../state/agent'
import type { Action, AppState, PrefsPane } from '../state/appState'
import {
  patchWorkspace,
  projectHintKey,
  readCwd,
  readWorkspace,
  writeActive,
  writeAgentConfigSection,
  writeProjectHints,
} from '../state/persistence'
import { parseProjectKey } from '../state/projects'
import {
  keyForProject,
  type ActiveSelection,
  type WorkspacePatch,
  type WorkspaceV2Action,
  type WorkspaceV2State,
} from '../state/workspaceState'

export interface UseAppShellActionsParams {
  canWrite: boolean
  menu: MenuState | null
  setMenu: (menu: MenuState | null) => void
  setHints: Dispatch<SetStateAction<string[]>>
  setNetworkPolicyDeviceId: Dispatch<SetStateAction<string | undefined>>
  stateRef: MutableRefObject<AppState>
  wsRef: MutableRefObject<WorkspaceV2State>
  workspaceHandles: MutableRefObject<Map<string, ProjectWorkspaceHandle>>
  agentConfigDirtyRef: MutableRefObject<boolean>
  networkPolicyDirtyRef: MutableRefObject<boolean>
  dispatch: Dispatch<Action>
  wsDispatch: Dispatch<WorkspaceV2Action>
  showToast: (message: string, actionLabel?: string, action?: () => void) => void
}

/** 壳层导航、视图切换与弹层控制回调集合。 */
export function useAppShellActions({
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
}: UseAppShellActionsParams) {
  const patchProject = useCallback(
    (key: string, patch: WorkspacePatch): void => {
      wsDispatch({ type: 'workspace-patch', key, patch })
      try {
        patchWorkspace(key, patch)
      } catch {
        showToast('布局或现场未能保存到浏览器')
      }
    },
    [showToast, wsDispatch],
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
  }, [agentConfigDirtyRef, networkPolicyDirtyRef, wsRef])

  const applyActive = useCallback(
    (selection: ActiveSelection): boolean => {
      if (selection === null) return false
      if (
        selection.type === 'agent-config' ||
        selection.type === 'network-policy'
      ) {
        wsDispatch({
          type:
            selection.type === 'agent-config'
              ? 'activate-agent-config'
              : 'activate-network-policy',
        })
        return true
      }
      if (selection.type === 'bot') {
        wsDispatch({ type: 'activate-bot', botId: selection.botId })
        return true
      }
      if (selection.type === 'device') {
        if (!wsRef.current.devices.some(device => device.deviceId === selection.deviceId)) return false
        wsDispatch({ type: 'activate-device', deviceId: selection.deviceId })
        return true
      }
      if (selection.type === 'project') {
        const ref = parseProjectKey(selection.key)
        if (ref !== undefined && isHiddenSystemWorkspacePath(ref.path)) return false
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
    },
    [wsDispatch, wsRef],
  )

  const openAgentConfig = useCallback(
    (section?: AgentSection): void => {
      if (wsRef.current.active?.type !== 'agent-config' && !confirmLeaveAgentConfig()) return
      if (typeof section === 'string') writeAgentConfigSection(section)
      wsDispatch({ type: 'activate-agent-config' })
      writeActive({ type: 'agent-config' })
    },
    [confirmLeaveAgentConfig, wsDispatch, wsRef],
  )

  const openNetworkPolicy = useCallback(
    (deviceId?: string): void => {
      if (wsRef.current.active?.type !== 'network-policy' && !confirmLeaveAgentConfig()) return
      setNetworkPolicyDeviceId(deviceId)
      wsDispatch({ type: 'activate-network-policy' })
      writeActive({ type: 'network-policy' })
    },
    [confirmLeaveAgentConfig, setNetworkPolicyDeviceId, wsDispatch, wsRef],
  )

  const activateDevice = useCallback(
    (deviceId: string, focusProjectPath?: string): void => {
      if (!confirmLeaveAgentConfig()) return
      if (!wsRef.current.devices.some(device => device.deviceId === deviceId)) return
      wsDispatch({
        type: 'activate-device',
        deviceId,
        ...(focusProjectPath !== undefined ? { focusProjectPath } : {}),
      })
      writeActive({
        type: 'device',
        deviceId,
        ...(focusProjectPath !== undefined ? { focusProjectPath } : {}),
      })
    },
    [confirmLeaveAgentConfig, wsDispatch, wsRef],
  )

  const activateProject = useCallback(
    (key: string, options?: { keepActiveChat?: boolean; allowHiddenTaskChat?: boolean }): void => {
      if (!confirmLeaveAgentConfig()) return
      const ref = parseProjectKey(key)
      if (ref !== undefined && isHiddenSystemWorkspacePath(ref.path)) {
        if (options?.allowHiddenTaskChat !== true) return
        if (!wsRef.current.devices.some(device => device.deviceId === ref.deviceId)) {
          showToast('目标节点不在线或未注册，无法打开任务会话')
          return
        }
        // 显式跳过 writeActive 持久化，守住刷新/首屏不落隐藏系统工作区草稿页的防线。
        wsDispatch({ type: 'activate-project', key, allowHiddenTaskChat: true })
        return
      }
      const known =
        wsRef.current.projects.some(project => keyForProject(project) === key) ||
        wsRef.current.workspaces[key] !== undefined
      if (!known) {
        showToast('目标项目未注册或尚未同步，请稍后重试')
        return
      }
      let hydratedActiveChatId: string | null | undefined = wsRef.current.workspaces[key]?.activeChatId
      if (wsRef.current.workspaces[key] === undefined) {
        try {
          const scene = readWorkspace(key)
          if (scene !== undefined) {
            hydratedActiveChatId = scene.activeChatId
            wsDispatch({ type: 'workspace-patch', key, patch: scene })
          }
        } catch {
          // 读不到现场时按默认布局进入。
        }
      }
      wsDispatch({ type: 'activate-project', key })
      writeActive({ type: 'project', key })
      if (options?.keepActiveChat !== true && hydratedActiveChatId !== null) {
        patchProject(key, { activeChatId: null, layout: { chatCollapsed: false } })
      }
    },
    [confirmLeaveAgentConfig, patchProject, showToast, wsDispatch, wsRef],
  )

  const activateLoose = useCallback(
    (deviceId: string, session: SessionInfo): void => {
      if (!confirmLeaveAgentConfig()) return
      wsDispatch({ type: 'activate-loose', deviceId, session: session.name })
      writeActive({ type: 'loose', deviceId, session: session.name })
    },
    [confirmLeaveAgentConfig, wsDispatch],
  )

  const cwdForDevice = useCallback(
    (deviceId: string): string => {
      const remembered = readCwd(deviceId)
      if (remembered !== undefined) return remembered
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device?.home !== undefined) return device.home
      return wsRef.current.sessions[deviceId]?.sessions[0]?.cwd ?? ''
    },
    [wsRef],
  )

  const homeForDevice = useCallback(
    (deviceId: string): string => {
      const device = wsRef.current.devices.find(item => item.deviceId === deviceId)
      if (device?.home !== undefined) return device.home
      return wsRef.current.sessions[deviceId]?.sessions[0]?.cwd ?? ''
    },
    [wsRef],
  )

  const togglePanel = useCallback((): void => {
    const open = !stateRef.current.panel
    if (open) {
      const deviceId =
        wsRef.current.active?.type === 'loose' || wsRef.current.active?.type === 'device'
          ? wsRef.current.active.deviceId
          : (wsRef.current.devices.find(device => device.status === 'online')?.deviceId ?? null)
      dispatch({ type: 'exec-device', deviceId })
    }
    dispatch({ type: 'panel', open })
  }, [dispatch, stateRef, wsRef])

  const copyText = useCallback(
    (text: string, message: string): void => {
      void copyTextToClipboard(text).then(ok => {
        showToast(ok ? message : '复制失败，请手动选择')
      })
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
  }, [dispatch, menu, setMenu, stateRef])

  const openPalette = useCallback((): void => {
    if (stateRef.current.paletteOpen) {
      dispatch({ type: 'palette', open: false })
      return
    }
    setMenu(null)
    dispatch({ type: 'modal', modal: null })
    dispatch({ type: 'palette', open: true })
  }, [dispatch, setMenu, stateRef])

  const openSettings = useCallback(
    (pane: PrefsPane = 'general'): void => {
      setMenu(null)
      dispatch({ type: 'palette', open: false })
      dispatch({ type: 'modal', modal: { type: 'prefs', pane } })
    },
    [dispatch, setMenu],
  )

  const openFolderDialog = useCallback(
    (deviceId?: string): void => {
      if (!canWrite) {
        showToast(APP_UI.reconnectWait)
        return
      }
      dispatch({ type: 'modal', modal: { type: 'open-folder', deviceId } })
    },
    [canWrite, dispatch, showToast],
  )

  const requestRemoveProject = useCallback(
    (key: string): void => {
      const dirty = wsRef.current.workspaces[key]?.dirty === true
      dispatch({ type: 'modal', modal: { type: 'remove-project', key, dirty } })
    },
    [dispatch, wsRef],
  )

  const dismissSuggestion = useCallback(
    (deviceId: string, path: string): void => {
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
    },
    [setHints],
  )

  const getActiveHandle = useCallback((): ProjectWorkspaceHandle | undefined => {
    const active = wsRef.current.active
    if (active?.type !== 'project') return undefined
    return workspaceHandles.current.get(active.key)
  }, [workspaceHandles, wsRef])

  const availableVersionFor = useCallback(
    (device: DeviceSummary): string | undefined => device.updateAvailable?.version,
    [],
  )

  const createLoginTerminalHelper = useCallback(
    (
      createSession: (
        deviceId: string,
        kind: SessionKind,
        cwd: string,
        name: string | undefined,
        fromDialog: boolean,
      ) => Promise<unknown>,
    ) =>
      async (deviceId: string, _engine: ChatEngine, cmd: string): Promise<void> => {
        const targetDevice = wsRef.current.devices.find(item => item.deviceId === deviceId)
        const cwd = cwdForDevice(deviceId) || '~'
        await createSession(deviceId, 'shell', cwd, undefined, false)
        showToast(AGENT_UI.enginesV2.loginToast(targetDevice?.hostname ?? deviceId, cmd))
      },
    [cwdForDevice, showToast, wsRef],
  )

  return {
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
  }
}
