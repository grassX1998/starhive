import type { HostAgentTaskDigest } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import styles from './HostWorkspace.module.css'

export interface HostBatchPauseBarProps {
  activeDeliveryTasks: readonly HostAgentTaskDigest[]
  scopeKey: string | null
  disabled: boolean
  onBatchPauseDelivery: (tasks: readonly HostAgentTaskDigest[]) => void | Promise<void>
}

export function HostBatchPauseBar({
  activeDeliveryTasks,
  scopeKey,
  disabled,
  onBatchPauseDelivery,
}: HostBatchPauseBarProps): ReactNode {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const [pausing, setPausing] = useState(false)

  useEffect(() => {
    if (activeDeliveryTasks.length === 0) setConfirmOpen(false)
  }, [activeDeliveryTasks.length, scopeKey])

  if (activeDeliveryTasks.length === 0) return null

  return (
    <div className={styles.batchBar} data-testid="host-batch-pause-bar">
      {confirmOpen ? (
        <>
          <span className={styles.batchLabel}>
            确认暂停 {activeDeliveryTasks.length} 个托管任务？
          </span>
          <span className={styles.batchActs}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
              disabled={disabled || pausing}
              data-testid="host-batch-pause-confirm"
              onClick={() => {
                setPausing(true)
                void Promise.resolve(onBatchPauseDelivery(activeDeliveryTasks)).finally(() => {
                  setPausing(false)
                  setConfirmOpen(false)
                })
              }}
            >
              {pausing ? '暂停中…' : '确认暂停'}
            </button>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
              disabled={pausing}
              data-testid="host-batch-pause-cancel"
              onClick={() => setConfirmOpen(false)}
            >
              取消
            </button>
          </span>
        </>
      ) : (
        <>
          <span className={styles.batchLabel}>自动托管中（{activeDeliveryTasks.length}）</span>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
            disabled={disabled || pausing}
            data-testid="host-batch-pause-delivery"
            onClick={() => setConfirmOpen(true)}
          >
            批量暂停托管
          </button>
        </>
      )}
    </div>
  )
}
