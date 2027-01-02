import type {
  BotDefinition,
  BotIdeaItem,
  BotIdeaPriority,
  BotScopedSubtasks,
  ChatEngine,
  ChatImageMimeType,
  ChatSummary,
  DeviceSummary,
  HostAgentAutoArchivedTask,
  HostAgentReplyContext,
  HostAgentTaskDigest,
  MissionGetResponse,
  Project,
  ScenarioFlow,
  ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useEffect, useMemo, useState, type ReactNode } from 'react'

import {
  BotIdeaImageStrip,
  type IdeaLightboxItem,
} from '../components/bot/display/BotIdeaImageLightbox'
import type { UseBotIdeasResult } from '../components/bot/display/useBotIdeas'
import type { BatchArchiveProgress } from '../components/hostAgent/batchArchiveMerged'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { basename } from '../copy'
import { Button, StatusDot } from '../ui'
import { MobileBotArchivedSection } from './MobileBotArchivedSection'
import { MobileTasksView } from './MobileTasksView'
import type { MobileArchiveTarget, MobileReopenTarget } from './useMobileBotTaskActions'

const PRIORITY_LABELS: Record<BotIdeaPriority, string> = {
  p0: 'P0',
  p1: 'P1',
  p2: 'P2',
}

function ideaStatusLabel(status: BotIdeaItem['status']): string {
  if (status === 'promoting') return '派发中…'
  if (status === 'promoted') return '已转调研'
  if (status === 'archived') return '已归档'
  return '待调研'
}

export interface MobileBotOverviewSectionProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  boardSubtasks?: BotScopedSubtasks
  recentAutoArchived?: readonly HostAgentAutoArchivedTask[]
  connection: UiConnection | null
  connectionOpen: boolean
  online: boolean
  canWrite: boolean
  now: number
  busyAction: boolean
  ideasState: UseBotIdeasResult
  flows: readonly ScenarioFlow[]
  flowRuns: readonly ScenarioFlowRunRecord[]
  archivingChatId?: string | null
  batchArchiveProgress?: BatchArchiveProgress | null
  reopeningChatId?: string | null
  archivedRefreshNonce?: number
  loadIdeaImage?: (path: string, mimeType: ChatImageMimeType) => Promise<string>
  onOpenIdeaLightbox?: (items: readonly IdeaLightboxItem[], index: number) => void
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  onOpenChat: (deviceId: string, chat: ChatSummary) => void
  onOpenMission?: (deviceId: string, chat: ChatSummary) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onQuoteTask?: (replyTo: HostAgentReplyContext) => void
  onCreateChat?: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
    accountOptions?: { accountId?: string; accountPinned?: boolean },
  ) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
  onArchiveTask?: (target: MobileArchiveTarget) => Promise<void>
  onArchiveMergedTasks?: (targets: readonly HostAgentTaskDigest[]) => Promise<void>
  onReopenArchivedTask?: (target: MobileReopenTarget) => Promise<boolean>
  onOpenQuickIdea: (botId: string) => void
  onPromoteIdea: (idea: BotIdeaItem) => Promise<void>
  onRunFlowNow?: (flowId: string) => Promise<unknown>
}

/**
 * 移动端 Bot 展示区「概览」竖屏单列内容：
 * 1. 一行紧凑状态条（在线态 + 宿主 + 项目数，点击可展开纳管项目胶囊）；
 * 2. 首屏核心「任务与 Mission」区（复用 `MobileTasksView`，无外层滚动包裹）；
 * 3. 默认折叠的「💡 Idea List」紧凑区块（待调研计数 + 右侧 `+ 随手记`）；
 * 4. 默认折叠的「⚡ Flows & 定时」紧凑区块（已启用计数 + 展开立即运行）。
 */
export function MobileBotOverviewSection(props: MobileBotOverviewSectionProps): ReactNode {
  const { bot, devices, projects, online, canWrite, ideasState, flows, flowRuns } = props
  const [projectsExpanded, setProjectsExpanded] = useState(false)
  const [ideasExpanded, setIdeasExpanded] = useState(false)
  const [ideaHistoryExpanded, setIdeaHistoryExpanded] = useState(false)
  const [flowsExpanded, setFlowsExpanded] = useState(false)

  useEffect(() => {
    setProjectsExpanded(false)
    setIdeasExpanded(false)
    setIdeaHistoryExpanded(false)
    setFlowsExpanded(false)
  }, [bot.id])

  const hostDevice = useMemo(
    () => devices.find(d => d.deviceId === bot.hostDeviceId),
    [bot.hostDeviceId, devices],
  )

  const inboxIdeas = useMemo(
    () => ideasState.ideas.filter(i => i.status === 'backlog' || i.status === 'promoting'),
    [ideasState.ideas],
  )

  const historyIdeas = useMemo(
    () => ideasState.ideas.filter(i => i.status === 'promoted' || i.status === 'archived'),
    [ideasState.ideas],
  )

  const backlogIdeaCount = inboxIdeas.length

  const enabledFlowsCount = useMemo(
    () => flows.filter(f => f.enabled).length,
    [flows],
  )

  const renderIdeaCard = (idea: BotIdeaItem, isHistory: boolean): ReactNode => {
    const promoting = ideasState.promotingIds.has(idea.id) || idea.status === 'promoting'
    const canPromote = idea.status === 'backlog' && canWrite && online && !promoting
    const cardClass = isHistory
      ? 'm-card m-card-archived'
      : `m-card${idea.priority === 'p0' ? ' urgent' : ''}`
    const hasActions =
      idea.status === 'backlog' ||
      idea.status === 'promoting' ||
      idea.linkedTaskChatId !== undefined
    return (
      <div
        key={idea.id}
        className={cardClass}
        style={{ cursor: 'default' }}
        data-testid={`mobile-idea-card-${idea.id}`}
        data-idea-status={idea.status}
      >
        <div className="m-card-row">
          <span className={`m-priority-tag ${idea.priority}`}>
            {PRIORITY_LABELS[idea.priority]}
          </span>
          <span className="m-card-title">{idea.title}</span>
          <span className="muted small">{ideaStatusLabel(idea.status)}</span>
        </div>
        {idea.notes ? (
          <div className="small muted" style={{ whiteSpace: 'pre-wrap' }}>
            {idea.notes}
          </div>
        ) : null}
        {idea.projectPath ? (
          <div className="m-card-meta">
            <span>📁 {basename(idea.projectPath)}</span>
          </div>
        ) : null}
        {(idea.images?.length ?? 0) > 0 ? (
          <BotIdeaImageStrip
            images={idea.images!}
            {...(props.loadIdeaImage !== undefined ? { loadImage: props.loadIdeaImage } : {})}
            onOpenLightbox={(items, index) => props.onOpenIdeaLightbox?.(items, index)}
          />
        ) : null}
        {hasActions ? (
          <div className="m-inline-actions">
            {idea.status === 'backlog' ? (
              <Button
                variant="primary"
                size="sm"
                data-testid={`mobile-idea-promote-${idea.id}`}
                loading={promoting}
                disabled={!canPromote}
                onClick={() => void props.onPromoteIdea(idea)}
              >
                🚀 一键转调研
              </Button>
            ) : idea.status === 'promoting' ? (
              <Button
                size="sm"
                data-testid={`mobile-idea-revert-${idea.id}`}
                disabled={!canWrite || !online}
                onClick={() => void ideasState.upsertIdea({ id: idea.id, status: 'backlog' })}
              >
                退回待调研
              </Button>
            ) : null}
            {idea.linkedTaskChatId !== undefined ? (
              <Button
                size="sm"
                data-testid={`mobile-idea-open-task-${idea.id}`}
                onClick={() =>
                  props.onOpenTask(
                    idea.linkedTaskChatId!,
                    idea.projectPath,
                    idea.linkedTaskDeviceId ?? idea.deviceId ?? bot.hostDeviceId,
                  )
                }
              >
                查看调研 Task →
              </Button>
            ) : null}
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <div className="m-overview-stack" data-testid="mobile-bot-section-overview">
      {/* ① 一行紧凑状态条 */}
      <div className="m-overview-status-wrap">
        <button
          type="button"
          className="m-overview-status"
          aria-expanded={projects.length > 0 ? projectsExpanded : undefined}
          data-testid="mobile-bot-overview-status"
          onClick={() => {
            if (projects.length > 0) setProjectsExpanded(prev => !prev)
          }}
        >
          <StatusDot tone={online ? 'ok' : 'off'} />
          <span className="m-overview-status-state">{online ? '在线' : '离线'}</span>
          <span className="muted">·</span>
          <span className="m-overview-status-host">{hostDevice?.hostname ?? bot.hostDeviceId}</span>
          <span className="muted">·</span>
          <span className="m-overview-status-proj">{projects.length} 个项目</span>
          {projects.length > 0 ? (
            <span className="m-overview-chevron" aria-hidden="true">
              {projectsExpanded ? '▴' : '▾'}
            </span>
          ) : null}
        </button>

        {projectsExpanded && projects.length > 0 ? (
          <div className="m-overview-projects" data-testid="mobile-bot-managed-projects">
            {projects.map(proj => (
              <span
                key={`${proj.deviceId}:${proj.path}`}
                className="m-overview-project-pill"
                title={proj.path}
              >
                {basename(proj.path)}
              </span>
            ))}
          </div>
        ) : null}
      </div>

      {/* ② 首屏核心「任务与 Mission」区 */}
      <section className="m-overview-tasks" data-testid="mobile-bot-overview-tasks">
        <MobileTasksView
          embedded
          noScrollWrapper
          {...(bot.hostDeviceId ? { defaultDeviceId: bot.hostDeviceId } : {})}
          devices={devices}
          projects={projects}
          chatsByDevice={props.chatsByDevice}
          {...(props.boardSubtasks !== undefined ? { boardSubtasks: props.boardSubtasks } : {})}
          connection={props.connection}
          connectionOpen={props.connectionOpen}
          {...(props.initialMissionDataByChatId !== undefined
            ? { initialMissionDataByChatId: props.initialMissionDataByChatId }
            : {})}
          {...(props.chatApprovalPreviews !== undefined
            ? { chatApprovalPreviews: props.chatApprovalPreviews }
            : {})}
          {...(props.enabledEnginesByDevice !== undefined
            ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
            : {})}
          canWrite={canWrite}
          now={props.now}
          {...(props.archivingChatId !== undefined
            ? { archivingChatId: props.archivingChatId }
            : {})}
          {...(props.batchArchiveProgress !== undefined
            ? { batchArchiveProgress: props.batchArchiveProgress }
            : {})}
          onOpenChat={props.onOpenChat}
          onOpenMission={props.onOpenMission ?? props.onOpenChat}
          onOpenStageTask={props.onOpenTask}
          {...(props.onQuoteTask !== undefined ? { onQuoteTask: props.onQuoteTask } : {})}
          {...(props.onCreateChat !== undefined ? { onCreateChat: props.onCreateChat } : {})}
          {...(props.onQuickApproveChat !== undefined
            ? { onQuickApproveChat: props.onQuickApproveChat }
            : {})}
          {...(props.onArchiveTask !== undefined ? { onArchiveTask: props.onArchiveTask } : {})}
          {...(props.onArchiveMergedTasks !== undefined
            ? { onArchiveMergedTasks: props.onArchiveMergedTasks }
            : {})}
        />
      </section>

      {/* ②.5 默认折叠的「📦 已归档」历史回溯区块（严禁计入红点） */}
      <MobileBotArchivedSection
        bot={bot}
        allBots={props.allBots}
        devices={devices}
        recentAutoArchived={props.recentAutoArchived ?? []}
        connection={props.connection}
        online={online}
        canWrite={canWrite}
        now={props.now}
        refreshNonce={props.archivedRefreshNonce ?? 0}
        reopeningChatId={props.reopeningChatId ?? null}
        onInspectArchived={props.onOpenChat}
        onReopenTask={
          props.onReopenArchivedTask ?? (async () => false)
        }
      />

      {/* ③ 默认折叠的「💡 Idea List」紧凑区块 */}
      <section className="m-overview-collapse" data-testid="mobile-bot-overview-ideas">
        <div className="m-overview-collapse-head">
          <button
            type="button"
            className="m-overview-collapse-toggle"
            aria-expanded={ideasExpanded}
            data-testid="mobile-bot-overview-ideas-toggle"
            onClick={() => setIdeasExpanded(prev => !prev)}
          >
            <span className="m-overview-collapse-title">💡 Idea List</span>
            <span
              className={backlogIdeaCount > 0 ? 'm-badge subtle' : 'muted small'}
              data-testid="mobile-bot-overview-ideas-count"
            >
              待调研 {backlogIdeaCount}
            </span>
            <span className="m-overview-chevron" aria-hidden="true">
              {ideasExpanded ? '▾' : '▸'}
            </span>
          </button>
          <Button
            variant="primary"
            size="sm"
            data-testid="mobile-bot-ideas-add-btn"
            disabled={!canWrite || !online}
            onClick={() => props.onOpenQuickIdea(bot.id)}
          >
            + 随手记
          </Button>
        </div>

        {ideasExpanded ? (
          <div className="m-overview-collapse-body" data-testid="mobile-bot-section-ideas">
            {ideasState.error ? (
              <div className="m-card urgent" style={{ cursor: 'default' }}>
                <div className="small">{ideasState.error}</div>
              </div>
            ) : null}

            {inboxIdeas.length === 0 ? (
              <div className="muted small m-overview-empty" data-testid="mobile-bot-ideas-empty">
                {ideasState.loading && ideasState.ideas.length === 0
                  ? '正在加载 Idea…'
                  : '暂无待调研 Idea，点击右侧「+ 随手记」快速记录。'}
              </div>
            ) : (
              inboxIdeas.map(idea => renderIdeaCard(idea, false))
            )}

            {historyIdeas.length > 0 ? (
              <div className="m-overview-subcollapse" data-testid="mobile-bot-ideas-history">
                <button
                  type="button"
                  className="m-overview-subcollapse-toggle"
                  aria-expanded={ideaHistoryExpanded}
                  data-testid="mobile-bot-ideas-history-toggle"
                  onClick={() => setIdeaHistoryExpanded(prev => !prev)}
                >
                  <span>已转 / 归档 ({historyIdeas.length})</span>
                  <span className="m-overview-chevron" aria-hidden="true">
                    {ideaHistoryExpanded ? '▾' : '▸'}
                  </span>
                </button>
                {ideaHistoryExpanded ? (
                  <div
                    className="m-overview-subcollapse-list"
                    data-testid="mobile-bot-ideas-history-list"
                  >
                    {historyIdeas.map(idea => renderIdeaCard(idea, true))}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>
        ) : null}
      </section>

      {/* ④ 默认折叠的「⚡ Flows & 定时」紧凑区块 */}
      <section className="m-overview-collapse" data-testid="mobile-bot-overview-flows">
        <div className="m-overview-collapse-head">
          <button
            type="button"
            className="m-overview-collapse-toggle"
            aria-expanded={flowsExpanded}
            data-testid="mobile-bot-overview-flows-toggle"
            onClick={() => setFlowsExpanded(prev => !prev)}
          >
            <span className="m-overview-collapse-title">⚡ Flows & 定时</span>
            <span
              className={enabledFlowsCount > 0 ? 'm-badge subtle' : 'muted small'}
              data-testid="mobile-bot-overview-flows-count"
            >
              已启用 {enabledFlowsCount}
            </span>
            <span className="m-overview-chevron" aria-hidden="true">
              {flowsExpanded ? '▾' : '▸'}
            </span>
          </button>
        </div>

        {flowsExpanded ? (
          <div className="m-overview-collapse-body" data-testid="mobile-bot-section-flows">
            {flows.length === 0 ? (
              <div className="muted small m-overview-empty">
                当前 Bot 尚未配置定时或事件 Flow。
              </div>
            ) : (
              flows.map(flow => {
                const lastRun = flowRuns.find(r => r.flowId === flow.id)
                return (
                  <div
                    key={flow.id}
                    className="m-card"
                    style={{ cursor: 'default' }}
                    data-testid={`mobile-flow-card-${flow.id}`}
                  >
                    <div className="m-card-row">
                      <StatusDot tone={flow.enabled ? 'ok' : 'off'} />
                      <span className="m-card-title">{flow.name}</span>
                      <span className="muted small">{flow.enabled ? '已启用' : '已停用'}</span>
                    </div>
                    <div className="m-card-meta">
                      <span>触发：{flow.trigger.kind}</span>
                      {lastRun !== undefined ? (
                        <>
                          <span>·</span>
                          <span>最近运行：{lastRun.status}</span>
                        </>
                      ) : null}
                    </div>
                    {props.onRunFlowNow !== undefined && canWrite && online ? (
                      <div className="m-inline-actions">
                        <Button
                          size="sm"
                          data-testid={`mobile-flow-run-${flow.id}`}
                          disabled={props.busyAction}
                          onClick={() => void props.onRunFlowNow!(flow.id)}
                        >
                          ▶ 立即运行
                        </Button>
                      </div>
                    ) : null}
                  </div>
                )
              })
            )}
          </div>
        ) : null}
      </section>
    </div>
  )
}
