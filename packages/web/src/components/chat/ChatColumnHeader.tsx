import type { ChatEngine, ChatSummary } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_COLUMN_UI, CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { SessionStatusIcon } from './SessionStatusIcon'

export interface ChatColumnHeaderProps {
  sidebarVisible: boolean
  current: ChatSummary | undefined
  currentTitle: string
  lastEngine: ChatEngine
  onShowSidebar: () => void
  onCollapse: () => void
}

/** 对话列顶部栏（侧栏收起时显示标题栏与展开按钮，侧栏展开时仅保留右上角收起按钮）。 */
export function ChatColumnHeader({
  sidebarVisible,
  current,
  currentTitle,
  onShowSidebar,
  onCollapse,
}: ChatColumnHeaderProps): ReactNode {
  if (sidebarVisible) {
    return (
      <button
        type="button"
        className="ib chat-float-collapse"
        title={CHAT_UI.collapse}
        aria-label={CHAT_UI.collapse}
        onClick={onCollapse}
      >
        <Icon name="collapse" />
      </button>
    )
  }
  return (
    <div className="chead">
      <button
        type="button"
        className="ib"
        title="显示侧栏"
        aria-label="显示侧栏"
        onClick={onShowSidebar}
      >
        <Icon name="side" />
      </button>
      <div className="csw" data-chat-focus>
        <Icon name={current?.engine ?? 'agent'} />
        {current === undefined ? (
          <span className="t strong">{currentTitle || CHAT_COLUMN_UI.title}</span>
        ) : (
          <>
            <span className="t strong">{currentTitle}</span>
            <SessionStatusIcon chat={current} />
          </>
        )}
      </div>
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
