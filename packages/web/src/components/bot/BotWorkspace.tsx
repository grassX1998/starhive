import {
  isTargetInBotScope,
  type BotDefinition,
  type BotTagsRecord,
  type CronJobUpsertInput,
  type DeviceSummary,
  type HostAgentScope,
  type Project,
  type ScenarioFlow,
  type ScenarioFlowRunRecord,
  type ScenarioFlowUpsertInput,
  type SessionReviewSuggestion,
} from '@starhive/protocol'
import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'

import type { ApiClient } from '../../api/client'
import type { UiConnection } from '../../conn/UiConnection'
import { Icon } from '../../icons'
import { keyForProject } from '../../state/workspaceState'
import { Button } from '../../ui'
import { HostAgentView } from '../hostAgent/HostAgentView'
import { useHostAgentSession } from '../hostAgent/useHostAgentSession'
import { createBotConnectionAdapter } from './botConnectionAdapter'
import { BotRightDrawer, type BotDrawerTab } from './BotRightDrawer'
import { StarhiveOnboardingCards } from './OnboardingCards'

const BOT_DEVICE_SCOPE: HostAgentScope = { kind: 'device' }

export interface BotWorkspaceProps {
  bot: BotDefinition
  allBots: readonly BotDefinition[]
  tags: BotTagsRecord
  devices: readonly DeviceSummary[]
  projects: readonly Project[]
  api?: ApiClient
  connection: UiConnection | null
  connectionOpen: boolean
  canWrite: boolean
  sidebarVisible: boolean
  onShowSidebar: () => void
  onOpenUpdates: () => void
  onEditBot?: (bot: BotDefinition) => void
  onOpenProjectChat?: (projectKey: string, chatId: string, fromBot: { botId: string; botName: string }) => void
  onOpenProject?: (projectPath: string, deviceId: string, fromBot: { botId: string; botName: string }) => void
  onToast: (message: string) => void
}

/**
 * Scenario Bot / Starhive Bot 主工作区：
 * - 顶部场景栏展示 Bot 头像/名称、宿主设备在线状态、领地摘要、编辑/迁移宿主入口与右侧抽屉切换；
 * - 主对话区完整复用 `HostAgentView`（`UnifiedChatSurface` + `DelegationToolCard` + `DecisionDeck` + `ActivityStrip`）；
 * - 右侧按需抽屉提供 `任务` / `Flow` / `领地与记忆` 3 个 Tab，并支持一键下钻至 `ProjectWorkspace`。
 */
export function BotWorkspace(props: BotWorkspaceProps): ReactNode {
  const { bot, devices, projects, connection, connectionOpen, onToast } = props
  const hostDevice = useMemo(
    () => devices.find(d => d.deviceId === bot.hostDeviceId),
    [devices, bot.hostDeviceId],
  )
  const hostOffline = hostDevice === undefined || hostDevice.status !== 'online'
  const ready = connection !== null && connectionOpen && !hostOffline

  const [drawerOpen, setDrawerOpen] = useState(false)
  const [drawerTab, setDrawerTab] = useState<BotDrawerTab>('tasks')
  const [flows, setFlows] = useState<ScenarioFlow[]>([])
  const [flowRuns, setFlowRuns] = useState<ScenarioFlowRunRecord[]>([])

  const reloadFlows = useCallback(async () => {
    if (connection === null || !ready || connection.bot?.listFlows === undefined) return
    try {
      const res = await connection.bot.listFlows(bot.id)
      setFlows(res.flows)
      setFlowRuns(res.recentRuns)
    } catch {
      // 忽略旧节点或离线场景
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
      const taskDigest = session.board?.activeTasks.find(t => t.chatId === chatId)
      const resolvedDeviceId = targetDeviceId ?? taskDigest?.deviceId ?? bot.hostDeviceId
      const resolvedPath = projectPath.trim() !== '' ? projectPath : taskDigest?.projectPath ?? ''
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
    [bot.hostDeviceId, bot.id, bot.name, findProjectKey, onToast, props, session.board?.activeTasks],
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
        session.setSummary(prev => (prev !== null ? { ...prev, compression: res.compression } : prev))
      }
    }, '上下文压缩已完成')
  }, [adaptedConn, bot.hostDeviceId, ready, session])

  const handleUpsertCron = useCallback(
    async (job: CronJobUpsertInput): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async () => {
        await adaptedConn.hostAgent.upsertCron(bot.hostDeviceId, job)
        await session.reloadAll({ fetchMeta: true })
      }, '已保存定时流程')
    },
    [adaptedConn, bot.hostDeviceId, ready, session],
  )

  const handleToggleCron = useCallback(
    async (jobId: string, enabled: boolean): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async () => {
        await adaptedConn.hostAgent.toggleCron(bot.hostDeviceId, jobId, enabled)
        await session.reloadAll({ fetchMeta: true })
      })
    },
    [adaptedConn, bot.hostDeviceId, ready, session],
  )

  const handleDeleteCron = useCallback(
    async (jobId: string): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async () => {
        await adaptedConn.hostAgent.deleteCron(bot.hostDeviceId, jobId)
        await session.reloadAll({ fetchMeta: true })
      }, '已删除定时流程')
    },
    [adaptedConn, bot.hostDeviceId, ready, session],
  )

  const handleRunCronNow = useCallback(
    async (jobId: string): Promise<boolean> => {
      if (adaptedConn === null || !ready) return false
      return session.runAction(async () => {
        await adaptedConn.hostAgent.runCronNow(bot.hostDeviceId, jobId)
        await session.reloadAll({ fetchMeta: true })
      }, '已触发立即执行')
    },
    [adaptedConn, bot.hostDeviceId, ready, session],
  )

  const handleUpsertFlow = useCallback(
    async (flow: ScenarioFlowUpsertInput): Promise<boolean> => {
      if (connection === null || !ready || connection.bot?.upsertFlow === undefined) return false
      return session.runAction(async () => {
        await connection.bot.upsertFlow(bot.id, flow)
        await reloadFlows()
      }, '已保存 Scenario Flow')
    },
    [bot.id, connection, ready, reloadFlows, session],
  )

  const handleToggleFlow = useCallback(
    async (flowId: string, enabled: boolean): Promise<boolean> => {
      if (connection === null || !ready || connection.bot?.toggleFlow === undefined) return false
      return session.runAction(async () => {
        await connection.bot.toggleFlow(bot.id, flowId, enabled)
        await reloadFlows()
      })
    },
    [bot.id, connection, ready, reloadFlows, session],
  )

  const handleDeleteFlow = useCallback(
    async (flowId: string): Promise<boolean> => {
      if (connection === null || !ready || connection.bot?.deleteFlow === undefined) return false
      return session.runAction(async () => {
        await connection.bot.deleteFlow(bot.id, flowId)
        await reloadFlows()
      }, '已删除 Scenario Flow')
    },
    [bot.id, connection, ready, reloadFlows, session],
  )

  const handleRunFlowNow = useCallback(
    async (flowId: string): Promise<boolean> => {
      if (connection === null || !ready || connection.bot?.runFlowNow === undefined) return false
      return session.runAction(async () => {
        await connection.bot.runFlowNow(bot.id, flowId)
        await reloadFlows()
      }, '已触发 Flow 立即执行')
    },
    [bot.id, connection, ready, reloadFlows, session],
  )

  const handleReviewSessionNow = useCallback(async (): Promise<SessionReviewSuggestion[]> => {
    if (connection === null || !ready || connection.bot?.reviewSessionNow === undefined) return []
    const res = await connection.bot.reviewSessionNow(bot.id)
    if (res.suggestions.length === 0) {
      onToast('近期对话暂无新的可沉淀建议')
    }
    return res.suggestions
  }, [bot.id, connection, onToast, ready])

  const openDrawerTab = (tab: BotDrawerTab): void => {
    if (drawerOpen && drawerTab === tab) {
      setDrawerOpen(false)
    } else {
      setDrawerTab(tab)
      setDrawerOpen(true)
    }
  }

  const hostLabel = hostDevice?.hostname ?? bot.hostDeviceId
  const taskCount = session.board?.activeTasks.length ?? 0

  return (
    <section
      className="proj-ws"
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
          borderBottom: '1px solid var(--border-subtle, rgba(255,255,255,0.08))',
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
          {bot.kind === 'scenario' && props.onEditBot !== undefined ? (
            <Button
              disabled={!props.canWrite}
              onClick={() => props.onEditBot?.(bot)}
              data-testid="bot-header-edit-btn"
            >
              编辑领地
            </Button>
          ) : null}
          <Button
            onClick={() => openDrawerTab('tasks')}
            data-testid="bot-toggle-drawer-tasks"
          >
            任务 ({taskCount})
          </Button>
          <Button
            onClick={() => openDrawerTab('flow')}
            data-testid="bot-toggle-drawer-flow"
          >
            Flow ({flows.length + session.crons.length})
          </Button>
          <Button
            onClick={() => openDrawerTab('scope')}
            data-testid="bot-toggle-drawer-scope"
          >
            领地与记忆
          </Button>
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
            <Button
              disabled={!props.canWrite}
              onClick={() => props.onEditBot?.(bot)}
              data-testid="bot-offline-migrate-btn"
            >
              迁移宿主
            </Button>
          ) : null}
        </div>
      ) : null}

      <div style={{ display: 'flex', flex: 1, minHeight: 0, minWidth: 0, overflow: 'hidden' }}>
        <div style={{ flex: 1, minWidth: 0, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {bot.kind === 'starhive' && props.api !== undefined ? (
            <StarhiveOnboardingCards
              botsApi={props.api.bots}
              rootDeviceId={bot.hostDeviceId}
              devices={devices}
              projects={projects}
              canWrite={props.canWrite}
              onToast={onToast}
            />
          ) : null}
          <HostAgentView
            variant="page"
            deviceId={bot.hostDeviceId}
            device={hostDevice}
            scope={BOT_DEVICE_SCOPE}
            title={bot.name}
            connection={adaptedConn}
            connectionOpen={ready}
            session={session}
            sidebarVisible={props.sidebarVisible}
            onShowSidebar={props.onShowSidebar}
            onOpenUpdates={props.onOpenUpdates}
            onOpenTask={handleEnterTask}
            onOpenProject={(projectPath, nodeId) => {
              props.onOpenProject?.(projectPath, nodeId ?? bot.hostDeviceId, {
                botId: bot.id,
                botName: bot.name,
              })
            }}
            onOpenGovernance={target => {
              setDrawerTab(target === 'crons' ? 'flow' : 'scope')
              setDrawerOpen(true)
            }}
            onToast={onToast}
          />
        </div>

        {drawerOpen ? (
          <BotRightDrawer
            bot={bot}
            allBots={props.allBots}
            tags={props.tags}
            devices={devices}
            projects={projects}
            hostOffline={hostOffline}
            activeTab={drawerTab}
            onTabChange={setDrawerTab}
            onClose={() => setDrawerOpen(false)}
            board={session.board}
            crons={session.crons}
            recentRuns={session.recentRuns}
            flows={flows}
            flowRuns={flowRuns}
            memoryDraft={session.memoryDraft}
            onMemoryDraftChange={session.setMemoryDraft}
            onSaveMemory={handleSaveMemory}
            onCompressNow={handleCompressNow}
            onEnterTask={handleEnterTask}
            {...(props.onEditBot !== undefined ? { onEditBot: () => props.onEditBot?.(bot) } : {})}
            onUpsertCron={handleUpsertCron}
            onToggleCron={handleToggleCron}
            onDeleteCron={handleDeleteCron}
            onRunCronNow={handleRunCronNow}
            onUpsertFlow={handleUpsertFlow}
            onToggleFlow={handleToggleFlow}
            onDeleteFlow={handleDeleteFlow}
            onRunFlowNow={handleRunFlowNow}
            onReviewSessionNow={handleReviewSessionNow}
            busyAction={session.busyAction}
          />
        ) : null}
      </div>
    </section>
  )
}
