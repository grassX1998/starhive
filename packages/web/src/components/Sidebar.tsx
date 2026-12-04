import type {
  ChatSummary,
  DeviceSummary,
  HostAgentSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useEffect, useMemo, useState } from 'react'

import { AGENT_UI, PROJECT_UI, basename, type ConnectionPhase } from '../copy'
import { isMac } from '../hooks/useHotkeys'
import { Icon } from '../icons'
import { readProjectOpen, writeProjectOpen } from '../state/persistence'
import { parseProjectKey } from '../state/projects'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../state/workspaceState'
import { Button, IconButton } from '../ui'
import { StarhiveBrandMark } from './CelestialIcons'
import {
  readChatSeenSeqRecord,
  seedChatSeenBaseline,
  subscribeChatSeenSeq,
  writeChatSeenSeq,
} from './chat/chatCache'
import type { ProjectMark } from './ProjectStatusDot'
import {
  isHostItemSelected,
  readHostSeenSeq,
  seedHostSeenBaseline,
  selectSidebarHostQueue,
  subscribeHostSeenSeq,
  writeHostSeenSeq,
} from './sidebar/hostAgentQueue'
import { latestUpdateFor } from './sidebar/SidebarDeviceMarker'
import { SidebarDeviceNode } from './sidebar/SidebarDeviceNode'
import { SidebarHostQueue } from './sidebar/SidebarHostQueue'
import { SidebarTaskQueue } from './sidebar/SidebarTaskQueue'
import {
  readSidebarTab,
  readSidebarTaskScope,
  selectSidebarTaskQueue,
  writeSidebarTab,
  writeSidebarTaskScope,
  type SidebarTab,
  type TaskQueueScope,
} from './sidebar/taskQueue'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'
const AGENT_SIDEBAR_LABEL = AGENT_UI.viewLabel

export interface OrphanWorkspace {
  key: string
  scene: WorkspaceState
}

export interface SidebarProps {
  devices: DeviceSummary[]
  groups: DeviceGroups[]
  expanded: Record<string, boolean>
  newDeviceIds: string[]
  updates: UpdateRecord[]
  ackedUpdates: string[]
  availableVersionFor: (device: DeviceSummary) => string | undefined
  connection: ConnectionPhase
  now: number
  canWrite: boolean
  active: ActiveSelection
  projectMarks: Record<string, ProjectMark[]>
  projectChats?: Record<string, ChatSummary[]>
  deviceChats?: Record<string, ChatSummary[]>
  hostAgentsByDevice?: Record<string, HostAgentSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  workspaces?: Record<string, WorkspaceState>
  projectOrder: string[]
  sessionOrder?: readonly string[]
  projectOpen?: Record<string, boolean>
  onProjectOpenChange?: (next: Record<string, boolean>) => void
  sidebarTab?: SidebarTab
  onSidebarTabChange?: (tab: SidebarTab) => void
  taskQueueScope?: TaskQueueScope
  onTaskQueueScopeChange?: (scope: TaskQueueScope) => void
  hints: string[]
  orphans: OrphanWorkspace[]
  onToggleDevice: (deviceId: string) => void
  onActivateDevice?: (deviceId: string, focusProjectPath?: string) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onStartTaskDraft?: (key: string) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
  onActivateLoose: (deviceId: string, session: SessionInfo) => void
  onOpenFolder: (deviceId: string) => void
  onAddProject: (deviceId: string, path: string) => void
  onDismissSuggestion: (deviceId: string, path: string) => void
  onProjectMenu: (event: ReactMouseEvent, key: string) => void
  onDeviceInfo: (deviceId: string) => void
  onDeviceMenu: (event: ReactMouseEvent, deviceId: string) => void
  onDeviceUpdate: (deviceId: string, version: string) => void
  onClearNew: (deviceId: string) => void
  onAddDevice: () => void
  onAgentConfig: () => void
  onNetworkPolicy?: () => void
  onSettings: () => void
  onPalette: () => void
  onUnsupported: (message: string) => void
}

export function Sidebar(props: SidebarProps): ReactNode {
  const [looseOpen, setLooseOpen] = useState<Record<string, boolean>>({})
  const [localProjectOpen, setLocalProjectOpen] = useState<Record<string, boolean>>(() => {
    const saved = readProjectOpen()
    if (props.active?.type === 'project' && saved[props.active.key] === undefined) {
      saved[props.active.key] = true
    }
    return saved
  })
  const projectOpen = props.projectOpen ?? localProjectOpen
  const [localSidebarTab, setLocalSidebarTab] = useState<SidebarTab>(() => readSidebarTab())
  const [localTaskScope, setLocalTaskScope] = useState<TaskQueueScope>(() => readSidebarTaskScope())
  const [seenVersion, setSeenVersion] = useState(0)
  const [hostSeenVersion, setHostSeenVersion] = useState(0)
  const sidebarTab = props.sidebarTab ?? localSidebarTab
  const taskScope = props.taskQueueScope ?? localTaskScope

  useEffect(() => subscribeChatSeenSeq(() => setSeenVersion(version => version + 1)), [])
  useEffect(() => subscribeHostSeenSeq(() => setHostSeenVersion(version => version + 1)), [])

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
          // 首次发现该对话时写入当前 seq 基线：历史空闲任务不误报未读，运行中任务后续产出新 seq 转空闲时自动点亮未读。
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

  const setTaskScope = (next: TaskQueueScope): void => {
    writeSidebarTaskScope(next)
    if (props.onTaskQueueScopeChange !== undefined) props.onTaskQueueScopeChange(next)
    else setLocalTaskScope(next)
  }

  const hostQueue = useMemo(
    () =>
      selectSidebarHostQueue({
        groups: props.groups,
        ...(props.hostAgentsByDevice === undefined
          ? {}
          : { hostAgentsByDevice: props.hostAgentsByDevice }),
        active: props.active,
        ...(props.workspaces === undefined ? {} : { workspaces: props.workspaces }),
      }),
    [hostSeenVersion, props.active, props.groups, props.hostAgentsByDevice, props.workspaces],
  )

  useEffect(() => {
    for (const item of hostQueue.items) {
      if (isHostItemSelected(item, props.active, props.workspaces)) {
        if (item.summary.lastSeq > 0) writeHostSeenSeq(item.seenKey, item.summary.lastSeq)
        continue
      }
      if (readHostSeenSeq(item.seenKey) === null) {
        seedHostSeenBaseline(item.seenKey, item.summary.lastSeq)
      }
    }
  }, [hostQueue.items, props.active, props.workspaces])

  const taskQueue = useMemo(
    () =>
      selectSidebarTaskQueue({
        groups: props.groups,
        ...(props.projectChats === undefined ? {} : { projectChats: props.projectChats }),
        ...(props.deviceChats === undefined ? {} : { deviceChats: props.deviceChats }),
        ...(props.loadedChatDevices === undefined
          ? {}
          : { loadedChatDevices: props.loadedChatDevices }),
        scope: taskScope,
        activeChatKey,
      }),
    [
      activeChatKey,
      props.deviceChats,
      props.groups,
      props.loadedChatDevices,
      props.projectChats,
      seenVersion,
      taskScope,
    ],
  )

  const setProjectExpanded = (key: string, open: boolean): void => {
    if (projectOpen[key] === open) return
    const next = { ...projectOpen, [key]: open }
    writeProjectOpen(next)
    if (props.onProjectOpenChange !== undefined) props.onProjectOpenChange(next)
    else setLocalProjectOpen(next)
  }

  useEffect(() => {
    if (props.active?.type !== 'project') return
    const activeKey = props.active.key
    if (props.projectOpen !== undefined) {
      if (props.projectOpen[activeKey] !== undefined) return
      const next = { ...props.projectOpen, [activeKey]: true }
      writeProjectOpen(next)
      props.onProjectOpenChange?.(next)
      return
    }
    setLocalProjectOpen(current => {
      if (current[activeKey] !== undefined) return current
      const next = { ...current, [activeKey]: true }
      writeProjectOpen(next)
      return next
    })
  }, [props.active, props.projectOpen, props.onProjectOpenChange])

  const byDevice = new Map(props.groups.map(group => [group.device.deviceId, group]))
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
      <div
        className="side-tabs"
        role="tablist"
        aria-label="侧栏视图"
        onKeyDown={event => {
          if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
          event.preventDefault()
          const order: readonly SidebarTab[] = ['devices', 'hosts', 'tasks']
          const idx = order.indexOf(sidebarTab)
          const step = event.key === 'ArrowRight' ? 1 : -1
          const next = order[(idx + step + order.length) % order.length]!
          setSidebarTab(next)
          event.currentTarget
            .querySelector<HTMLButtonElement>(`#sidebar-tab-${next}`)
            ?.focus()
        }}
      >
        <button
          type="button"
          role="tab"
          id="sidebar-tab-devices"
          aria-selected={sidebarTab === 'devices'}
          aria-controls="sidebar-panel-devices"
          tabIndex={sidebarTab === 'devices' ? 0 : -1}
          className={`side-tab${sidebarTab === 'devices' ? ' on' : ''}`}
          onClick={() => setSidebarTab('devices')}
        >
          <span>{PROJECT_UI.deviceTreeLabel}</span>
          {updatableDevices.length > 0 ? (
            <span
              className="side-tab-dot"
              title={`有 ${updatableDevices.length} 台设备可更新`}
              aria-label={`${updatableDevices.length} 台设备可更新`}
            />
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
        </button>
        <button
          type="button"
          role="tab"
          id="sidebar-tab-tasks"
          aria-selected={sidebarTab === 'tasks'}
          aria-controls="sidebar-panel-tasks"
          tabIndex={sidebarTab === 'tasks' ? 0 : -1}
          className={`side-tab${sidebarTab === 'tasks' ? ' on' : ''}`}
          onClick={() => setSidebarTab('tasks')}
        >
          <span>任务</span>
          {taskQueue.attentionCount > 0 ? (
            <span className="tq-badge warn" title={`${taskQueue.attentionCount} 个任务等待处理`}>
              {taskQueue.attentionCount} 待处理
            </span>
          ) : taskQueue.unreadCount > 0 ? (
            <span className="tq-badge unread" title={`${taskQueue.unreadCount} 个任务有新回复`}>
              {taskQueue.unreadCount} 新回复
            </span>
          ) : taskQueue.totalCount > 0 ? (
            <span className="tq-cnt">{taskQueue.totalCount}</span>
          ) : null}
        </button>
      </div>
      <div className="side-body">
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
            now={props.now}
            {...(props.onActivateDevice === undefined
              ? {}
              : { onActivateDevice: props.onActivateDevice })}
            onActivateProject={props.onActivateProject}
            onSwitchToDevices={() => setSidebarTab('devices')}
          />
        </div>
        <div
          id="sidebar-panel-tasks"
          role="tabpanel"
          aria-labelledby="sidebar-tab-tasks"
          className="side-panel"
          hidden={sidebarTab !== 'tasks'}
        >
          <SidebarTaskQueue
            queue={taskQueue}
            scope={taskScope}
            active={props.active}
            {...(props.workspaces === undefined ? {} : { workspaces: props.workspaces })}
            altPrefix={ALT}
            {...(props.sessionOrder === undefined ? {} : { sessionOrder: props.sessionOrder })}
            onScopeChange={setTaskScope}
            onActivateProject={props.onActivateProject}
            {...(props.onActivateProjectChat === undefined
              ? {}
              : { onActivateProjectChat: props.onActivateProjectChat })}
            {...(props.onArchiveProjectChat === undefined
              ? {}
              : { onArchiveProjectChat: props.onArchiveProjectChat })}
            onSwitchToDevices={() => setSidebarTab('devices')}
          />
        </div>
        <div
          id="sidebar-panel-devices"
          role="tabpanel"
          aria-labelledby="sidebar-tab-devices"
          className="side-panel dev-pane"
          hidden={sidebarTab !== 'devices'}
        >
          {updatableDevices.length > 0 ? (
            <div className="dev-bar">
              <span className="dev-bar-lbl">
                有 {updatableDevices.length} 台设备可更新
              </span>
              <button
                type="button"
                className="slabel-up"
                disabled={!props.canWrite}
                title={`一键更新全部 ${updatableDevices.length} 台待更新设备`}
                aria-label={`一键更新 ${updatableDevices.length} 台设备`}
                onClick={() => {
                  for (const item of updatableDevices) {
                    props.onDeviceUpdate(item.deviceId, item.version)
                  }
                }}
              >
                <Icon name="up" />
                <span>
                  一键更新{updatableDevices.length > 1 ? ` (${updatableDevices.length})` : ''}
                </span>
              </button>
            </div>
          ) : null}
          <div className="tree" role="tree" aria-label={PROJECT_UI.deviceTreeLabel}>
            {props.devices.map(device => {
              const update = latestUpdateFor(props.updates, device.deviceId)
              const acked = update !== undefined && props.ackedUpdates.includes(update.updateId)
              const looseExpanded = looseOpen[device.deviceId] ?? false
              return (
                <SidebarDeviceNode
                  key={device.deviceId}
                  device={device}
                  group={byDevice.get(device.deviceId)}
                  isOpen={props.expanded[device.deviceId] ?? false}
                  isNew={props.newDeviceIds.includes(device.deviceId)}
                  update={update}
                  acked={acked}
                  availableVersion={availableFor(device)}
                  connection={props.connection}
                  now={props.now}
                  canWrite={props.canWrite}
                  active={props.active}
                  projectMarks={props.projectMarks}
                  {...(hostQueue.byDeviceId[device.deviceId] !== undefined
                    ? { deviceHostItem: hostQueue.byDeviceId[device.deviceId]! }
                    : {})}
                  projectHostItems={hostQueue.byProjectKey}
                  {...(props.projectChats === undefined
                    ? {}
                    : { projectChats: props.projectChats })}
                  {...(props.workspaces === undefined ? {} : { workspaces: props.workspaces })}
                  projectOpen={projectOpen}
                  looseExpanded={looseExpanded}
                  hints={props.hints}
                  altPrefix={ALT}
                  {...(props.sessionOrder === undefined
                    ? {}
                    : { sessionOrder: props.sessionOrder })}
                  onToggleDevice={() => props.onToggleDevice(device.deviceId)}
                  {...(props.onActivateDevice === undefined
                    ? {}
                    : {
                        onActivateDevice: (focusProjectPath?: string) =>
                          props.onActivateDevice?.(device.deviceId, focusProjectPath),
                      })}
                  onClearNew={() => props.onClearNew(device.deviceId)}
                  onDeviceInfo={() => props.onDeviceInfo(device.deviceId)}
                  onDeviceMenu={event => props.onDeviceMenu(event, device.deviceId)}
                  onDeviceUpdate={version => props.onDeviceUpdate(device.deviceId, version)}
                  onOpenFolder={() => props.onOpenFolder(device.deviceId)}
                  onUnsupported={props.onUnsupported}
                  onSetProjectExpanded={setProjectExpanded}
                  onActivateProject={props.onActivateProject}
                  {...(props.onActivateProjectChat === undefined
                    ? {}
                    : { onActivateProjectChat: props.onActivateProjectChat })}
                  {...(props.onArchiveProjectChat === undefined
                    ? {}
                    : { onArchiveProjectChat: props.onArchiveProjectChat })}
                  onProjectMenu={props.onProjectMenu}
                  {...(props.onStartTaskDraft === undefined
                    ? {}
                    : {
                        onStartTaskDraft: (key: string) => {
                          setProjectExpanded(key, true)
                          props.onStartTaskDraft?.(key)
                        },
                      })}
                  onAddProject={path => props.onAddProject(device.deviceId, path)}
                  onDismissSuggestion={path => props.onDismissSuggestion(device.deviceId, path)}
                  onToggleLoose={() =>
                    setLooseOpen(current => ({ ...current, [device.deviceId]: !looseExpanded }))
                  }
                  onActivateLoose={session => props.onActivateLoose(device.deviceId, session)}
                />
              )
            })}
            {props.orphans.length > 0 ? (
              <>
                <div className="slabel">{PROJECT_UI.orphanGroup}</div>
                {props.orphans.map(orphan => {
                  const ref = parseProjectKey(orphan.key)
                  const path = ref?.path ?? orphan.key
                  const deleted = orphan.scene.localReason === 'device-deleted'
                  const selected =
                    props.active?.type === 'project' && props.active.key === orphan.key
                  return (
                    <div
                      key={orphan.key}
                      className={`row prj orphan${selected ? ' sel' : ''}`}
                      role="treeitem"
                      aria-selected={selected}
                      tabIndex={0}
                      title={
                        deleted
                          ? PROJECT_UI.orphanDeletedHint(path)
                          : PROJECT_UI.orphanHint(path)
                      }
                      onClick={() => props.onActivateProject(orphan.key)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') props.onActivateProject(orphan.key)
                      }}
                    >
                      <Icon name="warn" />
                      <span className="lbl">{basename(path)}</span>
                      <span className="meta">
                        <span className="dot dirty" aria-hidden="true" />
                      </span>
                    </div>
                  )
                })}
              </>
            ) : null}
          </div>
        </div>
      </div>
      <div className="sfoot">
        <Button onClick={props.onAddDevice} disabled={!props.canWrite}>
          <Icon name="plus" />
          添加设备
        </Button>
        <IconButton
          label={AGENT_SIDEBAR_LABEL}
          active={props.active?.type === 'agent-config'}
          style={{ width: 30, height: 30 }}
          aria-current={props.active?.type === 'agent-config' ? 'page' : undefined}
          onClick={props.onAgentConfig}
        >
          <Icon name="agent" />
        </IconButton>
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
