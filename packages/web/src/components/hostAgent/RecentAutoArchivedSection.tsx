import { isBotUiWorkspacePath, type HostAgentAutoArchivedTask, type TaskIntent } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import styles from './HostWorkspace.module.css'

const INTENT_SHORT_LABEL: Record<TaskIntent, string> = {
  execute: '开发',
  plan: '方案',
  explore: '调研',
  ops: '运维',
}

function formatArchivedAge(archivedAt: string): string {
  const ts = Date.parse(archivedAt)
  if (!Number.isFinite(ts)) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin} 分钟前`
  const diffHour = Math.floor(diffMin / 60)
  return `${diffHour} 小时前`
}

export interface RecentAutoArchivedSectionProps {
  items: readonly HostAgentAutoArchivedTask[]
  disabled?: boolean
  reopeningChatId?: string | null
  onInspect: (item: HostAgentAutoArchivedTask) => void
  onReopen?: (item: HostAgentAutoArchivedTask) => void | Promise<void>
}

export function canReopenAutoArchivedItem(item: HostAgentAutoArchivedTask): boolean {
  return item.taskIntent !== 'execute' || isBotUiWorkspacePath(item.projectPath)
}

/**
 * 右侧子任务面板底部的「最近自动回收」默认折叠轻量区块：
 * - 展示最近 24h 内最多 5 条 0-Token 自动安全回收任务；
 * - 点击条目只读打开历史任务详情弹窗；
 * - 独立于活跃任务列表，严禁计入左侧 Bot 卡片托管计数与活跃红点。
 */
export function RecentAutoArchivedSection({
  items,
  disabled = false,
  reopeningChatId = null,
  onInspect,
  onReopen,
}: RecentAutoArchivedSectionProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  if (items.length === 0) return null
  const visible = items.slice(0, 5)

  return (
    <div className={styles.card} data-testid="recent-auto-archived-section">
      <button
        type="button"
        className={styles.cardHead}
        aria-expanded={expanded}
        data-testid="recent-auto-archived-toggle"
        onClick={() => setExpanded(v => !v)}
        style={{
          width: '100%',
          background: 'transparent',
          border: 'none',
          cursor: 'pointer',
          textAlign: 'left',
          color: 'inherit',
        }}
      >
        <span>最近自动回收（{visible.length}）</span>
        <span className={styles.cardHint}>{expanded ? '收起 ▴' : '展开回溯 ▾'}</span>
      </button>

      {expanded ? (
        <div data-testid="recent-auto-archived-list">
          {visible.map(item => (
            <div
              key={item.chatId}
              role="button"
              tabIndex={0}
              className={`${styles.taskRow} ${styles.taskRowInteractive}`}
              data-testid={`recent-auto-archived-item-${item.chatId}`}
              onClick={() => onInspect(item)}
              onKeyDown={event => {
                if (event.target !== event.currentTarget) return
                if (event.key === 'Enter' || event.key === ' ') {
                  event.preventDefault()
                  onInspect(item)
                }
              }}
            >
              <div className={styles.rowTop}>
                <span className={styles.rowTitle} title={item.title}>
                  {item.title}
                </span>
                <span className={styles.pill}>{formatArchivedAge(item.archivedAt) || '已回收'}</span>
              </div>
              <div className={styles.rowMeta}>
                {item.deviceHostname !== undefined || item.deviceId !== undefined ? (
                  <span
                    className={styles.remoteDevicePill}
                    data-testid={`recent-auto-archived-remote-${item.chatId}`}
                    title={`远端节点：${item.deviceHostname ?? item.deviceId ?? ''}`}
                  >
                    [{item.deviceHostname ?? item.deviceId}]
                  </span>
                ) : null}
                <span className={styles.pill} title={isBotUiWorkspacePath(item.projectPath) ? 'Bot 自定义 UI 工作区' : item.projectPath}>
                  {isBotUiWorkspacePath(item.projectPath) ? 'Bot UI' : basename(item.projectPath)}
                </span>
                {item.taskIntent !== undefined ? (
                  <span className={styles.pill}>{INTENT_SHORT_LABEL[item.taskIntent]}</span>
                ) : null}
                <CopyTaskIdButton taskId={item.chatId} />
                <span style={{ opacity: 0.78 }} title={item.summary}>
                  只读查看详情 ↗
                </span>
                {onReopen !== undefined && canReopenAutoArchivedItem(item) ? (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
                    style={{ marginLeft: 'auto' }}
                    disabled={disabled || reopeningChatId === item.chatId}
                    data-testid={`recent-auto-archived-reopen-${item.chatId}`}
                    onClick={event => {
                      event.stopPropagation()
                      void onReopen(item)
                    }}
                  >
                    {reopeningChatId === item.chatId ? '恢复中…' : '恢复继续'}
                  </button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
    </div>
  )
}
