import type {
  ChatEngine,
  ChatSummary,
  DeviceSummary,
  SessionInfo,
  SessionKind,
  UpdateRecord,
} from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'
import { useEffect, useRef, useState } from 'react'

import {
  AGENT_UI,
  APP_UI,
  CHAT_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  KIND_LABEL,
  PROJECT_UI,
  SIDEBAR_UI,
  basename,
  deviceCapAvailable,
  deviceStatusText,
  folderEntryUnavailableText,
  relativeTime,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../copy'
import { Icon } from '../icons'
import { isMac } from '../hooks/useHotkeys'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../state/workspaceState'
import { parseProjectKey } from '../state/projects'
import { projectHintKey } from '../state/persistence'
import { terminalKey } from '../state/terminalKey'
import { EnginePickerButton, TerminalMenuSection } from './chat/ChatColumnViews'
import { pickerEngines, sameShellIdentity } from './chat/chatCache'
import { SessionStatusIcon } from './chat/SessionStatusIcon'
import { ProjectStatusDot, projectMarksTitle, type ProjectMark } from './ProjectStatusDot'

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
  top: number
  left: number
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

function latestUpdateFor(updates: UpdateRecord[], deviceId: string): UpdateRecord | undefined {
  return updates.find(update => update.target === deviceId)
}

function DeviceMarker({
  device,
  connection,
  update,
  acked,
  newTag,
  availableVersion,
  now,
  onUpdate,
}: {
  device: DeviceSummary
  connection: ConnectionPhase
  update: UpdateRecord | undefined
  acked: boolean
  newTag: boolean
  availableVersion: string | undefined
  now: number
  onUpdate: (version: string) => void
}): ReactNode {
  if (connection !== 'open') return null
  if (update !== undefined && (update.status === 'pending' || update.status === 'running')) {
    return (
      <span className="meta">
        <span className="spin" aria-hidden="true" />
        正在更新
      </span>
    )
  }
  if (update !== undefined && !acked) {
    if (update.status === 'halted') {
      return (
        <span className="meta mark-err hide" title="更新没有完成，需要处理">
          <Icon name="alert" />
          需要处理
        </span>
      )
    }
    if (update.status === 'rolled_back' || update.status === 'failed') {
      return (
        <span className="meta mark-warn hide" title={`更新失败，已自动恢复到 ${update.from}`}>
          <Icon name="warn" />
        </span>
      )
    }
    if (update.status === 'unknown') {
      return (
        <span className="meta hide" title="更新结果暂时无法确认">
          <Icon name="q" />
        </span>
      )
    }
  }
  if (device.status === 'offline') {
    return <span className="meta hide">离线 · {relativeTime(device.lastSeenAt, now)}</span>
  }
  if (availableVersion !== undefined) {
    return (
      <button
        type="button"
        className="ib"
        title={`有可用更新 ${availableVersion}`}
        aria-label={`更新到 ${availableVersion}`}
        onClick={event => {
          event.stopPropagation()
          onUpdate(availableVersion)
        }}
      >
        <Icon name="up" />
      </button>
    )
  }
  if (newTag) {
    return (
      <span className="meta hide">
        <span className="newtag">新</span>
      </span>
    )
  }
  return null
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
  /** 各项目工作区状态，用于高亮当前激活的对话/终端会话。 */
  workspaces?: Record<string, WorkspaceState>
  /** 终端会话展示名（key 为 `deviceId\0name`）。 */
  sessionLabels?: Map<string, string>
  /** ⌥1–9 对应的项目键（已由 sessionOrder 取代，保留以兼容旧测试）。 */
  projectOrder: string[]
  /** ⌥1–9 对应的 Session 键（`chat:<projectKey>\0<chatId>` 或 `term:<projectKey>\0<name>\0<createdAt>`）。 */
  sessionOrder?: readonly string[]
  /** 可选受控的项目展开状态（供 App 与快捷键序号同步可见 Session）。 */
  projectOpen?: Record<string, boolean>
  onProjectOpenChange?: (next: Record<string, boolean>) => void
  /** 已忽略的建议键（`deviceId\0path`）。 */
  hints: string[]
  orphans: OrphanWorkspace[]
  onToggleDevice: (deviceId: string) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onActivateProjectTerminal?: (key: string, session: SessionInfo) => void
  onCreateProjectChat?: (key: string, engine: ChatEngine) => void
  onCreateProjectTerminal?: (key: string, kind: SessionKind) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
  onCloseProjectTerminal?: (key: string, session: SessionInfo) => void
  onProjectTerminalMenu?: (event: ReactMouseEvent, key: string, session: SessionInfo) => void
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
  const [createMenu, setCreateMenu] = useState<ProjectCreateMenu | null>(null)
  const createMenuRef = useRef<HTMLDivElement>(null)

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

  useEffect(() => {
    if (createMenu === null) return
    const onDown = (event: MouseEvent): void => {
      if (createMenuRef.current?.contains(event.target as Node) === true) return
      setCreateMenu(null)
    }
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setCreateMenu(null)
    }
    document.addEventListener('mousedown', onDown)
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('mousedown', onDown)
      document.removeEventListener('keydown', onKey)
    }
  }, [createMenu])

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
        <div className="mark" aria-hidden="true">
          s
        </div>
        <span className="brand">starhive</span>
      </div>
      <button type="button" className="search" onClick={props.onPalette} aria-label="搜索或运行命令">
        <Icon name="search" />
        <span>搜索或运行命令…</span>
        <kbd>{MOD}K</kbd>
      </button>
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
          const dotClass = props.connection !== 'open' ? 'idle' : offline ? 'off' : ''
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
                <span className={`dot ${dotClass}`} aria-hidden="true" />
                <span className="lbl">{device.hostname}</span>
                <DeviceMarker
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
                  <button
                    type="button"
                    className="ib"
                    title={folderReason ?? PROJECT_UI.folderTooltip}
                    aria-label={`在 ${device.hostname} 上${PROJECT_UI.openFolder}`}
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
                  </button>
                  <button
                    type="button"
                    className="ib"
                    title="设备信息"
                    aria-label={`${device.hostname} 的设备信息`}
                    onClick={event => {
                      event.stopPropagation()
                      props.onDeviceInfo(device.deviceId)
                    }}
                  >
                    <Icon name="info" />
                  </button>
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
                      const marks = props.projectMarks[item.key] ?? []
                      const selected =
                        props.active?.type === 'project' && props.active.key === item.key
                      const name = basename(item.path)
                      const duplicate = (basenames.get(name) ?? 0) > 1
                      const parent = basename(item.path.slice(0, item.path.lastIndexOf('/')))
                      const chats = props.projectChats?.[item.key] ?? []
                      const termChats = item.sessions.filter(session => session.kind !== 'shell')
                      const totalSessions = chats.length + termChats.length
                      const hasSessions = totalSessions > 0
                      const expandedProject = hasSessions && projectOpen[item.key] === true
                      const ws = props.workspaces?.[item.key]
                      const activeChatId = ws?.activeChatId ?? null
                      const activeChatTerminal = ws?.activeChatTerminal ?? null
                      const canCreateSession =
                        !offline &&
                        props.canWrite &&
                        props.connection === 'open' &&
                        (props.onCreateProjectChat !== undefined ||
                          props.onCreateProjectTerminal !== undefined)
                      const toggleProjectExpand = (): void => {
                        if (!hasSessions) return
                        setProjectExpanded(item.key, !expandedProject)
                      }
                      return (
                        <div key={item.key}>
                          <div
                            className={`row prj${offline ? ' dis' : ''}${selected ? ' sel' : ''}`}
                            role="treeitem"
                            aria-expanded={hasSessions ? expandedProject : undefined}
                            aria-selected={selected}
                            tabIndex={0}
                            title={`${item.path}${marks.length > 0 ? ` · ${projectMarksTitle(marks)}` : ''}`}
                            onClick={() => {
                              if (offline) return
                              if (hasSessions) setProjectExpanded(item.key, true)
                              props.onActivateProject(item.key)
                            }}
                            onKeyDown={event => {
                              if (event.key !== 'Enter' || offline) return
                              if (hasSessions) setProjectExpanded(item.key, true)
                              props.onActivateProject(item.key)
                            }}
                            onContextMenu={event => props.onProjectMenu(event, item.key)}
                          >
                            {hasSessions ? (
                              <button
                                type="button"
                                className="prj-chev"
                                aria-label={expandedProject ? `折叠 ${name} 会话` : `展开 ${name} 会话`}
                                onClick={event => {
                                  event.stopPropagation()
                                  toggleProjectExpand()
                                }}
                              >
                                <Icon name="chev" className={`chev${expandedProject ? ' open' : ''}`} />
                              </button>
                            ) : (
                              <span className="prj-chev-gap" aria-hidden="true" />
                            )}
                            <Icon name="project" />
                            <span className="lbl">
                              {name}
                              {duplicate ? <small>{parent}</small> : null}
                            </span>
                            {expandedProject ? (
                              <span className="prj-cnt">{totalSessions}</span>
                            ) : (
                              <ProjectStatusDot marks={marks} />
                            )}
                            {props.onCreateProjectChat !== undefined ||
                            props.onCreateProjectTerminal !== undefined ? (
                              <button
                                type="button"
                                className="ib prj-add"
                                title={CHAT_UI.newChat}
                                aria-label={`在 ${name} 中${CHAT_UI.newChat}`}
                                aria-haspopup="menu"
                                aria-expanded={createMenu?.key === item.key}
                                disabled={!canCreateSession}
                                onClick={event => {
                                  event.stopPropagation()
                                  if (!canCreateSession) return
                                  if (createMenu?.key === item.key) {
                                    setCreateMenu(null)
                                    return
                                  }
                                  const rect = event.currentTarget.getBoundingClientRect()
                                  const top = Math.max(
                                    8,
                                    Math.min(rect.bottom + 4, window.innerHeight - 280),
                                  )
                                  const left = Math.max(
                                    8,
                                    Math.min(rect.left, window.innerWidth - 236),
                                  )
                                  setCreateMenu({
                                    key: item.key,
                                    projectName: name,
                                    device,
                                    top,
                                    left,
                                  })
                                }}
                              >
                                <Icon name="plus" />
                              </button>
                            ) : null}
                          </div>
                          {expandedProject ? (
                            <div className="prj-sessions" role="group" aria-label={`${name} 会话`}>
                              {chats.map(chat => {
                                const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
                                const chatSelected =
                                  selected &&
                                  activeChatTerminal == null &&
                                  activeChatId === chat.chatId
                                const sesIndex =
                                  props.sessionOrder?.indexOf(`chat:${item.key}\u0000${chat.chatId}`) ?? -1
                                return (
                                  <div
                                    key={chat.chatId}
                                    className={`row prj-ses${offline ? ' dis' : ''}${chatSelected ? ' sel' : ''}`}
                                    role="treeitem"
                                    aria-selected={chatSelected}
                                    tabIndex={0}
                                    title={`${KIND_LABEL[chat.engine]} · ${chatLabel}`}
                                    onClick={() => {
                                      if (offline) return
                                      if (props.onActivateProjectChat !== undefined) {
                                        props.onActivateProjectChat(item.key, chat.chatId)
                                      } else {
                                        props.onActivateProject(item.key)
                                      }
                                    }}
                                    onKeyDown={event => {
                                      if (event.key !== 'Enter' || offline) return
                                      if (props.onActivateProjectChat !== undefined) {
                                        props.onActivateProjectChat(item.key, chat.chatId)
                                      } else {
                                        props.onActivateProject(item.key)
                                      }
                                    }}
                                  >
                                    <Icon name={chat.engine} className="eng" />
                                    <span className="lbl">{chatLabel}</span>
                                    {!offline && props.onArchiveProjectChat !== undefined ? (
                                      <button
                                        type="button"
                                        className="ib ses-arch"
                                        title={CHAT_UI.historyArchive}
                                        aria-label={`${CHAT_UI.historyArchive} ${chatLabel}`}
                                        onClick={event => {
                                          event.stopPropagation()
                                          props.onArchiveProjectChat?.(item.key, chat)
                                        }}
                                      >
                                        <Icon name="archive" />
                                      </button>
                                    ) : null}
                                    <SessionStatusIcon chat={chat} />
                                    {sesIndex >= 0 && sesIndex < 9 ? (
                                      <kbd className="alt-num">
                                        {ALT}
                                        {sesIndex + 1}
                                      </kbd>
                                    ) : null}
                                  </div>
                                )
                              })}
                              {termChats.map(session => {
                                const label =
                                  props.sessionLabels?.get(terminalKey(device.deviceId, session.name)) ??
                                  sessionDisplayName(session)
                                const termSelected =
                                  selected &&
                                  activeChatTerminal != null &&
                                  sameShellIdentity(session, activeChatTerminal)
                                const sesIndex =
                                  props.sessionOrder?.indexOf(
                                    `term:${item.key}\u0000${session.name}\u0000${session.createdAt}`,
                                  ) ?? -1
                                return (
                                  <div
                                    key={`${session.name}\u0000${session.createdAt}`}
                                    className={`row prj-ses${offline ? ' dis' : ''}${termSelected ? ' sel' : ''}`}
                                    role="treeitem"
                                    aria-selected={termSelected}
                                    tabIndex={0}
                                    title={label}
                                    onClick={() => {
                                      if (offline) return
                                      if (props.onActivateProjectTerminal !== undefined) {
                                        props.onActivateProjectTerminal(item.key, session)
                                      } else {
                                        props.onActivateProject(item.key)
                                      }
                                    }}
                                    onKeyDown={event => {
                                      if (event.key !== 'Enter' || offline) return
                                      if (props.onActivateProjectTerminal !== undefined) {
                                        props.onActivateProjectTerminal(item.key, session)
                                      } else {
                                        props.onActivateProject(item.key)
                                      }
                                    }}
                                    onContextMenu={event => {
                                      if (props.onProjectTerminalMenu !== undefined) {
                                        props.onProjectTerminalMenu(event, item.key, session)
                                      }
                                    }}
                                  >
                                    <Icon name={session.kind} className="eng" />
                                    <span className="lbl">{label}</span>
                                    {!offline && props.onCloseProjectTerminal !== undefined ? (
                                      <button
                                        type="button"
                                        className="ib ses-arch"
                                        title={CHAT_UI.endTerminalSession}
                                        aria-label={`${CHAT_UI.endTerminalSession} ${label}`}
                                        onClick={event => {
                                          event.stopPropagation()
                                          props.onCloseProjectTerminal?.(item.key, session)
                                        }}
                                      >
                                        <Icon name="x" />
                                      </button>
                                    ) : null}
                                    <span className="tag-term">{CHAT_UI.terminalModeBadge}</span>
                                    {sesIndex >= 0 && sesIndex < 9 ? (
                                      <kbd className="alt-num">
                                        {ALT}
                                        {sesIndex + 1}
                                      </kbd>
                                    ) : null}
                                  </div>
                                )
                              })}
                            </div>
                          ) : null}
                        </div>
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
                      <button
                        type="button"
                        className="btn sm"
                        onClick={() => props.onAddProject(device.deviceId, suggestion.path)}
                      >
                        {PROJECT_UI.addAsProject}
                      </button>
                      <button
                        type="button"
                        className="ib hint-x"
                        title={PROJECT_UI.dismissSuggestion}
                        aria-label={PROJECT_UI.dismissSuggestion}
                        onClick={() => props.onDismissSuggestion(device.deviceId, suggestion.path)}
                      >
                        <Icon name="x" />
                      </button>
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
      <div className="sfoot">
        <button type="button" className="btn" onClick={props.onAddDevice} disabled={!props.canWrite}>
          <Icon name="plus" />
          添加设备
        </button>
        <button
          type="button"
          className={`ib${props.active?.type === 'agent-config' ? ' on' : ''}`}
          style={{ width: 30, height: 30 }}
          title={AGENT_SIDEBAR_LABEL}
          aria-label={AGENT_SIDEBAR_LABEL}
          aria-current={props.active?.type === 'agent-config' ? 'page' : undefined}
          onClick={props.onAgentConfig}
        >
          <Icon name="agent" />
        </button>
        <button
          type="button"
          className="ib"
          style={{ width: 30, height: 30 }}
          title={`设置（${MOD},）`}
          aria-label="设置"
          onClick={props.onSettings}
        >
          <Icon name="gear" />
        </button>
      </div>
      {createMenu === null ? null : (
        <div
          ref={createMenuRef}
          className="menu cmenu prj-new-menu"
          role="menu"
          aria-label={CHAT_UI.newChat}
          style={{ top: createMenu.top, left: createMenu.left }}
        >
          <div className="mg">{CHAT_UI.newChatInProject(createMenu.projectName)}</div>
          {deviceCapAvailable(createMenu.device, 'chat') ? (
            pickerEngines(createMenu.device).map(engine => (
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
          ) : (
            <div className="mg muted">{CHAT_UI.oldDeviceTitle}</div>
          )}
          <TerminalMenuSection
            projectName={createMenu.projectName}
            device={createMenu.device}
            canWriteTerminal={
              props.canWrite &&
              props.connection === 'open' &&
              createMenu.device.status === 'online'
            }
            {...(props.onCreateProjectTerminal === undefined
              ? {}
              : {
                  onCreateTerminal: kind => {
                    const targetKey = createMenu.key
                    setProjectExpanded(targetKey, true)
                    props.onCreateProjectTerminal?.(targetKey, kind)
                  },
                })}
            onCloseMenus={() => setCreateMenu(null)}
          />
        </div>
      )}
    </aside>
  )
}
