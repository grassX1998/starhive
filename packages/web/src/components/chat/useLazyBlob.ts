import type { ChatBlobRef } from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState } from 'react'

export type BlobLoader = ((
  blobRef: ChatBlobRef,
  onProgress: (received: number, total: number) => void,
  signal: AbortSignal,
) => Promise<string>) & {
  peek?: (blobRef: ChatBlobRef) => string | undefined
}

export const AUTO_LOAD_MAX_BYTES = 256 * 1024

export type LazyBlobStatus =
  | { state: 'idle' }
  | { state: 'loading'; received: number; total: number }
  | { state: 'ready'; text: string }
  | { state: 'error' }

/**
 * 复用的 Blob 按需加载状态机：
 * - 先同步查询 `load.peek(blobRef)` 命中 LRU 缓存时免 RPC 直接 ready；
 * - 仅在 `autoStart` 为 true 或手动调用 `start()` 时发起加载，卸载或切换 blobId 时自动 abort；
 * - 用户手动取消后保持 `idle`，直到再次点击触发加载或切换条目。
 */
export function useLazyBlob(
  blobRef: ChatBlobRef | undefined,
  load: BlobLoader | undefined,
  autoStart: boolean,
): {
  status: LazyBlobStatus
  start: () => void
  cancel: () => void
} {
  const cached = blobRef === undefined ? undefined : load?.peek?.(blobRef)
  const [status, setStatus] = useState<LazyBlobStatus>(() =>
    cached === undefined ? { state: 'idle' } : { state: 'ready', text: cached },
  )
  const controllerRef = useRef<AbortController | null>(null)
  const mountedRef = useRef(true)
  const cancelledRef = useRef(false)

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      controllerRef.current?.abort()
      controllerRef.current = null
    }
  }, [])

  useEffect(() => {
    controllerRef.current?.abort()
    controllerRef.current = null
    cancelledRef.current = false
    const hit = blobRef === undefined ? undefined : load?.peek?.(blobRef)
    setStatus(hit === undefined ? { state: 'idle' } : { state: 'ready', text: hit })
  }, [blobRef?.blobId, load])

  const start = useCallback((): void => {
    if (blobRef === undefined || load === undefined) return
    cancelledRef.current = false
    const hit = load.peek?.(blobRef)
    if (hit !== undefined) {
      setStatus({ state: 'ready', text: hit })
      return
    }
    controllerRef.current?.abort()
    const next = new AbortController()
    controllerRef.current = next
    setStatus({ state: 'loading', received: 0, total: blobRef.bytes })
    void load(
      blobRef,
      (received, total) => {
        if (mountedRef.current && controllerRef.current === next) {
          setStatus({ state: 'loading', received, total })
        }
      },
      next.signal,
    ).then(
      text => {
        if (mountedRef.current && controllerRef.current === next) {
          controllerRef.current = null
          setStatus({ state: 'ready', text })
        }
      },
      (error: unknown) => {
        if (!mountedRef.current || controllerRef.current !== next) return
        controllerRef.current = null
        if (error instanceof Error && error.name === 'AbortError') {
          setStatus({ state: 'idle' })
          return
        }
        setStatus({ state: 'error' })
      },
    )
  }, [blobRef, load])

  const cancel = useCallback((): void => {
    cancelledRef.current = true
    controllerRef.current?.abort()
    controllerRef.current = null
    setStatus({ state: 'idle' })
  }, [])

  useEffect(() => {
    if (!autoStart) {
      cancelledRef.current = false
      return
    }
    if (blobRef === undefined || load === undefined || cancelledRef.current) return
    if (status.state !== 'idle') return
    start()
  }, [autoStart, blobRef, load, start, status.state])

  return { status, start, cancel }
}
