import type {
  DeviceSummary,
  HostAgentTaskDigest,
  TaskConfirmationState,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import styles from './HostAgentView.module.css'

export interface ActiveTasksStripProps {
  currentDeviceId: string
  tasks: readonly HostAgentTaskDigest[]
  deviceById: ReadonlyMap<string, DeviceSummary>
  canRemoteWrite: boolean
  disabled: boolean
  onPreviewTask: (task: HostAgentTaskDigest) => void
  onOpenTask: (task: HostAgentTaskDigest) => void
  onQuoteTask: (task: HostAgentTaskDigest) => void
  onStopTask: (task: HostAgentTaskDigest) => Promise<void>
}

function basenameOf(path: string): string {
  const cleaned = path.replace(/[\\/]+$/, '')
  const idx = Math.max(cleaned.lastIndexOf('/'), cleaned.lastIndexOf('\\'))
  return idx >= 0 ? cleaned.slice(idx + 1) || cleaned : cleaned
}

function confirmationLabel(state: TaskConfirmationState | undefined): string | null {
  switch (state) {
    case 'awaiting_user_review':
      return '待验收'
    case 'user_confirmed':
      return '已确认'
    case 'auto_delivery_paused':
      return '交付暂停'
    default:
      return null
  }
}

export function ActiveTasksStrip(props: ActiveTasksStripProps): ReactNode {
  const [filter, setFilter] = useState<'all' | 'local' | 'remote'>('all')
  const [expanded, setExpanded] = useState<boolean | null>(null)
  const [stoppingId, setStoppingId] = useState<string | null>(null)

  const counts = useMemo(() => {
    let local = 0
    let remote = 0
    let blocked = 0
    for (const t of props.tasks) {
      const isRemote =
        t.isRemote === true || (t.deviceId !== undefined && t.deviceId !== props.currentDeviceId)
      if (isRemote) remote += 1
      else local += 1
      if (t.blockedKind !== undefined) blocked += 1
    }
    return { local, remote, blocked }
  }, [props.tasks, props.currentDeviceId])

  if (props.tasks.length === 0) return null

  const isExpanded = expanded ?? (counts.remote > 0 || counts.blocked > 0)
  const visibleTasks = props.tasks.filter(t => {
    const isRemote =
      t.isRemote === true || (t.deviceId !== undefined && t.deviceId !== props.currentDeviceId)
    if (filter === 'local') return !isRemote
    if (filter === 'remote') return isRemote
    return true
  })

  return (
    <div className={styles.tasksStrip} data-testid="host-agent-active-tasks">
      <div className={styles.tasksStripBar}>
        <button
          type="button"
          className={styles.tasksToggle}
          onClick={() => setExpanded(!isExpanded)}
        >
          <span>{isExpanded ? '▾' : '▸'}</span>
          <strong>活跃任务（{props.tasks.length}）</strong>
          <span className={styles.muted}>
            本机 {counts.local}
            {counts.remote > 0 ? ` · 远端 ${counts.remote}` : ''}
            {counts.blocked > 0 ? ` · ${counts.blocked} 阻塞` : ''}
          </span>
        </button>

        {isExpanded && counts.remote > 0 ? (
          <div className={styles.tasksFilterGroup}>
            {(['all', 'local', 'remote'] as const).map(key => (
              <button
                key={key}
                type="button"
                className={`${styles.filterChip} ${filter === key ? styles.filterChipActive : ''}`}
                onClick={() => setFilter(key)}
              >
                {key === 'all' ? '全部' : key === 'local' ? '本机' : '远端'}
              </button>
            ))}
          </div>
        ) : null}
      </div>

      {isExpanded ? (
        <div className={styles.tasksList}>
          {visibleTasks.map(task => {
            const targetDeviceId = task.deviceId ?? props.currentDeviceId
            const isRemote = task.isRemote === true || targetDeviceId !== props.currentDeviceId
            const targetDevice = props.deviceById.get(targetDeviceId)
            const remoteHostname =
              targetDevice?.hostname ?? task.deviceHostname ?? targetDeviceId.slice(0, 8)
            const remoteOnline = !isRemote || targetDevice?.status !== 'offline'
            const confirmText = confirmationLabel(task.confirmationState)
            const key = `${targetDeviceId}:${task.chatId}`
            const canStop =
              task.turnState === 'running' &&
              remoteOnline &&
              (!isRemote || props.canRemoteWrite) &&
              !props.disabled &&
              stoppingId !== key

            return (
              <div
                key={key}
                className={styles.taskCard}
                data-testid={`host-task-card-${task.chatId}`}
              >
                <div className={styles.taskCardMain}>
                  <div className={styles.taskCardHead}>
                    {isRemote ? (
                      <span
                        className={`${styles.deviceBadge} ${!remoteOnline ? styles.deviceBadgeOffline : ''}`}
                        title={
                          remoteOnline
                            ? `远端设备：${remoteHostname} (${targetDeviceId})`
                            : `远端设备离线：${remoteHostname}`
                        }
                      >
                        <span
                          className={`${styles.statusDot} ${remoteOnline ? styles.statusDotOnline : styles.statusDotOffline}`}
                        />
                        [{remoteHostname}]
                      </span>
                    ) : null}
                    <span className={styles.projectChip}>{basenameOf(task.projectPath)}</span>
                    <span className={styles.taskTitle}>{task.title}</span>
                    <span className={styles.metaPill}>{task.engine}</span>
                    {confirmText !== null ? (
                      <span className={styles.confirmPill}>{confirmText}</span>
                    ) : null}
                  </div>
                  <div className={styles.taskCardMeta}>
                    <span>状态：{task.turnState}</span>
                    {task.branch !== undefined ? <span>分支：{task.branch}</span> : null}
                    {task.prNumber !== undefined ? (
                      <span>
                        PR #{task.prNumber} ({task.prState ?? '?'})
                      </span>
                    ) : null}
                    {task.ciState !== undefined ? <span>CI: {task.ciState}</span> : null}
                    {task.blockedKind !== undefined ? (
                      <span className={styles.blockedText}>
                        阻塞[{task.blockedKind === 'approval' ? '审批' : '提问'}]
                      </span>
                    ) : null}
                  </div>
                </div>
                <div className={styles.taskCardActions}>
                  <button
                    type="button"
                    className={styles.btn}
                    disabled={!remoteOnline}
                    onClick={() => props.onPreviewTask(task)}
                  >
                    预览
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => props.onOpenTask(task)}
                  >
                    打开
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    onClick={() => props.onQuoteTask(task)}
                  >
                    引用
                  </button>
                  {task.turnState === 'running' ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnDanger}`}
                      disabled={!canStop}
                      title={
                        isRemote && !props.canRemoteWrite
                          ? '当前节点为只读成员（untrusted），无权停止远端任务'
                          : undefined
                      }
                      onClick={async () => {
                        setStoppingId(key)
                        try {
                          await props.onStopTask(task)
                        } finally {
                          setStoppingId(null)
                        }
                      }}
                    >
                      停止
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
