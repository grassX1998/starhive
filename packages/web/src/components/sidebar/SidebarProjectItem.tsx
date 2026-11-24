import type { ChatSummary, DeviceSummary } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import { CHAT_UI, KIND_LABEL, basename } from '../../copy'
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
          {chats.map(chat => {
            const chatLabel = chat.title ?? KIND_LABEL[chat.engine]
            const chatSelected = selected && activeChatId === chat.chatId
            const sesIndex = sessionOrder?.indexOf(`chat:${item.key}\u0000${chat.chatId}`) ?? -1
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
                <span className="lbl">{chatLabel}</span>
                {!offline && onArchiveProjectChat !== undefined ? (
                  <button
                    type="button"
                    className="ib ses-arch"
                    title={CHAT_UI.historyArchive}
                    aria-label={`${CHAT_UI.historyArchive} ${chatLabel}`}
                    onClick={event => {
                      event.stopPropagation()
                      onArchiveProjectChat(chat)
                    }}
                  >
                    <Icon name="archive" />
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
          })}
        </div>
      ) : null}
    </div>
  )
}
