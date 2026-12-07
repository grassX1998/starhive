import type { ChatEngine, ChatSummary } from '@starhive/protocol'

import { useStandardChatController, type ChatSourceKind } from '../../chatCore'
import type { UiConnection } from '../../conn/UiConnection'
import { writeChatSeenSeq } from './chatCache'

export interface UseChatSubscriptionParams {
  connection: UiConnection | null
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary: ChatSummary
  connectionOpen: boolean
  deviceOnline: boolean
  onNotice: (message: string) => void
  kind?: Exclude<ChatSourceKind, 'child' | 'hostAgent'>
  interactive?: boolean
  fetchCatalog?: boolean
}

/**
 * 单个对话订阅 Hook（委托给统一 chatCore/useStandardChatController）：
 * 复用引用计数共享通道、SWR 缓存秒开、冷启动尾页快路径、渐进回放与显式重试。
 */
export function useChatSubscription({
  connection,
  deviceId,
  chatId,
  engine,
  summary,
  connectionOpen,
  deviceOnline,
  onNotice,
  kind,
  interactive,
  fetchCatalog,
}: UseChatSubscriptionParams) {
  return useStandardChatController({
    connection,
    deviceId,
    chatId,
    engine,
    summary,
    connectionOpen,
    deviceOnline,
    onNotice,
    onSeenSeq: writeChatSeenSeq,
    ...(kind === undefined ? {} : { kind }),
    ...(interactive === undefined ? {} : { interactive }),
    ...(fetchCatalog === undefined ? {} : { fetchCatalog }),
  })
}
