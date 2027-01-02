import {
  type BotDefinition,
  type ChatEngine,
  type ChatSummary,
  type DeviceSummary,
  type HostAgentReplyContext,
  type HostAgentSummary,
  type HostAgentTaskConfirmation,
  type MissionGetResponse,
  type PlanMissionFace,
  type Project,
  type SessionInfo,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../api/client'
import type { GatewayInfoResponse } from '../api/types'
import { BotForwardContext, useBotForwardController } from '../components/chat/BotForwardContext'
import { BootstrapRecoveryBar } from '../components/shell/BootstrapRecoveryBar'
import type { InboxChatApprovalPreview } from '../components/sidebar/SidebarAttentionInbox'
import type { UnifiedAttentionItem } from '../components/sidebar/taskQueue'
import type { UiConnection } from '../conn/UiConnection'
import type { BootstrapRetryState } from '../hooks/useAppConnection'
import { useNativeClientUpdate } from '../hooks/useDesktopClientUpdate'
import { getClientBridge, type DesktopNotificationTarget } from '../lib/clientBridge'
import { resolveWorkspacePermissions } from '../state/workspacePermissions'
import { keyForProject } from '../state/workspaceState'
import { MobileBackStackProvider } from './mobileBackStack'
import { MobileBotRail } from './MobileBotRail'
import { MobileBotWorkspace } from './MobileBotWorkspace'
import { MobileNodesDrawer } from './MobileNodesDrawer'
import { MobileChatOrMissionRoute } from './MobilePlanMissionRoute'
import { MobileProjectDetail } from './MobileProjectDetail'
import { MobileQuickIdeaSheet } from './MobileQuickIdeaSheet'
import { MobileSettingsView } from './MobileSettingsView'
import {
  blurFocusedInput,
  buildMobileChatReplyContext,
  filterProjectScopedMobileData,
  readStoredMobileActiveBotId,
  resolveMobileTaskOwnerBotId,
  resolveMobileTaskRoute,
  sortMobileBots,
  writeStoredMobileActiveBotId,
} from './mobileShellHelpers'
import { MobileTerminalPage } from './MobileTerminalPage'
import { MobileUpdateBanner } from './MobileUpdateBanner'
import { buildMobileUrgentInbox } from './mobileUrgentInbox'
import { MobileUrgentInboxSheet } from './MobileUrgentInboxSheet'
import { quickApproveMobileChat, useMobileHostConfirmations } from './useMobileHostConfirmations'
import { useMobileViewportSync } from './useMobileViewportHeight'
import { useReconnectGracePeriod } from './useReconnectGracePeriod'
import './mobile.css'

type MobileRoute =
  | { kind: 'settings' }
  | { kind: 'project'; project: Project }
  | { kind: 'chat'; deviceId: string; chat: ChatSummary; initialFace?: PlanMissionFace }
  | { kind: 'terminal'; deviceId: string; sessionName?: string }

interface ActiveBotIntent {
  botId: string
  prefillPrompt?: string
  initialReplyTo?: HostAgentReplyContext
  replyNonce?: number
  focusReportSeq?: number
  focusConfirmationId?: string
  focusNonce?: number
}

export interface MobileShellProps {
  api: ApiClient
  connection: UiConnection | null
  connectionPhase: string
  gatewayInfo: GatewayInfoResponse | undefined
  bootstrapRetry?: BootstrapRetryState
  onRetryBootstrap?: () => void
  onPaired?: () => void
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice: Record<string, readonly ChatSummary[]>
  sessionsByDevice: Record<string, readonly SessionInfo[]>
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  onActiveBotChange?: (botId: string | null) => void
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
  onRefreshDevices?: () => void
  onToast: (message: string) => void
  onLogout: () => void
}

export function MobileShell(props: MobileShellProps): ReactNode {
  const { onToast, onActiveBotChange } = props
  useMobileViewportSync()
  const bridge = useMemo(() => getClientBridge(), [])
  const nativeUpdate = useNativeClientUpdate()
  const [selectedBotId, setSelectedBotId] = useState<string | undefined>(readStoredMobileActiveBotId)
  const [botIntent, setBotIntent] = useState<ActiveBotIntent | null>(null)
  const [stack, setStack] = useState<MobileRoute[]>([])
  const [urgentInboxOpen, setUrgentInboxOpen] = useState(false)
  const [nodesDrawerOpen, setNodesDrawerOpen] = useState(false)
  const [quickIdeaOpen, setQuickIdeaOpen] = useState(false)
  const [quickIdeaBotId, setQuickIdeaBotId] = useState<string | undefined>(undefined)
  const [ideaRefreshNonce, setIdeaRefreshNonce] = useState(0)
  const lastBackAtRef = useRef(0)
  const notifFocusNonceRef = useRef(0)
  const replyNonceRef = useRef(0)
  const workspaceBackRef = useRef<(() => boolean) | null>(null)
  const backStackApiRef = useRef<{
    register: (h: () => boolean) => () => void
    dispatch: () => boolean
  } | null>(null)

  const stateRef = useRef({ stackLen: 0, onToast })
  stateRef.current = { stackLen: stack.length, onToast }

  const currentRoute: MobileRoute | undefined = stack[stack.length - 1]

  const pushRoute = useCallback((route: MobileRoute): void => setStack(prev => [...prev, route]), [])
  const popRoute = useCallback((): void => setStack(prev => prev.slice(0, -1)), [])

  // Android 返回键统一消费栈（仅注册一次，通过 ref 读取最新状态防止流式刷新反复解绑）
  useEffect(() => {
    return bridge.onBackButton(() => {
      if (backStackApiRef.current?.dispatch()) return true
      if (blurFocusedInput()) return true
      if (stateRef.current.stackLen > 0) {
        popRoute()
        return true
      }
      if (workspaceBackRef.current?.()) return true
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

  // 前后台切回：reconnecting 清退避立刻重连，open 态轻量探活并在半开僵尸态踢断重连
  const connRef = useRef(props.connection)
  connRef.current = props.connection
  useEffect(() => {
    return bridge.onAppResume(() => {
      connRef.current?.handleForegroundResume()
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

  const sortedBotEntries = useMemo(
    () =>
      sortMobileBots({
        bots,
        botSummaries,
        offlineBotIds,
        chatsByDevice: props.chatsByDevice,
      }),
    [botSummaries, bots, offlineBotIds, props.chatsByDevice],
  )

  const activeBotId = useMemo(() => {
    if (selectedBotId !== undefined && sortedBotEntries.some(e => e.bot.id === selectedBotId)) {
      return selectedBotId
    }
    return sortedBotEntries[0]?.bot.id
  }, [selectedBotId, sortedBotEntries])

  const prevBotRef = useRef<{ id: string | undefined; idx: number; dir: 'up' | 'down' | null }>({ id: undefined, idx: -1, dir: null })
  const activeBotIndex = activeBotId !== undefined ? sortedBotEntries.findIndex(e => e.bot.id === activeBotId) : -1
  if (prevBotRef.current.id !== activeBotId) {
    prevBotRef.current = { id: activeBotId, idx: activeBotIndex, dir: prevBotRef.current.id !== undefined && prevBotRef.current.idx >= 0 && activeBotIndex >= 0 ? (activeBotIndex >= prevBotRef.current.idx ? 'down' : 'up') : null }
  }
  const botSwitchDirection = prevBotRef.current.dir

  useEffect(() => {
    if (activeBotId !== undefined) writeStoredMobileActiveBotId(activeBotId)
  }, [activeBotId])
  const visibleBotId = stack.length === 0 && !urgentInboxOpen && !nodesDrawerOpen ? (activeBotId ?? null) : null
  useEffect(() => {
    onActiveBotChange?.(visibleBotId)
  }, [onActiveBotChange, visibleBotId])

  const activateBot = useCallback((botId: string, intent?: Omit<ActiveBotIntent, 'botId'>): void => {
    setSelectedBotId(botId)
    setBotIntent(intent !== undefined ? { botId, ...intent } : null)
    setStack([])
    setUrgentInboxOpen(false)
    setNodesDrawerOpen(false)
  }, [])

  const {
    contextValue: botForwardContextValue,
    pendingForward,
    consumePendingForward,
  } = useBotForwardController({
    bots,
    offlineBotIds,
    activateBot: botId => activateBot(botId),
    onToast: props.onToast,
  })

  const devMap = useMemo(() => new Map(props.devices.map(d => [d.deviceId, d])), [props.devices])
  const onlineDeviceCount = useMemo(
    () => props.devices.filter(d => d.status === 'online').length,
    [props.devices],
  )

  const defaultCwdFor = (deviceId: string): string => devMap.get(deviceId)?.home ?? '~'

  const urgentSummary = useMemo(
    () =>
      buildMobileUrgentInbox({
        devices: props.devices,
        chatsByDevice: props.chatsByDevice,
        ...(props.unifiedAttention !== undefined ? { unifiedAttention: props.unifiedAttention } : {}),
      }),
    [props.chatsByDevice, props.devices, props.unifiedAttention],
  )

  const handleOpenSettings = useCallback((): void => {
    setUrgentInboxOpen(false); setNodesDrawerOpen(false); pushRoute({ kind: 'settings' })
  }, [pushRoute])
  const handleOpenBot = useCallback((botId: string, prefillPrompt?: string): void => {
    activateBot(botId, prefillPrompt !== undefined ? { prefillPrompt } : undefined)
  }, [activateBot])

  const handleQuoteTaskToBot = useCallback(
    (chat: ChatSummary, device?: DeviceSummary, deviceId?: string): void => {
      const targetBotId = resolveMobileTaskOwnerBotId(chat, bots)
      const replyTo = buildMobileChatReplyContext({
        chat,
        ...(device !== undefined ? { device } : {}),
        ...(deviceId !== undefined ? { deviceId } : {}),
      })
      const replyNonce = ++replyNonceRef.current
      activateBot(targetBotId, { initialReplyTo: replyTo, replyNonce })
      bridge.haptic('light')
      onToast(`已引用任务「${replyTo.taskRef?.title ?? '任务'}」`)
    },
    [activateBot, bots, bridge, onToast],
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
      setNodesDrawerOpen(true)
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
      activateBot(target.botId, {
        ...(target.reportSeq !== undefined ? { focusReportSeq: target.reportSeq } : {}),
        ...(target.confirmationId !== undefined ? { focusConfirmationId: target.confirmationId } : {}),
        focusNonce,
      })
    },
    [activateBot],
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

  const handleQuickApproveChat = (deviceId: string, chat: ChatSummary, decision: 'once' | 'reject'): Promise<void> =>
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
    accountOptions?: { accountId?: string; accountPinned?: boolean },
  ): Promise<void> => {
    if (props.connection === null) {
      props.onToast('连接尚未就绪，请稍候重试')
      throw new Error('connection unavailable')
    }
    try {
      const created = await props.connection.createChat(deviceId, engine, cwd, undefined, accountOptions)
      if (firstMessage) await props.connection.sendChat(deviceId, created.chatId, firstMessage)
      props.onRefreshChats(deviceId)
      const nowIso = new Date().toISOString()
      pushRoute({
        kind: 'chat',
        deviceId,
        chat: {
          chatId: created.chatId, engine, cwd, mode: 'default',
          turnState: firstMessage ? 'running' : 'idle',
          pendingApprovals: 0, lastSeq: 0,
          ...(accountOptions?.accountId !== undefined ? { accountId: accountOptions.accountId } : {}),
          ...(accountOptions?.accountPinned === true ? { accountPinned: true } : {}),
          title: firstMessage.slice(0, 48) || undefined,
          createdAt: nowIso, updatedAt: nowIso,
        },
      })
    } catch (error) {
      props.onToast(error instanceof Error ? error.message : String(error))
      throw error
    }
  }

  const activeBot = activeBotId !== undefined ? bots.find(b => b.id === activeBotId) : undefined
  const activeIntent = botIntent !== null && botIntent.botId === activeBotId ? botIntent : null
  const showReconnectBar = useReconnectGracePeriod(props.connectionPhase)
  const workspacePerms = resolveWorkspacePermissions({ connectionCanWrite: props.canWrite, gatewayWorkspace: props.gatewayInfo?.workspace })

  return (
    <MobileBackStackProvider apiRef={backStackApiRef}>
      <BotForwardContext.Provider value={botForwardContextValue}>
        <div className="m-shell" data-testid="mobile-shell">
          {showReconnectBar ? (
            <div className="m-reconnect-bar" role="status" aria-label="正在重连" />
          ) : null}
          <BootstrapRecoveryBar
            api={props.api}
            bootstrapRetry={props.bootstrapRetry}
            onRetryNow={props.onRetryBootstrap ?? (() => undefined)}
            onPaired={props.onPaired ?? (() => undefined)}
            onToast={props.onToast}
          />
          {currentRoute?.kind !== 'settings' ? (
            <MobileUpdateBanner
              updateState={nativeUpdate.updateState}
              onInstall={nativeUpdate.installUpdate}
              onDismiss={nativeUpdate.dismissUpdateVersion}
              onToast={props.onToast}
            />
          ) : null}

          {currentRoute?.kind === 'settings' ? (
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
          ) : currentRoute?.kind === 'chat' ? (
            <MobileChatOrMissionRoute
              connection={props.connection}
              connectionOpen={props.connectionPhase === 'open'}
              devices={props.devices}
              chatsByDevice={props.chatsByDevice}
              routeDeviceId={currentRoute.deviceId}
              routeChat={currentRoute.chat}
              {...(currentRoute.initialFace !== undefined ? { initialFace: currentRoute.initialFace } : {})}
              {...(props.initialMissionDataByChatId !== undefined ? { initialMissionDataByChatId: props.initialMissionDataByChatId } : {})}
              onBack={popRoute}
              onOpenTerminal={devId => pushRoute({ kind: 'terminal', deviceId: devId })}
              onOpenTaskById={handleOpenTaskById}
              onRefreshChats={props.onRefreshChats}
              onToast={props.onToast}
            />
          ) : currentRoute?.kind === 'terminal' ? (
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
          ) : currentRoute?.kind === 'project' ? (
            (() => {
              const projDev = devMap.get(currentRoute.project.deviceId)
              const { projChats, projSessions } = filterProjectScopedMobileData({
                project: currentRoute.project,
                projects: props.projects,
                device: projDev,
                chats: props.chatsByDevice[currentRoute.project.deviceId] ?? [],
                sessions: props.sessionsByDevice[currentRoute.project.deviceId] ?? [],
              })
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
                  onOpenChat={chat => pushRoute({ kind: 'chat', deviceId: currentRoute.project.deviceId, chat })}
                  onOpenMission={chat => pushRoute({ kind: 'chat', deviceId: currentRoute.project.deviceId, chat, initialFace: 'mission' })}
                  onQuoteTask={chat => handleQuoteTaskToBot(chat, projDev, currentRoute.project.deviceId)}
                  onOpenTerminal={sessionName => pushRoute({ kind: 'terminal', deviceId: currentRoute.project.deviceId, ...(sessionName !== undefined ? { sessionName } : {}) })}
                  onCreateShell={() => props.onCreateShell(currentRoute.project.deviceId, currentRoute.project.path)}
                />
              )
            })()
          ) : (
            <div className="m-shell-body" data-testid="mobile-shell-body">
              <MobileBotRail
                entries={sortedBotEntries}
                activeBotId={activeBotId}
                urgentBadgeCount={urgentSummary.badgeCount}
                hasSoftUrgent={urgentSummary.softCount > 0}
                onlineDeviceCount={onlineDeviceCount}
                totalDeviceCount={props.devices.length}
                onSelectBot={botId => activateBot(botId)}
                onOpenUrgentInbox={() => setUrgentInboxOpen(true)}
                onOpenNodesDrawer={() => setNodesDrawerOpen(true)}
                onOpenSettings={handleOpenSettings}
              />

              <main className="m-workspace-col">
                {activeBotId !== undefined ? (
                  <MobileBotWorkspace key={activeBotId} bot={activeBot}
                    botId={activeBotId}
                    switchDirection={botSwitchDirection}
                    allBots={bots}
                    botSummaries={botSummaries}
                    offlineBotIds={offlineBotIds}
                    devices={props.devices}
                    projects={props.projects}
                    chatsByDevice={props.chatsByDevice}
                    {...(props.initialMissionDataByChatId !== undefined ? { initialMissionDataByChatId: props.initialMissionDataByChatId } : {})}
                    {...(props.chatApprovalPreviews !== undefined ? { chatApprovalPreviews: props.chatApprovalPreviews } : {})}
                    {...(props.enabledEnginesByDevice !== undefined ? { enabledEnginesByDevice: props.enabledEnginesByDevice } : {})}
                    connection={props.connection}
                    connectionOpen={props.connectionPhase === 'open'}
                    canWrite={props.canWrite}
                    now={props.now}
                    fallbackConfirmations={confirmationsByAttentionId[`bot:${activeBotId}`] ?? []}
                    {...(activeIntent?.prefillPrompt !== undefined ? { initialPrefillPrompt: activeIntent.prefillPrompt } : {})}
                    {...(activeIntent?.initialReplyTo !== undefined ? { initialReplyTo: activeIntent.initialReplyTo } : {})}
                    {...(activeIntent?.replyNonce !== undefined ? { replyNonce: activeIntent.replyNonce } : {})}
                    {...(activeIntent?.focusReportSeq !== undefined ? { focusReportSeq: activeIntent.focusReportSeq } : {})}
                    {...(activeIntent?.focusConfirmationId !== undefined ? { focusConfirmationId: activeIntent.focusConfirmationId } : {})}
                    {...(activeIntent?.focusNonce !== undefined ? { focusNonce: activeIntent.focusNonce } : {})}
                    pendingForwardPrefill={pendingForward}
                    onConsumeForwardPrefill={consumePendingForward}
                    ideaRefreshNonce={ideaRefreshNonce}
                    paneBackHandlerRef={workspaceBackRef}
                    onSwitchBot={botId => activateBot(botId)}
                    onOpenChat={(deviceId, chat) => pushRoute({ kind: 'chat', deviceId, chat })}
                    onOpenMission={(deviceId, chat) =>
                      pushRoute({ kind: 'chat', deviceId, chat, initialFace: 'mission' })
                    }
                    onOpenTask={handleOpenTaskById}
                    onCreateChat={handleCreateChat}
                    onQuickApproveChat={handleQuickApproveChat}
                    onOpenQuickIdea={handleOpenQuickIdea}
                    onRefreshChats={props.onRefreshChats}
                    onToast={props.onToast}
                  />
                ) : (
                  <div className="m-empty-workspace" data-testid="mobile-empty-workspace">
                    <header className="m-appbar m-appbar-compact">
                      <div className="m-appbar-meta">
                        <strong className="m-appbar-bot-name">Starhive</strong>
                        <small className="m-appbar-bot-sub">
                          {props.connectionPhase === 'open' ? '暂无可用助手' : '正在同步助手列表…'}
                        </small>
                      </div>
                    </header>
                    <div className="m-scroll">
                      <div className="muted small" style={{ textAlign: 'center', marginTop: 48 }}>
                        当前工作区暂无可用场景助手，可点击左下角「🖥️」查看节点与项目。
                      </div>
                    </div>
                  </div>
                )}
              </main>
            </div>
          )}

          <MobileNodesDrawer
            open={nodesDrawerOpen}
            devices={props.devices}
            projects={props.projects}
            sessionsByDevice={props.sessionsByDevice}
            connectionPhase={props.connectionPhase}
            {...(props.onRefreshDevices !== undefined ? { onRefreshDevices: props.onRefreshDevices } : {})}
            onClose={() => setNodesDrawerOpen(false)}
            onOpenTerminal={deviceId => pushRoute({ kind: 'terminal', deviceId })}
            onCreateShell={deviceId => props.onCreateShell(deviceId, defaultCwdFor(deviceId))}
            onOpenProject={project => pushRoute({ kind: 'project', project })}
          />

          <MobileUrgentInboxSheet
            open={urgentInboxOpen}
            devices={props.devices}
            chatsByDevice={props.chatsByDevice}
            {...(props.unifiedAttention !== undefined
              ? { attentionItems: props.unifiedAttention }
              : {})}
            {...(props.chatApprovalPreviews !== undefined
              ? { chatApprovalPreviews: props.chatApprovalPreviews }
              : {})}
            confirmationsByAttentionId={confirmationsByAttentionId}
            canWrite={props.canWrite}
            canApproveJoin={workspacePerms.canApproveJoin}
            now={props.now}
            onClose={() => setUrgentInboxOpen(false)}
            onOpenChat={(deviceId, chat) => pushRoute({ kind: 'chat', deviceId, chat })}
            onQuoteTask={(device, chat) => handleQuoteTaskToBot(chat, device, device.deviceId)}
            onOpenBot={handleOpenBot}
            onOpenHost={handleOpenHost}
            onConfirmHostRecommended={handleConfirmHostRecommended}
            {...(workspacePerms.canApproveJoin ? { onApproveJoinRequest: handleApproveJoinRequest } : {})}
            {...(workspacePerms.canRejectJoin ? { onRejectJoinRequest: handleRejectJoinRequest } : {})}
            onQuickApproveChat={handleQuickApproveChat}
          />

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
