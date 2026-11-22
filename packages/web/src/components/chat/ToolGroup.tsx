import { useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatToolItem } from '../../state/chatStore'
import { ToolBlobOutput, type BlobLoader } from './ToolBlobOutput'
import { TOOL_STATUS_ICON, TOOL_STATUS_TEXT, toolStatusTone } from './ToolCard'
import {
  inferToolKind,
  parseExitCode,
  protocolToolKind,
  toolCommand,
  toolDetailLines,
  toolTarget,
  type ToolCardKind,
} from './toolKind'

function groupStatus(items: readonly ChatToolItem[]): ChatToolItem['status'] {
  if (items.some(item => item.status === 'running' || item.status === 'started')) return 'running'
  if (items.some(item => item.status === 'failed')) return 'failed'
  return 'succeeded'
}

function kindOf(item: ChatToolItem, v3: boolean): ToolCardKind {
  return (v3 ? protocolToolKind(item.toolKind) : undefined) ?? inferToolKind(item.name, item.summary)
}

function labelOf(kind: ToolCardKind): string {
  if (kind === 'shell') return CHAT_UI.toolShell
  if (kind === 'read') return CHAT_UI.toolRead
  return CHAT_UI.toolSearch
}

function targetOf(item: ChatToolItem, kind: ToolCardKind, v3: boolean): string {
  if (kind === 'shell') {
    const detail = v3 ? toolDetailLines(item.toolKind, item.detail) : undefined
    return detail?.[0]?.text ?? toolCommand(item) ?? item.summary
  }
  const detail = v3 ? toolDetailLines(item.toolKind, item.detail) : undefined
  return detail?.[0]?.text ?? toolTarget(item)
}

/** 连续运行命令 / 读文件 / 搜索调用的分组卡；单条调用仍走普通工具卡。 */
export function ToolGroup({
  items,
  v3 = false,
  showToolOutput = false,
  loadBlob,
}: {
  items: readonly ChatToolItem[]
  v3?: boolean
  showToolOutput?: boolean
  loadBlob?: BlobLoader
}): ReactNode {
  const [open, setOpen] = useState(false)
  const [expandedIds, setExpandedIds] = useState<Record<string, boolean>>({})
  let readCount = 0
  let searchCount = 0
  let shellCount = 0
  for (const item of items) {
    const kind = kindOf(item, v3)
    if (kind === 'read') readCount += 1
    else if (kind === 'shell') shellCount += 1
    else searchCount += 1
  }
  const status = groupStatus(items)
  const tone = toolStatusTone(status)
  const durationMs = items.reduce((sum, item) => sum + (item.durationMs ?? 0), 0)
  const statusLabel =
    durationMs > 0
      ? `${TOOL_STATUS_TEXT[status]} · ${CHAT_UI.toolSeconds(Math.max(1, Math.round(durationMs / 1000)))}`
      : TOOL_STATUS_TEXT[status]
  const groupIcon = shellCount > 0 && readCount === 0 && searchCount === 0 ? 'shell' : 'search'

  const toggleItem = (id: string): void => {
    setExpandedIds(current => ({ ...current, [id]: !current[id] }))
  }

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
        <Icon name={groupIcon} className="ctool-kind" />
        <span className="ctool-title">{CHAT_UI.toolGroupSummary(readCount, searchCount, shellCount)}</span>
        <span className="ctool-status">{statusLabel}</span>
        <Icon name="chev" className={open ? 'chev open' : 'chev'} />
      </button>
      {open ? (
        <div className="ctool-body">
          <div className="ctool-list">
            {items.map(item => {
              const kind = kindOf(item, v3)
              const target = targetOf(item, kind, v3)
              const output =
                showToolOutput && item.streamOutput !== undefined
                  ? `${item.output ?? ''}${item.streamOutput}`
                  : item.output
              const hasDetail =
                output !== undefined ||
                (v3 && item.outputRef !== undefined) ||
                (kind === 'shell' && target !== '')
              const itemOpen = expandedIds[item.id] === true
              const itemTone = toolStatusTone(item.status)
              const exitCode = kind === 'shell' ? parseExitCode(output, item.summary) : undefined
              return (
                <div className="ctool-li-wrap" key={item.id}>
                  <button
                    type="button"
                    className={`ctool-li ctool-li-btn${itemOpen ? ' open' : ''}`}
                    disabled={!hasDetail}
                    aria-expanded={hasDetail ? itemOpen : undefined}
                    onClick={() => toggleItem(item.id)}
                  >
                    <span className={`ctool-st spin-${itemTone}`} aria-hidden="true">
                      <Icon name={TOOL_STATUS_ICON[item.status]} />
                    </span>
                    <span className="ckind">{labelOf(kind)}</span>
                    <span className="p" title={target}>
                      {target}
                    </span>
                    {exitCode !== undefined && (item.status === 'succeeded' || item.status === 'failed') ? (
                      <span className="ctool-status">{CHAT_UI.toolExitCode(exitCode)}</span>
                    ) : null}
                    {hasDetail ? <Icon name="chev" className={itemOpen ? 'chev open' : 'chev'} /> : null}
                  </button>
                  {itemOpen && hasDetail ? (
                    <div className="ctool-li-detail">
                      {kind === 'shell' ? (
                        <pre className="cterm">
                          <span className="cmd">$</span> <span className="cterm-cmd">{target}</span>
                          {output === undefined || output === '' ? '' : `\n${output}`}
                        </pre>
                      ) : output !== undefined ? (
                        <div className="ctool-sec">
                          <pre>{output}</pre>
                        </div>
                      ) : null}
                      {v3 && item.outputRef !== undefined ? (
                        <ToolBlobOutput
                          blobRef={item.outputRef}
                          {...(loadBlob === undefined ? {} : { load: loadBlob })}
                        />
                      ) : null}
                    </div>
                  ) : null}
                </div>
              )
            })}
          </div>
        </div>
      ) : null}
    </div>
  )
}
