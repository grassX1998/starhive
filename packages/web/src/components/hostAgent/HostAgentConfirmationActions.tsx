import {
  NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES,
  type HostAgentReplyContext,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import styles from './HostAgentView.module.css'

export const DEFAULT_PLAN_PREFILL_PROMPT = '全部按推荐确认，按上述推荐方案推进。'

export type ConfirmationQuickAction =
  | { kind: 'none' }
  | { kind: 'explicit'; label: string; prompt: string }
  | { kind: 'plan_prefill_fallback'; label: string; prompt: string }

/** 判定单条待确认记录允许展示的快捷操作级别（Fail-Closed）。 */
export function classifyConfirmationQuickAction(
  item: HostAgentTaskConfirmation,
): ConfirmationQuickAction {
  if (item.state !== 'pending') return { kind: 'none' }
  if (item.tainted === true) return { kind: 'none' }
  if (NON_RECOMMENDABLE_CONFIRMATION_CATEGORIES.has(item.category)) return { kind: 'none' }
  if (
    item.category === 'plan_approval' &&
    (item.severity === 'high' || item.severity === 'critical')
  ) {
    return { kind: 'none' }
  }
  if (item.recommendedAction !== undefined) {
    return {
      kind: 'explicit',
      label: item.recommendedAction.label,
      prompt: item.recommendedAction.prompt,
    }
  }
  if (item.category === 'plan_approval' && item.severity === undefined) {
    return {
      kind: 'plan_prefill_fallback',
      label: '预填：全部按推荐确认',
      prompt: DEFAULT_PLAN_PREFILL_PROMPT,
    }
  }
  return { kind: 'none' }
}

/** 构造带完整 taskRef 与 confirmationId 的引用回复上下文（绝不兜底伪造 #1）。 */
export function buildConfirmationReplyContext(
  item: HostAgentTaskConfirmation,
  entrySeq?: number,
): HostAgentReplyContext {
  const seq = entrySeq ?? item.reportSeq
  return {
    ...(seq !== undefined ? { replyToSeq: seq } : {}),
    quotedExcerpt: item.summary.slice(0, 240),
    quotedRole: 'assistant',
    taskRef: item.taskRef,
    confirmationId: item.id,
  }
}

/** 从活跃任务卡片或预览构造引用回复上下文（无 reportSeq 时省略 replyToSeq，绝不兜底伪造 #1）。 */
export function buildTaskReplyContext(
  task: Pick<
    HostAgentTaskDigest,
    'chatId' | 'title' | 'projectPath' | 'branch' | 'deviceId' | 'deviceHostname' | 'blockedSummary'
  >,
  conf?: HostAgentTaskConfirmation,
): HostAgentReplyContext {
  return {
    ...(conf?.reportSeq !== undefined ? { replyToSeq: conf.reportSeq } : {}),
    quotedExcerpt: (conf?.summary ?? task.blockedSummary ?? task.title).slice(0, 240),
    quotedRole: 'assistant',
    taskRef: {
      chatId: task.chatId,
      title: task.title,
      projectPath: task.projectPath,
      ...(task.branch !== undefined ? { branch: task.branch } : {}),
      ...(task.deviceId !== undefined ? { deviceId: task.deviceId } : {}),
      ...(task.deviceHostname !== undefined ? { deviceHostname: task.deviceHostname } : {}),
    },
    ...(conf !== undefined ? { confirmationId: conf.id } : {}),
  }
}

export interface HostAgentConfirmationActionsBundle {
  items: readonly HostAgentTaskConfirmation[]
  /** 已入队等待执行的 confirmationId 集合（用于按钮切「已排队」防连点）。 */
  queuedIds?: ReadonlySet<string>
  onSend: (prompt: string, replyTo: HostAgentReplyContext) => Promise<boolean> | void
  onPrefill: (prompt: string, replyTo: HostAgentReplyContext) => void
}

export interface HostAgentConfirmationActionsProps {
  entry: Extract<HostAgentTranscriptEntry, { kind: 'assistant' }>
  bundle: HostAgentConfirmationActionsBundle
  /** 控制「编辑 / 预填」按钮禁用（仅离线/未就绪时禁用，不受 isRunning 限制）。 */
  disabled: boolean
  /** 控制一键直发按钮禁用（未传时回落为 disabled；运行中且不支持队列时禁用）。 */
  sendDisabled?: boolean
}

/**
 * 汇报消息底部的「按推荐确认」快捷操作栏：
 * - 仅绑定 `reportSeq === entry.seq` 且为 `pending`、非污点、非高危/阻塞类的条目；
 * - 显式声明 `recommendedAction` 时提供一键直发主按钮 + 辅助「编辑」预填按钮；
 * - 普通无声明 `plan_approval` 仅提供次级预填按钮（不直发）；
 * - 单条消息绑定多条待确认项时逐项标注任务名，防止误触串线。
 */
export function HostAgentConfirmationActions(
  props: HostAgentConfirmationActionsProps,
): ReactNode {
  const [sendingId, setSendingId] = useState<string | null>(null)
  const matched = props.bundle.items
    .filter(item => item.reportSeq === props.entry.seq)
    .map(item => ({ item, action: classifyConfirmationQuickAction(item) }))
    .filter(
      (x): x is {
        item: HostAgentTaskConfirmation
        action: Exclude<ConfirmationQuickAction, { kind: 'none' }>
      } => x.action.kind !== 'none',
    )

  if (matched.length === 0) return null

  const showTaskLabel = matched.length > 1
  const directSendDisabled = props.sendDisabled ?? props.disabled
  const isSendBusy = directSendDisabled || sendingId !== null

  return (
    <div
      className={styles.confirmActionsBar}
      data-testid={`host-confirm-actions-${props.entry.seq}`}
    >
      {matched.map(({ item, action }) => {
        const replyTo = buildConfirmationReplyContext(item, props.entry.seq)
        const isSendingThis = sendingId === item.id
        const isQueued = props.bundle.queuedIds?.has(item.id) === true
        return (
          <div
            key={item.id}
            className={styles.confirmActionRow}
            data-testid={`host-confirm-action-item-${item.taskRef.chatId}`}
          >
            {showTaskLabel ? (
              <span className={styles.confirmActionTask} title={item.taskRef.title}>
                <span className={styles.relatedTaskProj}>{basename(item.taskRef.projectPath)}</span>
                <span className={styles.confirmActionTaskTitle}>{item.taskRef.title}</span>
              </span>
            ) : null}
            <div className={styles.confirmActionBtns}>
              {action.kind === 'explicit' ? (
                <>
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnPrimary}`}
                    data-testid={`host-confirm-send-${item.taskRef.chatId}`}
                    data-queued={isQueued ? 'true' : undefined}
                    disabled={isSendBusy || isQueued}
                    title={isQueued ? '已加入排队，当前轮结束后自动发送' : `发送：${action.prompt}`}
                    onClick={() => {
                      if (isQueued) return
                      setSendingId(item.id)
                      void Promise.resolve(props.bundle.onSend(action.prompt, replyTo)).finally(
                        () => setSendingId(prev => (prev === item.id ? null : prev)),
                      )
                    }}
                  >
                    {isSendingThis ? '发送中…' : isQueued ? '已排队' : `✓ ${action.label}`}
                  </button>
                  <button
                    type="button"
                    className={styles.btn}
                    data-testid={`host-confirm-edit-${item.taskRef.chatId}`}
                    disabled={props.disabled}
                    title="预填到输入框编辑后再发送"
                    onClick={() => props.bundle.onPrefill(action.prompt, replyTo)}
                  >
                    编辑
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  className={styles.btn}
                  data-testid={`host-confirm-prefill-${item.taskRef.chatId}`}
                  disabled={props.disabled}
                  title={`预填到输入框：${action.prompt}`}
                  onClick={() => props.bundle.onPrefill(action.prompt, replyTo)}
                >
                  {action.label}
                </button>
              )}
            </div>
          </div>
        )
      })}
    </div>
  )
}
