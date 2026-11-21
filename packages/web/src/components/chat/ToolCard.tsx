import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chatStore'

const STATUS_ICON = {
  started: 'refresh',
  running: 'refresh',
  succeeded: 'check',
  failed: 'x',
} as const

const STATUS_TEXT = {
  started: CHAT_UI.toolStarted,
  running: CHAT_UI.toolRunning,
  succeeded: CHAT_UI.toolSucceeded,
  failed: CHAT_UI.toolFailed,
} as const

/** 工具调用卡片：默认折叠为一行去技术化摘要，点击展开参数与输出。 */
export function ToolCard({ item }: { item: ChatToolItem }): ReactNode {
  const [open, setOpen] = useState(false)
  const hasDetail = item.input !== undefined || item.output !== undefined
  const statusTone =
    item.status === 'succeeded'
      ? 'ok'
      : item.status === 'failed'
        ? 'err'
        : item.status === 'running' || item.status === 'started'
          ? 'run'
          : 'idle'
  return (
    <div className={`ctool${open ? ' open' : ''}`}>
      <button
        type="button"
        className="ctool-head"
        aria-expanded={open}
        disabled={!hasDetail}
        onClick={() => setOpen(value => !value)}
      >
        <span className={`ctool-st spin-${statusTone}`} aria-hidden="true">
          <Icon name={STATUS_ICON[item.status]} />
        </span>
        <span className="ctool-title" title={item.summary}>
          {item.summary}
        </span>
        <span className="ctool-status">{STATUS_TEXT[item.status]}</span>
        {hasDetail ? <Icon name="chev" className={open ? 'chev open' : 'chev'} /> : null}
      </button>
      {open && hasDetail ? (
        <div className="ctool-body">
          {item.input === undefined ? null : (
            <div className="ctool-sec">
              <div className="ctool-label">{CHAT_UI.toolParams}</div>
              <pre>{item.input}</pre>
            </div>
          )}
          {item.output === undefined ? null : (
            <div className="ctool-sec">
              <div className="ctool-label">{CHAT_UI.toolOutput}</div>
              <pre>{item.output}</pre>
            </div>
          )}
        </div>
      ) : null}
    </div>
  )
}
