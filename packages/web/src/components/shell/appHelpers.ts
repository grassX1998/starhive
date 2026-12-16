import { isSubtaskSummary, type ChatSummary, type DeviceSummary, type SessionInfo } from '@starhive/protocol'

import { KIND_LABEL, TASK_UI } from '../../copy'
import { humanError } from '../../lib/errors'
import { resolveSubtasksForParent } from '../../state/subtaskGraph'
import { readWorkspaces } from '../../state/persistence'
import { filterSessionsForRoot } from '../../state/projects'
import { terminalKey } from '../../state/terminalKey'
import {
  createWorkspaceState,
  initialWorkspaceV2State,
  type WorkspaceState,
  type WorkspaceV2State,
} from '../../state/workspaceState'

export { humanError }

export function seedWorkspaceState(): WorkspaceV2State {
  try {
    const stored = readWorkspaces()
    const workspaces: Record<string, WorkspaceState> = {}
    for (const [key, scene] of Object.entries(stored)) {
      workspaces[key] = createWorkspaceState(scene)
    }
    return { ...initialWorkspaceV2State, workspaces }
  } catch {
    return initialWorkspaceV2State
  }
}

export function findSessionByKey(
  state: WorkspaceV2State,
  key: string,
): { deviceId: string; session: SessionInfo } | undefined {
  for (const [deviceId, snapshot] of Object.entries(state.sessions)) {
    for (const session of snapshot.sessions) {
      if (terminalKey(deviceId, session.name) === key) return { deviceId, session }
    }
  }
  return undefined
}

export function hasUnarchivedSubtasksForChat(options: {
  deviceId: string
  chat: ChatSummary
  allProjectChats: Record<string, ChatSummary[]>
  allDeviceChats: Record<string, ChatSummary[]>
  loadedDeviceIds: ReadonlySet<string>
  devices: readonly DeviceSummary[]
}): boolean {
  if (isSubtaskSummary(options.chat)) return false
  return resolveSubtasksForParent({
    parentNodeId: options.deviceId,
    parentChat: options.chat,
    allProjectChats: options.allProjectChats,
    allDeviceChats: options.allDeviceChats,
    loadedDeviceIds: options.loadedDeviceIds,
    devices: options.devices,
  }).items.some(item => !item.archived)
}

export function countWorktreeTerminals(
  sessions: readonly SessionInfo[],
  chat: ChatSummary,
  home: string | undefined,
): number {
  if (chat.worktree === undefined) return 0
  return filterSessionsForRoot(sessions, chat.worktree.path, home).length
}

export function countSharedWorktreeForks(
  chats: readonly ChatSummary[],
  target: ChatSummary,
): number {
  const worktreePath = target.worktree?.path
  if (worktreePath === undefined) return 0
  return chats.filter(
    other =>
      other.chatId !== target.chatId &&
      other.archived !== true &&
      other.worktree !== undefined &&
      other.worktree.cleanedAt === undefined &&
      other.worktree.path === worktreePath,
  ).length
}

export function formatArchiveToast(
  chat: ChatSummary,
  sharedByOthers: boolean,
  archivedSubtaskCount: number,
): string {
  if (chat.kind === 'task' && chat.taskKind === 'orchestrator') {
    const name = chat.title ?? KIND_LABEL[chat.engine]
    const prefix =
      chat.missionProgress?.phase === 'completed'
        ? `已验收并归档 Mission「${name}」`
        : `已归档 Mission「${name}」`
    return archivedSubtaskCount > 0
      ? `${prefix}，并同时归档 ${archivedSubtaskCount} 个关联子任务`
      : prefix
  }
  if (chat.kind === 'task' && chat.worktree !== undefined) {
    return TASK_UI.archiveSuccessToast(chat.worktree.branch, sharedByOthers, archivedSubtaskCount)
  }
  const name = chat.title ?? KIND_LABEL[chat.engine]
  return archivedSubtaskCount > 0
    ? `已归档会话「${name}」，并同时归档 ${archivedSubtaskCount} 个关联 Subtask`
    : `已归档会话「${name}」`
}
