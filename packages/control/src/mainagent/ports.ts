/**
 * Narrow ports the mainagent tool face consumes.
 *
 * They are declared structurally so mainagent never imports `core/policy` or
 * `core/dshkit` modules (docs/21 §1.1 only whitelists tasks/agents/devices/todo
 * for this domain). The plugin wires the real services by runtime name.
 *
 * @module @starhive/control/mainagent/ports
 */
import type {
  DeviceDto,
  Principal,
  TodoProposalDto,
  TaskId,
} from '@starhive/contracts'
import type {
  AgentDefinitionFilter,
  AgentDefinitionRecord,
  ConversationFilter,
  ConversationRecord,
  OpenConversationInput,
  OpenConversationResult,
} from '../agents/index.js'
import type {
  CancelResult,
  SubmitInput,
  SubmitResult,
  TaskListFilter,
  TaskView,
} from '../tasks/index.js'
import type { ProposeTodoInput, ProposeTodoResult } from '../todo/index.js'

/** The slice of `TaskService` used by the tools. */
export interface TasksPort {
  submit(input: SubmitInput): SubmitResult
  get(taskId: TaskId): TaskView | undefined
  list(filter?: TaskListFilter): TaskView[]
  requestCancel(taskId: TaskId, principal: Principal, reason?: string): CancelResult
}

/** The slice of `AgentsService` used by the tools. */
export interface AgentsPort {
  getDefinition(agentDefId: string, version?: string): AgentDefinitionRecord | undefined
  listDefinitions(filter?: AgentDefinitionFilter): AgentDefinitionRecord[]
  openConversation(input: OpenConversationInput): OpenConversationResult
  getConversation(conversationId: string): ConversationRecord | undefined
  listConversations(filter?: ConversationFilter): ConversationRecord[]
}

/** The slice of `DeviceService` used by the tools. */
export interface DevicesPort {
  list(): DeviceDto[]
}

/** The slice of `TodoService` used by the tools. */
export interface TodoPort {
  propose(input: ProposeTodoInput): ProposeTodoResult
  list(): TodoProposalDto[]
}

/** The slice of `PolicyService` used by the tools. */
export interface PolicyPort {
  authenticate(kind: string, credentials: unknown): Principal
}

/** One transcript event as exposed by dshkit. */
export interface DshEventLike {
  readonly type: string
  readonly seq: number
  readonly time: number
  readonly data: Readonly<Record<string, unknown>>
}

export interface DshTranscriptPageLike {
  readonly events: readonly DshEventLike[]
  readonly nextSeq: number
  readonly hasMore: boolean
}

/** The slice of `DshKitService` used by `starhive_transcript_read`. */
export interface DshkitPort {
  readTranscript(options: {
    readonly sessionId: string
    readonly fromSeq?: number
    readonly limit?: number
    readonly signal?: AbortSignal
  }): Promise<DshTranscriptPageLike>
}

/**
 * dshkit's tool-registration face. The definition is passed through to the
 * host registry unchanged; the plugin only needs the disposer.
 */
export interface ToolRegistryPort extends DshkitPort {
  registerTool(definition: { readonly name: string }, options?: unknown): () => void
}

/** Audit sink owned by core-store; optional so unit tests can omit it. */
export interface AuditPort {
  withTx<T>(fn: () => T): T
  audit(actor: string, action: string, subject: string, detail?: unknown): number
}

export interface MainagentDependencies {
  readonly tasks: TasksPort
  readonly agents: AgentsPort
  readonly devices: DevicesPort
  readonly todo: TodoPort
  readonly policy: PolicyPort
  readonly dshkit: DshkitPort
  readonly audit?: AuditPort
  readonly now?: () => number
  readonly config?: MainagentConfig
}

/** Runtime knobs for the loop/abuse guards (docs/21 §5, §6). */
export interface MainagentConfig {
  /** Maximum trusted causal-chain hop; `agent_message` beyond this is denied. */
  readonly maxHop?: number
  /** Sliding-window send budget per principal. */
  readonly rateLimitMax?: number
  readonly rateLimitWindowMs?: number
  /** Transcript page size (hard-capped at 200). */
  readonly transcriptPageSize?: number
}

export interface ResolvedMainagentConfig {
  readonly maxHop: number
  readonly rateLimitMax: number
  readonly rateLimitWindowMs: number
  readonly transcriptPageSize: number
}

export const DEFAULT_MAINAGENT_CONFIG: ResolvedMainagentConfig = {
  maxHop: 2,
  rateLimitMax: 10,
  rateLimitWindowMs: 60_000,
  transcriptPageSize: 100,
}
