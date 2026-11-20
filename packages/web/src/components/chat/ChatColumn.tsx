import type { ChatEngine, DeviceSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import {
  CHAT_COLUMN_UI,
  KIND_LABEL,
  deviceCapAvailable,
  sessionKindAvailable,
} from '../../copy'
import { Icon } from '../../icons'
import type { WorkspacePatch } from '../../state/workspaceState'

const ENGINES: readonly ChatEngine[] = ['claude', 'codex', 'opencode']

/** Phase C 之前对话列表为空；这里保留最小描述，接通后替换为 chat.list 结果。 */
export interface ChatListEntry {
  id: string
  engine: ChatEngine
  title: string
  pending?: boolean
}

export interface ChatColumnProps {
  deviceId: string
  projectPath: string
  projectName: string
  device: DeviceSummary | undefined
  width: number
  collapsed: boolean
  sidebarVisible: boolean
  chats: readonly ChatListEntry[]
  activeChatId: string | null
  onPatch: (patch: WorkspacePatch) => void
  onShowSidebar: () => void
  onNotice: (message: string) => void
}

/**
 * 项目工作区最左侧的对话列（§8.4）。
 *
 * Phase C 尚未接通：本组件不发起任何 chat.* 请求，只渲染头部切换器、占位消息区与
 * 老设备说明卡；新建/切换对话在线后替换为统一 ChatView。
 */
export function ChatColumn(props: ChatColumnProps): ReactNode {
  const [menuOpen, setMenuOpen] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const chatCapable = deviceCapAvailable(props.device, 'chat')
  const current = props.chats.find(chat => chat.id === props.activeChatId) ?? props.chats[0]

  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent): void => {
      if (menuRef.current?.contains(event.target as Node) === true) return
      setMenuOpen(false)
    }
    const escape = (event: KeyboardEvent): void => {
      if (event.key === 'Escape') setMenuOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', escape)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', escape)
    }
  }, [menuOpen])

  const engineItem = (engine: ChatEngine, where: 'menu' | 'empty'): ReactNode => {
    const installed = sessionKindAvailable(props.device, engine)
    const disabled = !chatCapable || !installed
    const title = !chatCapable
      ? CHAT_COLUMN_UI.needsUpdateGroup
      : installed
        ? undefined
        : CHAT_COLUMN_UI.notInstalled
    if (where === 'menu') {
      return (
        <button
          key={engine}
          type="button"
          role="menuitem"
          className="mi"
          disabled={disabled}
          title={title}
          onClick={() => {
            setMenuOpen(false)
            if (!disabled) props.onNotice(CHAT_COLUMN_UI.comingSoon)
          }}
        >
          <Icon name={engine} />
          {KIND_LABEL[engine]}
          {installed ? null : <small>{CHAT_COLUMN_UI.notInstalled}</small>}
        </button>
      )
    }
    return (
      <button
        key={engine}
        type="button"
        className="ecard"
        disabled={disabled}
        title={title}
        onClick={() => {
          if (!disabled) props.onNotice(CHAT_COLUMN_UI.comingSoon)
        }}
      >
        <Icon name={engine} />
        {KIND_LABEL[engine]}
        {installed ? null : <small>{CHAT_COLUMN_UI.notInstalled}</small>}
      </button>
    )
  }

  if (props.collapsed) {
    return (
      <aside className="chat-col rail" style={{ width: 36 }} aria-label={CHAT_COLUMN_UI.label}>
        {props.sidebarVisible ? null : (
          <button
            type="button"
            className="ib"
            title={CHAT_COLUMN_UI.label}
            aria-label="显示侧栏"
            onClick={props.onShowSidebar}
          >
            <Icon name="side" />
          </button>
        )}
        <button
          type="button"
          className="ib rail-expand"
          title={CHAT_COLUMN_UI.expand}
          aria-label={CHAT_COLUMN_UI.expand}
          onClick={() => props.onPatch({ layout: { chatCollapsed: false } })}
        >
          <Icon name={current?.engine ?? 'claude'} />
          {current?.pending === true ? (
            <span className="dot warn pulse rail-dot" aria-hidden="true" />
          ) : null}
        </button>
      </aside>
    )
  }

  const header = (
    <div className="chead">
      {props.sidebarVisible ? null : (
        <button
          type="button"
          className="ib"
          title="显示侧栏"
          aria-label="显示侧栏"
          onClick={props.onShowSidebar}
        >
          <Icon name="side" />
        </button>
      )}
      <div className="csw-wrap" ref={menuRef}>
        <button
          type="button"
          className="csw"
          data-chat-focus
          title={CHAT_COLUMN_UI.switchTitle}
          aria-haspopup="menu"
          aria-expanded={menuOpen}
          disabled={!chatCapable}
          onClick={() => setMenuOpen(open => !open)}
        >
          <Icon name={current?.engine ?? 'claude'} />
          <b>{current === undefined ? CHAT_COLUMN_UI.title : KIND_LABEL[current.engine]}</b>
          {current === undefined ? null : <span className="t">{current.title}</span>}
          <Icon name="chev" className={menuOpen ? 'chev open' : 'chev'} />
        </button>
        {menuOpen ? (
          <div className="menu cmenu" role="menu" aria-label={CHAT_COLUMN_UI.switchTitle}>
            {props.chats.length > 0 ? (
              <>
                <div className="mg">{CHAT_COLUMN_UI.projectChats}</div>
                {props.chats.map(chat => (
                  <button
                    key={chat.id}
                    type="button"
                    role="menuitem"
                    className={`mi${chat.id === current?.id ? ' on' : ''}`}
                    onClick={() => {
                      setMenuOpen(false)
                      props.onPatch({ activeChatId: chat.id })
                    }}
                  >
                    <Icon name={chat.engine} />
                    <span className="grow">{chat.title}</span>
                    {chat.pending === true ? <span className="dot warn pulse" /> : null}
                  </button>
                ))}
                <div className="msep" />
              </>
            ) : null}
            <div className="mg">
              {CHAT_COLUMN_UI.newInProject(props.projectName)}
            </div>
            {chatCapable ? (
              ENGINES.map(engine => engineItem(engine, 'menu'))
            ) : (
              <div className="mg muted">{CHAT_COLUMN_UI.needsUpdateGroup}</div>
            )}
          </div>
        ) : null}
      </div>
      <button
        type="button"
        className="ib"
        title={CHAT_COLUMN_UI.newChat}
        aria-label={CHAT_COLUMN_UI.newChat}
        disabled={!chatCapable}
        onClick={() => props.onNotice(CHAT_COLUMN_UI.comingSoon)}
      >
        <Icon name="plus" />
      </button>
      <button
        type="button"
        className="ib"
        title={CHAT_COLUMN_UI.collapse}
        aria-label={CHAT_COLUMN_UI.collapse}
        onClick={() => props.onPatch({ layout: { chatCollapsed: true } })}
      >
        <Icon name="collapse" />
      </button>
    </div>
  )

  let body: ReactNode
  if (!chatCapable) {
    // 目前还没有任何版本提供图形对话，不提示「更新」以免误导；Phase C 上线后改回按版本提示更新。
    body = (
      <div className="cempty">
        <div className="oldcard">
          <Icon name="claude" />
          <b>{CHAT_COLUMN_UI.comingSoon}</b>
          <p>{CHAT_COLUMN_UI.unavailableBody}</p>
        </div>
      </div>
    )
  } else if (props.chats.length === 0) {
    body = (
      <div className="cempty">
        <Icon name="claude" />
        <b>{CHAT_COLUMN_UI.emptyTitle}</b>
        <div className="ecards">{ENGINES.map(engine => engineItem(engine, 'empty'))}</div>
        <p>{CHAT_COLUMN_UI.emptyHint(props.projectPath)}</p>
      </div>
    )
  } else {
    body = (
      <div className="chat-placeholder">
        <Icon name={current?.engine ?? 'claude'} />
        <b>{CHAT_COLUMN_UI.comingSoon}</b>
        <p>{CHAT_COLUMN_UI.comingSoonBody}</p>
      </div>
    )
  }

  return (
    <aside
      className="chat-col"
      style={{ width: props.width }}
      aria-label={CHAT_COLUMN_UI.label}
      data-focus-region="chat"
    >
      {header}
      {body}
    </aside>
  )
}
