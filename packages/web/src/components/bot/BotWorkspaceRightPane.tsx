import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type CronJob,
  type CronJobUpsertInput,
  type CronRunRecord,
  type DeviceSummary,
  type HostAgentPendingDecision,
  type HostAgentReplyContext,
  type HostAgentStateBoard,
  type HostAgentTaskConfirmation,
  type HostAgentTaskDigest,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
  type SessionReviewSuggestion,
} from '@starhive/protocol'
import { useMemo, type ReactNode } from 'react'

import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { DEFAULT_WORKSPACE_LAYOUT, WORKSPACE_LIMITS } from '../../state/workspaceState'
import { Button } from '../../ui'
import { CronPanel } from '../hostAgent/CronPanel'
import { HostControlPanel } from '../hostAgent/HostControlPanel'
import styles from '../hostAgent/HostWorkspace.module.css'
import { FlowPanel } from './FlowPanel'

export type BotSideTab = 'tasks' | 'flow' | 'scope'

export interface BotScopedSubtasks {
  tasks: readonly HostAgentTaskDigest[]
  decisions: readonly HostAgentPendingDecision[]
  confirmations: readonly HostAgentTaskConfirmation[]
}

/**
 * 仅筛选由当前 Bot 派发/归属的子任务（`orchestrator.botId === botId`），
 * 并同步过滤与这些子任务关联的待决策和待确认项。
 */
export function filterBotDispatchedSubtasks(
  board: HostAgentStateBoard | null,
  botId: string,
): BotScopedSubtasks {
  if (board === null) {
    return { tasks: [], decisions: [], confirmations: [] }
  }
  const tasks = board.activeTasks.filter(task => task.orchestrator?.botId === botId)
  if (tasks.length === 0) {
    return { tasks: [], decisions: [], confirmations: [] }
  }
  const chatIds = new Set(tasks.map(task => task.chatId))
  const decisions = board.pendingDecisions.filter(d => chatIds.has(d.chatId))
  const confirmations = (board.pendingTaskConfirmations ?? []).filter(c =>
    chatIds.has(c.taskRef.chatId),
  )
  return { tasks, decisions, confirmations }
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
  crons: readonly CronJob[]
  recentRuns: readonly CronRunRecord[]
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
  onEnterTask: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onArchiveTask?: (chatId: string, projectPath: string, targetDeviceId?: string) => void
  onEditBot?: () => void
  onUpsertCron: (job: CronJobUpsertInput) => Promise<boolean>
  onToggleCron: (jobId: string, enabled: boolean) => Promise<boolean>
  onDeleteCron: (jobId: string) => Promise<boolean>
  onRunCronNow: (jobId: string) => Promise<boolean>
  onUpsertFlow?: (flow: ScenarioFlowUpsertInput) => Promise<boolean>
  onToggleFlow?: (flowId: string, enabled: boolean) => Promise<boolean>
  onDeleteFlow?: (flowId: string) => Promise<boolean>
  onRunFlowNow?: (flowId: string) => Promise<boolean>
  onReviewSessionNow?: () => Promise<SessionReviewSuggestion[]>
  busyAction: boolean
}

/**
 * Scenario Bot / Starhive Bot 右侧工作区（与 `HostWorkspaceRightPane` 三栏结构对齐）：
 * - Activity Bar：在「子任务」「Flow」「领地与记忆」之间切换，支持折叠/展开中栏；
 * - 中栏侧面板：展示由当前 Bot 派发的子 Task 列表与状态（复用 `HostControlPanel`）、Flow 与领地配置；
 * - 右侧主展示区：保持结构对齐与视觉留白，暂不塞复杂内容，预留给后续扩展。
 */
export function BotWorkspaceRightPane(props: BotWorkspaceRightPaneProps): ReactNode {
  const {
    bot,
    allBots,
    tags,
    devices,
    projects,
    hostOffline,
    sideTab,
    treeCollapsed,
    treeWidth,
    subtasks,
  } = props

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
  const flowCount = (props.flows?.length ?? 0) + props.crons.length
  const hostName = deviceNameById.get(bot.hostDeviceId) ?? bot.hostDeviceId

  const clickTab = (target: BotSideTab): void => {
    if (sideTab === target && !treeCollapsed) {
      props.onToggleTree()
      return
    }
    props.onSideTabChange(target)
    if (treeCollapsed) props.onShowTree()
  }

  const handleOpenTaskById = (chatId: string): void => {
    if (props.onInspectTask !== undefined) {
      props.onInspectTask(chatId)
      return
    }
    const task = subtasks.tasks.find(t => t.chatId === chatId)
    if (task === undefined) return
    props.onEnterTask(task.chatId, task.projectPath, task.deviceId ?? bot.hostDeviceId)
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
          title={`Flow 与定时任务（${flowCount}）`}
          aria-label="Flow 与定时任务"
          data-testid="bot-side-tab-flow"
          onClick={() => clickTab('flow')}
        >
          <Icon name="clock" />
          {flowCount > 0 ? <span className={styles.actBadge}>{flowCount}</span> : null}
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
                proposals={[]}
                showProposals={false}
                activeCanvasId=""
                disabled={hostOffline || props.busyAction}
                emptyTasksText="暂无本 Bot 派发的子任务。可在左侧对话中下达指令，Bot 会按领地派发并追踪子任务。"
                onFocusDecision={props.onFocusDecision}
                {...(props.onLocateReport !== undefined
                  ? { onLocateReport: props.onLocateReport }
                  : {})}
                {...(props.onQuickReplyTask !== undefined
                  ? { onQuickReplyTask: props.onQuickReplyTask }
                  : {})}
                onPreviewTask={handleOpenTaskById}
                onEnterTask={props.onEnterTask}
                {...(props.onArchiveTask !== undefined
                  ? { onArchiveTask: props.onArchiveTask }
                  : {})}
                footer={overlapHintNode}
              />
            ) : null}

            {sideTab === 'flow' ? (
              <>
                <div className={styles.sideHead}>
                  <span>Flow 与定时任务</span>
                </div>
                <div className={styles.sideScroll} data-testid="bot-flow-panel">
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
                      {...(props.onReviewSessionNow !== undefined
                        ? { onReviewSessionNow: props.onReviewSessionNow }
                        : {})}
                      onApplyMemoryAddition={addition =>
                        props.onSaveMemory(
                          props.memoryDraft.trim().length > 0
                            ? `${props.memoryDraft.trimEnd()}\n${addition}\n`
                            : `${addition}\n`,
                        )
                      }
                    />
                  ) : null}
                  {props.crons.length > 0 || props.onUpsertFlow === undefined ? (
                    <CronPanel
                      scope={{ kind: 'device' }}
                      jobs={props.crons}
                      recentRuns={props.recentRuns}
                      disabled={hostOffline || props.busyAction}
                      onUpsert={props.onUpsertCron}
                      onToggle={props.onToggleCron}
                      onDelete={props.onDeleteCron}
                      onRunNow={props.onRunCronNow}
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
        <div className={styles.tabsBar} aria-hidden="true" />
        <div className={styles.canvasBody} />
      </main>
    </div>
  )
}
