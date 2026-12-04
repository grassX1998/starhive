import type {
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  HostProposal,
  TaskConfirmationCategory,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename, KIND_LABEL } from '../../copy'
import { decisionKeyOf } from './DecisionDeck'
import styles from './HostWorkspace.module.css'

export interface HostControlPanelProps {
  title?: string
  managedProjects?: readonly string[]
  focusedProjectPath?: string | null
  onFocusedProjectChange?: (projectPath: string | null) => void
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations?: readonly HostAgentTaskConfirmation[]
  proposals: readonly HostProposal[]
  activeCanvasId: string
  disabled: boolean
  onOpenOverview: () => void
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onPreviewTask: (chatId: string) => void
  onEnterTask: (chatId: string, projectPath: string) => void
  onArchiveTask?: (chatId: string, projectPath: string) => void
  onInspectProposal: (proposalId: string) => void
}

type TaskFilter = 'all' | 'attention' | 'running' | 'merged'

const CONF_LABEL: Record<TaskConfirmationCategory, string> = {
  decision_needed: '待拍板',
  review_result: '待验收',
  plan_approval: '方案待审',
  pr_merge: 'PR 待确认',
  ci_or_error: 'CI 异常',
  recycle_confirm: '待回收',
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function taskCategory(
  t: HostAgentTaskDigest,
  hasPendingConf: boolean,
): 'blocked' | 'unconfirmed' | 'ci_failed' | 'running' | 'merged' | 'idle' {
  if (t.blockedKind !== undefined) return 'blocked'
  if (hasPendingConf) return 'unconfirmed'
  if (t.ciState === 'failed') return 'ci_failed'
  if (t.turnState === 'running') return 'running'
  if (t.prState === 'merged') return 'merged'
  return 'idle'
}

const URGENCY_ORDER: Record<ReturnType<typeof taskCategory>, number> = {
  blocked: 0,
  unconfirmed: 1,
  ci_failed: 2,
  running: 3,
  merged: 4,
  idle: 5,
}

export function HostControlPanel(props: HostControlPanelProps): ReactNode {
  const [filter, setFilter] = useState<TaskFilter>('all')

  const normFocus = props.focusedProjectPath ? normalizePath(props.focusedProjectPath) : null

  const filteredTasks = useMemo(() => {
    if (normFocus === null) return props.tasks
    return props.tasks.filter(t => normalizePath(t.projectPath) === normFocus)
  }, [props.tasks, normFocus])

  const pendingProposals = useMemo(() => {
    const list = props.proposals.filter(p => p.status === 'pending')
    if (normFocus === null) return list
    return list.filter(
      p => p.scope.kind === 'project' && normalizePath(p.scope.projectPath) === normFocus,
    )
  }, [props.proposals, normFocus])

  const confirmationByChat = useMemo(() => {
    const map = new Map<string, HostAgentTaskConfirmation>()
    for (const c of props.confirmations ?? []) {
      if (c.state !== 'resolved') map.set(c.taskRef.chatId, c)
    }
    return map
  }, [props.confirmations])

  const sortedTasks = useMemo(
    () =>
      [...filteredTasks].sort((a, b) => {
        const confA = confirmationByChat.get(a.chatId)?.state === 'pending'
        const confB = confirmationByChat.get(b.chatId)?.state === 'pending'
        const diff = URGENCY_ORDER[taskCategory(a, confA)] - URGENCY_ORDER[taskCategory(b, confB)]
        if (diff !== 0) return diff
        return b.updatedAt.localeCompare(a.updatedAt)
      }),
    [filteredTasks, confirmationByChat],
  )

  const counts = useMemo(() => {
    let attention = 0
    let running = 0
    let merged = 0
    for (const t of filteredTasks) {
      const cat = taskCategory(t, confirmationByChat.get(t.chatId)?.state === 'pending')
      if (cat === 'blocked' || cat === 'unconfirmed') attention += 1
      else if (cat === 'running') running += 1
      else if (cat === 'merged') merged += 1
    }
    return { attention, running, merged, total: filteredTasks.length }
  }, [filteredTasks, confirmationByChat])

  const shownTasks = useMemo(() => {
    if (filter === 'all') return sortedTasks
    return sortedTasks.filter(t => {
      const cat = taskCategory(t, confirmationByChat.get(t.chatId)?.state === 'pending')
      if (filter === 'attention') return cat === 'blocked' || cat === 'unconfirmed'
      return cat === filter
    })
  }, [sortedTasks, filter, confirmationByChat])

  const decisionKeyByChat = useMemo(() => {
    const map = new Map<string, string>()
    for (const d of props.decisions) {
      if (!map.has(d.chatId)) map.set(d.chatId, decisionKeyOf(d))
    }
    return map
  }, [props.decisions])

  const projectOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of props.managedProjects ?? []) set.add(normalizePath(p))
    for (const t of props.tasks) set.add(normalizePath(t.projectPath))
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [props.managedProjects, props.tasks])

  return (
    <>
      <div className={styles.sideHead}>
        <span>{props.title ?? '设备总控'}</span>
        <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={props.onOpenOverview}>
          全景
        </button>
      </div>

      <div className={styles.sideScroll} data-testid="host-control-panel">
        {props.onFocusedProjectChange !== undefined && projectOptions.length > 0 ? (
          <div style={{ padding: '0 0 8px' }}>
            <select
              aria-label="按项目筛选"
              data-testid="host-project-filter"
              className={styles.selectSm}
              style={{ width: '100%' }}
              value={normFocus ?? ''}
              onChange={e => props.onFocusedProjectChange?.(e.target.value || null)}
            >
              <option value="">全部托管项目（{projectOptions.length}）</option>
              {projectOptions.map(proj => (
                <option key={proj} value={proj}>
                  {basename(proj)} · {proj}
                </option>
              ))}
            </select>
          </div>
        ) : null}

        <div className={styles.kpiGrid}>
          <button
            type="button"
            className={`${styles.kpi} ${filter === 'attention' ? styles.kpiOn : ''}`}
            onClick={() => setFilter(f => (f === 'attention' ? 'all' : 'attention'))}
          >
            <span className={`${styles.kpiNum} ${counts.attention > 0 ? styles.kpiWarn : ''}`}>
              {counts.attention}
            </span>
            <span className={styles.kpiLbl}>待确认</span>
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
              {filteredTasks.length === 0
                ? '暂无活跃子任务，可在左侧直接向 Host Agent 下达派发指令。'
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div>
              {shownTasks.map(task => {
                const conf = confirmationByChat.get(task.chatId)
                const cat = taskCategory(task, conf?.state === 'pending')
                const decKey = decisionKeyByChat.get(task.chatId)
                const selected = props.activeCanvasId === `task:${task.chatId}`
                const projName = basename(task.projectPath)
                return (
                  <div
                    key={task.chatId}
                    data-testid={`host-control-task-${task.chatId}`}
                    className={`${styles.taskRow} ${cat === 'blocked' || cat === 'unconfirmed' ? styles.taskRowUrgent : ''} ${cat === 'ci_failed' ? styles.taskRowErr : ''} ${selected ? styles.taskRowSel : ''}`}
                  >
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={`${projName} · ${task.title}`}>
                        {task.title}
                      </span>
                      {cat === 'blocked' ? (
                        <span
                          className={`${styles.pill} ${task.blockedKind === 'approval' ? styles.pillErr : styles.pillWarn}`}
                        >
                          {task.blockedKind === 'approval' ? '待审批' : '待作答'}
                        </span>
                      ) : cat === 'unconfirmed' && conf !== undefined ? (
                        <span className={`${styles.pill} ${styles.pillWarn}`}>
                          {CONF_LABEL[conf.category]}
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
                      <span className={styles.pill}>{projName}</span>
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
                    ) : conf !== undefined && conf.state === 'pending' ? (
                      <div className={styles.blockedBox}>{conf.summary}</div>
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
                      {conf?.reportSeq !== undefined && props.onLocateReport !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs}`}
                          onClick={() => props.onLocateReport?.(conf.reportSeq!)}
                        >
                          定位汇报
                        </button>
                      ) : null}
                      {props.onQuickReplyTask !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${conf?.state === 'pending' ? styles.btnPri : ''}`}
                          onClick={() =>
                            props.onQuickReplyTask?.({
                              replyToSeq: conf?.reportSeq ?? 1,
                              quotedExcerpt: (conf?.summary ?? task.blockedSummary ?? task.title).slice(0, 240),
                              quotedRole: 'assistant',
                              taskRef: {
                                chatId: task.chatId,
                                title: task.title,
                                projectPath: task.projectPath,
                                ...(task.branch !== undefined ? { branch: task.branch } : {}),
                              },
                              ...(conf !== undefined ? { confirmationId: conf.id } : {}),
                            })
                          }
                        >
                          引用回复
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
                          onClick={() => props.onArchiveTask?.(task.chatId, task.projectPath)}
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
                    <span className={styles.pill}>
                      {prop.scope.kind === 'project' ? basename(prop.scope.projectPath) : '设备'}
                    </span>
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
