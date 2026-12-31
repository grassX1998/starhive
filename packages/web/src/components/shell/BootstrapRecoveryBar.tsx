import { useEffect, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import {
  OPTIMISTIC_RECOVERY_BANNER_DELAY_MS,
  type BootstrapRetryState,
} from '../../hooks/connectionHelpers'
import { MobileConnectRecovery } from '../../mobile/MobileConnectRecovery'
import { Button, StatusDot } from '../../ui'

export interface BootstrapRecoveryBarProps {
  api: ApiClient
  bootstrapRetry: BootstrapRetryState | undefined
  onRetryNow: () => void
  onPaired: () => void
  onToast: (message: string) => void
  /** 连续失败超过该时长后展示非阻塞顶部恢复条（默认 8000ms）。 */
  delayMs?: number
}

/**
 * 托管壳（Android / Desktop）冷启动 SWR 乐观放行后的非阻塞顶部恢复条：
 * - 后台 bootstrap 持续失败超过 8 秒才出现，避免正常冷启动或瞬断时干扰；
 * - 不阻断离线缓存工作台浏览，同时提供「重试」与「诊断」入口（可展开完整网络探测与重新配对）。
 */
export function BootstrapRecoveryBar(props: BootstrapRecoveryBarProps): ReactNode {
  const {
    api,
    bootstrapRetry,
    onRetryNow,
    onPaired,
    onToast,
    delayMs = OPTIMISTIC_RECOVERY_BANNER_DELAY_MS,
  } = props

  const active =
    bootstrapRetry?.optimisticAuthed === true &&
    bootstrapRetry.attempt > 0 &&
    typeof bootstrapRetry.firstFailedAt === 'number'
  const firstFailedAt = bootstrapRetry?.firstFailedAt ?? null
  const [visible, setVisible] = useState(false)
  const [diagOpen, setDiagOpen] = useState(false)

  useEffect(() => {
    if (!active || firstFailedAt === null) {
      setVisible(false)
      setDiagOpen(false)
      return
    }
    const remaining = Math.max(0, firstFailedAt + delayMs - Date.now())
    if (remaining === 0) {
      setVisible(true)
      return
    }
    const timer = setTimeout(() => {
      setVisible(true)
    }, remaining)
    return () => clearTimeout(timer)
  }, [active, firstFailedAt, delayMs])

  if (!active || !visible || bootstrapRetry === undefined) return null

  return (
    <>
      <div
        className="m-bootstrap-recovery-bar"
        data-testid="bootstrap-recovery-bar"
        role="status"
        style={{
          display: 'flex',
          alignItems: 'center',
          gap: 8,
          padding: '6px 12px',
          background: 'rgba(245, 158, 11, 0.14)',
          borderBottom: '1px solid rgba(245, 158, 11, 0.35)',
          fontSize: 12,
          flexShrink: 0,
        }}
      >
        <StatusDot tone="warn" />
        <span style={{ flex: 1, minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
          {bootstrapRetry.retrying
            ? '正在重新连接工作区…'
            : `离线缓存模式 · 重连中（第 ${bootstrapRetry.attempt} 次）`}
        </span>
        <Button
          size="sm"
          data-testid="bootstrap-recovery-diag-btn"
          onClick={() => setDiagOpen(true)}
        >
          诊断
        </Button>
        <Button
          size="sm"
          variant="primary"
          loading={bootstrapRetry.retrying}
          data-testid="bootstrap-recovery-retry-btn"
          onClick={onRetryNow}
        >
          重试
        </Button>
      </div>

      {diagOpen ? (
        <div
          data-testid="bootstrap-recovery-diag-overlay"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 1200,
            background: 'var(--bg, #0f1115)',
            display: 'flex',
            flexDirection: 'column',
            overflow: 'auto',
            paddingTop: 'var(--safe-area-top, env(safe-area-inset-top, 0px))',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', padding: '10px 14px 0' }}>
            <Button
              size="sm"
              data-testid="bootstrap-recovery-diag-close-btn"
              onClick={() => setDiagOpen(false)}
            >
              ← 返回离线工作台
            </Button>
          </div>
          <MobileConnectRecovery
            api={api}
            bootstrapRetry={bootstrapRetry}
            onRetryNow={onRetryNow}
            onPaired={() => {
              setDiagOpen(false)
              onPaired()
            }}
            onToast={onToast}
          />
        </div>
      ) : null}
    </>
  )
}
