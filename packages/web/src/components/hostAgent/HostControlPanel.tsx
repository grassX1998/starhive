import type {
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  HostProposal,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename, KIND_LABEL } from '../../copy'
import { decisionKeyOf } from './DecisionDeck'
import styles from './HostWorkspace.module.css'
import {
  compareTaskUrgency,
  countHostTasks,
  hasActivePrCiFailure,
  isTaskMerged,
  matchesTaskFilter,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf,
  taskBackgroundCount,
  taskBackgroundDetail,
  taskPrimaryStatus,
  type HostTaskFilter,
  type HostTaskPrimaryStatus,
  type SecondaryCiTone,
} from './taskDigestStatus'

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
  onOpenOverview?: () => void
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onPreviewTask: (chatId: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onInspectProposal?: (proposalId: string) => void
  showProposals?: boolean
  emptyTasksText?: string
  footer?: ReactNode
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

function primaryPillClass(t: HostAgentTaskDigest, status: HostTaskPrimaryStatus): string {
  switch (status) {
    case 'blocked':
      return t.blockedKind === 'approval' ? `${styles.pill} ${styles.pillErr}` : `${styles.pill} ${styles.pillWarn}`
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
    case 'idle':
      return styles.pill ?? ''
  }
}

function secondaryCiPillClass(tone: SecondaryCiTone): string {
  switch (tone) {
    case 'err':
      return `${styles.pill} ${styles.pillErr}`
    case 'run':
      return `${styles.pill} ${styles.pillRun}`
    case 'ok':
      return `${styles.pill} ${styles.pillOk}`
    case 'neutral':
      return styles.pill ?? ''
  }
}

export function HostControlPanel(props: HostControlPanelProps): ReactNode {
  const [filter, setFilter] = useState<HostTaskFilter>('all')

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
      [...filteredTasks].sort((a, b) =>
        compareTaskUrgency(
          a,
          confirmationByChat.get(a.chatId)?.state === 'pending',
          b,
          confirmationByChat.get(b.chatId)?.state === 'pending',
        ),
      ),
    [filteredTasks, confirmationByChat],
  )

  const counts = useMemo(
    () => countHostTasks(filteredTasks, chatId => confirmationByChat.get(chatId)?.state === 'pending'),
    [filteredTasks, confirmationByChat],
  )

  const shownTasks = useMemo(() => {
    if (filter === 'all') return sortedTasks
    return sortedTasks.filter(t =>
      matchesTaskFilter(t, confirmationByChat.get(t.chatId)?.state === 'pending', filter),
    )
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
        {props.onOpenOverview !== undefined ? (
          <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={props.onOpenOverview}>
            全景
          </button>
        ) : null}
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
            {counts.merged > 0 && props.onArchiveTask !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
                disabled={props.disabled}
                data-testid="host-archive-all-merged"
                onClick={() => {
                  for (const task of filteredTasks) {
                    if (!isTaskMerged(task)) continue
                    if (task.deviceId !== undefined) {
                      props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                    } else {
                      props.onArchiveTask?.(task.chatId, task.projectPath)
                    }
                  }
                }}
              >
                一键归档已合并 ({counts.merged})
              </button>
            ) : (
              <span className={styles.cardHint}>按紧迫度</span>
            )}
          </div>
          {shownTasks.length === 0 ? (
            <div className={styles.emptyCard}>
              {filteredTasks.length === 0
                ? (props.emptyTasksText ?? '暂无活跃子任务，可在左侧直接向 Host Agent 下达派发指令。')
                : '当前筛选条件下暂无任务。'}
            </div>
          ) : (
            <div>
              {shownTasks.map(task => {
                const conf = confirmationByChat.get(task.chatId)
                const hasPendingConf = conf?.state === 'pending'
                const status = taskPrimaryStatus(task, hasPendingConf)
                const primaryLabel = primaryBadgeLabel(task, status, conf)
                const confBadgeLabel = secondaryConfirmationBadgeOf(status, conf)
                const bgCount = taskBackgroundCount(task)
                const bgDetail = taskBackgroundDetail(task)
                const ciBadge = secondaryCiBadgeOf(task)
                const prCiFailed = hasActivePrCiFailure(task)
                const decKey = decisionKeyByChat.get(task.chatId)
                const selected = props.activeCanvasId === `task:${task.chatId}`
                const projName = basename(task.projectPath)
                const canArchive = isTaskMerged(task)
                return (
                  <div
                    key={task.chatId}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    data-testid={`host-control-task-${task.chatId}`}
                    className={`${styles.taskRow} ${styles.taskRowInteractive} ${status === 'blocked' || status === 'unconfirmed' || hasPendingConf ? styles.taskRowUrgent : status === 'idle' && prCiFailed ? styles.taskRowErr : ''} ${selected ? styles.taskRowSel : ''}`}
                    onClick={() => props.onPreviewTask(task.chatId)}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget) return
                      if (event.key === 'Enter' || event.key === ' ') {
                        event.preventDefault()
                        props.onPreviewTask(task.chatId)
                      }
                    }}
                  >
                    <div className={styles.rowTop}>
                      <span className={styles.rowTitle} title={`${projName} · ${task.title}`}>
                        {task.title}
                      </span>
                      <span
                        className={`${styles.rowBadges} ${confBadgeLabel !== null ? styles.rowBadgesDual : ''}`}
                      >
                        <span
                          data-testid={`host-control-task-primary-${task.chatId}`}
                          className={primaryPillClass(task, status)}
                          title={status === 'subrunning' ? bgDetail : undefined}
                        >
                          {primaryLabel}
                        </span>
                        {confBadgeLabel !== null ? (
                          <span
                            data-testid={`host-control-task-conf-${task.chatId}`}
                            className={`${styles.pill} ${styles.pillWarn}`}
                            title={conf?.summary}
                          >
                            {confBadgeLabel}
                          </span>
                        ) : null}
                      </span>
                    </div>

                    <div className={styles.rowMeta}>
                      {task.isRemote === true || task.deviceHostname !== undefined ? (
                        <span
                          data-testid={`host-control-task-remote-${task.chatId}`}
                          className={`${styles.remoteDevicePill} ${task.turnState === 'offline' ? styles.remoteDevicePillOffline : ''}`}
                          title={`远端设备：${task.deviceHostname ?? task.deviceId ?? ''}`}
                        >
                          <span
                            className={`${styles.remoteDot} ${task.turnState === 'offline' ? styles.remoteDotOffline : ''}`}
                            aria-hidden="true"
                          />
                          <span>[{task.deviceHostname ?? task.deviceId}]</span>
                        </span>
                      ) : null}
                      <span className={styles.pill}>{projName}</span>
                      <span>{KIND_LABEL[task.engine] ?? task.engine}</span>
                      {task.branch ? (
                        <span className={styles.branchTag} title={task.branch}>
                          {task.branch}
                        </span>
                      ) : null}
                      {status === 'running' && bgCount > 0 ? (
                        <span
                          className={`${styles.pill} ${styles.pillSubRun}`}
                          title={bgDetail}
                        >
                          子任务 ({bgCount})
                        </span>
                      ) : null}
                      {task.prNumber !== undefined ? (
                        <span>
                          #{task.prNumber}
                          {task.prDraft === true && (task.prState === undefined || task.prState === 'open')
                            ? ' (draft)'
                            : task.prState
                              ? ` (${task.prState})`
                              : ''}
                        </span>
                      ) : null}
                      {ciBadge !== null ? (
                        <span
                          data-testid={`host-control-task-ci-${task.chatId}`}
                          className={secondaryCiPillClass(ciBadge.tone)}
                        >
                          {ciBadge.label}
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
                          onClick={event => {
                            event.stopPropagation()
                            props.onFocusDecision(decKey)
                          }}
                        >
                          去拍板
                        </button>
                      ) : null}
                      {conf?.reportSeq !== undefined && props.onLocateReport !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs}`}
                          onClick={event => {
                            event.stopPropagation()
                            props.onLocateReport?.(conf.reportSeq!)
                          }}
                        >
                          定位汇报
                        </button>
                      ) : null}
                      {props.onQuickReplyTask !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${conf?.state === 'pending' ? styles.btnPri : ''}`}
                          onClick={event => {
                            event.stopPropagation()
                            props.onQuickReplyTask?.({
                              replyToSeq: conf?.reportSeq ?? 1,
                              quotedExcerpt: (conf?.summary ?? task.blockedSummary ?? task.title).slice(0, 240),
                              quotedRole: 'assistant',
                              taskRef: {
                                chatId: task.chatId,
                                title: task.title,
                                projectPath: task.projectPath,
                                ...(task.branch !== undefined ? { branch: task.branch } : {}),
                                ...(task.deviceId !== undefined ? { deviceId: task.deviceId } : {}),
                                ...(task.deviceHostname !== undefined
                                  ? { deviceHostname: task.deviceHostname }
                                  : {}),
                              },
                              ...(conf !== undefined ? { confirmationId: conf.id } : {}),
                            })
                          }}
                        >
                          引用回复
                        </button>
                      ) : null}
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                        onClick={event => {
                          event.stopPropagation()
                          if (task.deviceId !== undefined) {
                            props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                          } else {
                            props.onEnterTask(task.chatId, task.projectPath)
                          }
                        }}
                      >
                        进会话 ↗
                      </button>
                      {canArchive && props.onArchiveTask !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
                          style={{ marginLeft: 'auto' }}
                          disabled={props.disabled}
                          onClick={event => {
                            event.stopPropagation()
                            if (task.deviceId !== undefined) {
                              props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                            } else {
                              props.onArchiveTask?.(task.chatId, task.projectPath)
                            }
                          }}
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

        {props.showProposals !== false ? (
          <div className={styles.card}>
            <div className={styles.cardHead}>
              <span>待审提案（{pendingProposals.length}）</span>
              <span className={styles.cardHint}>点开审阅</span>
            </div>
            {pendingProposals.length === 0 ? (
              <div className={styles.emptyCard}>
                暂无待审提案。启用定时任务后，诊断方案会沉淀在这里等你确认派发。
              </div>
            ) : (
              <div>
                {pendingProposals.map(prop => (
                  <div
                    key={prop.id}
                    data-testid={`host-proposal-card-${prop.id}`}
                    role="button"
                    tabIndex={0}
                    className={`${styles.taskRow} ${props.activeCanvasId === `proposal:${prop.id}` ? styles.taskRowSel : ''}`}
                    style={{ cursor: 'pointer' }}
                    onClick={() => props.onInspectProposal?.(prop.id)}
                    onKeyDown={e => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault()
                        props.onInspectProposal?.(prop.id)
                      }
                    }}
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
        ) : null}

        {props.footer ?? null}
      </div>
    </>
  )
}
