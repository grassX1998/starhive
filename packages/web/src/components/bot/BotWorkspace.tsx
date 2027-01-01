import {
  DEFAULT_ENGINE,
  isHiddenSystemWorkspacePath,
  type BotDefinition, type ChatEngine, type ChatSummary,
  type DeviceSummary, type EngineName, type HostAgentAutoArchivedTask, type HostAgentReplyContext, type HostAgentScope,
  type HostAgentTaskDigest, type Project, type ScenarioFlow, type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
import { useVisibilityRefresh } from '../../hooks/useVisibilityRefresh'
import { PreviewOverlayScopeProvider, Splitter } from '../../layout'
import { botDraftKey } from '../../state/persistence'
import { WORKSPACE_LIMITS, keyForProject } from '../../state/workspaceState'
import type { PendingBotForward } from '../chat/BotForwardContext'
import { batchArchiveMerged, type BatchArchiveProgress } from '../hostAgent/batchArchiveMerged'
import { formatHostCompressToast } from '../hostAgent/hostAgentQuickSend'
import { useHostAgentFilePreview } from '../hostAgent/HostAgentFilePreviewModal'
import { HostAgentView } from '../hostAgent/HostAgentView'
import { resolveLatestTaskReportSeq } from '../hostAgent/useHostAgentReply'
import { useHostAgentSession } from '../hostAgent/useHostAgentSession'
import { createBotConnectionAdapter } from './botConnectionAdapter'
import type { BotInspectedTaskRef } from './BotSubtaskModal'
import { BotWorkspaceModals } from './BotWorkspaceModals'
import { BotWorkspaceHeader } from './BotWorkspaceHeader'
import {
  BotWorkspaceRightPane,
  filterBotDispatchedSubtasks,
} from './BotWorkspaceRightPane'
import type { BotDisplayTabId } from './display/BotDisplayShell'
import { buildNewCustomPagePrompt } from './display/useBotDisplayPages'
import {
  readOnboardingDismissed,
  writeOnboardingDismissed,
} from './OnboardingCards'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

export interface BotWorkspaceProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  api?: ApiClient
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  isWorkspaceRoot?: boolean
  focusReportSeq?: number
  focusConfirmationId?: string
  focusChatId?: string
  focusNonce?: number
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenUpdates: () => void
  onOpenSettings?: () => void
  onOpenFolder?: (deviceId: string) => void
  onActivateProject?: (projectKey: string) => void
  onAddDevice?: () => void
  onCreateBot?: () => void
  onEditBot?: (bot: BotDefinition) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  onTasksArchived?: (entries: readonly ArchivedChatEntry[]) => void
  onOpenProjectChat?: (projectKey: string, chatId: string, fromBot: { botId: string; botName: string }) => void
  onOpenProject?: (projectPath: string, deviceId: string, fromBot: { botId: string; botName: string }) => void
  pendingForwardPrefill?: PendingBotForward | null
  onConsumeForwardPrefill?: (seq: number) => void
  onToast: (message: string) => void
}

/** Scenario Bot / Starhive Bot 三栏联动工作区。 */
export function BotWorkspace(props: BotWorkspaceProps): ReactNode {
  const { bot, devices, projects, connection, connectionOpen, onToast } = props
  const hostDevice = useMemo(() => devices.find(d => d.deviceId === bot.hostDeviceId), [devices, bot.hostDeviceId])
  const hostOffline = hostDevice === undefined || hostDevice.status !== 'online'
  const ready = connection !== null && connectionOpen && !hostOffline

  const [activeDisplayTab, setActiveDisplayTab] = useState<BotDisplayTabId>('overview')
  const [chatWidth, setChatWidth] = useState<number>(440)
  const [chatCollapsed, setChatCollapsed] = useState<boolean>(false)
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 960 : false))
  const [mobilePane, setMobilePane] = useState<'chat' | 'panel'>('chat')
  const [focusedDecisionKey, setFocusedDecisionKey] = useState<{ key: string; seq: number } | null>(null)
  const [externalReply, setExternalReply] = useState<{ replyTo: HostAgentReplyContext; seq: number } | null>(null)
  const [externalJumpSeq, setExternalJumpSeq] = useState<{ seq: number; nonce: number } | null>(null)
  const [externalPrefill, setExternalPrefill] = useState<{ text: string; seq: number } | null>(null)
  const seqRef = useRef(0)
  const handledFocusNonceRef = useRef(0)

  useEffect(() => {
    setActiveDisplayTab('overview')
  }, [bot.id])

  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const [inspectedTaskRef, setInspectedTaskRef] = useState<BotInspectedTaskRef | null>(null)
  const [previewOverlayHost, setPreviewOverlayHost] = useState<HTMLDivElement | null>(null)

  const preview = useHostAgentFilePreview({
    resetKey: bot.id,
    resolveBaseDir: projectPath => projectPath ?? hostDevice?.home,
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = (): void => {
      setNarrow(window.innerWidth < 960)
    }
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  const reloadFlows = useCallback(async () => {
    if (connection === null || !ready) return
    if (connection.bot?.listFlows !== undefined) {
      try {
        const res = await connection.bot.listFlows(bot.id)
        setFlows(res.flows); setFlowRuns(res.recentRuns)
      } catch { /* ignore */ }
    }
  }, [bot.id, connection, ready])

  useEffect(() => {
    void reloadFlows()
  }, [reloadFlows])

  useEffect(() => {
    if (connection === null || !ready) return
    let flowReloadTimer: ReturnType<typeof setTimeout> | null = null
    const scheduleReloadFlows = (): void => {
      if (flowReloadTimer !== null) clearTimeout(flowReloadTimer)
      flowReloadTimer = setTimeout(() => { flowReloadTimer = null; void reloadFlows() }, 250)
    }
    const unsub = connection.subscribe(ev => {
      if (ev.type === 'state' && ev.state === 'open') { void reloadFlows(); return }
      if (ev.type === 'bot-event' && ev.botId === bot.id && ev.event.type === 'flows_changed') {
        setFlows(ev.event.flows)
        scheduleReloadFlows()
      }
    })
    return () => { if (flowReloadTimer !== null) clearTimeout(flowReloadTimer); unsub() }
  }, [bot.id, connection, ready, reloadFlows])

  const adaptedConn = useMemo(
    () => createBotConnectionAdapter(connection, bot.id, bot.hostDeviceId),
    [connection, bot.id, bot.hostDeviceId],
  )

  const session = useHostAgentSession({
    enabled: ready,
    connection: adaptedConn,
    deviceId: bot.hostDeviceId,
    scope: BOT_DEVICE_SCOPE,
    botId: bot.id,
    onToast,
  })
  useVisibilityRefresh(ready, () => { void reloadFlows(); void session.reloadAll() })

  const subtasks = useMemo(
    () => filterBotDispatchedSubtasks(session.board, bot, props.allBots),
    [session.board, bot, props.allBots],
  )

  const scopedProjects = projects
  const scopedDeviceCount = devices.length

  const findProjectKey = useCallback(
    (projectPath: string, targetDeviceId?: string): string | undefined => {
      const norm = projectPath.replace(/[\\/]+$/, '')
      const effectiveDeviceId = targetDeviceId ?? bot.hostDeviceId
      const found = projects.find(
        p => p.deviceId === effectiveDeviceId && p.path.replace(/[\\/]+$/, '') === norm,
      )
      return found !== undefined ? keyForProject(found) : undefined
    },
    [projects, bot.hostDeviceId],
  )

  const handleInspectTask = useCallback(
    (chatId: string, projectPath?: string, targetDeviceId?: string): void => {
      setInspectedTaskRef({
        chatId,
        ...(projectPath !== undefined && projectPath.trim() !== '' ? { projectPath } : {}),
        ...(targetDeviceId !== undefined ? { deviceId: targetDeviceId } : {}),
      })
    },
    [],
  )

  const handleEnterTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string) => {
      const digest =
        subtasks.tasks.find(t => t.chatId === chatId) ??
        session.board?.activeTasks.find(t => t.chatId === chatId)
      const resolvedDeviceId = targetDeviceId ?? digest?.deviceId ?? bot.hostDeviceId
      const resolvedPath = projectPath.trim() !== '' ? projectPath : (digest?.projectPath ?? '')
      const fromBot = { botId: bot.id, botName: bot.name }
      if (resolvedPath !== '' && isHiddenSystemWorkspacePath(resolvedPath)) {
        if (props.onOpenProjectChat !== undefined) props.onOpenProjectChat(keyForProject({ deviceId: resolvedDeviceId, path: resolvedPath }), chatId, fromBot)
        else handleInspectTask(chatId, resolvedPath, resolvedDeviceId)
        return
      }
      const key = resolvedPath !== '' ? findProjectKey(resolvedPath, resolvedDeviceId) : undefined
      const liveChat = props.chatsByDevice?.[resolvedDeviceId]?.find(c => c.chatId === chatId)
      const isMission =
        digest?.taskKind === 'orchestrator' ||
        digest?.missionProgress !== undefined ||
        liveChat?.taskKind === 'orchestrator' ||
        liveChat?.missionProgress !== undefined
      if (key !== undefined && props.onOpenProjectChat !== undefined) {
        props.onOpenProjectChat(key, chatId, fromBot)
      } else if (isMission) {
        handleInspectTask(chatId, resolvedPath || undefined, resolvedDeviceId)
      } else if (resolvedPath !== '' && props.onOpenProject !== undefined) {
        props.onOpenProject(resolvedPath, resolvedDeviceId, fromBot)
      } else if (resolvedDeviceId !== bot.hostDeviceId) {
        handleInspectTask(chatId, resolvedPath || undefined, resolvedDeviceId)
      } else {
        onToast(`未找到对应的托管项目：${resolvedPath || chatId}`)
      }
    },
    [bot.hostDeviceId, bot.id, bot.name, findProjectKey, handleInspectTask, onToast, props, session.board?.activeTasks, subtasks.tasks],
  )
  const handleArchiveTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string): void => {
      const effectiveDeviceId = targetDeviceId ?? bot.hostDeviceId
      if (isHiddenSystemWorkspacePath(projectPath)) {
        if (connection === null) { onToast('当前未连接到节点，无法归档任务'); return }
        void session.runAction(async () => {
          const res = await connection.archiveTask(effectiveDeviceId, chatId, false)
          if (res.archived === false) onToast(res.blocked?.reason ?? '归档被门禁拦截')
          else {
            const entries: ArchivedChatEntry[] = [
              {
                nodeId: effectiveDeviceId,
                projectKey: keyForProject({ deviceId: effectiveDeviceId, path: projectPath }),
                chatId,
              },
            ]
            if (res.archivedOwnerPlanChatId !== undefined && res.archivedOwnerPlanChatId !== chatId) {
              const ownerPlan = props.chatsByDevice?.[effectiveDeviceId]?.find(
                c => c.chatId === res.archivedOwnerPlanChatId,
              )
              entries.push({
                nodeId: effectiveDeviceId,
                projectKey: keyForProject({
                  deviceId: effectiveDeviceId,
                  path: ownerPlan?.projectPath ?? ownerPlan?.cwd ?? projectPath,
                }),
                chatId: res.archivedOwnerPlanChatId,
              })
            }
            props.onTasksArchived?.(entries)
            onToast('已安全归档任务（保留工作区目录）')
          }
        })
        return
      }
      const key = findProjectKey(projectPath, effectiveDeviceId)
      const chat = props.chatsByDevice?.[effectiveDeviceId]?.find(c => c.chatId === chatId)
      if (key !== undefined && chat !== undefined && props.onArchiveProjectChat !== undefined) {
        props.onArchiveProjectChat(key, chat)
      } else {
        onToast('未找到可归档的任务上下文，请进入项目工作区操作')
      }
    },
    [bot.hostDeviceId, connection, findProjectKey, onToast, props, session],
  )

  const handleArchiveMergedTasks = useCallback(
    async (
      targets: readonly HostAgentTaskDigest[],
      onProgress?: (progress: BatchArchiveProgress) => void,
    ): Promise<void> => {
      if (connection === null || targets.length === 0) return
      await session.runAction(async () => {
        const result = await batchArchiveMerged({
          connection,
          defaultDeviceId: bot.hostDeviceId,
          tasks: targets,
          ...(onProgress !== undefined ? { onProgress } : {}),
        })
        if (result.archived.length > 0) {
          props.onTasksArchived?.(result.archived)
        }
        await session.reloadAll()
        if (result.toastMessage !== '') {
          onToast(result.toastMessage)
        }
      })
    },
    [bot.hostDeviceId, connection, onToast, props, session],
  )

  const handleBatchPauseDelivery = useCallback(
    async (targets: readonly { chatId: string; deviceId?: string }[]): Promise<void> => {
      if (!connection?.scm || targets.length === 0) return
      const results = await Promise.allSettled(
        targets.map(task =>
          connection.scm!.taskDeliveryUpdate(task.deviceId ?? bot.hostDeviceId, {
            chatId: task.chatId,
            action: 'pause',
            reason: '总控面板批量暂停托管',
          }),
        ),
      )
      const okCount = results.filter(r => r.status === 'fulfilled').length
      await session.reloadAll()
      onToast(
        okCount === targets.length
          ? `已批量暂停 ${okCount} 个任务的自动托管`
          : `已暂停 ${okCount}/${targets.length} 个任务的自动托管`,
      )
    },
    [bot.hostDeviceId, connection, onToast, session],
  )

  const triggerFocusDecision = useCallback(
    (key: string) => {
      seqRef.current += 1
      setFocusedDecisionKey({ key, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  const triggerLocateReport = useCallback(
    (seq: number) => {
      seqRef.current += 1
      setExternalJumpSeq({ seq, nonce: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  const triggerQuickReply = useCallback(
    (replyTo: HostAgentReplyContext) => {
      seqRef.current += 1
      setExternalReply({ replyTo, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  const triggerPrefill = useCallback(
    (text: string) => {
      seqRef.current += 1
      setExternalPrefill({ text, seq: seqRef.current })
      setChatCollapsed(false)
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  useEffect(() => {
    const pending = props.pendingForwardPrefill
    if (pending === undefined || pending === null || pending.botId !== bot.id) return
    triggerPrefill(pending.text)
    props.onConsumeForwardPrefill?.(pending.seq)
  }, [bot.id, props.onConsumeForwardPrefill, props.pendingForwardPrefill, triggerPrefill])
  useEffect(() => {
    const nonce = props.focusNonce
    if (nonce === undefined || nonce === handledFocusNonceRef.current) return
    setChatCollapsed(false)
    if (narrow) setMobilePane('chat')
    let targetSeq = props.focusReportSeq
    if (targetSeq === undefined && props.focusConfirmationId !== undefined) {
      const matched = session.board?.pendingTaskConfirmations?.find(c => c.id === props.focusConfirmationId)
      if (matched !== undefined) targetSeq = matched.reportSeq ?? resolveLatestTaskReportSeq(session.entries, matched.taskRef.chatId)
    }
    if (targetSeq === undefined && props.focusChatId !== undefined) targetSeq = resolveLatestTaskReportSeq(session.entries, props.focusChatId)
    if (props.focusReportSeq === undefined && props.focusConfirmationId === undefined && props.focusChatId === undefined) { handledFocusNonceRef.current = nonce; return }
    if (session.loading || targetSeq === undefined || session.entries.length === 0) return
    handledFocusNonceRef.current = nonce
    triggerLocateReport(targetSeq)
  }, [narrow, props.focusChatId, props.focusConfirmationId, props.focusNonce, props.focusReportSeq, session.board?.pendingTaskConfirmations, session.entries, session.loading, triggerLocateReport])
  const handleRequestNewPage = useCallback(() => {
    triggerPrefill(buildNewCustomPagePrompt(bot.name))
  }, [bot.name, triggerPrefill])
  const handleRequestMemoryInspect = useCallback(() => {
    triggerPrefill('请帮我查看当前分层记忆与最近 Dreaming 巩固状态。')
  }, [triggerPrefill])

  const handleCompressNow = useCallback(async () => {
    if (adaptedConn === null || !ready) return
    await session.runAction(async isStillCurrent => {
      const res = await adaptedConn.hostAgent.compress(bot.hostDeviceId, BOT_DEVICE_SCOPE)
      if (isStillCurrent()) {
        session.setSummary(prev =>
          prev !== null ? { ...prev, compression: res.compression } : prev,
        )
        onToast(formatHostCompressToast(res))
      }
    })
  }, [adaptedConn, bot.hostDeviceId, onToast, ready, session])

  const [reopeningArchivedChatId, setReopeningArchivedChatId] = useState<string | null>(null)
  const handleReopenArchivedTask = useCallback(
    async (item: HostAgentAutoArchivedTask): Promise<void> => {
      if (connection === null || !ready || reopeningArchivedChatId !== null) return
      setReopeningArchivedChatId(item.chatId)
      try {
        await session.runAction(async () => {
          const res = await connection.reopenTask(item.deviceId ?? bot.hostDeviceId, {
            chatId: item.chatId,
            recyclePolicy: 'manual',
          })
          await session.reloadAll()
          onToast(
            res.alreadyActive
              ? `任务「${item.title}」已处于活跃态`
              : `已恢复任务「${item.title}」，可继续对话`,
          )
        })
      } finally {
        setReopeningArchivedChatId(null)
      }
    },
    [bot.hostDeviceId, connection, onToast, ready, reopeningArchivedChatId, session],
  )

  const runFlowAction = useCallback(
    (fn: () => Promise<unknown>, toast?: string): Promise<boolean> =>
      connection === null || !ready
        ? Promise.resolve(false)
        : session.runAction(async () => { await fn(); await reloadFlows() }, toast),
    [connection, ready, reloadFlows, session],
  )
  const handleUpsertFlow = useCallback(
    (flow: ScenarioFlowUpsertInput) =>
      connection?.bot?.upsertFlow ? runFlowAction(() => connection.bot.upsertFlow(bot.id, flow), '已保存自动化规则') : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )
  const handleToggleFlow = useCallback(
    (flowId: string, enabled: boolean) =>
      connection?.bot?.toggleFlow ? runFlowAction(() => connection.bot.toggleFlow(bot.id, flowId, enabled)) : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )
  const handleDeleteFlow = useCallback((flowId: string) => (connection?.bot?.deleteFlow ? runFlowAction(() => connection.bot.deleteFlow(bot.id, flowId), '已删除自动化规则') : Promise.resolve(false)), [bot.id, connection, runFlowAction])
  const handleRunFlowNow = useCallback((flowId: string): Promise<boolean> => {
    if (connection?.bot?.runFlowNow === undefined || !ready) return Promise.resolve(false)
    return session.runAction(async () => {
      const res = await connection.bot!.runFlowNow(bot.id, flowId)
      await reloadFlows()
      onToast(res.accepted === false || res.run.status === 'skipped' ? (res.run.preflightReason ?? '自动化规则正在运行中，已跳过本次触发') : '已在后台启动自动化规则，完成后将自动汇报')
    })
  }, [bot.id, connection, onToast, ready, reloadFlows, session])

  const handleOnboardingDismissChange = useCallback((next: boolean) => { writeOnboardingDismissed(next); setOnboardingDismissed(next) }, [])
  const handleSelectDefaultEngine = useCallback(async (nextEngine: EngineName | null): Promise<void> => {
    if (connection === null) { onToast('当前未连接到节点，无法更新默认引擎'); return }
    try {
      await connection.bot.setDefaultEngine(bot.id, nextEngine)
      onToast(nextEngine === null ? `已恢复跟随全局默认引擎 (${DEFAULT_ENGINE})` : `已将默认执行引擎切换为 ${nextEngine}`)
    } catch (err) { onToast(err instanceof Error ? err.message : '更新默认引擎失败') }
  }, [bot.id, connection, onToast])
  const hostLabel = hostDevice?.hostname ?? bot.hostDeviceId
  const chatVisible = (!narrow && !chatCollapsed) || (narrow && mobilePane === 'chat')
  const decisionDeckVisible = chatVisible && !hostOffline && !session.unsupported && (session.board?.pendingDecisions.length ?? subtasks.decisions.length) > 0

  return (
    <PreviewOverlayScopeProvider container={previewOverlayHost}>
      <section
        className={`proj-ws${narrow ? ' narrow' : ''}`}
        data-testid="bot-workspace"
        data-bot-id={bot.id}
        style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
      >
      <BotWorkspaceHeader
        bot={bot}
        hostLabel={hostLabel}
        hostOffline={hostOffline}
        totalDeviceCount={devices.length}
        scopedDeviceCount={scopedDeviceCount}
        scopedProjectCount={scopedProjects.length}
        sidebarVisible={props.sidebarVisible}
        canWrite={props.canWrite}
        onboardingDismissed={onboardingDismissed}
        narrow={narrow}
        mobilePane={mobilePane}
        onShowSidebar={props.onShowSidebar}
        onReopenOnboarding={() => handleOnboardingDismissChange(false)}
        {...(props.onEditBot !== undefined ? { onEditBot: props.onEditBot } : {})}
        onMobilePaneChange={setMobilePane}
      />

      <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
        {(!narrow && !chatCollapsed) || (narrow && mobilePane === 'chat') ? (
          <div
            data-testid="bot-chat-pane"
            style={{
              width: narrow ? '100%' : chatWidth,
              minWidth: narrow ? 0 : WORKSPACE_LIMITS.chatWidth.min,
              maxWidth: narrow ? '100%' : '56%',
              flexShrink: 0,
              display: 'flex',
              flexDirection: 'column',
              minHeight: 0,
              overflow: 'hidden',
              borderRight: narrow ? 'none' : '1px solid var(--line)',
            }}
          >
            <HostAgentView
              variant="column"
              deviceId={bot.hostDeviceId}
              device={hostDevice}
              scope={BOT_DEVICE_SCOPE}
              title={bot.name}
              connection={adaptedConn}
              connectionOpen={ready}
              session={session}
              focusedDecisionKey={focusedDecisionKey}
              externalReply={externalReply}
              externalJumpSeq={externalJumpSeq}
              externalPrefill={externalPrefill}
              draftKeyOverride={botDraftKey(bot.id)}
              sidebarVisible={props.sidebarVisible}
              onShowSidebar={props.onShowSidebar}
              onOpenUpdates={props.onOpenUpdates}
              onOpenFile={(path, line) => preview.openFile(path, line)}
              onOpenTask={handleInspectTask}
              onOpenProject={(projectPath, nodeId) =>
                props.onOpenProject?.(projectPath, nodeId ?? bot.hostDeviceId, { botId: bot.id, botName: bot.name })
              }
              showCronMenu
              flowsCount={flows.length}
              enabledFlowsCount={flows.filter(f => f.enabled).length}
              defaultEnginePicker={{ botId: bot.id, ...(bot.defaultEngine !== undefined ? { defaultEngine: bot.defaultEngine } : {}), hostDeviceId: bot.hostDeviceId, devices, canWrite: props.canWrite, disabled: connection === null || !connectionOpen, onSelectEngine: handleSelectDefaultEngine }}
              onOpenGovernance={() => {
                setActiveDisplayTab('overview')
                if (narrow) setMobilePane('panel')
              }}
              onToast={onToast}
            />
          </div>
        ) : null}

        {!narrow && !chatCollapsed ? (
          <Splitter orientation="vertical" value={chatWidth} min={WORKSPACE_LIMITS.chatWidth.min} max={WORKSPACE_LIMITS.chatWidth.max} onChange={setChatWidth} label="调整 Bot 对话列宽度" />
        ) : null}

        {!narrow || mobilePane === 'panel' ? (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
            <BotWorkspaceRightPane
              bot={bot} allBots={props.allBots} devices={devices} projects={projects}
              hostOffline={hostOffline} connection={connection} connectionOpen={connectionOpen}
              onPrefillChat={triggerPrefill} memorySummary={session.memoryDraft}
              chatCollapsed={chatCollapsed} onToggleChatCollapsed={() => setChatCollapsed(v => !v)}
              sidebarVisible={props.sidebarVisible} onShowSidebar={props.onShowSidebar} narrow={narrow}
              activeTabId={activeDisplayTab} onSelectTab={setActiveDisplayTab}
              onRequestNewPage={handleRequestNewPage} onRequestMemoryInspect={handleRequestMemoryInspect}
              subtasks={subtasks} deemphasizeAlerts={decisionDeckVisible}
              {...(session.board?.recentAutoArchived !== undefined ? { recentAutoArchived: session.board.recentAutoArchived } : {})}
              {...(session.summary?.compression !== undefined ? { compression: session.summary.compression } : {})}
              triggers={session.triggers} triggerRecentRuns={session.triggerRecentRuns} triggerTaskMeta={session.triggerTaskMeta}
              onCancelTrigger={session.cancelTrigger} onCancelTriggersBatch={session.cancelTriggersBatch}
              onToast={onToast} flows={flows} flowRuns={flowRuns}
              onCompressNow={handleCompressNow} onFocusDecision={triggerFocusDecision}
              onLocateReport={triggerLocateReport} onQuickReplyTask={triggerQuickReply}
              onInspectTask={chatId => handleInspectTask(chatId)}
              onInspectArchivedTask={item =>
                setInspectedTaskRef({
                  chatId: item.chatId,
                  projectPath: item.projectPath,
                  ...(item.deviceId !== undefined ? { deviceId: item.deviceId } : {}),
                  title: item.title,
                  readOnly: true,
                })
              }
              {...(connection !== null ? { onReopenArchivedTask: handleReopenArchivedTask } : {})}
              reopeningArchivedChatId={reopeningArchivedChatId}
              onEnterTask={handleEnterTask}
              {...(props.onArchiveProjectChat !== undefined ? { onArchiveTask: handleArchiveTask } : {})}
              {...(connection !== null ? { onArchiveMergedTasks: handleArchiveMergedTasks } : {})}
              {...(connection?.scm !== undefined ? { onBatchPauseDelivery: handleBatchPauseDelivery } : {})}
              {...(props.onEditBot !== undefined ? { onEditBot: () => props.onEditBot?.(bot) } : {})}
              {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
              {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
              onboarding={{
                ...(props.api !== undefined ? { api: props.api } : {}),
                ...(props.isWorkspaceRoot !== undefined ? { isRoot: props.isWorkspaceRoot } : {}),
                ...(props.enabledEnginesByDevice !== undefined
                  ? { enabledEnginesByDevice: props.enabledEnginesByDevice }
                  : {}),
                ...(props.onOpenFolder !== undefined ? { onOpenFolder: props.onOpenFolder } : {}),
                ...(props.onActivateProject !== undefined
                  ? { onActivateProject: props.onActivateProject }
                  : {}),
                ...(props.onAddDevice !== undefined ? { onAddDevice: props.onAddDevice } : {}),
                onDismissChange: handleOnboardingDismissChange,
              }}
              canWrite={props.canWrite}
              onUpsertFlow={handleUpsertFlow}
              onToggleFlow={handleToggleFlow}
              onDeleteFlow={handleDeleteFlow}
              onRunFlowNow={handleRunFlowNow}
              onboardingDismissed={onboardingDismissed}
              onReopenOnboarding={() => handleOnboardingDismissChange(false)}
              onReloadBoard={session.reloadAll}
              busyAction={session.busyAction}
              previewOverlayHostRef={setPreviewOverlayHost}
            />
          </div>
        ) : null}
      </div>

      <BotWorkspaceModals
        connection={connection}
        connectionOpen={connectionOpen}
        canWrite={props.canWrite}
        hostDeviceId={bot.hostDeviceId}
        {...(hostDevice?.home !== undefined ? { hostDeviceHome: hostDevice.home } : {})}
        hostOffline={hostOffline}
        devices={devices}
        subtaskList={subtasks.tasks}
        board={session.board}
        {...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {})}
        inspectedTaskRef={inspectedTaskRef}
        filePreview={preview}
        onReloadBoard={session.reloadAll}
        onFocusDecision={triggerFocusDecision}
        onLocateReport={triggerLocateReport}
        onQuickReplyTask={triggerQuickReply}
        onEnterTask={handleEnterTask}
        {...(props.onArchiveProjectChat !== undefined ? { onArchiveTask: handleArchiveTask } : {})}
        onReopenedTask={chatId =>
          setInspectedTaskRef(cur => (cur !== null && cur.chatId === chatId ? { ...cur, readOnly: false } : cur))
        }
        onCloseTask={() => setInspectedTaskRef(null)}
        onToast={onToast}
      />
      </section>
    </PreviewOverlayScopeProvider>
  )
}
