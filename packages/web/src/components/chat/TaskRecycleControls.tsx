import type { ChatSummary, TaskIntent, TaskRecyclePolicy } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'

const AUTO_RECYCLE_INTENTS: ReadonlySet<TaskIntent> = new Set(['ops', 'explore', 'plan'])

export interface TaskRecycleControlsProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chat: ChatSummary
  effectiveIntent: TaskIntent
  cleaned: boolean
  prClosedUnmerged?: boolean
  onRequestArchive: (chat: ChatSummary) => void
  onPromoteToExecute?: () => void
  promotingToExecute?: boolean
  onReopened?: (chatId: string) => void
  onNotice?: (message: string) => void
}

/** 判定已归档/已关闭的 Task 是否支持通过 `task.reopen` 一键恢复续聊（仅 inplace / none 且非已合并 PR）。 */
export function canReopenTaskSummary(chat: ChatSummary): boolean {
  if (chat.kind !== 'task') return false
  if (chat.archived !== true && chat.closedAt === undefined) return false
  if (chat.worktree !== undefined) return false
  const wsMode = chat.workspace?.mode
  if (wsMode === 'worktree' || wsMode === 'copy') return false
  if (chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged') {
    return false
  }
  return true
}

function computeRemainingMinutes(autoRecycleAt: string | undefined, nowMs: number): number | null {
  if (autoRecycleAt === undefined) return null
  const targetMs = Date.parse(autoRecycleAt)
  if (!Number.isFinite(targetMs)) return null
  const diffMs = targetMs - nowMs
  if (diffMs <= 0) return null
  return Math.max(1, Math.ceil(diffMs / 60_000))
}

/**
 * 任务顶栏自动归档倒计时、锁定防回收（「保持活跃」）以及滞留/PR关闭提示条。
 */
export function TaskRecycleControls({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chat,
  effectiveIntent,
  cleaned,
  prClosedUnmerged = false,
  onRequestArchive,
  onPromoteToExecute,
  promotingToExecute = false,
  onReopened,
  onNotice,
}: TaskRecycleControlsProps): ReactNode {
  const [policyOverride, setPolicyOverride] = useState<TaskRecyclePolicy | undefined>(undefined)
  const [updatingPolicy, setUpdatingPolicy] = useState(false)
  const [reopening, setReopening] = useState(false)
  const [reopenedLocal, setReopenedLocal] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    setPolicyOverride(undefined)
    setUpdatingPolicy(false)
    setReopening(false)
    setReopenedLocal(false)
  }, [chat.chatId])

  useEffect(() => {
    setPolicyOverride(undefined)
  }, [chat.recyclePolicy])

  useEffect(() => {
    if (chat.archived !== true && chat.closedAt === undefined) {
      setReopenedLocal(false)
    }
  }, [chat.archived, chat.closedAt])

  const effectivePolicy = policyOverride ?? chat.recyclePolicy
  const isManualLocked = effectivePolicy === 'manual'
  const isIdleReady =
    chat.turnState === 'idle' &&
    chat.pendingApprovals === 0 &&
    (chat.runningSubagents ?? 0) === 0 &&
    (chat.runningBgTasks ?? 0) === 0
  const supportsCountdown =
    !cleaned &&
    chat.archived !== true &&
    !isManualLocked &&
    isIdleReady &&
    !prClosedUnmerged &&
    (AUTO_RECYCLE_INTENTS.has(effectiveIntent) || chat.autoRecycleAt !== undefined)

  const remainingMinutes = supportsCountdown
    ? computeRemainingMinutes(chat.autoRecycleAt, nowMs)
    : null

  useEffect(() => {
    if (!supportsCountdown || chat.autoRecycleAt === undefined) return
    setNowMs(Date.now())
    const timer = window.setInterval(() => {
      setNowMs(Date.now())
    }, 15_000)
    return () => window.clearInterval(timer)
  }, [chat.autoRecycleAt, supportsCountdown])

  const handleKeepActive = async (): Promise<void> => {
    if (connection === null || !connectionOpen || !deviceOnline || updatingPolicy) return
    setUpdatingPolicy(true)
    try {
      const res = await connection.setTaskRecyclePolicy(deviceId, {
        chatId: chat.chatId,
        recyclePolicy: 'manual',
      })
      setPolicyOverride(res.recyclePolicy)
      onNotice?.('已锁定防回收，任务将保持活跃直到手动归档')
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '取消自动归档失败')
    } finally {
      setUpdatingPolicy(false)
    }
  }

  const handleReopen = async (): Promise<void> => {
    if (connection === null || !connectionOpen || !deviceOnline || reopening) return
    setReopening(true)
    try {
      const res = await connection.reopenTask(deviceId, { chatId: chat.chatId })
      setReopenedLocal(true)
      setPolicyOverride(res.recyclePolicy)
      onNotice?.(res.alreadyActive ? '任务当前已处于活跃态' : '已恢复任务为活跃态，可继续对话')
      onReopened?.(chat.chatId)
    } catch (error) {
      onNotice?.(error instanceof Error ? error.message : '恢复归档任务失败')
    } finally {
      setReopening(false)
    }
  }

  const showReopenBanner = !reopenedLocal && canReopenTaskSummary(chat)
  const isReviewIntent = effectiveIntent === 'explore' || effectiveIntent === 'plan'
  const showAwaitingReviewBanner =
    !showReopenBanner &&
    !cleaned &&
    chat.archived !== true &&
    isManualLocked &&
    policyOverride === undefined &&
    isReviewIntent &&
    isIdleReady
  const showLockedBadge =
    !showReopenBanner &&
    !showAwaitingReviewBanner &&
    !cleaned &&
    chat.archived !== true &&
    isManualLocked &&
    AUTO_RECYCLE_INTENTS.has(effectiveIntent) &&
    (policyOverride === 'manual' || !isReviewIntent)
  const showStalledBadge =
    !showReopenBanner && !cleaned && chat.archived !== true && !isManualLocked && chat.recycleStalled === true
  const showPrClosedBadge = !showReopenBanner && !cleaned && chat.archived !== true && prClosedUnmerged

  if (
    !showReopenBanner &&
    remainingMinutes === null &&
    !showAwaitingReviewBanner &&
    !showLockedBadge &&
    !showStalledBadge &&
    !showPrClosedBadge
  ) {
    return null
  }

  return (
    <div
      className="task-ctx-bar"
      role="status"
      aria-live="polite"
      data-testid={showReopenBanner ? 'task-reopen-banner' : 'task-recycle-banner'}
      style={{
        borderTop: '1px solid var(--line)',
        paddingTop: 6,
        paddingBottom: 6,
        gap: 8,
      }}
    >
      <div className="task-ctx-meta" style={{ gap: 6 }}>
        {showReopenBanner ? (
          <span className="task-ctx-badge" data-testid="task-reopen-badge">
            任务已归档 · 保留完整上下文与计划文档
          </span>
        ) : null}
        {remainingMinutes !== null ? (
          <span className="task-ctx-badge" data-testid="task-auto-recycle-countdown">
            已完成 · 将在 {remainingMinutes} 分钟后自动归档
          </span>
        ) : null}
        {showAwaitingReviewBanner ? (
          <span className="task-ctx-badge" data-testid="task-awaiting-review-badge">
            {effectiveIntent === 'plan' ? '方案已完成 · 待拍板' : '调研已完成 · 待确认'}
          </span>
        ) : null}
        {showLockedBadge ? (
          <span className="task-ctx-badge" data-testid="task-recycle-locked-badge">
            已锁定防回收 · 保持活跃
          </span>
        ) : null}
        {showStalledBadge ? (
          <span className="task-ctx-badge warn" data-testid="task-recycle-stalled-badge">
            已滞留 &gt;24h · 需手动处理/归档
          </span>
        ) : null}
        {showPrClosedBadge ? (
          <span className="task-ctx-badge warn" data-testid="task-pr-closed-badge">
            PR已关闭 · 待确认回收
          </span>
        ) : null}
      </div>

      <div className="task-ctx-acts" style={{ gap: 6 }}>
        {showReopenBanner ? (
          <button
            type="button"
            className="btn sm pri"
            disabled={!connectionOpen || !deviceOnline || reopening}
            data-testid="task-reopen-btn"
            onClick={() => void handleReopen()}
          >
            {reopening ? '恢复中…' : '恢复继续对话'}
          </button>
        ) : remainingMinutes !== null ? (
          <>
            <button
              type="button"
              className="btn sm"
              disabled={!connectionOpen || !deviceOnline || updatingPolicy}
              data-testid="task-keep-active-btn"
              onClick={() => void handleKeepActive()}
            >
              {updatingPolicy ? '锁定中…' : '保持活跃'}
            </button>
            <button
              type="button"
              className="btn sm pri"
              disabled={!connectionOpen || !deviceOnline}
              data-testid="task-recycle-now-btn"
              onClick={() => onRequestArchive(chat)}
            >
              立即归档
            </button>
          </>
        ) : showAwaitingReviewBanner ? (
          <>
            {onPromoteToExecute !== undefined ? (
              <button
                type="button"
                className="btn sm pri"
                disabled={!connectionOpen || !deviceOnline || promotingToExecute}
                data-testid="task-review-promote-btn"
                onClick={onPromoteToExecute}
              >
                {promotingToExecute ? '切换中…' : '转为执行'}
              </button>
            ) : null}
            <button
              type="button"
              className="btn sm"
              disabled={!connectionOpen || !deviceOnline}
              data-testid="task-review-archive-btn"
              onClick={() => onRequestArchive(chat)}
            >
              归档
            </button>
          </>
        ) : showStalledBadge || showPrClosedBadge ? (
          <button
            type="button"
            className="btn sm pri"
            disabled={!connectionOpen || !deviceOnline}
            data-testid="task-recycle-stalled-archive-btn"
            onClick={() => onRequestArchive(chat)}
          >
            立即归档
          </button>
        ) : null}
      </div>
    </div>
  )
}
