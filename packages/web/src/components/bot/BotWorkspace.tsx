import {
  isTargetInBotScope, type BotDefinition, type BotTagsRecord, type ChatEngine, type ChatSummary,
  type CronJobUpsertInput, type DeviceSummary, type HostAgentReplyContext, type HostAgentScope,
  type Project, type ScenarioFlow, type ScenarioFlowRunRecord, type ScenarioFlowUpsertInput,
  type SessionReviewSuggestion,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { Splitter } from '../../layout'
import { WORKSPACE_LIMITS, keyForProject } from '../../state/workspaceState'
import { Button } from '../../ui'
import { useHostAgentFilePreview } from '../hostAgent/HostAgentFilePreviewModal'
import { HostAgentView } from '../hostAgent/HostAgentView'
import { useHostAgentSession } from '../hostAgent/useHostAgentSession'
import { createBotConnectionAdapter } from './botConnectionAdapter'
import { BotWorkspaceModals, type BotInspectedTaskRef } from './BotSubtaskModal'
import {
  BotWorkspaceRightPane,
  filterBotDispatchedSubtasks,
  type BotRightCanvasTab,
  type BotSideTab,
} from './BotWorkspaceRightPane'
import {
  StarhiveOnboardingCards,
  readOnboardingDismissed,
  writeOnboardingDismissed,
} from './OnboardingCards'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

export interface BotWorkspaceProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  tags: BotTagsRecord
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  chatsByDevice?: Readonly<Record<string, readonly ChatSummary[]>>
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  api?: ApiClient
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenUpdates: () => void
  onOpenSettings?: () => void
  onOpenFolder?: (deviceId: string) => void
  onCreateBot?: () => void
  onEditBot?: (bot: BotDefinition) => void
  onArchiveProjectChat?: (projectKey: string, chat: ChatSummary) => void
  onOpenProjectChat?: (projectKey: string, chatId: string, fromBot: { botId: string; botName: string }) => void
  onOpenProject?: (projectPath: string, deviceId: string, fromBot: { botId: string; botName: string }) => void
  onToast: (message: string) => void
}

/** Scenario Bot / Starhive Bot 三栏联动工作区。 */
export function BotWorkspace(props: BotWorkspaceProps): ReactNode {
  const { bot, devices, projects, connection, connectionOpen, onToast } = props
  const hostDevice = useMemo(() => devices.find(d => d.deviceId === bot.hostDeviceId), [devices, bot.hostDeviceId])
  const hostOffline = hostDevice === undefined || hostDevice.status !== 'online'
  const ready = connection !== null && connectionOpen && !hostOffline

  const [sideTab, setSideTab] = useState<BotSideTab>('tasks')
  const [canvasTab, setCanvasTab] = useState<BotRightCanvasTab>(null)
  const [chatWidth, setChatWidth] = useState<number>(440)
  const [treeWidth, setTreeWidth] = useState<number>(280)
  const [treeCollapsed, setTreeCollapsed] = useState(() =>
    typeof window !== 'undefined' ? window.innerWidth < 1440 : false,
  )
  const treeUserToggledRef = useRef(false)
  const [narrow, setNarrow] = useState(() => (typeof window !== 'undefined' ? window.innerWidth < 960 : false))
  const [mobilePane, setMobilePane] = useState<'chat' | 'panel'>('chat')
  const [focusedDecisionKey, setFocusedDecisionKey] = useState<{ key: string; seq: number } | null>(null)
  const [externalReply, setExternalReply] = useState<{ replyTo: HostAgentReplyContext; seq: number } | null>(null)
  const [externalJumpSeq, setExternalJumpSeq] = useState<{ seq: number; nonce: number } | null>(null)
  const seqRef = useRef(0)

  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])
  const [reviewSuggestions, setReviewSuggestions] = useState<SessionReviewSuggestion[]>([])
  const [onboardingDismissed, setOnboardingDismissed] = useState<boolean>(() => readOnboardingDismissed())
  const [inspectedTaskRef, setInspectedTaskRef] = useState<BotInspectedTaskRef | null>(null)
  const [inspectedProposalId, setInspectedProposalId] = useState<string | null>(null)
  useEffect(() => { setInspectedProposalId(null); setReviewSuggestions([]) }, [bot.id])

  const preview = useHostAgentFilePreview({
    resetKey: bot.id,
    resolveBaseDir: projectPath => projectPath ?? hostDevice?.home,
  })

  useEffect(() => {
    if (typeof window === 'undefined') return
    const onResize = (): void => {
      setNarrow(window.innerWidth < 960)
      if (!treeUserToggledRef.current) setTreeCollapsed(window.innerWidth < 1440)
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
    if (connection.bot?.listReviewSuggestions !== undefined) {
      try {
        const rev = await connection.bot.listReviewSuggestions(bot.id)
        setReviewSuggestions(rev.suggestions)
      } catch { /* ignore */ }
    }
  }, [bot.id, connection, ready])

  useEffect(() => {
    void reloadFlows()
  }, [reloadFlows])

  const adaptedConn = useMemo(
    () => createBotConnectionAdapter(connection, bot.id, bot.hostDeviceId),
    [connection, bot.id, bot.hostDeviceId],
  )

  const session = useHostAgentSession({
    enabled: ready,
    connection: adaptedConn,
    deviceId: bot.hostDeviceId,
    scope: BOT_DEVICE_SCOPE,
    onToast,
  })

  const subtasks = useMemo(
    () => filterBotDispatchedSubtasks(session.board, bot.id),
    [session.board, bot.id],
  )

  const scopedProjects = useMemo(
    () =>
      projects.filter(p =>
        isTargetInBotScope(bot, { deviceId: p.deviceId, projectPath: p.path }, props.tags),
      ),
    [bot, projects, props.tags],
  )
  const scopedDeviceCount = useMemo(() => {
    if (bot.scope.mode === 'cluster') return devices.length
    const ids = new Set<string>(bot.scope.deviceIds ?? [])
    for (const p of scopedProjects) ids.add(p.deviceId)
    return ids.size
  }, [bot.scope, devices.length, scopedProjects])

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

  const handleEnterTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string) => {
      const digest =
        subtasks.tasks.find(t => t.chatId === chatId) ??
        session.board?.activeTasks.find(t => t.chatId === chatId)
      const resolvedDeviceId = targetDeviceId ?? digest?.deviceId ?? bot.hostDeviceId
      const resolvedPath = projectPath.trim() !== '' ? projectPath : (digest?.projectPath ?? '')
      const key = resolvedPath !== '' ? findProjectKey(resolvedPath, resolvedDeviceId) : undefined
      const fromBot = { botId: bot.id, botName: bot.name }
      if (key !== undefined && props.onOpenProjectChat !== undefined) {
        props.onOpenProjectChat(key, chatId, fromBot)
      } else if (resolvedPath !== '' && props.onOpenProject !== undefined) {
        props.onOpenProject(resolvedPath, resolvedDeviceId, fromBot)
      } else {
        onToast(`未找到对应的托管项目：${resolvedPath || chatId}`)
      }
    },
    [bot.hostDeviceId, bot.id, bot.name, findProjectKey, onToast, props, session.board?.activeTasks, subtasks.tasks],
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
  const handleArchiveTask = useCallback(
    (chatId: string, projectPath: string, targetDeviceId?: string): void => {
      const effectiveDeviceId = targetDeviceId ?? bot.hostDeviceId
      const key = findProjectKey(projectPath, effectiveDeviceId)
      const chat = props.chatsByDevice?.[effectiveDeviceId]?.find(c => c.chatId === chatId)
      if (key !== undefined && chat !== undefined && props.onArchiveProjectChat !== undefined) {
        props.onArchiveProjectChat(key, chat)
      } else {
        onToast('未找到可归档的任务上下文，请进入项目工作区操作')
      }
    },
    [bot.hostDeviceId, findProjectKey, onToast, props],
  )

  const triggerFocusDecision = useCallback(
    (key: string) => {
      seqRef.current += 1
      setFocusedDecisionKey({ key, seq: seqRef.current })
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  const triggerLocateReport = useCallback(
    (seq: number) => {
      seqRef.current += 1
      setExternalJumpSeq({ seq, nonce: seqRef.current })
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )
  const triggerQuickReply = useCallback(
    (replyTo: HostAgentReplyContext) => {
      seqRef.current += 1
      setExternalReply({ replyTo, seq: seqRef.current })
      if (narrow) setMobilePane('chat')
    },
    [narrow],
  )

  const handleSaveMemory = useCallback(
    async (content: string): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async isStillCurrent => {
        const res = await adaptedConn.hostAgent.configure(bot.hostDeviceId, {
          scope: BOT_DEVICE_SCOPE,
          memory: content,
        })
        if (isStillCurrent()) {
          session.setSummary(res.summary)
          session.setMemoryDraft(content)
        }
      }, '已保存场景记忆')
    },
    [adaptedConn, bot.hostDeviceId, ready, session],
  )

  const handleCompressNow = useCallback(async () => {
    if (adaptedConn === null || !ready) return
    await session.runAction(async isStillCurrent => {
      const res = await adaptedConn.hostAgent.compress(bot.hostDeviceId, BOT_DEVICE_SCOPE)
      if (isStillCurrent()) {
        session.setSummary(prev =>
          prev !== null ? { ...prev, compression: res.compression } : prev,
        )
      }
    }, '上下文压缩已完成')
  }, [adaptedConn, bot.hostDeviceId, ready, session])

  const runCronAction = useCallback(
    (fn: () => Promise<void>, toast?: string): Promise<boolean> => {
      if (adaptedConn === null || !ready) return Promise.resolve(false)
      return session.runAction(async () => { await fn(); await session.reloadAll({ fetchMeta: true }) }, toast)
    },
    [adaptedConn, ready, session],
  )
  const handleUpsertCron = useCallback(
    (job: CronJobUpsertInput) => runCronAction(() => adaptedConn!.hostAgent.upsertCron(bot.hostDeviceId, job).then(() => {}), '已保存定时流程'),
    [adaptedConn, bot.hostDeviceId, runCronAction],
  )
  const handleToggleCron = useCallback(
    (jobId: string, enabled: boolean) => runCronAction(() => adaptedConn!.hostAgent.toggleCron(bot.hostDeviceId, jobId, enabled).then(() => {})),
    [adaptedConn, bot.hostDeviceId, runCronAction],
  )
  const handleDeleteCron = useCallback(
    (jobId: string) => runCronAction(() => adaptedConn!.hostAgent.deleteCron(bot.hostDeviceId, jobId).then(() => {}), '已删除定时流程'),
    [adaptedConn, bot.hostDeviceId, runCronAction],
  )

  const handleRunCronNow = useCallback(
    async (jobId: string): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async () => {
        const res = await adaptedConn.hostAgent.runCronNow(bot.hostDeviceId, jobId)
        await session.reloadAll({ fetchMeta: true })
        onToast(`定时任务执行完成：${res.run.status}`)
      })
    },
    [adaptedConn, bot.hostDeviceId, onToast, ready, session],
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
      connection?.bot?.upsertFlow ? runFlowAction(() => connection.bot.upsertFlow(bot.id, flow), '已保存 Scenario Flow') : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )
  const handleToggleFlow = useCallback(
    (flowId: string, enabled: boolean) =>
      connection?.bot?.toggleFlow ? runFlowAction(() => connection.bot.toggleFlow(bot.id, flowId, enabled)) : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )
  const handleDeleteFlow = useCallback(
    (flowId: string) =>
      connection?.bot?.deleteFlow ? runFlowAction(() => connection.bot.deleteFlow(bot.id, flowId), '已删除 Scenario Flow') : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )
  const handleRunFlowNow = useCallback(
    (flowId: string) =>
      connection?.bot?.runFlowNow ? runFlowAction(() => connection.bot.runFlowNow(bot.id, flowId), '已触发 Flow 立即执行') : Promise.resolve(false),
    [bot.id, connection, runFlowAction],
  )

  const handleReviewSessionNow = useCallback(async (): Promise<SessionReviewSuggestion[]> => {
    if (connection === null || !ready || connection.bot?.reviewSessionNow === undefined) return []
    const res = await connection.bot.reviewSessionNow(bot.id)
    setReviewSuggestions(res.suggestions)
    if ((res.newCount ?? res.suggestions.length) === 0) onToast('近期对话暂无新的可沉淀建议')
    return res.suggestions
  }, [bot.id, connection, onToast, ready])

  const handleResolveReviewSuggestion = useCallback(
    async (fingerprint: string, decision: 'apply' | 'dismiss'): Promise<boolean> => {
      if (connection === null || !ready || connection.bot?.resolveReviewSuggestion === undefined) return false
      return session.runAction(async () => {
        const res = await connection.bot.resolveReviewSuggestion(bot.id, fingerprint, decision)
        setReviewSuggestions(res.suggestions)
        if (res.memory !== undefined) session.setMemoryDraft(res.memory)
        if (res.flow !== undefined) await reloadFlows()
      }, decision === 'apply' ? '已采纳复盘建议' : '已忽略该建议')
    },
    [bot.id, connection, ready, reloadFlows, session],
  )

  const handleOnboardingDismissChange = useCallback((next: boolean) => {
    writeOnboardingDismissed(next); setOnboardingDismissed(next)
  }, [])

  const hostLabel = hostDevice?.hostname ?? bot.hostDeviceId

  return (
    <section
      className={`proj-ws${narrow ? ' narrow' : ''}`}
      data-testid="bot-workspace"
      data-bot-id={bot.id}
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      <header
        data-testid="bot-workspace-header"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 12,
          padding: '8px 14px',
          borderBottom: '1px solid var(--line)',
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0 }}>
          {!props.sidebarVisible ? (
            <button
              type="button"
              className="ibtn"
              aria-label="展开侧栏"
              onClick={props.onShowSidebar}
            >
              <Icon name="expand" />
            </button>
          ) : null}
          <span style={{ fontSize: 18, lineHeight: 1 }} aria-hidden="true">
            {bot.avatar || (bot.kind === 'starhive' ? '✦' : '🧭')}
          </span>
          <div style={{ minWidth: 0 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <strong style={{ fontSize: 14 }}>{bot.name}</strong>
              <span
                className={`hq-pill ${hostOffline ? 'err' : 'neutral'}`}
                data-testid="bot-host-badge"
              >
                宿主: {hostLabel} · {hostOffline ? '离线' : '在线'}
              </span>
              <span className="hq-pill neutral">
                {bot.scope.mode === 'cluster'
                  ? `全集群 · ${devices.length} 台设备`
                  : `${scopedDeviceCount} 台设备 / ${scopedProjects.length} 项目`}
              </span>
            </div>
            {bot.description ? (
              <div
                style={{
                  fontSize: 11,
                  opacity: 0.72,
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                  whiteSpace: 'nowrap',
                }}
              >
                {bot.description}
              </div>
            ) : null}
          </div>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexShrink: 0 }}>
          {bot.kind === 'starhive' && onboardingDismissed ? (
            <Button onClick={() => handleOnboardingDismissChange(false)} data-testid="onboarding-reopen-btn">
              新手引导
            </Button>
          ) : null}
          {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
            <Button
              disabled={!props.canWrite}
              onClick={() => props.onEditBot?.(bot)}
              data-testid="bot-header-edit-btn"
            >
              编辑领地
            </Button>
          ) : null}
        </div>
      </header>

      {hostOffline ? (
        <div
          data-testid="bot-host-offline-banner"
          style={{
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 12,
            padding: '8px 14px',
            background: 'rgba(245, 158, 11, 0.12)',
            borderBottom: '1px solid rgba(245, 158, 11, 0.25)',
            fontSize: 12,
          }}
        >
          <span>
            宿主设备 <strong>{hostLabel}</strong> 当前离线，无法发起新对话或任务。你可以等待设备恢复，或将该 Bot 迁移至其他在线宿主继续运行。
          </span>
          {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
            <Button disabled={!props.canWrite} onClick={() => props.onEditBot?.(bot)} data-testid="bot-offline-migrate-btn">
              迁移宿主
            </Button>
          ) : null}
        </div>
      ) : null}

      {narrow ? (
        <div className="seg" role="tablist" aria-label="Scenario Bot 工作区视图">
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'chat'}
            className={mobilePane === 'chat' ? 'on' : ''}
            onClick={() => setMobilePane('chat')}
          >
            对话与待确认
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={mobilePane === 'panel'}
            className={mobilePane === 'panel' ? 'on' : ''}
            onClick={() => setMobilePane('panel')}
          >
            子任务与配置
          </button>
        </div>
      ) : null}

      <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
        {!narrow || mobilePane === 'chat' ? (
          <div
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
            {bot.kind === 'starhive' && props.api !== undefined ? (
              <StarhiveOnboardingCards
                api={props.api}
                botsApi={props.api.bots}
                rootDeviceId={bot.hostDeviceId}
                devices={devices}
                projects={projects}
                {...(props.enabledEnginesByDevice !== undefined ? { enabledEnginesByDevice: props.enabledEnginesByDevice } : {})}
                dismissed={onboardingDismissed}
                onDismissChange={handleOnboardingDismissChange}
                canWrite={props.canWrite}
                onToast={onToast}
                {...(props.onOpenFolder !== undefined ? { onOpenFolder: props.onOpenFolder } : {})}
                {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
                {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
              />
            ) : null}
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
              sidebarVisible={props.sidebarVisible}
              onShowSidebar={props.onShowSidebar}
              onOpenUpdates={props.onOpenUpdates}
              onOpenFile={(path, line) => preview.openFile(path, line)}
              onOpenTask={handleInspectTask}
              onInspectProposal={setInspectedProposalId}
              onOpenProject={(projectPath, nodeId) => {
                props.onOpenProject?.(projectPath, nodeId ?? bot.hostDeviceId, {
                  botId: bot.id,
                  botName: bot.name,
                })
              }}
              showCronMenu
              onOpenGovernance={target => {
                setSideTab(target === 'crons' ? 'flow' : 'scope')
                if (target === 'crons') setCanvasTab('crons')
                treeUserToggledRef.current = true
                setTreeCollapsed(false)
                if (narrow) setMobilePane('panel')
              }}
              onToast={onToast}
            />
          </div>
        ) : null}

        {!narrow ? (
          <Splitter
            orientation="vertical"
            value={chatWidth}
            min={WORKSPACE_LIMITS.chatWidth.min}
            max={WORKSPACE_LIMITS.chatWidth.max}
            onChange={setChatWidth}
            label="调整 Bot 对话列宽度"
          />
        ) : null}

        {!narrow || mobilePane === 'panel' ? (
          <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex' }}>
            <BotWorkspaceRightPane
              bot={bot}
              allBots={props.allBots}
              tags={props.tags}
              devices={devices}
              projects={projects}
              hostOffline={hostOffline}
              sideTab={sideTab}
              treeCollapsed={treeCollapsed}
              treeWidth={treeWidth}
              onSideTabChange={setSideTab}
              onTreeWidth={setTreeWidth}
              onToggleTree={() => {
                treeUserToggledRef.current = true
                setTreeCollapsed(v => !v)
              }}
              onShowTree={() => {
                treeUserToggledRef.current = true
                setTreeCollapsed(false)
              }}
              subtasks={subtasks}
              proposals={session.proposals}
              crons={session.crons}
              recentRuns={session.recentRuns}
              canvasTab={canvasTab}
              onCanvasTabChange={setCanvasTab}
              onToast={onToast}
              flows={flows}
              flowRuns={flowRuns}
              memoryDraft={session.memoryDraft}
              onMemoryDraftChange={session.setMemoryDraft}
              onSaveMemory={handleSaveMemory}
              onCompressNow={handleCompressNow}
              onFocusDecision={triggerFocusDecision}
              onLocateReport={triggerLocateReport}
              onQuickReplyTask={triggerQuickReply}
              onInspectTask={chatId => handleInspectTask(chatId)}
              onInspectProposal={setInspectedProposalId}
              onEnterTask={handleEnterTask}
              {...(props.onArchiveProjectChat !== undefined
                ? { onArchiveTask: handleArchiveTask }
                : {})}
              {...(props.onEditBot !== undefined ? { onEditBot: () => props.onEditBot?.(bot) } : {})}
              {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
              {...(props.onOpenSettings !== undefined ? { onOpenSettings: props.onOpenSettings } : {})}
              canWrite={props.canWrite}
              onUpsertCron={handleUpsertCron}
              onToggleCron={handleToggleCron}
              onDeleteCron={handleDeleteCron}
              onRunCronNow={handleRunCronNow}
              onUpsertFlow={handleUpsertFlow}
              onToggleFlow={handleToggleFlow}
              onDeleteFlow={handleDeleteFlow}
              onRunFlowNow={handleRunFlowNow}
              onReviewSessionNow={handleReviewSessionNow}
              reviewSuggestions={reviewSuggestions}
              onResolveReviewSuggestion={handleResolveReviewSuggestion}
              onboardingDismissed={onboardingDismissed}
              onReopenOnboarding={() => handleOnboardingDismissChange(false)}
              busyAction={session.busyAction}
            />
          </div>
        ) : null}
      </div>

      <BotWorkspaceModals
        connection={connection}
        adaptedConnection={adaptedConn}
        connectionOpen={connectionOpen}
        canWrite={props.canWrite}
        hostDeviceId={bot.hostDeviceId}
        {...(hostDevice?.home !== undefined ? { hostDeviceHome: hostDevice.home } : {})}
        hostOffline={hostOffline}
        devices={devices}
        subtaskList={subtasks.tasks}
        board={session.board}
        proposals={session.proposals}
        busyAction={session.busyAction}
        runAction={session.runAction}
        {...(props.chatsByDevice !== undefined ? { chatsByDevice: props.chatsByDevice } : {})}
        inspectedTaskRef={inspectedTaskRef}
        inspectedProposalId={inspectedProposalId}
        filePreview={preview}
        onReloadBoard={session.reloadAll}
        onFocusDecision={triggerFocusDecision}
        onLocateReport={triggerLocateReport}
        onQuickReplyTask={triggerQuickReply}
        onEnterTask={handleEnterTask}
        {...(props.onArchiveProjectChat !== undefined ? { onArchiveTask: handleArchiveTask } : {})}
        onCloseTask={() => setInspectedTaskRef(null)}
        onCloseProposal={() => setInspectedProposalId(null)}
        onToast={onToast}
      />
    </section>
  )
}
