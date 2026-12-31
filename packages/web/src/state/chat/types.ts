import type {
  ChatApprovalDecision,
  ChatAttachment,
  ChatBlobRef,
  ChatEngine,
  ChatErrorKind,
  ChatMessageAction,
  ChatMode,
  ChatModelState,
  ChatPlanState,
  ChatQueueItem,
  ChatQuestionRequestEvent,
  ChatQuestionStatus,
  ChatRevertState,
  ChatStreamEvent,
  ChatSummary,
  ChatTodoState,
  ChatToolDetail,
  ChatToolStatus,
  ChatTurnReason,
  ChatTurnState,
  ChatUsageState,
  ChatWorkspacePromotionRequestEvent,
  TaskDeliveryMode,
  TaskIntent,
  TaskWorkspaceMode,
} from '@starhive/protocol'

export type ChatApprovalRequest = Extract<ChatStreamEvent, { type: 'approval_req' }>

export type ChatApprovalState = {
  request: ChatApprovalRequest
  status: 'pending' | 'decided' | 'expired'
  decision?: ChatApprovalDecision
  by?: 'user' | 'host'
  /** chat.v3：结果说明（如提案底稿变化时 host 写的「文件已变化」）。 */
  note?: string
}

/** chat.v3 问题请求：已回答/取消后仍保留摘要，便于消息流展示记录。 */
export type ChatQuestionState = {
  request: ChatQuestionRequestEvent
  status: 'pending' | ChatQuestionStatus
  summary?: string
}

export type ChatUserItem = {
  kind: 'user'
  id: string
  text: string
  at?: string
  attachments?: ChatAttachment[]
  /** chat.v3：本地发送时生成的 UUID；host 回显同一条消息时原样带回。 */
  clientMessageId?: string
  /** chat.v3 第三批：该条用户消息当前允许执行的锚点动作。 */
  actions?: ChatMessageAction[]
  /** 本地先渲染的用户消息；收到同文事件后转为最终态。 */
  optimistic?: boolean
}

export type ChatAssistantItem = {
  kind: 'assistant'
  id: string
  text: string
  /** 消息上次更新的 ISO 时间戳（流式增量实时刷新，定稿时写入服务端 message.at）。 */
  at?: string
  /** 仍在流式累积（text_delta）时为 true；最终 message 事件后为 false。 */
  draft: boolean
}

export type ChatReasoningItem = {
  kind: 'reasoning'
  id: string
  text: string
  draft: boolean
  /** chat.v3：同一思考块内的增量共用一个 blockId。 */
  blockId?: string
  /** chat.v3 reasoning_end.durationMs；没有事件时由前端估算。 */
  durationMs?: number
  /** chat.lazy.v1：展开后再按需拉取的完整思考正文 blob 引用。 */
  textRef?: ChatBlobRef
}

export type ChatToolItem = {
  kind: 'tool'
  id: string
  /** 引擎侧工具调用 id（同一次调用的 started/succeeded 等更新合并到同一张卡片）。 */
  toolId: string
  name: string
  status: ChatToolStatus
  summary: string
  input?: string
  /** chat.lazy.v1：大/编辑类工具参数按需拉取的 blob 引用。 */
  inputRef?: ChatBlobRef
  output?: string
  /** chat.v3：工具类别（shell/edit/read/search/web/task 等）。 */
  toolKind?: string
  /** chat.v3：子代理 / 嵌套工具调用的父工具 id。 */
  parentId?: string
  childRef?: string
  /** chat.v3：按 kind 的有界结构。 */
  detail?: ChatToolDetail
  durationMs?: number
  /** 客户端观测到的工具开始时间戳（ms），用于运行中子代理/后台任务实时计时。 */
  startedAt?: number
  /** chat.v3：完整输出 blob；点开后再分块拉取。 */
  outputRef?: ChatBlobRef
  /** tool_output 已应用到该字节位置；用于去重。 */
  outputCursor?: number
  /** chat.v3 tool_output 追加的实时输出；catalog 无 toolOutput 能力时不显示。 */
  streamOutput?: string
}

export type ChatDiffItem = {
  kind: 'diff'
  id: string
  path: string
  added: number
  removed: number
  patch?: string
  /** chat.lazy.v1：展开差异后按需拉取的 patch blob 引用。 */
  patchRef?: ChatBlobRef
}

export type ChatNoticeCode =
  | 'historyTruncated'
  | 'draftTruncated'
  | 'unsupportedInteraction'
  | 'proposalFileChanged'
  | 'turnRejected'
  | 'turnInterrupted'
  | 'unsupportedEvent'
  | 'eventGap'

export type ChatNoticeItem = {
  kind: 'notice'
  id: string
  tone: 'warn' | 'info' | 'error'
  text: string
  /** 语义提示码；存在时由展示层按 CHAT_UI[code] 渲染，避免纯状态层反向依赖文案表。 */
  code?: ChatNoticeCode
}

/** chat.v3：消息流里的上下文压缩分隔线。 */
export type ChatCompactionItem = {
  kind: 'compaction'
  id: string
  phase: 'started' | 'completed' | 'failed'
  trigger: 'auto' | 'manual'
  preTokens?: number
}

/** chat.v3：问题处理后的可展开记录（“你回答了 N 个问题”）。 */
export type ChatAnsweredItem = {
  kind: 'answered'
  id: string
  requestId: string
  status: ChatQuestionStatus
  summary?: string
  questions: { header?: string; question: string }[]
}

/** chat.v3：Task 工作区动态晋升里程碑（inplace → worktree / copy）。 */
export type ChatWorkspacePromotedItem = {
  kind: 'workspace_promoted'
  id: string
  fromMode: TaskWorkspaceMode
  toMode: TaskWorkspaceMode
  previousIntent?: TaskIntent
  taskIntent: TaskIntent
  cwd: string
  branch?: string
  baseBranch?: string
  deliveryMode: TaskDeliveryMode
  effectiveDeliveryMode?: 'autopilot' | 'prompt' | 'manual' | 'none'
  carriedUncommitted?: boolean
  promotedAt: string
}

/** chat.v3：Task 工作区晋升申请内联交互卡片（单一真相源为 events.jsonl）。 */
export type ChatWorkspacePromotionRequestItem = {
  kind: 'workspace_promotion_req'
  id: string
  requestId: string
  targetMode: 'worktree' | 'copy' | 'inplace-write'
  reason: string
  baseRef?: string
  branch?: string
  suggestedMessage?: string
  requestedAt: string
  status: 'pending' | 'promoted' | 'dismissed' | 'rejected'
  responseNote?: string
  respondedAt?: string
}

export type ChatItem =
  | ChatUserItem
  | ChatAssistantItem
  | ChatReasoningItem
  | ChatToolItem
  | ChatDiffItem
  | ChatNoticeItem
  | ChatCompactionItem
  | ChatAnsweredItem
  | ChatWorkspacePromotedItem
  | ChatWorkspacePromotionRequestItem

export interface ChatState {
  deviceId: string
  chatId: string
  engine: ChatEngine
  mode: ChatMode | null
  turnState: ChatTurnState
  turnReason?: ChatTurnReason
  items: ChatItem[]
  approvals: ChatApprovalState[]
  /** 已连续应用的最后一条事件 seq。 */
  lastSeq: number
  truncated: boolean
  error?: { kind: ChatErrorKind; message: string }
  summary?: ChatSummary
  gap: boolean
  nextItemId: number
  /** chat.v3 状态载荷（事件或快照全量替换）。 */
  todo?: ChatTodoState
  usage?: ChatUsageState
  model?: ChatModelState
  /** chat.v3：待回答的问题请求；回答后保留结果摘要。 */
  questions?: ChatQuestionState[]
  /** chat.v3：待确认的工作区晋升申请（用于快照重连同步）。 */
  promotions?: ChatWorkspacePromotionRequestEvent[]
  /** chat.v3：待发送队列；每次 queue 事件全量替换。 */
  queue?: ChatQueueItem[]
  /** chat.v3 第三批：OpenCode 暂存回退状态。 */
  revert?: ChatRevertState
  /** 会话级计划/执行进度存储（原生目录或共享 STARHIVE_PLAN_DIR）。 */
  plan?: ChatPlanState
  /** 服务端仍有更早事件可按 seq 向前分页加载（`chat.history` 的 `beforeSeq` 游标）。 */
  historyBeforeSeq?: number
}

export interface ChatInit {
  deviceId: string
  chatId: string
  engine: ChatEngine
  mode?: ChatMode | null
  turnState?: ChatTurnState
  summary?: ChatSummary
}

export type ChatAction =
  | { type: 'reset'; init: ChatInit }
  | { type: 'summary'; summary: ChatSummary }
  | { type: 'event'; seq: number; event: ChatStreamEvent; at?: string }
  | { type: 'batch-events'; events: ReadonlyArray<{ seq: number; event: ChatStreamEvent }> }
  | {
      type: 'prepend-history'
      events: ReadonlyArray<{ seq: number; event: ChatStreamEvent }>
      hasMore: boolean
      nextBeforeSeq?: number
    }
  | {
      type: 'send'
      text: string
      attachments?: ChatAttachment[]
      at?: string
      clientMessageId?: string
    }
  | {
      type: 'rollback-send'
      clientMessageId?: string
      text?: string
    }
  | { type: 'local-notice'; tone: 'warn' | 'info' | 'error'; text: string }
  | { type: 'clear-error' }

export interface AgentPlanStepItem {
  id?: string
  text: string
  status: 'pending' | 'in_progress' | 'completed'
}

export interface AgentPlanSummary {
  toolId: string
  title: string
  steps: string[]
  /** 有后续工具活动或运行中时，基于计划目标与工具调用自动追踪出的每步状态。 */
  stepItems?: AgentPlanStepItem[]
  status: ChatToolItem['status']
  filePath?: string
}

export interface AgentPlanArtifact {
  path: string
  name: string
  summary?: string
  /** 当产物标记 RequestFeedback 且之后没有更新的用户回复时为 true。 */
  awaitingFeedback: boolean
  toolId: string
}

export interface SubagentActivityStats {
  stepCount: number
  activeToolSummary?: string
  lastToolSummary?: string
}

export interface AgentRuntimeSnapshot {
  deviceId: string
  chatId: string
  engine: ChatEngine
  title: string
  turnState: ChatTurnState
  mode: string
  modelLabel?: string
  effortLabel?: string
  usage?: ChatUsageState
  contextLimit?: number
  pendingApprovals: readonly ChatApprovalState[]
  pendingQuestionsCount: number
  todo?: ChatTodoState
  planState?: ChatPlanState
  latestPlan?: AgentPlanSummary
  planArtifacts?: readonly AgentPlanArtifact[]
  subagents: readonly ChatToolItem[]
  /** 按父 toolId 汇总的子代理嵌套工具步数与当前动作。 */
  subagentStats?: Readonly<Record<string, SubagentActivityStats>>
  bgTasks: readonly ChatToolItem[]
  runningSubagents: number
  runningBgTasks: number
  /** 当前会话是否支持手动停止运行中的后台任务 / 子 Agent。 */
  canStopTask?: boolean
  /** 正在停止中的 toolId 集合。 */
  stoppingToolIds?: readonly string[]
}
