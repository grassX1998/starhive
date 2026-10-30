/**
 * `PolicyService` — authentication, fail-closed authorization, Grants and
 * delegation re-authorization (docs/21 §1.1, §4.5, §5).
 *
 * Transaction discipline: every public operation owns exactly one
 * `store.withTx()` and writes its audit row inside it. Callers must not wrap
 * these methods in their own `withTx()` (the store rejects nesting).
 *
 * @module @starhive/control/core/policy/service
 */
import {
  agentIdSchema,
  attemptIdSchema,
  conversationIdSchema,
  deviceIdSchema,
  nativeSessionIdSchema,
  newGrantId,
  peerPolicySchema,
  principalSchema,
  type AgentId,
  type AttemptId,
  type GrantId,
  type PeerPolicy,
  type Principal,
} from '@starhive/contracts'
import type { RepositoryHandle } from '../store/index.js'
import type { StoreService } from '../store/index.js'
import { evaluateDelegatedRequest } from './delegation.js'
import { PolicyError } from './errors.js'
import { POLICY_MIGRATIONS, POLICY_REPOSITORY, POLICY_STATEMENTS } from './repository.js'
import {
  principalActor,
  readEntry,
  resolveRule,
  type RuleOutcome,
} from './rules.js'
import {
  POLICY_ACTIONS,
  type AgentDefinitionProvider,
  type AuthenticateKind,
  type Decision,
  type DelegatedActionRequest,
  type DelegationContext,
  type GrantRecord,
  type GrantStatus,
  type IssueGrantRequest,
  type RegisteredAgent,
  type StaticToken,
} from './types.js'

export interface PolicyOptions {
  readonly store: StoreService
  /** Static web token → user mapping; M1 is a single-user deployment. */
  readonly tokens?: readonly StaticToken[]
  /** Milliseconds clock; injectable so Grant expiry is deterministic in tests. */
  readonly now?: () => number
  /** Optional agents-domain adapter; without it agent auth fails closed. */
  readonly agentDefinitions?: AgentDefinitionProvider
  /** Empty = every device; otherwise tty segments are limited to this list. */
  readonly ttyDevices?: readonly string[]
}

type PolicyRepository = RepositoryHandle<typeof POLICY_STATEMENTS>

type AuthOutcome = { readonly ok: true; readonly principal: Principal } | { readonly ok: false; readonly error: PolicyError }

type ConsumeOutcome =
  | { readonly ok: true; readonly record: GrantRecord }
  | { readonly ok: false; readonly error: PolicyError }

type RevokeOutcome =
  | { readonly ok: true; readonly record: GrantRecord }
  | { readonly ok: false; readonly error: PolicyError }

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function authFailed(message: string): PolicyError {
  return new PolicyError('POLICY_AUTH_FAILED', message)
}

function invalidRequest(message: string): PolicyError {
  return new PolicyError('POLICY_INVALID_REQUEST', message)
}

type MainagentSessionCredential =
  | { readonly field: 'sessionId'; readonly value: string }
  | { readonly field: 'conversationId'; readonly value: string }
  | { readonly field: 'nativeSessionId'; readonly value: string }

/**
 * Exactly one identity field may be present. `sessionId` is the legacy alias
 * whose branch is inferred from shape; the explicit fields let a caller state
 * the branch it derived from the trusted DSH tool execution context.
 */
function readMainagentSessionCredential(
  record: Record<string, unknown>,
): MainagentSessionCredential {
  const fields = (['sessionId', 'conversationId', 'nativeSessionId'] as const).filter(
    (field) => record[field] !== undefined,
  )
  if (fields.length !== 1) {
    throw authFailed('mainagent session credentials require exactly one session id')
  }
  const field = fields[0] as MainagentSessionCredential['field']
  const value = record[field]
  if (typeof value !== 'string' || value.length === 0) {
    throw authFailed('mainagent session id must be a non-empty string')
  }
  return { field, value }
}

/** Audit marker distinguishing the two mutually exclusive mainagent branches. */
function mainagentSessionKind(principal: Principal): 'conversation' | 'native' | undefined {
  if (principal.kind !== 'mainagent_session') return undefined
  return principal.conversationId !== undefined ? 'conversation' : 'native'
}

export class PolicyService {
  readonly store: StoreService

  readonly #repo: PolicyRepository
  readonly #tokens: ReadonlyMap<string, string>
  readonly #now: () => number
  readonly #ttyDevices: readonly string[]
  #agentDefinitions: AgentDefinitionProvider | undefined

  constructor(options: PolicyOptions) {
    this.store = options.store
    this.#repo = options.store.registerRepository(POLICY_REPOSITORY, {
      migrations: POLICY_MIGRATIONS,
      statements: POLICY_STATEMENTS,
    })
    this.#tokens = new Map(
      (options.tokens ?? []).map((entry) => [entry.token, entry.userId]),
    )
    this.#now = options.now ?? Date.now
    this.#ttyDevices = [...(options.ttyDevices ?? [])]
    this.#agentDefinitions = options.agentDefinitions
  }

  /**
   * Wire the agents-domain adapter after construction (the agents plugin does
   * not exist yet in M1). Without a provider, agent authentication and the
   * `agent_message` entry fail closed.
   */
  setAgentDefinitionProvider(provider: AgentDefinitionProvider): void {
    this.#agentDefinitions = provider
  }

  // -------------------------------------------------------------------------
  // Authentication
  // -------------------------------------------------------------------------

  /**
   * Resolve credentials to a Principal and register it in `policy_principals`.
   *
   * - `web_user`: static token configured on this plugin.
   * - `mainagent_session`: DSH tool context session id. It is either the
   *   platform `cnv_…` conversation id or a DSH-native `session-…` id; exactly
   *   one identity branch is accepted and the audit row marks which one. The
   *   native branch's trust premise is the same as the conversation branch:
   *   control trusts the caller's declaration that the id came from the DSH
   *   tool execution context (docs/21 §4.4).
   * - `agent`: must carry the transport-authenticated `deviceId` and match a
   *   registered AgentDefinition bound to that device.
   * - `flow_run`: reserved for M3; fails with `POLICY_UNSUPPORTED_PRINCIPAL`.
   */
  authenticate(kind: AuthenticateKind, credentials: unknown): Principal {
    let principal: Principal
    try {
      principal = this.#resolvePrincipal(kind, credentials)
    } catch (error) {
      if (error instanceof PolicyError) this.#auditAuthFailure(kind, error)
      throw error
    }

    const actor = principalActor(principal)
    const sessionKind = mainagentSessionKind(principal)
    const at = this.#at()
    this.store.withTx(() => {
      this.#repo.run(
        'upsert_principal',
        actor,
        principal.kind,
        JSON.stringify(principal),
        at,
        at,
      )
      this.store.audit(actor, 'policy.authenticate', `principal:${actor}`, {
        kind: principal.kind,
        ...(sessionKind === undefined ? {} : { sessionKind }),
      })
    })
    return principal
  }

  #resolvePrincipal(kind: AuthenticateKind, credentials: unknown): Principal {
    const record = asRecord(credentials)
    if (record === undefined) throw authFailed('credentials must be an object')
    if (record.kind !== undefined && record.kind !== kind) {
      throw authFailed('credentials kind does not match the authenticate kind')
    }

    switch (kind) {
      case 'web_user': {
        const token = readString(record.token)
        const userId = token === undefined ? undefined : this.#tokens.get(token)
        if (userId === undefined) throw authFailed('unknown web user token')
        return { kind: 'web_user', userId }
      }
      case 'mainagent_session': {
        const credential = readMainagentSessionCredential(record)

        if (credential.field === 'conversationId') {
          const conversationId = conversationIdSchema.safeParse(credential.value)
          if (!conversationId.success) {
            throw authFailed('mainagent conversation id must be a cnv_* id')
          }
          return { kind: 'mainagent_session', conversationId: conversationId.data }
        }

        if (credential.field === 'nativeSessionId') {
          const nativeSessionId = nativeSessionIdSchema.safeParse(credential.value)
          if (!nativeSessionId.success) {
            throw authFailed('mainagent native session id is not a bounded non-empty string')
          }
          return { kind: 'mainagent_session', nativeSessionId: nativeSessionId.data }
        }

        // Legacy alias: infer the branch from the id shape.
        const conversationId = conversationIdSchema.safeParse(credential.value)
        if (conversationId.success) {
          return { kind: 'mainagent_session', conversationId: conversationId.data }
        }
        const nativeSessionId = nativeSessionIdSchema.safeParse(credential.value)
        if (!nativeSessionId.success) {
          throw authFailed('mainagent session id is not a bounded non-empty string')
        }
        return { kind: 'mainagent_session', nativeSessionId: nativeSessionId.data }
      }
      case 'agent': {
        if (record.channel !== 'transport') {
          throw authFailed('agent identity must come from an authenticated transport connection')
        }
        const agentId = agentIdSchema.safeParse(record.agentId)
        const deviceId = deviceIdSchema.safeParse(record.deviceId)
        if (!agentId.success) throw authFailed('agent id is not valid')
        if (!deviceId.success) throw authFailed('device id is not valid')

        const view = this.#agentDefinitions?.getRegisteredAgent(agentId.data)
        if (view === undefined) {
          throw authFailed('agent definition is not registered')
        }
        if (view.agentId !== agentId.data) {
          throw authFailed('agent definition does not match the claimed agent id')
        }
        if (view.deviceId !== deviceId.data) {
          throw authFailed('agent definition is not bound to the authenticated device')
        }
        return { kind: 'agent', agentId: agentId.data }
      }
      case 'flow_run':
        throw new PolicyError(
          'POLICY_UNSUPPORTED_PRINCIPAL',
          'flow_run principals land in M3',
        )
      default:
        throw authFailed(`unknown principal kind: ${String(kind)}`)
    }
  }

  #auditAuthFailure(kind: string, error: PolicyError): void {
    try {
      this.store.withTx(() => {
        this.store.audit(
          `unknown:${kind}`,
          'policy.authenticate.deny',
          `authenticate:${kind}`,
          { code: error.code, reason: error.message },
        )
      })
    } catch {
      // Keep the structured authentication error; the audit sink is unhealthy.
    }
  }

  #peerPolicyFor(agentId: AgentId): PeerPolicy | undefined {
    const view: RegisteredAgent | undefined =
      this.#agentDefinitions?.getRegisteredAgent(agentId)
    if (view === undefined || view.agentId !== agentId) return undefined
    const policy = peerPolicySchema.safeParse(view.peerPolicy)
    return policy.success ? policy.data : undefined
  }

  // -------------------------------------------------------------------------
  // Authorization (fail-closed)
  // -------------------------------------------------------------------------

  /**
   * Decide `principal × action × scope`. Every decision, allow or deny, writes
   * an audit row in the same transaction as the decision's bookkeeping.
   *
   * Unknown actions and unknown entries are denied; there is no default allow.
   */
  authorize(principal: Principal, action: string, scope: unknown): Decision {
    const parsedPrincipal = principalSchema.safeParse(principal)
    const entry = readEntry(scope)

    let decision: Decision
    let actor = 'unknown'
    if (!parsedPrincipal.success) {
      decision = {
        allowed: false,
        action,
        entry,
        code: 'POLICY_PRINCIPAL_NOT_PERMITTED',
        reason: 'principal is not a valid Principal',
      }
    } else {
      actor = principalActor(parsedPrincipal.data)
      decision = this.#decide(parsedPrincipal.data, action, scope, entry)
    }

    this.store.withTx(() => {
      this.store.audit(
        actor,
        decision.allowed ? 'policy.allow' : 'policy.deny',
        `action:${action}`,
        {
          action,
          entry,
          code: decision.code,
          reason: decision.reason,
        },
      )
    })
    return decision
  }

  #decide(
    principal: Principal,
    action: string,
    scope: unknown,
    entry: string | undefined,
  ): Decision {
    const rule = resolveRule(action, scope)
    if (rule === undefined) {
      const knownAction = (POLICY_ACTIONS as readonly string[]).includes(action)
      return {
        allowed: false,
        action,
        entry,
        principal,
        code: knownAction ? 'POLICY_ENTRY_NOT_PERMITTED' : 'POLICY_UNKNOWN_ACTION',
        reason: knownAction
          ? `action ${action} has no rule for entry ${entry ?? '<missing>'}`
          : `unknown action: ${action}`,
      }
    }

    const outcome: RuleOutcome = rule.evaluate({
      principal,
      scope,
      peerPolicyFor: (agentId) => this.#peerPolicyFor(agentId),
      ttyDevices: this.#ttyDevices,
    })
    return {
      allowed: outcome.allowed,
      action,
      entry: rule.entry === '*' ? entry : rule.entry,
      principal,
      reason: outcome.reason,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
    }
  }

  /**
   * B-side re-authorization for a delegated message turn (docs/21 §5).
   *
   * Reads the delegation snapshot, never B's own conversation authorization.
   */
  authorizeDelegated(
    delegation: DelegationContext,
    request: DelegatedActionRequest,
  ): Decision {
    const outcome = evaluateDelegatedRequest(delegation, request)
    const principal = principalSchema.safeParse(delegation?.originPrincipal)
    const actor = principal.success ? principalActor(principal.data) : 'unknown'
    const parentTaskId = readString(delegation?.parentTaskId)
    const subject =
      parentTaskId === undefined ? 'delegation:unknown' : `delegation:${parentTaskId}`
    const action = readString(request?.action) ?? 'unknown'

    const decision: Decision = {
      allowed: outcome.allowed,
      action,
      reason: outcome.reason,
      ...(outcome.code === undefined ? {} : { code: outcome.code }),
      ...(principal.success ? { principal: principal.data } : {}),
    }

    this.store.withTx(() => {
      this.store.audit(
        actor,
        decision.allowed ? 'policy.allow' : 'policy.deny',
        subject,
        {
          action,
          code: decision.code,
          reason: decision.reason,
          delegationOf: parentTaskId,
        },
      )
    })
    return decision
  }

  // -------------------------------------------------------------------------
  // Grants
  // -------------------------------------------------------------------------

  /**
   * Issue a Grant bound to one attempt. At least one of `ttlMs` / `expiresAt`
   * is required; expiry is checked by `consume()` from the database value.
   */
  issue(request: IssueGrantRequest): GrantRecord {
    const principal = principalSchema.safeParse(request.principal)
    if (!principal.success) throw invalidRequest('grant principal is not valid')
    const attemptId = attemptIdSchema.safeParse(request.attemptId)
    if (!attemptId.success) throw invalidRequest('grant attemptId is not valid')
    if (readString(request.action) === undefined) {
      throw invalidRequest('grant action must be a non-empty string')
    }
    if (!Number.isInteger(request.maxUses) || request.maxUses < 1) {
      throw invalidRequest('grant maxUses must be a positive integer')
    }

    const issuedAt = this.#at()
    const expiresAt = this.#resolveExpiry(request, this.#now())
    let scopeJson: string | undefined
    try {
      scopeJson = JSON.stringify(request.scope ?? null)
    } catch {
      throw invalidRequest('grant scope must be JSON-serializable')
    }
    if (typeof scopeJson !== 'string') {
      throw invalidRequest('grant scope must be JSON-serializable')
    }

    const grantId = newGrantId()
    const record: GrantRecord = {
      grantId,
      subject: principalActor(principal.data),
      principal: principal.data,
      action: request.action,
      scope: request.scope ?? null,
      attemptId: attemptId.data,
      maxUses: request.maxUses,
      usesRemaining: request.maxUses,
      issuedAt,
      expiresAt,
      status: 'active',
    }

    this.store.withTx(() => {
      this.#repo.run(
        'insert_grant',
        record.grantId,
        record.subject,
        JSON.stringify(record.principal),
        record.action,
        scopeJson,
        record.attemptId,
        record.maxUses,
        record.usesRemaining,
        record.issuedAt,
        record.expiresAt,
      )
      this.store.audit(record.subject, 'policy.grant.issue', `grant:${grantId}`, {
        action: record.action,
        attemptId: record.attemptId,
        maxUses: record.maxUses,
        expiresAt: record.expiresAt,
      })
    })
    return record
  }

  #resolveExpiry(request: IssueGrantRequest, now: number): string {
    if (request.expiresAt !== undefined) {
      const millis =
        request.expiresAt instanceof Date
          ? request.expiresAt.getTime()
          : Date.parse(request.expiresAt)
      if (!Number.isFinite(millis)) {
        throw invalidRequest('grant expiresAt is not a valid timestamp')
      }
      return new Date(millis).toISOString()
    }
    if (request.ttlMs !== undefined) {
      if (!Number.isFinite(request.ttlMs) || request.ttlMs <= 0) {
        throw invalidRequest('grant ttlMs must be a positive number')
      }
      return new Date(now + request.ttlMs).toISOString()
    }
    throw invalidRequest('grant requires ttlMs or expiresAt')
  }

  /**
   * Atomically consume one use.
   *
   * The conditional UPDATE is authoritative: it only succeeds for an active,
   * unexpired Grant with uses left whose attempt matches. A failed consume is
   * audited (committed) and then thrown.
   */
  consume(grantId: GrantId, attemptId: string): GrantRecord {
    const attempt = attemptIdSchema.safeParse(attemptId)
    if (!attempt.success) throw invalidRequest('consume attemptId is not valid')

    const at = this.#at()
    const outcome: ConsumeOutcome = this.store.withTx(() => {
      const result = this.#repo.run(
        'consume_grant',
        grantId,
        attempt.data,
        at,
      )
      const record = this.#readGrant(grantId)

      if (Number(result.changes) === 1 && record !== undefined) {
        this.store.audit(record.subject, 'policy.grant.consume', `grant:${grantId}`, {
          attemptId: attempt.data,
          usesRemaining: record.usesRemaining,
          status: record.status,
        })
        return { ok: true as const, record }
      }

      const error = this.#consumeFailure(record, attempt.data, at)
      this.store.audit(
        record?.subject ?? 'unknown',
        'policy.grant.consume.deny',
        `grant:${grantId}`,
        { attemptId: attempt.data, code: error.code, reason: error.message },
      )
      return { ok: false as const, error }
    })

    if (!outcome.ok) throw outcome.error
    return outcome.record
  }

  #consumeFailure(
    record: GrantRecord | undefined,
    attemptId: AttemptId,
    at: string,
  ): PolicyError {
    if (record === undefined) {
      return new PolicyError('POLICY_GRANT_NOT_FOUND', 'grant does not exist')
    }
    if (record.status === 'revoked') {
      return new PolicyError('POLICY_GRANT_REVOKED', 'grant has been revoked', {
        grantId: record.grantId,
      })
    }
    if (record.expiresAt <= at) {
      return new PolicyError('POLICY_GRANT_EXPIRED', 'grant has expired', {
        grantId: record.grantId,
        expiresAt: record.expiresAt,
      })
    }
    if (record.status === 'exhausted' || record.usesRemaining <= 0) {
      return new PolicyError('POLICY_GRANT_EXHAUSTED', 'grant has no uses remaining', {
        grantId: record.grantId,
      })
    }
    if (record.attemptId !== attemptId) {
      return new PolicyError(
        'POLICY_GRANT_ATTEMPT_MISMATCH',
        'grant is bound to a different attempt',
        { grantId: record.grantId, attemptId },
      )
    }
    return new PolicyError(
      'POLICY_GRANT_NOT_CONSUMABLE',
      'grant is not consumable in its current state',
      { grantId: record.grantId, status: record.status },
    )
  }

  /** Revoke an active Grant; revoking a non-active Grant is audited as a no-op. */
  revoke(grantId: GrantId, reason?: string): GrantRecord {
    const at = this.#at()
    const outcome: RevokeOutcome = this.store.withTx(() => {
      const existing = this.#readGrant(grantId)
      if (existing === undefined) {
        const error = new PolicyError('POLICY_GRANT_NOT_FOUND', 'grant does not exist', {
          grantId,
        })
        this.store.audit('unknown', 'policy.grant.revoke.deny', `grant:${grantId}`, {
          code: error.code,
          reason: error.message,
        })
        return { ok: false as const, error }
      }

      if (existing.status === 'active') {
        this.#repo.run('revoke_grant', at, reason ?? null, grantId)
      }
      const record = this.#readGrant(grantId) ?? existing
      this.store.audit(record.subject, 'policy.grant.revoke', `grant:${grantId}`, {
        reason: reason ?? null,
        status: record.status,
      })
      return { ok: true as const, record }
    })

    if (!outcome.ok) throw outcome.error
    return outcome.record
  }

  #readGrant(grantId: GrantId): GrantRecord | undefined {
    const row = this.#repo.get('get_grant', grantId)
    if (row === undefined) return undefined

    const revokedAt = row.revoked_at
    const revokeReason = row.revoke_reason
    return {
      grantId: String(row.grant_id) as GrantId,
      subject: String(row.subject),
      principal: JSON.parse(String(row.principal_json)) as Principal,
      action: String(row.action),
      scope: JSON.parse(String(row.scope_json)) as unknown,
      attemptId: String(row.attempt_id) as AttemptId,
      maxUses: Number(row.max_uses),
      usesRemaining: Number(row.uses_remaining),
      issuedAt: String(row.issued_at),
      expiresAt: String(row.expires_at),
      status: String(row.status) as GrantStatus,
      ...(revokedAt === null || revokedAt === undefined
        ? {}
        : { revokedAt: String(revokedAt) }),
      ...(revokeReason === null || revokeReason === undefined
        ? {}
        : { revokeReason: String(revokeReason) }),
    }
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }
}
