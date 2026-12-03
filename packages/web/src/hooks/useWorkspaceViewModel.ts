import type { ChatSummary, SessionInfo } from '@starhive/protocol'
import { useEffect, useMemo, useState } from 'react'

import { subscribeChatSeenSeq } from '../components/chat/chatCache'
import { isAutoMergeWaitingCi } from '../components/chat/SessionStatusIcon'
import { projectMarks, type ProjectMark } from '../components/ProjectStatusDot'
import {
  hotkeyIdForChat,
  selectSidebarTaskQueue,
  type SidebarTab,
  type TaskQueueScope,
} from '../components/sidebar/taskQueue'
import { sessionDisplayNames } from '../copy'
import type { AppState } from '../state/appState'
import { parseProjectKey } from '../state/projects'
import { terminalKey } from '../state/terminalKey'
import {
  keyForProject,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  type DeviceGroups,
  type WorkspaceV2State,
} from '../state/workspaceState'
import type { TerminalRuntime } from '../components/project/terminalTab'

export interface UseWorkspaceViewModelParams {
  state: AppState
  ws: WorkspaceV2State
  groupsCache: DeviceGroups[]
  projectChatsByKey?: Record<string, ChatSummary[]>
  chatsByDevice?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  projectOpen?: Record<string, boolean>
  sidebarTab?: SidebarTab
  taskQueueScope?: TaskQueueScope
  terminalRuntime: Record<string, TerminalRuntime>
}

export interface SessionHotkeyEntry {
  hotkeyId: string
  projectKey: string
  chatId: string
}

/** 纯派生视图模型：从工作区与壳状态计算项目徽标、会话索引、快捷键顺序与挂载键集。 */
export function useWorkspaceViewModel({
  state,
  ws,
  groupsCache,
  projectChatsByKey,
  chatsByDevice,
  loadedChatDevices,
  projectOpen,
  sidebarTab = 'devices',
  taskQueueScope = 'tasks',
  terminalRuntime,
}: UseWorkspaceViewModelParams) {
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

  const sessionEntries = useMemo<SessionHotkeyEntry[]>(() => {
    if (sidebarTab === 'tasks') {
      const queue = selectSidebarTaskQueue({
        groups: groupsCache,
        ...(projectChatsByKey === undefined ? {} : { projectChats: projectChatsByKey }),
        ...(chatsByDevice === undefined ? {} : { deviceChats: chatsByDevice }),
        ...(loadedChatDevices === undefined ? {} : { loadedChatDevices }),
        scope: taskQueueScope,
        activeChatKey,
      })
      return queue.items
        .filter(item => !item.offline)
        .map(item => ({
          hotkeyId: item.hotkeyId,
          projectKey: item.projectKey,
          chatId: item.chat.chatId,
        }))
    }
    const groups = groupsCache.filter(
      group => group.device.status === 'online' && state.expanded[group.device.deviceId] === true,
    )
    const entries: SessionHotkeyEntry[] = []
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
    sidebarTab,
    state.expanded,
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

  const activeDeviceId =
    ws.active?.type === 'device'
      ? ws.active.deviceId
      : ws.active?.type === 'project'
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
    sessionEntries,
    sessionOrder,
    mountedKeys,
  }
}
