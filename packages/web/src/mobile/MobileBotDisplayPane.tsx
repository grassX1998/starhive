import {
  cronJobToScenarioFlow,
  type BotDefinition,
  type BotIdeaItem,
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
import { memo, useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import { filterBotDispatchedSubtasks } from '../components/bot/BotWorkspaceRightPane'
import {
  BotIdeaImageLightbox,
  type IdeaLightboxItem,
} from '../components/bot/display/BotIdeaImageLightbox'
import { useBotIdeas } from '../components/bot/display/useBotIdeas'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UiConnection } from '../conn/UiConnection'
import { createMobileBotImageLoader } from './MobileBotChatPane'
import { MobileBotOverviewSection } from './MobileBotOverviewSection'
import { useMobileBotTaskActions } from './useMobileBotTaskActions'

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
  onToast: (message: string) => void
}

/**
 * 移动端 Bot 工作区槽 1「概览页」（单列自适应 338px）：
 * - 已将自定义页独立拆出至槽 2 `MobileBotCustomPagesPane`，此处彻底移除 `.m-display-chips`（首屏增高 ~48px）；
 * - 通过 `MobileBotOverviewSection` 单层滚动承载状态条、任务与 Mission、折叠 Idea / Flows。
 */
export const MobileBotDisplayPane = memo(function MobileBotDisplayPane(
  props: MobileBotDisplayPaneProps,
): ReactNode {
  const { bot, allBots, devices, projects, connection, online, canWrite } = props
  const [ideaLightbox, setIdeaLightbox] = useState<{
    items: readonly IdeaLightboxItem[]
    index: number
  } | null>(null)

  const loadIdeaImage = useMemo(
    () => (connection !== null ? createMobileBotImageLoader(connection, bot.hostDeviceId) : undefined),
    [bot.hostDeviceId, connection],
  )

  useEffect(() => {
    setIdeaLightbox(null)
  }, [bot.id])

  const subtasks = useMemo(
    () => filterBotDispatchedSubtasks(props.board ?? null, bot, allBots),
    [allBots, bot, props.board],
  )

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
      <div className="m-scroll m-display-scroll">
        <MobileBotOverviewSection
          bot={bot}
          allBots={allBots}
          devices={devices}
          projects={projects}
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
})
