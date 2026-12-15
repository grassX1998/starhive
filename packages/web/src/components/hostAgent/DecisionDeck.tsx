import {
  DEFAULT_ENGINE,
  type ChatApprovalDecision,
  type EngineName,
  type HostAgentPendingDecision,
  type HostProposal,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import { KIND_LABEL } from '../../copy'

import {
  DecisionCardItem,
  ProposalCardItem,
  ResolvedCardItem,
  decisionKeyOf,
  type ResolvedConfirmationItem,
} from './DecisionCardItem'
import styles from './DecisionDeck.module.css'
import { proposalActionMode } from './proposalActionMode'
import { useDecisionDeckHotkeys, type DecisionDeckPendingEntry } from './useDecisionDeckHotkeys'

export { decisionKeyOf }

export interface DecisionDeckProps {
  decisions: readonly HostAgentPendingDecision[]
  proposals: readonly HostProposal[]
  disabled: boolean
  wide?: boolean
  collapsed?: boolean
  onCollapsedChange?: (collapsed: boolean) => void
  focusedDecisionKey?: { key: string; seq: number } | null
  onAnswerApproval: (
    chatId: string,
    requestId: string,
    decision: ChatApprovalDecision,
    message?: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onAnswerQuestion: (
    chatId: string,
    requestId: string,
    answers: Record<string, string[]>,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onCancelQuestion: (
    chatId: string,
    requestId: string,
    targetDeviceId?: string,
  ) => Promise<boolean>
  onApproveProposal: (
    proposalId: string,
    options: { userNote?: string; engine?: EngineName },
  ) => Promise<boolean | void>
  onRejectProposal: (
    proposalId: string,
    options: { reason?: string; dismissPermanently: boolean },
  ) => Promise<boolean | void>
  onOpenTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onInspectTask?: (chatId: string) => void
  onInspectProposal?: (proposalId: string) => void
  onAskHostAdvice?: (prefillText: string) => void
}

type DeckTab = 'pending' | 'resolved'
type DeckLayout = 'cards' | 'single'

const DECISION_RESULT_LABEL: Record<ChatApprovalDecision, string> = {
  once: '已允许本次',
  session: '已设为本会话信任',
  reject: '已拒绝请求',
}

/**
 * 待我确认交互卡片工作台：
 * - 将每一条待拍板审批、待回答提问与待审提案渲染为独立可操作卡片；
 * - 内置完整状态管理（待确认 → 提交中 → 已在 Host 批复 / 已在子任务处理）；
 * - 当用户在子任务会话中直接交互完成审批或提问后，自动感知状态变化并转入「已处理（子任务已处理）」，
 *   保证用户在 Host Agent 始终清晰掌握自己还需要做什么。
 */
export function DecisionDeck(props: DecisionDeckProps): ReactNode {
  const pendingProposals = useMemo(
    () =>
      props.proposals.filter(
        p => p.status === 'pending' && (p.severity === 'high' || p.severity === 'critical'),
      ),
    [props.proposals],
  )
  const pendingItems = useMemo<DecisionDeckPendingEntry[]>(
    () => [
      ...props.decisions.map(
        item => ({ kind: 'decision', id: `dec:${decisionKeyOf(item)}`, item }) as const,
      ),
      ...pendingProposals.map(item => ({ kind: 'proposal', id: `prop:${item.id}`, item }) as const),
    ],
    [props.decisions, pendingProposals],
  )

  const [activeTab, setActiveTab] = useState<DeckTab>('pending')
  const [layout, setLayout] = useState<DeckLayout>('single')
  const [singleIdx, setSingleIdx] = useState(0)
  const [innerCollapsed, setInnerCollapsed] = useState(false)
  const collapsed = props.collapsed ?? innerCollapsed
  const setCollapsed = useCallback(
    (next: boolean | ((prev: boolean) => boolean)): void => {
      const resolved = typeof next === 'function' ? next(collapsed) : next
      if (props.collapsed === undefined) setInnerCollapsed(resolved)
      props.onCollapsedChange?.(resolved)
    },
    [collapsed, props.collapsed, props.onCollapsedChange],
  )
  const [rejectTrigger, setRejectTrigger] = useState<{ id: string; seq: number } | null>(null)
  const rejectSeqRef = useRef(0)
  const [highlightedKey, setHighlightedKey] = useState<string | null>(null)
  const [busyId, setBusyId] = useState<string | null>(null)
  const [resolvedItems, setResolvedItems] = useState<ResolvedConfirmationItem[]>([])
  const [feedbackBanner, setFeedbackBanner] = useState<{
    text: string
    tone: 'ok' | 'sync'
  } | null>(null)

  const deckRef = useRef<HTMLDivElement | null>(null)
  const bannerTimerRef = useRef<number | null>(null)
  const lastFocusSeqRef = useRef<number>(0)
  const prevDecisionsRef = useRef<Map<string, HostAgentPendingDecision>>(new Map())
  const localHandledRef = useRef<Set<string>>(new Set())

  const showFeedback = useCallback((text: string, tone: 'ok' | 'sync' = 'ok'): void => {
    setFeedbackBanner({ text, tone })
    if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current)
    bannerTimerRef.current = window.setTimeout(() => {
      setFeedbackBanner(null)
      bannerTimerRef.current = null
    }, 2400)
  }, [])

  useEffect(() => {
    return () => {
      if (bannerTimerRef.current !== null) window.clearTimeout(bannerTimerRef.current)
    }
  }, [])

  // 感知子任务会话中直接处理过的审批/提问，自动同步到「已处理」状态卡片
  useEffect(() => {
    const currentKeys = new Set(props.decisions.map(decisionKeyOf))
    const prevMap = prevDecisionsRef.current
    const externallyResolved: ResolvedConfirmationItem[] = []

    for (const [key, prevDecision] of prevMap.entries()) {
      if (currentKeys.has(key)) continue
      if (localHandledRef.current.has(key)) {
        localHandledRef.current.delete(key)
        continue
      }
      externallyResolved.push({
        id: `dec:${key}`,
        kind: prevDecision.kind,
        title: prevDecision.taskTitle,
        summary: prevDecision.summary,
        chatId: prevDecision.chatId,
        projectPath: prevDecision.projectPath,
        ...(prevDecision.branch !== undefined ? { branch: prevDecision.branch } : {}),
        source: 'subtask',
        resolutionText:
          prevDecision.kind === 'approval'
            ? '已在子任务会话中完成审批，无需重复操作'
            : '已在子任务会话中完成作答，无需重复操作',
        resolvedAt: new Date().toISOString(),
      })
    }

    const nextMap = new Map<string, HostAgentPendingDecision>()
    for (const d of props.decisions) nextMap.set(decisionKeyOf(d), d)
    prevDecisionsRef.current = nextMap

    if (externallyResolved.length > 0) {
      setResolvedItems(prev => {
        const existingIds = new Set(prev.map(i => i.id))
        const fresh = externallyResolved.filter(i => !existingIds.has(i.id))
        return fresh.length > 0 ? [...fresh, ...prev].slice(0, 20) : prev
      })
      const first = externallyResolved[0]!
      showFeedback(
        externallyResolved.length === 1
          ? `已同步：「${first.title}」的${first.kind === 'approval' ? '审批' : '提问'}已在子任务处理`
          : `已同步：${externallyResolved.length} 项待确认已在子任务处理`,
        'sync',
      )
    }
  }, [props.decisions])

  // 响应右侧「项目总控」点击「去拍板」的定位联动
  useEffect(() => {
    const target = props.focusedDecisionKey
    if (target == null || target.seq === lastFocusSeqRef.current) return
    lastFocusSeqRef.current = target.seq
    const foundIdx = pendingItems.findIndex(
      entry => entry.kind === 'decision' && decisionKeyOf(entry.item) === target.key,
    )
    if (foundIdx < 0) return
    setActiveTab('pending')
    setSingleIdx(foundIdx)
    setCollapsed(false)
    setHighlightedKey(target.key)
    window.setTimeout(() => {
      const card = document.querySelector(`[data-testid="decision-card-${target.key}"]`)
      if (card instanceof HTMLElement && typeof card.scrollIntoView === 'function') {
        card.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
      }
    }, 30)
    const timer = window.setTimeout(() => setHighlightedKey(null), 900)
    return () => window.clearTimeout(timer)
  }, [props.focusedDecisionKey, pendingItems])

  const pendingCount = pendingItems.length
  const resolvedCount = resolvedItems.length
  const prevPendingCountRef = useRef(pendingCount)

  useEffect(() => {
    if (prevPendingCountRef.current > 0 && pendingCount === 0) {
      setCollapsed(true)
    } else if (prevPendingCountRef.current === 0 && pendingCount > 0) {
      setCollapsed(false)
    }
    prevPendingCountRef.current = pendingCount
  }, [pendingCount, setCollapsed])

  const effectiveTab: DeckTab =
    activeTab === 'pending' && pendingCount === 0 && resolvedCount > 0
      ? 'resolved'
      : activeTab === 'resolved' && resolvedCount === 0 && pendingCount > 0
        ? 'pending'
        : activeTab
  const safeSingleIdx = pendingCount > 0 ? Math.min(singleIdx, pendingCount - 1) : 0
  const activeEntry = pendingCount > 0 ? pendingItems[safeSingleIdx] : undefined

  const appendResolved = useCallback((record: ResolvedConfirmationItem): void => {
    setResolvedItems(prev => [record, ...prev.filter(i => i.id !== record.id)].slice(0, 20))
  }, [])

  const submitApproval = useCallback(
    async (
      item: HostAgentPendingDecision,
      cardId: string,
      dec: ChatApprovalDecision,
      msg?: string,
    ): Promise<void> => {
      const dKey = decisionKeyOf(item)
      setBusyId(cardId)
      localHandledRef.current.add(dKey)
      try {
        const ok =
          item.deviceId !== undefined
            ? await props.onAnswerApproval(item.chatId, item.requestId, dec, msg, item.deviceId)
            : await props.onAnswerApproval(item.chatId, item.requestId, dec, msg)
        if (ok) {
          appendResolved({
            id: cardId, kind: 'approval', title: item.taskTitle, summary: item.summary,
            chatId: item.chatId, projectPath: item.projectPath,
            ...(item.branch !== undefined ? { branch: item.branch } : {}),
            source: 'host', resolutionText: `${DECISION_RESULT_LABEL[dec]}${msg ? `（${msg}）` : ''}`,
            resolvedAt: new Date().toISOString(),
          })
          showFeedback(dec === 'reject' ? `已拒绝「${item.taskTitle}」的审批请求` : `已将审批决定转发至「${item.taskTitle}」`)
        } else {
          localHandledRef.current.delete(dKey)
        }
      } finally {
        setBusyId(null)
      }
    },
    [appendResolved, props.onAnswerApproval, showFeedback],
  )

  const submitProposalApprove = useCallback(
    async (prop: HostProposal, cardId: string, engine?: EngineName): Promise<void> => {
      setBusyId(cardId)
      try {
        const mode = proposalActionMode(prop)
        const isMemoryAction = mode === 'append_memory'
        const isUpsertFlow = prop.applyAction === 'upsert_flow'
        const resolvedEngine = engine ?? prop.suggestedEngine ?? DEFAULT_ENGINE
        const ok = await props.onApproveProposal(
          prop.id,
          isMemoryAction || isUpsertFlow ? {} : { engine: resolvedEngine },
        )
        if (ok === false) return
        appendResolved({
          id: cardId, kind: 'proposal', title: prop.title, summary: prop.summary, source: 'host',
          resolutionText: isMemoryAction
            ? '已采纳并写入长期记忆'
            : isUpsertFlow
              ? '已采纳并创建流程'
              : mode === 'device_task'
                ? `已确认并派发设备运维任务（引擎：${KIND_LABEL[resolvedEngine]}）`
                : `已确认并派发执行（引擎：${KIND_LABEL[resolvedEngine]}）`,
          resolvedAt: new Date().toISOString(),
        })
        showFeedback(
          isMemoryAction
            ? `已采纳提案「${prop.title}」并写入记忆`
            : isUpsertFlow
              ? `已采纳提案「${prop.title}」并创建流程`
              : mode === 'device_task'
                ? `已派发设备运维任务「${prop.title}」`
                : `已派发执行任务「${prop.title}」`,
        )
      } finally {
        setBusyId(null)
      }
    },
    [appendResolved, props.onApproveProposal, showFeedback],
  )

  const focusedEntry: DecisionDeckPendingEntry | undefined =
    !collapsed && effectiveTab === 'pending' && pendingCount > 0 && (layout === 'single' || pendingCount === 1)
      ? pendingItems[safeSingleIdx]
      : undefined

  const triggerCardReject = useCallback((cardId: string): void => {
    rejectSeqRef.current += 1
    setRejectTrigger({ id: cardId, seq: rejectSeqRef.current })
  }, [])

  useDecisionDeckHotkeys({
    enabled: !collapsed && !props.disabled && busyId === null,
    pendingActive: effectiveTab === 'pending' && pendingCount > 0,
    deckRef,
    canFlip: layout === 'single' && pendingCount > 1,
    activeEntry,
    onPrev: () => setSingleIdx(i => Math.max(0, i - 1)),
    onNext: () => setSingleIdx(i => Math.min(pendingCount - 1, i + 1)),
    onCollapse: () => setCollapsed(true),
    onApprove: submitApproval,
    onApproveProposal: submitProposalApprove,
    onTriggerReject: triggerCardReject,
  })

  if (pendingCount === 0 && resolvedCount === 0 && feedbackBanner === null) {
    return null
  }

  const visiblePending =
    layout === 'single' && pendingCount > 1
      ? [pendingItems[safeSingleIdx]!]
      : pendingItems
  const renderPendingEntry = (entry: DecisionDeckPendingEntry): ReactNode => {
    if (entry.kind === 'decision') {
      const item = entry.item
      const dKey = decisionKeyOf(item)
      const cardId = entry.id
      return (
        <DecisionCardItem
          key={cardId}
          item={item}
          busy={busyId === cardId}
          disabled={props.disabled}
          inDeck
          {...(props.wide !== undefined ? { wide: props.wide } : {})}
          highlighted={highlightedKey === dKey}
          hotkeyActive={focusedEntry?.id === cardId}
          hasMultiple={pendingCount > 1 && layout === 'single'}
          {...(rejectTrigger?.id === cardId ? { triggerRejectSeq: rejectTrigger.seq } : {})}
          {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
          {...(props.onInspectTask !== undefined ? { onInspectTask: props.onInspectTask } : {})}
          {...(props.onAskHostAdvice !== undefined
            ? { onAskHostAdvice: props.onAskHostAdvice }
            : {})}
          onAnswerApproval={(dec, msg) => submitApproval(item, cardId, dec, msg)}
          onAnswerQuestion={async answers => {
            setBusyId(cardId)
            localHandledRef.current.add(dKey)
            try {
              const ok =
                item.deviceId !== undefined
                  ? await props.onAnswerQuestion(item.chatId, item.requestId, answers, item.deviceId)
                  : await props.onAnswerQuestion(item.chatId, item.requestId, answers)
              if (ok) {
                const count = Object.keys(answers).length
                const flatSummary = Object.values(answers).flat().join(' / ').slice(0, 120)
                appendResolved({
                  id: cardId, kind: 'question', title: item.taskTitle, summary: item.summary,
                  chatId: item.chatId, projectPath: item.projectPath,
                  ...(item.branch !== undefined ? { branch: item.branch } : {}),
                  source: 'host',
                  resolutionText: flatSummary ? `已回答：${flatSummary}` : `已提交 ${count} 项回答`,
                  resolvedAt: new Date().toISOString(),
                })
                showFeedback(count > 1 ? `已将 ${count} 项回答直接转发至「${item.taskTitle}」` : `已将回答转发至「${item.taskTitle}」`)
              } else {
                localHandledRef.current.delete(dKey)
              }
            } finally {
              setBusyId(null)
            }
          }}
          onCancelQuestion={async () => {
            setBusyId(cardId)
            localHandledRef.current.add(dKey)
            try {
              const ok =
                item.deviceId !== undefined
                  ? await props.onCancelQuestion(item.chatId, item.requestId, item.deviceId)
                  : await props.onCancelQuestion(item.chatId, item.requestId)
              if (ok) {
                appendResolved({
                  id: cardId, kind: 'question', title: item.taskTitle, summary: item.summary,
                  chatId: item.chatId, projectPath: item.projectPath,
                  ...(item.branch !== undefined ? { branch: item.branch } : {}),
                  source: 'host', resolutionText: '已跳过该提问', resolvedAt: new Date().toISOString(),
                })
                showFeedback(`已跳过「${item.taskTitle}」的提问`)
              } else {
                localHandledRef.current.delete(dKey)
              }
            } finally {
              setBusyId(null)
            }
          }}
        />
      )
    }

    const prop = entry.item
    const cardId = entry.id
    return (
      <ProposalCardItem
        key={cardId}
        proposal={prop}
        busy={busyId === cardId}
        disabled={props.disabled}
        inDeck
        {...(rejectTrigger?.id === cardId ? { triggerRejectSeq: rejectTrigger.seq } : {})}
        {...(props.onInspectProposal !== undefined
          ? { onInspectProposal: props.onInspectProposal }
          : {})}
        {...(props.onAskHostAdvice !== undefined
          ? { onAskHostAdvice: props.onAskHostAdvice }
          : {})}
        onApprove={engine => submitProposalApprove(prop, cardId, engine)}
        onReject={async opts => {
          setBusyId(cardId)
          try {
            await props.onRejectProposal(prop.id, opts)
            const suffix = opts.reason ? `（${opts.reason}）` : ''
            appendResolved({
              id: cardId, kind: 'proposal', title: prop.title, summary: prop.summary, source: 'host',
              resolutionText: `${opts.dismissPermanently ? '已驳回并永久忽略该提案' : '已临时忽略该提案'}${suffix}`,
              resolvedAt: new Date().toISOString(),
            })
            showFeedback(opts.dismissPermanently ? `已驳回并永久忽略提案「${prop.title}」` : `已临时忽略提案「${prop.title}」`)
          } finally {
            setBusyId(null)
          }
        }}
      />
    )
  }

  const hasMultipleTabs = pendingCount > 0 && resolvedCount > 0

  return (
    <div
      ref={deckRef}
      className={`${styles.deck} ${pendingCount > 0 ? styles.deckUrgent : ''} ${props.wide ? styles.deckWide : ''}`}
      data-testid="host-agent-decision-bar"
    >
      <div className={`${styles.top} ${collapsed ? styles.topCollapsed : ''}`}>
        <div className={styles.tabs}>
          {pendingCount > 0 ? (
            <button
              type="button"
              className={`${styles.tab} ${
                hasMultipleTabs
                  ? effectiveTab === 'pending'
                    ? styles.tabOn
                    : ''
                  : styles.tabStatic
              }`}
              onClick={() => {
                setActiveTab('pending')
                setCollapsed(false)
              }}
            >
              <span className={styles.dotWarn} aria-hidden="true" />
              <span>待我确认</span>
              <span className={styles.cnt}>{pendingCount}</span>
            </button>
          ) : null}
          {resolvedCount > 0 ? (
            <button
              type="button"
              className={`${styles.tab} ${
                hasMultipleTabs
                  ? effectiveTab === 'resolved'
                    ? styles.tabOn
                    : ''
                  : styles.tabStatic
              }`}
              onClick={() => {
                setActiveTab('resolved')
                setCollapsed(false)
              }}
            >
              <span className={styles.dotOk} aria-hidden="true" />
              <span>已处理</span>
              <span className={`${styles.cnt} ${styles.cntNeutral}`}>{resolvedCount}</span>
            </button>
          ) : null}
        </div>

        {collapsed ? (
          <button
            type="button"
            className={styles.collapsedPreview}
            onClick={() => setCollapsed(false)}
            title="展开待确认交互卡片"
          >
            {pendingCount > 0
              ? `${pendingCount} 项待确认 · ${
                  pendingItems[0]!.kind === 'decision'
                    ? pendingItems[0]!.item.taskTitle
                    : pendingItems[0]!.item.title
                }`
              : `已处理 ${resolvedCount} 项`}
          </button>
        ) : null}

        <div className={styles.nav}>
          {!collapsed && effectiveTab === 'pending' && pendingCount > 0 ? (
            <span
              className={styles.kbdHint}
              data-testid="decision-deck-kbd-hint"
              title="键盘速审：J/K 或 [/] 翻卡，Y 允许/派发，S 本会话信任，N 拒绝/驳回，Esc 收起"
            >
              J/K · Y/S/N · Esc
            </span>
          ) : null}
          {!collapsed && effectiveTab === 'pending' && pendingCount > 1 ? (
            <>
              {layout === 'single' ? (
                <>
                  <span className={styles.pager}>
                    {safeSingleIdx + 1} / {pendingCount}
                  </span>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label="上一条"
                    disabled={safeSingleIdx === 0}
                    onClick={() => setSingleIdx(i => Math.max(0, i - 1))}
                  >
                    ‹
                  </button>
                  <button
                    type="button"
                    className={styles.iconBtn}
                    aria-label="下一条"
                    disabled={safeSingleIdx >= pendingCount - 1}
                    onClick={() => setSingleIdx(i => Math.min(pendingCount - 1, i + 1))}
                  >
                    ›
                  </button>
                </>
              ) : null}
              <button
                type="button"
                className={styles.modeBtn}
                title={layout === 'cards' ? '切换为单卡翻页' : '展开全部独立卡片'}
                onClick={() => setLayout(m => (m === 'cards' ? 'single' : 'cards'))}
              >
                {layout === 'cards' ? '逐条' : '全部卡片'}
              </button>
            </>
          ) : null}

          {!collapsed && effectiveTab === 'resolved' && resolvedCount > 0 ? (
            <button
              type="button"
              className={styles.modeBtn}
              onClick={() => setResolvedItems([])}
            >
              清空
            </button>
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

      {feedbackBanner !== null ? (
        <div
          className={`${styles.sentBanner} ${feedbackBanner.tone === 'sync' ? styles.syncBanner : ''}`}
          role="status"
        >
          <span>{feedbackBanner.tone === 'sync' ? '↻' : '✓'}</span>
          <span>{feedbackBanner.text}</span>
        </div>
      ) : null}

      {!collapsed && effectiveTab === 'pending' && pendingCount > 0 ? (
        <div
          className={`${styles.cardStack} ${visiblePending.length > 1 ? styles.cardStackMulti : ''}`}
          data-testid="host-decision-card-stack"
        >
          {visiblePending.map(renderPendingEntry)}
        </div>
      ) : null}

      {!collapsed && effectiveTab === 'resolved' && resolvedCount > 0 ? (
        <div
          className={`${styles.cardStack} ${resolvedItems.length > 1 ? styles.cardStackMulti : ''}`}
          data-testid="host-resolved-card-stack"
        >
          {resolvedItems.map(item => (
            <ResolvedCardItem
              key={item.id}
              item={item}
              {...(props.onOpenTask !== undefined ? { onOpenTask: props.onOpenTask } : {})}
            />
          ))}
        </div>
      ) : null}
    </div>
  )
}
