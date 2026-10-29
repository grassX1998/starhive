/**
 * Scenario / Project DTOs (docs/21 §3, docs/11 §4.3/§4.8).
 *
 * Scenario and FlowDefinition are **orthogonal** dimensions (INV-1): the
 * `flowIds` link is a many-to-many association, not a parent/child relation,
 * and is optional until the M3 flow domain starts populating it.
 *
 * Project is deliberately a thin entity: its stable identity plus the scenario
 * it belongs to and a repo path are enough for review targets. Review facts
 * (`lastReviewedAt`) are recorded here so projections do not recompute them.
 *
 * @module @starhive/contracts/scenario
 */
import { z } from 'zod'
import {
  flowIdSchema,
  projectIdSchema,
  resourceIdSchema,
  scenarioIdSchema,
} from './ids.js'

/**
 * Scenario DTO. `projectIds` is derived from the projects bound to the
 * scenario; `resourceRefs` references registered `res_` resources.
 */
export const scenarioDtoSchema = z
  .object({
    id: scenarioIdSchema,
    name: z.string().min(1),
    description: z.string().min(1).optional(),
    resourceRefs: z.array(resourceIdSchema),
    projectIds: z.array(projectIdSchema),
    /** Many-to-many association with FlowDefinition (INV-1); M3 wires it. */
    flowIds: z.array(flowIdSchema).optional(),
    createdAt: z.string().datetime(),
  })
  .strict()
export type ScenarioDto = z.infer<typeof scenarioDtoSchema>

/** Project DTO (thin: stable review target identity). */
export const projectDtoSchema = z
  .object({
    id: projectIdSchema,
    name: z.string().min(1),
    /** Repository path/locator; omitted until a resource is attached. */
    repoPath: z.string().min(1).optional(),
    scenarioId: scenarioIdSchema,
    /** Review fact: last time a review run targeted this project. */
    lastReviewedAt: z.string().datetime().optional(),
  })
  .strict()
export type ProjectDto = z.infer<typeof projectDtoSchema>
