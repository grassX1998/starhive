import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'

import type { ChatEngine } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import type { ChatItem } from '../../state/chatStore'
import { CHILD_LIVE_REFRESH_MS, loadChildItems } from '../chat/chatCache'
import { MessageList } from '../chat/MessageList'

export interface ChildSessionViewerProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceId: string
  chatId: string
  childRef: string
  engine: ChatEngine
  /** 对应子代理是否仍在运行；运行中定时刷新，结束时补拉最后一次完整结论。 */
  running: boolean
  /** 外部点击「刷新」递增的序号。 */
  refreshSeq: number
  onOpenDiff: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}

const STICKY_BOTTOM_THRESHOLD_PX = 48

/** 右侧展示区的只读子会话查看器：不占用主对话列，宽屏完整阅读子代理输入与结论。 */
export function ChildSessionViewer(props: ChildSessionViewerProps): ReactNode {
  const { connection, connectionOpen, deviceId, chatId, childRef, engine, running, refreshSeq } =
    props
  const [items, setItems] = useState<readonly ChatItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
  const [showJumpBottom, setShowJumpBottom] = useState(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const pinnedRef = useRef(false)
  const wasRunningRef = useRef(false)
  const sessionKey = `${deviceId}:${chatId}:${childRef}`
  const prevKeyRef = useRef(sessionKey)

  const fetchHistory = useCallback(
    async (silent: boolean): Promise<boolean> => {
      if (connection === null || !connectionOpen) {
        if (!silent) {
          setLoading(false)
          setError(true)
        }
        return false
      }
      if (!silent) {
        setLoading(true)
        setError(false)
      }
      try {
        const next = await loadChildItems(connection, deviceId, chatId, childRef)
        setItems(next)
        setLoading(false)
        setError(false)
        return true
      } catch {
        if (!silent) {
          setItems([])
          setLoading(false)
          setError(true)
        }
        return false
      }
    },
    [chatId, childRef, connection, connectionOpen, deviceId],
  )

  // 切换子会话或手动点击刷新时立即拉取。
  useEffect(() => {
    let active = true
    const keyChanged = prevKeyRef.current !== sessionKey
    if (keyChanged) {
      prevKeyRef.current = sessionKey
      pinnedRef.current = running
      setItems([])
      setShowJumpBottom(false)
    }
    if (connection === null || !connectionOpen) {
      setLoading(false)
      setError(true)
      return () => {
        active = false
      }
    }
    setLoading(keyChanged || refreshSeq === 0)
    setError(false)
    void loadChildItems(connection, deviceId, chatId, childRef)
      .then(next => {
        if (!active) return
        setItems(next)
        setLoading(false)
        setError(false)
      })
      .catch(() => {
        if (!active) return
        if (keyChanged) setItems([])
        setLoading(false)
        setError(true)
      })
    return () => {
      active = false
    }
  }, [chatId, childRef, connection, connectionOpen, deviceId, refreshSeq, running, sessionKey])

  // 子代理运行中每 3 秒增量刷新；刚结束时再补拉一次最终结论。
  useEffect(() => {
    if (connection === null || !connectionOpen) return
    let cancelled = false
    if (!running) {
      if (wasRunningRef.current) {
        wasRunningRef.current = false
        void fetchHistory(true)
      }
      return () => {
        cancelled = true
      }
    }
    wasRunningRef.current = true
    let timer: ReturnType<typeof setTimeout> | undefined
    const schedule = (): void => {
      timer = setTimeout(() => {
        void fetchHistory(true).finally(() => {
          if (!cancelled) schedule()
        })
      }, CHILD_LIVE_REFRESH_MS)
    }
    schedule()
    return () => {
      cancelled = true
      if (timer !== undefined) clearTimeout(timer)
    }
  }, [connection, connectionOpen, fetchHistory, running])

  const lastText = items[items.length - 1]
  const signature = `${sessionKey}:${items.length}:${lastText !== undefined && 'text' in lastText ? lastText.text.length : 0}`

  useLayoutEffect(() => {
    const node = scrollRef.current
    if (node === null) return
    if (pinnedRef.current) {
      node.scrollTop = node.scrollHeight
    } else {
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight
      setShowJumpBottom(distance > STICKY_BOTTOM_THRESHOLD_PX && node.scrollHeight > node.clientHeight + 120)
    }
  }, [signature])

  const handleScroll = useCallback((): void => {
    const node = scrollRef.current
    if (node === null) return
    const distance = node.scrollHeight - node.scrollTop - node.clientHeight
    const nearBottom = distance <= STICKY_BOTTOM_THRESHOLD_PX
    pinnedRef.current = nearBottom
    setShowJumpBottom(!nearBottom && node.scrollHeight > node.clientHeight + 120)
  }, [])

  const jumpToBottom = useCallback((): void => {
    const node = scrollRef.current
    pinnedRef.current = true
    setShowJumpBottom(false)
    if (node !== null) node.scrollTop = node.scrollHeight
  }, [])

  return (
    <div className="ed-child-view">
      <div className="ed-child-scroll" ref={scrollRef} onScroll={handleScroll}>
        <div className="ed-child-body">
          {loading ? (
            <div className="cthinking" role="status">
              <span className="spin" aria-hidden="true" />
              {CHAT_UI.childLoading}
            </div>
          ) : error ? (
            <div className="cnotice error" role="status">
              {CHAT_UI.childFailed}
            </div>
          ) : items.length === 0 ? (
            <div className="ed-placeholder">
              <Icon name="agent" />
              <p>{CHAT_UI.childEmpty}</p>
            </div>
          ) : (
            <MessageList
              items={items}
              engine={engine}
              onOpenDiff={props.onOpenDiff}
              {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
              loadImage={props.loadImage}
              v3
            />
          )}
        </div>
      </div>
      {showJumpBottom ? (
        <button
          type="button"
          className="btn sm cscroll-bottom"
          aria-label={CHAT_UI.jumpToBottom}
          onClick={jumpToBottom}
        >
          <Icon name="chev" className="chev dn" />
          {CHAT_UI.jumpToBottom}
        </button>
      ) : null}
    </div>
  )
}
