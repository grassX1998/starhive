import { useMemo, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatDiffItem } from '../../state/chatStore'

const PREVIEW_LINES = 12

interface PatchLine {
  text: string
  tone: 'add' | 'del' | 'meta' | 'same'
}

function patchLines(patch: string): PatchLine[] {
  return patch.split('\n').map(line => {
    if (line.startsWith('+++') || line.startsWith('---')) return { text: line, tone: 'meta' }
    if (line.startsWith('@@')) return { text: line, tone: 'meta' }
    if (line.startsWith('+')) return { text: line, tone: 'add' }
    if (line.startsWith('-')) return { text: line, tone: 'del' }
    return { text: line, tone: 'same' }
  })
}

/** 内联文件改动卡片；「在编辑器打开」交给项目工作区打开 Diff 子标签。 */
export function DiffPreviewCard({
  item,
  onOpen,
}: {
  item: ChatDiffItem
  onOpen?: (path: string) => void
}): ReactNode {
  const [expanded, setExpanded] = useState(false)
  const lines = useMemo(() => (item.patch === undefined ? [] : patchLines(item.patch)), [item.patch])
  const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES)
  const name = item.path.split('/').pop() ?? item.path
  return (
    <div className="cdiff">
      <div className="cdiff-head">
        <Icon name="diff" />
        <span className="cdiff-name" title={item.path}>
          {name}
        </span>
        <span className="cdiff-stat">
          <span className="add">+{item.added}</span>
          <span className="del">-{item.removed}</span>
        </span>
        <span className="grow" />
        {onOpen === undefined ? null : (
          <button type="button" className="btn sm" onClick={() => onOpen(item.path)}>
            <Icon name="out" />
            {CHAT_UI.diffOpen}
          </button>
        )}
      </div>
      {lines.length > 0 ? (
        <div className="cdiff-body">
          <pre>
            {shown.map((line, index) => (
              <div key={`${index}-${line.text.slice(0, 8)}`} className={`cdiff-line ${line.tone}`}>
                {line.text === '' ? ' ' : line.text}
              </div>
            ))}
          </pre>
          {lines.length > PREVIEW_LINES ? (
            <button
              type="button"
              className="cdiff-more"
              onClick={() => setExpanded(value => !value)}
            >
              {expanded ? CHAT_UI.diffCollapse : CHAT_UI.diffExpand}
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  )
}
