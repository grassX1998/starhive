import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chatStore'
import { TOOL_STATUS_ICON, TOOL_STATUS_TEXT, toolStatusTone } from './ToolCard'
import { inferToolKind, protocolToolKind, toolDetailLines, toolTarget, type ToolCardKind } from './toolKind'

function groupStatus(items: readonly ChatToolItem[]): ChatToolItem['status'] {
  if (items.some(item => item.status === 'running' || item.status === 'started')) return 'running'
  if (items.some(item => item.status === 'failed')) return 'failed'
  return 'succeeded'
}

function kindOf(item: ChatToolItem, v3: boolean): ToolCardKind {
  return (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
}

function targetOf(item: ChatToolItem, v3: boolean): string {
  const detail = v3 ? toolDetailLines(item.toolKind, item.detail) : undefined
  return detail?.[0]?.text ?? toolTarget(item)
}

/** 连续读文件 / 搜索调用的分组卡；单条调用仍走普通工具卡。 */
export function ToolGroup({
  items,
  v3 = false,
}: {
  items: readonly ChatToolItem[]
  v3?: boolean
}): ReactNode {
  const [open, setOpen] = useState(false)
  const readCount = items.filter(item => kindOf(item, v3) === 'read').length
  const searchCount = items.length - readCount
  const status = groupStatus(items)
  const tone = toolStatusTone(status)
  const durationMs = items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
  const statusLabel =
    durationMs > 0
      ? `${TOOL_STATUS_TEXT[status]} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
      : TOOL_STATUS_TEXT[status]

  return (
    <div className={`ctool ctool-group${open ? ' open' : ''}`}>
      <button
        type="button"
        className="ctool-head"
        aria-expanded={open}
        onClick={() => setOpen(value => !value)}
      >
        <span className={`ctool-st spin-${tone}`} aria-hidden="true">
          <Icon name={TOOL_STATUS_ICON[status]} />
        </span>
        <Icon name="search" className="ctool-kind" />
        <span className="ctool-title">{CHAT_UI.toolGroupSummary(readCount, searchCount)}</span>
        <span className="ctool-status">{statusLabel}</span>
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        <div className="ctool-body">
          <div className="ctool-list">
            {items.map(item => {
              const kind = kindOf(item, v3)
              return (
                <div className="ctool-li" key={item.id}>
                  <span className="ckind">{kind === 'read' ? CHAT_UI.toolRead : CHAT_UI.toolSearch}</span>
                  <span className="p" title={targetOf(item, v3)}>
                    {targetOf(item, v3)}
                  </span>
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
