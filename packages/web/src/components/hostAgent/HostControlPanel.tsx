import type {
  HostAgentPendingDecision,
  HostAgentTaskDigest,
  HostProposal,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { KIND_LABEL } from '../../copy'
import { decisionKeyOf } from './DecisionDeck'
import styles from './HostWorkspace.module.css'

export interface HostControlPanelProps {
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  proposals: readonly HostProposal[]
  activeCanvasId: string
  disabled: boolean
  onOpenOverview: () => void
  onFocusDecision: (decisionKey: string) => void
  onPreviewTask: (chatId: string) => void
  onEnterTask: (chatId: string, projectPath: string) => void
  onArchiveTask?: (chatId: string) => void
  onInspectProposal: (proposalId: string) => void
}

type TaskFilter = 'all' | 'blocked' | 'running' | 'merged'

function taskCategory(t: HostAgentTaskDigest): 'blocked' | 'ci_failed' | 'running' | 'merged' | 'idle' {
  if (t.blockedKind !== undefined) return 'blocked'
  if (t.ciState === 'failed') return 'ci_failed'
  if (t.turnState === 'running') return 'running'
  if (t.prState === 'merged') return 'merged'
  return 'idle'
}

const URGENCY_ORDER: Record<ReturnType<typeof taskCategory>, number> = {
  blocked: 0,
  ci_failed: 1,
  running: 2,
  merged: 3,
  idle: 4,
}

export function HostControlPanel(props: HostControlPanelProps): ReactNode {
  const [filter, setFilter] = useState<TaskFilter>('all')

  const pendingProposals = useMemo(
    () => props.proposals.filter(p => p.status === 'pending'),
    [props.proposals],
  )

  const sortedTasks = useMemo(
    () =>
      [...props.tasks].sort((a, b) => {
        const diff = URGENCY_ORDER[taskCategory(a)] - URGENCY_ORDER[taskCategory(b)]
        if (diff !== 0) return diff
        return b.updatedAt.localeCompare(a.updatedAt)
      }),
    [props.tasks],
  )

  const counts = useMemo(() => {
    let blocked = 0
    let running = 0
    let merged = 0
    for (const t of props.tasks) {
      const cat = taskCategory(t)
      if (cat === 'blocked') blocked += 1
      else if (cat === 'running') running += 1
      else if (cat === 'merged') merged += 1
    }
    return { blocked, running, merged, total: props.tasks.length }
  }, [props.tasks])

  const shownTasks = useMemo(() => {
    if (filter === 'all') return sortedTasks
    return sortedTasks.filter(t => taskCategory(t) === filter)
  }, [sortedTasks, filter])

  const decisionKeyByChat = useMemo(() => {
    const map = new Map<string, string>()
    for (const d of props.decisions) {
      if (!map.has(d.chatId)) map.set(d.chatId, decisionKeyOf(d))
    }
    return map
  }, [props.decisions])

  return (
    <>
      <div className={styles.sideHead}>
        <span>项目总控</span>
        <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={props.onOpenOverview}>
          全景
        </button>
      </div>

      <div className={styles.sideScroll} data-testid="host-control-panel">
        <div className={styles.kpiGrid}>
          <button
            type="button"
            className={`${styles.kpi} ${filter === 'blocked' ? styles.kpiOn : ''}`}
            onClick={() => setFilter(f => (f === 'blocked' ? 'all' : 'blocked'))}
          >
            <span className={`${styles.kpiNum} ${counts.blocked > 0 ? styles.kpiWarn : ''}`}>
              {counts.blocked}
            </span>
            <span className={styles.kpiLbl}>阻塞</span>
          </button>
          <button
            type="button"
            className={`${styles.kpi} ${filter === 'running' ? styles.kpiOn : ''}`}
            onClick={() => setFilter(f => (f === 'running' ? 'all' : 'running'))}
          >
            <span className={`${styles.kpiNum} ${counts.running > 0 ? styles.kpiRun : ''}`}>
              {counts.running}
            </span>
            <span className={styles.kpiLbl}>运行</span>
          </button>
          <button
            type="button"
            className={`${styles.kpi} ${filter === 'merged' ? styles.kpiOn : ''}`}
            onClick={() => setFilter(f => (f === 'merged' ? 'all' : 'merged'))}
          >
            <span className={`${styles.kpiNum} ${counts.merged > 0 ? styles.kpiOk : ''}`}>
              {counts.merged}
            </span>
            <span className={styles.kpiLbl}>回收</span>
          </button>
          <button
            type="button"
            className={`${styles.kpi} ${filter === 'all' ? styles.kpiOn : ''}`}
            onClick={() => setFilter('all')}
          >
            <span className={styles.kpiNum}>{counts.total}</span>
            <span className={styles.kpiLbl}>全部</span>
          </button>
        </div>

        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>活跃任务（{shownTasks.length}）</span>
            <span className={styles.cardHint}>按紧迫度</span>
          </div>
          {shownTasks.length === 0 ? (
            <div className={styles.emptyCard}>
              {props.tasks.length === 0
                ? '当前项目暂无活跃子任务，可在左侧直接向 Host Agent 下达派发指令。'
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div>
              {shownTasks.map(task => {
                const cat = taskCategory(task)
                const decKey = decisionKeyByChat.get(task.chatId)
                const selected = props.activeCanvasId === `task:${task.chatId}`
                return (
                  <div
                    key={task.chatId}
                    className={`${styles.taskRow} ${cat === 'blocked' ? styles.taskRowUrgent : ''} ${cat === 'ci_failed' ? styles.taskRowErr : ''} ${selected ? styles.taskRowSel : ''}`}
                  >
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={task.title}>
                        {task.title}
                      </span>
                      {cat === 'blocked' ? (
                        <span
                          className={`${styles.pill} ${task.blockedKind === 'approval' ? styles.pillErr : styles.pillWarn}`}
                        >
                          {task.blockedKind === 'approval' ? '待审批' : '待作答'}
                        </span>
                      ) : cat === 'ci_failed' ? (
                        <span className={`${styles.pill} ${styles.pillErr}`}>CI 失败</span>
                      ) : cat === 'running' ? (
                        <span className={`${styles.pill} ${styles.pillRun}`}>运行中</span>
                      ) : cat === 'merged' ? (
                        <span className={`${styles.pill} ${styles.pillOk}`}>已合并</span>
                      ) : (
                        <span className={styles.pill}>空闲</span>
                      )}
                    </div>

                    <div className={styles.rowMeta}>
                      <span>{KIND_LABEL[task.engine] ?? task.engine}</span>
                      {task.branch ? (
                        <span className={styles.branchTag} title={task.branch}>
                          {task.branch}
                        </span>
                      ) : null}
                      {task.prNumber !== undefined ? (
                        <span>
                          #{task.prNumber}
                          {task.prState ? ` (${task.prState})` : ''}
                        </span>
                      ) : null}
                    </div>

                    {task.blockedSummary ? (
                      <div className={styles.blockedBox}>{task.blockedSummary}</div>
                    ) : null}

                    <div className={styles.rowActs}>
                      {decKey !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
                          onClick={() => props.onFocusDecision(decKey)}
                        >
                          去拍板
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs}`}
                        onClick={() => props.onPreviewTask(task.chatId)}
                      >
                        预览进展
                      </button>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                        onClick={() => props.onEnterTask(task.chatId, task.projectPath)}
                      >
                        进会话 ↗
                      </button>
                      {cat === 'merged' && props.onArchiveTask !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
                          style={{ marginLeft: 'auto' }}
                          disabled={props.disabled}
                          onClick={() => props.onArchiveTask?.(task.chatId)}
                        >
                          归档
                        </button>
                      ) : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </div>

        <div className={styles.card}>
          <div className={styles.cardHead}>
            <span>待审提案（{pendingProposals.length}）</span>
            <span className={styles.cardHint}>点开审阅</span>
          </div>
          {pendingProposals.length === 0 ? (
            <div className={styles.emptyCard}>
              暂无待审提案。启用定时巡检后，诊断方案会沉淀在这里等你确认派发。
            </div>
          ) : (
            <div>
              {pendingProposals.map(prop => (
                <div
                  key={prop.id}
                  className={`${styles.taskRow} ${props.activeCanvasId === `proposal:${prop.id}` ? styles.taskRowSel : ''}`}
                  style={{ cursor: 'pointer' }}
                  onClick={() => props.onInspectProposal(prop.id)}
                >
                  <div className={styles.rowTop}>
                    <span className={styles.rowTitle} title={prop.title}>
                      {prop.title}
                    </span>
                    <span className={styles.pill}>{prop.severity}</span>
                  </div>
                  <div className={styles.rowMeta}>
                    <span>{prop.category}</span>
                    {prop.affectedFiles.length > 0 ? (
                      <span>· {prop.affectedFiles.length} 个文件</span>
                    ) : null}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      </div>
    </>
  )
}
