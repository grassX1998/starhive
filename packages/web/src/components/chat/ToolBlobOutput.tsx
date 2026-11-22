import type { ChatBlobRef } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'

export type BlobLoader = (
  blobRef: ChatBlobRef,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
) => Promise<string>

type BlobState =
  | { state: 'idle' }
  | { state: 'loading'; received: number; total: number }
  | { state: 'ready'; text: string }
  | { state: 'error' }

/**
 * 工具卡的完整输出：默认不拉取，点击后按块读取（≤512 KiB/块），
 * 显示进度并可取消。取消只停止本窗口，不影响设备上的任务。
 */
export function ToolBlobOutput({
  blobRef,
  load,
}: {
  blobRef: ChatBlobRef
  load?: BlobLoader
}): ReactNode {
  const [status, setStatus] = useState<BlobState>({ state: 'idle' })
  const controller = useRef<AbortController | null>(null)
  const mounted = useRef(true)

  useEffect(() => {
    return () => {
      mounted.current = false
      controller.current?.abort()
    }
  }, [])

  const start = (): void => {
    if (load === undefined) return
    controller.current?.abort()
    const next = new AbortController()
    controller.current = next
    setStatus({ state: 'loading', received: 0, total: blobRef.bytes })
    void load(
      blobRef,
      (received, total) => {
        if (mounted.current && controller.current === next) {
          setStatus({ state: 'loading', received, total })
        }
      },
      next.signal,
    ).then(
      text => {
        if (mounted.current && controller.current === next) setStatus({ state: 'ready', text })
      },
      (error: unknown) => {
        if (!mounted.current || controller.current !== next) return
        if (error instanceof Error && error.name === 'AbortError') {
          setStatus({ state: 'idle' })
          return
        }
        setStatus({ state: 'error' })
      },
    )
  }

  const cancel = (): void => {
    controller.current?.abort()
    controller.current = null
    setStatus({ state: 'idle' })
  }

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
            {CHAT_UI.toolOutputLoading(
              status.total > 0 ? Math.min(100, Math.round((status.received / status.total) * 100)) : 0,
            )}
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
