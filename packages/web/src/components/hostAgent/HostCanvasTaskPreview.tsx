import type {
  ChatApprovalDecision,
  ChatSummary,
  HostAgentPendingDecision,
  HostAgentReplyContext,
  HostAgentTaskConfirmation,
  HostAgentTaskDigest,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { basename, CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { ScrollPane } from '../../layout'
import { Button, EmptyState, Notice, Spinner } from '../../ui'
import { MessageList } from '../chat/MessageList'
import { DecisionCardItem, decisionKeyOf } from './DecisionCardItem'
import previewStyles from './HostTaskPreview.module.css'
import { HostTaskStatusSidebar } from './HostTaskStatusSidebar'
import styles from './HostWorkspace.module.css'
import {
  isTaskMerged,
  primaryBadgeLabel,
  secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf,
  taskBackgroundDetail,
  taskPrimaryStatus,
} from './taskDigestStatus'
import { useTaskPreviewSession } from './useTaskPreviewSession'

const COMPACT_CANVAS_WIDTH = 700

export interface HostCanvasTaskPreviewProps {
  deviceId: string
  deviceHome?: string
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  task: HostAgentTaskDigest | undefined
  liveSummary?: ChatSummary
  decisions: readonly HostAgentPendingDecision[]
  confirmation: HostAgentTaskConfirmation | undefined
  disabled: boolean
  onFocusDecision: (decisionKey: string) => void
  onAnswerApproval?: (chatId: string, requestId: string, decision: ChatApprovalDecision, message?: string, targetDeviceId?: string) => Promise<boolean>
  onAnswerQuestion?: (chatId: string, requestId: string, answers: Record<string, string[]>, targetDeviceId?: string) => Promise<boolean>
  onCancelQuestion?: (chatId: string, requestId: string, targetDeviceId?: string) => Promise<boolean>
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onToast?: (message: string) => void
}

function pillClassForStatus(
  status: ReturnType<typeof taskPrimaryStatus>,
  blockedKind: HostAgentTaskDigest['blockedKind'],
): string {
  switch (status) {
    case 'running':
      return `${styles.pill} ${styles.pillRun}`
    case 'subrunning':
      return `${styles.pill} ${styles.pillSubRun}`
    case 'auto_merging':
      return `${styles.pill} ${styles.pillAutoMerge}`
    case 'merged':
      return `${styles.pill} ${styles.pillOk}`
    case 'blocked':
      return blockedKind === 'approval'
        ? `${styles.pill} ${styles.pillErr}`
        : `${styles.pill} ${styles.pillWarn}`
    case 'unconfirmed':
      return `${styles.pill} ${styles.pillWarn}`
    default:
      return styles.pill ?? ''
  }
}

interface HostCanvasTaskPreviewBodyProps
  extends Omit<HostCanvasTaskPreviewProps, 'task'> {
  task: HostAgentTaskDigest
}

function HostCanvasTaskPreviewBody(props: HostCanvasTaskPreviewBodyProps): ReactNode {
  const { task, decisions, confirmation, disabled } = props
  const rootRef = useRef<HTMLDivElement | null>(null)
  const [compact, setCompact] = useState(false)
  const [narrowTab, setNarrowTab] = useState<'stream' | 'status'>('stream')
  const [statusRailOpen, setStatusRailOpen] = useState(true)
  const [busyDecisionKey, setBusyDecisionKey] = useState<string | null>(null)
  const [resolvedFeedback, setResolvedFeedback] = useState<string | null>(null)
  const [focusTarget, setFocusTarget] = useState<{ toolId: string; seq: number } | undefined>(
    undefined,
  )

  useEffect(() => {
    const el = rootRef.current
    if (el === null || typeof ResizeObserver === 'undefined') return
    const update = (width: number): void => {
      if (width > 0) {
        setCompact(width < COMPACT_CANVAS_WIDTH)
      }
    }
    update(el.getBoundingClientRect().width)
    const ro = new ResizeObserver(entries => {
      const entry = entries[0]
      if (entry !== undefined) update(entry.contentRect.width)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const effectiveDeviceId = task.deviceId ?? props.deviceId
  const effectiveOnline = task.isRemote === true ? task.turnState !== 'offline' : props.deviceOnline
  const session = useTaskPreviewSession({
    connection: props.connection,
    connectionOpen: props.connectionOpen,
    deviceOnline: effectiveOnline,
    deviceId: effectiveDeviceId,
    task,
    liveSummary: props.liveSummary,
    ...(props.onToast !== undefined ? { onNotice: props.onToast } : {}),
  })

  const handleFocusTool = useCallback(
    (toolId: string): void => {
      session.closeChildSession()
      if (compact) setNarrowTab('stream')
      setFocusTarget(prev => ({ toolId, seq: (prev?.seq ?? 0) + 1 }))
    },
    [compact, session],
  )

  const handleOpenChildSession = useCallback(
    (childRef: string, title: string): void => {
      if (compact) setNarrowTab('stream')
      session.openChildSession(childRef, title)
    },
    [compact, session],
  )

  const firstDecision = decisions[0]
  const status = taskPrimaryStatus(task, confirmation?.state === 'pending')
  const primaryLabel = primaryBadgeLabel(task, status, confirmation)
  const confBadgeLabel = secondaryConfirmationBadgeOf(status, confirmation)
  const bgDetail = taskBackgroundDetail(task)
  const ciBadge = secondaryCiBadgeOf(task)
  const canArchive = isTaskMerged(task)
  const cwd = session.effectiveSummary.worktree?.path ?? session.effectiveSummary.cwd ?? task.projectPath

  const streamItems = session.state.items
  const lastItem = streamItems[streamItems.length - 1]
  const lastDigest =
    lastItem === undefined
      ? ''
      : lastItem.kind === 'tool'
        ? `${lastItem.toolId}:${lastItem.status}:${lastItem.output?.length ?? 0}`
        : 'text' in lastItem
          ? `${lastItem.kind}:${lastItem.text.length}`
          : lastItem.kind
  const scrollSignature = `${task.chatId}:${streamItems.length}:${lastDigest}`
  const isLiveRunning =
    session.state.turnState === 'running' ||
    task.turnState === 'running' ||
    session.runtimeSnapshot.runningSubagents > 0 ||
    session.runtimeSnapshot.runningBgTasks > 0

  const activeTool = session.activePrimaryTools[0]
  const planTasksCount =
    session.runtimeSnapshot.planState?.tasks?.length ??
    session.runtimeSnapshot.todo?.items.length ??
    session.runtimeSnapshot.latestPlan?.stepItems?.length ??
    0
  const runningSubCount =
    session.runtimeSnapshot.runningSubagents + session.runtimeSnapshot.runningBgTasks

  const handleQuickReply = (): void => {
    props.onQuickReplyTask?.({
      replyToSeq: confirmation?.reportSeq ?? 1,
      quotedExcerpt: (confirmation?.summary ?? task.blockedSummary ?? task.title).slice(0, 240),
      quotedRole: 'assistant',
      taskRef: {
        chatId: task.chatId,
        title: task.title,
        projectPath: task.projectPath,
        ...(task.branch !== undefined ? { branch: task.branch } : {}),
        ...(task.deviceId !== undefined ? { deviceId: task.deviceId } : {}),
        ...(task.deviceHostname !== undefined ? { deviceHostname: task.deviceHostname } : {}),
      },
      ...(confirmation !== undefined ? { confirmationId: confirmation.id } : {}),
    })
  }

  const showStreamPane = !compact || narrowTab === 'stream'
  const showStatusPane = compact ? narrowTab === 'status' : statusRailOpen

  return (
    <div
      ref={rootRef}
      className={previewStyles.previewRoot}
      data-testid={`host-canvas-task-${task.chatId}`}
    >
      <header className={previewStyles.previewHeader}>
        <div className={previewStyles.headerMain}>
          <div className={previewStyles.headerTitleRow}>
            <h2 className={previewStyles.headerTitle} title={task.title}>
              {task.title}
            </h2>
            <span className={pillClassForStatus(status, task.blockedKind)} title={bgDetail}>
              {primaryLabel}
            </span>
            {confBadgeLabel !== null ? (
              <span data-testid={`host-canvas-task-conf-${task.chatId}`} className={`${styles.pill} ${styles.pillWarn}`} title={confirmation?.summary}>
                {confBadgeLabel}
              </span>
            ) : null}
          </div>
          <div className={previewStyles.headerBadges}>
            {task.isRemote === true || task.deviceHostname !== undefined ? (
              <span data-testid={`host-canvas-task-remote-${task.chatId}`} className={`${styles.remoteDevicePill} ${task.turnState === 'offline' ? styles.remoteDevicePillOffline : ''}`}>
                <span className={`${styles.remoteDot} ${task.turnState === 'offline' ? styles.remoteDotOffline : ''}`} aria-hidden="true" />
                <span>[{task.deviceHostname ?? task.deviceId}]</span>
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

        <div className={previewStyles.headerActions}>
          {!compact ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${statusRailOpen ? '' : styles.btnGhost}`}
              aria-pressed={statusRailOpen}
              data-testid="host-task-toggle-status-rail"
              onClick={() => setStatusRailOpen(v => !v)}
            >
              {statusRailOpen ? '隐藏状态栏' : '显示状态栏'}
            </button>
          ) : null}
          {firstDecision !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnWarn}`}
              onClick={() => props.onFocusDecision(decisionKeyOf(firstDecision))}
            >
              左侧定位卡片
            </button>
          ) : null}
          {confirmation?.reportSeq !== undefined && props.onLocateReport !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              onClick={() => props.onLocateReport?.(confirmation.reportSeq!)}
            >
              定位汇报
            </button>
          ) : null}
          {props.onQuickReplyTask !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs}`}
              onClick={handleQuickReply}
            >
              ↩ 引用回复
            </button>
          ) : null}
          {canArchive && props.onArchiveTask !== undefined ? (
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
              disabled={disabled}
              onClick={() => (task.deviceId !== undefined ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId) : props.onArchiveTask?.(task.chatId, task.projectPath))}
            >
              归档
            </button>
          ) : null}
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
            onClick={() => (task.deviceId !== undefined ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId) : props.onEnterTask(task.chatId, task.projectPath))}
          >
            进入任务会话 ↗
          </button>
        </div>
      </header>

      {compact ? (
        <div
          className={previewStyles.narrowTabs}
          role="tablist"
          aria-label="任务预览视图切换"
          data-testid="host-task-narrow-tabs"
        >
          <button
            type="button"
            role="tab"
            aria-selected={narrowTab === 'stream'}
            className={`${previewStyles.narrowTabBtn} ${narrowTab === 'stream' ? previewStyles.narrowTabBtnOn : ''}`}
            onClick={() => setNarrowTab('stream')}
          >
            <span>实时会话</span>
            {streamItems.length > 0 ? (
              <span className={previewStyles.tabCounter}>{streamItems.length}</span>
            ) : null}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={narrowTab === 'status'}
            className={`${previewStyles.narrowTabBtn} ${narrowTab === 'status' ? previewStyles.narrowTabBtnOn : ''}`}
            onClick={() => setNarrowTab('status')}
          >
            <span>状态与进度</span>
            {runningSubCount > 0 || planTasksCount > 0 ? (
              <span className={previewStyles.tabCounter}>
                {runningSubCount > 0 ? `${runningSubCount} 活跃` : `${planTasksCount} 步`}
              </span>
            ) : null}
          </button>
        </div>
      ) : null}

      <div className={previewStyles.splitBody}>
        {showStreamPane ? (
          <div className={previewStyles.streamPane} data-testid="host-task-stream-pane">
            {resolvedFeedback !== null ? (
              <div className={previewStyles.feedbackBanner} role="status">
                ✓ {resolvedFeedback}
              </div>
            ) : null}

            {decisions.length > 0 ? (
              <div className={previewStyles.decisionDock} data-testid="host-canvas-task-decisions">
                <div className={previewStyles.decisionDockHead}>
                  <span>待确认选择卡 / 审批（{decisions.length}）· 可直接在此提交回答</span>
                </div>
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
                          const targetDev = dec.deviceId ?? task.deviceId
                          const ok = targetDev !== undefined ? await props.onAnswerApproval(dec.chatId, dec.requestId, choice, msg, targetDev) : await props.onAnswerApproval(dec.chatId, dec.requestId, choice, msg)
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
                          const targetDev = dec.deviceId ?? task.deviceId
                          const ok = targetDev !== undefined ? await props.onAnswerQuestion(dec.chatId, dec.requestId, answers, targetDev) : await props.onAnswerQuestion(dec.chatId, dec.requestId, answers)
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
                          const targetDev = dec.deviceId ?? task.deviceId
                          const ok = targetDev !== undefined ? await props.onCancelQuestion(dec.chatId, dec.requestId, targetDev) : await props.onCancelQuestion(dec.chatId, dec.requestId)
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
            ) : task.blockedSummary ? (
              <div className={previewStyles.decisionDock}>
                <div className={styles.blockedBox}>
                  {task.blockedKind === 'approval' ? '等待审批：' : '等待提问作答：'}
                  {task.blockedSummary}
                </div>
              </div>
            ) : confirmation !== undefined ? (
              <div className={previewStyles.decisionDock}>
                <div className={styles.blockedBox}>待确认摘要：{confirmation.summary}</div>
              </div>
            ) : null}

            {session.childView !== null ? (
              <div className={previewStyles.childBreadcrumb} data-testid="host-task-child-breadcrumb">
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                  onClick={session.closeChildSession}
                >
                  ← 返回主任务会话
                </button>
                <span className={previewStyles.childBreadcrumbTitle} title={session.childView.title}>
                  子 Agent · {session.childView.title}
                </span>
              </div>
            ) : null}

            <div className={previewStyles.streamArea}>
              {session.childView !== null ? (
                session.childView.loading ? (
                  <div className={previewStyles.streamStateWrap}>
                    <Spinner size="sm" label="正在加载子 Agent 执行记录…" />
                  </div>
                ) : session.childView.error !== undefined ? (
                  <div className={previewStyles.streamStateWrap}>
                    <Notice variant="banner" tone="err" icon="alert">
                      {session.childView.error}
                    </Notice>
                  </div>
                ) : session.childView.items.length === 0 ? (
                  <div className={previewStyles.streamStateWrap}>
                    <EmptyState icon="agent" title="暂无子会话记录" description="该子 Agent 尚未产出可见消息。" />
                  </div>
                ) : (
                  <ScrollPane
                    focusable
                    ariaLabel="子 Agent 会话预览"
                    className="ed-child-view child-viewer-scroll"
                    scrollerClassName="ed-child-scroll"
                    contentClassName="ed-child-body"
                    stickyBottom={{
                      key: `${task.chatId}:child:${session.childView.childRef}`,
                      initialPinned: true,
                      signature: `${session.childView.childRef}:${session.childView.items.length}`,
                      jumpLabel: CHAT_UI.jumpToBottom,
                      jumpIcon: <Icon name="chev" className="chev dn" />,
                    }}
                  >
                    <MessageList
                      items={session.childView.items}
                      engine={task.engine}
                      cwd={cwd}
                      {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
                      v3={session.v3Ready}
                      features={session.features}
                      loadBlob={session.loadBlob}
                      loadImage={session.loadImage}
                      {...(props.onOpenFile !== undefined
                        ? { onOpenFile: (path, line) => props.onOpenFile?.(path, line, cwd) }
                        : {})}
                    />
                  </ScrollPane>
                )
              ) : !session.canSubscribe ? (
                <div className={previewStyles.streamStateWrap}>
                  <EmptyState
                    icon="worktree"
                    title="实时会话预览暂不可用"
                    description="当前连接未开启实时会话订阅，可在右侧状态栏查看任务态势，或点击右上角「进入任务会话 ↗」查看完整内容。"
                  />
                </div>
              ) : !effectiveOnline ? (
                <div className={previewStyles.streamStateWrap}>
                  <EmptyState
                    icon="alert"
                    title="设备当前离线"
                    description="恢复连接后将自动同步该任务的实时会话记录与运行状态。"
                  />
                </div>
              ) : !session.synced && streamItems.length === 0 ? (
                <div className={previewStyles.streamStateWrap}>
                  <Spinner size="sm" label="正在同步任务会话记录…" />
                </div>
              ) : streamItems.length === 0 ? (
                <div className={previewStyles.streamStateWrap}>
                  <EmptyState
                    icon="agent"
                    title="暂无会话消息"
                    description={
                      isLiveRunning
                        ? '任务已启动，正在等待 Agent 输出第一条进展…'
                        : '该任务尚未产生可见消息，可随时点击右上角进入完整会话。'
                    }
                  />
                </div>
              ) : (
                <ScrollPane
                  focusable
                  ariaLabel="任务会话只读预览"
                  className="ed-child-view child-viewer-scroll"
                  scrollerClassName="ed-child-scroll"
                  contentClassName="ed-child-body"
                  stickyBottom={{
                    key: task.chatId,
                    initialPinned: true,
                    signature: scrollSignature,
                    jumpLabel: CHAT_UI.jumpToBottom,
                    jumpIcon: <Icon name="chev" className="chev dn" />,
                  }}
                >
                  {session.state.historyBeforeSeq !== undefined ? (
                    <div className="subtask-older-wrap">
                      <Button
                        size="sm"
                        disabled={session.loadingOlderHistory}
                        onClick={() => void session.loadOlderHistory()}
                      >
                        {session.loadingOlderHistory ? '正在加载更早记录…' : '加载更早历史'}
                      </Button>
                    </div>
                  ) : null}
                  <MessageList
                    items={streamItems}
                    engine={task.engine}
                    cwd={cwd}
                    {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
                    v3={session.v3Ready}
                    features={session.features}
                    loadBlob={session.loadBlob}
                    loadImage={session.loadImage}
                    onOpenChildSession={handleOpenChildSession}
                    {...(focusTarget !== undefined ? { focusTarget } : {})}
                    {...(props.onOpenFile !== undefined
                      ? { onOpenFile: (path, line) => props.onOpenFile?.(path, line, cwd) }
                      : {})}
                  />
                </ScrollPane>
              )}
            </div>

            <footer className={previewStyles.streamFooter}>
              <div className={previewStyles.streamFooterLeft}>
                {isLiveRunning ? <span className={previewStyles.pulseDot} aria-hidden="true" /> : null}
                <span className={previewStyles.streamFooterText}>
                  {activeTool !== undefined
                    ? `正在执行 ${activeTool.name}${activeTool.summary ? ` · ${activeTool.summary}` : ''}`
                    : session.state.turnState === 'running'
                      ? '只读实时预览 · 主 Agent 正在处理中…'
                      : bgDetail !== undefined
                        ? `只读实时预览 · ${bgDetail}`
                        : session.reconnected && !session.synced
                          ? '连接恢复中，正在对账会话事件…'
                          : '只读实时预览 · 不切离设备总控'}
                </span>
              </div>
              <div className={previewStyles.streamFooterActions}>
                {props.onQuickReplyTask !== undefined ? (
                  <button
                    type="button"
                    className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                    onClick={handleQuickReply}
                  >
                    引用回复
                  </button>
                ) : null}
                <button
                  type="button"
                  className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                  onClick={() => (task.deviceId !== undefined ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId) : props.onEnterTask(task.chatId, task.projectPath))}
                >
                  进会话交互 ↗
                </button>
              </div>
            </footer>
          </div>
        ) : null}

        {showStatusPane ? (
          <aside
            className={`${previewStyles.statusRail} ${compact ? previewStyles.statusRailFull : ''}`}
            aria-label="任务进度与 Agent 运行状态"
          >
            <HostTaskStatusSidebar
              task={task}
              summary={session.effectiveSummary}
              runtimeSnapshot={session.runtimeSnapshot}
              activePrimaryTools={session.activePrimaryTools}
              diffSummary={session.diffSummary}
              canSubscribe={session.canSubscribe}
              onRefreshDiff={() => void session.refreshDiff()}
              onFocusTool={handleFocusTool}
              onOpenChildSession={handleOpenChildSession}
              {...(props.onOpenFile !== undefined ? { onOpenFile: props.onOpenFile } : {})}
            />
          </aside>
        ) : null}
      </div>
    </div>
  )
}

/**
 * 右侧画布任务预览：
 * - 以 `key={task.chatId}` 挂载内部订阅体，切换任务时干净释放旧订阅、零串台；
 * - 宽屏双栏（实时只读会话流 + 可折叠 Agent/Plan/交付状态栏），窄屏自动切换双 Tab。
 */
export function HostCanvasTaskPreview(props: HostCanvasTaskPreviewProps): ReactNode {
  if (props.task === undefined) {
    return (
      <div className={styles.docShell}>
        <div className={styles.emptyCard}>该任务已归档或不在当前活跃列表中。</div>
      </div>
    )
  }
  return <HostCanvasTaskPreviewBody key={props.task.chatId} {...props} task={props.task} />
}
