import type {
  BrokerFeature,
  ChatImageMimeType,
  EngineName,
  HostAgentScope,
  HostAgentStopKind,
  HostAgentToolCallInfo,
  HostAgentUsage,
  SourceTrust,
} from '@starhive/protocol'

import type { Logger } from '../log.js'

export type PeerEffectiveRole = 'root' | 'member' | 'revoked' | 'unknown'

export interface HostAgentRpcCallerContext {
  peer?: {
    deviceId: string
    role: PeerEffectiveRole
    isLocal?: boolean
  }
  negotiated?: readonly BrokerFeature[]
}

export type HostTurnOrigin = 'user' | 'event'

/** 跨 Bot 委托（delegate_to_bot）透传给受托 Bot 执行轮次的结构化来源上下文。 */
export interface DelegatedTurnContext {
  delegationId: string
  callerBotId: string
  callerBotName: string
  callerDeviceId: string
  sourceTrust?: SourceTrust
  taintSources?: string[]
}

/** 委托轮次内受托 Bot 新建的任务摘要（用于委托回调自动登记远端追踪）。 */
export interface DelegatedCreatedTask {
  chatId: string
  projectPath: string
  title: string
  engine?: EngineName
  deviceId?: string
  deviceHostname?: string
}

/** 插话注入边界处的当前输出段（自上次分段以来的助手文本、思考与工具调用）。 */
export interface HostSteerSegment {
  text: string
  reasoning?: string
  toolCalls: readonly HostAgentToolCallInfo[]
}

/** 单次插话排水的返回：注入文本 + 可选按索引附加的图片/文档块与轻量引用 + 是否已落分段 assistant 条目。 */
export interface HostSteerDrainResult {
  texts: string[]
  imagesByIndex?: ReadonlyMap<number, readonly LlmImageBlock[]>
  documentsByIndex?: ReadonlyMap<number, readonly LlmDocumentBlock[]>
  attachmentRefsByIndex?: ReadonlyMap<number, readonly WireAttachmentRef[]>
  /** 本次插话排水落盘的 transcript seq 列表（分段 assistant seq 与各条插话 user seq），用于 wireTurn 精确覆盖。 */
  consumedSeqs?: number[]
  segmented: boolean
}

export interface LlmImageBlock {
  mimeType: ChatImageMimeType
  base64Data: string
}

export interface LlmDocumentBlock {
  mimeType: 'application/pdf'
  base64Data: string
  name?: string
}

/** Wire Journal 轻量附件引用（仅存路径与元信息，避免将图片/PDF base64 写入 jsonl）。 */
export interface WireAttachmentRef {
  kind: 'image' | 'attachment'
  path: string
  mimeType: string
  name?: string
  sizeBytes?: number
}

export interface LlmToolDefinition {
  name: string
  description: string
  inputSchema: Record<string, unknown>
}

export interface LlmToolCall {
  callId: string
  name: string
  input: Record<string, unknown>
  rawInputJson: string
}

export interface LlmToolResultBlock {
  callId: string
  name: string
  content: string
  isError?: boolean
}

export type LlmMessage =
  | {
      role: 'user'
      content: string
      images?: readonly LlmImageBlock[]
      documents?: readonly LlmDocumentBlock[]
      /** 仅用于 Broker 内部 Wire Journal 轻量化落盘，发往上游 LLM 时自动忽略。 */
      wireAttachmentRefs?: readonly WireAttachmentRef[]
      /** 标记压缩段末尾等稳定前缀边界，供 Anthropic 协议注入 cache_control 断点。 */
      cacheBreakpoint?: boolean
    }
  | {
      role: 'user_tool_results'
      results: LlmToolResultBlock[]
    }
  | {
      role: 'assistant'
      text: string
      toolCalls: LlmToolCall[]
      /** 标记压缩段末尾等稳定前缀边界，供 Anthropic 协议注入 cache_control 断点。 */
      cacheBreakpoint?: boolean
    }

export interface LlmResponseMeta {
  responseModel?: string
  responseId?: string
  clientRequestId?: string
  diagnosticHeaders?: Readonly<Record<string, string>>
}

export interface LlmStreamRequest {
  systemPrefix: string
  messages: LlmMessage[]
  tools: readonly LlmToolDefinition[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  timeoutMs?: number
  /** 首包超时（建连至收到首个上游数据字节，默认 120s）。 */
  firstByteTimeoutMs?: number
  /** 帧间空闲超时（收到任意非空字节流/SSE 帧/心跳均刷新，默认 120s）。 */
  idleTimeoutMs?: number
  /** 整条流硬总超时上限（默认 600s，防止极端长思考无限挂死）。 */
  totalTimeoutMs?: number
  /** 可选代理环境变量覆盖（缺省使用 process.env，供 LaunchDaemon/systemd 注入 shell 代理）。 */
  proxyEnv?: Readonly<Record<string, string | undefined>>
  /** 为 true 时打破 Keep-Alive 连接复用（直连/HTTP代理设 agent:false + connection:close），用于逃离异常上游通道。 */
  forceFreshConnection?: boolean
  /** 本次尝试的唯一短请求 ID，通过 x-client-request-id 请求头透传，便于与上游网关日志关联。 */
  clientRequestId?: string
  /** 为 true 时省略 Anthropic tool-level cache_control（仅末次 upstream_missing_tools 重试兼容逃生启用）。 */
  omitToolCacheControl?: boolean
  /** 为 true 时保留 tools 声明以稳住 Prompt Cache 前缀，同时显式禁调工具（Anthropic `{ type: 'none' }` / OpenAI `'none'`）。 */
  toolChoiceNone?: boolean
  /** 可选：OpenAI 路由缓存亲和键（脱敏哈希，零主机名/路径泄露）；缺省但提供 hostId 时由 payload 层派生。 */
  promptCacheKey?: string
  /** 可选：Host 标识（供 OpenAI 路由按 hostId 派生稳定脱敏 prompt_cache_key）。 */
  hostId?: string
  /** 可选调用来源与日志器，用于异常路径输出结构化工具契约诊断日志。 */
  origin?: HostTurnOrigin
  logger?: Logger
  onResponseMeta?: (meta: LlmResponseMeta) => void
  onTextDelta?: (delta: string) => void
  onReasoningDelta?: (delta: string) => void
}

export interface LlmStreamResponse {
  text: string
  reasoning?: string
  toolCalls: LlmToolCall[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'unknown'
  usage: HostAgentUsage
  responseMeta?: LlmResponseMeta
}

export interface HostToolExecutionContext {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  signal: AbortSignal
  /** 当前轮的用户消息序号（用于 compress_history 校验 endSeq < currentSeq，防止压缩吞噬当前或未来消息）。 */
  currentSeq?: number
  /** taskTrigger.v1：后台触发器唤醒轮次的链标识与深度。 */
  triggerChainId?: string
  triggerDepth?: number
  /** 后台事件链 L0 自动派发深度（≥1 时禁止再次自动派发）。 */
  autoChainDepth?: number
  /** 当前轮次若携带外部不可信来源（Webhook / 外部评论 / CI 失败等），禁止写入长期记忆与后台 L0 自动派发。 */
  taintSources?: readonly string[]
}

interface HostToolBase extends LlmToolDefinition {
  execute: (
    input: Record<string, unknown>,
    ctx: HostToolExecutionContext,
  ) => Promise<{ text: string; isError?: boolean; autoHandled?: boolean }>
}

/**
 * 编译期 + 运行期双保险：
 * - `mutation` 写操作默认强制 `allowInEventTurn: false`；
 * - 仅白名单工具（`create_task` / `send_to_task` / `pause_task_delivery`）可声明 `allowInEventTurn: 'l0_guarded'`，
 *   并在其执行层通过单一集中鉴权函数 `evaluateEventTurnL0Action` 执行 L0 污点、归属、深度与预算硬校验；
 * - `safe_mutation` 支持 `boolean | 'l0_guarded'`（如 `control_mission` 在 `event` Turn 仅放行无污点可逆 `action="pause"`）；
 * - `snapshot` / `detail` 可显式配置是否允许后台 event Turn。
 */
export type HostToolDefinition =
  | (HostToolBase & {
      resultKind: 'mutation'
      allowInEventTurn: false | 'l0_guarded'
    })
  | (HostToolBase & {
      resultKind: 'safe_mutation'
      allowInEventTurn: boolean | 'l0_guarded'
    })
  | (HostToolBase & {
      resultKind: 'snapshot' | 'detail'
      allowInEventTurn: boolean
    })

export interface HostAgentLoopSnapshot {
  stepsCompleted: number
  partialText: string
  toolCalls: HostAgentToolCallInfo[]
  hasExecutedMutation: boolean
}

export interface HostAgentLoopHooks {
  onTextDelta?: (delta: string) => void
  onReasoningDelta?: (delta: string) => void
  onToolStart?: (callId: string, name: string, inputJson: string) => void
  onToolEnd?: (
    callId: string,
    name: string,
    outputText: string,
    isError: boolean,
    autoHandled?: boolean,
  ) => void
  onSnapshot?: (snapshot: HostAgentLoopSnapshot) => void
}

export interface HostAgentLoopResult {
  /** 全轮完整文本（含插话分段之前的内容）。 */
  text: string
  /** 全轮完整思考文本。 */
  reasoning?: string
  /** 自最后一次插话分段以来的尾段文本（用于落最后一条 assistant 条目）。 */
  tailText: string
  /** 尾段的思考文本。 */
  tailReasoning?: string
  /** 尾段的工具调用记录。 */
  tailToolCalls: HostAgentToolCallInfo[]
  toolCalls: HostAgentToolCallInfo[]
  usage: HostAgentUsage
  steps: number
  aborted: boolean
  /** 本轮收尾状态（用于精确区分正常结束、步数上限、预算超限、循环熔断、输出截断与空正文兜底）。 */
  stopKind: HostAgentStopKind
  /** 可选：非 normal 收尾细分原因（透传至落盘与前端 Banner 展示）。 */
  stopDetail?: string
  hasExecutedMutation: boolean
  /** 本轮写入前确定性剪枝（Ingestion-time DCP）命中的工具结果/大入参裁剪次数。 */
  prunedToolResults?: number
  /** 本轮末次带完整 tools 的主步原始估算与上游实测输入 Token 配对样本（供 EMA 校准闭环）。 */
  calibrationSample?: { rawEstimatedTokens: number; actualInputTokens: number }
  /** 本轮 Step-1 上游返回的 cacheReadTokens（供短间隔 <=5min 热窗命中率统计）。 */
  step1CacheReadTokens?: number
  newMessages: LlmMessage[]
}
