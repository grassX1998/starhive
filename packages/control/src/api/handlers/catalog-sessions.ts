/**
 * Catalog + session-management routes.
 *
 * "Catalog" covers the scenario/project/resource lists and the node-side agent
 * session catalog (`agents/sessions/*`, `workspaces`, `fs`); the
 * `sessions` half is the session-management metadata surface
 * (`sm-projects`, `session-project`, `sessions-managed`,
 * `clock-reset`).
 */
import { z } from 'zod'
import {
  deviceIdSchema,
  flowIdSchema,
  nativeSessionIdSchema,
  projectIdSchema,
  resourceIdSchema,
  scenarioIdSchema,
} from '@starhive/contracts'
import { emptySchema, parse } from './validation.js'
import { requireDeviceOps, requireSessionsMgmt } from './requires.js'
import type { HandlerScope, RouteTable } from './types.js'

const scenarioUpsertSchema = z
  .object({
    scenarioId: scenarioIdSchema.optional(),
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    resourceRefs: z.array(resourceIdSchema).optional(),
    flowIds: z.array(flowIdSchema).optional(),
  })
  .strict()

const scenarioGetSchema = z
  .object({
    scenarioId: scenarioIdSchema,
  })
  .strict()

const projectListSchema = z
  .object({
    scenarioId: scenarioIdSchema.optional(),
  })
  .strict()

const projectUpsertSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    name: z.string().min(1),
    repoPath: z.string().min(1).optional(),
    scenarioId: scenarioIdSchema,
    lastReviewedAt: z.string().datetime().optional(),
  })
  .strict()

const projectDeleteSchema = z
  .object({
    projectId: projectIdSchema,
  })
  .strict()

/**
 * Session-management projects are a separate concept from the scenario-bound
 * `projects/*` review targets, so they get their own `sm-projects/*` namespace
 * instead of shadowing the existing endpoints.
 */
const smProjectUpsertSchema = z
  .object({
    projectId: projectIdSchema.optional(),
    name: z.string().min(1).max(200),
  })
  .strict()

const smProjectDeleteSchema = z
  .object({
    projectId: projectIdSchema,
  })
  .strict()

const sessionProjectSetSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    projectId: projectIdSchema.nullable(),
  })
  .strict()

const clockResetRecordSchema = z
  .object({
    nativeSessionId: nativeSessionIdSchema,
    kind: z.enum(['restore', 'unstar']),
  })
  .strict()

const scenarioDeleteSchema = z
  .object({
    scenarioId: scenarioIdSchema,
  })
  .strict()

const resourceRegisterSchema = z
  .object({
    resourceId: resourceIdSchema.optional(),
    description: z.string().min(1).optional(),
    deviceId: deviceIdSchema.optional(),
  })
  .strict()

export function createCatalogSessionsRoutes(scope: HandlerScope): RouteTable {
  const { deps } = scope

  return {
    'agents/sessions/list': (payload) => requireDeviceOps(deps).agentList(payload),

    'agents/sessions/create': (payload) => requireDeviceOps(deps).agentCreate(payload),

    'agents/sessions/get': (payload) => requireDeviceOps(deps).agentGet(payload),

    'agents/sessions/rename': (payload) => requireDeviceOps(deps).agentRename(payload),

    'agents/sessions/terminate': (payload) =>
      requireDeviceOps(deps).agentTerminate(payload),

    'scenarios/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'scenarios/list')
      return deps.scenarios.listScenarios()
    },

    'scenarios/get': (payload) => {
      const input = parse(scenarioGetSchema, payload, 'scenarios/get')
      return deps.scenarios.getScenario(input.scenarioId) ?? null
    },

    'scenarios/upsert': (payload) => {
      const input = parse(scenarioUpsertSchema, payload, 'scenarios/upsert')
      return deps.scenarios.upsertScenario({
        ...(input.scenarioId === undefined ? {} : { id: input.scenarioId }),
        name: input.name,
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.resourceRefs === undefined ? {} : { resourceRefs: input.resourceRefs }),
        ...(input.flowIds === undefined ? {} : { flowIds: input.flowIds }),
      })
    },

    'projects/list': (payload) => {
      const input = parse(projectListSchema, payload ?? {}, 'projects/list')
      return deps.scenarios.listProjects(
        input.scenarioId === undefined ? {} : { scenarioId: input.scenarioId },
      )
    },

    'projects/upsert': (payload) => {
      const input = parse(projectUpsertSchema, payload, 'projects/upsert')
      return deps.scenarios.upsertProject({
        ...(input.projectId === undefined ? {} : { id: input.projectId }),
        name: input.name,
        ...(input.repoPath === undefined ? {} : { repoPath: input.repoPath }),
        scenarioId: input.scenarioId,
        ...(input.lastReviewedAt === undefined
          ? {}
          : { lastReviewedAt: input.lastReviewedAt }),
      })
    },

    'projects/delete': (payload) => {
      const input = parse(projectDeleteSchema, payload, 'projects/delete')
      return { deleted: deps.scenarios.deleteProject(input.projectId) }
    },

    'sm-projects/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'sm-projects/list')
      return requireSessionsMgmt(deps).listProjects()
    },

    'sm-projects/upsert': (payload) => {
      const input = parse(smProjectUpsertSchema, payload, 'sm-projects/upsert')
      return requireSessionsMgmt(deps).upsertProject({
        ...(input.projectId === undefined ? {} : { id: input.projectId }),
        name: input.name,
      })
    },

    'sm-projects/delete': (payload) => {
      const input = parse(smProjectDeleteSchema, payload, 'sm-projects/delete')
      return { deleted: requireSessionsMgmt(deps).deleteProject(input.projectId) }
    },

    'session-project/set': (payload) => {
      const input = parse(sessionProjectSetSchema, payload, 'session-project/set')
      return requireSessionsMgmt(deps).setProject(input.nativeSessionId, input.projectId)
    },

    'sessions-managed/list': async (payload, signal) => {
      parse(emptySchema, payload ?? {}, 'sessions-managed/list')
      return { sessions: await requireSessionsMgmt(deps).listManaged({ signal }) }
    },

    'clock-reset/record': (payload) => {
      const input = parse(clockResetRecordSchema, payload, 'clock-reset/record')
      return requireSessionsMgmt(deps).recordClockReset(input.nativeSessionId, input.kind)
    },

    'scenarios/delete': (payload) => {
      const input = parse(scenarioDeleteSchema, payload, 'scenarios/delete')
      return { deleted: deps.scenarios.deleteScenario(input.scenarioId) }
    },

    'resources/list': (payload) => {
      parse(emptySchema, payload ?? {}, 'resources/list')
      return deps.scenarios.listResources()
    },

    'resources/register': (payload) => {
      const input = parse(resourceRegisterSchema, payload, 'resources/register')
      return deps.scenarios.registerResource({
        ...(input.resourceId === undefined ? {} : { id: input.resourceId }),
        ...(input.description === undefined ? {} : { description: input.description }),
        ...(input.deviceId === undefined ? {} : { deviceId: input.deviceId }),
      })
    },
  }
}
