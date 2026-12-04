import type {
  ChatApprovalDecision,
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename, KIND_LABEL } from '../../copy'
import { DecisionCardItem, decisionKeyOf } from './DecisionCardItem'
import styles from './HostWorkspace.module.css'
import {
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf,
  taskBackgroundDetail,
  taskPrimaryStatus,
} from './taskDigestStatus'

export interface HostCanvasTaskPreviewProps {
  task: HostAgentTaskDigest | undefined
  decisions: readonly HostAgentPendingDecision[]
  confirmation: HostAgentTaskConfirmation | undefined
  disabled: boolean
  onFocusDecision: (decisionKey: string) => void
  onAnswerApproval?: (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
  ) => Promise<boolean>
  onAnswerQuestion?: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
  ) => Promise<boolean>
  onCancelQuestion?: (chatId: string, requestId: string) => Promise<boolean>
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string) => void
}

/**
 * 右侧画布单预览：当前选中任务的运行与交付态势预览。
 * 当任务存在待决策选择卡片或审批时，直接原地渲染完整可交互的 DecisionCardItem（含选项勾选、自定义输入与「提交回答」按钮）。
 */
export function HostCanvasTaskPreview(props: HostCanvasTaskPreviewProps): ReactNode {
  const { task, decisions, confirmation, disabled } = props
  const [busyDecisionKey, setBusyDecisionKey] = useState<string | null>(null)
  const [resolvedFeedback, setResolvedFeedback] = useState<string | null>(null)

  if (task === undefined) {
    return (
      <div className={styles.docShell}>
        <div className={styles.emptyCard}>该任务已归档或不在当前活跃列表中。</div>
      </div>
    )
  }

  const firstDecision = decisions[0]
  const status = taskPrimaryStatus(task, confirmation?.state === 'pending')
  const primaryLabel = primaryBadgeLabel(task, status, confirmation)
  const confBadgeLabel = secondaryConfirmationBadgeOf(status, confirmation)
  const bgDetail = taskBackgroundDetail(task)
  const ciBadge = secondaryCiBadgeOf(task)

  return (
    <div className={styles.docShell} data-testid={`host-canvas-task-${task.chatId}`}>
      <div className={styles.docHead}>
        <div>
          <h2 className={styles.docTitle}>{task.title}</h2>
          <div className={styles.docSub}>
            <span
              className={`${styles.pill} ${
                status === 'running'
                  ? styles.pillRun
                  : status === 'subrunning'
                    ? styles.pillSubRun
                    : status === 'auto_merging'
                      ? styles.pillAutoMerge
                      : status === 'merged'
                        ? styles.pillOk
                        : status === 'blocked' || status === 'unconfirmed'
                          ? styles.pillWarn
                          : ''
              }`}
              title={bgDetail}
            >
              {primaryLabel}
            </span>
            {confBadgeLabel !== null ? (
              <span
                data-testid={`host-canvas-task-conf-${task.chatId}`}
                className={`${styles.pill} ${styles.pillWarn}`}
                title={confirmation?.summary}
              >
                {confBadgeLabel}
              </span>
            ) : null}
            <span className={styles.pill}>{basename(task.projectPath)}</span>
            <span className={styles.pill}>{KIND_LABEL[task.engine] ?? task.engine}</span>
            {task.branch ? <span className={styles.codeInline}>{task.branch}</span> : null}
            {task.prNumber !== undefined ? (
              <span className={`${styles.pill} ${task.prState === 'merged' ? styles.pillOk : ''}`}>
                PR #{task.prNumber} · {task.prDraft ? 'draft' : (task.prState ?? 'open')}
              </span>
            ) : null}
            {ciBadge !== null ? (
              <span
                className={`${styles.pill} ${
                  ciBadge.tone === 'err'
                    ? styles.pillErr
                    : ciBadge.tone === 'run'
                      ? styles.pillRun
                      : ciBadge.tone === 'ok'
                        ? styles.pillOk
                        : ''
                }`}
              >
                {ciBadge.label}
              </span>
            ) : null}
          </div>
        </div>
        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
          {firstDecision !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnWarn}`}
              onClick={() => props.onFocusDecision(decisionKeyOf(firstDecision))}
            >
              左侧定位卡片
            </button>
          ) : null}
          {confirmation?.reportSeq !== undefined && props.onLocateReport !== undefined ? (
            <button
              type="button"
              className={styles.btn}
              onClick={() => props.onLocateReport?.(confirmation.reportSeq!)}
            >
              定位汇报
            </button>
          ) : null}
          {props.onQuickReplyTask !== undefined ? (
            <button
              type="button"
              className={styles.btn}
              onClick={() =>
                props.onQuickReplyTask?.({
                  replyToSeq: confirmation?.reportSeq ?? 1,
                  quotedExcerpt: (confirmation?.summary ?? task.blockedSummary ?? task.title).slice(
                    0,
                    240,
                  ),
                  quotedRole: 'assistant',
                  taskRef: {
                    chatId: task.chatId,
                    title: task.title,
                    projectPath: task.projectPath,
                    ...(task.branch !== undefined ? { branch: task.branch } : {}),
                  },
                  ...(confirmation !== undefined ? { confirmationId: confirmation.id } : {}),
                })
              }
            >
              ↩ 引用回复
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPri}`}
            onClick={() => props.onEnterTask(task.chatId, task.projectPath)}
          >
            进入任务会话 ↗
          </button>
        </div>
      </div>

      <div className={styles.docSec}>
        <h4 className={styles.docSecTitle}>运行与交付态势（只读预览 · 不切离 Host Agent）</h4>
        <p className={styles.docText}>
          所属项目：<code>{task.projectPath}</code> · 当前轮次状态：{task.turnState}
          {bgDetail !== undefined ? ` · ${bgDetail}` : ''}
          {task.deliveryPhase ? ` · 交付阶段：${task.deliveryPhase}` : ''}
          {task.autoMerge === true && task.prDraft !== true && task.prState !== 'merged'
            ? ' · 已开启自动合并'
            : ''}
        </p>
        {resolvedFeedback !== null ? (
          <div className={styles.pillOk} role="status" style={{ marginTop: 8, padding: '6px 10px', borderRadius: 6 }}>
            ✓ {resolvedFeedback}
          </div>
        ) : null}
      </div>

      {decisions.length > 0 ? (
        <div className={styles.docSec} data-testid="host-canvas-task-decisions">
          <h4 className={styles.docSecTitle}>
            待确认选择卡 / 审批（{decisions.length}）· 可直接在此提交回答
          </h4>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {decisions.map(dec => {
              const dKey = decisionKeyOf(dec)
              return (
                <DecisionCardItem
                  key={dKey}
                  item={dec}
                  wide
                  busy={busyDecisionKey === dKey}
                  disabled={disabled}
                  onOpenTask={props.onEnterTask}
                  onAnswerApproval={async (choice, msg) => {
                    if (!props.onAnswerApproval) return
                    setBusyDecisionKey(dKey)
                    try {
                      const ok = await props.onAnswerApproval(dec.chatId, dec.requestId, choice, msg)
                      if (ok) {
                        setResolvedFeedback(
                          choice === 'reject'
                            ? `已拒绝「${dec.taskTitle}」的审批请求`
                            : `已将审批决定转发至「${dec.taskTitle}」`,
                        )
                      }
                    } finally {
                      setBusyDecisionKey(null)
                    }
                  }}
                  onAnswerQuestion={async answers => {
                    if (!props.onAnswerQuestion) return
                    setBusyDecisionKey(dKey)
                    try {
                      const ok = await props.onAnswerQuestion(dec.chatId, dec.requestId, answers)
                      if (ok) {
                        setResolvedFeedback(`已提交回答至「${dec.taskTitle}」，状态将自动收敛`)
                      }
                    } finally {
                      setBusyDecisionKey(null)
                    }
                  }}
                  onCancelQuestion={async () => {
                    if (!props.onCancelQuestion) return
                    setBusyDecisionKey(dKey)
                    try {
                      const ok = await props.onCancelQuestion(dec.chatId, dec.requestId)
                      if (ok) {
                        setResolvedFeedback(`已跳过「${dec.taskTitle}」的提问`)
                      }
                    } finally {
                      setBusyDecisionKey(null)
                    }
                  }}
                />
              )
            })}
          </div>
        </div>
      ) : task.blockedSummary ? (
        <div className={styles.docSec}>
          <div className={styles.blockedBox}>
            {task.blockedKind === 'approval' ? '等待审批：' : '等待提问作答：'}
            {task.blockedSummary}
          </div>
        </div>
      ) : confirmation !== undefined ? (
        <div className={styles.docSec}>
          <div className={styles.blockedBox}>待确认摘要：{confirmation.summary}</div>
        </div>
      ) : null}
    </div>
  )
}
