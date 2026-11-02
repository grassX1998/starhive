/**
 * Agent definitions/conversations and task submission/lifecycle routes.
 *
 * Task submission is the one place the adapter derives a contracts requestKey;
 * the rule lives in `request-key.ts` so it cannot drift from the validation
 * schema used here.
 */
import { z } from 'zod'
import {
  agentIdSchema,
  conversationIdSchema,
  conversationTitleSchema,
  deviceIdSchema,
  taskDeliverySchema,
  taskIdSchema,
  taskKindSchema,
  taskRuntimeSchema,
  taskStatusSchema,
} from '@starhive/contracts'
import type { TaskListFilter } from '../../tasks/index.js'
import { ApiError } from './errors.js'
import { parse } from './validation.js'
import { requestKeyFor } from './request-key.js'
import type { HandlerScope, RouteTable } from './types.js'

const agentsListSchema = z
  .object({
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

const conversationsOpenSchema = z
  .object({
    agentDefId: agentIdSchema,
    deviceId: deviceIdSchema,
    topicKey: z.string().min(1),
    title: conversationTitleSchema.optional(),
  })
  .strict()

const conversationsListSchema = z
  .object({
    agentDefId: agentIdSchema.optional(),
    deviceId: deviceIdSchema.optional(),
    activeOnly: z.boolean().optional(),
  })
  .strict()

const conversationsGetSchema = z
  .object({
    conversationId: conversationIdSchema,
  })
  .strict()

const conversationsRenameSchema = z
  .object({
    conversationId: conversationIdSchema,
    title: conversationTitleSchema,
  })
  .strict()

const commandSchema = z
  .object({
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    cwd: z.string().min(1).optional(),
  })
  .strict()

const taskSubmitSchema = z
  .object({
    agentDefId: agentIdSchema,
    version: z.string().min(1),
    deviceId: deviceIdSchema,
    kind: taskKindSchema.optional(),
    prompt: z.string().min(1).max(64 * 1024),
    /** Web draft submission id; the server derives the contracts requestKey. */
    draftId: z.string().min(1),
    /** Selected Conversation; the task's target binds inside it. */
    conversationId: conversationIdSchema.optional(),
    command: commandSchema.optional(),
  })
  .strict()

const taskGetSchema = z
  .object({
    taskId: taskIdSchema,
  })
  .strict()

const taskListSchema = z
  .object({
    status: taskStatusSchema.optional(),
    kind: taskKindSchema.optional(),
    runtime: taskRuntimeSchema.optional(),
    delivery: taskDeliverySchema.optional(),
    stalled: z.boolean().optional(),
    cancelRequested: z.boolean().optional(),
    deviceId: deviceIdSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const taskCancelSchema = z
  .object({
    taskId: taskIdSchema,
    reason: z.string().min(1).optional(),
  })
  .strict()

const taskResolveSchema = z
  .object({
    taskId: taskIdSchema,
    to: z.enum(['succeeded', 'failed', 'cancelled']),
    by: z.enum(['human', 'verification']),
    rationale: z.string().min(1),
  })
  .strict()

export function createAgentsTasksRoutes(scope: HandlerScope): RouteTable {
  const { deps, principal } = scope

  return {
    'agents/list': (payload) => {
      const input = parse(agentsListSchema, payload ?? {}, 'agents/list')
      return deps.agents.listDefinitions(
        input.deviceId === undefined ? {} : { deviceId: input.deviceId },
      )
    },

    'conversations/open': (payload) => {
      const input = parse(conversationsOpenSchema, payload, 'conversations/open')
      const definition = deps.agents.getDefinition(input.agentDefId)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition does not exist', {
          agentDefId: input.agentDefId,
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.agents.openConversation({
        agentDefId: input.agentDefId,
        deviceId: input.deviceId,
        topicKey: input.topicKey,
        ...(input.title === undefined ? {} : { title: input.title }),
        origin: 'direct',
      })
    },

    'conversations/list': (payload) => {
      const input = parse(conversationsListSchema, payload ?? {}, 'conversations/list')
      return deps.agents.listConversations({
        ...(input.agentDefId === undefined ? {} : { agentDefId: input.agentDefId }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
        ...(input.activeOnly === undefined ? {} : { activeOnly: input.activeOnly }),
      })
    },

    'conversations/get': (payload) => {
      const input = parse(conversationsGetSchema, payload, 'conversations/get')
      return deps.agents.getConversation(input.conversationId) ?? null
    },

    'conversations/rename': (payload) => {
      const input = parse(conversationsRenameSchema, payload, 'conversations/rename')
      return deps.agents.rename(input.conversationId, input.title, principal)
    },

    'tasks/submit': (payload) => {
      const input = parse(taskSubmitSchema, payload, 'tasks/submit')
      const definition = deps.agents.getDefinition(input.agentDefId, input.version)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition version does not exist', {
          agentDefId: input.agentDefId,
          version: input.version,
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.tasks.submit({
        entry: 'direct',
        principal,
        kind: input.kind ?? 'job',
        runtime: definition.runtime,
        dispatchTarget: {
          agentDefId: input.agentDefId,
          version: input.version,
          deviceId: input.deviceId,
        },
        prompt: input.prompt,
        ...(input.command === undefined ? {} : { command: input.command }),
        ...(input.conversationId === undefined
          ? {}
          : { conversationId: input.conversationId }),
        requestKey: requestKeyFor(principal, input),
      })
    },

    'tasks/get': (payload) => {
      const input = parse(taskGetSchema, payload, 'tasks/get')
      return deps.tasks.get(input.taskId) ?? null
    },

    'tasks/list': (payload) => {
      const input = parse(taskListSchema, payload ?? {}, 'tasks/list')
      const filter: TaskListFilter = {
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.kind === undefined ? {} : { kind: input.kind }),
        ...(input.runtime === undefined ? {} : { runtime: input.runtime }),
        ...(input.delivery === undefined ? {} : { delivery: input.delivery }),
        ...(input.stalled === undefined ? {} : { stalled: input.stalled }),
        ...(input.cancelRequested === undefined ? {} : { cancelRequested: input.cancelRequested }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      }
      return deps.tasks.list(filter)
    },

    'tasks/cancel': (payload) => {
      const input = parse(taskCancelSchema, payload, 'tasks/cancel')
      return deps.tasks.requestCancel(
        input.taskId,
        principal,
        ...(input.reason === undefined ? [] : [input.reason]),
      )
    },

    'tasks/resolve': (payload) => {
      const input = parse(taskResolveSchema, payload, 'tasks/resolve')
      return deps.tasks.resolve(input.taskId, input.to, input.by, input.rationale, principal)
    },
  }
}
