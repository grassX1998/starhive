import { useEffect, useRef } from 'react'

import type { ConnectionEvent } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'

/**
 * 订阅与当前 Mission 及关联阶段任务相关的实时事件并防抖触发刷新。
 */
export function useMissionLiveRefresh(params: {
  connection: UiConnection | null
  ready: boolean
  deviceId: string
  chatId: string
  stageChatIds: readonly (string | undefined)[]
  onRefresh: () => Promise<void>
}): void {
  const { connection, ready, deviceId, chatId, stageChatIds, onRefresh } = params
  const refreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const trackedChatIdsRef = useRef<Set<string>>(new Set([chatId]))

  useEffect(() => {
    const ids = new Set<string>([chatId])
    for (const id of stageChatIds) {
      if (id !== undefined) ids.add(id)
    }
    trackedChatIdsRef.current = ids
  }, [chatId, stageChatIds])

  useEffect(() => {
    if (!ready || connection === null || typeof connection.subscribe !== 'function') return
    const scheduleRefresh = (): void => {
      if (refreshTimerRef.current !== null) clearTimeout(refreshTimerRef.current)
      refreshTimerRef.current = setTimeout(() => {
        refreshTimerRef.current = null
        void onRefresh()
      }, 180)
    }
    const unsub = connection.subscribe((event: ConnectionEvent) => {
      if (event.type === 'chats-changed' && event.deviceId === deviceId) {
        scheduleRefresh()
        return
      }
      if (
        event.type === 'task-remote-status' &&
        event.deviceId === deviceId &&
        trackedChatIdsRef.current.has(event.chatId)
      ) {
        scheduleRefresh()
        return
      }
      if (
        event.type === 'chat-event' &&
        event.deviceId === deviceId &&
        trackedChatIdsRef.current.has(event.chatId)
      ) {
        const t = event.event.type
        if (
          t === 'turn_state' ||
          t === 'approval_req' ||
          t === 'approval_res' ||
          t === 'question_req' ||
          t === 'question_res' ||
          t === 'error'
        ) {
          scheduleRefresh()
        }
        return
      }
      if (
        (event.type === 'bot-event' && event.event.type === 'state_board') ||
        (event.type === 'host-agent-event' &&
          event.deviceId === deviceId &&
          event.event.type === 'state_board')
      ) {
        scheduleRefresh()
      }
    })
    return () => {
      unsub()
      if (refreshTimerRef.current !== null) {
        clearTimeout(refreshTimerRef.current)
        refreshTimerRef.current = null
      }
    }
  }, [connection, deviceId, onRefresh, ready])
}
