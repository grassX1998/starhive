import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'

import type { ChatCatalogFeature, ChatEngine } from '@starhive/protocol'

import type { UiConnection } from '../../conn/UiConnection'
import { CHAT_UI } from '../../copy'
import { Icon } from '../../icons'
import { ScrollPane } from '../../layout'
import type { ChatItem } from '../../state/chatStore'
import { EmptyState, Notice, Spinner, Button } from '../../ui'
import { createSessionBlobLoader } from '../chat/chatBlobCache'
import {
  CHILD_LIVE_REFRESH_MS,
  describeChildHistoryError,
  loadChildItems,
} from '../chat/chatCache'
import { MessageList } from '../chat/MessageList'

/** 子会话渲染启用的 chat.v3 展示能力集，与主对话 MessageList 保持一致。 */
const CHILD_VIEW_FEATURES: ReadonlySet<ChatCatalogFeature> = new Set([
  'subagents',
  'toolOutput',
  'childHistory',
  'reasoningEnd',
  'compaction',
])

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
  onOpenChildSession?: (childRef: string, title: string) => void
  loadImage?: (path: string, mimeType: string) => Promise<string>
}

/** 右侧展示区的只读子会话查看器：不占用主对话列，宽屏完整阅读子代理输入与结论。 */
export function ChildSessionViewer(props: ChildSessionViewerProps): ReactNode {
  const { connection, connectionOpen, deviceId, chatId, childRef, engine, running, refreshSeq } =
    props
  const [items, setItems] = useState<readonly ChatItem[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  const itemsCountRef = useRef(0)
  itemsCountRef.current = items.length
  const wasRunningRef = useRef(false)
  const sessionKey = `${deviceId}:${chatId}:${childRef}`
  const prevKeyRef = useRef(sessionKey)

  const fetchHistory = useCallback(
    async (silent: boolean): Promise<boolean> => {
      if (connection === null || !connectionOpen) {
        if (!silent) {
          setLoading(false)
          setError('连接已断开，重连后可刷新查看子会话')
        }
        return false
      }
      if (!silent) {
        setLoading(true)
        setError(null)
      }
      try {
        const next = await loadChildItems(connection, deviceId, chatId, childRef, engine)
        setItems(next)
        setLoading(false)
        setError(null)
        return true
      } catch (err: unknown) {
        if (!silent) {
          setItems([])
          setLoading(false)
          setError(describeChildHistoryError(err))
        }
        return false
      }
    },
    [chatId, childRef, connection, connectionOpen, deviceId, engine],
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
      setError('连接已断开，重连后可刷新查看子会话')
      return () => {
        active = false
      }
    }
    setLoading(keyChanged || refreshSeq === 0 || itemsCountRef.current === 0)
    setError(null)
    void loadChildItems(connection, deviceId, chatId, childRef, engine)
      .then(next => {
        if (!active) return
        setItems(next)
        setLoading(false)
        setError(null)
      })
      .catch((err: unknown) => {
        if (!active) return
        if (keyChanged) setItems([])
        setLoading(false)
        setError(describeChildHistoryError(err))
      })
    return () => {
      active = false
    }
  }, [chatId, childRef, connection, connectionOpen, deviceId, engine, refreshSeq, sessionKey])

  const hasActiveTail = items.some(
    item =>
      (item.kind === 'tool' && (item.status === 'running' || item.status === 'started')) ||
      ((item.kind === 'assistant' || item.kind === 'reasoning') && item.draft),
  )
  /** 支持下钻孙子代理：即便父对话快照未收录其 running 状态，若子会话内仍有活跃工具/草稿也持续轮询。 */
  const effectiveRunning = running || hasActiveTail

  // 子代理运行中每 3 秒增量刷新；刚结束时再补拉一次最终结论。
  useEffect(() => {
    if (connection === null || !connectionOpen) return
    let cancelled = false
    if (!effectiveRunning) {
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
  }, [connection, connectionOpen, fetchHistory, effectiveRunning])

  const loadBlob = useMemo(
    () => createSessionBlobLoader(connection, deviceId, chatId),
    [chatId, connection, deviceId],
  )

  const lastItem = items[items.length - 1]
  const lastDigest =
    lastItem === undefined
      ? ''
      : lastItem.kind === 'tool'
        ? `${lastItem.toolId}:${lastItem.status}:${lastItem.output?.length ?? 0}`
        : 'text' in lastItem
          ? `${lastItem.kind}:${lastItem.text.length}`
          : lastItem.kind
  const showLiveFoot = effectiveRunning && items.length > 0 && !hasActiveTail
  const signature = `${sessionKey}:${items.length}:${lastDigest}:${showLiveFoot ? 1 : 0}`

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
      ) : error !== null ? (
        <Notice
          tone="err"
          role="status"
          actions={
            <Button size="sm" disabled={!connectionOpen} onClick={() => void fetchHistory(false)}>
              重试
            </Button>
          }
        >
          {error}
        </Notice>
      ) : items.length === 0 ? (
        running ? (
          <div className="cthinking">
            <Spinner size="sm" label={CHAT_UI.thinking} />
          </div>
        ) : (
          <EmptyState icon="agent" description={CHAT_UI.childEmpty} />
        )
      ) : (
        <>
          <MessageList
            items={items}
            engine={engine}
            {...(props.cwd === undefined ? {} : { cwd: props.cwd })}
            {...(props.deviceHome === undefined ? {} : { deviceHome: props.deviceHome })}
            onOpenDiff={props.onOpenDiff}
            {...(props.onOpenFile === undefined ? {} : { onOpenFile: props.onOpenFile })}
            {...(props.onOpenChildSession === undefined
              ? {}
              : { onOpenChildSession: props.onOpenChildSession })}
            loadImage={props.loadImage}
            loadBlob={loadBlob}
            v3
            features={CHILD_VIEW_FEATURES}
          />
          {showLiveFoot ? (
            <div className="cthinking ed-child-live-foot" role="status">
              <Spinner size="sm" label={CHAT_UI.thinking} />
            </div>
          ) : null}
        </>
      )}
    </ScrollPane>
  )
}
