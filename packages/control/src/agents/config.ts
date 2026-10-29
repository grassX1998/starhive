/**
 * agents domain configuration (docs/21 §1.1).
 *
 * Definitions are declarative seeds: each row is validated against the
 * contracts DTO at startup and upserted idempotently by `(agentDefId, version)`.
 *
 * @module @starhive/control/agents/config
 */
import Schema from '@deepseek-ai/schemastery'
import {
  agentDefinitionDtoSchema,
  deviceIdSchema,
  peerPolicySchema,
  taskRuntimeSchema,
  type AgentDefinitionDto,
  type DeviceId,
  type PeerPolicy,
  type TaskRuntime,
} from '@starhive/contracts'
import { AgentsError } from './errors.js'
import type { AgentDefinitionSeed } from './types.js'

/** Plugin config surface. */
export interface Config {
  /** Declarative AgentDefinition rows (idempotent by id+version). */
  definitions?: AgentDefinitionSeed[]
}

/**
 * Schemastery validator. Definition rows are validated by
 * {@link resolveDefinitionSeed} against the contracts schemas, because the
 * nested peerPolicy shape is already owned by `@starhive/contracts`.
 */
export const Config: Schema<Config> = Schema.object({
  definitions: Schema.array(Schema.any())
    .default([])
    .description('AgentDefinition seed rows (agentDefId+version upsert)'),
})

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Fully validated seed ready for storage. */
export interface ResolvedDefinitionSeed {
  readonly definition: AgentDefinitionDto
  readonly deviceId: DeviceId
}

/**
 * Validate one seed row. The definition half goes through the contracts DTO;
 * `deviceId` is the runtime binding that is intentionally not part of it.
 */
export function resolveDefinitionSeed(input: unknown, index: number): ResolvedDefinitionSeed {
  const raw = asRecord(input)
  if (raw === undefined) {
    throw new AgentsError('invalid_config', `definitions[${index}] must be an object`)
  }

  const agentDefId = raw.agentDefId ?? raw.id
  const deviceId = deviceIdSchema.safeParse(raw.deviceId)
  if (!deviceId.success) {
    throw new AgentsError(
      'invalid_config',
      `definitions[${index}].deviceId must be a dev_* identifier`,
    )
  }

  const runtime = taskRuntimeSchema.safeParse(raw.runtime)
  if (!runtime.success) {
    throw new AgentsError(
      'invalid_config',
      `definitions[${index}].runtime must be "dsh" or "tty"`,
    )
  }
  const peerPolicy = peerPolicySchema.safeParse(raw.peerPolicy)
  if (!peerPolicy.success) {
    throw new AgentsError(
      'invalid_config',
      `definitions[${index}].peerPolicy is not a valid peer policy`,
    )
  }

  const definition = agentDefinitionDtoSchema.safeParse({
    id: agentDefId,
    name: raw.name,
    version: raw.version,
    runtime: runtime.data,
    ...(raw.modelGroup === undefined ? {} : { modelGroup: raw.modelGroup }),
    tools: raw.tools,
    peerPolicy: peerPolicy.data,
    snapshot: raw.snapshot,
  })
  if (!definition.success) {
    const message = definition.error.issues
      .map((issue) => `${issue.path.join('.') || '<row>'}: ${issue.message}`)
      .join('; ')
    throw new AgentsError(
      'invalid_config',
      `definitions[${index}] does not match agentDefinitionSchema: ${message}`,
    )
  }

  return { definition: definition.data, deviceId: deviceId.data }
}

/** Fill defaults and validate every configured seed. */
export function resolveAgentsConfig(config: Config = {}): {
  definitions: ResolvedDefinitionSeed[]
} {
  const rows = config.definitions ?? []
  return { definitions: rows.map((row, index) => resolveDefinitionSeed(row, index)) }
}

/** Runtime types re-exported for callers that build seeds programmatically. */
export type { PeerPolicy, TaskRuntime }
