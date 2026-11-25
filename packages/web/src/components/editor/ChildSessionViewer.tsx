import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'

import type { ChatEngine } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { ScrollPane } from '../../layout'
import type { ChatItem } from '../../state/chatStore'
import { EmptyState, Notice, Spinner } from '../../ui'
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
  /** 当前项目根路径（用于缩短工具卡中的绝对路径）。 */
  cwd?: string
  deviceHome?: string
  onOpenDiff: (path: string) => void
  onOpenFile?: (path: string, line?: number) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}

/** 右侧展示区的只读子会话查看器：不占用主对话列，宽屏完整阅读子代理输入与结论。 */
export function ChildSessionViewer(props: ChildSessionViewerProps): ReactNode {
  const { connection, connectionOpen, deviceId, chatId, childRef, engine, running, refreshSeq } =
    props
  const [items, setItems] = useState<readonly ChatItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState(false)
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
      setItems([])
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
  }, [chatId, childRef, connection, connectionOpen, deviceId, refreshSeq, sessionKey])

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

  const lastItem = items[items.length - 1]
  const signature = `${sessionKey}:${items.length}:${lastItem !== undefined && 'text' in lastItem ? lastItem.text.length : 0}`

  return (
    <ScrollPane
      focusable
      ariaLabel="子会话记录"
      className="ed-child-view"
      scrollerClassName="ed-child-scroll"
      contentClassName="ed-child-body"
      stickyBottom={{
        key: sessionKey,
        initialPinned: running,
        signature,
        jumpLabel: CHAT_UI.jumpToBottom,
        jumpIcon: <Icon name="chev" className="chev dn" />,
      }}
    >
      {loading ? (
        <div className="cthinking">
          <Spinner size="sm" label={CHAT_UI.childLoading} />
        </div>
      ) : error ? (
        <Notice tone="err" role="status">
          {CHAT_UI.childFailed}
        </Notice>
      ) : items.length === 0 ? (
        <EmptyState icon="agent" description={CHAT_UI.childEmpty} />
      ) : (
        <MessageList
          items={items}
          engine={engine}
          {...(props.cwd === undefined ? {} : { cwd: props.cwd })}
          {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
          onOpenDiff={props.onOpenDiff}
          {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
          loadImage={props.loadImage}
          v3
        />
      )}
    </ScrollPane>
  )
}
