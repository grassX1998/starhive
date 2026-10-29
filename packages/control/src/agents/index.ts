/**
 * `starhive-agents` — AgentDefinition versions, Conversation ↔ native-session
 * mapping and Task dispatch-target resolution (docs/21 §1.1, §3, §4.4, §5).
 *
 * Runtime dependencies are declared structurally so this domain never imports
 * `tasks` or `devices` modules (docs/21 §1.1 dependency whitelist). The plugin
 * still injects them: it only calls `tasks.setTargetResolver` and reads the
 * devices online view.
 *
 * @module @starhive/control/agents
 */
import type { Context } from '@deepseek-ai/cordis'
import { SERVICE_NAME as STORE_SERVICE } from '../core/store/index.js'
import { provide as POLICY_SERVICE } from '../core/policy/index.js'
import { Config } from './config.js'
import { AgentsService } from './service.js'
import type {
  AgentDefinitionSink,
  AgentDeviceDirectory,
  AgentTaskTargets,
} from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-agents'

/** agents depends on store/policy/transport plus the tasks wiring point. */
export const inject = [
  STORE_SERVICE,
  POLICY_SERVICE,
  'starhive.transport',
  'starhive.tasks',
  'starhive.devices',
]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.agents'

export { Config }

/**
 * Plugin entry: open the agents repository, apply config seeds, wire the
 * resolver into tasks and the definition provider into policy.
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-agents requires the "${STORE_SERVICE}" service`)
  }
  const policy = ctx.get(POLICY_SERVICE)
  if (policy === undefined) {
    throw new Error(`starhive-agents requires the "${POLICY_SERVICE}" service`)
  }
  const getService = ctx.get as unknown as (name: string) => unknown
  const tasks = getService('starhive.tasks')
  if (tasks === undefined) {
    throw new Error('starhive-agents requires the "starhive.tasks" service')
  }
  const devices = getService('starhive.devices')
  if (devices === undefined) {
    throw new Error('starhive-agents requires the "starhive.devices" service')
  }

  const service = new AgentsService({
    ...config,
    store,
    tasks: tasks as AgentTaskTargets,
    policy: policy as unknown as AgentDefinitionSink,
    devices: devices as AgentDeviceDirectory,
  })
  service.start()
  try {
    ctx.provide(provide, service)
    ctx.effect(() => () => service.stop())
  } catch (error) {
    service.stop()
    throw error
  }
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.agents': AgentsService
  }
}

export { AgentsService, type AgentsServiceOptions } from './service.js'
export { AgentsError } from './errors.js'
export {
  Config as AgentsConfig,
  resolveAgentsConfig,
  resolveDefinitionSeed,
  type ResolvedDefinitionSeed,
} from './config.js'
export {
  AGENTS_ERROR_CODES,
  type AgentDefinitionFilter,
  type AgentDefinitionProvider,
  type AgentDefinitionRecord,
  type AgentDefinitionSeed,
  type AgentDefinitionSink,
  type AgentDeviceDirectory,
  type AgentResolvedTarget,
  type AgentTargetResolutionRequest,
  type AgentTargetResolver,
  type AgentTaskTargets,
  type AgentsErrorCode,
  type AttachSessionInput,
  type ConversationFilter,
  type ConversationRecord,
  type OpenConversationInput,
  type OpenConversationResult,
} from './types.js'
export {
  AGENT_DEFINITIONS_TABLE,
  AGENTS_MIGRATIONS,
  AGENTS_REPOSITORY,
  AGENTS_STATEMENTS,
  CONVERSATIONS_TABLE,
  type AgentsStatementName,
} from './repository.js'
