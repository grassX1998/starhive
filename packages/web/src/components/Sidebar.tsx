import type {
  BotDefinition,
  ChatSummary,
  DeviceSummary,
  HostAgentSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'

import { AGENT_UI, type ConnectionPhase } from '../copy'
import { isMac } from '../hooks/useHotkeys'
import { Icon } from '../icons'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../state/workspaceState'
import { Button, IconButton } from '../ui'
import { StarhiveBrandMark } from './CelestialIcons'
import {
  readChatSeenSeqRecord,
  seedChatSeenBaseline,
  writeChatSeenSeq,
} from './chat/chatCache'
import type { ProjectMark } from './ProjectStatusDot'
import {
  readBotSeenSeq,
  seedBotSeenBaseline,
  selectSidebarBotQueue,
  subscribeBotSeenSeq,
  writeBotSeenSeq,
} from './sidebar/botQueue'
import {
  isHostItemSelected,
  readHostSeenSeq,
  seedHostSeenBaseline,
  selectSidebarHostQueue,
  subscribeHostSeenSeq,
  writeHostSeenSeq,
} from './sidebar/hostAgentQueue'
import {
  SidebarAttentionInbox,
  type InboxChatApprovalPreview,
  type SidebarAttentionInboxProps,
} from './sidebar/SidebarAttentionInbox'
import { SidebarBotQueue } from './sidebar/SidebarBotQueue'
import { latestUpdateFor } from './sidebar/SidebarDeviceMarker'
import { SidebarHostQueue } from './sidebar/SidebarHostQueue'
import {
  readSidebarTab,
  selectSidebarTaskQueue,
  writeSidebarTab,
  type InboxHostAttentionItem,
  type InboxProposalItem,
  type SidebarTab,
  type TaskQueueScope,
  type UnifiedAttentionItem,
} from './sidebar/taskQueue'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const AGENT_SIDEBAR_LABEL = AGENT_UI.viewLabel

export interface OrphanWorkspace {
  key: string
  scene: WorkspaceState
}

export interface SidebarProps {
  devices: DeviceSummary[]
  groups: DeviceGroups[]
  expanded?: Record<string, boolean>
  newDeviceIds: string[]
  updates: UpdateRecord[]
  ackedUpdates: string[]
  availableVersionFor: (device: DeviceSummary) => string | undefined
  connection: ConnectionPhase
  now?: number
  canWrite: boolean
  active: ActiveSelection
  projectMarks?: Record<string, ProjectMark[]>
  projectChats?: Record<string, ChatSummary[]>
  deviceChats?: Record<string, ChatSummary[]>
  hostAgentsByDevice?: Record<string, HostAgentSummary[]>
  bots?: readonly BotDefinition[]
  botSummaries?: Readonly<Record<string, HostAgentSummary>>
  offlineBotIds?: ReadonlySet<string>
  loadedChatDevices?: ReadonlySet<string>
  workspaces?: Record<string, WorkspaceState>
  projectOrder?: string[]
  sessionOrder?: readonly string[]
  projectOpen?: Record<string, boolean>
  onProjectOpenChange?: (next: Record<string, boolean>) => void
  sidebarTab?: SidebarTab
  onSidebarTabChange?: (tab: SidebarTab) => void
  taskQueueScope?: TaskQueueScope
  onTaskQueueScopeChange?: (scope: TaskQueueScope) => void
  hints?: string[]
  orphans: OrphanWorkspace[]
  onToggleDevice?: (deviceId: string) => void
  onActivateBot?: (botId: string) => void
  onCreateBot?: () => void
  onEditBot?: (bot: BotDefinition) => void
  onActivateDevice?: (deviceId: string, focusProjectPath?: string) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onStartTaskDraft?: (key: string) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
  onActivateLoose?: (deviceId: string, session: SessionInfo) => void
  onOpenFolder: (deviceId: string) => void
  onAddProject?: (deviceId: string, path: string) => void
  onDismissSuggestion?: (deviceId: string, path: string) => void
  onProjectMenu?: (event: ReactMouseEvent, key: string) => void
  onDeviceInfo: (deviceId: string) => void
  onDeviceMenu: (event: ReactMouseEvent, deviceId: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onClearNew: (deviceId: string) => void
  onAddDevice: () => void
  onAgentConfig: () => void
  /** Agent 配置或引擎异常提示（非空时在侧栏底部 Agent 图标上浮异常徽标）。 */
  agentConfigAlert?: string
  onNetworkPolicy?: () => void
  /** 打开全局静默「复盘与进化」视图（无红点打扰）。 */
  onSessionReview?: () => void
  onSettings: () => void
  onPalette: () => void
  onUnsupported: (message: string) => void
  unifiedAttention?: readonly UnifiedAttentionItem[]
  canManageWorkspace?: boolean
  inboxBusyIds?: ReadonlySet<string>
  chatApprovalPreviews?: Readonly<Record<string, InboxChatApprovalPreview>>
  onCreateTask?: () => void
  onOpenWorkspaceSettings?: () => void
  onApproveProposal?: (item: InboxProposalItem) => void
  onRejectProposal?: (item: InboxProposalItem) => void
  onQuickApproveChat?: SidebarAttentionInboxProps['onQuickApproveChat']
  onApproveJoinRequest?: (requestId: string, role: 'trusted' | 'untrusted', hostname: string) => void
  onRejectJoinRequest?: (requestId: string, hostname: string) => void
}

export function Sidebar(props: SidebarProps): ReactNode {
  const [localSidebarTab, setLocalSidebarTab] = useState<SidebarTab>(() => readSidebarTab())
  const [hostSeenVersion, setHostSeenVersion] = useState(0)
  const [botSeenVersion, setBotSeenVersion] = useState(0)
  const splitRef = useRef<HTMLDivElement | null>(null)
  const sidebarTab = props.sidebarTab ?? localSidebarTab

  useEffect(() => subscribeHostSeenSeq(() => setHostSeenVersion(version => version + 1)), [])
  useEffect(() => subscribeBotSeenSeq(() => setBotSeenVersion(version => version + 1)), [])

  const activeChatKey = useMemo(() => {
    if (props.active?.type !== 'project') return null
    const chatId = props.workspaces?.[props.active.key]?.activeChatId ?? null
    return chatId === null ? null : `${props.active.key}\u0000${chatId}`
  }, [props.active, props.workspaces])

  useEffect(() => {
    if (props.projectChats === undefined) return
    for (const [pKey, chats] of Object.entries(props.projectChats)) {
      for (const chat of chats) {
        if (chat.archived === true) continue
        const key = `${pKey}\u0000${chat.chatId}`
        if (key === activeChatKey) {
          if (chat.lastSeq > 0) writeChatSeenSeq(chat.chatId, chat.lastSeq)
          continue
        }
        if (readChatSeenSeqRecord(chat.chatId) === null) {
          seedChatSeenBaseline(chat.chatId, chat.lastSeq)
        }
      }
    }
  }, [activeChatKey, props.projectChats])

  const setSidebarTab = (next: SidebarTab): void => {
    writeSidebarTab(next)
    if (props.onSidebarTabChange !== undefined) props.onSidebarTabChange(next)
    else setLocalSidebarTab(next)
  }

  // 合并 groups 与 devices，确保即使部分测试仅传 devices 而未传对应 groups 也不会丢失设备
  const effectiveGroups = useMemo<DeviceGroups[]>(() => {
    const byId = new Map(props.groups.map(group => [group.device.deviceId, group]))
    return props.devices.map(
      device =>
        byId.get(device.deviceId) ?? {
          device,
          groups: [],
          loose: [],
          suggestions: [],
        },
    )
  }, [props.devices, props.groups])

  const hostQueue = useMemo(
    () =>
      selectSidebarHostQueue({
        groups: effectiveGroups,
        ...(props.hostAgentsByDevice === undefined
          ? {}
          : { hostAgentsByDevice: props.hostAgentsByDevice }),
        active: props.active,
        ...(props.workspaces === undefined ? {} : { workspaces: props.workspaces }),
      }),
    [hostSeenVersion, props.active, effectiveGroups, props.hostAgentsByDevice, props.workspaces],
  )

  useEffect(() => {
    for (const item of hostQueue.items) {
      if (!item.hasSummary) continue
      if (isHostItemSelected(item, props.active, props.workspaces)) {
        if (item.summary.lastSeq > 0) writeHostSeenSeq(item.seenKey, item.summary.lastSeq)
        continue
      }
      if (readHostSeenSeq(item.seenKey) === null) {
        seedHostSeenBaseline(item.seenKey, item.summary.lastSeq)
      }
    }
  }, [hostQueue.items, props.active, props.workspaces])

  const botQueue = useMemo(
    () =>
      selectSidebarBotQueue({
        bots: props.bots ?? [],
        devices: props.devices,
        ...(props.botSummaries !== undefined ? { summaries: props.botSummaries } : {}),
        ...(props.offlineBotIds !== undefined ? { offlineBotIds: props.offlineBotIds } : {}),
        active: props.active,
      }),
    [botSeenVersion, props.active, props.bots, props.botSummaries, props.devices, props.offlineBotIds],
  )

  useEffect(() => {
    for (const item of botQueue.items) {
      if (item.lastSeq <= 0) continue
      if (props.active?.type === 'bot' && props.active.botId === item.bot.id) {
        writeBotSeenSeq(item.bot.id, item.lastSeq)
        continue
      }
      if (readBotSeenSeq(item.bot.id) === null) {
        seedBotSeenBaseline(item.bot.id, item.lastSeq)
      }
    }
  }, [botQueue.items, props.active])

  const effectiveAttention = useMemo<readonly UnifiedAttentionItem[]>(() => {
    if (props.unifiedAttention !== undefined) return props.unifiedAttention
    const pendingHostAttention: InboxHostAttentionItem[] = []
    for (const item of hostQueue.items) {
      if (item.offline) continue
      const decisions = item.summary.pendingDecisionsCount
      const unconfirmed = item.summary.unconfirmedTasksCount ?? 0
      if (decisions > 0 || unconfirmed > 0) {
        pendingHostAttention.push({
          id: `host:${item.key}`,
          sourceKind: 'host',
          targetId: item.deviceId,
          hostDeviceId: item.deviceId,
          label: item.name,
          pendingDecisionsCount: decisions,
          unconfirmedTasksCount: unconfirmed,
          updatedAtMs: Date.parse(item.summary.updatedAt) || 0,
          ...(item.projectKey !== undefined ? { projectKey: item.projectKey } : {}),
        })
      }
    }
    for (const item of botQueue.items) {
      if (item.hostOffline || item.summary === undefined) continue
      const decisions = item.summary.pendingDecisionsCount
      const unconfirmed = item.summary.unconfirmedTasksCount ?? 0
      if (decisions > 0 || unconfirmed > 0) {
        const scope = item.bot.scope
        pendingHostAttention.push({
          id: `bot:${item.bot.id}`,
          sourceKind: 'bot',
          targetId: item.bot.id,
          hostDeviceId: item.bot.hostDeviceId,
          label: item.bot.name,
          pendingDecisionsCount: decisions,
          unconfirmedTasksCount: unconfirmed,
          updatedAtMs: item.lastInteractionMs,
          ...(scope.mode === 'cluster'
            ? { clusterScope: true }
            : scope.mode === 'host'
              ? { scopeDeviceIds: [scope.hostDeviceId ?? item.bot.hostDeviceId] }
              : {
                  ...(scope.deviceIds !== undefined && scope.deviceIds.length > 0
                    ? { scopeDeviceIds: scope.deviceIds }
                    : {}),
                  ...(scope.projects !== undefined && scope.projects.length > 0
                    ? { scopeProjectKeys: scope.projects.map(p => `${p.deviceId}\u0000${p.projectPath}`) }
                    : {}),
                }),
        })
      }
    }
    return selectSidebarTaskQueue({
      groups: effectiveGroups,
      ...(props.projectChats === undefined ? {} : { projectChats: props.projectChats }),
      ...(props.deviceChats === undefined ? {} : { deviceChats: props.deviceChats }),
      ...(props.loadedChatDevices === undefined
        ? {}
        : { loadedChatDevices: props.loadedChatDevices }),
      pendingHostAttention,
      scope: props.taskQueueScope ?? 'tasks',
      activeChatKey,
    }).unifiedAttention
  }, [
    activeChatKey,
    botQueue.items,
    effectiveGroups,
    hostQueue.items,
    props.deviceChats,
    props.loadedChatDevices,
    props.projectChats,
    props.taskQueueScope,
    props.unifiedAttention,
  ])

  const availableFor = (device: DeviceSummary): string | undefined => {
    const update = latestUpdateFor(props.updates, device.deviceId)
    const availableVersion = props.availableVersionFor(device)
    if (
      update !== undefined &&
      (update.status === 'succeeded'
        ? update.to === availableVersion
        : update.status === 'pending' || update.status === 'running')
    ) {
      return undefined
    }
    return availableVersion
  }
  const updatableDevices =
    props.connection === 'open'
      ? props.devices.flatMap(device => {
          if (device.status !== 'online') return []
          const version = availableFor(device)
          return version === undefined ? [] : [{ deviceId: device.deviceId, version }]
        })
      : []

  const agentConfigAlert = useMemo(() => {
    if (props.agentConfigAlert !== undefined && props.agentConfigAlert.trim() !== '') {
      return props.agentConfigAlert
    }
    const onlineWithEngines = props.devices.filter(
      d => d.status === 'online' && d.engines !== undefined,
    )
    if (onlineWithEngines.length === 0) return undefined
    const hasFailed = onlineWithEngines.some(d =>
      Object.values(d.engines ?? {}).some(
        e => e?.status === 'failed' && e.activeVersion === undefined,
      ),
    )
    if (hasFailed) return '部分 Agent 引擎异常，点击前往 Agent 配置排查'
    const anyReady = onlineWithEngines.some(d =>
      Object.values(d.engines ?? {}).some(
        e => e?.status === 'ready' || (e?.status === 'failed' && e.activeVersion !== undefined),
      ),
    )
    if (!anyReady) return '暂无就绪的 Agent 引擎，点击前往 Agent 配置'
    return undefined
  }, [props.agentConfigAlert, props.devices])

  return (
    <aside className="side" aria-label="设备与会话">
      <div className="shead">
        <StarhiveBrandMark size="md" />
        <span className="brand">starhive</span>
      </div>
      <button type="button" className="search" onClick={props.onPalette} aria-label="搜索或运行命令">
        <Icon name="search" />
        <span>搜索或运行命令…</span>
        <kbd>{MOD}K</kbd>
      </button>
      <div className="side-split" ref={splitRef}>
        <div className="side-upper">
          <div
            className="side-tabs"
            role="tablist"
            aria-label="侧栏视图"
            onKeyDown={event => {
              if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
              event.preventDefault()
              const next: SidebarTab = sidebarTab === 'scenarios' ? 'hosts' : 'scenarios'
              setSidebarTab(next)
              event.currentTarget
                .querySelector<HTMLButtonElement>(`#sidebar-tab-${next}`)
                ?.focus()
            }}
          >
            <button
              type="button"
              role="tab"
              id="sidebar-tab-scenarios"
              aria-selected={sidebarTab === 'scenarios'}
              aria-controls="sidebar-panel-scenarios"
              tabIndex={sidebarTab === 'scenarios' ? 0 : -1}
              className={`side-tab${sidebarTab === 'scenarios' ? ' on' : ''}`}
              onClick={() => setSidebarTab('scenarios')}
            >
              <span>Scenario</span>
              {botQueue.actionCount > 0 ? (
                <span className="tq-badge warn" title={`${botQueue.actionCount} 个 Bot 待拍板`}>
                  {botQueue.actionCount}
                </span>
              ) : botQueue.unreadCount > 0 ? (
                <span className="tq-badge unread" title={`${botQueue.unreadCount} 个 Bot 有新回复`}>
                  {botQueue.unreadCount}
                </span>
              ) : botQueue.runningCount > 0 ? (
                <span className="tq-cnt" title={`${botQueue.runningCount} 个 Bot 运行中`}>
                  {botQueue.runningCount}
                </span>
              ) : null}
            </button>
            <button
              type="button"
              role="tab"
              id="sidebar-tab-hosts"
              aria-selected={sidebarTab === 'hosts'}
              aria-controls="sidebar-panel-hosts"
              tabIndex={sidebarTab === 'hosts' ? 0 : -1}
              className={`side-tab${sidebarTab === 'hosts' ? ' on' : ''}`}
              onClick={() => setSidebarTab('hosts')}
            >
              <span>Host</span>
              {hostQueue.actionCount > 0 ? (
                <span className="tq-badge warn" title={`${hostQueue.actionCount} 个 Host Agent 待拍板或审阅`}>
                  {hostQueue.actionCount}
                </span>
              ) : hostQueue.respondCount > 0 ? (
                <span className="tq-badge unread" title={`${hostQueue.respondCount} 个 Host Agent 有新回复或异常`}>
                  {hostQueue.respondCount}
                </span>
              ) : hostQueue.runningCount > 0 ? (
                <span className="tq-cnt" title={`${hostQueue.runningCount} 个 Host Agent 思考中`}>
                  {hostQueue.runningCount}
                </span>
              ) : null}
              {updatableDevices.length > 0 ? (
                <span
                  className="side-tab-dot"
                  title={`有 ${updatableDevices.length} 台设备可更新`}
                  aria-label={`${updatableDevices.length} 台设备可更新`}
                />
              ) : null}
            </button>
          </div>
          <div className="side-body">
            <div
              id="sidebar-panel-scenarios"
              role="tabpanel"
              aria-labelledby="sidebar-tab-scenarios"
              className="side-panel"
              hidden={sidebarTab !== 'scenarios'}
            >
              <SidebarBotQueue
                queue={botQueue}
                active={props.active}
                {...(props.now !== undefined ? { now: props.now } : {})}
                canWrite={props.canWrite}
                onActivateBot={botId => props.onActivateBot?.(botId)}
                {...(props.onCreateBot !== undefined ? { onCreateBot: props.onCreateBot } : {})}
                {...(props.onEditBot !== undefined ? { onEditBot: props.onEditBot } : {})}
              />
            </div>
            <div
              id="sidebar-panel-hosts"
              role="tabpanel"
              aria-labelledby="sidebar-tab-hosts"
              className="side-panel"
              hidden={sidebarTab !== 'hosts'}
            >
              <SidebarHostQueue
                queue={hostQueue}
                active={props.active}
                {...(props.workspaces === undefined ? {} : { workspaces: props.workspaces })}
                connection={props.connection}
                {...(props.now !== undefined ? { now: props.now } : {})}
                canWrite={props.canWrite}
                newDeviceIds={props.newDeviceIds}
                updates={props.updates}
                ackedUpdates={props.ackedUpdates}
                availableVersionFor={availableFor}
                updatableDevices={updatableDevices}
                orphans={props.orphans}
                {...(props.onActivateDevice === undefined
                  ? {}
                  : { onActivateDevice: props.onActivateDevice })}
                onActivateProject={props.onActivateProject}
                onClearNew={props.onClearNew}
                onOpenFolder={props.onOpenFolder}
                onDeviceInfo={props.onDeviceInfo}
                onDeviceMenu={props.onDeviceMenu}
                onDeviceUpdate={props.onDeviceUpdate}
                onAddDevice={props.onAddDevice}
                onUnsupported={props.onUnsupported}
              />
            </div>
          </div>
        </div>
        <SidebarAttentionInbox
          items={effectiveAttention}
          canWrite={props.canWrite}
          splitContainerRef={splitRef}
          {...(props.canManageWorkspace !== undefined
            ? { canManageWorkspace: props.canManageWorkspace }
            : {})}
          {...(props.inboxBusyIds !== undefined ? { busyIds: props.inboxBusyIds } : {})}
          {...(props.chatApprovalPreviews !== undefined
            ? { chatApprovalPreviews: props.chatApprovalPreviews }
            : {})}
          {...(props.onActivateProjectChat !== undefined
            ? { onActivateProjectChat: props.onActivateProjectChat }
            : {})}
          onActivateProject={props.onActivateProject}
          {...(props.onActivateDevice !== undefined
            ? { onActivateDevice: props.onActivateDevice }
            : {})}
          {...(props.onActivateBot !== undefined ? { onActivateBot: props.onActivateBot } : {})}
          {...(props.onOpenWorkspaceSettings !== undefined
            ? { onOpenWorkspaceSettings: props.onOpenWorkspaceSettings }
            : {})}
          {...(props.onApproveProposal !== undefined
            ? { onApproveProposal: props.onApproveProposal }
            : {})}
          {...(props.onRejectProposal !== undefined
            ? { onRejectProposal: props.onRejectProposal }
            : {})}
          {...(props.onQuickApproveChat !== undefined
            ? { onQuickApproveChat: props.onQuickApproveChat }
            : {})}
          {...(props.onApproveJoinRequest !== undefined
            ? { onApproveJoinRequest: props.onApproveJoinRequest }
            : {})}
          {...(props.onRejectJoinRequest !== undefined
            ? { onRejectJoinRequest: props.onRejectJoinRequest }
            : {})}
        />
      </div>
      <div className="sfoot">
        <Button onClick={props.onAddDevice} disabled={!props.canWrite} data-testid="sidebar-add-device-btn">
          <Icon name="plus" />
          添加设备
        </Button>
        <IconButton
          label={AGENT_SIDEBAR_LABEL}
          title={
            agentConfigAlert !== undefined
              ? `${AGENT_SIDEBAR_LABEL} · ${agentConfigAlert}`
              : AGENT_SIDEBAR_LABEL
          }
          active={props.active?.type === 'agent-config'}
          style={{ position: 'relative', width: 30, height: 30 }}
          aria-current={props.active?.type === 'agent-config' ? 'page' : undefined}
          onClick={props.onAgentConfig}
        >
          <Icon name="agent" />
          {agentConfigAlert !== undefined ? (
            <span
              className="sfoot-alert-dot"
              data-testid="sidebar-agent-config-alert"
              aria-hidden="true"
            />
          ) : null}
        </IconButton>
        {props.onSessionReview !== undefined ? (
          <IconButton
            label="复盘与进化"
            title="复盘与进化（静默沉淀，无红点打扰）"
            active={props.active?.type === 'session-review'}
            style={{ width: 30, height: 30 }}
            aria-current={props.active?.type === 'session-review' ? 'page' : undefined}
            data-testid="sidebar-session-review-btn"
            onClick={props.onSessionReview}
          >
            <Icon name="flask" />
          </IconButton>
        ) : null}
        {props.onNetworkPolicy !== undefined ? (
          <IconButton
            label="网络策略"
            active={props.active?.type === 'network-policy'}
            style={{ width: 30, height: 30 }}
            aria-current={props.active?.type === 'network-policy' ? 'page' : undefined}
            onClick={props.onNetworkPolicy}
          >
            <Icon name="shield" />
          </IconButton>
        ) : null}
        <IconButton
          label="设置"
          title={`设置（${MOD},）`}
          style={{ width: 30, height: 30 }}
          onClick={props.onSettings}
        >
          <Icon name="gear" />
        </IconButton>
      </div>
    </aside>
  )
}
