import type { ChatSummary, DeviceSummary, SessionInfo } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { TaskArchiveResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import type {
  ArchiveConfirmState,
  ArchivedChatEntry,
  TaskArchiveTargetState,
} from '../../hooks/useProjectChatActions'
import { resolveSubtasksForParent } from '../../state/subtaskGraph'
import { ChatArchiveConfirmModal } from '../chat/ChatColumnViews'
import { TaskArchiveDialog } from '../chat/TaskArchiveDialog'
import { countSharedWorktreeForks, countWorktreeTerminals } from './appHelpers'

export interface AppArchiveModalsProps {
  connection: UiConnection | null
  devices: readonly DeviceSummary[]
  sessionsMap: Record<string, SessionInfo[]>
  projectChatsByKey: Record<string, ChatSummary[]>
  chatsByDevice: Record<string, ChatSummary[]>
  loadedChatDevices: ReadonlySet<string>
  archiveConfirm: ArchiveConfirmState | null
  archivingChat: boolean
  taskArchiveTarget: TaskArchiveTargetState | null
  homeForDevice: (deviceId: string) => string
  onCancelArchiveConfirm: () => void
  onConfirmArchiveChat: () => void
  onOpenSubtask: (key: string, chatId: string) => void
  onSubtasksArchived: (entries: readonly ArchivedChatEntry[]) => void
  onCancelTaskArchive: () => void
  onTaskArchived: (
    result: Extract<TaskArchiveResult, { archived: true }>,
    meta?: { archivedSubtasks?: readonly ArchivedChatEntry[] },
  ) => void
}

/** 壳层归档确认弹窗组（运行中普通会话归档确认 + Worktree/Subtask 级联归档弹窗）。 */
export function AppArchiveModals({
  connection,
  devices,
  sessionsMap,
  projectChatsByKey,
  chatsByDevice,
  loadedChatDevices,
  archiveConfirm,
  archivingChat,
  taskArchiveTarget,
  homeForDevice,
  onCancelArchiveConfirm,
  onConfirmArchiveChat,
  onOpenSubtask,
  onSubtasksArchived,
  onCancelTaskArchive,
  onTaskArchived,
}: AppArchiveModalsProps): ReactNode {
  return (
    <>
      {archiveConfirm === null ? null : (
        <ChatArchiveConfirmModal
          label={archiveConfirm.label}
          runningSubagents={archiveConfirm.chat.runningSubagents ?? 0}
          runningBgTasks={archiveConfirm.chat.runningBgTasks ?? 0}
          archiving={archivingChat}
          onCancel={onCancelArchiveConfirm}
          onConfirm={onConfirmArchiveChat}
        />
      )}

      {taskArchiveTarget === null ? null : (() => {
        const ownerPlanChat =
          taskArchiveTarget.chat.taskKind === 'orchestrator'
            ? (chatsByDevice[taskArchiveTarget.deviceId] ?? []).find(
                c =>
                  c.archived !== true &&
                  (c.managedMissionId === taskArchiveTarget.chat.chatId ||
                    (taskArchiveTarget.chat.ownerPlanChatId !== undefined &&
                      c.chatId === taskArchiveTarget.chat.ownerPlanChatId)),
              )
            : undefined
        return (
        <TaskArchiveDialog
          connection={connection}
          deviceId={taskArchiveTarget.deviceId}
          chat={taskArchiveTarget.chat}
          {...(ownerPlanChat !== undefined ? { ownerPlanChat } : {})}
          {...(taskArchiveTarget.initialBlocked !== undefined
            ? { initialBlocked: taskArchiveTarget.initialBlocked }
            : {})}
          terminalCount={countWorktreeTerminals(
            sessionsMap[taskArchiveTarget.deviceId] ?? [],
            taskArchiveTarget.chat,
            homeForDevice(taskArchiveTarget.deviceId),
          )}
          sharedForkCount={countSharedWorktreeForks(
            chatsByDevice[taskArchiveTarget.deviceId] ?? [],
            taskArchiveTarget.chat,
          )}
          subtaskRollup={resolveSubtasksForParent({
            parentNodeId: taskArchiveTarget.deviceId,
            parentChat: taskArchiveTarget.chat,
            allProjectChats: projectChatsByKey,
            allDeviceChats: chatsByDevice,
            loadedDeviceIds: loadedChatDevices,
            devices,
          })}
          onOpenSubtask={onOpenSubtask}
          onSubtasksArchived={onSubtasksArchived}
          onCancel={onCancelTaskArchive}
          onArchived={onTaskArchived}
        />
        )
      })()}
    </>
  )
}
