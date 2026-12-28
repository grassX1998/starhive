import {
  cronJobToScenarioFlow,
  type BotDefinition,
  type BotIdeaItem,
  type BotUiPageDefinition,
  type ChatEngine,
  type ChatSummary,
  type CronJob,
  type DeviceSummary,
  type HostAgentReplyContext,
  type HostAgentStateBoard,
  type MissionGetResponse,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { filterBotDispatchedSubtasks } from '../components/bot/BotWorkspaceRightPane'
import {
  BotIdeaImageLightbox,
  type IdeaLightboxItem,
} from '../components/bot/display/BotIdeaImageLightbox'
import { useBotIdeas } from '../components/bot/display/useBotIdeas'
import {
  BotPageErrorBoundary,
  BotPageSandbox,
  useBotUiPages,
  type HostBridgeSnapshot,
} from '../components/bot/pages'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { useActiveTheme, useResolvedScheme } from '../hooks/useScheme'
import { Button } from '../ui'
import { createMobileBotImageLoader } from './MobileBotChatPane'
import { MobileBotOverviewSection } from './MobileBotOverviewSection'
import type { HorizontalSwipeEdgeBind } from './useHorizontalTabSwipe'
import { useMobileBotTaskActions } from './useMobileBotTaskActions'

export type MobileBotDisplaySection = 'overview' | `page:${string}`

export interface MobileBotDisplayPaneProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice?: Record<string, readonly ChatSummary[]>
  connection: UiConnection | null
  connectionOpen?: boolean
  online: boolean
  canWrite: boolean
  now?: number
  board: HostAgentStateBoard | null
  crons: readonly CronJob[]
  flows?: readonly ScenarioFlow[]
  flowRuns?: readonly ScenarioFlowRunRecord[]
  busyAction: boolean
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  /** 展示区分栏当前是否处于隐藏保活态（用于触发不可见 BotPageSandbox iframe 回收）。 */
  hidden?: boolean
  /** 外部提交 Idea 后递增此计数器以即时刷新列表。 */
  ideaRefreshNonce?: number
  onPrefillChat: (text: string) => void
  onOpenChat?: (deviceId: string, chat: ChatSummary) => void
  onOpenTask: (chatId: string, projectPath?: string, deviceId?: string) => void
  onQuoteTask?: (replyTo: HostAgentReplyContext) => void
  onCreateChat?: (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ) => Promise<void>
  onQuickApproveChat?: (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ) => Promise<void>
  onOpenQuickIdea: (botId: string) => void
  onRunFlowNow?: (flowId: string) => Promise<unknown>
  onReloadBoard?: () => Promise<void> | void
  onRefreshChats?: (deviceId: string) => void
  /** 绑定至 `BotPageSandbox` 左侧 18px 透明边缘返回把手的拖拽事件（不破坏 iframe 严格沙箱）。 */
  edgeBackBind?: HorizontalSwipeEdgeBind
  /** 轻点边缘把手兜底返回对话页。 */
  onSwipeBackToChat?: () => void
  onToast: (message: string) => void
}

/**
 * 移动端 Bot 工作区「🧩 展示区」分栏（单列自适应 360px–430px）：
 * - 二级子 Tab 收敛为「📊 概览 + 自定义页」，无自定义页时自动隐藏二级条；
 * - 概览页通过 `MobileBotOverviewSection` 单层滚动承载状态条、任务与 Mission、折叠 Idea / Flows；
 * - 选中自定义页时脱离 `.m-scroll`，维持全高 `.m-sandbox-wrap` 无截断展示。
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
    return (props.crons ?? []).map(job => cronJobToScenarioFlow(job, bot.id, bot.hostDeviceId))
  }, [bot.hostDeviceId, bot.id, props.crons, props.flows])

  const ideasState = useBotIdeas(connection, bot.id, online, props.onToast)
  const { refresh: refreshIdeas } = ideasState

  const taskActions = useMobileBotTaskActions({
    bot,
    connection,
    online,
    canWrite,
    ...(props.onReloadBoard !== undefined ? { onReloadBoard: props.onReloadBoard } : {}),
    ...(props.onRefreshChats !== undefined ? { onRefreshChats: props.onRefreshChats } : {}),
    onToast: props.onToast,
  })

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

  const handlePromoteIdea = useCallback(
    async (idea: BotIdeaItem): Promise<void> => {
      const res = await ideasState.promoteIdea(idea.id)
      if (res?.idea.linkedTaskChatId !== undefined) {
        props.onOpenTask(
          res.idea.linkedTaskChatId,
          res.idea.projectPath,
          res.idea.linkedTaskDeviceId ?? res.idea.deviceId ?? bot.hostDeviceId,
        )
      }
    },
    [bot.hostDeviceId, ideasState, props],
  )

  const handleOpenChat = useCallback(
    (deviceId: string, chat: ChatSummary): void => {
      if (props.onOpenChat !== undefined) {
        props.onOpenChat(deviceId, chat)
      } else {
        props.onOpenTask(chat.chatId, chat.projectPath ?? chat.cwd, deviceId)
      }
    },
    [props],
  )

  return (
    <div
      style={{ display: 'flex', flexDirection: 'column', flex: 1, minHeight: 0 }}
      data-testid="mobile-bot-display-pane"
    >
      {pages.length > 0 ? (
        <div className="m-chips m-display-chips" role="tablist" aria-label="展示区子页">
          <button
            type="button"
            className={`m-chip${section === 'overview' ? ' active' : ''}`}
            data-testid="mobile-bot-pill-overview"
            onClick={() => setSection('overview')}
          >
            📊 概览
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
                <span>
                  {page.icon ? `${page.icon} ` : '🧩 '}
                  {page.title}
                </span>
                {badge !== undefined ? <span className="m-badge">{badge}</span> : null}
              </button>
            )
          })}
        </div>
      ) : null}

      {activeCustomPage !== null ? (
        <div
          className="m-sandbox-wrap"
          data-testid={`mobile-bot-custom-page-${activeCustomPage.id}`}
        >
          <div
            className="m-iframe-edge-handle"
            data-testid="mobile-sandbox-edge-handle"
            role="presentation"
            aria-label="向右滑动返回对话"
            title="向右拖动返回对话"
            {...(props.edgeBackBind ?? {})}
          >
            <div className="m-iframe-edge-pill" aria-hidden="true" />
          </div>
          {activeCustomPage.kind === 'proxy-embed' ? (
            <div
              className="m-card"
              style={{ cursor: 'default', margin: 12, width: 'auto' }}
              data-testid={`mobile-bot-proxy-embed-unsupported-${activeCustomPage.id}`}
            >
              <strong style={{ fontSize: 14, display: 'block', marginBottom: 6 }}>
                暂不支持在移动端内嵌反代页面
              </strong>
              <div className="muted small" style={{ lineHeight: 1.5 }}>
                「{activeCustomPage.title}」为服务端白名单反代嵌入页（proxy-embed），当前移动端暂未开放本地反代透传，请在桌面端查看。
              </div>
              <div className="m-inline-actions" style={{ marginTop: 10 }}>
                <Button size="sm" onClick={() => setSection('overview')}>
                  返回概览
                </Button>
              </div>
            </div>
          ) : bundleLoading[activeCustomPage.id] && bundles[activeCustomPage.id] === undefined ? (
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
                hidden={props.hidden === true}
                onBackToOverview={() => setSection('overview')}
              />
            </BotPageErrorBoundary>
          ) : null}
        </div>
      ) : (
        <div className="m-scroll m-display-scroll">
          <MobileBotOverviewSection
            bot={bot}
            allBots={allBots}
            devices={devices}
            projects={scopedProjects}
            chatsByDevice={props.chatsByDevice ?? {}}
            boardSubtasks={subtasks}
            recentAutoArchived={props.board?.recentAutoArchived ?? []}
            connection={connection}
            connectionOpen={props.connectionOpen ?? online}
            online={online}
            canWrite={canWrite}
            now={props.now ?? Date.now()}
            busyAction={props.busyAction}
            ideasState={ideasState}
            flows={unifiedFlows}
            flowRuns={props.flowRuns ?? []}
            archivingChatId={taskActions.archivingChatId}
            batchArchiveProgress={taskActions.batchArchiveProgress}
            reopeningChatId={taskActions.reopeningChatId}
            archivedRefreshNonce={taskActions.archivedRefreshNonce}
            {...(loadIdeaImage !== undefined ? { loadIdeaImage } : {})}
            onOpenIdeaLightbox={(items, index) => setIdeaLightbox({ items, index })}
            {...(props.initialMissionDataByChatId !== undefined
              ? { initialMissionDataByChatId: props.initialMissionDataByChatId }
              : {})}
            {...(props.chatApprovalPreviews !== undefined
              ? { chatApprovalPreviews: props.chatApprovalPreviews }
              : {})}
            {...(props.enabledEnginesByDevice !== undefined
              ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
              : {})}
            onOpenChat={handleOpenChat}
            onOpenTask={props.onOpenTask}
            {...(props.onQuoteTask !== undefined ? { onQuoteTask: props.onQuoteTask } : {})}
            {...(props.onCreateChat !== undefined ? { onCreateChat: props.onCreateChat } : {})}
            {...(props.onQuickApproveChat !== undefined
              ? { onQuickApproveChat: props.onQuickApproveChat }
              : {})}
            onArchiveTask={taskActions.archiveTask}
            onArchiveMergedTasks={taskActions.archiveMergedTasks}
            onReopenArchivedTask={taskActions.reopenArchivedTask}
            onOpenQuickIdea={props.onOpenQuickIdea}
            onPromoteIdea={handlePromoteIdea}
            {...(props.onRunFlowNow !== undefined ? { onRunFlowNow: props.onRunFlowNow } : {})}
          />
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
