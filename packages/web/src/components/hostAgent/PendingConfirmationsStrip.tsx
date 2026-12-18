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
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import {
  buildConfirmationReplyContext,
  classifyConfirmationQuickAction,
} from './HostAgentConfirmationActions'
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
  onPrefillReply?: (prompt: string, replyTo: HostAgentReplyContext) => void
  onDismiss: (chatId: string, targetDeviceId?: string) => void
  onMergeLocalAndArchive?: (
    chatId: string,
    strategy?: TaskLocalMergeStrategy,
    targetDeviceId?: string,
  ) => Promise<void>
  onApplyCopyAndArchive?: (chatId: string, targetDeviceId?: string) => Promise<void>
  onEnterTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
}

/**
 * 左栏顶部「待验收汇报」轻量锚点条：
 * - 仅展示来自子任务的待验收/待确认汇报（审批与选择卡由底部 `DecisionDeck` 统一承载，避免上下重复）；
 * - 支持「定位汇报」「快速回复」「合并并归档」与「已阅」一键关闭（折叠态 chip 与展开抽屉均可）。
 */
export function PendingConfirmationsStrip(props: PendingConfirmationsStripProps): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const [mergingChatId, setMergingChatId] = useState<string | null>(null)
  const [applyingChatId, setApplyingChatId] = useState<string | null>(null)

  const localMergeableByChat = useMemo(() => {
    const map = new Map<string, HostAgentTaskDigest>()
    for (const t of props.tasks ?? []) {
      const intent = t.taskIntent ?? 'execute'
      if (intent !== 'execute') continue
      if (t.deliveryMode === 'none') continue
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

  const copyApplyableByChat = useMemo(() => {
    const map = new Map<string, HostAgentTaskDigest>()
    for (const t of props.tasks ?? []) {
      const intent = t.taskIntent ?? 'execute'
      if (intent !== 'execute') continue
      if (
        t.workspaceMode === 'copy' &&
        (t.appliedCopyAt === undefined || t.hasUnappliedCopyChanges === true) &&
        t.hasUnappliedCopyChanges !== false
      ) {
        map.set(t.chatId, t)
      }
    }
    return map
  }, [props.tasks])

  const items = useMemo(() => {
    const active = props.confirmations.filter(
      c => c.state !== 'resolved' && c.category !== 'decision_needed',
    )
    if (!props.focusedProjectPath) return active
    const norm = normalizePath(props.focusedProjectPath)
    return active.filter(c => normalizePath(c.taskRef.projectPath) === norm)
  }, [props.confirmations, props.focusedProjectPath])

  if (items.length === 0) return null

  const pendingConfCount = items.filter(c => c.state === 'pending').length

  const triggerQuickReply = (item: HostAgentTaskConfirmation): void => {
    setExpanded(false)
    props.onQuickReply(buildConfirmationReplyContext(item))
  }

  const triggerPrefillReply = (item: HostAgentTaskConfirmation, prompt: string): void => {
    setExpanded(false)
    props.onPrefillReply?.(prompt, buildConfirmationReplyContext(item))
  }

  const headerTitle =
    pendingConfCount > 0
      ? `${pendingConfCount} 个任务待验收汇报`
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
            {items.slice(0, 4).map(item => {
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
            {items.length > 4 ? (
              <button
                type="button"
                className={styles.pendingChipMore}
                onClick={() => setExpanded(true)}
              >
                +{items.length - 4}
              </button>
            ) : null}
          </div>
        ) : null}
      </div>

      {expanded ? (
        <div className={styles.pendingDrawer} data-testid="host-pending-confirmations-drawer">
          {items.map(item => {
            const projName = basename(item.taskRef.projectPath)
            const mergeableTask = localMergeableByChat.get(item.taskRef.chatId)
            const copyApplyTask = copyApplyableByChat.get(item.taskRef.chatId)
            const isMerging = mergingChatId === item.taskRef.chatId
            const isApplying = applyingChatId === item.taskRef.chatId
            const quickAction = classifyConfirmationQuickAction(item)
            const hasPrimaryQuickAction =
              (mergeableTask !== undefined && props.onMergeLocalAndArchive !== undefined) ||
              (copyApplyTask !== undefined && props.onApplyCopyAndArchive !== undefined)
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
                  <CopyTaskIdButton taskId={item.taskRef.chatId} />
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
                  {copyApplyTask !== undefined && props.onApplyCopyAndArchive !== undefined ? (
                    <button
                      type="button"
                      className={`${styles.btn} ${styles.btnPrimary}`}
                      data-testid={`host-pending-apply-copy-${item.taskRef.chatId}`}
                      disabled={props.disabled === true || applyingChatId !== null || mergingChatId !== null}
                      onClick={() => {
                        setApplyingChatId(item.taskRef.chatId)
                        void props
                          .onApplyCopyAndArchive!(item.taskRef.chatId, item.taskRef.deviceId)
                          .finally(() => setApplyingChatId(prev => (prev === item.taskRef.chatId ? null : prev)))
                      }}
                    >
                      {isApplying ? '回写中…' : '回写并归档'}
                    </button>
                  ) : null}
                  {quickAction.kind === 'explicit' && props.onPrefillReply !== undefined ? (
                    <button
                      type="button"
                      className={styles.btn}
                      data-testid={`host-pending-prefill-${item.taskRef.chatId}`}
                      disabled={props.disabled}
                      title={`预填到输入框：${quickAction.prompt}`}
                      onClick={() => triggerPrefillReply(item, quickAction.prompt)}
                    >
                      预填：{quickAction.label}
                    </button>
                  ) : null}
                  <button
                    type="button"
                    className={
                      hasPrimaryQuickAction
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
