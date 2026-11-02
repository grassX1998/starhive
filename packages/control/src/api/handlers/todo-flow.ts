/**
 * Todo and flow routes. Todo dispatch resolves the AgentDefinition revision
 * here so the todo service receives an already-bound runtime target.
 */
import { z } from 'zod'
import {
  agentIdSchema,
  deviceIdSchema,
  flowIdSchema,
  flowRunIdSchema,
  flowRunStatusSchema,
  flowTriggerSchema,
  scenarioIdSchema,
  stepDefSchema,
  todoDecisionActionSchema,
  todoStatusSchema,
  todoSubjectKindSchema,
} from '@starhive/contracts'
import { ApiError } from './errors.js'
import { emptySchema, parse } from './validation.js'
import type { HandlerScope, RouteTable } from './types.js'

const todoListSchema = z
  .object({
    subjectKind: todoSubjectKindSchema.optional(),
    status: todoStatusSchema.optional(),
    /** Same-dimension OR over real Scenario ids. */
    scenarioIds: z.array(scenarioIdSchema).optional(),
    /** Flow association state; v3 roadmap filters use linked/unlinked. */
    flowState: z.enum(['linked', 'unlinked']).optional(),
  })
  .strict()

const todoGetSchema = z
  .object({
    todoId: z.string().min(1),
  })
  .strict()

const todoProposeSchema = z
  .object({
    subject: z.string().min(1),
    subjectKind: todoSubjectKindSchema.optional(),
    subjectId: z.string().min(1).optional(),
    scenarioId: scenarioIdSchema.optional(),
    flowRef: z.string().min(1).optional(),
    title: z.string().min(1),
    body: z.string().min(1),
    dedupKey: z.string().min(1),
    proposedAt: z.string().datetime().optional(),
  })
  .strict()

const todoDecideSchema = z
  .object({
    todoId: z.string().min(1),
    action: todoDecisionActionSchema,
    promptSupplement: z.string().min(1).max(64 * 1024).optional(),
  })
  .strict()

const todoDispatchSchema = z
  .object({
    todoId: z.string().min(1),
    agentDefId: agentIdSchema,
    deviceId: deviceIdSchema,
    /** Omit to use the latest AgentDefinition revision. */
    version: z.string().min(1).optional(),
    prompt: z.string().min(1).max(64 * 1024).optional(),
  })
  .strict()

const flowDefinitionPublishSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    name: z.string().min(1),
    kind: z.enum(['automation', 'review', 'memory_maint']),
    version: z.string().min(1).optional(),
    stepDefs: z.array(stepDefSchema).min(1),
    trigger: flowTriggerSchema.optional(),
    scenarioIds: z.array(scenarioIdSchema).optional(),
  })
  .strict()

const flowDefinitionGetSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
  })
  .strict()

const flowDefinitionVersionsSchema = z
  .object({
    definitionId: flowIdSchema,
  })
  .strict()

const flowDefinitionDeleteSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
  })
  .strict()

const flowStartSchema = z
  .object({
    definitionId: flowIdSchema,
    version: z.string().min(1).optional(),
    inputs: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const flowRunGetSchema = z
  .object({
    runId: flowRunIdSchema,
  })
  .strict()

const flowRunListSchema = z
  .object({
    definitionId: flowIdSchema.optional(),
    status: flowRunStatusSchema.optional(),
    limit: z.number().int().positive().max(500).optional(),
  })
  .strict()

const flowTriggerFireSchema = z
  .object({
    triggerId: z.string().min(1),
  })
  .strict()

export function createTodoFlowRoutes(scope: HandlerScope): RouteTable {
  const { deps, principal } = scope

  return {
    'todo/list': (payload) => {
      const input = parse(todoListSchema, payload ?? {}, 'todo/list')
      return deps.todo.list({
        ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.scenarioIds === undefined ? {} : { scenarioIds: input.scenarioIds }),
        ...(input.flowState === undefined ? {} : { flowState: input.flowState }),
      })
    },

    'todo/get': (payload) => {
      const input = parse(todoGetSchema, payload, 'todo/get')
      return deps.todo.get(input.todoId) ?? null
    },

    'todo/propose': (payload) => {
      const input = parse(todoProposeSchema, payload, 'todo/propose')
      return deps.todo.propose({
        subject: input.subject,
        ...(input.subjectKind === undefined ? {} : { subjectKind: input.subjectKind }),
        ...(input.subjectId === undefined ? {} : { subjectId: input.subjectId }),
        ...(input.scenarioId === undefined ? {} : { scenarioId: input.scenarioId }),
        ...(input.flowRef === undefined ? {} : { flowRef: input.flowRef }),
        title: input.title,
        body: input.body,
        dedupKey: input.dedupKey,
        ...(input.proposedAt === undefined ? {} : { proposedAt: input.proposedAt }),
      })
    },

    'todo/decide': (payload) => {
      const input = parse(todoDecideSchema, payload, 'todo/decide')
      return deps.todo.decide(
        input.todoId,
        input.action,
        principal,
        ...(input.promptSupplement === undefined ? [] : [input.promptSupplement]),
      )
    },

    'todo/dispatch': (payload) => {
      const input = parse(todoDispatchSchema, payload, 'todo/dispatch')
      const definition =
        input.version === undefined
          ? deps.agents.getDefinition(input.agentDefId)
          : deps.agents.getDefinition(input.agentDefId, input.version)
      if (definition === undefined) {
        throw new ApiError('agent_not_found', 'AgentDefinition does not exist', {
          agentDefId: input.agentDefId,
          ...(input.version === undefined ? {} : { version: input.version }),
        })
      }
      if (definition.deviceId !== input.deviceId) {
        throw new ApiError('device_mismatch', 'AgentDefinition is not bound to this device', {
          agentDefId: input.agentDefId,
          expectedDeviceId: definition.deviceId,
        })
      }
      return deps.todo.dispatchTodo(
        input.todoId,
        {
          agentDefId: input.agentDefId,
          version: definition.version,
          deviceId: input.deviceId,
          runtime: definition.runtime,
          ...(input.prompt === undefined ? {} : { prompt: input.prompt }),
        },
        principal,
      )
    },

    'flow/definitions/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'flow/definitions/list')
      return deps.flow.listDefinitions()
    },

    'flow/definitions/get': (payload) => {
      const input = parse(flowDefinitionGetSchema, payload, 'flow/definitions/get')
      return deps.flow.getDefinition(input.definitionId, input.version) ?? null
    },

    'flow/definitions/versions': (payload) => {
      const input = parse(flowDefinitionVersionsSchema, payload, 'flow/definitions/versions')
      return deps.flow.listDefinitionVersions(input.definitionId)
    },

    'flow/definitions/publish': (payload) => {
      const input = parse(flowDefinitionPublishSchema, payload, 'flow/definitions/publish')
      return deps.flow.publishDefinition({
        ...(input.definitionId === undefined ? {} : { id: input.definitionId }),
        name: input.name,
        kind: input.kind,
        ...(input.version === undefined ? {} : { version: input.version }),
        stepDefs: input.stepDefs,
        ...(input.trigger === undefined ? {} : { trigger: input.trigger }),
        ...(input.scenarioIds === undefined ? {} : { scenarioIds: input.scenarioIds }),
      })
    },

    'flow/definitions/delete': (payload) => {
      const input = parse(flowDefinitionDeleteSchema, payload, 'flow/definitions/delete')
      return { deleted: deps.flow.deleteDefinition(input.definitionId, input.version) }
    },

    'flow/start': (payload) => {
      const input = parse(flowStartSchema, payload, 'flow/start')
      return deps.flow.start(input.definitionId, input.version, input.inputs ?? {})
    },

    'flow/runs/get': (payload) => {
      const input = parse(flowRunGetSchema, payload, 'flow/runs/get')
      return deps.flow.getRun(input.runId) ?? null
    },

    'flow/runs/list': (payload) => {
      const input = parse(flowRunListSchema, payload ?? {}, 'flow/runs/list')
      return deps.flow.listRuns({
        ...(input.definitionId === undefined ? {} : { definitionId: input.definitionId }),
        ...(input.status === undefined ? {} : { status: input.status }),
        ...(input.limit === undefined ? {} : { limit: input.limit }),
      })
    },

    'flow/triggers/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'flow/triggers/list')
      return deps.flow.listTriggers()
    },

    'flow/trigger/fire': (payload) => {
      const input = parse(flowTriggerFireSchema, payload, 'flow/trigger/fire')
      return deps.flow.fireTrigger(input.triggerId)
    },
  }
}
