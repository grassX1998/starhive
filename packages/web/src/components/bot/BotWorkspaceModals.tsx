import type {
  ChatSummary,
  DeviceSummary,
  HostAgentReplyContext,
  HostAgentScope,
  HostAgentStateBoard,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { HostProposal } from '../../conn/legacyProposalTypes'

import type { UiConnection } from '../../conn/UiConnection'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { loadChatImagePreview } from '../chat/chatImages'
import { CenteredModal } from '../hostAgent/CenteredModal'
import {
  HostAgentFilePreviewModal,
  type HostAgentPreviewTarget,
} from '../hostAgent/HostAgentFilePreviewModal'
import { isMissionTask, type MissionStageTarget } from '../hostAgent/HostCanvasMissionPreview'
import { HostProposalDetailView } from '../hostAgent/HostProposalDetailView'
import hostStyles from '../hostAgent/HostWorkspace.module.css'
import { useProposalApproveFlow } from '../hostAgent/InplaceLockConflictDialog'
import type { HostAgentSessionState } from '../hostAgent/useHostAgentSession'
import {
  resolveBotPlanMissionPair,
  type BotModalPlanMissionFace,
} from './BotSubtaskDualTabs'
import {
  BotSubtaskModal,
  resolveBotSubtaskDigest,
  type BotInspectedTaskRef,
} from './BotSubtaskModal'

const BOT_PROPOSAL_SCOPE: HostAgentScope = { kind: 'device' }

export interface BotWorkspaceModalsProps {
  connection: UiConnection | null
  adaptedConnection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  hostDeviceId: string
  hostDeviceHome?: string
  hostOffline: boolean
  devices: readonly DeviceSummary[]
  subtaskList: readonly HostAgentTaskDigest[]
  board: HostAgentStateBoard | null
  proposals: readonly HostProposal[]
  busyAction: boolean
  runAction: HostAgentSessionState['runAction']
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  inspectedTaskRef: BotInspectedTaskRef | null
  inspectedProposalId: string | null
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
  onCloseProposal: () => void
  onToast: (message: string) => void
}

/** Scenario Bot 工作区统一弹窗层：底层子 Task / 提案审阅弹窗与可自然叠开的顶层文档预览弹窗。 */
export function BotWorkspaceModals(props: BotWorkspaceModalsProps): ReactNode {
  const {
    connection,
    adaptedConnection,
    connectionOpen,
    hostDeviceId,
    inspectedTaskRef,
    inspectedProposalId,
    filePreview,
  } = props

  const [drilldownStageRef, setDrilldownStageRef] = useState<BotInspectedTaskRef | null>(null)
  const [modalFace, setModalFace] = useState<BotModalPlanMissionFace>('mission')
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
  useEffect(() => {
    setModalFace(baseIsMission ? 'mission' : 'plan')
  }, [inspectedTaskRef?.chatId, baseIsMission])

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

  const inspectedProposal =
    inspectedProposalId !== null
      ? props.proposals.find(p => p.id === inspectedProposalId)
      : undefined

  const { handleApproveProposal, conflictDialog } = useProposalApproveFlow({
    connection: adaptedConnection,
    deviceId: hostDeviceId,
    scope: BOT_PROPOSAL_SCOPE,
    proposals: props.proposals,
    activeTasks: props.board?.activeTasks ?? [],
    runAction: props.runAction,
    reloadAll: props.onReloadBoard,
    onToast: props.onToast,
    onOpenTask: props.onEnterTask,
  })

  const handleApproveAndClose = useCallback(
    async (
      proposalId: string,
      opts: Parameters<typeof handleApproveProposal>[1],
    ): Promise<boolean> => {
      const ok = await handleApproveProposal(proposalId, opts)
      if (ok) props.onCloseProposal()
      return ok
    },
    [handleApproveProposal, props],
  )

  const handleRejectProposal = useCallback(
    async (
      proposalId: string,
      opts: { reason?: string; dismissPermanently: boolean },
    ): Promise<boolean> => {
      if (adaptedConnection === null) return false
      const ok = await props.runAction(async () => {
        await adaptedConnection.hostAgent.rejectProposal(hostDeviceId, {
          scope: BOT_PROPOSAL_SCOPE,
          proposalId,
          ...opts,
        })
        await props.onReloadBoard()
      }, '已驳回提案')
      if (ok) props.onCloseProposal()
      return ok
    },
    [adaptedConnection, hostDeviceId, props],
  )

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
                  setModalFace('mission')
                },
              }
            : modalPair.paired
              ? {
                  dualFaceControl: {
                    activeFace: modalFace,
                    onChangeFace: setModalFace,
                    planAttention: modalPair.planTask?.blockedKind !== undefined,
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

      {inspectedProposalId !== null ? (
        <CenteredModal
          label={inspectedProposal ? `提案审阅 · ${inspectedProposal.title}` : '提案审阅'}
          size="doc"
          layer="base"
          testId="bot-proposal-modal"
          onClose={props.onCloseProposal}
        >
          <div className={hostStyles.tabsBar} data-testid="bot-proposal-modal-header">
            <span
              style={{
                fontSize: 13,
                fontWeight: 600,
                color: 'var(--text)',
                overflow: 'hidden',
                textOverflow: 'ellipsis',
                whiteSpace: 'nowrap',
              }}
            >
              {inspectedProposal ? `提案审阅 · ${inspectedProposal.title}` : '提案审阅'}
            </span>
            <button
              type="button"
              className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnGhost}`}
              style={{ marginLeft: 'auto', flexShrink: 0 }}
              aria-label="关闭提案审阅弹窗"
              data-testid="bot-proposal-modal-close"
              onClick={props.onCloseProposal}
            >
              ×
            </button>
          </div>
          <div className={hostStyles.canvasBody}>
            <HostProposalDetailView
              deviceId={hostDeviceId}
              proposal={inspectedProposal}
              disabled={props.hostOffline || !props.canWrite || props.busyAction}
              testId={`bot-proposal-detail-${inspectedProposalId}`}
              onOpenFile={(path, line, projectPath) => filePreview.openFile(path, line, projectPath)}
              loadImage={loadImage}
              onApproveProposal={handleApproveAndClose}
              onRejectProposal={handleRejectProposal}
            />
          </div>
        </CenteredModal>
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

      {conflictDialog}
    </>
  )
}
