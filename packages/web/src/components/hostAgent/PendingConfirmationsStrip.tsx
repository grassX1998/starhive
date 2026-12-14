import type {
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
  TaskConfirmationCategory,
  TaskLocalMergeStrategy,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { decisionKeyOf } from './DecisionCardItem'
import styles from './HostAgentView.module.css'

const CATEGORY_LABELS: Record<TaskConfirmationCategory, string> = {
  decision_needed: '待拍板',
  review_result: '待验收',
  plan_approval: '方案待审',
  pr_merge: 'PR 待确认',
  ci_or_error: 'CI / 异常',
  recycle_confirm: '待回收',
}

function normalizePath(p: string): string {
  return p.replace(/[\\/]+$/, '')
}

export interface PendingConfirmationsStripProps {
  confirmations: readonly HostAgentTaskConfirmation[]
  decisions?: readonly HostAgentPendingDecision[]
  /** 当同屏已有 DecisionDeck 承载待拍板决策时，收敛重复展示，仅渲染非决策类待确认汇报。 */
  hideDecisions?: boolean
  tasks?: readonly HostAgentTaskDigest[]
  focusedProjectPath?: string | null
  disabled?: boolean
  onFocusDecision?: (decisionKey: string) => void
  onLocateReport: (seq: number) => void
  onQuickReply: (replyTo: HostAgentReplyContext) => void
  onDismiss: (chatId: string, targetDeviceId?: string) => void
  onMergeLocalAndArchive?: (
    chatId: string,
    strategy?: TaskLocalMergeStrategy,
    targetDeviceId?: string,
  ) => Promise<void>
  onEnterTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
}

/**
 * 左栏顶部「待确认 / 选择卡 / 未回复任务」统一锚点条：
 * - 聚合展示来自子任务的结构化选择卡片（ask_question / approval）与待确认汇报；
 * - 选择卡支持一键定位到待决策卡片区点选并「提交回答」；汇报支持「定位汇报」「快速回复」与「已阅」一键关闭（折叠态 chip 与展开抽屉均可）。
 */
export function PendingConfirmationsStrip(props: PendingConfirmationsStripProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [mergingChatId, setMergingChatId] = useState<string | null>(null)

  const localMergeableByChat = useMemo(() => {
    const map = new Map<string, HostAgentTaskDigest>()
    for (const t of props.tasks ?? []) {
      if (
        t.vcsKind === 'git-local' &&
        t.mergedLocally !== true &&
        (t.workspaceMode === undefined || t.workspaceMode === 'worktree')
      ) {
        map.set(t.chatId, t)
      }
    }
    return map
  }, [props.tasks])

  const allDecisions = useMemo(() => {
    const list = props.decisions ?? []
    if (!props.focusedProjectPath) return list
    const norm = normalizePath(props.focusedProjectPath)
    return list.filter(d => normalizePath(d.projectPath) === norm)
  }, [props.decisions, props.focusedProjectPath])

  const activeDecisions = useMemo(
    () => (props.hideDecisions === true ? [] : allDecisions),
    [allDecisions, props.hideDecisions],
  )

  const decisionChatIds = useMemo(
    () => new Set(allDecisions.map(d => d.chatId)),
    [allDecisions],
  )

  const items = useMemo(() => {
    const active = props.confirmations.filter(
      c =>
        c.state !== 'resolved' &&
        !(c.category === 'decision_needed' && decisionChatIds.has(c.taskRef.chatId)),
    )
    if (!props.focusedProjectPath) return active
    const norm = normalizePath(props.focusedProjectPath)
    return active.filter(c => normalizePath(c.taskRef.projectPath) === norm)
  }, [props.confirmations, props.focusedProjectPath, decisionChatIds])

  const totalItems = activeDecisions.length + items.length
  if (totalItems === 0) return null

  const questionCardCount = activeDecisions.filter(d => d.kind === 'question').length
  const pendingConfCount = items.filter(c => c.state === 'pending').length
  const totalPendingCount = activeDecisions.length + pendingConfCount

  const triggerQuickReply = (item: HostAgentTaskConfirmation): void => {
    setExpanded(false)
    props.onQuickReply({
      replyToSeq: item.reportSeq ?? 1,
      quotedExcerpt: item.summary.slice(0, 240),
      quotedRole: 'assistant',
      taskRef: item.taskRef,
      confirmationId: item.id,
    })
  }

  const headerTitle =
    totalPendingCount > 0
      ? questionCardCount > 0 && pendingConfCount === 0 && activeDecisions.length === questionCardCount
        ? `${questionCardCount} 张选择卡待提交回答`
        : questionCardCount > 0
          ? `${totalPendingCount} 项待确认 · 含 ${questionCardCount} 张选择卡`
          : `${totalPendingCount} 个任务待确认回复`
      : `${items.length} 个任务回复处理中`

  return (
    <div className={styles.pendingStrip} data-testid="host-pending-confirmations-strip">
      <div className={styles.pendingStripHead}>
        <button
          type="button"
          className={styles.pendingStripToggle}
          aria-expanded={expanded}
          onClick={() => setExpanded(v => !v)}
        >
          <span className={styles.pendingStripDot} aria-hidden="true" />
          <span className={styles.pendingStripTitle}>{headerTitle}</span>
          <span className={styles.pendingStripChev} aria-hidden="true">
            {expanded ? '▾' : '▸'}
          </span>
        </button>

        {!expanded ? (
          <div className={styles.pendingStripPills}>
            {activeDecisions.slice(0, 3).map(dec => {
              const projName = basename(dec.projectPath)
              const dKey = decisionKeyOf(dec)
              return (
                <button
                  key={`dec:${dKey}`}
                  type="button"
                  className={styles.pendingChip}
                  title={`${projName} · ${dec.taskTitle}：${dec.summary}（点击定位到选择卡提交回答）`}
                  disabled={props.disabled}
                  onClick={() => props.onFocusDecision?.(dKey)}
                >
                  {dec.isRemote === true || dec.deviceHostname !== undefined ? (
                    <span className={styles.remoteBadge}>[{dec.deviceHostname ?? dec.deviceId}]</span>
                  ) : null}
                  <span className={styles.pendingChipProj}>{projName}</span>
                  <span className={styles.pendingChipName}>{dec.taskTitle}</span>
                  <span className={styles.pendingChipCat}>
                    {dec.kind === 'question' ? '选择卡' : '审批'}
                  </span>
                </button>
              )
            })}
            {items.slice(0, Math.max(1, 4 - activeDecisions.slice(0, 3).length)).map(item => {
              const projName = basename(item.taskRef.projectPath)
              return (
                <span key={item.id} className={styles.pendingChipGroup}>
                  <button
                    type="button"
                    className={`${styles.pendingChip} ${item.state === 'replied' ? styles.pendingChipReplied : ''}`}
                    title={`${projName} · ${item.taskRef.title}：${item.summary}（点击快速回复）`}
                    disabled={props.disabled}
                    onClick={() => triggerQuickReply(item)}
                  >
                    {item.taskRef.deviceHostname !== undefined || item.taskRef.deviceId !== undefined ? (
                      <span className={styles.remoteBadge}>
                        [{item.taskRef.deviceHostname ?? item.taskRef.deviceId}]
                      </span>
                    ) : null}
                    <span className={styles.pendingChipProj}>{projName}</span>
                    <span className={styles.pendingChipName}>{item.taskRef.title}</span>
                    <span className={styles.pendingChipCat}>
                      {item.state === 'replied' ? '处理中' : CATEGORY_LABELS[item.category]}
                    </span>
                  </button>
                  <button
                    type="button"
                    className={styles.pendingChipDismiss}
                    title="已阅：直接关闭此待确认项，无需回复"
                    aria-label={`已阅：${item.taskRef.title}`}
                    data-testid={`host-pending-dismiss-${item.taskRef.chatId}`}
                    disabled={props.disabled}
                    onClick={() =>
                      item.taskRef.deviceId !== undefined
                        ? props.onDismiss(item.taskRef.chatId, item.taskRef.deviceId)
                        : props.onDismiss(item.taskRef.chatId)
                    }
                  >
                    已阅 ✓
                  </button>
                </span>
              )
            })}
            {totalItems > 4 ? (
              <button
                type="button"
                className={styles.pendingChipMore}
                onClick={() => setExpanded(true)}
              >
                +{totalItems - 4}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {expanded ? (
        <div className={styles.pendingDrawer} data-testid="host-pending-confirmations-drawer">
          {activeDecisions.map(dec => {
            const projName = basename(dec.projectPath)
            const dKey = decisionKeyOf(dec)
            return (
              <div
                key={`dec:${dKey}`}
                className={styles.pendingRow}
                data-testid={`host-pending-decision-${dKey}`}
              >
                <div className={styles.pendingRowTop}>
                  {dec.isRemote === true || dec.deviceHostname !== undefined ? (
                    <span className={styles.remoteBadge}>[{dec.deviceHostname ?? dec.deviceId}]</span>
                  ) : null}
                  <span className={styles.pendingChipProj}>{projName}</span>
                  <strong className={styles.pendingRowTitle} title={dec.taskTitle}>
                    {dec.taskTitle}
                  </strong>
                  <span className={styles.pendingChipCat}>
                    {dec.kind === 'question' ? '待选选择卡' : '待审批'}
                  </span>
                </div>
                <div className={styles.pendingRowSummary}>{dec.summary}</div>
                <div className={styles.pendingRowActs}>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    disabled={props.disabled}
                    onClick={() => {
                      setExpanded(false)
                      props.onFocusDecision?.(dKey)
                    }}
                  >
                    {dec.kind === 'question' ? '去点选并提交回答' : '去审批'}
                  </button>
                  {props.onEnterTask !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() =>
                        dec.deviceId !== undefined
                          ? props.onEnterTask?.(dec.chatId, dec.projectPath, dec.deviceId)
                          : props.onEnterTask?.(dec.chatId, dec.projectPath)
                      }
                    >
                      进会话 ↗
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })}
          {items.map(item => {
            const projName = basename(item.taskRef.projectPath)
            const mergeableTask = localMergeableByChat.get(item.taskRef.chatId)
            const isMerging = mergingChatId === item.taskRef.chatId
            return (
              <div
                key={item.id}
                className={styles.pendingRow}
                data-testid={`host-pending-item-${item.taskRef.chatId}`}
              >
                <div className={styles.pendingRowTop}>
                  {item.taskRef.deviceHostname !== undefined || item.taskRef.deviceId !== undefined ? (
                    <span className={styles.remoteBadge}>
                      [{item.taskRef.deviceHostname ?? item.taskRef.deviceId}]
                    </span>
                  ) : null}
                  <span className={styles.pendingChipProj}>{projName}</span>
                  <strong className={styles.pendingRowTitle} title={item.taskRef.title}>
                    {item.taskRef.title}
                  </strong>
                  <span className={styles.pendingChipCat}>
                    {item.state === 'replied' ? '处理中' : CATEGORY_LABELS[item.category]}
                  </span>
                </div>
                <div className={styles.pendingRowSummary}>{item.summary}</div>
                <div className={styles.pendingRowActs}>
                  {mergeableTask !== undefined && props.onMergeLocalAndArchive !== undefined ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      data-testid={`host-pending-merge-local-${item.taskRef.chatId}`}
                      disabled={props.disabled === true || mergingChatId !== null}
                      onClick={() => {
                        setMergingChatId(item.taskRef.chatId)
                        void props
                          .onMergeLocalAndArchive!(
                            item.taskRef.chatId,
                            mergeableTask.autoMergeLocalStrategy,
                            item.taskRef.deviceId,
                          )
                          .finally(() => setMergingChatId(prev => (prev === item.taskRef.chatId ? null : prev)))
                      }}
                    >
                      {isMerging ? '合并中…' : '合并并归档'}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={
                      mergeableTask !== undefined && props.onMergeLocalAndArchive !== undefined
                        ? styles.btn
                        : `${styles.btn} ${styles.btnPrimary}`
                    }
                    disabled={props.disabled}
                    onClick={() => triggerQuickReply(item)}
                  >
                    ↩ 快速回复
                  </button>
                  {item.reportSeq !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() => {
                        setExpanded(false)
                        props.onLocateReport(item.reportSeq!)
                      }}
                    >
                      定位汇报 #{item.reportSeq}
                    </button>
                  ) : null}
                  {props.onEnterTask !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      onClick={() =>
                        item.taskRef.deviceId !== undefined
                          ? props.onEnterTask?.(
                              item.taskRef.chatId,
                              item.taskRef.projectPath,
                              item.taskRef.deviceId,
                            )
                          : props.onEnterTask?.(item.taskRef.chatId, item.taskRef.projectPath)
                      }
                    >
                      进会话 ↗
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={styles.btn}
                    style={{ marginLeft: 'auto' }}
                    title="已阅：直接关闭此待确认项，无需回复"
                    disabled={props.disabled}
                    onClick={() =>
                      item.taskRef.deviceId !== undefined
                        ? props.onDismiss(item.taskRef.chatId, item.taskRef.deviceId)
                        : props.onDismiss(item.taskRef.chatId)
                    }
                  >
                    已阅 ✓
                  </button>
                </div>
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
