/**
 * Prefixed stable identifiers (docs/11-领域模型.md §4, plan §3/§5).
 *
 * Every domain entity gets its own prefix and its own branded TypeScript type,
 * so a `DeviceId` cannot be passed where a `TaskId` is expected even though both
 * are strings at runtime. Prefix validation lives here and is the single source
 * of truth for "which prefix belongs to which entity".
 *
 * @module @starhive/contracts/ids
 */
import { z } from 'zod'

/** Canonical prefix registry. Adding an entity means adding one row here. */
export const ID_PREFIXES = {
  device: 'dev_',
  resource: 'res_',
  project: 'prj_',
  agent: 'agt_',
  conversation: 'cnv_',
  task: 'tsk_',
  attempt: 'att_',
  todo: 'todo_',
  scenario: 'scn_',
  flow: 'flow_',
  flowRun: 'flr_',
  memory: 'mem_',
  credential: 'cred_',
  grant: 'gnt_',
  event: 'evt_',
  artifact: 'art_',
} as const

/** Logical entity kinds understood by {@link isValidId}. */
export type IdKind = keyof typeof ID_PREFIXES

/** Union of all legal ID prefixes. */
export type IdPrefix = (typeof ID_PREFIXES)[IdKind]

/** Zod schema for one prefixed, non-empty, branded ID. */
function prefixedIdSchema<P extends IdPrefix, B extends string>(prefix: P, _brand: B) {
  return z
    .string()
    .startsWith(prefix)
    .min(prefix.length + 1)
    .brand<B>()
}

export const deviceIdSchema = prefixedIdSchema(ID_PREFIXES.device, 'DeviceId')
export const resourceIdSchema = prefixedIdSchema(ID_PREFIXES.resource, 'ResourceId')
export const projectIdSchema = prefixedIdSchema(ID_PREFIXES.project, 'ProjectId')
export const agentIdSchema = prefixedIdSchema(ID_PREFIXES.agent, 'AgentId')
export const conversationIdSchema = prefixedIdSchema(ID_PREFIXES.conversation, 'ConversationId')
export const taskIdSchema = prefixedIdSchema(ID_PREFIXES.task, 'TaskId')
export const attemptIdSchema = prefixedIdSchema(ID_PREFIXES.attempt, 'AttemptId')
export const todoIdSchema = prefixedIdSchema(ID_PREFIXES.todo, 'TodoId')
export const scenarioIdSchema = prefixedIdSchema(ID_PREFIXES.scenario, 'ScenarioId')
export const flowIdSchema = prefixedIdSchema(ID_PREFIXES.flow, 'FlowId')
export const flowRunIdSchema = prefixedIdSchema(ID_PREFIXES.flowRun, 'FlowRunId')
export const memoryIdSchema = prefixedIdSchema(ID_PREFIXES.memory, 'MemoryId')
export const credentialIdSchema = prefixedIdSchema(ID_PREFIXES.credential, 'CredentialId')
export const grantIdSchema = prefixedIdSchema(ID_PREFIXES.grant, 'GrantId')
export const eventIdSchema = prefixedIdSchema(ID_PREFIXES.event, 'EventId')
export const artifactIdSchema = prefixedIdSchema(ID_PREFIXES.artifact, 'ArtifactId')

export type DeviceId = z.infer<typeof deviceIdSchema>
export type ResourceId = z.infer<typeof resourceIdSchema>
export type ProjectId = z.infer<typeof projectIdSchema>
export type AgentId = z.infer<typeof agentIdSchema>
/** AgentDefinition IDs share the `agt_` prefix with agent principals. */
export type AgentDefId = AgentId
export type ConversationId = z.infer<typeof conversationIdSchema>
export type TaskId = z.infer<typeof taskIdSchema>
export type AttemptId = z.infer<typeof attemptIdSchema>
export type TodoId = z.infer<typeof todoIdSchema>
export type ScenarioId = z.infer<typeof scenarioIdSchema>
export type FlowId = z.infer<typeof flowIdSchema>
/** FlowRun identity; distinct from {@link FlowId} (FlowDefinition). */
export type FlowRunId = z.infer<typeof flowRunIdSchema>
export type MemoryId = z.infer<typeof memoryIdSchema>
export type CredentialId = z.infer<typeof credentialIdSchema>
export type GrantId = z.infer<typeof grantIdSchema>
export type EventId = z.infer<typeof eventIdSchema>
export type ArtifactId = z.infer<typeof artifactIdSchema>

/** Entity name → (schema, generator) table used by tests and generic helpers. */
export const ID_SCHEMAS = {
  device: deviceIdSchema,
  resource: resourceIdSchema,
  project: projectIdSchema,
  agent: agentIdSchema,
  conversation: conversationIdSchema,
  task: taskIdSchema,
  attempt: attemptIdSchema,
  todo: todoIdSchema,
  scenario: scenarioIdSchema,
  flow: flowIdSchema,
  flowRun: flowRunIdSchema,
  memory: memoryIdSchema,
  credential: credentialIdSchema,
  grant: grantIdSchema,
  event: eventIdSchema,
  artifact: artifactIdSchema,
} as const

/** Random, collision-resistant suffix (no prefix). */
function randomToken(): string {
  return globalThis.crypto.randomUUID().replaceAll('-', '')
}

function generate(prefix: IdPrefix): string {
  return `${prefix}${randomToken()}`
}

export function newDeviceId(): DeviceId {
  return deviceIdSchema.parse(generate(ID_PREFIXES.device))
}
export function newResourceId(): ResourceId {
  return resourceIdSchema.parse(generate(ID_PREFIXES.resource))
}
export function newProjectId(): ProjectId {
  return projectIdSchema.parse(generate(ID_PREFIXES.project))
}
export function newAgentId(): AgentId {
  return agentIdSchema.parse(generate(ID_PREFIXES.agent))
}
export function newConversationId(): ConversationId {
  return conversationIdSchema.parse(generate(ID_PREFIXES.conversation))
}
export function newTaskId(): TaskId {
  return taskIdSchema.parse(generate(ID_PREFIXES.task))
}
export function newAttemptId(): AttemptId {
  return attemptIdSchema.parse(generate(ID_PREFIXES.attempt))
}
export function newTodoId(): TodoId {
  return todoIdSchema.parse(generate(ID_PREFIXES.todo))
}
export function newScenarioId(): ScenarioId {
  return scenarioIdSchema.parse(generate(ID_PREFIXES.scenario))
}
export function newFlowId(): FlowId {
  return flowIdSchema.parse(generate(ID_PREFIXES.flow))
}
export function newFlowRunId(): FlowRunId {
  return flowRunIdSchema.parse(generate(ID_PREFIXES.flowRun))
}
export function newMemoryId(): MemoryId {
  return memoryIdSchema.parse(generate(ID_PREFIXES.memory))
}
export function newCredentialId(): CredentialId {
  return credentialIdSchema.parse(generate(ID_PREFIXES.credential))
}
export function newGrantId(): GrantId {
  return grantIdSchema.parse(generate(ID_PREFIXES.grant))
}
export function newEventId(): EventId {
  return eventIdSchema.parse(generate(ID_PREFIXES.event))
}
export function newArtifactId(): ArtifactId {
  return artifactIdSchema.parse(generate(ID_PREFIXES.artifact))
}

/** True when `value` is a non-empty string carrying `prefix`. */
export function hasIdPrefix(value: unknown, prefix: IdPrefix): boolean {
  return typeof value === 'string' && value.length > prefix.length && value.startsWith(prefix)
}

/** True when `value` carries the prefix registered for `kind`. */
export function isValidId(kind: IdKind, value: unknown): boolean {
  return hasIdPrefix(value, ID_PREFIXES[kind])
}

export function isDeviceId(value: unknown): value is DeviceId {
  return deviceIdSchema.safeParse(value).success
}
export function isResourceId(value: unknown): value is ResourceId {
  return resourceIdSchema.safeParse(value).success
}
export function isProjectId(value: unknown): value is ProjectId {
  return projectIdSchema.safeParse(value).success
}
export function isAgentId(value: unknown): value is AgentId {
  return agentIdSchema.safeParse(value).success
}
export function isConversationId(value: unknown): value is ConversationId {
  return conversationIdSchema.safeParse(value).success
}
export function isTaskId(value: unknown): value is TaskId {
  return taskIdSchema.safeParse(value).success
}
export function isAttemptId(value: unknown): value is AttemptId {
  return attemptIdSchema.safeParse(value).success
}
export function isTodoId(value: unknown): value is TodoId {
  return todoIdSchema.safeParse(value).success
}
export function isScenarioId(value: unknown): value is ScenarioId {
  return scenarioIdSchema.safeParse(value).success
}
export function isFlowId(value: unknown): value is FlowId {
  return flowIdSchema.safeParse(value).success
}
export function isFlowRunId(value: unknown): value is FlowRunId {
  return flowRunIdSchema.safeParse(value).success
}
export function isMemoryId(value: unknown): value is MemoryId {
  return memoryIdSchema.safeParse(value).success
}
export function isCredentialId(value: unknown): value is CredentialId {
  return credentialIdSchema.safeParse(value).success
}
export function isGrantId(value: unknown): value is GrantId {
  return grantIdSchema.safeParse(value).success
}
export function isEventId(value: unknown): value is EventId {
  return eventIdSchema.safeParse(value).success
}
export function isArtifactId(value: unknown): value is ArtifactId {
  return artifactIdSchema.safeParse(value).success
}
