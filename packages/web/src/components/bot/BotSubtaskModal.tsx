import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentPendingDecision,
  type HostAgentReplyContext,
  type HostAgentStateBoard,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { humanError } from '../../lib/errors'
import { Button } from '../../ui'
import { CenteredModal } from '../hostAgent/CenteredModal'
import { isMissionTask, type MissionStageTarget } from '../hostAgent/HostCanvasMissionPreview'
import { HostCanvasTaskPreview } from '../hostAgent/HostCanvasTaskPreview'
import { invokePromoteWorkspaceFromDecision, type PromotionApproveOptions, type PromotionApproveResult } from '../hostAgent/promotionDecisionActions'
import hostStyles from '../hostAgent/HostWorkspace.module.css'
import {
  BotSubtaskDualTabs,
  resolveBotModalDefaultFace,
  resolveBotPlanMissionPair,
  type BotModalPlanMissionFace,
} from './BotSubtaskDualTabs'
import styles from './BotSubtaskModal.module.css'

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

  const preferredDeviceId = target.deviceId ?? fromBoard?.deviceId ?? defaultDeviceId
  let resolvedDeviceId = preferredDeviceId
  let liveSummary = chatsByDevice?.[preferredDeviceId]?.find(c => c.chatId === target.chatId)
  if (liveSummary === undefined && chatsByDevice !== undefined) {
    for (const [devId, list] of Object.entries(chatsByDevice)) {
      if (devId === preferredDeviceId) continue
      const hit = list.find(c => c.chatId === target.chatId)
      if (hit !== undefined) {
        liveSummary = hit
        if (target.deviceId === undefined && fromBoard?.deviceId === undefined) {
          resolvedDeviceId = devId
        }
        break
      }
    }
  }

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
    ...(liveSummary?.missionProgress !== undefined ? { missionProgress: liveSummary.missionProgress } : {}),
    ...(liveSummary?.managedMissionId !== undefined ? { managedMissionId: liveSummary.managedMissionId } : {}),
    ...(liveSummary?.ownerPlanChatId !== undefined ? { ownerPlanChatId: liveSummary.ownerPlanChatId } : {}),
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
  /** 可选：外层已解析的 Plan↔Mission 原地切换 Tab 控制（BotWorkspaceModals 传入）。 */
  dualFaceControl?: {
    activeFace: BotModalPlanMissionFace
    onChangeFace: (face: BotModalPlanMissionFace) => void
    planAttention?: boolean
  }
  onMissionOwnerPlanResolved?: (ownerPlanChatId: string | undefined) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onReopened?: (chatId: string) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onClose: () => void
  onToast: (message: string) => void
}

/**
 * Scenario Bot 子 Task 居中模态弹窗：
 * - 复用 `CenteredModal`（base 层，文档预览弹窗可自然叠于其上）与 `HostCanvasTaskPreview`；
 * - 绑定 Plan Task ↔ Mission 时在顶栏提供「⊞ 推进图 ⇄ 💬 来源 Plan」Segmented Tabs，弹窗内原地切换不离场；
 * - 支持 Stage 节点钻取 + 「← 返回 Mission」面包屑，并保留右上角「进入任务会话 ↗」逃生舱。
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
  const [discoveredOwnerPlanId, setDiscoveredOwnerPlanId] = useState<string | undefined>(undefined)
  const [localManualFace, setLocalManualFace] = useState<{
    chatId: string
    face: BotModalPlanMissionFace
  } | null>(null)
  const localPair =
    props.dualFaceControl === undefined && props.onBackToMission === undefined
      ? resolveBotPlanMissionPair({
          task,
          ...(props.liveSummary !== undefined ? { liveSummary: props.liveSummary } : {}),
          ...(discoveredOwnerPlanId !== undefined ? { discoveredOwnerPlanChatId: discoveredOwnerPlanId } : {}),
          defaultDeviceId: hostDeviceId,
        })
      : { paired: false }
  const defaultLocalFace = resolveBotModalDefaultFace(
    localPair,
    isMissionTask(task, props.liveSummary),
  )
  const localFace: BotModalPlanMissionFace =
    localManualFace !== null && localManualFace.chatId === task.chatId
      ? localManualFace.face
      : defaultLocalFace

  useEffect(() => {
    setDiscoveredOwnerPlanId(undefined)
  }, [task.chatId])

  const handleLocalFaceChange = useCallback(
    (next: BotModalPlanMissionFace) => {
      setLocalManualFace({ chatId: task.chatId, face: next })
    },
    [task.chatId],
  )
  const activeTask =
    localPair.paired
      ? localFace === 'mission'
        ? (localPair.missionTask ?? task)
        : (localPair.planTask ?? task)
      : task
  const activeLiveSummary =
    localPair.paired
      ? localFace === 'mission'
        ? localPair.missionLiveSummary
        : localPair.planLiveSummary
      : props.liveSummary
  const effectiveDualControl =
    props.dualFaceControl ??
    (localPair.paired
      ? {
          activeFace: localFace,
          onChangeFace: handleLocalFaceChange,
          planAttention: localPair.planTask?.blockedKind !== undefined,
        }
      : undefined)

  const targetDeviceId = activeTask.deviceId ?? hostDeviceId
  const deviceOnline = activeTask.isRemote === true ? activeTask.turnState !== 'offline' : !hostOffline
  const isReadOnly = props.readOnly === true || activeLiveSummary?.archived === true
  const actionDisabled = isReadOnly || connection === null || !connectionOpen || !deviceOnline || !canWrite
  const mission = isMissionTask(activeTask, activeLiveSummary)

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

  const handleApprovePromotion = useCallback(
    async (
      item: HostAgentPendingDecision,
      options?: PromotionApproveOptions,
    ): Promise<PromotionApproveResult> => {
      if (connection === null || !connectionOpen) return { ok: false }
      try {
        const res = await invokePromoteWorkspaceFromDecision(
          connection,
          item.deviceId ?? targetDeviceId,
          item,
          options,
        )
        if (res.ok) {
          await onReloadBoard()
          onToast(`已为「${item.taskTitle}」晋升隔离工作区`)
        }
        return res
      } catch (error) {
        onToast(humanError(error))
        return { ok: false }
      }
    },
    [connection, connectionOpen, onReloadBoard, onToast, targetDeviceId],
  )

  const handleRespondPromotion = useCallback(
    async (
      chatId: string,
      requestId: string,
      action: 'dismiss' | 'reject',
      note?: string,
      overrideDeviceId?: string,
    ): Promise<boolean> => {
      if (connection === null || !connectionOpen) return false
      try {
        await connection.respondTaskPromotion(overrideDeviceId ?? targetDeviceId, {
          chatId,
          requestId,
          action,
          ...(note !== undefined ? { note } : {}),
        })
        await onReloadBoard()
        onToast(action === 'reject' ? '已退回修改意见至子任务' : '已关闭晋升确认卡')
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
      await connection.sendChat(targetDeviceId, activeTask.chatId, text)
      setDraft('')
      onToast('已向子任务发送指令')
      void onReloadBoard()
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setSending(false)
    }
  }, [actionDisabled, activeTask.chatId, connection, draft, onReloadBoard, onToast, sending, targetDeviceId])

  const handleReopenTask = useCallback(async (): Promise<void> => {
    if (connection === null || !connectionOpen || !deviceOnline || !canWrite || reopening) return
    setReopening(true)
    try {
      const res = await connection.reopenTask(targetDeviceId, {
        chatId: activeTask.chatId,
        recyclePolicy: 'manual',
      })
      await onReloadBoard()
      onToast(
        res.alreadyActive
          ? `任务「${activeTask.title}」已处于活跃态`
          : `已恢复任务「${activeTask.title}」，可继续对话`,
      )
      props.onReopened?.(activeTask.chatId)
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setReopening(false)
    }
  }, [activeTask.chatId, activeTask.title, canWrite, connection, connectionOpen, deviceOnline, onReloadBoard, onToast, props, reopening, targetDeviceId])

  const handleStopTask = useCallback(async (): Promise<void> => {
    if (connection === null || actionDisabled || stopping) return
    setStopping(true)
    try {
      await connection.interruptChat(targetDeviceId, activeTask.chatId)
      onToast('已请求停止当前子任务')
      void onReloadBoard()
    } catch (error) {
      onToast(humanError(error))
    } finally {
      setStopping(false)
    }
  }, [actionDisabled, activeTask.chatId, connection, onReloadBoard, onToast, stopping, targetDeviceId])

  return (
    <CenteredModal
      size="task"
      layer="base"
      label={mission ? `Mission 详情 · ${activeTask.title}` : `子任务详情 · ${activeTask.title}`}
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
        task={activeTask}
        {...(activeLiveSummary !== undefined ? { liveSummary: activeLiveSummary } : {})}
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
        onApprovePromotion={handleApprovePromotion}
        onRespondPromotion={handleRespondPromotion}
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
        onPreviewOwnerPlan={target => {
          setDiscoveredOwnerPlanId(target.chatId)
          props.onMissionOwnerPlanResolved?.(target.chatId)
          if (effectiveDualControl !== undefined) effectiveDualControl.onChangeFace('plan')
          else handleLocalFaceChange('plan')
        }}
        onMissionOwnerPlanResolved={ownerId => {
          if (ownerId !== undefined) setDiscoveredOwnerPlanId(ownerId)
          props.onMissionOwnerPlanResolved?.(ownerId)
        }}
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
        extraHeaderActions={({ isTurnRunning }) => (
          <>
            {effectiveDualControl !== undefined && props.onBackToMission === undefined ? (
              <BotSubtaskDualTabs
                activeFace={effectiveDualControl.activeFace}
                onChangeFace={effectiveDualControl.onChangeFace}
                {...(effectiveDualControl.planAttention !== undefined
                  ? { planAttention: effectiveDualControl.planAttention }
                  : {})}
              />
            ) : null}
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
            {!isReadOnly && !mission && isTurnRunning ? (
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
              customFooter: ({ isTurnRunning, hasRunningBgTasks, runningBgCount }) => (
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
                        : isTurnRunning
                          ? '任务运行中，输入补充指令（Enter 发送，Shift+Enter 换行）…'
                          : hasRunningBgTasks
                            ? `后台仍有 ${runningBgCount} 个子任务运行中，可直接发送新指令（Enter 发送，Shift+Enter 换行）…`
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
                      {sending ? '发送中…' : isTurnRunning ? '插话发送' : '发送指令'}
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
