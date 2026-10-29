/**
 * AgentDefinition DTO (docs/21 §3, §5).
 *
 * A definition is versioned configuration: runtime shape, model group, tool
 * whitelist, and the four-segment peer policy. `snapshot` pins the frozen config
 * hash so an execution can be traced back to exactly one revision.
 *
 * @module @starhive/contracts/agent-definition
 */
import { z } from 'zod'
import { agentIdSchema } from './ids.js'
import { peerPolicySchema, taskRuntimeSchema } from './task.js'

/** Lowercase SHA-256 of the frozen configuration snapshot. */
export const agentSnapshotHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected lowercase SHA-256 hex')

export const agentDefinitionDtoSchema = z
  .object({
    id: agentIdSchema,
    name: z.string().min(1),
    version: z.string().min(1),
    /** `dsh` structured session or `tty` terminal agent (docs/21 §4.4). */
    runtime: taskRuntimeSchema,
    modelGroup: z.string().min(1).optional(),
    /** Tool whitelist; empty means no tools are granted. */
    tools: z.array(z.string().min(1)),
    peerPolicy: peerPolicySchema,
    snapshot: agentSnapshotHashSchema,
  })
  .strict()
export type AgentDefinitionDto = z.infer<typeof agentDefinitionDtoSchema>
