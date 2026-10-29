/**
 * `starhive-mainagent` — the nine-tool command surface (docs/21 §5, §6).
 *
 * The plugin collects the sibling services by runtime name and registers every
 * definition through dshkit, so DSH API drift stays behind `core/dshkit`.
 * Tools are unregistered with the owning fiber.
 *
 * @module @starhive/control/mainagent
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import type {
  AgentsPort,
  AuditPort,
  DevicesPort,
  MainagentConfig,
  PolicyPort,
  TasksPort,
  TodoPort,
  ToolRegistryPort,
} from './ports.js'
import { createMainagentTools } from './tools.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-mainagent'

/** mainagent consumes the domain services plus policy/dshkit/audit sinks. */
export const inject = [
  'starhive.store',
  'starhive.policy',
  'starhive.dshkit',
  'starhive.tasks',
  'starhive.agents',
  'starhive.devices',
  'starhive.todo',
]

/** Plugin config surface: loop/abuse guard knobs. */
export interface Config extends MainagentConfig {}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  maxHop: Schema.number().min(1).default(2).description('trusted causal-chain hop budget'),
  rateLimitMax: Schema.number().min(1).default(10).description('sends per window per principal'),
  rateLimitWindowMs: Schema.number().min(1).default(60_000).description('rate-limit window'),
  transcriptPageSize: Schema.number().min(1).default(100).description('transcript page size'),
})

function getService<T>(ctx: Context, serviceName: string): T | undefined {
  return (ctx.get as unknown as (name: string) => T | undefined)(serviceName)
}

/**
 * Plugin entry: register all nine tools with dshkit. Any missing dependency is
 * a startup error (the tool face must not be partially available).
 */
export function apply(ctx: Context, config: Config): void {
  const store = getService<AuditPort>(ctx, 'starhive.store')
  if (store === undefined) throw new Error('starhive-mainagent requires the "starhive.store" service')
  const policy = getService<PolicyPort>(ctx, 'starhive.policy')
  if (policy === undefined) throw new Error('starhive-mainagent requires the "starhive.policy" service')
  const dshkit = getService<ToolRegistryPort>(ctx, 'starhive.dshkit')
  if (dshkit === undefined) throw new Error('starhive-mainagent requires the "starhive.dshkit" service')
  const tasks = getService<TasksPort>(ctx, 'starhive.tasks')
  const agents = getService<AgentsPort>(ctx, 'starhive.agents')
  const devices = getService<DevicesPort>(ctx, 'starhive.devices')
  const todo = getService<TodoPort>(ctx, 'starhive.todo')
  if (tasks === undefined) throw new Error('starhive-mainagent requires the "starhive.tasks" service')
  if (agents === undefined) throw new Error('starhive-mainagent requires the "starhive.agents" service')
  if (devices === undefined) throw new Error('starhive-mainagent requires the "starhive.devices" service')
  if (todo === undefined) throw new Error('starhive-mainagent requires the "starhive.todo" service')

  const tools = createMainagentTools({
    tasks,
    agents,
    devices,
    todo,
    policy,
    dshkit,
    audit: store,
    config,
  })

  const disposers: Array<() => void> = []
  try {
    for (const definition of tools) {
      disposers.push(dshkit.registerTool(definition))
    }
    ctx.effect(() => () => {
      for (const dispose of disposers.splice(0).reverse()) dispose()
    })
  } catch (error) {
    for (const dispose of disposers.splice(0).reverse()) dispose()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, Config, apply }

export { createMainagentTools, MAINAGENT_TOOL_NAMES } from './tools.js'
export {
  MainagentToolError,
  RateLimiter,
  asToolError,
  auditDenied,
  deriveCausality,
  deriveIdempotency,
  deriveRequestKey,
  principalKey,
  readExecution,
  resolveMainagentConfig,
  resolvePrincipal,
  sha256Hex,
  stableStringify,
  toolError,
  type Causality,
  type IdempotencyIdentity,
  type MainagentToolErrorCode,
  type ToolExecutionLike,
} from './context.js'
export {
  compileParameters,
  defineMainagentTool,
  textResult,
  type CompiledToolDefinition,
  type JsonSchemaNode,
  type ParameterMap,
  type ParameterSpec,
} from './tool-schema.js'
export {
  DEFAULT_MAINAGENT_CONFIG,
  type AgentsPort,
  type AuditPort,
  type DevicesPort,
  type DshEventLike,
  type DshTranscriptPageLike,
  type DshkitPort,
  type MainagentConfig,
  type MainagentDependencies,
  type PolicyPort,
  type ResolvedMainagentConfig,
  type TasksPort,
  type TodoPort,
  type ToolRegistryPort,
} from './ports.js'
