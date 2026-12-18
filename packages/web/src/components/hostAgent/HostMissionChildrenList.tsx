import type { HostAgentTaskConfirmation, HostAgentTaskDigest } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { basename } from '../../copy'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { formatStallBadgeLabel, formatStallTooltip } from '../chat/stallFormat'
import styles from './HostWorkspace.module.css'
import {
  isTaskRunningStalled,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  taskPrimaryStatus,
  type HostTaskPrimaryStatus,
  type SecondaryCiTone,
} from './taskDigestStatus'

export interface HostMissionChildrenListProps {
  missionChatId: string
  childrenTasks: readonly HostAgentTaskDigest[]
  activeCanvasId: string
  confirmationByChat: ReadonlyMap<string, HostAgentTaskConfirmation>
  decisionKeyByChat: ReadonlyMap<string, string>
  onPreviewTask: (chatId: string) => void
  onFocusDecision: (decisionKey: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
}

function childPrimaryClass(t: HostAgentTaskDigest, status: HostTaskPrimaryStatus): string {
  switch (status) {
    case 'blocked':
      return t.blockedKind === 'approval'
        ? `${styles.pill} ${styles.pillErr}`
        : `${styles.pill} ${styles.pillWarn}`
    case 'running':
      return `${styles.pill} ${styles.pillRun}`
    case 'subrunning':
      return `${styles.pill} ${styles.pillSubRun}`
    case 'auto_merging':
      return `${styles.pill} ${styles.pillAutoMerge}`
    case 'unconfirmed':
      return `${styles.pill} ${styles.pillWarn}`
    case 'merged':
      return `${styles.pill} ${styles.pillOk}`
    default:
      return styles.pill ?? ''
  }
}

function childCiClass(tone: SecondaryCiTone): string {
  switch (tone) {
    case 'err':
      return `${styles.pill} ${styles.pillErr}`
    case 'run':
      return `${styles.pill} ${styles.pillRun}`
    case 'ok':
      return `${styles.pill} ${styles.pillOk}`
    default:
      return styles.pill ?? ''
  }
}

/** Mission 卡片内联展开的阶段子任务列表（复用统一状态徽章与点击预览/拍板动作）。 */
export function HostMissionChildrenList(props: HostMissionChildrenListProps): ReactNode {
  const { missionChatId, childrenTasks, activeCanvasId, confirmationByChat, decisionKeyByChat } =
    props
  if (childrenTasks.length === 0) return null
  return (
    <div
      data-testid={`host-mission-children-${missionChatId}`}
      style={{
        margin: '0 0 6px 14px',
        paddingLeft: 10,
        borderLeft: '2px solid var(--border-subtle, rgba(127,127,127,0.22))',
        display: 'flex',
        flexDirection: 'column',
        gap: 4,
      }}
    >
      {childrenTasks.map(child => {
        const conf = confirmationByChat.get(child.chatId)
        const hasPendingConf = conf?.state === 'pending'
        const status = taskPrimaryStatus(child, hasPendingConf)
        const primaryLabel = primaryBadgeLabel(child, status, conf)
        const ciBadge = secondaryCiBadgeOf(child)
        const decKey = decisionKeyByChat.get(child.chatId)
        const selected = activeCanvasId === `task:${child.chatId}`
        return (
          <div
            key={child.chatId}
            role="button"
            tabIndex={0}
            aria-pressed={selected}
            data-testid={`host-control-mission-child-${child.chatId}`}
            className={`${styles.taskRow} ${styles.taskRowInteractive} ${
              status === 'blocked' || hasPendingConf ? styles.taskRowUrgent : ''
            } ${selected ? styles.taskRowSel : ''}`}
            style={{ padding: '6px 8px' }}
            onClick={() => props.onPreviewTask(child.chatId)}
            onKeyDown={event => {
              if (event.target !== event.currentTarget) return
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault()
                props.onPreviewTask(child.chatId)
              }
            }}
          >
            <div className={styles.rowTop}>
              <span className={styles.rowTitle} title={child.title}>
                {child.orchestrator?.milestoneId ? `[${child.orchestrator.milestoneId}] ` : ''}
                {child.title}
              </span>
              <span className={childPrimaryClass(child, status)}>{primaryLabel}</span>
            </div>
            <div className={styles.rowMeta}>
              <span className={styles.pill}>{basename(child.projectPath)}</span>
              <CopyTaskIdButton taskId={child.chatId} />
              {child.branch ? (
                <span className={styles.branchTag} title={child.branch}>
                  {child.branch}
                </span>
              ) : null}
              {child.prNumber !== undefined ? <span>#{child.prNumber}</span> : null}
              {ciBadge !== null ? (
                <span className={childCiClass(ciBadge.tone)}>{ciBadge.label}</span>
              ) : null}
              {isTaskRunningStalled(child) ? (
                <span
                  data-testid={`host-control-task-running-stalled-${child.chatId}`}
                  className={`${styles.pill} ${child.stallLevel === 'critical' ? styles.pillErr : styles.pillWarn}`}
                  title={formatStallTooltip(child)}
                >
                  {formatStallBadgeLabel(child)}
                </span>
              ) : null}
              <span style={{ marginLeft: 'auto', display: 'inline-flex', gap: 4 }}>
                {decKey !== undefined ? (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
                    onClick={event => {
                      event.stopPropagation()
                      props.onFocusDecision(decKey)
                    }}
                  >
                    去拍板
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                  onClick={event => {
                    event.stopPropagation()
                    if (child.deviceId !== undefined) {
                      props.onEnterTask(child.chatId, child.projectPath, child.deviceId)
                    } else {
                      props.onEnterTask(child.chatId, child.projectPath)
                    }
                  }}
                >
                  进会话 ↗
                </button>
              </span>
            </div>
          </div>
        )
      })}
    </div>
  )
}
