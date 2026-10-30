/**
 * Public types for the agents domain (docs/21 §1.1, §3, §4.4, §5).
 *
 * The domain owns versioned AgentDefinitions, the Conversation ↔ native-session
 * mapping (1:N), and the Task dispatch-target resolution. It deliberately keeps
 * its dependencies structural:
 *
 * - `tasks` is injected as a runtime service only; importing its module here
 *   would create the compile-time cycle docs/21 §1.1 forbids. The resolver
 *   signature below mirrors `TaskService.setTargetResolver` structurally.
 * - `devices` is read through a narrow `AgentDeviceDirectory` (online state is
 *   derived there, never stored).
 *
 * @module @starhive/control/agents/types
 */
import type {
  AgentDefinitionDto,
  AgentId,
  ConversationDto,
  ConversationOrigin,
  DeviceId,
  DispatchTarget,
  PeerPolicy,
  SessionRef,
  TaskId,
  TaskKind,
  TaskRuntime,
} from '@starhive/contracts'

/**
 * A stored AgentDefinition: the contract DTO plus the device binding.
 *
 * `deviceId` is deliberately outside {@link AgentDefinitionDto}: the DTO is the
 * frozen config snapshot, while the binding is runtime placement information
 * policy needs to authenticate an agent that arrives over transport.
 */
export interface AgentDefinitionRecord extends AgentDefinitionDto {
  readonly deviceId: DeviceId
}

/** Declarative seed accepted from plugin config (idempotent by id+version). */
export interface AgentDefinitionSeed {
  /** Contract id (`agt_…`). `id` is accepted as an alias. */
  readonly agentDefId?: string
  readonly id?: string
  readonly deviceId: string
  readonly name: string
  readonly version: string
  readonly runtime: TaskRuntime
  readonly modelGroup?: string
  readonly tools: readonly string[]
  readonly peerPolicy: PeerPolicy
  readonly snapshot: string
}

export interface AgentDefinitionFilter {
  readonly deviceId?: DeviceId
}

/** Conversation storage shape. `sessionRefs` may be empty before the first attach. */
export type ConversationRecord = Omit<ConversationDto, 'sessionRefs' | 'topicKey'> & {
  readonly sessionRefs: SessionRef[]
  /** Persisted idempotency key; callers reuse it instead of rebuilding one. */
  readonly topicKey: string
}

export interface OpenConversationInput {
  readonly agentDefId: string
  readonly deviceId: string
  /** Caller-owned idempotency key; unique per (agentDefId, deviceId). */
  readonly topicKey: string
  readonly title?: string
  readonly origin?: ConversationOrigin
}

export interface OpenConversationResult {
  readonly conversation: ConversationRecord
  readonly created: boolean
}

export interface AttachSessionInput {
  readonly nodeId: string
  readonly nativeSessionId: string
}

export interface ConversationFilter {
  readonly agentDefId?: string
  readonly deviceId?: DeviceId
  /** Keep only conversations with an active native session. */
  readonly activeOnly?: boolean
}

/** Minimal device liveness view the resolver needs. */
export interface AgentDeviceDirectory {
  list(): ReadonlyArray<{ readonly id: string; readonly online: boolean }>
}

/**
 * Structural mirror of `tasks.TargetResolutionRequest`; importing the tasks
 * module would violate the domain dependency whitelist.
 */
export interface AgentTargetResolutionRequest {
  readonly taskId: TaskId
  readonly kind: TaskKind
  readonly runtime: TaskRuntime
  readonly dispatchTarget: DispatchTarget
  /** Caller-selected Conversation; resolution then stays inside it. */
  readonly conversationId?: string
}

/** Structural mirror of `tasks.ResolvedTarget`. */
export interface AgentResolvedTarget {
  readonly kind: 'native_session' | 'new_session'
  readonly deviceId: DeviceId
  readonly sessionGeneration: string
  readonly nativeSessionId?: string
  readonly conversationId?: string
}

/** Structural mirror of `TaskService.setTargetResolver`'s argument. */
export type AgentTargetResolver = (
  request: AgentTargetResolutionRequest,
) => AgentResolvedTarget

/** Structural mirror of `tasks.SessionLinkInput`. */
export interface AgentSessionLinkInput {
  readonly taskId: TaskId
  readonly conversationId: string
  readonly nativeSessionId: string
  readonly deviceId: DeviceId
}

/** Structural mirror of `tasks.SessionLinker`. */
export type AgentSessionLinker = (input: AgentSessionLinkInput) => void

/** The slice of `TaskService` the agents plugin wires at startup. */
export interface AgentTaskTargets {
  setTargetResolver(resolver: AgentTargetResolver): void
  setSessionLinker(linker: AgentSessionLinker | undefined): void
}

/** The slice of `PolicyService` the agents plugin wires at startup. */
export interface AgentDefinitionSink {
  setAgentDefinitionProvider(provider: AgentDefinitionProvider): void
}

/** Structural mirror of `core/policy`'s provider contract. */
export interface AgentDefinitionProvider {
  getRegisteredAgent(agentId: AgentId):
    | { readonly agentId: AgentId; readonly deviceId: DeviceId; readonly peerPolicy: PeerPolicy }
    | undefined
}

export const AGENTS_ERROR_CODES = [
  'invalid_config',
  'invalid_request',
  'conversation_not_found',
  'conversation_conflict',
  'definition_not_found',
  'device_offline',
  'device_mismatch',
  'unsupported_runtime',
] as const

export type AgentsErrorCode = (typeof AGENTS_ERROR_CODES)[number]
