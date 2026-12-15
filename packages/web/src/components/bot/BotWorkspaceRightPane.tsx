import {
  filterBotOwnedSubtasks, inferBotKindFromId, isTargetInBotScope, listActiveScenarioBotIdsFromBots,
  type BotDefinition, type BotScopedSubtasks, type BotTagsRecord, type CronJob,
  type CronJobUpsertInput, type CronRunRecord, type DeviceSummary,
  type HostAgentReplyContext, type HostAgentStateBoard,
  type HostAgentTaskDigest, type HostProposal, type Project, type ScenarioFlow,
  type ScenarioFlowRunRecord, type ScenarioFlowUpsertInput, type SessionReviewSuggestion,
  type TaskTriggerRecord,
} from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import { basename } from '../../copy'
import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import { Button } from '../../ui'
import { CronPanel } from '../hostAgent/CronPanel'
import { HostControlPanel } from '../hostAgent/HostControlPanel'
import { HostCronDetailView, resolveCronActiveTasks } from '../hostAgent/HostCronDetailView'
import styles from '../hostAgent/HostWorkspace.module.css'
import { buildTriggerTaskTitleMap, countActiveTriggers } from '../hostAgent/taskTriggerFormat'
import { TaskTriggerCompactBanner, TaskTriggerPanelCard } from '../hostAgent/TaskTriggerSection'
import { BotRightCanvasOverview, type BotOnboardingBridge } from './BotRightCanvasOverview'
import { FlowPanel } from './FlowPanel'

export type BotSideTab = 'tasks' | 'flow' | 'scope'
export type BotRightCanvasTab = null | 'crons' | `cron:${string}`

export type { BotScopedSubtasks }

/** 按统一 Bot 任务归属规则（与左侧卡片摘要共用 `@starhive/protocol` `isTaskOwnedByBot`）筛选子任务与关联待决策/待确认项。 */
export function filterBotDispatchedSubtasks(
  board: HostAgentStateBoard | null,
  botOrId: string | Pick<BotDefinition, 'id' | 'kind'>,
  allBots?: readonly Pick<BotDefinition, 'id' | 'kind' | 'archived'>[],
): BotScopedSubtasks {
  const botId = typeof botOrId === 'string' ? botOrId : botOrId.id
  const botKind = typeof botOrId === 'string' ? inferBotKindFromId(botOrId) : botOrId.kind
  return filterBotOwnedSubtasks(board, {
    botId,
    botKind,
    ...(allBots !== undefined
      ? { listActiveScenarioBotIds: () => listActiveScenarioBotIdsFromBots(allBots) }
      : {}),
  })
}

export interface BotWorkspaceRightPaneProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  tags: BotTagsRecord
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  hostOffline: boolean
  sideTab: BotSideTab
  treeCollapsed: boolean
  treeWidth: number
  onSideTabChange: (tab: BotSideTab) => void
  onTreeWidth: (width: number) => void
  onToggleTree: () => void
  onShowTree: () => void
  subtasks: BotScopedSubtasks
  proposals?: readonly HostProposal[]
  crons: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
  triggers?: readonly TaskTriggerRecord[]
  onCancelTrigger?: (triggerId: string) => Promise<boolean>
  canvasTab?: BotRightCanvasTab
  onCanvasTabChange?: (tab: BotRightCanvasTab) => void
  onToast?: (message: string) => void
  flows?: readonly ScenarioFlow[]
  flowRuns?: readonly ScenarioFlowRunRecord[]
  memoryDraft: string
  onMemoryDraftChange: (next: string) => void
  onSaveMemory: (content: string) => Promise<boolean>
  onCompressNow: () => Promise<void>
  onFocusDecision: (decisionKey: string) => void
  onLocateReport?: (seq: number) => void
  onQuickReplyTask?: (replyTo: HostAgentReplyContext) => void
  onInspectTask?: (chatId: string) => void
  onInspectProposal?: (proposalId: string) => void
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onBatchPauseDelivery?: (tasks: readonly HostAgentTaskDigest[]) => void | Promise<void>
  onEditBot?: () => void
  onCreateBot?: () => void
  onOpenSettings?: () => void
  onboarding?: BotOnboardingBridge
  canWrite?: boolean
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onUpsertFlow?: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow?: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow?: (flowId: string) => Promise<boolean>
  onRunFlowNow?: (flowId: string) => Promise<boolean>
  onReviewSessionNow?: () => Promise<SessionReviewSuggestion[]>
  reviewSuggestions?: readonly SessionReviewSuggestion[]
  onResolveReviewSuggestion?: (fingerprint: string, decision: 'apply' | 'dismiss') => Promise<boolean>
  onboardingDismissed?: boolean
  onReopenOnboarding?: () => void
  busyAction: boolean
}

/**
 * Scenario Bot / Starhive Bot 右侧工作区（Activity Bar + 侧面板 + 主展示区）。
 */
export function BotWorkspaceRightPane(props: BotWorkspaceRightPaneProps): ReactNode {
  const { bot, allBots, tags, devices, projects, hostOffline, sideTab, treeCollapsed, treeWidth, subtasks } = props

  const [internalCanvasTab, setInternalCanvasTab] = useState<BotRightCanvasTab>(null)
  const activeCanvas: BotRightCanvasTab =
    props.canvasTab !== undefined ? props.canvasTab : internalCanvasTab
  const setActiveCanvas = (next: BotRightCanvasTab): void => {
    if (props.onCanvasTabChange !== undefined) props.onCanvasTabChange(next)
    else setInternalCanvasTab(next)
  }

  const deviceNameById = useMemo(
    () => new Map(devices.map(d => [d.deviceId, d.hostname])),
    [devices],
  )
  const scopedProjects = useMemo(
    () =>
      projects.filter(p =>
        isTargetInBotScope(bot, { deviceId: p.deviceId, projectPath: p.path }, tags),
      ),
    [bot, projects, tags],
  )
  const hostManagedProjects = useMemo(
    () => scopedProjects.filter(p => p.deviceId === bot.hostDeviceId).map(p => p.path),
    [bot.hostDeviceId, scopedProjects],
  )
  const overlappingBots = useMemo(() => {
    if (bot.kind !== 'scenario') return []
    const out: BotDefinition[] = []
    for (const other of allBots) {
      if (other.id === bot.id || other.archived === true || other.kind !== 'scenario') continue
      const sharesProject = scopedProjects.some(p =>
        isTargetInBotScope(other, { deviceId: p.deviceId, projectPath: p.path }, tags),
      )
      const sharesDevice = (bot.scope.deviceIds ?? []).some(id =>
        isTargetInBotScope(other, { deviceId: id }, tags),
      )
      if (sharesProject || sharesDevice) out.push(other)
    }
    return out
  }, [allBots, bot, scopedProjects, tags])

  const attentionCount =
    subtasks.decisions.length +
    subtasks.confirmations.filter(c => c.state === 'pending').length
  const taskCount = subtasks.tasks.length
  const enabledCronsCount = props.crons.filter(j => j.enabled).length
  const triggers = props.triggers ?? []
  const activeTriggerCount = useMemo(() => countActiveTriggers(triggers), [triggers])
  const triggerTaskTitles = useMemo(() => buildTriggerTaskTitleMap(subtasks.tasks), [subtasks.tasks])
  const flowCount = (props.flows?.length ?? 0) + props.crons.length
  const flowBadgeCount = flowCount + activeTriggerCount
  const proposals = props.proposals ?? []
  const hostName = deviceNameById.get(bot.hostDeviceId) ?? bot.hostDeviceId

  const clickTab = (target: BotSideTab): void => {
    if (sideTab === target && !treeCollapsed) { props.onToggleTree(); return }
    props.onSideTabChange(target)
    if (treeCollapsed) props.onShowTree()
  }

  const handleOpenTaskById = (chatId: string, targetDeviceId?: string): void => {
    if (props.onInspectTask !== undefined) { props.onInspectTask(chatId); return }
    const task = subtasks.tasks.find(t => t.chatId === chatId)
    if (task === undefined) { props.onToast?.('该目标任务已归档或不在当前活跃列表中'); return }
    props.onEnterTask(task.chatId, task.projectPath, targetDeviceId ?? task.deviceId ?? bot.hostDeviceId)
  }

  const overlapHintNode =
    overlappingBots.length > 0 ? (
      <div className={styles.card} data-testid="bot-overlap-hint">
        <div className={styles.cardHead}>
          <span>同领地协作提示</span>
        </div>
        <div className={styles.emptyCard}>
          与 {overlappingBots.map(b => `「${b.name}」`).join('、')} 共享部分设备或项目；Git 项目默认独立 Worktree 并行，非 Git 原地任务由独占锁防冲突。
        </div>
      </div>
    ) : null

  return (
    <div className={styles.hostPane} data-testid="bot-workspace-right-pane">
      <nav className={styles.actbar} role="tablist" aria-label="Bot 工作区侧栏">
        <button
          type="button"
          role="tab"
          aria-selected={sideTab === 'tasks' && !treeCollapsed}
          className={`${styles.actBtn} ${sideTab === 'tasks' && !treeCollapsed ? styles.actBtnOn : ''}`}
          title={`子任务（${taskCount}）`}
          aria-label="子任务"
          data-testid="bot-side-tab-tasks"
          onClick={() => clickTab('tasks')}
        >
          <Icon name="agent" />
          {attentionCount > 0 ? (
            <span className={styles.actDot} aria-hidden="true" />
          ) : taskCount > 0 ? (
            <span className={styles.actBadge}>{taskCount}</span>
          ) : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={sideTab === 'flow' && !treeCollapsed}
          className={`${styles.actBtn} ${sideTab === 'flow' && !treeCollapsed ? styles.actBtnOn : ''}`}
          title={`Flow 与定时任务（${flowBadgeCount}）`}
          aria-label="Flow 与定时任务"
          data-testid="bot-side-tab-flow"
          onClick={() => clickTab('flow')}
        >
          <Icon name="clock" />
          {flowBadgeCount > 0 ? <span className={styles.actBadge}>{flowBadgeCount}</span> : null}
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={sideTab === 'scope' && !treeCollapsed}
          className={`${styles.actBtn} ${sideTab === 'scope' && !treeCollapsed ? styles.actBtnOn : ''}`}
          title="领地与记忆"
          aria-label="领地与记忆"
          data-testid="bot-side-tab-scope"
          onClick={() => clickTab('scope')}
        >
          <Icon name="layers" />
        </button>
      </nav>

      {!treeCollapsed ? (
        <>
          <aside
            className={styles.sidePane}
            data-testid="bot-side-pane"
            style={{ width: treeWidth || DEFAULT_WORKSPACE_LAYOUT.treeWidth }}
          >
            {sideTab === 'tasks' ? (
              <HostControlPanel
                title="子任务"
                tasks={subtasks.tasks}
                decisions={subtasks.decisions}
                confirmations={subtasks.confirmations}
                proposals={proposals}
                showProposals={proposals.length > 0}
                activeCanvasId=""
                disabled={hostOffline || props.busyAction}
                emptyTasksText="暂无本 Bot 派发的子任务。可在左侧对话中下达指令，Bot 会按领地派发并追踪子任务。"
                onFocusDecision={props.onFocusDecision}
                {...(props.onLocateReport !== undefined ? { onLocateReport: props.onLocateReport } : {})}
                {...(props.onQuickReplyTask !== undefined ? { onQuickReplyTask: props.onQuickReplyTask } : {})}
                onPreviewTask={handleOpenTaskById}
                onEnterTask={props.onEnterTask}
                {...(props.onInspectProposal !== undefined ? { onInspectProposal: props.onInspectProposal } : {})}
                {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
                {...(props.onBatchPauseDelivery !== undefined ? { onBatchPauseDelivery: props.onBatchPauseDelivery } : {})}
                footer={
                  <>
                    <TaskTriggerCompactBanner
                      triggers={triggers}
                      taskTitles={triggerTaskTitles}
                      disabled={hostOffline || props.busyAction}
                      {...(props.onCancelTrigger !== undefined ? { onCancel: props.onCancelTrigger } : {})}
                      onOpenTask={handleOpenTaskById}
                      onManage={() => clickTab('flow')}
                    />
                    {overlapHintNode}
                  </>
                }
              />
            ) : null}

            {sideTab === 'flow' ? (
              <>
                <div className={styles.sideHead}>
                  <span>Flow 与定时任务</span>
                </div>
                <div className={styles.sideScroll} data-testid="bot-flow-panel">
                  <div className={styles.card} data-testid="bot-cron-list-card">
                    <div className={styles.cardHead}>
                      <span>
                        定时任务（{enabledCronsCount}/{props.crons.length}）
                      </span>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs}`}
                        data-testid="bot-cron-manage-btn"
                        disabled={hostOffline || props.busyAction}
                        onClick={() => setActiveCanvas('crons')}
                      >
                        管理
                      </button>
                    </div>
                    {props.crons.length === 0 ? (
                      <div className={styles.emptyCard}>
                        尚未为当前 Bot 配置定时任务。点击右上角「管理」创建，或在左侧对话中直接让 Bot 配置。
                      </div>
                    ) : (
                      <div>
                        {props.crons.map(job => {
                          const triggerText =
                            job.trigger.kind === 'schedule'
                              ? job.trigger.expr
                              : `事件: ${job.trigger.on}`
                          const activeCount = resolveCronActiveTasks(
                            job.id,
                            proposals,
                            subtasks.tasks,
                            props.recentRuns,
                          ).length
                          const selected = activeCanvas === `cron:${job.id}`
                          return (
                            <div
                              key={job.id}
                              data-testid={`bot-cron-card-${job.id}`}
                              role="button"
                              tabIndex={0}
                              className={`${styles.taskRow} ${styles.taskRowInteractive} ${
                                selected ? styles.taskRowSel : ''
                              }`}
                              onClick={() => setActiveCanvas(`cron:${job.id}`)}
                              onKeyDown={e => {
                                if (e.key === 'Enter' || e.key === ' ') {
                                  e.preventDefault()
                                  setActiveCanvas(`cron:${job.id}`)
                                }
                              }}
                            >
                              <div className={styles.rowTop}>
                                <span className={styles.rowTitle} title={job.name}>
                                  {job.name}
                                </span>
                                <button
                                  type="button"
                                  role="switch"
                                  aria-checked={job.enabled}
                                  aria-label={`切换定时任务 ${job.name}`}
                                  className={`${styles.tog} ${job.enabled ? styles.togOn : ''}`}
                                  disabled={hostOffline || props.busyAction}
                                  onClick={e => {
                                    e.stopPropagation()
                                    void props.onToggleCron(job.id, !job.enabled)
                                  }}
                                />
                              </div>
                      <div className={styles.rowMeta}>
                        <span className={styles.pill}>{job.scope.kind === 'project' ? basename(job.scope.projectPath) : '设备'}</span>
                        <span className={styles.branchTag}>{triggerText}</span>
                        <span className={styles.pill}>
                          {job.action.mode === 'task' ? '直接执行' : job.action.mode === 'proposal' ? '提案先行' : '仅汇报'}
                        </span>
                        {activeCount > 0 ? <span className={`${styles.pill} ${styles.pillRun}`}>{activeCount} 个未归档任务</span> : null}
                      </div>
                              <div
                                className={styles.rowActs}
                                style={{ justifyContent: 'space-between' }}
                              >
                                <span className={styles.cardHint}>
                                  {job.lastStatus !== undefined
                                    ? `上次：${job.lastStatus}`
                                    : '尚未运行'}
                                </span>
                                <button
                                  type="button"
                                  className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
                                  disabled={hostOffline || props.busyAction}
                                  onClick={e => {
                                    e.stopPropagation()
                                    void props.onRunCronNow(job.id)
                                  }}
                                >
                                  立即运行
                                </button>
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    )}
                  </div>
                  <TaskTriggerPanelCard
                    triggers={triggers}
                    taskTitles={triggerTaskTitles}
                    disabled={hostOffline || props.busyAction}
                    testId="bot-triggers-card"
                    {...(props.onCancelTrigger !== undefined ? { onCancel: props.onCancelTrigger } : {})}
                    onOpenTask={handleOpenTaskById}
                  />
                  {props.onUpsertFlow !== undefined ? (
                    <FlowPanel
                      hostDeviceId={bot.hostDeviceId}
                      flows={props.flows ?? []}
                      recentRuns={props.flowRuns ?? []}
                      disabled={hostOffline || props.busyAction}
                      onUpsertFlow={props.onUpsertFlow}
                      onToggleFlow={props.onToggleFlow ?? (async () => false)}
                      onDeleteFlow={props.onDeleteFlow ?? (async () => false)}
                      onRunFlowNow={props.onRunFlowNow ?? (async () => false)}
                      {...(props.onReviewSessionNow !== undefined ? { onReviewSessionNow: props.onReviewSessionNow } : {})}
                      {...(props.reviewSuggestions !== undefined ? { reviewSuggestions: props.reviewSuggestions } : {})}
                      currentMemory={props.memoryDraft}
                      {...(props.onResolveReviewSuggestion !== undefined ? { onResolveSuggestion: props.onResolveReviewSuggestion } : {})}
                      onApplyMemoryAddition={addition =>
                        props.onSaveMemory(
                          props.memoryDraft.trim().length > 0 ? `${props.memoryDraft.trimEnd()}\n${addition}\n` : `${addition}\n`,
                        )
                      }
                    />
                  ) : null}
                </div>
              </>
            ) : null}

            {sideTab === 'scope' ? (
              <>
                <div className={styles.sideHead}>
                  <span>领地与记忆</span>
                </div>
                <div className={styles.sideScroll} data-testid="bot-scope-panel">
                  <div className={styles.card}>
                    <div className={styles.cardHead}>
                      <span>宿主与领地</span>
                      {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
                        <button
                          type="button"
                          className={`${styles.btn} ${styles.btnXs}`}
                          onClick={props.onEditBot}
                          data-testid="bot-drawer-edit-btn"
                        >
                          编辑 / 迁移
                        </button>
                      ) : null}
                    </div>
                    <div className={styles.emptyCard} style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                      <div>
                        宿主设备：<strong>{hostName}</strong>{' '}
                        <span style={{ opacity: 0.72 }}>({hostOffline ? '离线' : '在线'})</span>
                      </div>
                      <div>
                        领地模式：
                        {bot.scope.mode === 'cluster'
                          ? '全集群设备与项目'
                          : `${scopedProjects.length} 个匹配项目`}
                      </div>
                      {(bot.scope.tags ?? []).length > 0 ? (
                        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 4 }}>
                          {(bot.scope.tags ?? []).map(tag => (
                            <span key={tag} className={styles.pill}>
                              #{tag}
                            </span>
                          ))}
                        </div>
                      ) : null}
                    </div>
                  </div>

                  {overlapHintNode}

                  <div className={styles.card}>
                    <div className={styles.cardHead}>
                      <span>场景长期记忆 (memory.md)</span>
                      <button
                        type="button"
                        className={`${styles.btn} ${styles.btnXs}`}
                        disabled={hostOffline || props.busyAction}
                        onClick={() => void props.onCompressNow()}
                      >
                        压缩上下文
                      </button>
                    </div>
                    <div className={styles.emptyCard} style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
                      <textarea
                        value={props.memoryDraft}
                        onChange={e => props.onMemoryDraftChange(e.target.value)}
                        disabled={hostOffline}
                        rows={10}
                        placeholder="记录本场景的运维规范、架构约束与排障经验…"
                        style={{
                          width: '100%',
                          resize: 'vertical',
                          fontFamily: 'var(--mono, monospace)',
                          fontSize: 12,
                          padding: 8,
                          borderRadius: 6,
                          border: '1px solid var(--line)',
                          background: 'var(--panel)',
                          color: 'var(--text)',
                        }}
                      />
                      <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                        <Button
                          disabled={hostOffline || props.busyAction}
                          onClick={() => void props.onSaveMemory(props.memoryDraft)}
                          data-testid="bot-save-memory-btn"
                        >
                          保存记忆
                        </Button>
                      </div>
                    </div>
                  </div>
                </div>
              </>
            ) : null}
          </aside>

          <Splitter
            orientation="vertical"
            value={treeWidth}
            min={WORKSPACE_LIMITS.treeWidth.min}
            max={WORKSPACE_LIMITS.treeWidth.max}
            onChange={props.onTreeWidth}
            label="调整 Bot 侧栏宽度"
          />
        </>
      ) : null}

      <main
        className={styles.canvas}
        data-testid="bot-right-canvas"
        aria-label="Scenario 扩展展示区"
      >
        {activeCanvas !== null ? (
          <div className={styles.tabsBar} data-testid="bot-canvas-nav-bar">
            <span style={{ fontSize: 12, fontWeight: 600, color: 'var(--text)' }}>
              {activeCanvas === 'crons'
                ? `定时任务配置 · ${bot.name}`
                : (() => {
                    const id = activeCanvas.slice('cron:'.length)
                    const found = props.crons.find(j => j.id === id)
                    return found ? `定时任务 · ${found.name}` : '定时任务详情'
                  })()}
            </span>
            <button
              type="button"
              className={`${styles.btn} ${styles.btnXs} ${styles.btnGhost}`}
              style={{ marginLeft: 'auto' }}
              aria-label="关闭当前视图"
              onClick={() => setActiveCanvas(null)}
            >
              ×
            </button>
          </div>
        ) : (
          <div className={styles.tabsBar} aria-hidden="true" />
        )}
        <div className={styles.canvasBody}>
          {activeCanvas === 'crons' ? (
            <div className={styles.docShell} data-testid="bot-canvas-crons">
              <div className={styles.docHead}>
                <div>
                  <h2 className={styles.docTitle}>定时任务配置 · {bot.name}</h2>
                  <div className={styles.docSub}>
                    <span>
                      管理归属本 Bot 的定时/事件触发任务；触发产生的任务、提案与汇报均自动归属本 Bot 会话
                    </span>
                  </div>
                </div>
              </div>
              <CronPanel
                scope={{ kind: 'device' }}
                managedProjects={hostManagedProjects}
                jobs={props.crons}
                recentRuns={props.recentRuns}
                disabled={hostOffline || props.busyAction}
                onUpsert={props.onUpsertCron}
                onToggle={props.onToggleCron}
                onDelete={props.onDeleteCron}
                onRunNow={props.onRunCronNow}
                onInspect={jobId => setActiveCanvas(`cron:${jobId}`)}
              />
            </div>
          ) : activeCanvas !== null && activeCanvas.startsWith('cron:') ? (
            (() => {
              const jobId = activeCanvas.slice('cron:'.length)
              const job = props.crons.find(j => j.id === jobId)
              if (job === undefined) {
                return (
                  <div className={styles.docShell}>
                    <div className={styles.emptyCard}>该定时任务已不存在或已被删除。</div>
                  </div>
                )
              }
              return (
                <HostCronDetailView
                  job={job}
                  tasks={subtasks.tasks}
                  confirmations={subtasks.confirmations}
                  proposals={proposals}
                  recentRuns={props.recentRuns}
                  disabled={hostOffline || props.busyAction}
                  onToggle={props.onToggleCron}
                  onRunNow={props.onRunCronNow}
                  onManageCrons={() => setActiveCanvas('crons')}
                  onPreviewTask={handleOpenTaskById}
                  onEnterTask={props.onEnterTask}
                  onInspectProposal={id => {
                    if (props.onInspectProposal !== undefined) props.onInspectProposal(id)
                    else props.onSideTabChange('tasks')
                  }}
                  {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
                />
              )
            })()
          ) : (
            <BotRightCanvasOverview
              bot={bot} allBots={allBots} devices={devices} scopedProjects={scopedProjects}
              allProjects={projects}
              taskCount={taskCount} attentionCount={attentionCount}
              enabledCronsCount={enabledCronsCount} flowCount={flowCount}
              canWrite={props.canWrite ?? true}
              {...(props.onboarding !== undefined ? { onboarding: props.onboarding } : {})}
              {...(props.onToast !== undefined ? { onToast: props.onToast } : {})}
              onOpenCrons={() => setActiveCanvas('crons')}
              onOpenScope={() => { props.onSideTabChange('scope'); if (treeCollapsed) props.onShowTree() }}
              {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
              {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
              {...(props.onEditBot !== undefined ? { onEditBot: props.onEditBot } : {})}
              {...(props.reviewSuggestions !== undefined ? { reviewSuggestions: props.reviewSuggestions } : {})}
              memoryDraft={props.memoryDraft}
              {...(props.onResolveReviewSuggestion !== undefined ? { onResolveReviewSuggestion: props.onResolveReviewSuggestion } : {})}
              {...(props.onboardingDismissed !== undefined ? { onboardingDismissed: props.onboardingDismissed } : {})}
              {...(props.onReopenOnboarding !== undefined ? { onReopenOnboarding: props.onReopenOnboarding } : {})}
            />
          )}
        </div>
      </main>
    </div>
  )
}
