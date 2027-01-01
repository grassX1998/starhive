import type {
  ChatSummary,
  DeviceSummary,
  HostAgentReplyContext,
  HostAgentStateBoard,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { loadChatImagePreview } from '../chat/chatImages'
import {
  HostAgentFilePreviewModal,
  type HostAgentPreviewTarget,
} from '../hostAgent/HostAgentFilePreviewModal'
import { isMissionTask, type MissionStageTarget } from '../hostAgent/HostCanvasMissionPreview'
import {
  resolveBotModalDefaultFace,
  resolveBotPlanMissionPair,
  type BotModalPlanMissionFace,
} from './BotSubtaskDualTabs'
import {
  BotSubtaskModal,
  resolveBotSubtaskDigest,
  type BotInspectedTaskRef,
} from './BotSubtaskModal'

export interface BotWorkspaceModalsProps {
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  hostDeviceId: string
  hostDeviceHome?: string
  hostOffline: boolean
  devices: readonly DeviceSummary[]
  subtaskList: readonly HostAgentTaskDigest[]
  board: HostAgentStateBoard | null
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  inspectedTaskRef: BotInspectedTaskRef | null
  filePreview: {
    active: HostAgentPreviewTarget | undefined
    canGoBack: boolean
    openFile: (path: string, line?: number, projectPath?: string) => void
    goBack: () => void
    close: () => void
  }
  onReloadBoard: () => Promise<void>
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onPreviewStageTask?: (target: MissionStageTarget) => void
  onBackToMission?: () => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onReopenedTask?: (chatId: string) => void
  onCloseTask: () => void
  onToast: (message: string) => void
}

/** Scenario Bot 工作区统一弹窗层：底层子 Task 审阅弹窗与可自然叠开的顶层文档预览弹窗。 */
export function BotWorkspaceModals(props: BotWorkspaceModalsProps): ReactNode {
  const {
    connection,
    connectionOpen,
    hostDeviceId,
    inspectedTaskRef,
    filePreview,
  } = props

  const [drilldownStageRef, setDrilldownStageRef] = useState<BotInspectedTaskRef | null>(null)
  const [manualFace, setManualFace] = useState<{
    chatId: string
    face: BotModalPlanMissionFace
  } | null>(null)
  const [modalOwnerPlanId, setModalOwnerPlanId] = useState<string | undefined>(undefined)

  useEffect(() => {
    setDrilldownStageRef(null)
    setModalOwnerPlanId(undefined)
  }, [inspectedTaskRef?.chatId])

  const baseResolved =
    inspectedTaskRef !== null
      ? resolveBotSubtaskDigest({
          target: inspectedTaskRef,
          subtaskList: props.subtaskList,
          board: props.board,
          ...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {}),
          defaultDeviceId: hostDeviceId,
          devices: props.devices,
        })
      : null
  const baseIsMission =
    baseResolved !== null && isMissionTask(baseResolved.task, baseResolved.liveSummary)

  const modalPair =
    baseResolved !== null
      ? resolveBotPlanMissionPair({
          task: baseResolved.task,
          ...(baseResolved.liveSummary !== undefined ? { liveSummary: baseResolved.liveSummary } : {}),
          ...(modalOwnerPlanId !== undefined ? { discoveredOwnerPlanChatId: modalOwnerPlanId } : {}),
          subtaskList: props.subtaskList,
          board: props.board,
          ...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {}),
          defaultDeviceId: hostDeviceId,
          devices: props.devices,
        })
      : { paired: false }

  const smartDefaultFace = resolveBotModalDefaultFace(modalPair, baseIsMission)
  const modalFace: BotModalPlanMissionFace =
    manualFace !== null && inspectedTaskRef !== null && manualFace.chatId === inspectedTaskRef.chatId
      ? manualFace.face
      : smartDefaultFace

  const handleManualFaceChange = useCallback(
    (nextFace: BotModalPlanMissionFace) => {
      if (inspectedTaskRef !== null) {
        setManualFace({ chatId: inspectedTaskRef.chatId, face: nextFace })
      }
    },
    [inspectedTaskRef],
  )

  const activeTaskRef = drilldownStageRef ?? inspectedTaskRef
  const resolved =
    drilldownStageRef !== null
      ? resolveBotSubtaskDigest({
          target: drilldownStageRef,
          subtaskList: props.subtaskList,
          board: props.board,
          ...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {}),
          defaultDeviceId: hostDeviceId,
          devices: props.devices,
        })
      : modalPair.paired
        ? {
            task: modalFace === 'mission' ? modalPair.missionTask! : modalPair.planTask!,
            liveSummary:
              modalFace === 'mission' ? modalPair.missionLiveSummary : modalPair.planLiveSummary,
          }
        : baseResolved

  const previewDeviceId = resolved?.task.deviceId ?? hostDeviceId
  const loadImage = useCallback(
    (path: string, mimeType: string): Promise<string> => {
      if (connection === null || !connectionOpen) {
        return Promise.reject(new Error('not connected'))
      }
      return loadChatImagePreview(
        connection,
        previewDeviceId,
        path,
        mimeType,
        MAX_PREVIEW_IMAGE_BYTES,
      )
    },
    [connection, connectionOpen, previewDeviceId],
  )

  return (
    <>
      {resolved !== null ? (
        <BotSubtaskModal
          connection={connection}
          connectionOpen={connectionOpen}
          canWrite={props.canWrite}
          hostDeviceId={hostDeviceId}
          {...(props.hostDeviceHome !== undefined ? { hostDeviceHome: props.hostDeviceHome } : {})}
          hostOffline={props.hostOffline}
          task={resolved.task}
          {...(resolved.liveSummary !== undefined ? { liveSummary: resolved.liveSummary } : {})}
          {...(activeTaskRef?.readOnly === true ? { readOnly: true } : {})}
          decisions={(props.board?.pendingDecisions ?? []).filter(
            d => d.chatId === resolved.task.chatId,
          )}
          confirmation={(props.board?.pendingTaskConfirmations ?? []).find(
            c => c.taskRef.chatId === resolved.task.chatId && c.state !== 'resolved',
          )}
          onReloadBoard={props.onReloadBoard}
          onFocusDecision={props.onFocusDecision}
          {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
          {...(props.onQuickReplyTask !== undefined
            ? { onQuickReplyTask: props.onQuickReplyTask }
            : {})}
          onEnterTask={props.onEnterTask}
          onPreviewStageTask={target => setDrilldownStageRef(target)}
          {...(drilldownStageRef !== null
            ? {
                onBackToMission: () => {
                  setDrilldownStageRef(null)
                  handleManualFaceChange('mission')
                },
              }
            : modalPair.paired
              ? {
                  dualFaceControl: {
                    activeFace: modalFace,
                    onChangeFace: handleManualFaceChange,
                    planAttention:
                      modalPair.planTask?.blockedKind !== undefined ||
                      (modalPair.planLiveSummary?.pendingApprovals ?? 0) > 0,
                  },
                }
              : {})}
          onMissionOwnerPlanResolved={ownerId => {
            if (ownerId !== undefined) setModalOwnerPlanId(ownerId)
          }}
          {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
          {...(props.onReopenedTask !== undefined ? { onReopened: props.onReopenedTask } : {})}
          onOpenFile={(path, line, projectPath) => filePreview.openFile(path, line, projectPath)}
          onClose={() => {
            setDrilldownStageRef(null)
            props.onCloseTask()
          }}
          onToast={props.onToast}
        />
      ) : null}

      {filePreview.active !== undefined ? (
        <HostAgentFilePreviewModal
          connection={connection}
          connectionOpen={connectionOpen}
          deviceId={previewDeviceId}
          target={filePreview.active}
          canGoBack={filePreview.canGoBack}
          loadImage={loadImage}
          onOpenFile={(path, line) => filePreview.openFile(path, line)}
          onGoBack={filePreview.goBack}
          onClose={filePreview.close}
          onToast={props.onToast}
        />
      ) : null}
    </>
  )
}
