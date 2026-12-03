import type {
  ChatApprovalDecision,
  ChatQuestion,
  EngineName,
  HostAgentPendingDecision,
  HostProposal,
} from '@starhive/protocol'
import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import styles from './DecisionDeck.module.css'
import { DecisionQuestionForm, resolveDecisionQuestions } from './DecisionQuestionForm'

export interface DecisionDeckProps {
  decisions: readonly HostAgentPendingDecision[]
  proposals: readonly HostProposal[]
  disabled: boolean
  wide?: boolean
  focusedDecisionKey?: { key: string; seq: number } | null
  onAnswerApproval: (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
  ) => Promise<boolean>
  onAnswerQuestion: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
  ) => Promise<boolean>
  onCancelQuestion: (chatId: string, requestId: string) => Promise<boolean>
  onApproveProposal: (
    proposalId: string,
    options: { userNote?: string; engine?: EngineName },
  ) => Promise<void>
  onRejectProposal: (
    proposalId: string,
    options: { reason?: string; dismissPermanently: boolean },
  ) => Promise<void>
  onOpenTask?: (chatId: string, projectPath: string) => void
  onInspectTask?: (chatId: string) => void
  onInspectProposal?: (proposalId: string) => void
  onAskHostAdvice?: (prefillText: string) => void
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

const ENGINES: readonly EngineName[] = ['claude', 'codex', 'opencode', 'agy']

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

export function DecisionDeck(props: DecisionDeckProps): ReactNode {
  const pendingProposals = useMemo(
    () => props.proposals.filter(p => p.status === 'pending'),
    [props.proposals],
  )
  const [activeTab, setActiveTab] = useState<'decisions' | 'proposals'>('decisions')
  const [decisionIdx, setDecisionIdx] = useState(0)
  const [proposalIdx, setProposalIdx] = useState(0)
  const [collapsed, setCollapsed] = useState(false)
  const [flash, setFlash] = useState(false)
  const [busyKey, setBusyKey] = useState<string | null>(null)
  const [sentBanner, setSentBanner] = useState<string | null>(null)
  const [rejectNoteOpen, setRejectNoteOpen] = useState<Record<string, boolean>>({})
  const [rejectNote, setRejectNote] = useState<Record<string, string>>({})
  const [propEngines, setPropEngines] = useState<Record<string, EngineName>>({})

  const rejectInputRef = useRef<HTMLInputElement>(null)
  const bannerTimerRef = useRef<number | null>(null)
  const lastFocusSeqRef = useRef<number>(0)

  const dCount = props.decisions.length
  const pCount = pendingProposals.length
  const effectiveTab: 'decisions' | 'proposals' =
    activeTab === 'decisions' && dCount === 0 && pCount > 0
      ? 'proposals'
      : activeTab === 'proposals' && pCount === 0 && dCount > 0
        ? 'decisions'
        : activeTab

  const safeDecisionIdx = dCount > 0 ? Math.min(decisionIdx, dCount - 1) : 0
  const safeProposalIdx = pCount > 0 ? Math.min(proposalIdx, pCount - 1) : 0

  useEffect(() => {
    return () => {
      if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current)
    }
  }, [])

  // 响应右侧「项目总控」点击「去拍板」的定位联动
  useEffect(() => {
    const target = props.focusedDecisionKey
    if (target == null || target.seq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = target.seq
    const foundIdx = props.decisions.findIndex(d => decisionKeyOf(d) === target.key)
    if (foundIdx < 0) return
    setActiveTab('decisions')
    setDecisionIdx(foundIdx)
    setCollapsed(false)
    setFlash(true)
    const timer = window.setTimeout(() => setFlash(false), 750)
    return () => window.clearTimeout(timer)
  }, [props.focusedDecisionKey, props.decisions])

  const showSent = (text: string): void => {
    setSentBanner(text)
    if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current)
    bannerTimerRef.current = window.setTimeout(() => {
      setSentBanner(null)
      bannerTimerRef.current = null
    }, 1150)
  }

  if (sentBanner !== null) {
    return (
      <div className={styles.deck} data-testid="host-agent-decision-bar">
        <div className={styles.sentBanner} role="status">
          <span>✓</span>
          <span>{sentBanner}</span>
        </div>
      </div>
    )
  }

  if (dCount === 0 && pCount === 0) return null

  const isDecTab = effectiveTab === 'decisions'
  const listLen = isDecTab ? dCount : pCount
  const curIdx = isDecTab ? safeDecisionIdx : safeProposalIdx
  const curDecision = isDecTab ? props.decisions[safeDecisionIdx] : undefined
  const curProposal = !isDecTab ? pendingProposals[safeProposalIdx] : undefined
  const showPager = !collapsed && listLen > 1

  const renderTopBar = (): ReactNode => (
    <div className={`${styles.top} ${collapsed ? styles.topCollapsed : ''}`}>
      <div className={styles.tabs}>
        {dCount > 0 ? (
          <button
            type="button"
            className={`${styles.tab} ${isDecTab ? styles.tabOn : ''}`}
            onClick={() => {
              setActiveTab('decisions')
              setCollapsed(false)
            }}
          >
            <span className={styles.dotWarn} aria-hidden="true" />
            <span>待拍板</span>
            <span className={styles.cnt}>{dCount}</span>
          </button>
        ) : null}
        {pCount > 0 ? (
          <button
            type="button"
            className={`${styles.tab} ${!isDecTab ? styles.tabOn : ''}`}
            onClick={() => {
              setActiveTab('proposals')
              setCollapsed(false)
            }}
          >
            <span>{collapsed ? '提案' : '待审提案'}</span>
            <span className={`${styles.cnt} ${styles.cntNeutral}`}>{pCount}</span>
          </button>
        ) : null}
      </div>

      {collapsed ? (
        <button
          type="button"
          className={styles.collapsedPreview}
          onClick={() => setCollapsed(false)}
          title="展开待拍板工作台"
        >
          {isDecTab ? curDecision?.taskTitle : curProposal?.title}
        </button>
      ) : null}

      <div className={styles.nav}>
        {showPager ? (
          <>
            <span className={styles.pager}>
              {curIdx + 1} / {listLen}
            </span>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="上一条"
              disabled={curIdx === 0}
              onClick={() =>
                isDecTab
                  ? setDecisionIdx(i => Math.max(0, i - 1))
                  : setProposalIdx(i => Math.max(0, i - 1))
              }
            >
              ‹
            </button>
            <button
              type="button"
              className={styles.iconBtn}
              aria-label="下一条"
              disabled={curIdx >= listLen - 1}
              onClick={() =>
                isDecTab
                  ? setDecisionIdx(i => Math.min(dCount - 1, i + 1))
                  : setProposalIdx(i => Math.min(pCount - 1, i + 1))
              }
            >
              ›
            </button>
          </>
        ) : null}
        <button
          type="button"
          className={styles.iconBtn}
          aria-label={collapsed ? '展开工作台' : '收起工作台'}
          title={collapsed ? '展开工作台' : '收起为提醒条'}
          onClick={() => setCollapsed(c => !c)}
        >
          {collapsed ? '⌃' : '⌄'}
        </button>
      </div>
    </div>
  )

  const renderDecisionBody = (item: HostAgentPendingDecision): ReactNode => {
    const key = decisionKeyOf(item)
    const busy = props.disabled || busyKey === key
    const questions = item.kind === 'question' ? resolveDecisionQuestions(item) : null

    const metaBar = (
      <div className={styles.meta}>
        <span
          className={`${styles.kindBadge} ${item.kind === 'approval' ? styles.kindApproval : styles.kindQuestion}`}
        >
          {item.kind === 'approval' ? '审批' : '提问'}
        </span>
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
              disabled={props.disabled}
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
              onClick={() => props.onOpenTask?.(item.chatId, item.projectPath)}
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
      const isRejectOpen = rejectNoteOpen[key] === true
      const preview = item.command ?? item.target
      const kindLabel =
        (item.approvalKind !== undefined ? APPROVAL_KIND_LABEL[item.approvalKind] : undefined) ??
        item.tool ??
        '操作审批'

      const runApprove = async (dec: ChatApprovalDecision, msg?: string): Promise<void> => {
        setBusyKey(key)
        try {
          const ok = await props.onAnswerApproval(item.chatId, item.requestId, dec, msg)
          if (ok) {
            setRejectNoteOpen(prev => ({ ...prev, [key]: false }))
            setRejectNote(prev => ({ ...prev, [key]: '' }))
            showSent(
              dec === 'reject'
                ? `已拒绝「${item.taskTitle}」的审批请求`
                : `已将审批决定转发至「${item.taskTitle}」`,
            )
          }
        } finally {
          setBusyKey(null)
        }
      }

      return (
        <>
          {metaBar}
          <div className={styles.body}>
            <div>
              <div className={styles.qTitle}>{item.summary}</div>
              <div className={styles.qSub}>请求类型：{kindLabel}</div>
            </div>
            {preview !== undefined && preview.length > 0 ? (
              <pre className={styles.codePreview}>{preview}</pre>
            ) : null}
            {isRejectOpen ? (
              <input
                ref={rejectInputRef}
                aria-label={`拒绝说明 ${item.taskTitle}`}
                className={styles.textInput}
                placeholder="可选：告诉子任务拒绝原因或替代指令…"
                value={rejectNote[key] ?? ''}
                disabled={busy}
                onChange={e => setRejectNote(prev => ({ ...prev, [key]: e.target.value }))}
              />
            ) : null}
          </div>
          <div className={styles.foot}>
            {choices.includes('reject') ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnDanger}`}
                disabled={busy}
                onClick={() => {
                  if (!isRejectOpen) {
                    setRejectNoteOpen(prev => ({ ...prev, [key]: true }))
                    window.setTimeout(() => rejectInputRef.current?.focus(), 10)
                    return
                  }
                  const note = rejectNote[key]?.trim()
                  void runApprove('reject', note && note.length > 0 ? note : undefined)
                }}
              >
                {isRejectOpen ? '确认拒绝' : APPROVAL_CHOICE_LABEL.reject}
              </button>
            ) : null}
            <span className={styles.footHint} />
            {choices.includes('session') ? (
              <button
                type="button"
                className={styles.btn}
                disabled={busy}
                onClick={() => void runApprove('session')}
              >
                {APPROVAL_CHOICE_LABEL.session}
              </button>
            ) : null}
            {choices.includes('once') ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                disabled={busy}
                onClick={() => void runApprove('once')}
              >
                {APPROVAL_CHOICE_LABEL.once}
              </button>
            ) : null}
          </div>
        </>
      )
    }

    if (questions === null) {
      return (
        <>
          {metaBar}
          <div className={styles.body}>
            <div className={styles.qTitle}>{item.summary}</div>
            <div className={styles.fallbackNote}>
              当前节点版本未返回完整多题结构，请点击右上角「查看会话 ↗」作答或点击「问建议」由 Host Agent 代为处理。
            </div>
          </div>
          <div className={styles.foot}>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnGhost}`}
              disabled={busy}
              onClick={async () => {
                setBusyKey(key)
                try {
                  const ok = await props.onCancelQuestion(item.chatId, item.requestId)
                  if (ok) showSent(`已跳过「${item.taskTitle}」的提问`)
                } finally {
                  setBusyKey(null)
                }
              }}
            >
              跳过提问
            </button>
            <span className={styles.footHint} />
            {props.onOpenTask !== undefined ? (
              <button
                type="button"
                className={`${styles.btn} ${styles.btnPri}`}
                onClick={() => props.onOpenTask?.(item.chatId, item.projectPath)}
              >
                前往任务会话作答 ↗
              </button>
            ) : null}
          </div>
        </>
      )
    }

    return (
      <>
        {metaBar}
        <DecisionQuestionForm
          key={key}
          item={item}
          questions={questions}
          busy={busy}
          onSubmit={async answers => {
            setBusyKey(key)
            try {
              const ok = await props.onAnswerQuestion(item.chatId, item.requestId, answers)
              if (ok) {
                showSent(
                  questions.length > 1
                    ? `已将 ${Object.keys(answers).length} 项回答直接转发至「${item.taskTitle}」`
                    : `已将回答转发至「${item.taskTitle}」`,
                )
              }
            } finally {
              setBusyKey(null)
            }
          }}
          onCancel={async () => {
            setBusyKey(key)
            try {
              const ok = await props.onCancelQuestion(item.chatId, item.requestId)
              if (ok) showSent(`已跳过「${item.taskTitle}」的提问`)
            } finally {
              setBusyKey(null)
            }
          }}
        />
      </>
    )
  }

  const renderProposalBody = (prop: HostProposal): ReactNode => {
    const busy = props.disabled || busyKey === prop.id
    const engine = propEngines[prop.id] ?? prop.suggestedEngine ?? 'claude'
    return (
      <div data-testid={`proposal-card-${prop.id}`}>
        <div className={styles.meta}>
          <span className={`${styles.kindBadge} ${styles.kindProposal}`}>
            提案 · {prop.category}
          </span>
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
        <div className={styles.body}>
          <div className={styles.qSub} style={{ color: 'var(--text)', marginTop: 0 }}>
            {prop.summary}
          </div>
          {prop.affectedFiles.length > 0 ? (
            <pre className={styles.codePreview}>涉及文件：{prop.affectedFiles.join(', ')}</pre>
          ) : null}
        </div>
        <div className={styles.foot}>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnDanger}`}
            disabled={busy}
            onClick={async () => {
              setBusyKey(prop.id)
              try {
                await props.onRejectProposal(prop.id, { dismissPermanently: true })
                showSent(`已驳回提案「${prop.title}」`)
              } finally {
                setBusyKey(null)
              }
            }}
          >
            驳回
          </button>
          <select
            aria-label="选择提案执行引擎"
            className={styles.selectCompact}
            value={engine}
            disabled={busy}
            onChange={e =>
              setPropEngines(prev => ({ ...prev, [prop.id]: e.target.value as EngineName }))
            }
          >
            {ENGINES.map(eng => (
              <option key={eng} value={eng}>
                {eng}
              </option>
            ))}
          </select>
          <button
            type="button"
            className={`${styles.btn} ${styles.btnPri}`}
            style={{ marginLeft: 'auto' }}
            disabled={busy}
            onClick={async () => {
              setBusyKey(prop.id)
              try {
                await props.onApproveProposal(prop.id, { engine })
                showSent(`已派发执行任务「${prop.title}」`)
              } finally {
                setBusyKey(null)
              }
            }}
          >
            确认派发执行
          </button>
        </div>
      </div>
    )
  }

  return (
    <div
      className={`${styles.deck} ${dCount > 0 ? styles.deckUrgent : ''} ${props.wide ? styles.deckWide : ''} ${flash ? styles.deckFlash : ''}`}
      data-testid="host-agent-decision-bar"
    >
      {renderTopBar()}
      {!collapsed && isDecTab && curDecision !== undefined ? renderDecisionBody(curDecision) : null}
      {!collapsed && !isDecTab && curProposal !== undefined ? renderProposalBody(curProposal) : null}
    </div>
  )
}
