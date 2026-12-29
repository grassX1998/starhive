import type {
  BotDefinition,
  ChatEngine,
  ChatSummary,
  ChatTurnState,
  CronJob,
  CronRunRecord,
  DeviceSummary,
  HostAgentModelOption,
  HostAgentQueueItem,
  HostAgentStateBoard,
  HostAgentSummary,
  HostAgentTranscriptEntry,
  Project,
} from '@starhive/protocol'

import type { ChatItem } from '../state/chat/types'

export const CACHE_DB_NAME = 'starhive_cache_v1'
export const CACHE_SCHEMA_VERSION = 1

export const CACHE_STORES = {
  meta: 'meta',
  hostAgentSnapshots: 'hostAgentSnapshots',
  chatSnapshots: 'chatSnapshots',
  deviceChatsIndex: 'deviceChatsIndex',
} as const

export type CacheStoreName = (typeof CACHE_STORES)[keyof typeof CACHE_STORES]

export const ALL_CACHE_STORES: readonly CacheStoreName[] = [
  CACHE_STORES.meta,
  CACHE_STORES.hostAgentSnapshots,
  CACHE_STORES.chatSnapshots,
  CACHE_STORES.deviceChatsIndex,
]

export const META_RECORD_KEY = 'workspace_meta'

/** HostAgent 快照 LRU 上限（最近活跃 24 个）。 */
export const MAX_HOST_AGENT_SNAPSHOTS = 24
/** HostAgent 单快照保留最新条目上限（首屏秒开窗口）。 */
export const MAX_HOST_AGENT_ENTRIES = 60
/** 普通对话快照 LRU 上限（最近活跃 64 个）。 */
export const MAX_CHAT_SNAPSHOTS = 64
/** 普通对话单快照保留最新条目上限。 */
export const MAX_CHAT_ITEMS = 80
/** 单条内联文本/输出截断上限，避免大 payload 膨胀 IDB 配额。 */
export const MAX_INLINE_TEXT_CHARS = 16_384

export interface CacheMetaRecord {
  key: typeof META_RECORD_KEY
  schemaVersion: number
  workspaceId: string
  lastBootAt: number
  devicesSnapshot?: DeviceSummary[]
  projectsSnapshot?: Project[]
  botsSnapshot?: BotDefinition[]
  botSummariesSnapshot?: Record<string, HostAgentSummary>
  offlineBotIdsSnapshot?: string[]
}

export type CacheMetaPatch = Partial<
  Pick<
    CacheMetaRecord,
    | 'devicesSnapshot'
    | 'projectsSnapshot'
    | 'botsSnapshot'
    | 'botSummariesSnapshot'
    | 'offlineBotIdsSnapshot'
  >
>

export interface PersistedHostAgentSnapshot {
  key: string
  workspaceId: string
  scopeKey: string
  summary: HostAgentSummary | null
  board: HostAgentStateBoard | null
  crons?: CronJob[]
  recentRuns?: CronRunRecord[]
  models: HostAgentModelOption[]
  entries: HostAgentTranscriptEntry[]
  lastSeq: number
  contextStartSeq: number
  hasMore: boolean
  queue?: HostAgentQueueItem[]
  queueSupported?: boolean
  updatedAt: number
  accessedAt: number
}

export interface HostAgentSnapshotInput {
  summary: HostAgentSummary | null
  board: HostAgentStateBoard | null
  crons?: readonly CronJob[]
  recentRuns?: readonly CronRunRecord[]
  models: readonly HostAgentModelOption[]
  entries: readonly HostAgentTranscriptEntry[]
  hasMore: boolean
  queue?: readonly HostAgentQueueItem[]
  queueSupported?: boolean
}

export interface PersistedChatSnapshot {
  key: string
  workspaceId: string
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary?: ChatSummary
  items: ChatItem[]
  lastSeq: number
  historyBeforeSeq?: number
  turnState: ChatTurnState
  updatedAt: number
  accessedAt: number
}

export interface ChatSnapshotInput {
  deviceId: string
  chatId: string
  engine: ChatEngine
  summary?: ChatSummary
  items: readonly ChatItem[]
  lastSeq: number
  historyBeforeSeq?: number
  turnState: ChatTurnState
}

export interface PersistedDeviceChatsIndex {
  key: string
  workspaceId: string
  deviceId: string
  chats: ChatSummary[]
  syncedAt: number
}
