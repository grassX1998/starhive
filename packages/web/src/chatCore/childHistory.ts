import { DEFAULT_ENGINE, type ChatEngine, type ChatStreamEvent } from '@starhive/protocol'

import { ConnectionError } from '../conn/types'
import type { UiConnection } from '../conn/UiConnection'
import { CHAT_UI } from '../copy'
import { foldChatStreamEvents, type ChatItem } from '../state/chatStore'

/** 子会话下钻：父工具卡仍在运行时重新拉取子会话历史的间隔。 */
export const CHILD_LIVE_REFRESH_MS = 3_000
/** 子会话历史最多跟随的页数（单页同时受条数与帧字节预算约束）。 */
const CHILD_HISTORY_MAX_PAGES = 40

/** 拉取子会话历史（跟随 nextCursor 分页）并映射为与主对话一致的消息项。 */
export async function loadChildItems(
  connection: UiConnection,
  deviceId: string,
  chatId: string,
  childRef: string,
  engine: ChatEngine = DEFAULT_ENGINE,
): Promise<ChatItem[]> {
  const fallbackItems: ChatItem[] = []
  const streamEvents: ChatStreamEvent[] = []
  let hasStructuredEvents = false
  let cursor: string | undefined
  for (let page = 0; page < CHILD_HISTORY_MAX_PAGES; page += 1) {
    const result = await connection.chatChildHistory(deviceId, chatId, {
      childRef,
      ...(cursor === undefined ? {} : { cursor }),
    })
    if (result.events !== undefined) {
      hasStructuredEvents = true
      streamEvents.push(...result.events)
    }
    for (const msg of result.messages) {
      const hasAttachments = msg.attachments !== undefined && msg.attachments.length > 0
      if (msg.text.trim() === '' && !hasAttachments) continue
      const idx = fallbackItems.length
      fallbackItems.push(
        msg.role === 'user'
          ? {
              kind: 'user',
              id: msg.id || `cuser-${idx}`,
              text: msg.text,
              at: msg.at,
              ...(msg.attachments === undefined ? {} : { attachments: msg.attachments }),
            }
          : {
              kind: 'assistant',
              id: msg.id || `casst-${idx}`,
              text: msg.text,
              at: msg.at,
              draft: false,
            },
      )
    }
    cursor = result.nextCursor
    if (cursor === undefined) break
  }
  if (hasStructuredEvents && streamEvents.length > 0) {
    return foldChatStreamEvents(streamEvents, engine)
  }
  return fallbackItems
}

/** 将子会话历史拉取失败映射为面向用户的明确提示，避免吞掉具体原因。 */
export function describeChildHistoryError(error: unknown): string {
  if (error instanceof ConnectionError) {
    if (error.code === 'UNSUPPORTED_BY_DEVICE' || error.code === 'PROTOCOL_UNSUPPORTED') {
      return '当前设备或引擎版本不支持查看子会话，请更新设备 broker 后重试'
    }
    if (error.code === 'BROKER_DISCONNECTED') return '设备已离线，暂无法读取子会话'
    if (error.code === 'BROKER_UPDATING') return '设备正在更新，请稍后重试'
    if (error.code === 'TIMEOUT') return '读取子会话超时，请点击重试'
    if (error.code === 'NOT_FOUND') return '未找到对应的子会话记录'
    if (error.message.trim().length > 0) return `${CHAT_UI.childFailed}（${error.message.trim()}）`
    return CHAT_UI.childFailed
  }
  if (error instanceof Error && error.message.trim().length > 0) {
    return `${CHAT_UI.childFailed}（${error.message.trim()}）`
  }
  return CHAT_UI.childFailed
}
