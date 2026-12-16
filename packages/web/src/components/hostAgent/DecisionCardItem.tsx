import {
  DEFAULT_ENGINE,
  ENGINE_NAMES,
  type ChatApprovalDecision,
  type ChatQuestion,
  type EngineName,
  type HostAgentPendingDecision,
} from '@starhive/protocol'
import type { HostProposal } from '../../conn/legacyProposalTypes'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { KIND_LABEL, basename } from '../../copy'
import {
  classifyApprovalRisk,
  DECISION_HOTKEY,
  RISK_LABEL,
  type ApprovalRiskLevel,
} from '../chat/ApprovalBar'
import { MarkdownView } from '../chat/MarkdownView'
import styles from './DecisionDeck.module.css'
import {
  DecisionQuestionForm,
  resolveDecisionQuestions,
  useAlignedScrollBody,
} from './DecisionQuestionForm'
import { buildProposalHostAdvicePrompt, proposalActionMode } from './proposalActionMode'

export type ResolvedDecisionSource = 'host' | 'subtask'

export interface ResolvedConfirmationItem {
  id: string
  kind: 'approval' | 'question' | 'proposal'
  title: string
  summary: string
  chatId?: string
  projectPath?: string
  branch?: string
  source: ResolvedDecisionSource
  resolutionText: string
  resolvedAt: string
}

const APPROVAL_KIND_LABEL: Record<string, string> = {
  command: 'Shell 命令',
  file: '文件访问',
  edit: '文件修改',
  plan: '计划确认',
  tool: '工具调用',
  other: '操作审批',
}

const APPROVAL_CHOICE_LABEL: Record<ChatApprovalDecision, string> = {
  once: '允许本次',
  session: '本会话信任',
  reject: '拒绝',
}

const ENGINES: readonly EngineName[] = ENGINE_NAMES

export function decisionKeyOf(item: Pick<HostAgentPendingDecision, 'chatId' | 'requestId'>): string {
  return `${item.chatId}:${item.requestId}`
}

function buildAdvicePrompt(
  item: HostAgentPendingDecision,
  questions: readonly ChatQuestion[] | null,
): string {
  if (item.kind === 'approval') {
    const detail = item.command ?? item.target ?? item.summary
    return `帮我评估任务「${item.taskTitle}」的审批请求是否安全、是否建议放行：${detail}`
  }
  const qs = questions !== null ? questions.map(q => q.question).join(' / ') : item.summary
  return `帮我结合最新改动与进度，分析任务「${item.taskTitle}」的提问该怎么选：${qs}`
}

function formatShortClock(iso: string): string {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ''
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

export function decisionRiskOf(item: HostAgentPendingDecision): ApprovalRiskLevel | null {
  if (item.kind !== 'approval') return null
  return classifyApprovalRisk({
    kind: item.approvalKind ?? 'other',
    command: item.command,
    target: item.target,
    summary: item.summary,
  })
}

export interface DecisionCardProps {
  item: HostAgentPendingDecision
  busy: boolean
  disabled: boolean
  wide?: boolean
  inDeck?: boolean
  highlighted?: boolean
  /** 当卡片为当前快捷键焦点时展示快捷键提示（单卡或唯一卡）。 */
  hotkeyActive?: boolean
  /** 队列中有多条卡片时在提示中补充 ←/→ 切换提示。 */
  hasMultiple?: boolean
  triggerRejectSeq?: number
  onAnswerApproval: (decision: ChatApprovalDecision, message?: string) => Promise<void>
  onAnswerQuestion: (answers: Record<string, string[]>) => Promise<void>
  onCancelQuestion: () => Promise<void>
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onInspectTask?: (chatId: string) => void
  onAskHostAdvice?: (prefillText: string) => void
}

/** 单条待拍板（审批 / 提问）的独立交互卡片。 */
export function DecisionCardItem(props: DecisionCardProps): ReactNode {
  const { item, busy, disabled } = props
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectNote, setRejectNote] = useState('')
  const rejectInputRef = useRef<HTMLInputElement>(null)
  const lastRejectSeqRef = useRef(0)

  useEffect(() => {
    const seq = props.triggerRejectSeq ?? 0
    if (seq <= 0 || seq === lastRejectSeqRef.current) return
    lastRejectSeqRef.current = seq
    if (item.kind === 'approval') {
      setRejectOpen(true)
      window.setTimeout(() => rejectInputRef.current?.focus(), 10)
    }
  }, [item.kind, props.triggerRejectSeq])
  const alignedApprovalBody = useAlignedScrollBody(
    `${item.requestId}:${rejectOpen ? '1' : '0'}:${item.command ?? item.target ?? ''}`,
  )

  const questions = item.kind === 'question' ? resolveDecisionQuestions(item) : null
  const risk = decisionRiskOf(item)
  const isBusy = disabled || busy
  const legacyPartialMulti =
    item.kind === 'question' &&
    item.multiQuestion === true &&
    (item.questions === undefined || item.questions.length === 0)

  const metaBar = (
    <div className={styles.meta}>
      <span
        className={`${styles.kindBadge} ${item.kind === 'approval' ? styles.kindApproval : styles.kindQuestion}`}
      >
        {item.kind === 'approval' ? '审批' : '选择卡'}
      </span>
      {risk !== null ? (
        <span
          className={`${styles.riskBadge} ${
            risk === 'high' ? styles.riskHigh : risk === 'medium' ? styles.riskMedium : styles.riskLow
          }`}
          data-testid={`decision-risk-${decisionKeyOf(item)}`}
        >
          {RISK_LABEL[risk]}
        </span>
      ) : null}
      {busy || props.inDeck !== true ? (
        <span className={`${styles.statePill} ${busy ? styles.stateSubmitting : styles.statePending}`}>
          {busy ? '提交中…' : '待确认'}
        </span>
      ) : null}
      {item.isRemote === true || item.deviceHostname !== undefined ? (
        <span
          className={styles.remoteBadge}
          data-testid={`decision-remote-badge-${item.chatId}`}
          title={`远端设备：${item.deviceHostname ?? item.deviceId ?? ''}`}
        >
          [{item.deviceHostname ?? item.deviceId}]
        </span>
      ) : null}
      <span className={styles.projectPill} title={item.projectPath}>
        {basename(item.projectPath)}
      </span>
      {item.parentTaskTitle !== undefined || item.parentTaskId !== undefined ? (
        <span
          className={styles.projectPill}
          data-testid={`decision-mission-badge-${item.chatId}`}
          title={`所属 Mission：${item.parentTaskTitle ?? item.parentTaskId}`}
        >
          Mission · {item.parentTaskTitle ?? item.parentTaskId}
        </span>
      ) : null}
      <div className={styles.identity}>
        <span className={styles.taskName} title={item.taskTitle}>
          {item.taskTitle}
        </span>
        {item.branch ? (
          <span className={styles.taskBranch} title={item.branch}>
            {item.branch}
          </span>
        ) : null}
      </div>
      <div className={styles.metaActions}>
        {props.onAskHostAdvice !== undefined ? (
          <button
            type="button"
            className={styles.linkBtn}
            disabled={disabled}
            onClick={() => props.onAskHostAdvice?.(buildAdvicePrompt(item, questions))}
          >
            问建议
          </button>
        ) : null}
        {props.wide === true && props.onInspectTask !== undefined ? (
          <button
            type="button"
            className={styles.linkBtn}
            onClick={() => props.onInspectTask?.(item.chatId)}
          >
            预览
          </button>
        ) : null}
        {props.onOpenTask !== undefined ? (
          <button
            type="button"
            className={styles.linkBtn}
            title="切换到该子任务会话"
            onClick={() =>
              item.deviceId !== undefined
                ? props.onOpenTask?.(item.chatId, item.projectPath, item.deviceId)
                : props.onOpenTask?.(item.chatId, item.projectPath)
            }
          >
            {props.wide === true ? '查看会话 ↗' : '会话 ↗'}
          </button>
        ) : null}
      </div>
    </div>
  )

  if (item.kind === 'approval') {
    const choices: readonly ChatApprovalDecision[] =
      item.choices !== undefined && item.choices.length > 0
        ? item.choices
        : (['once', 'session', 'reject'] as const)
    const preview = item.command ?? item.target
    const kindLabel =
      (item.approvalKind !== undefined ? APPROVAL_KIND_LABEL[item.approvalKind] : undefined) ??
      item.tool ??
      '操作审批'

    const effectiveRisk: ApprovalRiskLevel = risk ?? 'medium'
    const riskCardClass =
      effectiveRisk === 'high'
        ? styles.cardRiskHigh
        : effectiveRisk === 'medium'
          ? styles.cardRiskMedium
          : styles.cardRiskLow
    const kbdHint =
      effectiveRisk === 'high'
        ? `高风险已禁用 Y/A 快捷放行${choices.includes('reject') ? ` · ${DECISION_HOTKEY.reject} 拒绝` : ''}`
        : choices.map(c => `${DECISION_HOTKEY[c]} ${APPROVAL_CHOICE_LABEL[c]}`).join(' · ')
    const navHint = props.hasMultiple === true ? ' · ←/→ 切换' : ''

    return (
      <div
        className={`${styles.cardItem} ${riskCardClass ?? ''} ${props.highlighted ? styles.cardItemFlash : ''}`}
        data-risk={effectiveRisk}
        data-testid={`decision-card-${decisionKeyOf(item)}`}
      >
        {metaBar}
        <div
          ref={alignedApprovalBody.ref}
          className={styles.body}
          style={
            alignedApprovalBody.paddingRight !== undefined
              ? { paddingRight: alignedApprovalBody.paddingRight }
              : undefined
          }
        >
          <div>
            <div className={styles.qTitle}>{item.summary}</div>
            <div className={styles.qSub}>请求类型：{kindLabel}</div>
          </div>
          {preview !== undefined && preview.length > 0 ? (
            <pre className={styles.codePreview}>{preview}</pre>
          ) : null}
          {rejectOpen ? (
            <input
              ref={rejectInputRef}
              aria-label={`拒绝说明 ${item.taskTitle}`}
              className={styles.textInput}
              placeholder="可选：告诉子任务拒绝原因或替代指令…"
              value={rejectNote}
              disabled={isBusy}
              onChange={e => setRejectNote(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  const note = rejectNote.trim()
                  void props
                    .onAnswerApproval('reject', note.length > 0 ? note : undefined)
                    .then(() => {
                      setRejectOpen(false)
                      setRejectNote('')
                    })
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setRejectOpen(false)
                }
              }}
            />
          ) : null}
        </div>
        <div className={styles.foot}>
          {choices.includes('reject') ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnDanger}`}
              title={`${APPROVAL_CHOICE_LABEL.reject}（快捷键 ${DECISION_HOTKEY.reject}）`}
              disabled={isBusy}
              onClick={() => {
                if (!rejectOpen) {
                  setRejectOpen(true)
                  window.setTimeout(() => rejectInputRef.current?.focus(), 10)
                  return
                }
                const note = rejectNote.trim()
                void props
                  .onAnswerApproval('reject', note.length > 0 ? note : undefined)
                  .then(() => {
                    setRejectOpen(false)
                    setRejectNote('')
                  })
              }}
            >
              {rejectOpen ? '确认拒绝' : APPROVAL_CHOICE_LABEL.reject}
            </button>
          ) : null}
          <span className={styles.footHint} data-testid={`decision-kbd-hint-${decisionKeyOf(item)}`}>
            {props.hotkeyActive === true && !disabled ? `快捷键：${kbdHint}${navHint}` : ''}
          </span>
          {choices.includes('session') ? (
            <button
              type="button"
              className={styles.btn}
              title={
                effectiveRisk === 'high'
                  ? `${APPROVAL_CHOICE_LABEL.session}（高风险操作请手动点击确认）`
                  : `${APPROVAL_CHOICE_LABEL.session}（快捷键 ${DECISION_HOTKEY.session}）`
              }
              disabled={isBusy}
              onClick={() => void props.onAnswerApproval('session')}
            >
              {APPROVAL_CHOICE_LABEL.session}
            </button>
          ) : null}
          {choices.includes('once') ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnPri}`}
              title={
                effectiveRisk === 'high'
                  ? `${APPROVAL_CHOICE_LABEL.once}（高风险操作请手动点击确认）`
                  : `${APPROVAL_CHOICE_LABEL.once}（快捷键 ${DECISION_HOTKEY.once}）`
              }
              disabled={isBusy}
              onClick={() => void props.onAnswerApproval('once')}
            >
              {APPROVAL_CHOICE_LABEL.once}
            </button>
          ) : null}
        </div>
      </div>
    )
  }

  return (
    <div
      className={`${styles.cardItem} ${props.highlighted ? styles.cardItemFlash : ''}`}
      data-testid={`decision-card-${decisionKeyOf(item)}`}
    >
      {metaBar}
      {legacyPartialMulti ? (
        <div className={styles.legacyHint}>
          旧版节点仅返回首题摘要，可直接在此提交回答，或点击「会话 ↗」查看完整多题。
        </div>
      ) : null}
      <DecisionQuestionForm
        key={decisionKeyOf(item)}
        item={item}
        questions={questions!}
        busy={isBusy}
        onSubmit={props.onAnswerQuestion}
        onCancel={props.onCancelQuestion}
      />
    </div>
  )
}

export interface ProposalCardItemProps {
  proposal: HostProposal
  busy: boolean
  disabled: boolean
  inDeck?: boolean
  triggerRejectSeq?: number
  onInspectProposal?: (proposalId: string) => void
  onAskHostAdvice?: (prefillText: string) => void
  onApprove: (engine?: EngineName) => Promise<void>
  onReject: (opts: { reason?: string; dismissPermanently: boolean }) => Promise<void>
}

/** 单条待审自动化提案的独立交互卡片。 */
export function ProposalCardItem(props: ProposalCardItemProps): ReactNode {
  const { proposal: prop, busy, disabled } = props
  const [engine, setEngine] = useState<EngineName>(prop.suggestedEngine ?? DEFAULT_ENGINE)
  const [rejectOpen, setRejectOpen] = useState(false)
  const [rejectReason, setRejectReason] = useState('')
  const [dismissPermanently, setDismissPermanently] = useState(true)
  const rejectInputRef = useRef<HTMLInputElement>(null)
  const lastRejectSeqRef = useRef(0)
  const alignedProposalBody = useAlignedScrollBody(
    `${prop.id}:${prop.affectedFiles.length}:${rejectOpen ? '1' : '0'}`,
  )
  const isBusy = disabled || busy
  const actionMode = proposalActionMode(prop)
  const isUpsertFlow = prop.applyAction === 'upsert_flow'
  const showEngineSelect = !isUpsertFlow
  const primaryLabel = isUpsertFlow
    ? '一键创建流程'
    : actionMode === 'device_task'
          ? '派发设备运维任务'
          : '确认派发执行'

  useEffect(() => {
    const seq = props.triggerRejectSeq ?? 0
    if (seq <= 0 || seq === lastRejectSeqRef.current) return
    lastRejectSeqRef.current = seq
    setRejectOpen(true)
    window.setTimeout(() => rejectInputRef.current?.focus(), 10)
  }, [props.triggerRejectSeq])

  const submitReject = (): void => {
    const reason = rejectReason.trim()
    void props
      .onReject({
        ...(reason.length > 0 ? { reason } : {}),
        dismissPermanently,
      })
      .then(() => {
        setRejectOpen(false)
        setRejectReason('')
      })
  }

  return (
    <div className={styles.cardItem} data-testid={`proposal-card-${prop.id}`}>
      <div className={styles.meta}>
        <span className={`${styles.kindBadge} ${styles.kindProposal}`}>
          提案 · {prop.category}
        </span>
        {actionMode === 'device_task' ? (
          <span
            className={styles.projectPill}
            data-testid={`proposal-scope-badge-${prop.id}`}
          >
            设备级
          </span>
        ) : null}
        {busy || props.inDeck !== true ? (
          <span className={`${styles.statePill} ${busy ? styles.stateSubmitting : styles.statePending}`}>
            {busy ? '处理中…' : '待审阅'}
          </span>
        ) : null}
        <div className={styles.identity}>
          <span className={styles.taskName} title={prop.title}>
            {prop.title}
          </span>
        </div>
        {props.onInspectProposal !== undefined ? (
          <div className={styles.metaActions}>
            <button
              type="button"
              className={styles.linkBtn}
              onClick={() => props.onInspectProposal?.(prop.id)}
            >
              完整方案
            </button>
          </div>
        ) : null}
      </div>
      <div
        ref={alignedProposalBody.ref}
        className={styles.body}
        style={
          alignedProposalBody.paddingRight !== undefined
            ? { paddingRight: alignedProposalBody.paddingRight }
            : undefined
        }
      >
        <div className={styles.mdSummary}>
          <MarkdownView text={prop.summary} />
        </div>
        {prop.affectedFiles.length > 0 ? (
          <pre className={styles.codePreview}>涉及文件：{prop.affectedFiles.join(', ')}</pre>
        ) : null}
        {rejectOpen ? (
          <div className={styles.rejectBox}>
            <input
              ref={rejectInputRef}
              aria-label={`驳回说明 ${prop.title}`}
              className={styles.textInput}
              placeholder="可选：填写驳回原因或改进建议…"
              value={rejectReason}
              disabled={isBusy}
              onChange={e => setRejectReason(e.target.value)}
              onKeyDown={e => {
                if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  submitReject()
                } else if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setRejectOpen(false)
                }
              }}
            />
            <label className={styles.rejectCheck}>
              <input
                type="checkbox"
                checked={dismissPermanently}
                disabled={isBusy}
                onChange={e => setDismissPermanently(e.target.checked)}
              />
              <span>永久忽略同类提案（默认勾选，取消则仅临时忽略）</span>
            </label>
          </div>
        ) : null}
      </div>
      <div className={styles.foot}>
        <button
          type="button"
          className={`${styles.btn} ${styles.btnDanger}`}
          disabled={isBusy}
          onClick={() => {
            if (!rejectOpen) {
              setRejectOpen(true)
              window.setTimeout(() => rejectInputRef.current?.focus(), 10)
              return
            }
            submitReject()
          }}
        >
          {rejectOpen ? '确认驳回' : '驳回'}
        </button>
        {rejectOpen ? (
          <button
            type="button"
            className={styles.btn}
            disabled={isBusy}
            onClick={() => setRejectOpen(false)}
          >
            取消
          </button>
        ) : null}
        {showEngineSelect ? (
          <select
            aria-label="选择提案执行引擎"
            className={styles.selectCompact}
            value={engine}
            disabled={isBusy}
            onChange={e => setEngine(e.target.value as EngineName)}
          >
            {ENGINES.map(eng => (
              <option key={eng} value={eng}>
                {KIND_LABEL[eng]}
              </option>
            ))}
          </select>
        ) : null}
        {actionMode === 'device_task' && props.onAskHostAdvice !== undefined ? (
          <button
            type="button"
            className={styles.btn}
            style={{ marginLeft: 'auto' }}
            disabled={isBusy}
            onClick={() => props.onAskHostAdvice?.(buildProposalHostAdvicePrompt(prop))}
          >
            转交 Host 诊断
          </button>
        ) : null}
        <button
          type="button"
          className={`${styles.btn} ${styles.btnPri}`}
          style={
            actionMode === 'device_task' && props.onAskHostAdvice !== undefined
              ? undefined
              : { marginLeft: 'auto' }
          }
          disabled={isBusy}
          onClick={() => void props.onApprove(showEngineSelect ? engine : undefined)}
        >
          {primaryLabel}
        </button>
      </div>
    </div>
  )
}

/** 已处理交互卡片（区分在 Host 批复与在子任务会话中已同步处理）。 */
export function ResolvedCardItem({
  item,
  onOpenTask,
}: {
  item: ResolvedConfirmationItem
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
}): ReactNode {
  const kindLabel = item.kind === 'approval' ? '审批' : item.kind === 'question' ? '提问' : '提案'
  return (
    <div className={`${styles.cardItem} ${styles.cardResolved}`} data-testid={`resolved-card-${item.id}`}>
      <div className={styles.resolvedRow}>
        <span className={styles.resolvedCheck} aria-hidden="true">
          ✓
        </span>
        <span className={`${styles.kindBadge} ${styles.kindResolved}`}>{kindLabel}</span>
        <span className={styles.taskName} title={item.title}>
          {item.title}
        </span>
        <span
          className={`${styles.statePill} ${
            item.source === 'subtask' ? styles.stateSubtask : styles.stateResolved
          }`}
        >
          {item.source === 'subtask' ? '子任务已处理' : 'Host 已批复'}
        </span>
        <span className={styles.resolvedTime}>{formatShortClock(item.resolvedAt)}</span>
      </div>
      <div className={styles.resolvedDesc}>
        <span>{item.resolutionText}</span>
        {item.chatId !== undefined && item.projectPath !== undefined && onOpenTask !== undefined ? (
          <button
            type="button"
            className={styles.linkBtn}
            style={{ marginLeft: 'auto' }}
            onClick={() => onOpenTask(item.chatId!, item.projectPath!)}
          >
            会话 ↗
          </button>
        ) : null}
      </div>
    </div>
  )
}
