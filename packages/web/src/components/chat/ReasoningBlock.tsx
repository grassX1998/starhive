import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

/**
 * 思考块。`durationMs` 是协议 `reasoning.durationMs` 的占位；
 * 协议到位前由 MessageList 按增量到达时间估算。没有正文时只显示标签、不可展开。
 */
export function ReasoningBlock({
  text,
  draft,
  durationMs,
}: {
  text: string
  draft: boolean
  durationMs?: number
}): ReactNode {
  const [open, setOpen] = useState(false)
  const hasText = text.trim() !== ''

  if (draft) {
    return (
      <div className="creason">
        <span className="creason-h">
          <span className="spin" aria-hidden="true" />
          {CHAT_UI.thinking}
        </span>
      </div>
    )
  }

  const seconds = durationMs === undefined ? undefined : Math.max(1, Math.round(durationMs / 1000))
  const label = seconds === undefined ? CHAT_UI.reasoning : CHAT_UI.reasoned(seconds)

  if (!hasText) {
    return (
      <div className="creason">
        <span className="creason-h">{label}</span>
      </div>
    )
  }

  return (
    <div className="creason">
      <button
        type="button"
        className="creason-h"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <Icon name="info" />
        <span className="creason-label">{label}</span>
        <span className="ccode-grow" />
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? <div className="creason-body">{text}</div> : null}
    </div>
  )
}
