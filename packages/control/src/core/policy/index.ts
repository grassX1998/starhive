/**
 * `starhive-core-policy` — control subject authentication, fail-closed
 * authorization, Grants and peer communication policy (docs/21 §1.1, §4.5, §5).
 *
 * The plugin owns no business data: principals and Grants live in core-store
 * tables registered by {@link PolicyService}; AgentDefinition peer policies are
 * read through `AgentDefinitionProvider`, supplied by the agents domain once it
 * lands. Without a provider, agent authentication and `agent_message`
 * submissions fail closed.
 *
 * @module @starhive/control/core/policy
 */
import type { Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { SERVICE_NAME as STORE_SERVICE } from '../store/index.js'
import { PolicyService } from './service.js'
import type { StaticToken } from './types.js'

/** Cordis plugin name used by loader diagnostics and profile rows. */
export const name = 'starhive-core-policy'

/** core-policy is a consumer of the single-writer store. */
export const inject = [STORE_SERVICE]

/** Service exposed to sibling control plugins. */
export const provide = 'starhive.policy'

/** Config surface: M1 web authentication is a static token map. */
export interface Config {
  tokens?: StaticToken[]
  /** Empty = every device; otherwise tty view/input/createShell/terminate are limited. */
  ttyDevices?: string[]
}

/** Schemastery validator for {@link Config}. */
export const Config: Schema<Config> = Schema.object({
  tokens: Schema.array(
    Schema.object({
      token: Schema.string().required().description('Bearer token accepted for web users'),
      userId: Schema.string().required().description('principal userId for this token'),
    }),
  )
    .default([])
    .description('static web token → user mapping (M1)'),
  ttyDevices: Schema.array(Schema.string())
    .default([])
    .description('tty device allowlist (empty = all devices)'),
})

/**
 * Plugin entry: register the policy repository, expose `starhive.policy`, and
 * reuse the owning store's lifetime (no independent resources to close).
 */
export function apply(ctx: Context, config: Config): void {
  const store = ctx.get(STORE_SERVICE)
  if (store === undefined) {
    throw new Error(`starhive-core-policy requires the "${STORE_SERVICE}" service`)
  }
  const service = new PolicyService({
    store,
    tokens: config.tokens ?? [],
    ttyDevices: config.ttyDevices ?? [],
  })
  ctx.provide(provide, service)
}

/** Object-plugin form for `ctx.plugin()` / tests. */
export const plugin = { name, inject, provide, Config, apply }

declare module '@deepseek-ai/cordis' {
  interface Context {
    'starhive.policy': PolicyService
  }
}

export { PolicyService, type PolicyOptions } from './service.js'
export { PolicyError, POLICY_ERROR_CODES, type PolicyErrorCode } from './errors.js'
export {
  POLICY_ACTIONS,
  type AgentDefinitionProvider,
  type AuthenticateKind,
  type Decision,
  type DelegatedActionRequest,
  type DelegationContext,
  type GrantRecord,
  type GrantStatus,
  type IssueGrantRequest,
  type PolicyAction,
  type PolicyDenialCode,
  type RegisteredAgent,
  type ReplyDataClass,
  type StaticToken,
} from './types.js'
export {
  POLICY_RULES,
  principalActor,
  readEntry,
  resolveRule,
  samePrincipal,
  type PolicyRule,
  type RuleContext,
  type RuleOutcome,
} from './rules.js'
export {
  evaluatePeerPolicy,
  type PeerCheckResult,
  type PeerRequest,
  type PeerSegment,
} from './peer-policy.js'
export {
  createDelegation,
  evaluateDelegatedRequest,
  type DelegationDecision,
} from './delegation.js'
export {
  POLICY_MIGRATIONS,
  POLICY_REPOSITORY,
  POLICY_STATEMENTS,
  type PolicyStatementName,
} from './repository.js'
