import type {
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import type {
  MouseEvent as ReactMouseEvent,
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'
import { useEffect, useMemo, useRef, useState } from 'react'

import {
  AGENT_UI,
  APP_UI,
  CHAT_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  SIDEBAR_UI,
  TASK_UI,
  basename,
  deviceCapAvailable,
  deviceStatusText,
  folderEntryUnavailableText,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import { FloatingMenu, type FloatingRectAnchor } from '../layout'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../state/workspaceState'
import { parseProjectKey } from '../state/projects'
import { projectHintKey } from '../state/persistence'
import { Button, IconButton } from '../ui'
import { EnginePickerButton } from './chat/ChatColumnViews'
import {
  pickerEngines,
  readChatSeenSeqRecord,
  seedChatSeenBaseline,
  subscribeChatSeenSeq,
  writeChatSeenSeq,
} from './chat/chatCache'
import { StarhiveBrandMark } from './CelestialIcons'
import { DeviceIcon } from './DeviceIcon'
import { SidebarDeviceMarker, latestUpdateFor } from './sidebar/SidebarDeviceMarker'
import { SidebarProjectItem } from './sidebar/SidebarProjectItem'
import { SidebarTaskQueue } from './sidebar/SidebarTaskQueue'
import {
  readSidebarTaskHeight,
  readSidebarTaskOpen,
  readSidebarTaskScope,
  selectSidebarTaskQueue,
  writeSidebarTaskHeight,
  writeSidebarTaskOpen,
  writeSidebarTaskScope,
  type TaskQueueScope,
} from './sidebar/taskQueue'

const MOD = isMac() ? '⌘' : 'Ctrl+'
const ALT = isMac() ? '⌥' : 'Alt+'
const AGENT_SIDEBAR_LABEL = AGENT_UI.viewLabel
const PROJECT_OPEN_KEY = 'starhive.v2.projectOpen'

export function readProjectOpen(): Record<string, boolean> {
  try {
    const raw = localStorage.getItem(PROJECT_OPEN_KEY)
    if (raw === null) return {}
    const parsed: unknown = JSON.parse(raw)
    if (typeof parsed !== 'object' || parsed === null) return {}
    const result: Record<string, boolean> = {}
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'boolean') result[key] = value
    }
    return result
  } catch {
    return {}
  }
}

export function writeProjectOpen(value: Record<string, boolean>): void {
  try {
    localStorage.setItem(PROJECT_OPEN_KEY, JSON.stringify(value))
  } catch {
    // 隐私模式或存储受限时静默忽略
  }
}

interface ProjectCreateMenu {
  key: string
  projectName: string
  device: DeviceSummary
  anchor: FloatingRectAnchor
  anchorEl: HTMLButtonElement
}

/** 文件夹名（路径最后一段）；根目录显示为 `/`。 */
function folderName(path: string): string {
  return path === '/' ? '/' : (path.split('/').pop() ?? path)
}

/** 在 home 之下的路径显示为 `~/…`，其余原样。 */
function homeRelative(path: string, home: string | undefined): string {
  if (home === undefined || home === '/' || home === '') return path
  if (path === home) return '~'
  return path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path
}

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
  /** 各项目下未归档的图形对话列表（按项目键索引）。 */
  projectChats?: Record<string, ChatSummary[]>
  /** 各设备下未归档的图形对话列表与已加载完成设备集合（用于准确判定已归档跨项目 Subtask）。 */
  deviceChats?: Record<string, ChatSummary[]>
  loadedChatDevices?: ReadonlySet<string>
  /** 按设备索引的已启用 Agent 引擎集合；省略时按全部启用展示。 */
  enabledEnginesByDevice?: Record<string, ReadonlySet<ChatEngine>>
  /** 各项目工作区状态，用于高亮当前激活的对话。 */
  workspaces?: Record<string, WorkspaceState>
  /** ⌥1–9 对应的项目键（已由 sessionOrder 取代，保留以兼容旧测试）。 */
  projectOrder: string[]
  /** ⌥1–9 对应的 Session 键（`chat:<projectKey>\0<chatId>`）。 */
  sessionOrder?: readonly string[]
  /** 可选受控的项目展开状态（供 App 与快捷键序号同步可见 Session）。 */
  projectOpen?: Record<string, boolean>
  onProjectOpenChange?: (next: Record<string, boolean>) => void
  /** 可选受控的上半区任务队列展开状态与范围（供 App 与 ⌥1–9 快捷键同步）。 */
  taskQueueOpen?: boolean
  onTaskQueueOpenChange?: (open: boolean) => void
  taskQueueScope?: TaskQueueScope
  onTaskQueueScopeChange?: (scope: TaskQueueScope) => void
  /** 已忽略的建议键（`deviceId\0path`）。 */
  hints: string[]
  orphans: OrphanWorkspace[]
  onToggleDevice: (deviceId: string) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onCreateProjectChat?: (key: string, engine: ChatEngine) => void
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

import type { ProjectMark } from './ProjectStatusDot'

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
  const [localTaskOpen, setLocalTaskOpen] = useState<boolean>(() => readSidebarTaskOpen())
  const [localTaskScope, setLocalTaskScope] = useState<TaskQueueScope>(() => readSidebarTaskScope())
  const [taskHeight, setTaskHeight] = useState<number | null>(() => readSidebarTaskHeight())
  const [seenVersion, setSeenVersion] = useState(0)
  const taskOpen = props.taskQueueOpen ?? localTaskOpen
  const taskScope = props.taskQueueScope ?? localTaskScope
  const sideBodyRef = useRef<HTMLDivElement | null>(null)
  const [createMenu, setCreateMenu] = useState<ProjectCreateMenu | null>(null)

  useEffect(() => subscribeChatSeenSeq(() => setSeenVersion(version => version + 1)), [])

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

  const setTaskOpen = (next: boolean): void => {
    writeSidebarTaskOpen(next)
    if (props.onTaskQueueOpenChange !== undefined) props.onTaskQueueOpenChange(next)
    else setLocalTaskOpen(next)
  }

  const setTaskScope = (next: TaskQueueScope): void => {
    writeSidebarTaskScope(next)
    if (props.onTaskQueueScopeChange !== undefined) props.onTaskQueueScopeChange(next)
    else setLocalTaskScope(next)
  }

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
  const showTaskQueue = taskQueue.totalCount > 0 || taskQueue.hasAnyTask
  const upperHotkeysActive = showTaskQueue && taskOpen && taskQueue.items.some(item => !item.offline)

  const onTaskSplitterPointerDown = (event: ReactPointerEvent<HTMLDivElement>): void => {
    event.preventDefault()
    const bodyEl = sideBodyRef.current
    const paneEl = bodyEl?.querySelector<HTMLElement>('.tq-pane') ?? null
    if (bodyEl === null || paneEl === null) return
    const startY = event.clientY
    const startHeight = taskHeight ?? paneEl.getBoundingClientRect().height
    const maxHeight = Math.max(120, Math.floor(bodyEl.clientHeight * 0.72))
    let latestHeight = Math.min(maxHeight, Math.max(88, Math.round(startHeight)))
    const onMove = (move: PointerEvent): void => {
      const next = Math.min(maxHeight, Math.max(88, Math.round(startHeight + (move.clientY - startY))))
      latestHeight = next
      setTaskHeight(next)
    }
    const onUp = (): void => {
      writeSidebarTaskHeight(latestHeight)
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
  }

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
      <div className="side-body" ref={sideBodyRef}>
        {showTaskQueue ? (
          <>
            <SidebarTaskQueue
              queue={taskQueue}
              open={taskOpen}
              scope={taskScope}
              height={taskHeight}
              active={props.active}
              {...(props.workspaces === undefined ? {} : { workspaces: props.workspaces })}
              altPrefix={ALT}
              {...(upperHotkeysActive && props.sessionOrder !== undefined
                ? { sessionOrder: props.sessionOrder }
                : {})}
              onToggleOpen={() => setTaskOpen(!taskOpen)}
              onScopeChange={setTaskScope}
              onActivateProject={props.onActivateProject}
              {...(props.onActivateProjectChat === undefined
                ? {}
                : { onActivateProjectChat: props.onActivateProjectChat })}
              {...(props.onArchiveProjectChat === undefined
                ? {}
                : { onArchiveProjectChat: props.onArchiveProjectChat })}
            />
            {taskOpen ? (
              <div
                className="tq-split"
                role="separator"
                aria-orientation="horizontal"
                aria-label="调整任务区与设备区高度比例"
                title="拖拽调整高度，双击恢复自适应"
                onPointerDown={onTaskSplitterPointerDown}
                onDoubleClick={() => {
                  setTaskHeight(null)
                  writeSidebarTaskHeight(null)
                }}
              />
            ) : null}
          </>
        ) : null}
        <div className="dev-pane">
          <div className="slabel" id="device-tree-label">
            <span>{PROJECT_UI.deviceTreeLabel}</span>
            {updatableDevices.length > 0 ? (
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
            ) : null}
          </div>
          <div className="tree" role="tree" aria-labelledby="device-tree-label">
        {props.devices.map(device => {
          const offline = device.status === 'offline'
          const group = byDevice.get(device.deviceId)
          const isOpen = props.expanded[device.deviceId] ?? false
          const update = latestUpdateFor(props.updates, device.deviceId)
          const acked = update !== undefined && props.ackedUpdates.includes(update.updateId)
          const available = availableFor(device)
          const folderReason = folderEntryUnavailableText(device, props.connection)
          const projects = group?.groups ?? []
          const basenames = new Map<string, number>()
          for (const item of projects) {
            const name = basename(item.path)
            basenames.set(name, (basenames.get(name) ?? 0) + 1)
          }
          const hints = (group?.suggestions ?? []).filter(
            suggestion => !props.hints.includes(projectHintKey(device.deviceId, suggestion.path)),
          )
          const loose = group?.loose ?? []
          const looseExpanded = looseOpen[device.deviceId] ?? false

          return (
            <div key={device.deviceId}>
              <div
                className={`row dev${offline ? ' offline' : ''}`}
                role="treeitem"
                aria-expanded={isOpen}
                aria-selected={false}
                tabIndex={0}
                title={`${device.hostname} · ${deviceStatusText(device, props.connection, props.now)}`}
                onClick={() => {
                  props.onClearNew(device.deviceId)
                  props.onToggleDevice(device.deviceId)
                }}
                onDoubleClick={() => props.onDeviceInfo(device.deviceId)}
                onContextMenu={event => props.onDeviceMenu(event, device.deviceId)}
                onKeyDown={event => {
                  if (event.key === 'Enter') {
                    props.onClearNew(device.deviceId)
                    props.onToggleDevice(device.deviceId)
                  }
                }}
              >
                <Icon name="chev" className={`chev${isOpen ? ' open' : ''}`} />
                <DeviceIcon device={device} connection={props.connection} />
                <span className="lbl">{device.hostname}</span>
                <SidebarDeviceMarker
                  device={device}
                  connection={props.connection}
                  update={update}
                  acked={acked}
                  newTag={props.newDeviceIds.includes(device.deviceId)}
                  availableVersion={available}
                  now={props.now}
                  onUpdate={version => props.onDeviceUpdate(device.deviceId, version)}
                />
                <span className="acts">
                  <IconButton
                    label={`在 ${device.hostname} 上${PROJECT_UI.openFolder}`}
                    title={folderReason ?? PROJECT_UI.folderTooltip}
                    disabled={offline}
                    onClick={event => {
                      event.stopPropagation()
                      if (folderReason !== undefined) {
                        props.onUnsupported(
                          folderReason === DEVICE_NEEDS_UPDATE_TEXT
                            ? APP_UI.deviceOutdatedFolder(device.hostname)
                            : folderReason,
                        )
                        return
                      }
                      props.onOpenFolder(device.deviceId)
                    }}
                  >
                    <Icon name="plus" />
                  </IconButton>
                  <IconButton
                    label={`${device.hostname} 的设备信息`}
                    title="设备信息"
                    onClick={event => {
                      event.stopPropagation()
                      props.onDeviceInfo(device.deviceId)
                    }}
                  >
                    <Icon name="info" />
                  </IconButton>
                </span>
              </div>
              {isOpen ? (
                <>
                  {projects.length === 0 ? (
                    <div className="row grp">
                      {offline ? SIDEBAR_UI.offline : PROJECT_UI.noProjects} ·{' '}
                      <button
                        type="button"
                        className="linkbtn"
                        disabled={offline}
                        onClick={() => props.onOpenFolder(device.deviceId)}
                      >
                        {PROJECT_UI.openFolder}
                      </button>
                    </div>
                  ) : (
                    projects.map(item => {
                      const name = basename(item.path)
                      const selected =
                        props.active?.type === 'project' && props.active.key === item.key
                      const canCreateSession =
                        !offline &&
                        props.canWrite &&
                        props.connection === 'open' &&
                        (props.onCreateProjectChat !== undefined || props.onStartTaskDraft !== undefined)
                      return (
                        <SidebarProjectItem
                          key={item.key}
                          item={item}
                          device={device}
                          offline={offline}
                          selected={selected}
                          duplicate={(basenames.get(name) ?? 0) > 1}
                          marks={props.projectMarks[item.key] ?? []}
                          chats={props.projectChats?.[item.key] ?? []}
                          expanded={projectOpen[item.key] === true}
                          activeChatId={props.workspaces?.[item.key]?.activeChatId ?? null}
                          canCreateSession={canCreateSession}
                          createMenuOpen={createMenu?.key === item.key}
                          altPrefix={ALT}
                          sessionOrder={upperHotkeysActive ? undefined : props.sessionOrder}
                          dedupTopTasks={showTaskQueue && taskOpen}
                          onSetExpanded={open => setProjectExpanded(item.key, open)}
                          onActivateProject={() => props.onActivateProject(item.key)}
                          {...(props.onActivateProjectChat === undefined
                            ? {}
                            : {
                                onActivateProjectChat: (chatId: string) =>
                                  props.onActivateProjectChat?.(item.key, chatId),
                                onJumpToParentTask: (parentProjectKey: string, parentChatId: string) =>
                                  props.onActivateProjectChat?.(parentProjectKey, parentChatId),
                              })}
                          {...(props.onArchiveProjectChat === undefined
                            ? {}
                            : {
                                onArchiveProjectChat: (chat: ChatSummary) =>
                                  props.onArchiveProjectChat?.(item.key, chat),
                              })}
                          onProjectMenu={event => props.onProjectMenu(event, item.key)}
                          {...(props.onCreateProjectChat === undefined &&
                          props.onStartTaskDraft === undefined
                            ? {}
                            : {
                                onOpenCreateMenu: (projectName, anchor, anchorEl) => {
                                  if (createMenu?.key === item.key) {
                                    setCreateMenu(null)
                                    return
                                  }
                                  setCreateMenu({
                                    key: item.key,
                                    projectName,
                                    device,
                                    anchor,
                                    anchorEl,
                                  })
                                },
                              })}
                        />
                      )
                    })
                  )}
                  {hints.map(suggestion => (
                    <div className="hint" key={suggestion.path}>
                      <Icon name="search" />
                      <span className="grow" title={suggestion.path}>
                        {PROJECT_UI.discover(suggestion.sessionCount, folderName(suggestion.path))}
                        <span className="hint-path">{homeRelative(suggestion.path, device.home)}</span>
                      </span>
                      <Button
                        size="sm"
                        onClick={() => props.onAddProject(device.deviceId, suggestion.path)}
                      >
                        {PROJECT_UI.addAsProject}
                      </Button>
                      <IconButton
                        label={PROJECT_UI.dismissSuggestion}
                        className="hint-x"
                        onClick={() => props.onDismissSuggestion(device.deviceId, suggestion.path)}
                      >
                        <Icon name="x" />
                      </IconButton>
                    </div>
                  ))}
                  {loose.length > 0 ? (
                    <>
                      <div
                        className="row grp loose-grp"
                        role="treeitem"
                        aria-expanded={looseExpanded}
                        tabIndex={0}
                        onClick={() =>
                          setLooseOpen(current => ({
                            ...current,
                            [device.deviceId]: !looseExpanded,
                          }))
                        }
                        onKeyDown={event => {
                          if (event.key === 'Enter') {
                            setLooseOpen(current => ({
                              ...current,
                              [device.deviceId]: !looseExpanded,
                            }))
                          }
                        }}
                      >
                        <Icon name="chev" className={`chev${looseExpanded ? ' open' : ''}`} />
                        <span className="lbl">{PROJECT_UI.otherSessions(loose.length)}</span>
                      </div>
                      {looseExpanded
                        ? (() => {
                            const labels = sessionDisplayNames(loose)
                            return loose.map(session => {
                              const selected =
                                props.active?.type === 'loose' &&
                                props.active.deviceId === device.deviceId &&
                                props.active.session === session.name
                              const label = labels.get(session.name) ?? sessionDisplayName(session)
                              return (
                                <div
                                  key={session.name}
                                  className={`row sub${offline ? ' dis' : ''}${selected ? ' sel' : ''}`}
                                  role="treeitem"
                                  aria-selected={selected}
                                  tabIndex={0}
                                  title={session.cwd}
                                  onClick={() => {
                                    if (!offline) props.onActivateLoose(device.deviceId, session)
                                  }}
                                  onKeyDown={event => {
                                    if (event.key === 'Enter' && !offline) {
                                      props.onActivateLoose(device.deviceId, session)
                                    }
                                  }}
                                >
                                  <Icon name={session.kind} />
                                  <span className="lbl">{label}</span>
                                </div>
                              )
                            })
                          })()
                        : null}
                    </>
                  ) : null}
                </>
              ) : null}
            </div>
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
                  title={deleted ? PROJECT_UI.orphanDeletedHint(path) : PROJECT_UI.orphanHint(path)}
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
      <FloatingMenu
        open={createMenu !== null}
        anchor={createMenu?.anchor ?? null}
        anchorEl={createMenu?.anchorEl ?? null}
        placement="bottom-start"
        width={224}
        estimatedHeight={220}
        label={CHAT_UI.newChat}
        className="cmenu prj-new-menu"
        onClose={() => setCreateMenu(null)}
      >
        {createMenu === null ? null : (
          <>
            <div className="mg">{CHAT_UI.newChatInProject(createMenu.projectName)}</div>
            {props.onStartTaskDraft !== undefined &&
            deviceCapAvailable(createMenu.device, 'chat') &&
            deviceCapAvailable(createMenu.device, 'git') ? (
              <button
                type="button"
                role="menuitem"
                className="mi"
                disabled={
                  !(
                    props.canWrite &&
                    props.connection === 'open' &&
                    createMenu.device.status === 'online'
                  )
                }
                onClick={() => {
                  const targetKey = createMenu.key
                  setCreateMenu(null)
                  setProjectExpanded(targetKey, true)
                  props.onStartTaskDraft?.(targetKey)
                }}
              >
                <Icon name="worktree" />
                {TASK_UI.newTaskMenu}
              </button>
            ) : null}
            {deviceCapAvailable(createMenu.device, 'chat') ? (
              (() => {
                const enabledEngines = props.enabledEnginesByDevice?.[createMenu.device.deviceId]
                const availableEngines = pickerEngines(createMenu.device, enabledEngines)
                if (availableEngines.length === 0) {
                  return <div className="mg muted">该设备未启用任何 Agent</div>
                }
                return availableEngines.map(engine => (
                  <EnginePickerButton
                    key={engine}
                    engine={engine}
                    device={createMenu.device}
                    ready={
                      props.canWrite &&
                      props.connection === 'open' &&
                      createMenu.device.status === 'online'
                    }
                    creating={null}
                    inMenu
                    disabledByCap={false}
                    onCreate={selectedEngine => {
                      const targetKey = createMenu.key
                      setCreateMenu(null)
                      setProjectExpanded(targetKey, true)
                      props.onCreateProjectChat?.(targetKey, selectedEngine)
                    }}
                  />
                ))
              })()
            ) : (
              <div className="mg muted">{CHAT_UI.oldDeviceTitle}</div>
            )}
          </>
        )}
      </FloatingMenu>
    </aside>
  )
}
