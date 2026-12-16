import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentPendingDecision,
  type HostAgentReplyContext,
  type HostAgentScope,
  type HostAgentStateBoard,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { humanError } from '../../lib/errors'
import { MAX_PREVIEW_IMAGE_BYTES } from '../../lib/filePreviewUtils'
import { Button } from '../../ui'
import { loadChatImagePreview } from '../chat/chatImages'
import { CenteredModal } from '../hostAgent/CenteredModal'
import { isMissionTask, type MissionStageTarget } from '../hostAgent/HostCanvasMissionPreview'
import { HostCanvasTaskPreview } from '../hostAgent/HostCanvasTaskPreview'
import {
  HostAgentFilePreviewModal,
  type HostAgentPreviewTarget,
} from '../hostAgent/HostAgentFilePreviewModal'
import { HostProposalDetailView } from '../hostAgent/HostProposalDetailView'
import { useProposalApproveFlow } from '../hostAgent/InplaceLockConflictDialog'
import hostStyles from '../hostAgent/HostWorkspace.module.css'
import type { HostAgentSessionState } from '../hostAgent/useHostAgentSession'
import styles from './BotSubtaskModal.module.css'

const BOT_PROPOSAL_SCOPE: HostAgentScope = { kind: 'device' }

export interface BotInspectedTaskRef {
  chatId: string
  projectPath?: string
  deviceId?: string
  title?: string
  readOnly?: boolean
}

/**
 * 将被点击的子 Task 引用解析为 `HostAgentTaskDigest`：
 * 优先复用当前 Bot 派发子任务或宿主状态板中的实时摘要；若来自历史消息卡片，则由 `chatsByDevice` 或最小占位信息兜底，
 * 确保弹窗仍能通过 `useTaskPreviewSession` 订阅并展示完整 Task Chat。
 */
export function resolveBotSubtaskDigest(params: {
  target: BotInspectedTaskRef
  subtaskList: readonly HostAgentTaskDigest[]
  board: HostAgentStateBoard | null
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  defaultDeviceId: string
  devices: readonly DeviceSummary[]
}): { task: HostAgentTaskDigest; liveSummary: ChatSummary | undefined } {
  const { target, subtaskList, board, chatsByDevice, defaultDeviceId, devices } = params
  const fromBoard =
    subtaskList.find(t => t.chatId === target.chatId) ??
    board?.activeTasks.find(t => t.chatId === target.chatId)

  const resolvedDeviceId = target.deviceId ?? fromBoard?.deviceId ?? defaultDeviceId
  const liveSummary = chatsByDevice?.[resolvedDeviceId]?.find(c => c.chatId === target.chatId)

  if (fromBoard !== undefined) {
    return { task: fromBoard, liveSummary }
  }

  const device = devices.find(d => d.deviceId === resolvedDeviceId)
  const fallback: HostAgentTaskDigest = {
    chatId: target.chatId,
    title: target.title ?? liveSummary?.title ?? `任务 ${target.chatId.slice(0, 8)}`,
    engine: liveSummary?.engine ?? DEFAULT_ENGINE,
    projectPath: target.projectPath ?? liveSummary?.projectPath ?? liveSummary?.cwd ?? '',
    turnState: liveSummary?.turnState ?? 'idle',
    updatedAt: liveSummary?.updatedAt ?? new Date().toISOString(),
    deviceId: resolvedDeviceId,
    ...(device?.hostname !== undefined ? { deviceHostname: device.hostname } : {}),
    ...(liveSummary?.worktree?.branch !== undefined ? { branch: liveSummary.worktree.branch } : {}),
    ...(liveSummary?.taskKind !== undefined ? { taskKind: liveSummary.taskKind } : {}),
    ...(liveSummary?.missionProgress !== undefined
      ? { missionProgress: liveSummary.missionProgress }
      : {}),
  }
  return { task: fallback, liveSummary }
}

export interface BotSubtaskModalProps {
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  hostDeviceId: string
  hostDeviceHome?: string
  hostOffline: boolean
  task: HostAgentTaskDigest
  liveSummary?: ChatSummary
  readOnly?: boolean
  decisions: readonly HostAgentPendingDecision[]
  confirmation: HostAgentTaskConfirmation | undefined
  onReloadBoard: () => Promise<void>
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onPreviewStageTask?: (target: MissionStageTarget) => void
  onBackToMission?: () => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onReopened?: (chatId: string) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onClose: () => void
  onToast: (message: string) => void
}

/**
 * Scenario Bot 子 Task 居中模态弹窗：
 * - 复用 `CenteredModal`（base 层，文档预览弹窗可自然叠于其上）与 `HostCanvasTaskPreview`；
 * - 支持查看完整实时 Task Chat、原位处理待拍板审批/提问、发送补充指令/插话、停止与归档，以及查看 PR/CI 与改动文件；
 * - 头部保留可选「进入任务会话 ↗」跳转逃生舱与「关闭」按钮。
 */
export function BotSubtaskModal(props: BotSubtaskModalProps): ReactNode {
  const {
    connection,
    connectionOpen,
    canWrite,
    hostDeviceId,
    hostOffline,
    task,
    onReloadBoard,
    onClose,
    onToast,
  } = props

  const [draft, setDraft] = useState('')
  const [sending, setSending] = useState(false)
  const [stopping, setStopping] = useState(false)
  const [reopening, setReopening] = useState(false)

  const targetDeviceId = task.deviceId ?? hostDeviceId
  const deviceOnline = task.isRemote === true ? task.turnState !== 'offline' : !hostOffline
  const isReadOnly = props.readOnly === true || props.liveSummary?.archived === true
  const actionDisabled = isReadOnly || connection === null || !connectionOpen || !deviceOnline || !canWrite
  const mission = isMissionTask(task, props.liveSummary)

  const handleAnswerApproval = useCallback(
    async (
      chatId: string,
      requestId: string,
      decision: ChatApprovalDecision,
      message?: string,
      overrideDeviceId?: string,
    ): Promise<boolean> => {
      if (connection === null || !connectionOpen) return false
      try {
        await connection.approveChat(
          overrideDeviceId ?? targetDeviceId,
          chatId,
          requestId,
          decision,
          message !== undefined ? { message } : {},
        )
        await onReloadBoard()
        onToast(decision === 'reject' ? '已拒绝审批请求' : '已提交审批决定')
        return true
      } catch (error) {
        onToast(humanError(error))
        return false
      }
    },
    [connection, connectionOpen, onReloadBoard, onToast, targetDeviceId],
  )

  const handleAnswerQuestion = useCallback(
    async (
      chatId: string,
      requestId: string,
      answers: Record<string, string[]>,
      overrideDeviceId?: string,
    ): Promise<boolean> => {
      if (connection === null || !connectionOpen) return false
      try {
        await connection.chatAnswer(overrideDeviceId ?? targetDeviceId, chatId, requestId, {
          answers,
        })
        await onReloadBoard()
        onToast('已提交回答')
        return true
      } catch (error) {
        onToast(humanError(error))
        return false
      }
    },
    [connection, connectionOpen, onReloadBoard, onToast, targetDeviceId],
  )

  const handleCancelQuestion = useCallback(
    async (chatId: string, requestId: string, overrideDeviceId?: string): Promise<boolean> => {
      if (connection === null || !connectionOpen) return false
      try {
        await connection.chatAnswer(overrideDeviceId ?? targetDeviceId, chatId, requestId, {
          cancel: true,
        })
        await onReloadBoard()
        onToast('已跳过提问')
        return true
      } catch (error) {
        onToast(humanError(error))
        return false
      }
    },
    [connection, connectionOpen, onReloadBoard, onToast, targetDeviceId],
  )

  const handleSendInstruction = useCallback(async (): Promise<void> => {
    const text = draft.trim()
    if (text === '' || connection === null || actionDisabled || sending) return
    setSending(true)
    try {
      await connection.sendChat(targetDeviceId, task.chatId, text)
      setDraft('')
      onToast('已向子任务发送指令')
      void onReloadBoard()
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setSending(false)
    }
  }, [actionDisabled, connection, draft, onReloadBoard, onToast, sending, targetDeviceId, task.chatId])

  const handleReopenTask = useCallback(async (): Promise<void> => {
    if (connection === null || !connectionOpen || !deviceOnline || !canWrite || reopening) return
    setReopening(true)
    try {
      const res = await connection.reopenTask(targetDeviceId, {
        chatId: task.chatId,
        recyclePolicy: 'manual',
      })
      await onReloadBoard()
      onToast(res.alreadyActive ? `任务「${task.title}」已处于活跃态` : `已恢复任务「${task.title}」，可继续对话`)
      props.onReopened?.(task.chatId)
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setReopening(false)
    }
  }, [canWrite, connection, connectionOpen, deviceOnline, onReloadBoard, onToast, props, reopening, targetDeviceId, task.chatId, task.title])

  const handleStopTask = useCallback(async (): Promise<void> => {
    if (connection === null || actionDisabled || stopping) return
    setStopping(true)
    try {
      await connection.interruptChat(targetDeviceId, task.chatId)
      onToast('已请求停止当前子任务')
      void onReloadBoard()
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setStopping(false)
    }
  }, [actionDisabled, connection, onReloadBoard, onToast, stopping, targetDeviceId, task.chatId])

  return (
    <CenteredModal
      size="task"
      layer="base"
      label={mission ? `Mission 详情 · ${task.title}` : `子任务详情 · ${task.title}`}
      testId="bot-subtask-modal"
      onClose={onClose}
    >
      <HostCanvasTaskPreview
        interactive={!isReadOnly}
        deviceId={hostDeviceId}
        {...(props.hostDeviceHome !== undefined ? { deviceHome: props.hostDeviceHome } : {})}
        connection={connection}
        connectionOpen={connectionOpen}
        deviceOnline={deviceOnline}
        task={task}
        {...(props.liveSummary !== undefined ? { liveSummary: props.liveSummary } : {})}
        decisions={props.decisions}
        confirmation={props.confirmation}
        disabled={isReadOnly ? (connection === null || !connectionOpen || !deviceOnline || !canWrite) : actionDisabled}
        archived={isReadOnly}
        reopening={reopening}
        {...(isReadOnly && canWrite && connection !== null ? { onReopenTask: handleReopenTask } : {})}
        onFocusDecision={key => {
          onClose()
          props.onFocusDecision(key)
        }}
        onAnswerApproval={handleAnswerApproval}
        onAnswerQuestion={handleAnswerQuestion}
        onCancelQuestion={handleCancelQuestion}
        {...(props.onLocateReport !== undefined
          ? {
              onLocateReport: seq => {
                onClose()
                props.onLocateReport?.(seq)
              },
            }
          : {})}
        {...(props.onQuickReplyTask !== undefined
          ? {
              onQuickReplyTask: replyTo => {
                onClose()
                props.onQuickReplyTask?.(replyTo)
              },
            }
          : {})}
        onEnterTask={(chatId, projectPath, devId) => {
          onClose()
          props.onEnterTask(chatId, projectPath, devId)
        }}
        {...(props.onPreviewStageTask !== undefined
          ? { onPreviewStageTask: props.onPreviewStageTask }
          : {})}
        onMissionChanged={() => {
          void onReloadBoard()
        }}
        {...(!isReadOnly && props.onArchiveTask !== undefined
          ? {
              onArchiveTask: (chatId, projectPath, devId) => {
                onClose()
                props.onArchiveTask?.(chatId, projectPath, devId)
              },
            }
          : {})}
        {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
        onToast={onToast}
        extraHeaderActions={({ isRunning }) => (
          <>
            {props.onBackToMission !== undefined ? (
              <button
                type="button"
                className={`${hostStyles.btn} ${hostStyles.btnXs}`}
                data-testid="bot-subtask-back-mission-btn"
                onClick={props.onBackToMission}
              >
                ← 返回 Mission
              </button>
            ) : null}
            {!isReadOnly && !mission && isRunning ? (
              <button
                type="button"
                className={`${hostStyles.btn} ${hostStyles.btnXs} ${hostStyles.btnDanger}`}
                disabled={actionDisabled || stopping}
                data-testid="bot-subtask-stop-btn"
                onClick={() => void handleStopTask()}
              >
                {stopping ? '停止中…' : '停止'}
              </button>
            ) : null}
            <button
              type="button"
              className={`${hostStyles.btn} ${hostStyles.btnXs}`}
              data-testid="bot-subtask-close-btn"
              onClick={onClose}
            >
              关闭
            </button>
          </>
        )}
        {...(!isReadOnly && !mission
          ? {
              customFooter: ({ isRunning }: { isRunning: boolean; disabled: boolean }) => (
                <div className={styles.composer} data-testid="bot-subtask-composer">
                  <textarea
                    className={styles.input}
                    rows={1}
                    value={draft}
                    disabled={actionDisabled || sending}
                    aria-label="向子任务发送补充指令"
                    placeholder={
                      actionDisabled
                        ? '当前离线或无写权限，暂不可发送指令'
                        : isRunning
                          ? '任务运行中，输入补充指令（Enter 发送，Shift+Enter 换行）…'
                          : '向该子任务发送补充指令（Enter 发送，Shift+Enter 换行）…'
                    }
                    onChange={event => setDraft(event.target.value)}
                    onKeyDown={event => {
                      if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                        event.preventDefault()
                        void handleSendInstruction()
                      }
                    }}
                  />
                  <div className={styles.composerActions}>
                    <Button
                      size="sm"
                      variant="primary"
                      disabled={actionDisabled || sending || draft.trim() === ''}
                      data-testid="bot-subtask-send-btn"
                      onClick={() => void handleSendInstruction()}
                    >
                      {sending ? '发送中…' : isRunning ? '插话发送' : '发送指令'}
                    </Button>
                  </div>
                </div>
              ),
            }
          : {})}
      />
    </CenteredModal>
  )
}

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

  useEffect(() => {
    setDrilldownStageRef(null)
  }, [inspectedTaskRef?.chatId])

  const activeTaskRef = drilldownStageRef ?? inspectedTaskRef
  const resolved =
    activeTaskRef !== null
      ? resolveBotSubtaskDigest({
          target: activeTaskRef,
          subtaskList: props.subtaskList,
          board: props.board,
          ...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {}),
          defaultDeviceId: hostDeviceId,
          devices: props.devices,
        })
      : null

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
            ? { onBackToMission: () => setDrilldownStageRef(null) }
            : {})}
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
