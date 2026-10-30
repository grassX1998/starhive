/**
 * The nine `starhive_*` tools (docs/21 §5, §6; docs/09 v1 semantics).
 *
 * Error taxonomy (docs/09 §5):
 * - bad arguments / permission / guard violations **throw** a structured
 *   {@link MainagentToolError} (a DSH tool error);
 * - business failure is a successful result with `outcome: 'failed'`;
 * - unknown side effects return `outcome: 'uncertain'` plus
 *   `needsHumanReview: true` and must not be retried automatically.
 *
 * Causality, principal and request keys are derived from the execution
 * identity, never from model-supplied arguments.
 *
 * @module @starhive/control/mainagent/tools
 */
import {
  agentIdSchema,
  conversationIdSchema,
  deviceIdSchema,
  rootInteractionIdSchema,
  taskIdSchema,
  type AgentDefinitionDto,
  type AgentId,
  type ConversationId,
  type DeviceId,
  type Principal,
  type TaskDto,
  type TaskId,
  type TodoProposalDto,
} from '@starhive/contracts'
import type { AgentDefinitionRecord, ConversationRecord } from '../agents/index.js'
import type { TaskView } from '../tasks/index.js'
import {
  asToolError,
  auditDenied,
  deriveCausality,
  deriveRequestKey,
  principalKey,
  RateLimiter,
  readExecution,
  resolveMainagentConfig,
  resolvePrincipal,
  toolError,
  type Causality,
} from './context.js'
import type {
  AgentsPort,
  MainagentDependencies,
  ResolvedMainagentConfig,
  TasksPort,
} from './ports.js'
import {
  defineMainagentTool,
  type CompiledToolDefinition,
  type ParameterMap,
} from './tool-schema.js'

// ---------------------------------------------------------------------------
// argument helpers
// ---------------------------------------------------------------------------

function argsRecord(args: unknown): Record<string, unknown> {
  if (typeof args !== 'object' || args === null || Array.isArray(args)) {
    throw toolError('invalid_arguments', 'tool arguments must be an object')
  }
  return args as Record<string, unknown>
}

function requiredString(args: Record<string, unknown>, key: string): string {
  const value = args[key]
  if (typeof value !== 'string' || value.length === 0) {
    throw toolError('invalid_arguments', `"${key}" must be a non-empty string`)
  }
  return value
}

function optionalString(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) {
    throw toolError('invalid_arguments', `"${key}" must be a non-empty string`)
  }
  return value
}

function optionalBoolean(args: Record<string, unknown>, key: string): boolean | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'boolean') {
    throw toolError('invalid_arguments', `"${key}" must be a boolean`)
  }
  return value
}

function optionalInteger(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key]
  if (value === undefined) return undefined
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw toolError('invalid_arguments', `"${key}" must be an integer`)
  }
  return value
}

function parseAgentId(value: string, key = 'agentDefId'): AgentId {
  const parsed = agentIdSchema.safeParse(value)
  if (!parsed.success) throw toolError('invalid_arguments', `"${key}" must be an agt_* id`)
  return parsed.data
}

function parseDeviceId(value: string, key = 'deviceId'): DeviceId {
  const parsed = deviceIdSchema.safeParse(value)
  if (!parsed.success) throw toolError('invalid_arguments', `"${key}" must be a dev_* id`)
  return parsed.data
}

function parseTaskId(value: string, key = 'taskId'): TaskId {
  const parsed = taskIdSchema.safeParse(value)
  if (!parsed.success) throw toolError('invalid_arguments', `"${key}" must be a tsk_* id`)
  return parsed.data
}

function parseConversationId(value: string, key = 'conversationId'): ConversationId {
  const parsed = conversationIdSchema.safeParse(value)
  if (!parsed.success) {
    throw toolError('invalid_arguments', `"${key}" must be a cnv_* id`)
  }
  return parsed.data
}

// ---------------------------------------------------------------------------
// shared business helpers
// ---------------------------------------------------------------------------

interface ToolState {
  readonly deps: MainagentDependencies
  readonly config: ResolvedMainagentConfig
  readonly limiter: RateLimiter
}

function stateOf(deps: MainagentDependencies): ToolState {
  const config = resolveMainagentConfig(deps.config ?? {})
  const now = deps.now ?? Date.now
  return { deps, config, limiter: new RateLimiter(config, now) }
}

function outcomeForTask(task: TaskDto): {
  outcome: 'accepted' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  needsHumanReview?: true
} {
  switch (task.status) {
    case 'succeeded':
      return { outcome: 'succeeded' }
    case 'failed':
      return { outcome: 'failed' }
    case 'cancelled':
      return { outcome: 'cancelled' }
    case 'uncertain':
      return { outcome: 'uncertain', needsHumanReview: true }
    case 'queued':
    case 'running':
      return { outcome: 'accepted' }
  }
}

function lookupDefinition(
  agents: AgentsPort,
  agentDefId: string,
  version: string,
  deviceId: DeviceId,
): AgentDefinitionRecord {
  const definition = agents.getDefinition(agentDefId, version)
  if (definition === undefined) {
    throw toolError('agent_not_found', 'AgentDefinition does not exist', {
      agentDefId,
      version,
    })
  }
  if (definition.deviceId !== deviceId) {
    throw toolError('device_mismatch', 'AgentDefinition is not bound to this device', {
      agentDefId,
      expectedDeviceId: definition.deviceId,
      receivedDeviceId: deviceId,
    })
  }
  return definition
}

/**
 * The AgentDefinition the caller *is*, when it is agent-backed.
 *
 * A native main session is the main agent itself: it owns no platform
 * Conversation and no AgentDefinition, so there is no self-dispatch target and
 * the guard stays out of the way. A conversation-backed main session may be
 * bound to a definition (relayed/subagent) and keeps the existing rule.
 */
function callerAgentDefId(
  principal: Principal,
  agents: AgentsPort,
): string | undefined {
  if (principal.kind === 'agent') return principal.agentId
  if (principal.kind === 'mainagent_session') {
    if (principal.conversationId === undefined) return undefined
    return agents.getConversation(principal.conversationId)?.agentDefId
  }
  return undefined
}

interface SendGuardInput {
  readonly exec: unknown
  readonly principal: Principal
  readonly targetAgentDefId: string
  readonly state: ToolState
}

/**
 * Shared loop/abuse guard for `task_dispatch` and `agent_message`
 * (docs/21 §5, §6): self-dispatch, hop budget, reply-target and rate limit.
 * Uses control-derived causality; tool arguments are ignored.
 */
function guardSend(input: SendGuardInput): Causality {
  const { exec, principal, targetAgentDefId, state } = input
  const actor = principalKey(principal)

  const caller = callerAgentDefId(principal, state.deps.agents)
  if (caller !== undefined && caller === targetAgentDefId) {
    auditDenied(state.deps.audit, actor, 'mainagent.self_dispatch.deny', {
      targetAgentDefId,
      hop: null,
    })
    throw toolError('self_dispatch', 'an agent may not dispatch to itself', {
      targetAgentDefId,
    })
  }

  const causality = deriveCausality(readExecution(exec), state.deps.tasks)
  if (causality.hop > state.config.maxHop) {
    auditDenied(state.deps.audit, actor, 'mainagent.hop_exceeded', {
      targetAgentDefId,
      hop: causality.hop,
      maxHop: state.config.maxHop,
      rootInteractionId: causality.rootInteractionId,
    })
    throw toolError('hop_exceeded', 'causal chain hop budget exhausted', {
      hop: causality.hop,
      maxHop: state.config.maxHop,
    })
  }

  if (causality.hop === state.config.maxHop && causality.parentTaskId !== undefined) {
    const parent = state.deps.tasks.get(causality.parentTaskId)
    const sender = parent?.task.principal
    if (sender?.kind === 'agent' && sender.agentId !== targetAgentDefId) {
      auditDenied(state.deps.audit, actor, 'mainagent.reply_target.deny', {
        targetAgentDefId,
        originalSender: sender.agentId,
        parentTaskId: causality.parentTaskId,
      })
      throw toolError(
        'reply_target_mismatch',
        'the second hop may only reply to the original sender',
        { targetAgentDefId, originalSender: sender.agentId },
      )
    }
  }

  if (!state.limiter.take(actor)) {
    auditDenied(state.deps.audit, actor, 'mainagent.rate_limited', {
      targetAgentDefId,
      max: state.config.rateLimitMax,
      windowMs: state.config.rateLimitWindowMs,
    })
    throw toolError('rate_limited', 'send rate limit exceeded', {
      max: state.config.rateLimitMax,
      windowMs: state.config.rateLimitWindowMs,
    })
  }

  return causality
}

interface SendResult {
  readonly taskId: TaskId
  readonly status: TaskDto['status']
  readonly delivery: TaskDto['delivery']
  readonly created: boolean
  readonly outcome: 'accepted' | 'succeeded' | 'failed' | 'cancelled' | 'uncertain'
  readonly needsHumanReview?: true
  readonly idempotencySource: 'turn' | 'correlation'
  readonly requestKey: string
  readonly hop: number
  readonly replyToTaskId?: string
  readonly note?: string
}

function sendToolResult(
  result: { readonly created: boolean; readonly task: TaskView },
  derivedKey: ReturnType<typeof deriveRequestKey>,
  causality: Causality,
): SendResult {
  const mapped = outcomeForTask(result.task.task)
  const fallbackNote =
    derivedKey.idempotency.source === 'correlation'
      ? 'turnId unavailable; requestKey fell back to correlationId'
      : undefined
  return {
    taskId: result.task.task.taskId,
    status: result.task.task.status,
    delivery: result.task.task.delivery,
    created: result.created,
    outcome: mapped.outcome,
    ...(mapped.needsHumanReview === undefined
      ? {}
      : { needsHumanReview: mapped.needsHumanReview }),
    idempotencySource: derivedKey.idempotency.source,
    requestKey: derivedKey.requestKey.key,
    hop: causality.hop,
    ...(causality.replyToTaskId === undefined
      ? {}
      : { replyToTaskId: causality.replyToTaskId }),
    ...(fallbackNote === undefined ? {} : { note: fallbackNote }),
  }
}

// ---------------------------------------------------------------------------
// transcripts
// ---------------------------------------------------------------------------

interface TranscriptCursor {
  readonly v: 1
  readonly conversationId: string
  readonly nativeSessionId: string
  readonly nextSeq: number
}

function encodeCursor(cursor: TranscriptCursor): string {
  return Buffer.from(JSON.stringify(cursor), 'utf8').toString('base64url')
}

function decodeCursor(raw: string): TranscriptCursor {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw toolError('invalid_cursor', 'transcript cursor is not decodable')
  }
  if (typeof parsed !== 'object' || parsed === null) {
    throw toolError('invalid_cursor', 'transcript cursor is malformed')
  }
  const record = parsed as Record<string, unknown>
  if (
    record.v !== 1 ||
    typeof record.conversationId !== 'string' ||
    typeof record.nativeSessionId !== 'string' ||
    typeof record.nextSeq !== 'number' ||
    !Number.isInteger(record.nextSeq) ||
    record.nextSeq < 0
  ) {
    throw toolError('invalid_cursor', 'transcript cursor has an unsupported shape')
  }
  return {
    v: 1,
    conversationId: record.conversationId,
    nativeSessionId: record.nativeSessionId,
    nextSeq: record.nextSeq,
  }
}

// ---------------------------------------------------------------------------
// tool catalog
// ---------------------------------------------------------------------------

const NODES_LIST_PARAMETERS: ParameterMap = {
  onlineOnly: {
    type: 'boolean',
    description: 'only return devices with a live transport connection',
  },
}

const AGENTS_LIST_PARAMETERS: ParameterMap = {
  deviceId: { type: 'string', description: 'filter by device (dev_*)' },
  scenarioId: { type: 'string', description: 'reserved scenario filter (M2)' },
}

const CONVERSATION_OPEN_PARAMETERS: ParameterMap = {
  agentDefId: { type: 'string', required: true, description: 'AgentDefinition id (agt_*)' },
  deviceId: { type: 'string', required: true, description: 'target device (dev_*)' },
  topicKey: { type: 'string', required: true, description: 'caller-owned idempotency key' },
  title: { type: 'string', description: 'optional conversation title' },
}

const TASK_DISPATCH_PARAMETERS: ParameterMap = {
  agentDefId: { type: 'string', required: true, description: 'AgentDefinition id (agt_*)' },
  version: { type: 'string', required: true, description: 'definition version' },
  deviceId: { type: 'string', required: true, description: 'target device (dev_*)' },
  prompt: { type: 'string', required: true, description: 'job prompt (max 64 KiB)' },
  deadline: { type: 'string', description: 'ISO deadline for dispatch ack' },
  conversationId: {
    type: 'string',
    description: 'conversation id (cnv_*) the executed session is back-linked to',
  },
}

const TASK_STATUS_PARAMETERS: ParameterMap = {
  taskId: { type: 'string', required: true, description: 'task id (tsk_*)' },
}

const TASK_CANCEL_PARAMETERS: ParameterMap = {
  taskId: { type: 'string', required: true, description: 'task id (tsk_*)' },
  reason: { type: 'string', description: 'optional cancellation reason' },
}

const TODO_PROPOSE_PARAMETERS: ParameterMap = {
  subject: { type: 'string', required: true, description: 'what the proposal is about' },
  title: { type: 'string', required: true, description: 'short todo title' },
  body: { type: 'string', required: true, description: 'proposal rationale' },
  dedupKey: { type: 'string', required: true, description: 'caller-owned dedupe key' },
  proposedAt: { type: 'string', description: 'ISO timestamp; defaults to now' },
}

const TRANSCRIPT_READ_PARAMETERS: ParameterMap = {
  conversationId: { type: 'string', required: true, description: 'conversation id (cnv_*)' },
  cursor: { type: 'string', description: 'opaque cursor returned by this tool' },
  limit: { type: 'integer', description: 'page size (1..200)' },
}

const AGENT_MESSAGE_PARAMETERS: ParameterMap = {
  agentDefId: { type: 'string', required: true, description: 'target AgentDefinition (agt_*)' },
  version: { type: 'string', required: true, description: 'definition version' },
  deviceId: { type: 'string', required: true, description: 'target device (dev_*)' },
  prompt: { type: 'string', required: true, description: 'message body (max 64 KiB)' },
  deadline: { type: 'string', description: 'ISO deadline for dispatch ack' },
}

/** Build the nine tool definitions bound to one service set. */
export function createMainagentTools(deps: MainagentDependencies): CompiledToolDefinition[] {
  const state = stateOf(deps)

  return [
    defineMainagentTool({
      name: 'starhive_nodes_list',
      description: 'List known devices with derived online state and capabilities.',
      parameters: NODES_LIST_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const onlineOnly = optionalBoolean(args, 'onlineOnly') ?? false
        const devices = deps.devices.list().filter((device) => !onlineOnly || device.online)
        return { ok: true, outcome: 'listed', devices }
      },
    }),

    defineMainagentTool({
      name: 'starhive_agents_list',
      description:
        'List AgentDefinitions and conversations with an active native session, optionally filtered by device/scenario.',
      parameters: AGENTS_LIST_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const deviceId = optionalString(args, 'deviceId')
        const scenarioId = optionalString(args, 'scenarioId')
        const parsedDevice = deviceId === undefined ? undefined : parseDeviceId(deviceId)
        const definitions = deps.agents.listDefinitions(
          parsedDevice === undefined ? {} : { deviceId: parsedDevice },
        )
        const conversations = deps.agents.listConversations({
          ...(parsedDevice === undefined ? {} : { deviceId: parsedDevice }),
          activeOnly: true,
        })
        return {
          ok: true,
          outcome: 'listed',
          agents: definitions,
          conversations,
          filters: { deviceId: deviceId ?? null, scenarioId: scenarioId ?? null },
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_conversation_open',
      description:
        'Open or reuse a conversation for an AgentDefinition/device pair. topicKey is the idempotency key.',
      parameters: CONVERSATION_OPEN_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const agentDefId = parseAgentId(requiredString(args, 'agentDefId'))
        const deviceId = parseDeviceId(requiredString(args, 'deviceId'))
        const topicKey = requiredString(args, 'topicKey')
        const title = optionalString(args, 'title')
        const definition = deps.agents.getDefinition(agentDefId)
        if (definition === undefined) {
          throw toolError('agent_not_found', 'AgentDefinition does not exist', { agentDefId })
        }
        if (definition.deviceId !== deviceId) {
          throw toolError('device_mismatch', 'AgentDefinition is not bound to this device', {
            agentDefId,
            expectedDeviceId: definition.deviceId,
          })
        }
        const result = deps.agents.openConversation({
          agentDefId,
          deviceId,
          topicKey,
          ...(title === undefined ? {} : { title }),
          origin: 'relayed',
        })
        return { ok: true, outcome: 'opened', ...result }
      },
    }),

    defineMainagentTool({
      name: 'starhive_task_dispatch',
      description:
        'Dispatch a job Task to an AgentDefinition on a device. Returns acceptance only; poll starhive_task_status for execution.',
      parameters: TASK_DISPATCH_PARAMETERS,
      timeoutMs: 30_000,
      async execute(rawArgs, exec) {
        const args = argsRecord(rawArgs)
        const agentDefId = parseAgentId(requiredString(args, 'agentDefId'))
        const version = requiredString(args, 'version')
        const deviceId = parseDeviceId(requiredString(args, 'deviceId'))
        const prompt = requiredString(args, 'prompt')
        const deadline = optionalString(args, 'deadline')
        const rawConversationId = optionalString(args, 'conversationId')
        const conversationId =
          rawConversationId === undefined ? undefined : parseConversationId(rawConversationId)
        const definition = lookupDefinition(deps.agents, agentDefId, version, deviceId)

        const identity = readExecution(exec)
        const principal = resolvePrincipal(identity, deps.policy, deps.agents)
        const causality = guardSend({
          exec,
          principal,
          targetAgentDefId: agentDefId,
          state,
        })

        const payload = {
          tool: 'starhive_task_dispatch',
          agentDefId,
          version,
          deviceId,
          prompt,
          deadline: deadline ?? null,
          conversationId: conversationId ?? null,
        }
        const derived = deriveRequestKey(
          identity,
          'starhive_task_dispatch',
          payload,
          principalKey(principal),
        )

        try {
          const submitted = deps.tasks.submit({
            entry: 'tool_dispatch',
            principal,
            kind: 'job',
            runtime: definition.runtime,
            dispatchTarget: { agentDefId, version, deviceId },
            prompt,
            requestKey: derived.requestKey,
            rootInteractionId: causality.rootInteractionId,
            ...(causality.replyToTaskId === undefined
              ? {}
              : { replyToTaskId: causality.replyToTaskId }),
            ...(deadline === undefined ? {} : { deadline }),
            ...(conversationId === undefined ? {} : { conversationId }),
          })
          return { ok: true, ...sendToolResult(submitted, derived, causality) }
        } catch (error) {
          throw asToolError(error)
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_task_status',
      description:
        'Read delivery/execution status, cancellation flag, stall flag and attempt identity for a Task.',
      parameters: TASK_STATUS_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const taskId = parseTaskId(requiredString(args, 'taskId'))
        const view = deps.tasks.get(taskId)
        if (view === undefined) {
          throw toolError('not_found', 'task does not exist', { taskId })
        }
        const mapped = outcomeForTask(view.task)
        return {
          ok: true,
          outcome: mapped.outcome,
          ...(mapped.needsHumanReview === undefined
            ? {}
            : { needsHumanReview: mapped.needsHumanReview }),
          taskId: view.task.taskId,
          status: view.task.status,
          delivery: view.task.delivery,
          cancelRequested: view.task.cancelRequested,
          stalled: view.task.stalled,
          attempt: view.attempt,
          attempts: view.attempts,
          executionSnapshot: view.executionSnapshot,
          rootInteractionId: view.origin.rootInteractionId,
          ...(view.origin.replyToTaskId === undefined
            ? {}
            : { replyToTaskId: view.origin.replyToTaskId }),
          // M1 has no artifact domain yet; keep the field so callers can rely on it.
          artifactRefs: [] as string[],
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_task_cancel',
      description: 'Request cancellation of a Task. Returns the fact flag and current status.',
      parameters: TASK_CANCEL_PARAMETERS,
      timeoutMs: 30_000,
      async execute(rawArgs, exec) {
        const args = argsRecord(rawArgs)
        const taskId = parseTaskId(requiredString(args, 'taskId'))
        const reason = optionalString(args, 'reason')
        const principal = resolvePrincipal(readExecution(exec), deps.policy, deps.agents)
        try {
          const result = deps.tasks.requestCancel(
            taskId,
            principal,
            ...(reason === undefined ? [] : [reason]),
          )
          return {
            ok: true,
            outcome: result.accepted ? 'cancel_requested' : 'too_late',
            cancelRequested: result.cancelRequested,
            status: result.status,
          }
        } catch (error) {
          throw asToolError(error)
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_todo_propose',
      description: 'Propose a todo for human decision. dedupKey makes the call idempotent.',
      parameters: TODO_PROPOSE_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const proposedAt = optionalString(args, 'proposedAt')
        if (proposedAt !== undefined && !Number.isFinite(Date.parse(proposedAt))) {
          throw toolError('invalid_arguments', '"proposedAt" must be an ISO timestamp')
        }
        try {
          const result = deps.todo.propose({
            subject: requiredString(args, 'subject'),
            title: requiredString(args, 'title'),
            body: requiredString(args, 'body'),
            dedupKey: requiredString(args, 'dedupKey'),
            ...(proposedAt === undefined ? {} : { proposedAt }),
          })
          return {
            ok: true,
            outcome: 'proposed',
            todo: result.todo,
            created: result.created,
          }
        } catch (error) {
          throw asToolError(error)
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_transcript_read',
      description:
        'Read a page of the active native session for a conversation. The cursor is opaque; pass it back verbatim.',
      parameters: TRANSCRIPT_READ_PARAMETERS,
      isConcurrencySafe: () => true,
      async execute(rawArgs) {
        const args = argsRecord(rawArgs)
        const conversationId = parseConversationId(requiredString(args, 'conversationId'))
        const rawCursor = optionalString(args, 'cursor')
        const requestedLimit = optionalInteger(args, 'limit')

        const conversation = deps.agents.getConversation(conversationId)
        if (conversation === undefined) {
          throw toolError('not_found', 'conversation does not exist', { conversationId })
        }
        const activeIndex = conversation.activeSessionIndex
        const ref = activeIndex === undefined
          ? undefined
          : conversation.sessionRefs[activeIndex]
        if (ref === undefined) {
          throw toolError('no_active_session', 'conversation has no active native session', {
            conversationId,
          })
        }

        let fromSeq = 0
        if (rawCursor !== undefined) {
          const cursor = decodeCursor(rawCursor)
          if (
            cursor.conversationId !== conversationId ||
            cursor.nativeSessionId !== ref.nativeSessionId
          ) {
            throw toolError('invalid_cursor', 'cursor belongs to another session')
          }
          fromSeq = cursor.nextSeq
        }

        const limit =
          requestedLimit === undefined
            ? state.config.transcriptPageSize
            : Math.min(Math.max(requestedLimit, 1), 200)

        const page = await deps.dshkit.readTranscript({
          sessionId: ref.nativeSessionId,
          fromSeq,
          limit,
        })
        const events = page.events.map((event) => ({
          streamId: `session:${ref.nativeSessionId}`,
          epoch: activeIndex ?? 0,
          seq: event.seq,
          type: event.type,
          occurredAt: new Date(event.time).toISOString(),
          data: event.data,
        }))
        const nextCursor = page.hasMore
          ? encodeCursor({
              v: 1,
              conversationId,
              nativeSessionId: ref.nativeSessionId,
              nextSeq: page.nextSeq,
            })
          : undefined
        return {
          ok: true,
          outcome: 'listed',
          events,
          ...(nextCursor === undefined ? {} : { nextCursor }),
        }
      },
    }),

    defineMainagentTool({
      name: 'starhive_agent_message',
      description:
        'Send a message Task to another AgentDefinition. Causality, hop budget, self-dispatch and rate limits are enforced by control.',
      parameters: AGENT_MESSAGE_PARAMETERS,
      timeoutMs: 30_000,
      async execute(rawArgs, exec) {
        const args = argsRecord(rawArgs)
        const agentDefId = parseAgentId(requiredString(args, 'agentDefId'))
        const version = requiredString(args, 'version')
        const deviceId = parseDeviceId(requiredString(args, 'deviceId'))
        const prompt = requiredString(args, 'prompt')
        const deadline = optionalString(args, 'deadline')
        const definition = lookupDefinition(deps.agents, agentDefId, version, deviceId)
        if (definition.runtime === 'tty') {
          throw toolError(
            'unsupported_runtime',
            'message tasks cannot target a tty runtime in M1',
            { runtime: definition.runtime },
          )
        }

        const identity = readExecution(exec)
        const principal = resolvePrincipal(identity, deps.policy, deps.agents)
        const causality = guardSend({
          exec,
          principal,
          targetAgentDefId: agentDefId,
          state,
        })

        const caller = callerAgentDefId(principal, deps.agents)
        const callerDefinition =
          caller === undefined ? undefined : deps.agents.getDefinition(caller)

        const payload = {
          tool: 'starhive_agent_message',
          agentDefId,
          version,
          deviceId,
          prompt,
          deadline: deadline ?? null,
        }
        const derived = deriveRequestKey(
          identity,
          'starhive_agent_message',
          payload,
          principalKey(principal),
        )

        try {
          const submitted = deps.tasks.submit({
            entry: 'agent_message',
            principal,
            kind: 'message',
            runtime: definition.runtime,
            dispatchTarget: { agentDefId, version, deviceId },
            prompt,
            requestKey: derived.requestKey,
            ...(callerDefinition === undefined
              ? {}
              : { peerPolicy: callerDefinition.peerPolicy }),
            rootInteractionId: causality.rootInteractionId,
            ...(causality.replyToTaskId === undefined
              ? {}
              : { replyToTaskId: causality.replyToTaskId }),
            policyScope: { wakeableTarget: agentDefId },
            ...(deadline === undefined ? {} : { deadline }),
          })
          return { ok: true, ...sendToolResult(submitted, derived, causality) }
        } catch (error) {
          throw asToolError(error)
        }
      },
    }),
  ]
}

/** Tool names in catalog order, used by registration tests/diagnostics. */
export const MAINAGENT_TOOL_NAMES = [
  'starhive_nodes_list',
  'starhive_agents_list',
  'starhive_conversation_open',
  'starhive_task_dispatch',
  'starhive_task_status',
  'starhive_task_cancel',
  'starhive_todo_propose',
  'starhive_transcript_read',
  'starhive_agent_message',
] as const

/** Re-exported so tests can assert definition shapes without the plugin. */
export type { AgentDefinitionDto, TodoProposalDto }
