import type { ChatEngine, ChatSummary, DeviceSummary } from '@starhive/protocol'
import { useCallback, useRef, useState, type MutableRefObject } from 'react'

import { engineState, modesForEngine, writeLastEngine } from '../components/chat/chatCache'
import type { ProjectWorkspaceHandle } from '../components/project/ProjectWorkspace'
import { formatArchiveToast, hasUnarchivedSubtasksForChat } from '../components/shell/appHelpers'
import type { TaskArchiveResult } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI, KIND_LABEL } from '../copy'
import { parseProjectKey } from '../state/projects'
import type { WorkspacePatch, WorkspaceV2State } from '../state/workspaceState'

export interface ArchiveConfirmState {
  key: string
  deviceId: string
  chat: ChatSummary
  label: string
}

export interface TaskArchiveTargetState {
  key: string
  deviceId: string
  chat: ChatSummary
}

export interface ArchivedChatEntry {
  nodeId: string
  projectKey: string
  chatId: string
}

export interface UseProjectChatActionsParams {
  connectionRef: MutableRefObject<UiConnection | null>
  wsRef: MutableRefObject<WorkspaceV2State>
  workspaceHandles: MutableRefObject<Map<string, ProjectWorkspaceHandle>>
  projectChatsByKey: Record<string, ChatSummary[]>
  chatsByDevice: Record<string, ChatSummary[]>
  loadedChatDevices: ReadonlySet<string>
  now: () => number
  activateProject: (key: string, options?: { keepActiveChat?: boolean }) => void
  patchProject: (key: string, patch: WorkspacePatch) => void
  upsertChat: (deviceId: string, summary: ChatSummary) => void
  removeChat: (deviceId: string, chatId: string) => void
  refreshDeviceChats: (deviceId: string) => void
  refreshSessions: (device: DeviceSummary, force: boolean) => Promise<void>
  showToast: (message: string) => void
}

/** 管理 Task 草稿队列、项目对话创建以及普通/级联归档状态机。 */
export function useProjectChatActions({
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
}: UseProjectChatActionsParams) {
  const [archiveConfirm, setArchiveConfirm] = useState<ArchiveConfirmState | null>(null)
  const [archivingChat, setArchivingChat] = useState(false)
  const [taskArchiveTarget, setTaskArchiveTarget] = useState<TaskArchiveTargetState | null>(null)
  const [taskDraftRequests, setTaskDraftRequests] = useState<Record<string, { seq: number }>>({})
  const draftSeqRef = useRef(0)

  const handleStartTaskDraft = useCallback(
    (key: string): void => {
      draftSeqRef.current += 1
      const seq = draftSeqRef.current
      activateProject(key, { keepActiveChat: true })
      patchProject(key, { layout: { chatCollapsed: false } })
      setTaskDraftRequests(current => ({ ...current, [key]: { seq } }))
      window.setTimeout(() => {
        workspaceHandles.current.get(key)?.focusChat()
      }, 0)
    },
    [activateProject, patchProject, workspaceHandles],
  )

  const dismissTaskDraft = useCallback((key: string): void => {
    setTaskDraftRequests(current => {
      if (current[key] === undefined) return current
      const next = { ...current }
      delete next[key]
      return next
    })
  }, [])

  const openProjectChat = useCallback(
    (key: string, chatId: string): void => {
      dismissTaskDraft(key)
      activateProject(key, { keepActiveChat: true })
      patchProject(key, { activeChatId: chatId, layout: { chatCollapsed: false } })
    },
    [activateProject, dismissTaskDraft, patchProject],
  )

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
          activateProject(key, { keepActiveChat: true })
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
    [
      activateProject,
      connectionRef,
      now,
      patchProject,
      refreshDeviceChats,
      showToast,
      upsertChat,
      workspaceHandles,
      wsRef,
    ],
  )

  const syncArchivedChats = useCallback(
    (entries: readonly ArchivedChatEntry[]): void => {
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
      const needsCascadeDialog =
        (chat.kind === 'task' && chat.worktree !== undefined) ||
        hasUnarchivedSubtasksForChat({
          deviceId: ref.deviceId,
          chat,
          allProjectChats: projectChatsByKey,
          allDeviceChats: chatsByDevice,
          loadedDeviceIds: loadedChatDevices,
          devices: wsRef.current.devices,
        })
      if (needsCascadeDialog) {
        setTaskArchiveTarget({ key, deviceId: ref.deviceId, chat })
        return
      }
      const label = chat.title ?? KIND_LABEL[chat.engine]
      if (
        chat.closedAt === undefined &&
        (chat.turnState === 'running' ||
          chat.pendingApprovals > 0 ||
          (chat.runningSubagents ?? 0) > 0 ||
          (chat.runningBgTasks ?? 0) > 0)
      ) {
        setArchiveConfirm({ key, deviceId: ref.deviceId, chat, label })
        return
      }
      void performArchiveChat(key, ref.deviceId, chat)
    },
    [chatsByDevice, loadedChatDevices, performArchiveChat, projectChatsByKey, wsRef],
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

  const handleTaskArchived = useCallback(
    (
      result: Extract<TaskArchiveResult, { archived: true }>,
      meta?: { archivedSubtasks?: readonly ArchivedChatEntry[] },
    ): void => {
      if (taskArchiveTarget === null) return
      const { key, deviceId, chat } = taskArchiveTarget
      const archivedSubtasks = meta?.archivedSubtasks ?? []
      showToast(formatArchiveToast(chat, result.cleanup.sharedByOthers, archivedSubtasks.length))
      syncArchivedChats([{ nodeId: deviceId, projectKey: key, chatId: chat.chatId }, ...archivedSubtasks])
      setTaskArchiveTarget(null)
    },
    [showToast, syncArchivedChats, taskArchiveTarget],
  )

  return {
    archiveConfirm,
    archivingChat,
    taskArchiveTarget,
    taskDraftRequests,
    handleStartTaskDraft,
    dismissTaskDraft,
    openProjectChat,
    handleCreateProjectChat,
    syncArchivedChats,
    handleArchiveProjectChat,
    confirmArchiveChat,
    cancelArchiveConfirm: () => setArchiveConfirm(null),
    cancelTaskArchive: () => setTaskArchiveTarget(null),
    handleTaskArchived,
  }
}
