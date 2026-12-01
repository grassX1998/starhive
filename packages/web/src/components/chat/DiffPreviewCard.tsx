import { useMemo, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatDiffItem } from '../../state/chatStore'
import type { BlobLoader } from './ToolBlobOutput'
import { parseUnifiedDiff } from '../../lib/unifiedDiff'
import { AUTO_LOAD_MAX_BYTES, useLazyBlob } from './useLazyBlob'

const PREVIEW_LINES = 12

/**
 * 内联文件改动卡片；「在编辑器打开」交给项目工作区打开 Diff 子标签。
 * 协议启用 `chat.lazy.v1` 后，`patch` 退化为 `patchRef`，独立卡片默认折叠、
 * 仅在点击展开（或所属 ToolGroup 条目已由用户点开且 ≤256 KiB）时才拉取 patch。
 */
export function DiffPreviewCard({
  item,
  onOpen,
  loadBlob,
  autoLoad = false,
}: {
  item: ChatDiffItem
  onOpen?: (path: string) => void
  loadBlob?: BlobLoader
  autoLoad?: boolean
}): ReactNode {
  const needsBlob = item.patch === undefined && item.patchRef !== undefined
  const shouldOpenInitially =
    needsBlob &&
    item.patchRef !== undefined &&
    autoLoad &&
    (item.patchRef.bytes <= AUTO_LOAD_MAX_BYTES || loadBlob?.peek?.(item.patchRef) !== undefined)

  const [lazyOpen, setLazyOpen] = useState(shouldOpenInitially)
  const [expanded, setExpanded] = useState(false)
  const { status, start } = useLazyBlob(
    needsBlob ? item.patchRef : undefined,
    loadBlob,
    needsBlob && lazyOpen,
  )

  const effectivePatch = item.patch ?? (status.state === 'ready' ? status.text : undefined)
  const lines = useMemo(
    () => (effectivePatch === undefined ? [] : parseUnifiedDiff(effectivePatch)),
    [effectivePatch],
  )
  const shown = expanded ? lines : lines.slice(0, PREVIEW_LINES)
  const name = item.path.split('/').pop() ?? item.path
  const pct =
    status.state === 'loading' && status.total > 0
      ? Math.min(100, Math.round((status.received / status.total) * 100))
      : 0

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
        {needsBlob ? (
          <button
            type="button"
            className="btn sm"
            aria-expanded={lazyOpen}
            disabled={loadBlob === undefined && !lazyOpen}
            onClick={() => setLazyOpen(value => !value)}
          >
            <Icon name="chev" className={lazyOpen ? 'chev open' : 'chev'} />
            {lazyOpen ? CHAT_UI.diffCollapse : CHAT_UI.diffLoad}
          </button>
        ) : null}
        {onOpen === undefined ? null : (
          <button type="button" className="btn sm" onClick={() => onOpen(item.path)}>
            <Icon name="out" />
            {CHAT_UI.diffOpen}
          </button>
        )}
      </div>
      {needsBlob && lazyOpen && status.state !== 'ready' ? (
        <div className="cdiff-body">
          {status.state === 'error' ? (
            <div className="ctool-blob">
              <Icon name="alert" />
              <span className="grow">{CHAT_UI.diffLoadFailed}</span>
              <button
                type="button"
                className="btn sm"
                disabled={loadBlob === undefined}
                onClick={start}
              >
                {CHAT_UI.toolOutputRetry}
              </button>
            </div>
          ) : (
            <div className="ctool-blob">
              <span className="spin" aria-hidden="true" />
              <span className="grow">{CHAT_UI.diffLoading(pct)}</span>
            </div>
          )}
        </div>
      ) : lines.length > 0 && (!needsBlob || lazyOpen) ? (
        <div className="cdiff-body">
          <pre>
            {shown.map((line, index) => (
              <div key={`${index}-${line.raw.slice(0, 8)}`} className={`cdiff-line ${line.kind}`}>
                {line.raw === '' ? ' ' : line.raw}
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
