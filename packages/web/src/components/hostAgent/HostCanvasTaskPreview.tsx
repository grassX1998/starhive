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
import { basename, KIND_LABEL } from '../../copy'
import { CopyTaskIdButton } from '../CopyTaskIdButton'
import { ReadOnlyChatFooter, StandardChatTimeline, UnifiedChatSurface } from '../chatSurface'
import { DecisionCardItem, decisionKeyOf } from './DecisionCardItem'
import type { PromotionApproveOptions, PromotionApproveResult } from './promotionDecisionActions'
import { buildTaskReplyContext } from './HostAgentConfirmationActions'
import {
  HostCanvasMissionPreview,
  isMissionTask,
  type HostCanvasTaskActionContext,
  type MissionStageTarget,
} from './HostCanvasMissionPreview'

export type { HostCanvasTaskActionContext }
import previewStyles from './HostTaskPreview.module.css'
import { HostTaskStatusSidebar } from './HostTaskStatusSidebar'
import styles from './HostWorkspace.module.css'
import {
  isTaskCopyApplied, isTaskMerged, primaryBadgeLabel, secondaryCiBadgeOf,
  secondaryConfirmationBadgeOf, taskBackgroundDetail, taskPrimaryStatus, workspaceModeBadgeLabel,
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
  onApprovePromotion?: (item: HostAgentPendingDecision, options?: PromotionApproveOptions) => Promise<PromotionApproveResult>
  onRespondPromotion?: (chatId: string, requestId: string, action: 'dismiss' | 'reject', note?: string, targetDeviceId?: string) => Promise<boolean>
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  /** 可选：点击 Mission 阶段关联子任务时的原地预览回调（未传时回退 onEnterTask）。 */
  onPreviewStageTask?: (target: MissionStageTarget) => void
  onPreviewOwnerPlan?: (target: { chatId: string; projectPath?: string; deviceId?: string }) => void
  onMissionOwnerPlanResolved?: (ownerPlanChatId: string | undefined) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  /** 可选：已归档任务的一键恢复回调（调用 task.reopen）。 */
  archived?: boolean
  reopening?: boolean
  onReopenTask?: () => void | Promise<void>
  /** 可选：Mission 状态变更后的刷新回调。 */
  onMissionChanged?: () => void
  onOpenFile?: (path: string, line?: number, projectPath?: string) => void
  onToast?: (message: string) => void
  /** 可选：开启可交互模式（用于 Scenario 子 Task 弹窗，允许发指令与停止/归档）。 */
  interactive?: boolean
  /** 可选：注入额外头部操作（如停止、关闭弹窗）。 */
  extraHeaderActions?: (ctx: HostCanvasTaskActionContext) => ReactNode
  /** 可选：替换底部只读条为自定义可交互输入区。 */
  customFooter?: (ctx: HostCanvasTaskActionContext) => ReactNode
}

function pillClassForStatus(
  status: ReturnType<typeof taskPrimaryStatus>,
  blockedKind: HostAgentTaskDigest['blockedKind'],
): string {
  if (status === 'blocked') {
    return `${styles.pill} ${blockedKind === 'approval' ? styles.pillErr : styles.pillWarn}`
  }
  const map: Partial<Record<ReturnType<typeof taskPrimaryStatus>, string | undefined>> = {
    running: styles.pillRun,
    subrunning: styles.pillSubRun,
    auto_merging: styles.pillAutoMerge,
    merged: styles.pillOk,
    unconfirmed: styles.pillWarn,
  }
  return map[status] ? `${styles.pill} ${map[status]}` : (styles.pill ?? '')
}

interface HostCanvasTaskPreviewBodyProps extends Omit<HostCanvasTaskPreviewProps, 'task'> {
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
      if (width > 0) setCompact(width < COMPACT_CANVAS_WIDTH)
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
    ...(props.interactive === true ? { interactive: true } : {}),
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
  const isArchived = props.archived === true || props.liveSummary?.archived === true
  const status = taskPrimaryStatus(task, confirmation?.state === 'pending')
  const primaryLabel = isArchived ? '已归档' : primaryBadgeLabel(task, status, confirmation)
  const confBadgeLabel = secondaryConfirmationBadgeOf(status, confirmation)
  const bgDetail = taskBackgroundDetail(task)
  const ciBadge = secondaryCiBadgeOf(task)
  const canArchive = isTaskMerged(task) || (props.interactive === true && status === 'idle')
  const cwd =
    session.effectiveSummary.worktree?.path ?? session.effectiveSummary.cwd ?? task.projectPath

  const streamItems = session.state.items
  const isTurnRunning = session.synced
    ? session.state.turnState === 'running'
    : session.state.turnState === 'running' || task.turnState === 'running'
  const runningSubCount = session.runtimeSnapshot.runningSubagents + session.runtimeSnapshot.runningBgTasks
  const hasRunningBgTasks = runningSubCount > 0
  const isLiveRunning = isTurnRunning || hasRunningBgTasks
  const actionCtx: HostCanvasTaskActionContext = { isRunning: isTurnRunning, isTurnRunning, hasRunningBgTasks, runningBgCount: runningSubCount, disabled }
  const activeTool = session.activePrimaryTools[0]
  const planTasksCount = session.runtimeSnapshot.planState?.tasks?.length ?? session.runtimeSnapshot.todo?.items.length ?? session.runtimeSnapshot.latestPlan?.stepItems?.length ?? 0

  const handleQuickReply = (): void => {
    props.onQuickReplyTask?.(buildTaskReplyContext(task, confirmation))
  }

  const showStreamPane = !compact || narrowTab === 'stream'
  const showStatusPane = compact ? narrowTab === 'status' : statusRailOpen
  const activeController = session.childController ?? session.controller

  const footerStatusText =
    isArchived
      ? '任务已归档 · 保留完整上下文与计划文档，可一键恢复继续对话'
      : activeTool !== undefined
      ? `正在执行 ${activeTool.name}${activeTool.summary ? ` · ${activeTool.summary}` : ''}`
      : session.state.turnState === 'running'
        ? '只读实时预览 · 主 Agent 正在处理中…'
        : bgDetail !== undefined
          ? `只读实时预览 · ${bgDetail}`
          : session.reconnected && !session.synced
            ? '连接恢复中，正在对账会话事件…'
            : '只读实时预览 · 不切离设备总控'

  const headerNode = (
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
            <span
              data-testid={`host-canvas-task-conf-${task.chatId}`}
              className={`${styles.pill} ${styles.pillWarn}`}
              title={confirmation?.summary}
            >
              {confBadgeLabel}
            </span>
          ) : null}
        </div>
        <div className={previewStyles.headerBadges}>
          {task.isRemote === true || task.deviceHostname !== undefined ? (
            <span
              data-testid={`host-canvas-task-remote-${task.chatId}`}
              className={`${styles.remoteDevicePill} ${task.turnState === 'offline' ? styles.remoteDevicePillOffline : ''}`}
            >
              <span
                className={`${styles.remoteDot} ${task.turnState === 'offline' ? styles.remoteDotOffline : ''}`}
                aria-hidden="true"
              />
              <span>[{task.deviceHostname ?? task.deviceId}]</span>
            </span>
          ) : null}
          <span className={styles.pill}>{basename(task.projectPath)}</span>
          <span className={styles.pill}>{KIND_LABEL[task.engine] ?? task.engine}</span>
          <CopyTaskIdButton taskId={task.chatId} />
          {workspaceModeBadgeLabel(task.workspaceMode) !== null ? (
            <span data-testid={`host-canvas-task-ws-${task.chatId}`} className={styles.pill}>{workspaceModeBadgeLabel(task.workspaceMode)}</span>
          ) : null}
          {isTaskCopyApplied(task) ? (
            <span data-testid={`host-canvas-task-copy-applied-${task.chatId}`} className={`${styles.pill} ${styles.pillOk}`}>已回写</span>
          ) : null}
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
          <button type="button" className={`${styles.btn} ${styles.btnXs}`} onClick={handleQuickReply}>
            ↩ 引用回复
          </button>
        ) : null}
        {isArchived && props.onReopenTask !== undefined ? (
          <button type="button" className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`} disabled={!props.connectionOpen || !effectiveOnline || props.reopening === true} data-testid="host-canvas-task-reopen-btn" onClick={() => void props.onReopenTask?.()}>
            {props.reopening === true ? '恢复中…' : '恢复继续对话'}
          </button>
        ) : null}
        {!isArchived && canArchive && props.onArchiveTask !== undefined ? (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnOk}`}
            disabled={disabled}
            onClick={() =>
              task.deviceId !== undefined
                ? props.onArchiveTask?.(task.chatId, task.projectPath, task.deviceId)
                : props.onArchiveTask?.(task.chatId, task.projectPath)
            }
          >
            归档
          </button>
        ) : null}
        {!isArchived || props.onReopenTask === undefined ? (
          <button
            type="button"
            className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`}
            onClick={() =>
              task.deviceId !== undefined
                ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                : props.onEnterTask(task.chatId, task.projectPath)
            }
          >
            进入任务会话 ↗
          </button>
        ) : null}
        {props.extraHeaderActions?.(actionCtx)}
      </div>
    </header>
  )

  const compactTabsNode = compact ? (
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
  ) : null

  const bannersNode = (
    <>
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
                    const ok =
                      targetDev !== undefined
                        ? await props.onAnswerApproval(dec.chatId, dec.requestId, choice, msg, targetDev)
                        : await props.onAnswerApproval(dec.chatId, dec.requestId, choice, msg)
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
                    const ok =
                      targetDev !== undefined
                        ? await props.onAnswerQuestion(dec.chatId, dec.requestId, answers, targetDev)
                        : await props.onAnswerQuestion(dec.chatId, dec.requestId, answers)
                    if (ok) setResolvedFeedback(`已提交回答至「${dec.taskTitle}」，状态将自动收敛`)
                  } finally {
                    setBusyDecisionKey(null)
                  }
                }}
                onCancelQuestion={async () => {
                  if (!props.onCancelQuestion) return
                  setBusyDecisionKey(dKey)
                  try {
                    const targetDev = dec.deviceId ?? task.deviceId
                    const ok =
                      targetDev !== undefined
                        ? await props.onCancelQuestion(dec.chatId, dec.requestId, targetDev)
                        : await props.onCancelQuestion(dec.chatId, dec.requestId)
                    if (ok) setResolvedFeedback(`已跳过「${dec.taskTitle}」的提问`)
                  } finally {
                    setBusyDecisionKey(null)
                  }
                }}
                {...(props.onApprovePromotion !== undefined ? { onApprovePromotion: async options => { setBusyDecisionKey(dKey); try { const res = await props.onApprovePromotion!(dec, options); if (res.ok) setResolvedFeedback(`已为「${dec.taskTitle}」晋升工作区`); return res } finally { setBusyDecisionKey(null) } } } : {})}
                {...(props.onRespondPromotion !== undefined ? { onRespondPromotion: async (action, note) => { setBusyDecisionKey(dKey); try { const ok = await props.onRespondPromotion!(dec.chatId, dec.requestId, action, note, dec.deviceId ?? task.deviceId); if (ok) setResolvedFeedback(action === 'reject' ? `已将修改意见退回至「${dec.taskTitle}」` : `已关闭「${dec.taskTitle}」的晋升申请`); return ok } finally { setBusyDecisionKey(null) } } } : {})}
              />
            )
          })}
        </div>
      ) : task.blockedSummary ? (
        <div className={previewStyles.decisionDock}>
          <div className={styles.blockedBox}>
            {task.blockedKind === 'approval' ? '等待审批：' : task.blockedKind === 'promotion' ? '等待晋升确认：' : '等待提问作答：'}
            {task.blockedSummary}
          </div>
        </div>
      ) : confirmation !== undefined ? (
        <div className={previewStyles.decisionDock}>
          <div className={styles.blockedBox}>待确认摘要：{confirmation.summary}</div>
        </div>
      ) : null}
    </>
  )

  const timelineNode = !showStreamPane ? null : session.childView !== null &&
    session.childController !== null ? (
    <StandardChatTimeline
      controller={session.childController}
      items={session.childView.items}
      engine={task.engine}
      cwd={cwd}
      {...(props.deviceHome !== undefined ? { deviceHome: props.deviceHome } : {})}
      v3={session.v3Ready}
      features={session.features}
      loadBlob={session.loadBlob}
      loadImage={session.loadImage}
      scrollKey={`${task.chatId}:child:${session.childView.childRef}`}
      ariaLabel="子 Agent 会话预览"
      loadingLabel="正在加载子 Agent 执行记录…"
      emptyTitle="暂无子会话记录"
      emptyDescription="该子 Agent 尚未产出可见消息。"
      {...(props.onOpenFile !== undefined
        ? { onOpenFile: (path, line) => props.onOpenFile?.(path, line, cwd) }
        : {})}
    />
  ) : (
    <StandardChatTimeline
      controller={session.controller}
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
      scrollKey={task.chatId}
      ariaLabel="任务会话只读预览"
      loadingLabel="正在同步任务会话记录…"
      emptyTitle="暂无会话消息"
      emptyDescription={
        isLiveRunning
          ? '任务已启动，正在等待 Agent 输出第一条进展…'
          : '该任务尚未产生可见消息，可随时点击右上角进入完整会话。'
      }
      offlineTitle="设备当前离线"
      offlineDescription="恢复连接后将自动同步该任务的实时会话记录与运行状态。"
      unsupportedTitle="实时会话预览暂不可用"
      unsupportedDescription="当前连接未开启实时会话订阅，可在右侧状态栏查看任务态势，或点击右上角「进入任务会话 ↗」查看完整内容。"
      {...(props.onOpenFile !== undefined
        ? { onOpenFile: (path, line) => props.onOpenFile?.(path, line, cwd) }
        : {})}
    />
  )

  const footerNode = showStreamPane ? (
    props.customFooter !== undefined ? (
      props.customFooter(actionCtx)
    ) : (
      <ReadOnlyChatFooter
        className={previewStyles.streamFooter}
        running={isLiveRunning}
        statusText={footerStatusText}
        actions={
          <>
            {isArchived && props.onReopenTask !== undefined ? (
              <button type="button" className={`${styles.btn} ${styles.btnXs} ${styles.btnPri}`} disabled={!props.connectionOpen || !effectiveOnline || props.reopening === true} data-testid="host-canvas-task-footer-reopen-btn" onClick={() => void props.onReopenTask?.()}>
                {props.reopening === true ? '恢复中…' : '恢复继续对话'}
              </button>
            ) : null}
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
              onClick={() =>
                task.deviceId !== undefined
                  ? props.onEnterTask(task.chatId, task.projectPath, task.deviceId)
                  : props.onEnterTask(task.chatId, task.projectPath)
              }
            >
              进会话交互 ↗
            </button>
          </>
        }
      />
    )
  ) : undefined

  const sideRailNode = showStatusPane ? (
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
  ) : undefined

  return (
    <UnifiedChatSurface
      rootRef={rootRef}
      variant="preview"
      controller={activeController}
      className={previewStyles.previewRoot}
      bodyClassName={previewStyles.splitBody}
      mainColumnClassName={previewStyles.streamPane}
      testId={`host-canvas-task-${task.chatId}`}
      mainColumnTestId="host-task-stream-pane"
      header={headerNode}
      compactTabs={compactTabsNode}
      banners={showStreamPane ? bannersNode : undefined}
      showBuiltInStatusBanner={showStreamPane}
      {...(showStreamPane && session.childView !== null
        ? {
            childBreadcrumb: {
              title: `子 Agent · ${session.childView.title}`,
              backLabel: '← 返回主任务会话',
              onBack: session.closeChildSession,
              testId: 'host-task-child-breadcrumb',
            },
          }
        : {})}
      timeline={timelineNode}
      footer={footerNode}
      sideRail={sideRailNode}
    />
  )
}

/**
 * 右侧画布任务预览：
 * - 复用 UnifiedChatSurface + StandardChatTimeline 与统一 chatCore 订阅/SWR 缓存层；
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
  if (isMissionTask(props.task, props.liveSummary)) {
    return (
      <HostCanvasMissionPreview
        key={`mission:${props.task.chatId}`}
        deviceId={props.deviceId}
        connection={props.connection}
        connectionOpen={props.connectionOpen}
        deviceOnline={props.deviceOnline}
        task={props.task}
        {...(props.liveSummary !== undefined ? { liveSummary: props.liveSummary } : {})}
        disabled={props.disabled}
        onEnterTask={props.onEnterTask}
        {...(props.onPreviewStageTask !== undefined ? { onPreviewStageTask: props.onPreviewStageTask } : {})}
        {...(props.onPreviewOwnerPlan !== undefined ? { onPreviewOwnerPlan: props.onPreviewOwnerPlan } : {})}
        {...(props.onMissionOwnerPlanResolved !== undefined ? { onMissionOwnerPlanResolved: props.onMissionOwnerPlanResolved } : {})}
        {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
        {...(props.onMissionChanged !== undefined ? { onMissionChanged: props.onMissionChanged } : {})}
        {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
        {...(props.extraHeaderActions !== undefined ? { extraHeaderActions: props.extraHeaderActions } : {})}
      />
    )
  }
  return <HostCanvasTaskPreviewBody key={props.task.chatId} {...props} task={props.task} />
}
