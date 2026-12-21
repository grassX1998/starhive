import type { ChatEngine, ChatSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_COLUMN_UI, CHAT_UI, KIND_LABEL } from '../../copy'
import { Icon } from '../../icons'
import { SessionStatusIcon } from './SessionStatusIcon'

export interface ChatColumnHeaderProps {
  sidebarVisible: boolean
  current: ChatSummary | undefined
  currentTitle: string
  lastEngine: ChatEngine
  chats?: readonly ChatSummary[]
  titles?: Readonly<Record<string, string>>
  canCreate?: boolean
  canOpenChanges?: boolean
  onSelectChat?: (chatId: string) => void
  onNewChat?: () => void
  onOpenChanges?: () => void
  onShowSidebar: () => void
  onCollapse: () => void
}

/** 对话列 32px 精简顶栏（包含历史对话切换、新建对话、改动抽屉与收起控制）。 */
export function ChatColumnHeader({
  sidebarVisible,
  current,
  currentTitle,
  chats,
  titles,
  canCreate = false,
  canOpenChanges = false,
  onSelectChat,
  onNewChat,
  onOpenChanges,
  onShowSidebar,
  onCollapse,
}: ChatColumnHeaderProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const wrapRef = useRef<HTMLDivElement>(null)
  const historyList = chats ?? []
  const canSwitchHistory = historyList.length > 1 && onSelectChat !== undefined

  useEffect(() => {
    if (!menuOpen) return undefined
    const handlePointerDown = (event: PointerEvent): void => {
      const root = wrapRef.current
      if (root !== null && event.target instanceof Node && !root.contains(event.target)) {
        setMenuOpen(false)
      }
    }
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('pointerdown', handlePointerDown)
    document.addEventListener('keydown', handleKeyDown)
    return () => {
      document.removeEventListener('pointerdown', handlePointerDown)
      document.removeEventListener('keydown', handleKeyDown)
    }
  }, [menuOpen])

  const titleContent = (
    <>
      <Icon name={current?.engine ?? 'agent'} />
      {current === undefined ? (
        <span className="t strong">{currentTitle || CHAT_COLUMN_UI.title}</span>
      ) : (
        <>
          <span className="t strong">{currentTitle}</span>
          <SessionStatusIcon chat={current} />
        </>
      )}
      {canSwitchHistory ? <Icon name="chev" className={`chead-chev${menuOpen ? ' open' : ''}`} /> : null}
    </>
  )

  return (
    <div className="chead" data-testid="chat-column-header">
      {!sidebarVisible ? (
        <button
          type="button"
          className="ib"
          title="显示侧栏"
          aria-label="显示侧栏"
          onClick={onShowSidebar}
        >
          <Icon name="side" />
        </button>
      ) : null}
      <div className="csw-wrap" ref={wrapRef}>
        {canSwitchHistory ? (
          <button
            type="button"
            className="csw"
            data-chat-focus
            data-testid="chat-header-switcher"
            aria-expanded={menuOpen}
            aria-haspopup="menu"
            title="切换历史对话"
            onClick={() => setMenuOpen(open => !open)}
          >
            {titleContent}
          </button>
        ) : (
          <div className="csw" data-chat-focus>
            {titleContent}
          </div>
        )}
        {menuOpen && canSwitchHistory ? (
          <div className="menu cmenu" role="menu" aria-label="历史对话">
            {historyList.map(item => {
              const label = titles?.[item.chatId] ?? item.title ?? KIND_LABEL[item.engine]
              const active = current?.chatId === item.chatId
              return (
                <button
                  key={item.chatId}
                  type="button"
                  role="menuitem"
                  className={`mi${active ? ' on' : ''}`}
                  onClick={() => {
                    setMenuOpen(false)
                    onSelectChat(item.chatId)
                  }}
                >
                  <Icon name={item.engine} />
                  <span className="grow">{label}</span>
                  <SessionStatusIcon chat={item} />
                </button>
              )
            })}
          </div>
        ) : null}
      </div>
      {canCreate && onNewChat !== undefined ? (
        <button
          type="button"
          className="ib"
          title="新建对话"
          aria-label="新建对话"
          data-testid="chat-header-new"
          onClick={onNewChat}
        >
          <Icon name="plus" />
        </button>
      ) : null}
      {canOpenChanges && onOpenChanges !== undefined ? (
        <button
          type="button"
          className="ib chead-changes"
          title="查看会话改动与导出"
          aria-label="改动"
          data-testid="chat-header-changes"
          onClick={onOpenChanges}
        >
          <Icon name="diff" />
          <span>改动</span>
        </button>
      ) : null}
      <button
        type="button"
        className="ib"
        title={CHAT_UI.collapse}
        aria-label={CHAT_UI.collapse}
        onClick={onCollapse}
      >
        <Icon name="collapse" />
      </button>
    </div>
  )
}
