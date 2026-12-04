import type {
  BrokerFeature,
  HostAgentScope,
  HostAgentToolCallInfo,
  HostAgentUsage,
  WorkspaceRole,
} from '@starhive/protocol'

export type PeerEffectiveRole = WorkspaceRole | 'revoked' | 'unknown'

export interface PeerCallerInfo {
  deviceId: string
  role: PeerEffectiveRole
  isLocal: boolean
}

export interface HostAgentRpcCallerContext {
  peer?: PeerCallerInfo
  negotiated?: readonly BrokerFeature[]
}

export type HostTurnOrigin = 'user' | 'event'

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
    }
  | {
      role: 'user_tool_results'
      results: LlmToolResultBlock[]
    }
  | {
      role: 'assistant'
      text: string
      toolCalls: LlmToolCall[]
    }

export interface LlmStreamRequest {
  systemPrefix: string
  messages: LlmMessage[]
  tools: readonly LlmToolDefinition[]
  maxTokens?: number
  temperature?: number
  signal?: AbortSignal
  timeoutMs?: number
  onTextDelta?: (delta: string) => void
}

export interface LlmStreamResponse {
  text: string
  toolCalls: LlmToolCall[]
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'unknown'
  usage: HostAgentUsage
}

export interface HostToolExecutionContext {
  hostId: string
  scope: HostAgentScope
  origin: HostTurnOrigin
  signal: AbortSignal
}

interface HostToolBase extends LlmToolDefinition {
  execute: (
    input: Record<string, unknown>,
    ctx: HostToolExecutionContext,
  ) => Promise<{ text: string; isError?: boolean }>
}

/**
 * 编译期 + 运行期双保险：
 * - `mutation` 写操作（派发任务、审批提案、改 Cron、强删）强制 `allowInEventTurn: false`；
 * - `snapshot` / `detail` / `safe_mutation`（如记忆更新、历史折叠、安全归档）可显式配置是否允许后台 event Turn。
 */
export type HostToolDefinition =
  | (HostToolBase & {
      resultKind: 'mutation'
      allowInEventTurn: false
    })
  | (HostToolBase & {
      resultKind: 'snapshot' | 'detail' | 'safe_mutation'
      allowInEventTurn: boolean
    })

export interface HostAgentLoopHooks {
  onTextDelta?: (delta: string) => void
  onToolStart?: (callId: string, name: string, inputJson: string) => void
  onToolEnd?: (callId: string, name: string, outputText: string, isError: boolean) => void
}

export interface HostAgentLoopResult {
  text: string
  toolCalls: HostAgentToolCallInfo[]
  usage: HostAgentUsage
  steps: number
  aborted: boolean
  newMessages: LlmMessage[]
}
