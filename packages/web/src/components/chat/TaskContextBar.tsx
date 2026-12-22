import {
  deriveTaskDeliveryMode,
  isSubtaskSummary,
  type ChatSummary,
  type MissionGetResponse,
  type TaskIntent,
  type TaskRemoteStatus,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { GitMergeCheckResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { basename, TASK_CI_UI, TASK_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ParentSubtaskRollup } from '../../state/subtaskGraph'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { isAutoMergeWaitingCi } from './SessionStatusIcon'
import { TaskChecksPopover } from './TaskChecksPopover'
import { TaskDeliveryPopover, type TaskDeliveryUpdatePayload } from './TaskDeliveryPopover'
import {
  ciPillText,
  deliveryPillText,
  formatIntentSwitchToast,
  prPillText,
  TaskInplaceBranchBadge,
  TaskIntentBadge,
} from './TaskIntentControls'
import { TaskPlanDualTrackControls } from './TaskPlanDualTrackControls'
import { TaskLocalMergePopover } from './TaskLocalMergePopover'
import { TaskNonGitChangesPopover } from './TaskNonGitChangesPopover'
import { TaskRecycleControls } from './TaskRecycleControls'

export interface TaskContextBarProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chat: ChatSummary
  subtaskRollup?: ParentSubtaskRollup
  onOpenTaskPanel?: () => void
  onOpenParentTask?: () => void
  onOpenMission?: (missionChatId: string) => void
  onProposeMission?: (prompt: string) => void
  onWorkspacePromoted?: () => void
  missionArchived?: boolean
  onMissionDataChange?: (data: MissionGetResponse | null) => void
  onRequestArchive: (chat: ChatSummary) => void
  onFixCi?: (prompt: string) => void
  onRemoteUpdated?: (status: TaskRemoteStatus) => void
  onNotice?: (message: string) => void
  onOpenNonGitDiff?: (path: string, opts?: { patch?: string; status?: string; baseRootPath?: string }) => void
}

export function TaskContextBar({
  connection, connectionOpen, deviceOnline, deviceId, chat, subtaskRollup,
  onOpenTaskPanel, onOpenParentTask, onOpenMission, onProposeMission, onWorkspacePromoted,
  missionArchived, onMissionDataChange,
  onRequestArchive, onFixCi, onRemoteUpdated, onNotice, onOpenNonGitDiff,
}: TaskContextBarProps): ReactNode {
  const worktree = chat.worktree
  const worktreePath = worktree?.path
  const worktreeBranch = worktree?.branch
  const worktreeBaseBranch = worktree?.baseBranch
  const worktreeCleanedAt = worktree?.cleanedAt

  const [mergeCheck, setMergeCheck] = useState<GitMergeCheckResult | null>(null)
  const [remoteOverride, setRemoteOverride] = useState<TaskRemoteStatus | undefined>(undefined)
  const [checking, setChecking] = useState(false)
  const [checksOpen, setChecksOpen] = useState(false); const [deliveryOpen, setDeliveryOpen] = useState(false)
  const [localMergeOpen, setLocalMergeOpen] = useState(false); const [nonGitChangesOpen, setNonGitChangesOpen] = useState(false)
  const [updatingDelivery, setUpdatingDelivery] = useState(false); const [emergencyConfirmOpen, setEmergencyConfirmOpen] = useState(false)
  const [intentOverride, setIntentOverride] = useState<TaskIntent | undefined>(undefined); const [switchingIntent, setSwitchingIntent] = useState(false)

  const onRemoteUpdatedRef = useRef(onRemoteUpdated); onRemoteUpdatedRef.current = onRemoteUpdated
  const checkSeqRef = useRef(0)

  useEffect(() => {
    setRemoteOverride(undefined); setChecksOpen(false); setDeliveryOpen(false); setLocalMergeOpen(false); setNonGitChangesOpen(false)
    setChecking(false); setEmergencyConfirmOpen(false); setIntentOverride(undefined); setSwitchingIntent(false)
  }, [chat.chatId])

  useEffect(() => {
    setIntentOverride(undefined)
  }, [chat.taskIntent])

  const effectiveIntent: TaskIntent = intentOverride ?? chat.taskIntent ?? 'execute'
  const isInplaceWorkspace =
    (chat.workspace?.mode ?? (chat.worktree !== undefined ? 'worktree' : 'inplace')) === 'inplace'
  const promoteToExecute = async (): Promise<void> => {
    if (connection === null || !connectionOpen || !deviceOnline || switchingIntent) return
    setSwitchingIntent(true)
    try {
      const res = await connection.setTaskIntent(deviceId, {
        chatId: chat.chatId,
        taskIntent: 'execute',
        humanConfirmed: true,
        ...(isInplaceWorkspace ? { allowInplaceExecute: true } : {}),
      })
      setIntentOverride(res.taskIntent)
      onNotice?.(formatIntentSwitchToast(res.effectiveDeliveryMode))
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '切换任务意图失败')
    } finally {
      setSwitchingIntent(false)
    }
  }

  useEffect(() => {
    checkSeqRef.current += 1
    setMergeCheck(null)
  }, [chat.chatId, worktreePath, worktreeBranch, worktreeBaseBranch, worktreeCleanedAt])

  const remoteStatus =
    chat.remoteStatus !== undefined && remoteOverride !== undefined
      ? remoteOverride.syncedAt >= chat.remoteStatus.syncedAt
        ? remoteOverride
        : chat.remoteStatus
      : (chat.remoteStatus ?? remoteOverride)

  const check = useCallback(
    async (withRemoteRefresh: boolean): Promise<void> => {
      if (
        connection === null ||
        !connectionOpen ||
        !deviceOnline ||
        worktreePath === undefined ||
        worktreeBranch === undefined ||
        worktreeBaseBranch === undefined ||
        worktreeCleanedAt !== undefined
      ) {
        return
      }
      const seq = ++checkSeqRef.current
      if (withRemoteRefresh) setChecking(true)
      try {
        const tasks: Array<Promise<unknown>> = [
          connection
            .gitMergeCheck(deviceId, worktreePath, worktreeBranch, worktreeBaseBranch)
            .then(next => {
              if (checkSeqRef.current !== seq) return
              setMergeCheck(prev =>
                prev !== null &&
                prev.isAncestor === next.isAncestor &&
                prev.hasCommits === next.hasCommits &&
                prev.dirtyFiles === next.dirtyFiles &&
                prev.unpushedCommits === next.unpushedCommits &&
                prev.headSha === next.headSha
                  ? prev
                  : next,
              )
            }),
        ]
        if (withRemoteRefresh && connection.scm !== undefined) {
          tasks.push(
            connection.scm.taskRefreshRemote(deviceId, chat.chatId).then(res => {
              if (checkSeqRef.current !== seq) return
              setRemoteOverride(res.remoteStatus)
              onRemoteUpdatedRef.current?.(res.remoteStatus)
            }),
          )
        }
        await Promise.allSettled(tasks)
      } finally {
        if (withRemoteRefresh && checkSeqRef.current === seq) setChecking(false)
      }
    },
    [chat.chatId, connection, connectionOpen, deviceId, deviceOnline, worktreeBaseBranch, worktreeBranch, worktreeCleanedAt, worktreePath],
  )

  useEffect(() => {
    void check(false)
  }, [check, chat.lastSeq])

  if (worktree === undefined) {
    const ws = chat.workspace
    const isNonGitTask = chat.kind === 'task'
    if (!isNonGitTask && (subtaskRollup === undefined || subtaskRollup.total === 0)) return null
    const wsMode = ws?.mode === 'copy' ? 'copy' : 'inplace'
    const wsCleaned = ws?.cleanedAt !== undefined
    return (
      <div className="task-ctx-wrap">
        <div
          className="task-ctx-bar"
          role="region"
          aria-label={isNonGitTask ? '非 Git Task 上下文' : '跨项目 Subtask 上下文'}
          data-testid="task-context-bar-nongit"
        >
          <div className="task-ctx-meta">
            <span className="task-ctx-badge">
              {isNonGitTask ? (wsMode === 'copy' ? '副本隔离 Task' : '主目录 Task') : '主目录'}
            </span>
            <CopyTaskIdButton taskId={chat.chatId} />
            {isNonGitTask ? <TaskIntentBadge intent={effectiveIntent} /> : null}
            {isNonGitTask && wsMode === 'inplace' && !wsCleaned && ws?.inplaceBranchHealth !== undefined ? (
              <TaskInplaceBranchBadge health={ws.inplaceBranchHealth} />
            ) : null}
            {ws?.sharedInplace === true && !wsCleaned ? (
              <span className="task-ctx-badge warn" title="已跳过独占写锁，与主目录其他任务并行">
                共享并行
              </span>
            ) : null}
            {ws?.appliedCopyAt !== undefined && !wsCleaned ? (
              <span className="task-ctx-badge ok">已回写主目录</span>
            ) : null}
            {wsCleaned ? <span className="task-ctx-badge">{TASK_UI.archivedCleaned}</span> : null}
            {subtaskRollup !== undefined && subtaskRollup.total > 0 ? (
              <button
                type="button"
                className={`task-link-pill${subtaskRollup.attention > 0 ? ' warn' : ''}`}
                title="查看跨项目 Subtask 追踪面板"
                onClick={() => onOpenTaskPanel?.()}
              >
                <span>
                  {subtaskRollup.attention > 0
                    ? `子任务待处理 (${subtaskRollup.attention}/${subtaskRollup.total})`
                    : subtaskRollup.running > 0
                      ? `子任务 ${subtaskRollup.running}/${subtaskRollup.total} 运行中`
                      : `${subtaskRollup.total} 个子任务`}
                </span>
              </button>
            ) : null}
          </div>
          {isNonGitTask ? (
            <div className="task-ctx-acts">
              <TaskPlanDualTrackControls
                connection={connection} connectionOpen={connectionOpen} deviceOnline={deviceOnline} deviceId={deviceId}
                chat={chat} effectiveIntent={effectiveIntent} cleaned={wsCleaned} switchingIntent={switchingIntent}
                onFallbackPromoteInplace={() => void promoteToExecute()}
                {...(onOpenMission !== undefined ? { onOpenMission } : {})}
                {...(onProposeMission !== undefined ? { onProposeMission } : {})}
                {...(onWorkspacePromoted !== undefined ? { onWorkspacePromoted } : {})}
                {...(missionArchived === true ? { missionArchived: true } : {})}
                {...(onMissionDataChange !== undefined ? { onMissionDataChange } : {})}
                {...(onNotice !== undefined ? { onNotice } : {})}
              />
              {!wsCleaned ? (
                <button
                  type="button"
                  className="btn sm"
                  disabled={!connectionOpen || !deviceOnline}
                  data-testid="nongit-changes-btn"
                  onClick={() => setNonGitChangesOpen(open => !open)}
                >
                  {wsMode === 'copy' ? '变更与回写' : '查看变更 / 撤销'}
                </button>
              ) : null}
              <button
                type="button"
                className="btn sm"
                disabled={!connectionOpen || !deviceOnline}
                data-testid="task-archive-btn"
                onClick={() => onRequestArchive(chat)}
              >
                {wsCleaned ? '归档记录' : '完成归档'}
              </button>
            </div>
          ) : null}
        </div>
        {isNonGitTask ? (
          <TaskRecycleControls
            connection={connection} connectionOpen={connectionOpen} deviceOnline={deviceOnline} deviceId={deviceId}
            chat={chat} effectiveIntent={effectiveIntent} cleaned={wsCleaned} onRequestArchive={onRequestArchive}
            onPromoteToExecute={() => void promoteToExecute()} promotingToExecute={switchingIntent}
            {...(onNotice !== undefined ? { onNotice } : {})}
          />
        ) : null}
        {nonGitChangesOpen && isNonGitTask ? (
          <TaskNonGitChangesPopover
            connection={connection}
            deviceId={deviceId}
            chatId={chat.chatId}
            workspaceMode={wsMode}
            {...(chat.projectPath !== undefined ? { baseRootPath: chat.projectPath } : {})}
            {...(onOpenNonGitDiff !== undefined ? { onOpenFileDiff: onOpenNonGitDiff } : {})}
            onClose={() => setNonGitChangesOpen(false)}
            {...(onNotice !== undefined ? { onNotice } : {})}
          />
        ) : null}
      </div>
    )
  }

  const cleaned = worktree.cleanedAt !== undefined
  const isLocalGitOnly = chat.workspace?.vcsKind === 'git-local'
  const remoteMerged =
    !isLocalGitOnly &&
    (remoteStatus?.mergedIntoBase === true || remoteStatus?.pr?.state === 'merged')
  const localMerged =
    chat.workspace?.mergedLocallyAt !== undefined ||
    (mergeCheck !== null &&
      mergeCheck.isAncestor &&
      mergeCheck.hasCommits === true &&
      mergeCheck.dirtyFiles === 0)
  const merged = !cleaned && (remoteMerged || localMerged)

  const pr = isLocalGitOnly ? undefined : remoteStatus?.pr
  const ci = isLocalGitOnly ? undefined : remoteStatus?.ci
  const delivery = isLocalGitOnly ? undefined : remoteStatus?.delivery
  const showCiPill = ci !== undefined && (ci.state !== 'none' || ci.total > 0)
  const showDeliveryPill =
    !cleaned && pr !== undefined && pr.state === 'open' && !pr.draft
  const isDeliveryAutopilotActive =
    showDeliveryPill &&
    delivery !== undefined &&
    (delivery.phase === 'watching' ||
      delivery.phase === 'fixing_ci' ||
      delivery.phase === 'resolving_conflict' ||
      delivery.phase === 'merging')
  const isDeliveryPaused = showDeliveryPill && delivery?.phase === 'paused'
  const waitingAutoMergeCi = !cleaned && !isLocalGitOnly && isAutoMergeWaitingCi(remoteStatus)
  const hasPendingChanges =
    !cleaned &&
    !merged &&
    !isLocalGitOnly &&
    pr === undefined &&
    mergeCheck !== null &&
    (mergeCheck.dirtyFiles > 0 || mergeCheck.unpushedCommits > 0 || mergeCheck.hasCommits === true)
  const effectiveDeliveryMode =
    chat.deliveryMode ??
    deriveTaskDeliveryMode({
      taskIntent: effectiveIntent,
      workspaceMode: chat.workspace?.mode ?? 'worktree',
      vcsKind: chat.workspace?.vcsKind ?? 'git-remote',
    })
  const isDeliveryAllowed = effectiveIntent === 'execute' && effectiveDeliveryMode !== 'none'
  const canLocalMerge = !cleaned && !merged && isDeliveryAllowed && (isLocalGitOnly || pr === undefined)
  const hasReviewableChanges =
    !cleaned &&
    !merged &&
    (pr !== undefined ||
      (mergeCheck !== null &&
        (mergeCheck.dirtyFiles > 0 || mergeCheck.unpushedCommits > 0 || mergeCheck.hasCommits === true)))
  const deliverNowIsPrimary = hasPendingChanges && isDeliveryAllowed && onFixCi !== undefined

  const updateDelivery = async (
    body: TaskDeliveryUpdatePayload,
    toastMessage?: string,
  ): Promise<void> => {
    if (connection?.scm === undefined || !connectionOpen || !deviceOnline) return
    setUpdatingDelivery(true)
    try {
      const res = await connection.scm.taskDeliveryUpdate(deviceId, {
        chatId: chat.chatId,
        ...body,
      })
      if (res.remoteStatus !== undefined) {
        setRemoteOverride(res.remoteStatus)
        onRemoteUpdatedRef.current?.(res.remoteStatus)
      }
      onNotice?.(toastMessage ?? TASK_CI_UI.deliveryUpdatedToast)
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '更新交付托管失败')
    } finally {
      setUpdatingDelivery(false)
    }
  }

  return (
    <div className="task-ctx-wrap">
      <div className="task-ctx-bar" role="region" aria-label="Task Worktree 上下文">
        <div className="task-ctx-meta">
          <span className="task-ctx-branch" title={`${worktree.branch} → ${worktree.baseBranch}`}>
            <Icon name="branch" />
            <code>{worktree.branch}</code>
            <span className="task-ctx-arrow">→ {worktree.baseBranch}</span>
          </span>
          <CopyTaskIdButton taskId={chat.chatId} />
          <TaskIntentBadge intent={effectiveIntent} />
          {isLocalGitOnly ? (
            <span className="task-ctx-badge" data-testid="task-local-git-badge">
              纯本地 Git
            </span>
          ) : null}
          {cleaned ? (
            <span className="task-ctx-badge">{TASK_UI.archivedCleaned}</span>
          ) : mergeCheck !== null && mergeCheck.dirtyFiles > 0 ? (
            <span className="task-ctx-badge warn">
              {TASK_UI.dirtyFilesCount(mergeCheck.dirtyFiles)}
            </span>
          ) : null}
          {pr === undefined ? null : (
            <a
              className={`task-pr-pill ${pr.state}`}
              href={pr.url}
              target="_blank"
              rel="noreferrer"
              title={pr.title}
            >
              <Icon name="pr" />
              <span>{prPillText(pr)}</span>
            </a>
          )}
          {pr?.hasConflicts === true ? (
            <span className="task-ctx-badge err">{TASK_CI_UI.prConflictBadge}</span>
          ) : null}
          {!showCiPill || ci === undefined ? null : (
            <button
              type="button"
              className={`task-ci-pill ${ci.state}`}
              aria-expanded={checksOpen}
              onClick={() => {
                setDeliveryOpen(false)
                setChecksOpen(open => !open)
              }}
            >
              <span>{ciPillText(ci)}</span>
            </button>
          )}
          {showDeliveryPill ? (
            <button
              type="button"
              className={`task-delivery-pill ${delivery?.phase ?? 'off'}${waitingAutoMergeCi ? ' waiting-ci' : ''}`}
              aria-expanded={deliveryOpen}
              title={
                delivery?.pausedReason ??
                (waitingAutoMergeCi ? TASK_CI_UI.deliveryWaitingCiTitle : TASK_CI_UI.deliveryPopoverTitle)
              }
              onClick={() => {
                setChecksOpen(false)
                setDeliveryOpen(open => !open)
              }}
            >
              {waitingAutoMergeCi ? <Icon name="autoMergeCi" /> : null}
              <span>{delivery !== undefined ? deliveryPillText(delivery) : TASK_CI_UI.deliveryConfigureBtn}</span>
            </button>
          ) : null}
          {remoteStatus?.rateLimitedUntil !== undefined ? (
            <span className="task-ctx-badge warn" title={remoteStatus.error ?? TASK_CI_UI.rateLimited}>
              {TASK_CI_UI.rateLimited}
            </span>
          ) : null}
          {chat.orchestrator !== undefined && chat.orchestrator.deviceId !== deviceId ? (
            <span
              className="task-ctx-badge"
              title={`由远端总控节点 ${chat.orchestrator.hostname ?? chat.orchestrator.deviceId} 调度发起`}
            >
              ↑ 由 [{chat.orchestrator.hostname ?? chat.orchestrator.deviceId.slice(0, 8)}] 总控调度
            </span>
          ) : null}
          {isSubtaskSummary(chat) && chat.parentTask !== undefined ? (
            <button
              type="button"
              className="task-link-pill"
              title={`来源父任务：${chat.parentTask.parent.projectPath}`}
              onClick={() => (onOpenParentTask !== undefined ? onOpenParentTask() : onOpenTaskPanel?.())}
            >
              <span>↑ 来自 {basename(chat.parentTask.parent.projectPath)}</span>
            </button>
          ) : subtaskRollup !== undefined && subtaskRollup.total > 0 ? (
            <button
              type="button"
              className={`task-link-pill${subtaskRollup.attention > 0 ? ' warn' : ''}`}
              title="查看跨项目 Subtask 追踪面板"
              onClick={() => onOpenTaskPanel?.()}
            >
              <span>
                {subtaskRollup.attention > 0
                  ? `子任务待处理 (${subtaskRollup.attention}/${subtaskRollup.total})`
                  : subtaskRollup.running > 0
                    ? `子任务 ${subtaskRollup.running}/${subtaskRollup.total} 运行中`
                    : `${subtaskRollup.total} 个子任务`}
              </span>
            </button>
          ) : null}
        </div>

        <div className="task-ctx-acts">
          <TaskPlanDualTrackControls
            connection={connection} connectionOpen={connectionOpen} deviceOnline={deviceOnline} deviceId={deviceId}
            chat={chat} effectiveIntent={effectiveIntent} cleaned={cleaned} switchingIntent={switchingIntent}
            onFallbackPromoteInplace={() => void promoteToExecute()}
            {...(onOpenMission !== undefined ? { onOpenMission } : {})}
            {...(onProposeMission !== undefined ? { onProposeMission } : {})}
            {...(onWorkspacePromoted !== undefined ? { onWorkspacePromoted } : {})}
            {...(missionArchived === true ? { missionArchived: true } : {})}
            {...(onMissionDataChange !== undefined ? { onMissionDataChange } : {})}
            {...(onNotice !== undefined ? { onNotice } : {})}
          />
          {isDeliveryAutopilotActive ? (
            emergencyConfirmOpen ? (
              <span className="task-emergency-confirm" data-testid="task-emergency-stop-confirm-group">
                <button
                  type="button"
                  className="btn sm task-emergency-stop-btn on"
                  disabled={!connectionOpen || !deviceOnline || updatingDelivery}
                  data-testid="task-emergency-stop-confirm"
                  onClick={() => {
                    setEmergencyConfirmOpen(false)
                    void updateDelivery(
                      { action: 'pause', reason: TASK_CI_UI.deliveryEmergencyStopReason },
                      TASK_CI_UI.deliveryEmergencyStoppedToast,
                    )
                  }}
                >
                  <Icon name="stop" />
                  {TASK_CI_UI.deliveryEmergencyStopConfirm}
                </button>
                <button
                  type="button"
                  className="btn sm"
                  disabled={updatingDelivery}
                  data-testid="task-emergency-stop-cancel"
                  onClick={() => setEmergencyConfirmOpen(false)}
                >
                  {TASK_CI_UI.deliveryEmergencyStopCancel}
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn sm task-emergency-stop-btn"
                title={TASK_CI_UI.deliveryEmergencyStopTitle}
                disabled={!connectionOpen || !deviceOnline || updatingDelivery}
                data-testid="task-emergency-stop-btn"
                onClick={() => setEmergencyConfirmOpen(true)}
              >
                <Icon name="stop" />
                {TASK_CI_UI.deliveryEmergencyStopBtn}
              </button>
            )
          ) : isDeliveryPaused ? (
            <button
              type="button"
              className="btn sm pri"
              disabled={!connectionOpen || !deviceOnline || updatingDelivery}
              data-testid="task-delivery-resume-btn"
              onClick={() =>
                void updateDelivery({ action: 'resume' }, TASK_CI_UI.deliveryResumedToast)
              }
            >
              {TASK_CI_UI.deliveryResumeBtn}
            </button>
          ) : null}
          {hasReviewableChanges && onOpenTaskPanel !== undefined ? (
            <button
              type="button"
              className="btn sm"
              disabled={!connectionOpen || !deviceOnline}
              data-testid="task-review-open-diff"
              onClick={onOpenTaskPanel}
            >
              <Icon name="diff" />
              审阅变更
            </button>
          ) : null}
          {canLocalMerge ? (
            <button
              type="button"
              className={`btn sm${!deliverNowIsPrimary ? ' pri' : ''}`}
              disabled={!connectionOpen || !deviceOnline}
              data-testid="local-merge-open-btn"
              onClick={() => {
                setChecksOpen(false)
                setDeliveryOpen(false)
                setLocalMergeOpen(open => !open)
              }}
            >
              <Icon name="branch" />
              合并到 {worktree.baseBranch}
            </button>
          ) : null}
          {deliverNowIsPrimary ? (
            <button
              type="button"
              className="btn sm pri"
              disabled={!connectionOpen || !deviceOnline}
              data-testid="task-deliver-now-btn"
              onClick={() => onFixCi(TASK_CI_UI.deliverNowPrompt)}
            >
              <Icon name="pr" />
              {TASK_CI_UI.deliverNowBtn}
            </button>
          ) : null}
          {!cleaned ? (
            <button
              type="button"
              className="ib"
              title={TASK_UI.refreshMergeStatus}
              aria-label={TASK_UI.refreshMergeStatus}
              disabled={!connectionOpen || !deviceOnline || checking}
              onClick={() => void check(true)}
            >
              <Icon name="refresh" />
            </button>
          ) : null}
          <button
            type="button"
            className={`btn sm${merged ? ' ok' : ''}`}
            disabled={!connectionOpen || !deviceOnline}
            data-testid="task-archive-btn"
            onClick={() => onRequestArchive(chat)}
          >
            <Icon name={merged ? 'recycle' : 'archive'} />
            {merged ? TASK_UI.mergedAction : TASK_UI.archiveAction}
          </button>
        </div>
      </div>

      <TaskRecycleControls
        connection={connection} connectionOpen={connectionOpen} deviceOnline={deviceOnline} deviceId={deviceId}
        chat={chat} effectiveIntent={effectiveIntent} cleaned={cleaned} prClosedUnmerged={pr?.state === 'closed' && !merged}
        onRequestArchive={onRequestArchive} {...(onNotice !== undefined ? { onNotice } : {})}
      />

      {deliveryOpen && showDeliveryPill ? (
        <TaskDeliveryPopover
          delivery={delivery}
          updating={updatingDelivery}
          onUpdate={updateDelivery}
          onClose={() => setDeliveryOpen(false)}
        />
      ) : null}

      {localMergeOpen ? (
        <TaskLocalMergePopover
          connection={connection}
          deviceId={deviceId}
          chatId={chat.chatId}
          branch={worktree.branch}
          baseBranch={worktree.baseBranch}
          onClose={() => setLocalMergeOpen(false)}
          onMerged={() => {
            void check(false)
          }}
          {...(onNotice !== undefined ? { onNotice } : {})}
        />
      ) : null}
      {checksOpen && ci !== undefined ? (
        <TaskChecksPopover
          connection={connection}
          connectionOpen={connectionOpen}
          deviceOnline={deviceOnline}
          deviceId={deviceId}
          chatId={chat.chatId}
          branch={worktree.branch}
          {...(pr !== undefined ? { pr } : {})}
          checks={ci.checks}
          {...(ci.url !== undefined ? { summaryUrl: ci.url } : {})}
          onClose={() => setChecksOpen(false)}
          {...(onFixCi !== undefined ? { onFixCi } : {})}
          {...(onNotice !== undefined ? { onNotice } : {})}
        />
      ) : null}
    </div>
  )
}
