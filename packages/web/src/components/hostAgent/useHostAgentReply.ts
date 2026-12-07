import type {
  HostAgentReplyContext,
  HostAgentTaskRef,
  HostAgentTranscriptEntry,
} from '@starhive/protocol'
import { useCallback, useEffect, useRef, useState, type RefObject } from 'react'

function excerptOfEntry(entry: HostAgentTranscriptEntry): string {
  const raw =
    entry.kind === 'user'
      ? entry.text
      : entry.kind === 'assistant'
        ? entry.text
        : entry.kind === 'system_event'
          ? entry.summary
          : entry.message
  const collapsed = raw.replace(/\s+/g, ' ').trim()
  return collapsed.length <= 200 ? collapsed : `${collapsed.slice(0, 199)}…`
}

export interface UseHostAgentReplyOptions {
  viewKey: string
  listRef: RefObject<HTMLDivElement | null>
  composerRef: RefObject<HTMLTextAreaElement | null>
  loadHistoryAround: (seq: number) => Promise<boolean>
  externalReply?: { replyTo: HostAgentReplyContext; seq: number } | null
  externalJumpSeq?: { seq: number; nonce: number } | null
}

/**
 * Host Agent 引用回复与消息回溯定位控制器：
 * - 统一承接消息流内「↩ 回复」、顶部待确认锚点条「快速回复」与右侧控制面板「引用回复」；
 * - 支持跨历史分页加载（`loadHistoryAround`）后平滑滚动至目标 `seq` 并脉冲高亮。
 */
export function useHostAgentReply(opts: UseHostAgentReplyOptions) {
  const { viewKey, listRef, composerRef, loadHistoryAround, externalReply, externalJumpSeq } = opts
  const [replyTo, setReplyTo] = useState<HostAgentReplyContext | null>(null)
  const [highlightedSeq, setHighlightedSeq] = useState<number | null>(null)
  const highlightTimerRef = useRef<number | null>(null)
  const lastExtReplySeqRef = useRef(0)
  const lastExtJumpNonceRef = useRef(0)

  useEffect(() => {
    setReplyTo(null)
    setHighlightedSeq(null)
  }, [viewKey])

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
    }
  }, [])

  const focusComposer = useCallback(() => {
    window.setTimeout(() => composerRef.current?.focus(), 20)
  }, [composerRef])

  const startReply = useCallback(
    (next: HostAgentReplyContext) => {
      setReplyTo(next)
      focusComposer()
    },
    [focusComposer],
  )

  const replyToEntry = useCallback(
    (entry: HostAgentTranscriptEntry, taskRef?: HostAgentTaskRef) => {
      const quotedRole =
        entry.kind === 'user' || entry.kind === 'system_event' ? entry.kind : 'assistant'
      startReply({
        replyToSeq: entry.seq,
        quotedExcerpt: excerptOfEntry(entry),
        quotedRole,
        ...(taskRef !== undefined ? { taskRef } : {}),
      })
    },
    [startReply],
  )

  const changeReplyTask = useCallback((taskRef: HostAgentTaskRef | undefined) => {
    setReplyTo(prev => {
      if (prev === null) return null
      if (taskRef === undefined) {
        const { taskRef: _old, ...rest } = prev
        return rest
      }
      return { ...prev, taskRef }
    })
  }, [])

  const clearReply = useCallback(() => setReplyTo(null), [])

  const jumpToSeq = useCallback(
    async (seq: number): Promise<void> => {
      const scrollAndFlash = (): boolean => {
        const container = listRef.current
        if (container === null) return false
        const target = container.querySelector<HTMLElement>(`[data-entry-seq="${seq}"]`)
        if (target === null) return false
        target.scrollIntoView({ behavior: 'smooth', block: 'center' })
        setHighlightedSeq(seq)
        if (highlightTimerRef.current !== null) window.clearTimeout(highlightTimerRef.current)
        highlightTimerRef.current = window.setTimeout(() => {
          setHighlightedSeq(null)
          highlightTimerRef.current = null
        }, 2000)
        return true
      }

      if (scrollAndFlash()) return
      const loaded = await loadHistoryAround(seq)
      if (!loaded) return
      window.setTimeout(() => {
        scrollAndFlash()
      }, 60)
    },
    [listRef, loadHistoryAround],
  )

  useEffect(() => {
    if (externalReply && externalReply.seq !== lastExtReplySeqRef.current) {
      lastExtReplySeqRef.current = externalReply.seq
      startReply(externalReply.replyTo)
    }
  }, [externalReply, startReply])

  useEffect(() => {
    if (externalJumpSeq && externalJumpSeq.nonce !== lastExtJumpNonceRef.current) {
      lastExtJumpNonceRef.current = externalJumpSeq.nonce
      void jumpToSeq(externalJumpSeq.seq)
    }
  }, [externalJumpSeq, jumpToSeq])

  return {
    replyTo,
    highlightedSeq,
    startReply,
    replyToEntry,
    changeReplyTask,
    clearReply,
    jumpToSeq,
  }
}
