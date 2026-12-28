import {
  type BotDefinition,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type MissionGetResponse,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { BotForwardContext, useBotForwardController } from '../components/chat/BotForwardContext'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import { getClientBridge, type DesktopNotificationTarget } from '../lib/clientBridge'
import { chatOwnerProject, projectForCwd } from '../state/projects'
import { keyForProject } from '../state/workspaceState'
import { MobileBackStackProvider } from './mobileBackStack'
import { MobileBotsView } from './MobileBotsView'
import { MobileBotWorkspace } from './MobileBotWorkspace'
import { MobileChatPage } from './MobileChatPage'
import { MobileDevicesView } from './MobileDevicesView'
import { MobileInboxView } from './MobileInboxView'
import { MobileProjectDetail } from './MobileProjectDetail'
import { MobileQuickIdeaSheet } from './MobileQuickIdeaSheet'
import { MobileSettingsView } from './MobileSettingsView'
import {
  blurFocusedInput,
  countMobileBotAttention,
  countMobilePendingApprovals,
  resolveMobileTaskRoute,
} from './mobileShellHelpers'
import { MobileTerminalPage } from './MobileTerminalPage'
import { quickApproveMobileChat, useMobileHostConfirmations } from './useMobileHostConfirmations'
import './mobile.css'

export type MobileTab = 'inbox' | 'bots' | 'nodes'

type MobileRoute =
  | { kind: 'tabs' }
  | { kind: 'settings' }
  | {
      kind: 'bot-detail'
      botId: string
      prefillPrompt?: string
      focusReportSeq?: number
      focusConfirmationId?: string
      focusNonce?: number
    }
  | { kind: 'project'; project: Project }
  | { kind: 'chat'; deviceId: string; chat: ChatSummary }
  | { kind: 'terminal'; deviceId: string; sessionName?: string }

export interface MobileShellProps {
  api: ApiClient
  connection: UiConnection | null
  connectionPhase: string
  gatewayInfo: GatewayInfoResponse | undefined
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  unifiedAttention?: readonly UnifiedAttentionItem[]
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  enabledEnginesByDevice?: Readonly<Record<string, ReadonlySet<ChatEngine>>>
  /** 可选：测试或上层预注入的待确认明细映射。 */
  initialConfirmationsByAttentionId?: Readonly<Record<string, readonly HostAgentTaskConfirmation[]>>
  /** 可选：测试或上层预注入的 Mission 阶段数据映射。 */
  initialMissionDataByChatId?: Readonly<Record<string, MissionGetResponse>>
  canWrite: boolean
  now: number
  onCreateShell: (deviceId: string, cwd: string) => void
  onRefreshChats: (deviceId: string) => void
  onToast: (message: string) => void
  onLogout: () => void
}

/**
 * Android / 移动端独立根壳层（按需懒加载，零 `monaco-editor` 引入）：
 * - 底部 3-Tab（待办 / 助手 / 节点）+ 顶栏 `⚙️ 设置` 推入全屏路由（任务已整合进助手详情页 3-Tab）；
 * - 严格按优先级消费 Android 返回键：
 *   `关闭 Bottom Sheet / 弹窗 → 收起软键盘 → 全屏二级详情页退栈 → 切回待办首页 → 2 秒内双击退出`；
 * - 顶部 2px 细条重连指示器，前后台切回仅在 `idle` 态安全唤醒重连。
 */
export function MobileShell(props: MobileShellProps): ReactNode {
  const { onToast } = props
  const bridge = useMemo(() => getClientBridge(), [])
  const [tab, setTab] = useState<MobileTab>('inbox')
  const [stack, setStack] = useState<MobileRoute[]>([])
  const [quickIdeaOpen, setQuickIdeaOpen] = useState(false)
  const [quickIdeaBotId, setQuickIdeaBotId] = useState<string | undefined>(undefined)
  const [ideaRefreshNonce, setIdeaRefreshNonce] = useState(0)
  const lastBackAtRef = useRef(0)
  const notifFocusNonceRef = useRef(0)
  const backStackApiRef = useRef<{
    register: (h: () => boolean) => () => void
    dispatch: () => boolean
  } | null>(null)

  const stateRef = useRef({ stackLen: 0, tab: 'inbox' as MobileTab, onToast })
  stateRef.current = { stackLen: stack.length, tab, onToast }

  const currentRoute: MobileRoute = stack[stack.length - 1] ?? { kind: 'tabs' }

  const pushRoute = useCallback((route: MobileRoute): void => {
    setStack(prev => [...prev, route])
  }, [])

  const popRoute = useCallback((): void => {
    setStack(prev => prev.slice(0, -1))
  }, [])

  // Android 返回键统一消费栈（仅注册一次，通过 ref 读取最新状态防止流式刷新反复解绑）
  useEffect(() => {
    return bridge.onBackButton(() => {
      if (backStackApiRef.current?.dispatch()) return true
      if (blurFocusedInput()) return true
      if (stateRef.current.stackLen > 0) {
        popRoute()
        return true
      }
      if (stateRef.current.tab !== 'inbox') {
        setTab('inbox')
        return true
      }
      const nowMs = Date.now()
      if (nowMs - lastBackAtRef.current < 2_000) {
        bridge.exitApp()
        return true
      }
      lastBackAtRef.current = nowMs
      stateRef.current.onToast('再按一次返回退出 Starhive')
      return true
    })
  }, [bridge, popRoute])

  // 前后台切回静默重连（仅在 idle 状态触发，避免并发孤儿 socket）
  const connRef = useRef(props.connection)
  connRef.current = props.connection
  useEffect(() => {
    return bridge.onAppResume(() => {
      const conn = connRef.current
      if (conn && conn.state === 'idle') {
        conn.connect()
      }
    })
  }, [bridge])

  const bots = props.bots ?? []
  const botSummaries = props.botSummaries ?? {}
  const offlineBotIds = useMemo(() => props.offlineBotIds ?? new Set<string>(), [props.offlineBotIds])
  const { confirmationsByAttentionId, handleConfirmHostRecommended } = useMobileHostConfirmations({
    connection: props.connection,
    connectionPhase: props.connectionPhase,
    unifiedAttention: props.unifiedAttention,
    ...(props.initialConfirmationsByAttentionId !== undefined
      ? { initialConfirmations: props.initialConfirmationsByAttentionId }
      : {}),
    bridge,
    onToast: props.onToast,
  })

  const switchOrPushBot = useCallback((botId: string): void => {
    setStack(prev => {
      const top = prev[prev.length - 1]
      if (top?.kind === 'bot-detail') {
        return [...prev.slice(0, -1), { kind: 'bot-detail', botId }]
      }
      return [...prev, { kind: 'bot-detail', botId }]
    })
  }, [])

  const {
    contextValue: botForwardContextValue,
    pendingForward,
    consumePendingForward,
  } = useBotForwardController({
    bots,
    offlineBotIds,
    activateBot: switchOrPushBot,
    onToast: props.onToast,
  })

  const devMap = useMemo(
    () => new Map(props.devices.map(d => [d.deviceId, d])),
    [props.devices],
  )

  const defaultCwdFor = (deviceId: string): string => devMap.get(deviceId)?.home ?? '~'

  const pendingApprovalsTotal = useMemo(
    () => countMobilePendingApprovals(props.chatsByDevice, props.unifiedAttention),
    [props.chatsByDevice, props.unifiedAttention],
  )

  const botAttentionTotal = useMemo(
    () => countMobileBotAttention(bots, botSummaries, offlineBotIds),
    [botSummaries, bots, offlineBotIds],
  )

  const handleOpenSettings = useCallback((): void => {
    pushRoute({ kind: 'settings' })
  }, [pushRoute])

  const handleOpenBot = useCallback(
    (botId: string, prefillPrompt?: string): void => {
      pushRoute({
        kind: 'bot-detail',
        botId,
        ...(prefillPrompt !== undefined ? { prefillPrompt } : {}),
      })
    },
    [pushRoute],
  )

  const handleOpenHost = useCallback(
    (_deviceId: string, projectKey?: string): void => {
      if (projectKey !== undefined) {
        const matched = props.projects.find(p => keyForProject(p) === projectKey)
        if (matched !== undefined) {
          pushRoute({ kind: 'project', project: matched })
          return
        }
      }
      setTab('nodes')
    },
    [props.projects, pushRoute],
  )

  const handleOpenQuickIdea = useCallback((defaultBotId?: string): void => {
    setQuickIdeaBotId(defaultBotId)
    setQuickIdeaOpen(true)
  }, [])

  const handleOpenTaskById = useCallback(
    (chatId: string, projectPath?: string, deviceId?: string): void => {
      const resolved = resolveMobileTaskRoute({
        chatsByDevice: props.chatsByDevice,
        devices: props.devices,
        chatId,
        ...(projectPath !== undefined ? { projectPath } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
      })
      if (resolved !== null) {
        pushRoute({ kind: 'chat', deviceId: resolved.deviceId, chat: resolved.chat })
        return
      }
      props.onToast(`未找到对应任务：${chatId}`)
    },
    [props, pushRoute],
  )

  const handleOpenBotFromNotification = useCallback(
    (target: Extract<DesktopNotificationTarget, { kind: 'bot' }>): void => {
      const focusNonce = ++notifFocusNonceRef.current
      const nextBotRoute: MobileRoute = {
        kind: 'bot-detail',
        botId: target.botId,
        ...(target.reportSeq !== undefined ? { focusReportSeq: target.reportSeq } : {}),
        ...(target.confirmationId !== undefined
          ? { focusConfirmationId: target.confirmationId }
          : {}),
        focusNonce,
      }
      setStack(prev => {
        const top = prev[prev.length - 1]
        if (top?.kind === 'bot-detail' && top.botId === target.botId) {
          return [...prev.slice(0, -1), { ...top, ...nextBotRoute }]
        }
        return [...prev, nextBotRoute]
      })
    },
    [],
  )

  // 响应 Android / 桌面本地通知点击路由到对应 Bot / Task / 设置
  useEffect(() => {
    return bridge.onNotificationClick(target => {
      if (target === undefined) return
      if (target.kind === 'bot') {
        handleOpenBotFromNotification(target)
      } else if (target.kind === 'chat') {
        handleOpenTaskById(target.chatId)
      } else if (target.kind === 'workspace-settings') {
        handleOpenSettings()
      }
    })
  }, [bridge, handleOpenBotFromNotification, handleOpenSettings, handleOpenTaskById])

  const handleApproveJoinRequest = async (requestId: string, hostname: string): Promise<void> => {
    try {
      await props.api.approveWorkspaceJoin(requestId, { role: 'member', label: hostname })
      bridge.haptic('success')
      props.onToast(`已批准 ${hostname} 加入工作区`)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '批准入域失败')
      throw error
    }
  }

  const handleRejectJoinRequest = async (requestId: string, hostname: string): Promise<void> => {
    try {
      await props.api.rejectWorkspaceJoin(requestId, 'rejected_in_mobile')
      bridge.haptic('warning')
      props.onToast(`已拒绝 ${hostname} 的入域申请`)
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : '拒绝入域失败')
      throw error
    }
  }

  const handleQuickApproveChat = (
    deviceId: string,
    chat: ChatSummary,
    decision: 'once' | 'reject',
  ): Promise<void> =>
    quickApproveMobileChat({
      connection: props.connection,
      deviceId,
      chat,
      decision,
      bridge,
      onOpenChat: () => pushRoute({ kind: 'chat', deviceId, chat }),
      onRefreshChats: props.onRefreshChats,
      onToast: props.onToast,
    })

  const handleCreateChat = async (
    deviceId: string,
    cwd: string,
    engine: ChatEngine,
    firstMessage: string,
  ): Promise<void> => {
    if (props.connection === null) {
      props.onToast('连接尚未就绪，请稍候重试')
      throw new Error('connection unavailable')
    }
    try {
      const created = await props.connection.createChat(deviceId, engine, cwd)
      if (firstMessage) {
        await props.connection.sendChat(deviceId, created.chatId, firstMessage)
      }
      props.onRefreshChats(deviceId)
      const nowIso = new Date().toISOString()
      pushRoute({
        kind: 'chat',
        deviceId,
        chat: {
          chatId: created.chatId,
          engine,
          cwd,
          mode: 'default',
          turnState: firstMessage ? 'running' : 'idle',
          pendingApprovals: 0,
          lastSeq: 0,
          title: firstMessage.slice(0, 48) || undefined,
          createdAt: nowIso,
          updatedAt: nowIso,
        },
      })
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  return (
    <MobileBackStackProvider apiRef={backStackApiRef}>
      <BotForwardContext.Provider value={botForwardContextValue}>
        <div className="m-shell" data-testid="mobile-shell">
          {props.connectionPhase !== 'open' ? (
            <div className="m-reconnect-bar" role="status" aria-label="正在重连" />
          ) : null}

          {currentRoute.kind === 'settings' ? (
            <MobileSettingsView
              key="settings"
              api={props.api}
              gatewayInfo={props.gatewayInfo}
              canWrite={props.canWrite}
              now={props.now}
              onBack={popRoute}
              onToast={props.onToast}
              onLogout={props.onLogout}
            />
          ) : currentRoute.kind === 'bot-detail' ? (
            (() => {
              const bot = bots.find(b => b.id === currentRoute.botId)
              return (
                <MobileBotWorkspace
                  key={`bot:${currentRoute.botId}`}
                  bot={bot}
                  botId={currentRoute.botId}
                  allBots={bots}
                  botSummaries={botSummaries}
                  offlineBotIds={offlineBotIds}
                  devices={props.devices}
                  projects={props.projects}
                  chatsByDevice={props.chatsByDevice}
                  {...(props.initialMissionDataByChatId !== undefined
                    ? { initialMissionDataByChatId: props.initialMissionDataByChatId }
                    : {})}
                  {...(props.chatApprovalPreviews !== undefined
                    ? { chatApprovalPreviews: props.chatApprovalPreviews }
                    : {})}
                  {...(props.enabledEnginesByDevice !== undefined
                    ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
                    : {})}
                  connection={props.connection}
                  connectionOpen={props.connectionPhase === 'open'}
                  canWrite={props.canWrite}
                  now={props.now}
                  fallbackConfirmations={confirmationsByAttentionId[`bot:${currentRoute.botId}`] ?? []}
                  {...(currentRoute.prefillPrompt !== undefined
                    ? { initialPrefillPrompt: currentRoute.prefillPrompt }
                    : {})}
                  {...(currentRoute.focusReportSeq !== undefined
                    ? { focusReportSeq: currentRoute.focusReportSeq }
                    : {})}
                  {...(currentRoute.focusConfirmationId !== undefined
                    ? { focusConfirmationId: currentRoute.focusConfirmationId }
                    : {})}
                  {...(currentRoute.focusNonce !== undefined
                    ? { focusNonce: currentRoute.focusNonce }
                    : {})}
                  pendingForwardPrefill={pendingForward}
                  onConsumeForwardPrefill={consumePendingForward}
                  ideaRefreshNonce={ideaRefreshNonce}
                  onBack={popRoute}
                  onSwitchBot={switchOrPushBot}
                  onOpenChat={(deviceId, chat) => pushRoute({ kind: 'chat', deviceId, chat })}
                  onOpenTask={handleOpenTaskById}
                  onCreateChat={handleCreateChat}
                  onQuickApproveChat={handleQuickApproveChat}
                  onOpenQuickIdea={handleOpenQuickIdea}
                  onToast={props.onToast}
                />
              )
            })()
          ) : currentRoute.kind === 'chat' ? (
          <MobileChatPage
            key={`chat:${currentRoute.deviceId}:${currentRoute.chat.chatId}`}
            connection={props.connection}
            deviceId={currentRoute.deviceId}
            deviceHostname={devMap.get(currentRoute.deviceId)?.hostname ?? currentRoute.deviceId}
            {...(devMap.get(currentRoute.deviceId)?.home !== undefined
              ? { deviceHome: devMap.get(currentRoute.deviceId)!.home }
              : {})}
            projectPath={currentRoute.chat.cwd}
            summary={currentRoute.chat}
            connectionOpen={props.connectionPhase === 'open'}
            deviceOnline={devMap.get(currentRoute.deviceId)?.status === 'online'}
            onBack={popRoute}
            onOpenTerminal={() => pushRoute({ kind: 'terminal', deviceId: currentRoute.deviceId })}
            onArchived={() => props.onRefreshChats(currentRoute.deviceId)}
            onToast={props.onToast}
          />
        ) : currentRoute.kind === 'terminal' ? (
          <MobileTerminalPage
            key={`term:${currentRoute.deviceId}:${currentRoute.sessionName ?? ''}`}
            connection={props.connection}
            deviceId={currentRoute.deviceId}
            deviceHostname={devMap.get(currentRoute.deviceId)?.hostname ?? currentRoute.deviceId}
            sessions={props.sessionsByDevice[currentRoute.deviceId] ?? []}
            initialSessionName={currentRoute.sessionName}
            onBack={popRoute}
            onCreateShell={() =>
              props.onCreateShell(currentRoute.deviceId, defaultCwdFor(currentRoute.deviceId))
            }
            onToast={props.onToast}
          />
        ) : currentRoute.kind === 'project' ? (
          (() => {
            const projDev = devMap.get(currentRoute.project.deviceId)
            const projChats = (props.chatsByDevice[currentRoute.project.deviceId] ?? []).filter(
              c =>
                !c.archived &&
                chatOwnerProject(props.projects, currentRoute.project.deviceId, c, projDev?.home)
                  ?.path === currentRoute.project.path,
            )
            const taskWorktreePaths = new Set(
              projChats.filter(c => c.kind === 'task').map(c => c.cwd),
            )
            const projSessions = (
              props.sessionsByDevice[currentRoute.project.deviceId] ?? []
            ).filter(
              s =>
                projectForCwd(props.projects, currentRoute.project.deviceId, s.cwd, projDev?.home)
                  ?.path === currentRoute.project.path || taskWorktreePaths.has(s.cwd),
            )
            return (
              <MobileProjectDetail
                key={`proj:${currentRoute.project.deviceId}:${currentRoute.project.path}`}
                project={currentRoute.project}
                device={projDev}
                chats={projChats}
                sessions={projSessions}
                connection={props.connection}
                now={props.now}
                onBack={popRoute}
                onOpenChat={chat =>
                  pushRoute({ kind: 'chat', deviceId: currentRoute.project.deviceId, chat })
                }
                onOpenTerminal={sessionName =>
                  pushRoute({
                    kind: 'terminal',
                    deviceId: currentRoute.project.deviceId,
                    ...(sessionName !== undefined ? { sessionName } : {}),
                  })
                }
                onCreateShell={() =>
                  props.onCreateShell(currentRoute.project.deviceId, currentRoute.project.path)
                }
              />
            )
          })()
        ) : (
          <>
            {tab === 'inbox' ? (
              <MobileInboxView
                devices={props.devices}
                projects={props.projects}
                chatsByDevice={props.chatsByDevice}
                {...(props.unifiedAttention !== undefined
                  ? { attentionItems: props.unifiedAttention }
                  : {})}
                {...(props.chatApprovalPreviews !== undefined
                  ? { chatApprovalPreviews: props.chatApprovalPreviews }
                  : {})}
                {...(props.enabledEnginesByDevice !== undefined
                  ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
                  : {})}
                confirmationsByAttentionId={confirmationsByAttentionId}
                canWrite={props.canWrite}
                now={props.now}
                connectionPhase={props.connectionPhase}
                onOpenChat={(deviceId, chat) => pushRoute({ kind: 'chat', deviceId, chat })}
                onOpenBot={handleOpenBot}
                onOpenHost={handleOpenHost}
                onConfirmHostRecommended={handleConfirmHostRecommended}
                onCreateChat={handleCreateChat}
                onApproveJoinRequest={handleApproveJoinRequest}
                onRejectJoinRequest={handleRejectJoinRequest}
                onQuickApproveChat={handleQuickApproveChat}
                {...(bots.some(b => b.archived !== true)
                  ? { onOpenQuickIdea: () => handleOpenQuickIdea(undefined) }
                  : {})}
                onOpenSettings={handleOpenSettings}
              />
            ) : tab === 'bots' ? (
              <MobileBotsView
                bots={bots}
                botSummaries={botSummaries}
                offlineBotIds={offlineBotIds}
                devices={props.devices}
                chatsByDevice={props.chatsByDevice}
                connection={props.connection}
                connectionOpen={props.connectionPhase === 'open'}
                onOpenBot={handleOpenBot}
                onOpenQuickIdea={handleOpenQuickIdea}
                onOpenSettings={handleOpenSettings}
              />
            ) : (
              <MobileDevicesView
                devices={props.devices}
                projects={props.projects}
                sessionsByDevice={props.sessionsByDevice}
                onOpenTerminal={deviceId => pushRoute({ kind: 'terminal', deviceId })}
                onCreateShell={deviceId => props.onCreateShell(deviceId, defaultCwdFor(deviceId))}
                onOpenProject={project => pushRoute({ kind: 'project', project })}
                onOpenSettings={handleOpenSettings}
              />
            )}

            <nav className="m-tabbar" aria-label="主导航">
              <button
                type="button"
                className={`m-tab${tab === 'inbox' ? ' active' : ''}`}
                data-testid="mobile-tab-inbox"
                onClick={() => setTab('inbox')}
              >
                <span>待办</span>
                {pendingApprovalsTotal > 0 ? (
                  <span className="m-badge" style={{ position: 'absolute', top: 4, right: '22%' }}>
                    {pendingApprovalsTotal}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className={`m-tab${tab === 'bots' ? ' active' : ''}`}
                data-testid="mobile-tab-bots"
                onClick={() => setTab('bots')}
              >
                <span>助手</span>
                {botAttentionTotal > 0 ? (
                  <span className="m-badge" style={{ position: 'absolute', top: 4, right: '22%' }}>
                    {botAttentionTotal}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className={`m-tab${tab === 'nodes' ? ' active' : ''}`}
                data-testid="mobile-tab-nodes"
                onClick={() => setTab('nodes')}
              >
                <span>节点</span>
              </button>
            </nav>
          </>
        )}
          <MobileQuickIdeaSheet
            open={quickIdeaOpen}
            {...(quickIdeaBotId !== undefined ? { defaultBotId: quickIdeaBotId } : {})}
            bots={bots}
            offlineBotIds={offlineBotIds}
            devices={props.devices}
            projects={props.projects}
            connection={props.connection}
            canWrite={props.canWrite}
            onClose={() => setQuickIdeaOpen(false)}
            onSaved={() => setIdeaRefreshNonce(n => n + 1)}
            onPromoted={(targetBotId, idea) => {
              setIdeaRefreshNonce(n => n + 1)
              if (idea.linkedTaskChatId !== undefined) {
                const targetBot = bots.find(b => b.id === targetBotId)
                handleOpenTaskById(
                  idea.linkedTaskChatId,
                  idea.projectPath,
                  idea.linkedTaskDeviceId ?? idea.deviceId ?? targetBot?.hostDeviceId,
                )
              }
            }}
            onToast={props.onToast}
          />
        </div>
      </BotForwardContext.Provider>
    </MobileBackStackProvider>
  )
}
