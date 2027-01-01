import {
  type BotDefinition,
  type ChatSummary,
  type HostAgentSummary,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { useEffect, useMemo, useState } from 'react'

import { readChatSeenSeqRecord, subscribeChatSeenSeq } from '../components/chat/chatCache'
import { isAutoMergeWaitingCi } from '../components/chat/SessionStatusIcon'
import { projectMarks, type ProjectMark } from '../components/ProjectStatusDot'
import { selectSidebarBotQueue } from '../components/sidebar/botQueue'
import { selectSidebarDevicesList } from '../components/sidebar/devicesList'
import {
  selectSidebarTaskQueue,
  type InboxHostAttentionItem,
  type InboxJoinRequestItem,
  type SidebarTab,
  type TaskQueueScope,
  type UnifiedAttentionItem,
} from '../components/sidebar/taskQueue'
import { sessionDisplayNames } from '../copy'
import type { AppState } from '../state/appState'
import { parseProjectKey } from '../state/projects'
import { terminalKey } from '../state/terminalKey'
import {
  keyForProject,
  selectDeviceGroups,
  selectOrphanWorkspaces,
  type ActiveSelection,
  type DeviceGroups,
  type WorkspaceState,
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
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  projectOpen?: Record<string, boolean>
  sidebarTab?: SidebarTab
  taskQueueScope?: TaskQueueScope
  pendingHostAttention?: readonly InboxHostAttentionItem[]
  pendingJoinRequests?: readonly InboxJoinRequestItem[]
  terminalRuntime: Record<string, TerminalRuntime>
}

/** 从统一待处理列表中反向匹配当前已激活的条目 ID，兼容 `plan_approval` 与复合 `boundMission`。 */
export function resolveActiveAttentionId(params: {
  active: ActiveSelection
  workspaces: Readonly<Record<string, WorkspaceState>>
  unifiedAttention: readonly UnifiedAttentionItem[]
}): string | null {
  const { active, workspaces, unifiedAttention } = params
  if (active?.type === 'project') {
    const chatId = workspaces[active.key]?.activeChatId
    if (chatId == null) return null
    const matched = unifiedAttention.find(
      entry =>
        (entry.kind === 'chat' || entry.kind === 'plan_approval') &&
        entry.item.projectKey === active.key &&
        (entry.item.chat.chatId === chatId || entry.item.boundMission?.chatId === chatId),
    )
    return matched?.id ?? `chat:${active.key}\u0000${chatId}`
  }
  if (active?.type === 'bot') return `host_att:bot:${active.botId}`
  return null
}

/** 提取 Scenario / Starhive Bot 的作用域匹配信息（全集群可见），用于统一收件箱与 chat:waiting 去重。 */
export function resolveBotAttentionScope(
  _bot: BotDefinition,
): Pick<InboxHostAttentionItem, 'clusterScope'> {
  return { clusterScope: true }
}

/** 汇总所有在线 Scenario / Starhive Bot 的待拍板/待确认计数，供全局收件箱聚合。 */
export function collectPendingHostAttention(params: {
  projects?: readonly Project[]
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
}): InboxHostAttentionItem[] {
  const out: InboxHostAttentionItem[] = []
  for (const bot of params.bots ?? []) {
    if (bot.archived === true || params.offlineBotIds?.has(bot.id) === true) continue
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
      ...resolveBotAttentionScope(bot),
    })
  }
  return out
}

/** 纯派生视图模型：从工作区与壳状态计算项目徽标、会话索引、快捷键顺序与挂载键集。 */
export function useWorkspaceViewModel({
  ws,
  groupsCache,
  projectChatsByKey,
  chatsByDevice,
  loadedChatDevices,
  bots,
  botSummaries,
  offlineBotIds,
  taskQueueScope = 'tasks',
  pendingHostAttention,
  pendingJoinRequests,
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

  const projectOrder = useMemo(
    () =>
      selectSidebarDevicesList({
        groups: groupsCache,
        ...(projectChatsByKey === undefined ? {} : { projectChats: projectChatsByKey }),
      }).flatMap(item => item.projects.map(project => project.key)),
    [groupsCache, projectChatsByKey],
  )

  const botOrder = useMemo(
    () =>
      selectSidebarBotQueue({
        bots: bots ?? [],
        devices: ws.devices,
        ...(botSummaries !== undefined ? { summaries: botSummaries } : {}),
        ...(offlineBotIds !== undefined ? { offlineBotIds } : {}),
        active: ws.active,
      }).items.map(item => item.bot.id),
    [botSummaries, bots, offlineBotIds, ws.active, ws.devices],
  )

  const taskQueue = useMemo(
    () =>
      selectSidebarTaskQueue({
        groups: groupsCache,
        ...(projectChatsByKey === undefined ? {} : { projectChats: projectChatsByKey }),
        ...(chatsByDevice === undefined ? {} : { deviceChats: chatsByDevice }),
        ...(loadedChatDevices === undefined ? {} : { loadedChatDevices }),
        ...(pendingHostAttention === undefined ? {} : { pendingHostAttention }),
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
      projectChatsByKey,
      seenVersion,
      taskQueueScope,
    ],
  )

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

  const activeAttentionId = useMemo<string | null>(
    () =>
      resolveActiveAttentionId({
        active: ws.active,
        workspaces: ws.workspaces,
        unifiedAttention: taskQueue.unifiedAttention,
      }),
    [taskQueue.unifiedAttention, ws.active, ws.workspaces],
  )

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
    botOrder,
    unifiedAttention: taskQueue.unifiedAttention,
    activeAttentionId,
    mountedKeys,
  }
}
