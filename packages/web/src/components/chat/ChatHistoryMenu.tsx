import type { ChatEngine, ChatSummary, SessionInfo } from '@starhive/protocol'
import type { MouseEvent as ReactMouseEvent, ReactNode } from 'react'

import { CHAT_COLUMN_UI, CHAT_UI, KIND_LABEL, relativeTime, sessionDisplayName } from '../../copy'
import { Icon } from '../../icons'
import { terminalKey } from '../../state/terminalKey'
import { sameShellIdentity } from './chatCache'
import { SessionStatusIcon } from './SessionStatusIcon'

export interface ChatHistoryMenuProps {
  deviceId: string
  ready: boolean
  canRenameOrArchive: boolean
  chats: readonly ChatSummary[]
  activeChats: readonly ChatSummary[]
  archivedChats: readonly ChatSummary[]
  visibleChats: readonly ChatSummary[]
  terminalSessions: readonly SessionInfo[]
  activeChatId: string | null
  activeTerminal: SessionInfo | undefined
  current: ChatSummary | undefined
  lastEngine: ChatEngine
  titles: Record<string, string>
  labels?: Map<string, string>
  historySearch: string
  historyTab: 'active' | 'archived'
  renamingId: string | null
  renameDraft: string
  onSearchChange: (value: string) => void
  onTabChange: (tab: 'active' | 'archived') => void
  onSelectTerminal: (session: SessionInfo) => void
  onSelectChat: (chat: ChatSummary) => void
  onStartRename: (chatId: string, currentLabel: string) => void
  onRenameDraftChange: (value: string) => void
  onSubmitRename: (chatId: string) => void
  onCancelRename: () => void
  onToggleArchive: (chat: ChatSummary, label: string) => void
  onExitTerminalView: () => void
  onCloseActiveChat: () => void
  onTerminalMenu?: (event: ReactMouseEvent, session: SessionInfo) => void
  onCloseMenus: () => void
}

export function ChatHistoryMenu(props: ChatHistoryMenuProps): ReactNode {
  return (
    <div className="menu cmenu chist" role="menu" aria-label={CHAT_COLUMN_UI.switchTitle}>
      {props.terminalSessions.length > 0 ? (
        <>
          <div className="mg">{CHAT_UI.terminalChats}</div>
          {props.terminalSessions.map(session => {
            const label =
              props.labels?.get(terminalKey(props.deviceId, session.name)) ??
              props.labels?.get(session.name) ??
              sessionDisplayName(session)
            const selected =
              props.activeTerminal !== undefined &&
              sameShellIdentity(session, {
                name: props.activeTerminal.name,
                createdAt: props.activeTerminal.createdAt,
              })
            return (
              <div
                key={`${session.name}\u0000${session.createdAt}`}
                className={`chi${selected ? ' on' : ''}`}
                onContextMenu={event => props.onTerminalMenu?.(event, session)}
              >
                <button
                  type="button"
                  role="menuitem"
                  className={`mi${selected ? ' on' : ''}`}
                  style={{ flex: 1, minWidth: 0 }}
                  onClick={() => props.onSelectTerminal(session)}
                >
                  <Icon name={session.kind} />
                  <span className="grow">{label}</span>
                  <span className="ckind">{CHAT_UI.terminalModeBadge}</span>
                </button>
                {props.onTerminalMenu === undefined ? null : (
                  <span className="acts">
                    <button
                      type="button"
                      className="ib"
                      title={CHAT_UI.endTerminalSession}
                      aria-label={`${CHAT_UI.endTerminalSession} ${label}`}
                      onClick={event => {
                        event.stopPropagation()
                        props.onCloseMenus()
                        props.onTerminalMenu?.(event, session)
                      }}
                    >
                      <Icon name="more" />
                    </button>
                  </span>
                )}
              </div>
            )
          })}
          <div className="msep" />
        </>
      ) : null}

      {props.chats.length > 0 ? (
        <>
          <div className="search">
            <Icon name="search" />
            <input
              type="search"
              value={props.historySearch}
              placeholder={CHAT_UI.historySearchPlaceholder}
              aria-label={CHAT_UI.historySearchPlaceholder}
              onChange={event => props.onSearchChange(event.target.value)}
            />
          </div>
          <div className="ccard-acts" style={{ padding: '2px 4px 6px' }}>
            <span className="cseg">
              <button
                type="button"
                className={props.historyTab === 'active' ? 'on' : ''}
                onClick={() => props.onTabChange('active')}
              >
                {CHAT_UI.historyActiveTab} ({props.activeChats.length})
              </button>
              <button
                type="button"
                className={props.historyTab === 'archived' ? 'on' : ''}
                onClick={() => props.onTabChange('archived')}
              >
                {CHAT_UI.historyArchivedTab} ({props.archivedChats.length})
              </button>
            </span>
          </div>
          <div className="mg">{CHAT_UI.projectChats}</div>
          {props.visibleChats.length === 0 ? (
            <div className="mg muted">{CHAT_UI.historyNoMatch}</div>
          ) : (
            props.visibleChats.map(chat => {
              const chatLabel = props.titles[chat.chatId] ?? chat.title ?? KIND_LABEL[chat.engine]
              if (props.renamingId === chat.chatId) {
                return (
                  <div className="chi" key={chat.chatId}>
                    <Icon name={chat.engine} />
                    <input
                      type="text"
                      value={props.renameDraft}
                      aria-label={CHAT_UI.historyRename}
                      onChange={event => props.onRenameDraftChange(event.target.value)}
                      onKeyDown={event => {
                        if (event.key === 'Enter') {
                          event.preventDefault()
                          props.onSubmitRename(chat.chatId)
                        } else if (event.key === 'Escape') {
                          event.preventDefault()
                          props.onCancelRename()
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="btn sm pri"
                      onClick={() => props.onSubmitRename(chat.chatId)}
                    >
                      {CHAT_UI.historyRenameSave}
                    </button>
                    <button type="button" className="btn sm ghost" onClick={props.onCancelRename}>
                      {CHAT_UI.historyRenameCancel}
                    </button>
                  </div>
                )
              }
              return (
                <div
                  key={chat.chatId}
                  className={`chi${chat.chatId === props.activeChatId ? ' on' : ''}`}
                >
                  <button
                    type="button"
                    role="menuitem"
                    className={`mi${chat.chatId === props.activeChatId ? ' on' : ''}`}
                    style={{ flex: 1, minWidth: 0 }}
                    onClick={() => props.onSelectChat(chat)}
                  >
                    <Icon name={chat.engine} />
                    <span className="grow">{chatLabel}</span>
                    <SessionStatusIcon chat={chat} />
                    <small>{relativeTime(chat.updatedAt)}</small>
                  </button>
                  {props.canRenameOrArchive ? (
                    <span className="acts">
                      <button
                        type="button"
                        className="ib"
                        title={CHAT_UI.historyRename}
                        aria-label={`${CHAT_UI.historyRename} ${chatLabel}`}
                        onClick={event => {
                          event.stopPropagation()
                          props.onStartRename(chat.chatId, chatLabel)
                        }}
                      >
                        <Icon name="pencil" />
                      </button>
                      <button
                        type="button"
                        className="ib"
                        title={
                          chat.archived === true
                            ? CHAT_UI.historyUnarchive
                            : CHAT_UI.historyArchive
                        }
                        aria-label={`${chat.archived === true ? CHAT_UI.historyUnarchive : CHAT_UI.historyArchive} ${chatLabel}`}
                        onClick={event => {
                          event.stopPropagation()
                          props.onToggleArchive(chat, chatLabel)
                        }}
                      >
                        <Icon name="archive" />
                      </button>
                    </span>
                  ) : null}
                </div>
              )
            })
          )}
          <div className="msep" />
        </>
      ) : null}

      {props.activeTerminal !== undefined ? (
        <>
          <button
            type="button"
            role="menuitem"
            className="mi"
            onClick={props.onExitTerminalView}
          >
            <Icon name={props.current?.engine ?? props.lastEngine} />
            <span className="grow">{CHAT_UI.exitTerminalView}</span>
          </button>
          {props.onTerminalMenu !== undefined ? (
            <button
              type="button"
              role="menuitem"
              className="mi"
              onClick={event => {
                props.onCloseMenus()
                props.onTerminalMenu?.(event, props.activeTerminal!)
              }}
            >
              <Icon name="more" />
              <span className="grow">{CHAT_UI.endTerminalSession}</span>
            </button>
          ) : null}
          <div className="msep" />
        </>
      ) : props.activeChatId !== null && props.ready ? (
        <>
          <button type="button" role="menuitem" className="mi danger" onClick={props.onCloseActiveChat}>
            <Icon name="x" />
            <span className="grow">{CHAT_UI.closeChat}</span>
          </button>
        </>
      ) : null}
    </div>
  )
}
