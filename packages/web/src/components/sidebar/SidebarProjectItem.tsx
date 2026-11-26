import { isSubtaskSummary, type ChatSummary, type DeviceSummary } from '@starhive/protocol'
import { useState, type MouseEvent as ReactMouseEvent, type ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, TASK_CI_UI, TASK_UI, basename } from '../../copy'
import { Icon } from '../../icons'
import type { FloatingRectAnchor } from '../../layout'
import type { ProjectSessionGroup } from '../../state/projects'
import { SessionStatusIcon } from '../chat/SessionStatusIcon'
import { ProjectStatusDot, projectMarksTitle, type ProjectMark } from '../ProjectStatusDot'

export interface SidebarProjectItemProps {
  item: ProjectSessionGroup
  device: DeviceSummary
  offline: boolean
  selected: boolean
  duplicate: boolean
  marks: ProjectMark[]
  chats: ChatSummary[]
  expanded: boolean
  activeChatId: string | null
  canCreateSession: boolean
  createMenuOpen: boolean
  altPrefix: string
  sessionOrder: readonly string[] | undefined
  onSetExpanded: (open: boolean) => void
  onActivateProject: () => void
  onActivateProjectChat?: (chatId: string) => void
  onArchiveProjectChat?: (chat: ChatSummary) => void
  onProjectMenu: (event: ReactMouseEvent) => void
  onOpenCreateMenu?: (projectName: string, anchor: FloatingRectAnchor, anchorEl: HTMLButtonElement) => void
}

export function SidebarProjectItem({
  item,
  offline,
  selected,
  duplicate,
  marks,
  chats,
  expanded,
  activeChatId,
  canCreateSession,
  createMenuOpen,
  altPrefix,
  sessionOrder,
  onSetExpanded,
  onActivateProject,
  onActivateProjectChat,
  onArchiveProjectChat,
  onProjectMenu,
  onOpenCreateMenu,
}: SidebarProjectItemProps): ReactNode {
  const name = basename(item.path)
  const parent = basename(item.path.slice(0, item.path.lastIndexOf('/')))
  const totalSessions = chats.length
  const hasSessions = totalSessions > 0
  const expandedProject = hasSessions && expanded
  const [subtasksOpen, setSubtasksOpen] = useState(false)

  const toggleProjectExpand = (): void => {
    if (!hasSessions) return
    onSetExpanded(!expandedProject)
  }

  return (
    <div>
      <div
        className={`row prj${offline ? ' dis' : ''}${selected ? ' sel' : ''}`}
        role="treeitem"
        aria-expanded={hasSessions ? expandedProject : undefined}
        aria-selected={selected}
        tabIndex={0}
        title={`${item.path}${marks.length > 0 ? ` · ${projectMarksTitle(marks)}` : ''}`}
        onClick={() => {
          if (offline) return
          if (hasSessions) onSetExpanded(true)
          onActivateProject()
        }}
        onKeyDown={event => {
          if (event.key !== 'Enter' || offline) return
          if (hasSessions) onSetExpanded(true)
          onActivateProject()
        }}
        onContextMenu={onProjectMenu}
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
        {expandedProject ? <span className="prj-cnt">{totalSessions}</span> : <ProjectStatusDot marks={marks} />}
        {onOpenCreateMenu !== undefined ? (
          <button
            type="button"
            className="ib prj-add"
            title={CHAT_UI.newChat}
            aria-label={`在 ${name} 中${CHAT_UI.newChat}`}
            aria-haspopup="menu"
            aria-expanded={createMenuOpen}
            disabled={!canCreateSession}
            onClick={event => {
              event.stopPropagation()
              if (!canCreateSession) return
              const target = event.currentTarget
              const rect = target.getBoundingClientRect()
              onOpenCreateMenu(
                name,
                {
                  left: rect.left,
                  top: rect.top,
                  right: rect.right,
                  bottom: rect.bottom,
                },
                target,
              )
            }}
          >
            <Icon name="plus" />
          </button>
        ) : null}
      </div>
      {expandedProject ? (
        <div className="prj-sessions" role="group" aria-label={`${name} 会话`}>
          {(() => {
            const taskChats = chats.filter(chat => chat.kind === 'task' && !isSubtaskSummary(chat))
            const subtaskChats = chats.filter(chat => isSubtaskSummary(chat))
            const sessionChats = chats.filter(chat => chat.kind !== 'task')
            const renderChatRow = (chat: ChatSummary): ReactNode => {
              const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
              const chatSelected = selected && activeChatId === chat.chatId
              const sesIndex = sessionOrder?.indexOf(`chat:${item.key}\u0000${chat.chatId}`) ?? -1
              const isTask = chat.kind === 'task'
              const isRecyclableTask =
                isTask &&
                chat.worktree !== undefined &&
                chat.worktree.cleanedAt === undefined &&
                (chat.remoteStatus?.mergedIntoBase === true ||
                  chat.remoteStatus?.pr?.state === 'merged')
              return (
                <div
                  key={chat.chatId}
                  className={`row prj-ses${isTask ? ' is-task' : ''}${offline ? ' dis' : ''}${chatSelected ? ' sel' : ''}`}
                  role="treeitem"
                  aria-selected={chatSelected}
                  tabIndex={0}
                  title={
                    isTask && chat.worktree !== undefined
                      ? `${KIND_LABEL[chat.engine]} · ${chatLabel} (${chat.worktree.branch})`
                      : `${KIND_LABEL[chat.engine]} · ${chatLabel}`
                  }
                  onClick={() => {
                    if (offline) return
                    if (onActivateProjectChat !== undefined) onActivateProjectChat(chat.chatId)
                    else onActivateProject()
                  }}
                  onKeyDown={event => {
                    if (event.key !== 'Enter' || offline) return
                    if (onActivateProjectChat !== undefined) onActivateProjectChat(chat.chatId)
                    else onActivateProject()
                  }}
                >
                  <Icon name={chat.engine} className="eng" />
                  {isTask && chat.worktree !== undefined ? (
                    <span className="prj-chat-body">
                      <span className="lbl">{chatLabel}</span>
                      <span className="prj-task-meta">
                        <Icon name="branch" />
                        <code>{chat.worktree.branch}</code>
                        {chat.remoteStatus?.mergedIntoBase === true ||
                        chat.remoteStatus?.pr?.state === 'merged' ? (
                          <span className="prj-task-pill merged">
                            {TASK_CI_UI.sidebarRecyclable}
                          </span>
                        ) : chat.remoteStatus !== undefined ? (
                          <>
                            {chat.remoteStatus.pr !== undefined ? (
                              <span className="prj-task-pill">
                                #{chat.remoteStatus.pr.number}
                              </span>
                            ) : null}
                            {chat.remoteStatus.ci.state === 'failed' ||
                            chat.remoteStatus.ci.state === 'running' ||
                            chat.remoteStatus.ci.state === 'passed' ? (
                              <span className={`prj-task-pill ${chat.remoteStatus.ci.state}`}>
                                {chat.remoteStatus.ci.state === 'failed'
                                  ? 'CI✕'
                                  : chat.remoteStatus.ci.state === 'running'
                                    ? 'CI…'
                                    : 'CI✓'}
                              </span>
                            ) : null}
                          </>
                        ) : null}
                      </span>
                    </span>
                  ) : (
                    <span className="lbl">{chatLabel}</span>
                  )}
                  {!offline && onArchiveProjectChat !== undefined ? (
                    <button
                      type="button"
                      className={`ib ses-arch${isRecyclableTask ? ' recyclable' : ''}`}
                      title={isRecyclableTask ? TASK_CI_UI.sidebarRecycleTitle : CHAT_UI.historyArchive}
                      aria-label={
                        isRecyclableTask
                          ? `${TASK_CI_UI.sidebarRecycleTitle} ${chatLabel}`
                          : `${CHAT_UI.historyArchive} ${chatLabel}`
                      }
                      onClick={event => {
                        event.stopPropagation()
                        onArchiveProjectChat(chat)
                      }}
                    >
                      <Icon name={isRecyclableTask ? 'recycle' : 'archive'} />
                    </button>
                  ) : null}
                  <SessionStatusIcon chat={chat} />
                  {sesIndex >= 0 && sesIndex < 9 ? (
                    <kbd className="alt-num">
                      {altPrefix}
                      {sesIndex + 1}
                    </kbd>
                  ) : null}
                </div>
              )
            }
            const renderSubtasksGroup = (): ReactNode =>
              subtaskChats.length === 0 ? null : (
                <>
                  <button
                    type="button"
                    className="prj-subhead prj-subtoggle"
                    aria-expanded={subtasksOpen}
                    onClick={() => setSubtasksOpen(open => !open)}
                  >
                    <Icon name="chev" className={`chev${subtasksOpen ? ' open' : ''}`} />
                    <span>Subtasks · 跨项目托管 ({subtaskChats.length})</span>
                  </button>
                  {subtasksOpen ? subtaskChats.map(renderChatRow) : null}
                </>
              )

            if (taskChats.length === 0 && subtaskChats.length === 0) {
              return chats.map(renderChatRow)
            }
            return (
              <>
                {taskChats.length > 0 ? (
                  <>
                    <div className="prj-subhead">
                      <Icon name="worktree" />
                      <span>{TASK_UI.tasksSection}</span>
                    </div>
                    {taskChats.map(renderChatRow)}
                  </>
                ) : null}
                {sessionChats.length > 0 ? (
                  <>
                    <div className="prj-subhead">{TASK_UI.sessionsSection}</div>
                    {sessionChats.map(renderChatRow)}
                  </>
                ) : null}
                {renderSubtasksGroup()}
              </>
            )
          })()}
        </div>
      ) : null}
    </div>
  )
}
