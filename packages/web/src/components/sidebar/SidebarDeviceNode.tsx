import type {
  ChatSummary,
  DeviceSummary,
  SessionInfo,
  UpdateRecord,
} from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import {
  APP_UI,
  DEVICE_NEEDS_UPDATE_TEXT,
  PROJECT_UI,
  SIDEBAR_UI,
  basename,
  deviceStatusText,
  folderEntryUnavailableText,
  sessionDisplayName,
  sessionDisplayNames,
  type ConnectionPhase,
} from '../../copy'
import { Icon } from '../../icons'
import { projectHintKey } from '../../state/persistence'
import type { ActiveSelection, DeviceGroups, WorkspaceState } from '../../state/workspaceState'
import { Button, IconButton } from '../../ui'
import { DeviceIcon } from '../DeviceIcon'
import type { ProjectMark } from '../ProjectStatusDot'
import { writeHostSeenSeq, type HostQueueItem } from './hostAgentQueue'
import { SidebarDeviceMarker } from './SidebarDeviceMarker'
import { SidebarProjectItem } from './SidebarProjectItem'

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

export interface SidebarDeviceNodeProps {
  device: DeviceSummary
  group: DeviceGroups | undefined
  isOpen: boolean
  isNew: boolean
  update: UpdateRecord | undefined
  acked: boolean
  availableVersion: string | undefined
  connection: ConnectionPhase
  now: number
  canWrite: boolean
  active: ActiveSelection
  projectMarks: Record<string, ProjectMark[]>
  deviceHostItem?: HostQueueItem
  projectHostItems?: Record<string, HostQueueItem>
  projectChats?: Record<string, ChatSummary[]>
  workspaces?: Record<string, WorkspaceState>
  projectOpen: Record<string, boolean>
  looseExpanded: boolean
  hints: string[]
  altPrefix: string
  sessionOrder?: readonly string[]
  onToggleDevice: () => void
  onActivateDevice?: (focusProjectPath?: string) => void
  onClearNew: () => void
  onDeviceInfo: () => void
  onDeviceMenu: (event: ReactMouseEvent) => void
  onDeviceUpdate: (version: string) => void
  onOpenFolder: () => void
  onUnsupported: (message: string) => void
  onSetProjectExpanded: (key: string, open: boolean) => void
  onActivateProject: (key: string) => void
  onActivateProjectChat?: (key: string, chatId: string) => void
  onArchiveProjectChat?: (key: string, chat: ChatSummary) => void
  onProjectMenu: (event: ReactMouseEvent, key: string) => void
  onAddProject: (path: string) => void
  onDismissSuggestion: (path: string) => void
  onToggleLoose: () => void
  onActivateLoose: (session: SessionInfo) => void
  onStartTaskDraft?: (key: string) => void
}

/** 侧栏中的单台设备子树：设备头、项目列表、目录建议卡片与游离会话组。 */
export function SidebarDeviceNode(props: SidebarDeviceNodeProps): ReactNode {
  const { device, group, isOpen } = props
  const offline = device.status === 'offline'
  const folderReason = folderEntryUnavailableText(device, props.connection)
  const projects = group?.groups ?? []
  const basenames = new Map<string, number>()
  for (const item of projects) {
    const name = basename(item.path)
    basenames.set(name, (basenames.get(name) ?? 0) + 1)
  }
  const visibleHints = (group?.suggestions ?? []).filter(
    suggestion => !props.hints.includes(projectHintKey(device.deviceId, suggestion.path)),
  )
  const loose = group?.loose ?? []
  const deviceSelected =
    props.active?.type === 'device' && props.active.deviceId === device.deviceId

  const handleActivateDeviceRow = (): void => {
    props.onClearNew()
    if (props.deviceHostItem !== undefined && props.deviceHostItem.summary.lastSeq > 0) {
      writeHostSeenSeq(props.deviceHostItem.seenKey, props.deviceHostItem.summary.lastSeq)
    }
    if (props.onActivateDevice !== undefined) {
      if (!isOpen) props.onToggleDevice()
      props.onActivateDevice()
    } else {
      props.onToggleDevice()
    }
  }

  const devHost = props.deviceHostItem
  const devHostActionTotal =
    (devHost?.summary.pendingDecisionsCount ?? 0) +
    (devHost?.summary.unconfirmedTasksCount ?? 0) +
    (devHost?.summary.pendingProposalsCount ?? 0)

  return (
    <div>
      <div
        className={`row dev${offline ? ' offline' : ''}${deviceSelected ? ' sel' : ''}`}
        role="treeitem"
        aria-expanded={isOpen}
        aria-selected={deviceSelected}
        tabIndex={0}
        title={`${device.hostname} · ${deviceStatusText(device, props.connection, props.now)}`}
        onClick={handleActivateDeviceRow}
        onDoubleClick={props.onDeviceInfo}
        onContextMenu={props.onDeviceMenu}
        onKeyDown={event => {
          if (event.key === 'Enter') {
            handleActivateDeviceRow()
          }
        }}
      >
        <button
          type="button"
          className="prj-chev"
          aria-label={isOpen ? `折叠 ${device.hostname}` : `展开 ${device.hostname}`}
          onClick={event => {
            event.stopPropagation()
            props.onClearNew()
            props.onToggleDevice()
          }}
        >
          <Icon name="chev" className={`chev${isOpen ? ' open' : ''}`} />
        </button>
        <DeviceIcon device={device} connection={props.connection} />
        <span className="lbl">{device.hostname}</span>
        {devHostActionTotal > 0 ? (
          <span className="hq-pill warn dev-host-pill" title={`设备 Host Agent：${devHostActionTotal} 项待处理`}>
            {devHostActionTotal} 待处理
          </span>
        ) : devHost?.hasError ? (
          <span className="hq-pill err dev-host-pill" title="设备 Host Agent 执行异常">
            Host 异常
          </span>
        ) : devHost?.unread ? (
          <span className="hq-pill run dev-host-pill" title="设备 Host Agent 有新回复">
            新回复
          </span>
        ) : devHost?.isRunning ? (
          <span className="spin muted dev-host-pill" title="设备 Host Agent 思考中" />
        ) : null}
        <SidebarDeviceMarker
          device={device}
          connection={props.connection}
          update={props.update}
          acked={props.acked}
          newTag={props.isNew}
          availableVersion={props.availableVersion}
          now={props.now}
          onUpdate={props.onDeviceUpdate}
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
              props.onOpenFolder()
            }}
          >
            <Icon name="plus" />
          </IconButton>
          <IconButton
            label={`${device.hostname} 的设备信息`}
            title="设备信息"
            onClick={event => {
              event.stopPropagation()
              props.onDeviceInfo()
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
                onClick={props.onOpenFolder}
              >
                {PROJECT_UI.openFolder}
              </button>
            </div>
          ) : (
            projects.map(item => {
              const name = basename(item.path)
              const selected = props.active?.type === 'project' && props.active.key === item.key
              const canCreateSession =
                !offline &&
                props.canWrite &&
                props.connection === 'open' &&
                props.onStartTaskDraft !== undefined
              return (
                <SidebarProjectItem
                  key={item.key}
                  item={item}
                  device={device}
                  offline={offline}
                  selected={selected}
                  duplicate={(basenames.get(name) ?? 0) > 1}
                  marks={props.projectMarks[item.key] ?? []}
                  {...(props.projectHostItems?.[item.key] !== undefined
                    ? { hostItem: props.projectHostItems[item.key]! }
                    : {})}
                  chats={props.projectChats?.[item.key] ?? []}
                  expanded={props.projectOpen[item.key] === true}
                  activeChatId={props.workspaces?.[item.key]?.activeChatId ?? null}
                  canCreateSession={canCreateSession}
                  altPrefix={props.altPrefix}
                  sessionOrder={props.sessionOrder}
                  onSetExpanded={open => props.onSetProjectExpanded(item.key, open)}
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
                  {...(props.onActivateDevice === undefined
                    ? {}
                    : {
                        onOpenDeviceHost: () => props.onActivateDevice?.(item.path),
                      })}
                  {...(props.onStartTaskDraft === undefined
                    ? {}
                    : {
                        onStartTaskDraft: () => props.onStartTaskDraft?.(item.key),
                      })}
                />
              )
            })
          )}
          {visibleHints.map(suggestion => (
            <div className="hint" key={suggestion.path}>
              <Icon name="search" />
              <span className="grow" title={suggestion.path}>
                {PROJECT_UI.discover(suggestion.sessionCount, folderName(suggestion.path))}
                <span className="hint-path">{homeRelative(suggestion.path, device.home)}</span>
              </span>
              <Button size="sm" onClick={() => props.onAddProject(suggestion.path)}>
                {PROJECT_UI.addAsProject}
              </Button>
              <IconButton
                label={PROJECT_UI.dismissSuggestion}
                className="hint-x"
                onClick={() => props.onDismissSuggestion(suggestion.path)}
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
                aria-expanded={props.looseExpanded}
                tabIndex={0}
                onClick={props.onToggleLoose}
                onKeyDown={event => {
                  if (event.key === 'Enter') props.onToggleLoose()
                }}
              >
                <Icon name="chev" className={`chev${props.looseExpanded ? ' open' : ''}`} />
                <span className="lbl">{PROJECT_UI.otherSessions(loose.length)}</span>
              </div>
              {props.looseExpanded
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
                            if (!offline) props.onActivateLoose(session)
                          }}
                          onKeyDown={event => {
                            if (event.key === 'Enter' && !offline) {
                              props.onActivateLoose(session)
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
}
