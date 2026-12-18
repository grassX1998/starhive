import type { ChatSummary } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { computeSilentMinutes, isStallBannerVisible } from './stallFormat'

export interface ChatStallControl {
  summary: Pick<
    ChatSummary,
    | 'turnState'
    | 'stallLevel'
    | 'runningSince'
    | 'lastActivityAt'
    | 'stalledSince'
    | 'activeToolSummary'
    | 'stallMutedTurnId'
  >
  locallyMuted?: boolean
  muting?: boolean
  restarting?: boolean
  onMute: () => void
  onStop: () => void
  onRestartEngine: () => void
}

export interface StallAlertBannerProps {
  control: ChatStallControl
  offline: boolean
}

/** 对话头部「疑似卡死」非阻塞提示横幅：展示静默时长、挂起工具与静音/停止/重启引擎快捷操作。 */
export function StallAlertBanner({ control, offline }: StallAlertBannerProps): ReactNode {
  const { summary, locallyMuted, muting = false, restarting = false, onMute, onStop, onRestartEngine } = control
  const visible = locallyMuted !== true && isStallBannerVisible(summary)
  const [confirmRestart, setConfirmRestart] = useState(false)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    if (!visible) {
      setConfirmRestart(false)
      return
    }
    setNowMs(Date.now())
    const timer = setInterval(() => setNowMs(Date.now()), 30_000)
    return () => clearInterval(timer)
  }, [visible, summary.lastActivityAt, summary.runningSince, summary.stalledSince])

  if (!visible) return null

  const mins = computeSilentMinutes(summary, nowMs)
  const tool = summary.activeToolSummary?.trim()
  const detailText = tool !== undefined && tool.length > 0 ? `等待工具：${tool}` : '等待模型响应'
  const headText = mins === undefined ? '疑似卡死' : `疑似卡死 · 已静默 ${mins} 分钟`
  const isCritical = summary.stallLevel === 'critical'
  const busy = muting || restarting

  return (
    <div
      className={isCritical ? 'cbreak warn stall-banner critical' : 'cbreak warn stall-banner'}
      role="status"
      data-testid="chat-stall-banner"
      data-stall-level={summary.stallLevel}
    >
      <Icon name="clock" className="stall-banner-icon" />
      <div className="stall-banner-body">
        <span className="stall-banner-text">
          <strong>{headText}</strong>
          <span className="stall-banner-sep" aria-hidden="true">·</span>
          <span className="stall-banner-detail" title={detailText}>
            {detailText}
          </span>
        </span>
        {confirmRestart ? (
          <div className="stall-banner-actions" data-testid="stall-restart-confirm">
            <span className="stall-confirm-hint">确认安全中断并重启引擎以续跑？</span>
            <button
              type="button"
              className="btn sm danger"
              data-testid="stall-action-restart-confirm"
              disabled={offline || busy}
              onClick={() => {
                setConfirmRestart(false)
                onRestartEngine()
              }}
            >
              <Icon name="refresh" />
              {restarting ? '重启中…' : '确认重启'}
            </button>
            <button
              type="button"
              className="btn sm ghost"
              data-testid="stall-action-restart-cancel"
              disabled={restarting}
              onClick={() => setConfirmRestart(false)}
            >
              取消
            </button>
          </div>
        ) : (
          <div className="stall-banner-actions">
            <button
              type="button"
              className="btn sm ghost"
              data-testid="stall-action-mute"
              disabled={offline || busy}
              onClick={onMute}
            >
              {muting ? '静音中…' : '继续等待（静音本轮）'}
            </button>
            <button
              type="button"
              className="btn sm"
              data-testid="stall-action-stop"
              disabled={offline || busy}
              onClick={onStop}
            >
              <Icon name="stop" />
              停止任务
            </button>
            <button
              type="button"
              className="btn sm"
              data-testid="stall-action-restart"
              disabled={offline || busy}
              onClick={() => setConfirmRestart(true)}
            >
              <Icon name="refresh" />
              {restarting ? '重启中…' : '重启引擎续跑'}
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
