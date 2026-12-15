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
  onNotice?: (message: string) => void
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
  onNotice,
}: TaskRecycleControlsProps): ReactNode {
  const [policyOverride, setPolicyOverride] = useState<TaskRecyclePolicy | undefined>(undefined)
  const [updatingPolicy, setUpdatingPolicy] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    setPolicyOverride(undefined)
    setUpdatingPolicy(false)
  }, [chat.chatId])

  useEffect(() => {
    setPolicyOverride(undefined)
  }, [chat.recyclePolicy])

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

  const showLockedBadge =
    !cleaned && chat.archived !== true && isManualLocked && AUTO_RECYCLE_INTENTS.has(effectiveIntent)
  const showStalledBadge =
    !cleaned && chat.archived !== true && !isManualLocked && chat.recycleStalled === true
  const showPrClosedBadge = !cleaned && chat.archived !== true && prClosedUnmerged

  if (remainingMinutes === null && !showLockedBadge && !showStalledBadge && !showPrClosedBadge) {
    return null
  }

  return (
    <div
      className="task-ctx-bar"
      role="status"
      aria-live="polite"
      data-testid="task-recycle-banner"
      style={{
        borderTop: '1px solid var(--line)',
        paddingTop: 6,
        paddingBottom: 6,
        gap: 8,
      }}
    >
      <div className="task-ctx-meta" style={{ gap: 6 }}>
        {remainingMinutes !== null ? (
          <span className="task-ctx-badge" data-testid="task-auto-recycle-countdown">
            已完成 · 将在 {remainingMinutes} 分钟后自动归档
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
        {remainingMinutes !== null ? (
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
