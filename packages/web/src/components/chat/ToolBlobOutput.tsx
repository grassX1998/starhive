import type { ChatBlobRef } from '@starhive/protocol'
import type { ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { AUTO_LOAD_MAX_BYTES, useLazyBlob } from './useLazyBlob'

export type BlobLoader = ((
  blobRef: ChatBlobRef,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
) => Promise<string>) & {
  peek?: (blobRef: ChatBlobRef) => string | undefined
}

function progressPercent(received: number, total: number): number {
  return total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0
}

/**
 * 工具卡的完整输出：默认按需点击加载，也可在用户展开卡片后对 ≤256 KiB 的输出开启 autoLoad；
 * 命中会话 blob 缓存时零 RPC 立即渲染。
 */
export function ToolBlobOutput({
  blobRef,
  load,
  autoLoad = false,
}: {
  blobRef: ChatBlobRef
  load?: BlobLoader
  autoLoad?: boolean
}): ReactNode {
  const shouldAutoLoad = autoLoad && blobRef.bytes <= AUTO_LOAD_MAX_BYTES
  const { status, start, cancel } = useLazyBlob(blobRef, load, shouldAutoLoad)

  if (status.state === 'ready') {
    // 与原型 shell 卡一致：输出区占满卡片整宽，不再另起左侧标签列。
    return (
      <div className="ctool-body ctool-blob-ready">
        <pre className="cterm">{status.text}</pre>
      </div>
    )
  }

  return (
    <div className="ctool-blob">
      {status.state === 'loading' ? (
        <>
          <span className="spin" aria-hidden="true" />
          <span className="grow">
            {CHAT_UI.toolOutputLoading(progressPercent(status.received, status.total))}
          </span>
          <button type="button" className="btn sm" onClick={cancel}>
            {CHAT_UI.toolOutputCancel}
          </button>
        </>
      ) : status.state === 'error' ? (
        <>
          <Icon name="alert" />
          <span className="grow">{CHAT_UI.toolOutputFailed}</span>
          <button type="button" className="btn sm" disabled={load === undefined} onClick={start}>
            {CHAT_UI.toolOutputRetry}
          </button>
        </>
      ) : (
        <>
          <Icon name="file" />
          <span className="grow">{CHAT_UI.toolOutputFull}</span>
          <button type="button" className="btn sm" disabled={load === undefined} onClick={start}>
            {CHAT_UI.toolOutputFull}
          </button>
        </>
      )}
    </div>
  )
}

/** 工具卡展开后的按需参数段：供 ToolCard 与 ToolGroup 共用。 */
export function ToolBlobSection({
  label,
  blobRef,
  load,
  autoLoad = true,
  loadLabel,
  failedLabel,
}: {
  label: string
  blobRef: ChatBlobRef
  load?: BlobLoader
  autoLoad?: boolean
  loadLabel: string
  failedLabel: string
}): ReactNode {
  const shouldAutoLoad = autoLoad && blobRef.bytes <= AUTO_LOAD_MAX_BYTES
  const { status, start, cancel } = useLazyBlob(blobRef, load, shouldAutoLoad)

  return (
    <div className="ctool-sec">
      <div className="ctool-label">{label}</div>
      {status.state === 'ready' ? (
        <pre>{status.text}</pre>
      ) : (
        <div className="ctool-blob">
          {status.state === 'loading' ? (
            <>
              <span className="spin" aria-hidden="true" />
              <span className="grow">
                {CHAT_UI.toolOutputLoading(progressPercent(status.received, status.total))}
              </span>
              <button type="button" className="btn sm" onClick={cancel}>
                {CHAT_UI.toolOutputCancel}
              </button>
            </>
          ) : status.state === 'error' ? (
            <>
              <Icon name="alert" />
              <span className="grow">{failedLabel}</span>
              <button type="button" className="btn sm" disabled={load === undefined} onClick={start}>
                {CHAT_UI.toolOutputRetry}
              </button>
            </>
          ) : (
            <>
              <Icon name="file" />
              <span className="grow">{loadLabel}</span>
              <button type="button" className="btn sm" disabled={load === undefined} onClick={start}>
                {loadLabel}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  )
}
