import {
  cronJobToScenarioFlow,
  type BotDefinition,
  type BotIdeaItem,
  type BotIdeaPriority,
  type BotUiPageDefinition,
  type CronJob,
  type DeviceSummary,
  type HostAgentStateBoard,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { filterBotDispatchedSubtasks } from '../components/bot/BotWorkspaceRightPane'
import {
  BotIdeaImageLightbox,
  BotIdeaImageStrip,
  type IdeaLightboxItem,
} from '../components/bot/display/BotIdeaImageLightbox'
import { useBotIdeas } from '../components/bot/display/useBotIdeas'
import {
  BotPageErrorBoundary,
  BotPageSandbox,
  useBotUiPages,
  type HostBridgeSnapshot,
} from '../components/bot/pages'
import type { UiConnection } from '../conn/UiConnection'
import { basename } from '../copy'
import { useActiveTheme, useResolvedScheme } from '../hooks/useScheme'
import { Button, StatusDot } from '../ui'
import { createMobileBotImageLoader } from './MobileBotChatPane'

export type MobileBotDisplaySection = 'overview' | 'ideas' | 'flows' | `page:${string}`

export interface MobileBotDisplayPaneProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  connection: UiConnection | null
  online: boolean
  canWrite: boolean
  board: HostAgentStateBoard | null
  crons: readonly CronJob[]
  flows?: readonly ScenarioFlow[]
  flowRuns?: readonly ScenarioFlowRunRecord[]
  busyAction: boolean
  /** 外部提交 Idea 后递增此计数器以即时刷新列表。 */
  ideaRefreshNonce?: number
  /** 当前 Bot 归属的活跃任务数（用于概览区摘要展示）。 */
  activeTasksCount?: number
  /** 当前 Bot 归属的待审批任务数（用于概览区摘要展示）。 */
  pendingApprovalsCount?: number
  onPrefillChat: (text: string) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onOpenTasksTab?: () => void
  onOpenQuickIdea: (botId: string) => void
  onRunFlowNow?: (flowId: string) => Promise<unknown>
  onToast: (message: string) => void
}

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

/**
 * 移动端 Bot 工作区「🧩 展示区」分栏（单列自适应 360px–430px）：
 * - 横向二级胶囊切换：`📊 概览` / `💡 Idea (N)` / `⚡ Flows` / 自定义页；
 * - 复用 `useBotIdeas`（支持一键转调研并直达调研 Task）、`useBotUiPages` 与 `BotPageSandbox`。
 */
export function MobileBotDisplayPane(props: MobileBotDisplayPaneProps): ReactNode {
  const { bot, allBots, devices, projects, connection, online, canWrite } = props
  const [section, setSection] = useState<MobileBotDisplaySection>('overview')
  const [ideaLightbox, setIdeaLightbox] = useState<{
    items: readonly IdeaLightboxItem[]
    index: number
  } | null>(null)
  const activeTheme = useActiveTheme()
  const resolvedScheme = useResolvedScheme()

  const loadIdeaImage = useMemo(
    () => (connection !== null ? createMobileBotImageLoader(connection, bot.hostDeviceId) : undefined),
    [bot.hostDeviceId, connection],
  )

  useEffect(() => {
    setSection('overview')
    setIdeaLightbox(null)
  }, [bot.id])

  const subtasks = useMemo(
    () => filterBotDispatchedSubtasks(props.board ?? null, bot, allBots),
    [allBots, bot, props.board],
  )

  const scopedProjects = projects

  const unifiedFlows = useMemo<readonly ScenarioFlow[]>(() => {
    if (props.flows !== undefined && props.flows.length > 0) return props.flows
    return props.crons.map(job => cronJobToScenarioFlow(job, bot.id, bot.hostDeviceId))
  }, [bot.hostDeviceId, bot.id, props.crons, props.flows])

  const ideasState = useBotIdeas(connection, bot.id, online, props.onToast)
  const { refresh: refreshIdeas } = ideasState

  useEffect(() => {
    if ((props.ideaRefreshNonce ?? 0) > 0 && online) {
      void refreshIdeas()
    }
  }, [online, props.ideaRefreshNonce, refreshIdeas])

  const hasUiClient =
    connection !== null && typeof connection.bot?.ui?.listPages === 'function'
  const uiPages = useBotUiPages(hasUiClient ? connection : null, bot.id, online)
  const { activatePage, loadBundle, pages, pageBadges, bundles, bundleLoading, bundleErrors } = uiPages

  const activeCustomPageId = section.startsWith('page:') ? section.slice(5) : null
  const activeCustomPage: BotUiPageDefinition | null = useMemo(
    () => (activeCustomPageId !== null ? pages.find(p => p.id === activeCustomPageId) ?? null : null),
    [activeCustomPageId, pages],
  )

  useEffect(() => {
    if (activeCustomPageId === null) return
    if (pages.some(p => p.id === activeCustomPageId)) {
      activatePage(activeCustomPageId)
    } else if (!uiPages.loadingPages && uiPages.rev !== '') {
      setSection('overview')
    }
  }, [activatePage, activeCustomPageId, pages, uiPages.loadingPages, uiPages.rev])

  const hostDevice = useMemo(
    () => devices.find(d => d.deviceId === bot.hostDeviceId),
    [bot.hostDeviceId, devices],
  )

  const backlogIdeaCount = useMemo(
    () => ideasState.ideas.filter(i => i.status === 'backlog' || i.status === 'promoting').length,
    [ideasState.ideas],
  )

  const hostMetaUpdatedAt = useMemo(
    () => Date.now(),
    [subtasks, unifiedFlows, online, section],
  )

  const readData = useCallback(
    (key: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取实时数据'))
      }
      return connection.bot.ui.readData(bot.id, key)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const listProjectFiles = useCallback(
    (projectPath: string, relDir?: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件列表'))
      }
      return connection.bot.ui.listProjectFiles(bot.id, projectPath, relDir)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const readProjectFile = useCallback(
    (projectPath: string, relPath: string) => {
      if (!hasUiClient || !online || connection === null) {
        return Promise.reject(new Error('宿主离线，无法读取项目文件内容'))
      }
      return connection.bot.ui.readProjectFile(bot.id, projectPath, relPath)
    },
    [bot.id, connection, hasUiClient, online],
  )

  const resolveFlowName = useCallback(
    (flowId: string): string | undefined => unifiedFlows.find(f => f.id === flowId)?.name,
    [unifiedFlows],
  )

  const hostState = useMemo<HostBridgeSnapshot>(
    () => ({
      botId: bot.id,
      botKind: bot.kind,
      botName: bot.name,
      pageId: activeCustomPage?.id ?? 'overview',
      pageTitle: activeCustomPage?.title ?? '概览',
      scheme: resolvedScheme,
      themeId: activeTheme.meta.id,
      online,
      hostDeviceId: bot.hostDeviceId,
      activeTabId: activeCustomPageId ?? 'overview',
      updatedAt: hostMetaUpdatedAt,
      meta: {
        tasks: subtasks.tasks,
        decisions: subtasks.decisions,
        confirmations: subtasks.confirmations,
        flows: unifiedFlows,
        scopedProjects: scopedProjects.map(p => ({ deviceId: p.deviceId, path: p.path })),
      },
    }),
    [
      activeCustomPage?.id,
      activeCustomPage?.title,
      activeCustomPageId,
      activeTheme.meta.id,
      bot.hostDeviceId,
      bot.id,
      bot.kind,
      bot.name,
      hostMetaUpdatedAt,
      online,
      resolvedScheme,
      scopedProjects,
      subtasks.confirmations,
      subtasks.decisions,
      subtasks.tasks,
      unifiedFlows,
    ],
  )

  const handlePromoteIdea = async (idea: BotIdeaItem): Promise<void> => {
    const res = await ideasState.promoteIdea(idea.id)
    if (res?.idea.linkedTaskChatId !== undefined) {
      props.onOpenTask(
        res.idea.linkedTaskChatId,
        res.idea.projectPath,
        res.idea.linkedTaskDeviceId ?? res.idea.deviceId ?? bot.hostDeviceId,
      )
    }
  }

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-display-pane"
    >
      <div className="m-chips m-display-chips" role="tablist" aria-label="展示区子页">
        <button
          type="button"
          className={`m-chip${section === 'overview' ? ' active' : ''}`}
          data-testid="mobile-bot-pill-overview"
          onClick={() => setSection('overview')}
        >
          📊 概览
        </button>
        <button
          type="button"
          className={`m-chip${section === 'ideas' ? ' active' : ''}`}
          data-testid="mobile-bot-pill-ideas"
          onClick={() => setSection('ideas')}
        >
          💡 Idea ({backlogIdeaCount})
        </button>
        <button
          type="button"
          className={`m-chip${section === 'flows' ? ' active' : ''}`}
          data-testid="mobile-bot-pill-flows"
          onClick={() => setSection('flows')}
        >
          ⚡ Flows ({unifiedFlows.length})
        </button>
        {pages.map(page => {
          const tabKey: MobileBotDisplaySection = `page:${page.id}`
          const badge = pageBadges[page.id]
          return (
            <button
              key={page.id}
              type="button"
              className={`m-chip${section === tabKey ? ' active' : ''}`}
              data-testid={`mobile-bot-pill-page-${page.id}`}
              onClick={() => setSection(tabKey)}
            >
              <span>{page.icon ? `${page.icon} ` : '🧩 '}{page.title}</span>
              {badge !== undefined ? <span className="m-badge">{badge}</span> : null}
            </button>
          )
        })}
      </div>

      {activeCustomPage !== null ? (
        <div
          className="m-sandbox-wrap"
          data-testid={`mobile-bot-custom-page-${activeCustomPage.id}`}
        >
          {bundleLoading[activeCustomPage.id] && bundles[activeCustomPage.id] === undefined ? (
            <div className="muted small" style={{ textAlign: 'center', marginTop: 32, padding: '0 12px' }}>
              正在加载自定义页面「{activeCustomPage.title}」…
            </div>
          ) : bundleErrors[activeCustomPage.id] !== undefined &&
            bundles[activeCustomPage.id] === undefined ? (
            <div className="m-card urgent" style={{ cursor: 'default', margin: 12, width: 'auto' }}>
              <div className="small">加载失败：{bundleErrors[activeCustomPage.id]}</div>
              <div className="m-inline-actions">
                <Button
                  size="sm"
                  onClick={() => void loadBundle(activeCustomPage.id, { force: true })}
                >
                  重试
                </Button>
              </div>
            </div>
          ) : bundles[activeCustomPage.id] !== undefined ? (
            <BotPageErrorBoundary
              resetKey={`${bot.id}:${activeCustomPage.id}`}
              pageId={activeCustomPage.id}
              pageTitle={activeCustomPage.title}
              onPrefillChat={props.onPrefillChat}
              onBackToOverview={() => setSection('overview')}
            >
              <BotPageSandbox
                bundle={bundles[activeCustomPage.id]!}
                hostState={hostState}
                readData={readData}
                listProjectFiles={listProjectFiles}
                readProjectFile={readProjectFile}
                onPrefillChat={props.onPrefillChat}
                onOpenTab={tabId => {
                  if (tabId === 'overview') setSection('overview')
                  else if (pages.some(p => p.id === tabId)) setSection(`page:${tabId}`)
                }}
                onOpenTask={chatId => props.onOpenTask(chatId)}
                onRunFlow={flowId =>
                  props.onRunFlowNow ? props.onRunFlowNow(flowId) : Promise.resolve()
                }
                resolveFlowName={resolveFlowName}
                subscribeDataPush={uiPages.subscribeDataPush}
                onBackToOverview={() => setSection('overview')}
              />
            </BotPageErrorBoundary>
          ) : null}
        </div>
      ) : (
        <div className="m-scroll m-display-scroll">
          {section === 'overview' ? (
          <div data-testid="mobile-bot-section-overview">
            <div className="m-card" style={{ cursor: 'default' }}>
              <div className="m-card-row">
                <StatusDot tone={online ? 'ok' : 'off'} />
                <span className="m-card-title">{bot.name}</span>
                <span className="muted small">{online ? '在线' : '离线'}</span>
              </div>
              <div className="m-card-meta">
                <span>宿主：{hostDevice?.hostname ?? bot.hostDeviceId}</span>
                <span>·</span>
                <span>纳管 {scopedProjects.length} 个项目</span>
                <span>·</span>
                <span>{subtasks.tasks.length} 个活跃子任务</span>
              </div>
            </div>

            {scopedProjects.length > 0 ? (
              <div
                className="m-card"
                style={{ cursor: 'default' }}
                data-testid="mobile-bot-managed-projects"
              >
                <div className="m-card-row">
                  <span className="m-card-title">纳管项目 ({scopedProjects.length})</span>
                </div>
                <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
                  {scopedProjects.map(proj => (
                    <span
                      key={`${proj.deviceId}:${proj.path}`}
                      style={{
                        fontSize: 12,
                        padding: '2px 8px',
                        borderRadius: 999,
                        border: '1px solid var(--line, rgba(128,128,128,0.28))',
                        background: 'var(--sub, rgba(128,128,128,0.08))',
                      }}
                      title={proj.path}
                    >
                      {basename(proj.path)}
                    </span>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="m-card" style={{ cursor: 'default' }} data-testid="mobile-bot-overview-tasks-summary">
              <div className="m-card-row">
                <span className="m-card-title">
                  活跃任务 ({Math.max(subtasks.tasks.length, props.activeTasksCount ?? 0)})
                </span>
                {(props.pendingApprovalsCount ?? 0) > 0 ? (
                  <span className="m-badge">待审批 {props.pendingApprovalsCount}</span>
                ) : null}
                {props.onOpenTasksTab !== undefined ? (
                  <Button
                    size="sm"
                    data-testid="mobile-bot-overview-open-tasks"
                    onClick={props.onOpenTasksTab}
                  >
                    查看任务 →
                  </Button>
                ) : null}
              </div>
              <div className="muted small">
                {Math.max(subtasks.tasks.length, props.activeTasksCount ?? 0) === 0
                  ? '当前无进行中的归属任务，可前往「任务」分栏查看历史或新建任务。'
                  : '任务详情、Mission 时间轴与原地审批已整合至顶部「任务」分栏。'}
              </div>
            </div>
          </div>
        ) : section === 'ideas' ? (
          <div data-testid="mobile-bot-section-ideas">
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <span className="muted small">
                共 {ideasState.ideas.length} 条 · 待调研 {backlogIdeaCount} 条
              </span>
              <Button
                variant="primary"
                size="sm"
                data-testid="mobile-bot-ideas-add-btn"
                disabled={!canWrite || !online}
                onClick={() => props.onOpenQuickIdea(bot.id)}
              >
                + 随手记 Idea
              </Button>
            </div>

            {ideasState.error ? (
              <div className="m-card urgent" style={{ cursor: 'default' }}>
                <div className="small">{ideasState.error}</div>
              </div>
            ) : null}

            {ideasState.ideas.length === 0 ? (
              <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
                {ideasState.loading ? '正在加载 Idea…' : '暂无随手记 Idea，点击上方按钮快速记录。'}
              </div>
            ) : (
              ideasState.ideas.map(idea => {
                const promoting = ideasState.promotingIds.has(idea.id) || idea.status === 'promoting'
                const canPromote = idea.status === 'backlog' && canWrite && online && !promoting
                return (
                  <div
                    key={idea.id}
                    className={`m-card${idea.priority === 'p0' ? ' urgent' : ''}`}
                    style={{ cursor: 'default' }}
                    data-testid={`mobile-idea-card-${idea.id}`}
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
                        {...(loadIdeaImage !== undefined ? { loadImage: loadIdeaImage } : {})}
                        onOpenLightbox={(items, index) => setIdeaLightbox({ items, index })}
                      />
                    ) : null}
                    <div className="m-inline-actions">
                      {idea.status === 'backlog' ? (
                        <Button
                          variant="primary"
                          size="sm"
                          data-testid={`mobile-idea-promote-${idea.id}`}
                          loading={promoting}
                          disabled={!canPromote}
                          onClick={() => void handlePromoteIdea(idea)}
                        >
                          🚀 一键转调研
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
                  </div>
                )
              })
            )}
          </div>
        ) : section === 'flows' ? (
          <div data-testid="mobile-bot-section-flows">
            {unifiedFlows.length === 0 ? (
              <div className="muted small" style={{ textAlign: 'center', marginTop: 32 }}>
                当前 Bot 尚未配置定时或事件 Flow。
              </div>
            ) : (
              unifiedFlows.map(flow => {
                const lastRun = (props.flowRuns ?? []).find(r => r.flowId === flow.id)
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
        </div>
      )}

      {ideaLightbox !== null ? (
        <BotIdeaImageLightbox
          items={ideaLightbox.items}
          index={ideaLightbox.index}
          {...(loadIdeaImage !== undefined ? { loadImage: loadIdeaImage } : {})}
          onChangeIndex={nextIndex =>
            setIdeaLightbox(prev => (prev ? { ...prev, index: nextIndex } : null))
          }
          onClose={() => setIdeaLightbox(null)}
        />
      ) : null}
    </div>
  )
}
