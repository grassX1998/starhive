import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { useEffect, useMemo, useState } from 'react'

import { readChatSeenSeqRecord, subscribeChatSeenSeq } from '../components/chat/chatCache'
import { isAutoMergeWaitingCi } from '../components/chat/SessionStatusIcon'
import { projectMarks, type ProjectMark } from '../components/ProjectStatusDot'
import {
  selectSidebarTaskQueue,
  type InboxHostAttentionItem,
  type InboxJoinRequestItem,
  type InboxProposalItem,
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
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  pendingProposals?: readonly InboxProposalItem[]
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
  terminalRuntime: Record<string, TerminalRuntime>
}

export interface SessionHotkeyEntry {
  hotkeyId: string
  projectKey: string
  chatId: string
}

/** 提取 Scenario / Starhive Bot 的作用域匹配信息，用于统一收件箱与 chat:waiting 去重。 */
export function resolveBotAttentionScope(
  bot: BotDefinition,
  projects?: readonly Project[],
  tags?: BotTagsRecord,
): Pick<InboxHostAttentionItem, 'clusterScope' | 'scopeDeviceIds' | 'scopeProjectKeys'> {
  if (bot.scope.mode === 'cluster') return { clusterScope: true }
  if (bot.scope.mode === 'host') {
    return { scopeDeviceIds: [bot.scope.hostDeviceId ?? bot.hostDeviceId] }
  }
  const projectKeys = new Set<string>()
  for (const ref of bot.scope.projects ?? []) {
    projectKeys.add(keyForProject({ deviceId: ref.deviceId, path: ref.projectPath }))
  }
  if (projects !== undefined) {
    for (const p of projects) {
      if (isTargetInBotScope(bot, { deviceId: p.deviceId, projectPath: p.path }, tags)) {
        projectKeys.add(keyForProject(p))
      }
    }
  }
  const deviceIds = bot.scope.deviceIds ?? []
  return {
    ...(deviceIds.length > 0 ? { scopeDeviceIds: deviceIds } : {}),
    ...(projectKeys.size > 0 ? { scopeProjectKeys: [...projectKeys] } : {}),
  }
}

/** 汇总所有在线设备 Host Agent 与在线 Scenario Bot 的待拍板/待确认计数，供全局收件箱聚合。 */
export function collectPendingHostAttention(params: {
  devices: readonly DeviceSummary[]
  projects?: readonly Project[]
  hostAgentsByDevice?: Readonly<Record<string, readonly HostAgentSummary[]>>
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  botTags?: BotTagsRecord
  offlineBotIds?: ReadonlySet<string>
}): InboxHostAttentionItem[] {
  const out: InboxHostAttentionItem[] = []
  const deviceMap = new Map(params.devices.map(d => [d.deviceId, d]))
  for (const [deviceId, agents] of Object.entries(params.hostAgentsByDevice ?? {})) {
    const dev = deviceMap.get(deviceId)
    if (dev === undefined || dev.status !== 'online') continue
    for (const s of agents) {
      const decisions = s.pendingDecisionsCount
      const unconfirmed = s.unconfirmedTasksCount ?? 0
      if (decisions <= 0 && unconfirmed <= 0) continue
      const pKey = s.scope.kind === 'project' ? keyForProject({ deviceId, path: s.scope.projectPath }) : undefined
      out.push({
        id: `host:${deviceId}:${s.hostId}`,
        sourceKind: 'host',
        targetId: deviceId,
        hostDeviceId: deviceId,
        label: s.scope.kind === 'project' ? s.title || s.scope.projectPath : dev.hostname,
        pendingDecisionsCount: decisions,
        unconfirmedTasksCount: unconfirmed,
        updatedAtMs: Date.parse(s.updatedAt) || 0,
        ...(pKey !== undefined ? { projectKey: pKey } : {}),
      })
    }
  }
  for (const bot of params.bots ?? []) {
    if (bot.archived === true || bot.kind === 'host' || params.offlineBotIds?.has(bot.id) === true) continue
    const s = params.botSummaries?.[bot.id]
    if (s === undefined) continue
    const decisions = s.pendingDecisionsCount
    const unconfirmed = s.unconfirmedTasksCount ?? 0
    if (decisions <= 0 && unconfirmed <= 0) continue
    out.push({
      id: `bot:${bot.id}`,
      sourceKind: 'bot',
      targetId: bot.id,
      hostDeviceId: bot.hostDeviceId,
      label: bot.name,
      pendingDecisionsCount: decisions,
      unconfirmedTasksCount: unconfirmed,
      updatedAtMs: Date.parse(s.updatedAt) || bot.updatedAt,
      ...resolveBotAttentionScope(bot, params.projects, params.botTags),
    })
  }
  return out
}

/** 纯派生视图模型：从工作区与壳状态计算项目徽标、会话索引、快捷键顺序与挂载键集。 */
export function useWorkspaceViewModel({
  state,
  ws,
  groupsCache,
  projectChatsByKey,
  chatsByDevice,
  loadedChatDevices,
  taskQueueScope = 'tasks',
  pendingHostAttention,
  pendingProposals,
  pendingJoinRequests,
  terminalRuntime,
}: UseWorkspaceViewModelParams) {
  const activeSelection = ws.active
  const showAgentConfig = activeSelection?.type === 'agent-config'
  const showNetworkPolicy = activeSelection?.type === 'network-policy'
  const showSessionReview = activeSelection?.type === 'session-review'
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

  const [seenVersion, setSeenVersion] = useState(0)
  useEffect(() => subscribeChatSeenSeq(() => setSeenVersion(version => version + 1)), [])

  const activeChatKey = useMemo(() => {
    if (ws.active?.type !== 'project') return null
    const chatId = ws.workspaces[ws.active.key]?.activeChatId ?? null
    return chatId === null ? null : `${ws.active.key}\u0000${chatId}`
  }, [ws.active, ws.workspaces])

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
        const unread =
          device.status === 'online' &&
          chats.some(chat => {
            if (chat.archived === true) return false
            if (`${group.key}\u0000${chat.chatId}` === activeChatKey) return false
            const seenSeq = readChatSeenSeqRecord(chat.chatId)
            return chat.lastSeq > 0 && seenSeq !== null && chat.lastSeq > seenSeq
          })
        result[group.key] = projectMarks({
          pending,
          disconnected,
          dirty,
          running,
          subrunning,
          automerge,
          unread,
        })
      }
    }
    for (const orphan of selectOrphanWorkspaces(ws)) {
      result[orphan.key] = projectMarks({ dirty: orphan.workspace.dirty })
    }
    return result
  }, [ws, terminalRuntime, projectChatsByKey, activeChatKey, seenVersion])

  const projectOrder = useMemo(() => {
    const groups = groupsCache.filter(group => state.expanded[group.device.deviceId] === true)
    const chosen = groups.length > 0 ? groups : groupsCache
    return chosen.flatMap(group => group.groups.map(item => item.key))
  }, [groupsCache, state.expanded])

  const taskQueue = useMemo(
    () =>
      selectSidebarTaskQueue({
        groups: groupsCache,
        ...(projectChatsByKey === undefined ? {} : { projectChats: projectChatsByKey }),
        ...(chatsByDevice === undefined ? {} : { deviceChats: chatsByDevice }),
        ...(loadedChatDevices === undefined ? {} : { loadedChatDevices }),
        ...(pendingHostAttention === undefined ? {} : { pendingHostAttention }),
        ...(pendingProposals === undefined ? {} : { pendingProposals }),
        ...(pendingJoinRequests === undefined ? {} : { pendingJoinRequests }),
        scope: taskQueueScope,
        activeChatKey,
      }),
    [
      activeChatKey,
      chatsByDevice,
      groupsCache,
      loadedChatDevices,
      pendingHostAttention,
      pendingJoinRequests,
      pendingProposals,
      projectChatsByKey,
      seenVersion,
      taskQueueScope,
    ],
  )

  const sessionEntries = useMemo<SessionHotkeyEntry[]>(
    () =>
      taskQueue.items
        .filter(item => !item.offline)
        .map(item => ({
          hotkeyId: item.hotkeyId,
          projectKey: item.projectKey,
          chatId: item.chat.chatId,
        })),
    [taskQueue.items],
  )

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

  const activeAttentionId = useMemo<string | null>(() => {
    if (ws.active?.type === 'project') {
      const chatId = ws.workspaces[ws.active.key]?.activeChatId
      return chatId != null ? `chat:${ws.active.key}\u0000${chatId}` : null
    }
    if (ws.active?.type === 'bot') return `host_att:bot:${ws.active.botId}`
    if (ws.active?.type === 'device') {
      const devId = ws.active.deviceId
      const matched = taskQueue.unifiedAttention.find(
        e => e.kind === 'host_attention' && e.attention.sourceKind === 'host' && e.attention.targetId === devId && e.attention.projectKey === undefined,
      )
      return matched?.id ?? null
    }
    return null
  }, [taskQueue.unifiedAttention, ws.active, ws.workspaces])

  return {
    showAgentConfig,
    showNetworkPolicy,
    showSessionReview,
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
    unifiedAttention: taskQueue.unifiedAttention,
    activeAttentionId,
    mountedKeys,
  }
}
