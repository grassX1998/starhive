import type {
  ChatCatalogFeature,
  ChatCatalogResponse,
  ChatEngine,
  ChatSummary,
  ChatTurnState,
  CronJob,
  CronRunRecord,
  HostAgentModelOption,
  HostAgentQueueItem,
  HostAgentStateBoard,
  HostAgentSummary,
  HostAgentTranscriptEntry,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerTaskMeta,
} from '@starhive/protocol'
import type { HostProposal } from '../conn/legacyProposalTypes'

import type { ChatItem, ChatState } from '../state/chat/types'

/** 统一 Chat 数据源类型，覆盖工作区对话、独立会话、跨项目 Subtask、子 Agent 与设备总控 Host Agent。 */
export type ChatSourceKind = 'task' | 'session' | 'subtask' | 'child' | 'hostAgent'

/** 统一会话加载阶段（含 SWR 后台刷新与显式失败态，杜绝永久 Spinner）。 */
export type ChatLoadPhase =
  | 'idle'
  | 'loading'
  | 'stale-revalidating'
  | 'live'
  | 'error'
  | 'offline'
  | 'unsupported'

export interface UnifiedChatError {
  code?: string
  message: string
  retryable?: boolean
}

export interface UnifiedChatHistoryControls {
  readonly hasMore: boolean
  readonly loadingOlder: boolean
  readonly loadOlder: () => Promise<void>
  readonly loadAround?: (seq: number) => Promise<boolean>
}

export interface UnifiedChatCapabilities {
  /** 是否允许直接发消息 / 中止（false 表示只读视图）。 */
  readonly interactive: boolean
  /** 是否支持运行中队列编辑（steer / queue / cancel）。 */
  readonly supportsQueue: boolean
  /** 是否支持附件与图片粘贴。 */
  readonly supportsAttachments: boolean
  /** 是否支持原地子 Agent 会话下钻。 */
  readonly supportsChildDrilldown: boolean
  /** 是否支持引用某条消息 / 任务回复。 */
  readonly supportsReplyQuote: boolean
}

export interface UnifiedChatChildView {
  readonly childRef: string
  readonly title: string
  readonly items: readonly ChatItem[]
  readonly loading: boolean
  readonly error?: string
}

/**
 * 公共 Chat 数据接口契约：
 * 所有四类视图（Task/Session、Subtask、Child、Host Agent 及设备总控任务预览）
 * 都向 UnifiedChatSurface 暴露同一套加载态、分页、能力集与重试接口。
 */
export interface UnifiedChatController {
  readonly key: string
  readonly kind: ChatSourceKind
  readonly loadPhase: ChatLoadPhase
  readonly synced: boolean
  readonly reconnected: boolean
  readonly hasData: boolean
  readonly turnState: ChatTurnState
  readonly error?: UnifiedChatError
  readonly history: UnifiedChatHistoryControls
  readonly capabilities: UnifiedChatCapabilities
  readonly retrySync?: () => void
}

/** 缓存的 Host Agent 会话快照（供 SWR 秒开与跨视图共享）。 */
export interface CachedHostAgentSnapshot {
  summary: HostAgentSummary | null
  board: HostAgentStateBoard | null
  models: HostAgentModelOption[]
  entries: HostAgentTranscriptEntry[]
  hasMore: boolean
  proposals: HostProposal[]
  crons: CronJob[]
  recentRuns: CronRunRecord[]
  triggers?: TaskTriggerRecord[]
  triggerRecentRuns?: TaskTriggerRunRecord[]
  triggerTaskMeta?: Record<string, TaskTriggerTaskMeta>
  memoryDraft: string
  projectMemories: Record<string, string>
  queue: HostAgentQueueItem[]
  queueSupported: boolean
  updatedAt: number
}

/** 缓存的 Child 子会话快照。 */
export interface CachedChildSessionSnapshot {
  items: readonly ChatItem[]
  updatedAt: number
}

/** 缓存的标准 ChatState 快照（脱离 UiConnection 引用，断线重连后仍可 SWR 瞬开）。 */
export interface CachedStandardChatSnapshot {
  engine: ChatEngine
  state: ChatState
  updatedAt: number
}

/** 标准 chat.v2/v3 视图的能力特征常量。 */
export const STANDARD_READONLY_FEATURES: ReadonlySet<ChatCatalogFeature> = new Set([
  'subagents',
  'toolOutput',
  'childHistory',
  'reasoningEnd',
  'compaction',
])

export interface StandardChatControllerSnapshot {
  readonly state: ChatState
  readonly synced: boolean
  readonly reconnected: boolean
  readonly loadPhase: ChatLoadPhase
  readonly subscribeError: UnifiedChatError | null
  readonly catalog: ChatCatalogResponse | null
  readonly summary: ChatSummary
  readonly loadingOlderHistory: boolean
}
