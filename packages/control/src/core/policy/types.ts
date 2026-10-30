/**
 * Public policy types shared by rules, the service and tests.
 *
 * @module @starhive/control/core/policy/types
 */
import type {
  AgentId,
  AttemptId,
  DeviceId,
  GrantId,
  PeerPolicy,
  Principal,
  TaskId,
} from '@starhive/contracts'

/**
 * Actions the rule table knows about. Anything else is denied as unknown,
 * which is what makes `authorize()` fail-closed.
 *
 * `vault.use` is a real M4 row: web user allowed, other principals denied.
 * `device.*` rows are the M5 governance surface: only web_user may deploy,
 * approve or revoke; mainagent may read approved devices (oracle-plan §4).
 */
export const POLICY_ACTIONS = [
  'task.submit',
  'task.cancel',
  'tty.view',
  'tty.input',
  'tty.createShell',
  'tty.terminate',
  'vault.use',
  'device.view',
  'device.deploy',
  'device.approve',
  'device.revoke',
  'fs.list',
] as const

export type PolicyAction = (typeof POLICY_ACTIONS)[number]

/** Principal kinds accepted by {@link import('./service.js').PolicyService.authenticate}. */
export type AuthenticateKind = Principal['kind']

/** Reply data class from the contracts peer policy (no zod dependency here). */
export type ReplyDataClass = PeerPolicy['replyableData']['classes'][number]

/** Why an authorization request was denied. */
export type PolicyDenialCode =
  | 'POLICY_UNKNOWN_ACTION'
  | 'POLICY_ENTRY_NOT_PERMITTED'
  | 'POLICY_MALFORMED_SCOPE'
  | 'POLICY_PRINCIPAL_NOT_PERMITTED'
  | 'POLICY_PEER_DELIVERABLE_CONVERSATION'
  | 'POLICY_PEER_WAKEABLE_TARGET'
  | 'POLICY_PEER_REQUESTABLE_ACTION'
  | 'POLICY_PEER_REPLYABLE_DATA'
  | 'POLICY_CANCEL_NOT_INITIATOR'
  | 'POLICY_DELEGATION_OUT_OF_SCOPE'
  | 'POLICY_TTY_DEVICE_NOT_ALLOWED'
  | 'POLICY_NOT_IMPLEMENTED'

/**
 * Result of `authorize()`. Denials are data, not exceptions, so callers can
 * audit/report them without a try/catch.
 */
export interface Decision {
  readonly allowed: boolean
  readonly action: string
  readonly reason: string
  readonly code?: PolicyDenialCode
  readonly principal?: Principal
  /** Entry selected from the scope (`direct`, `agent_message`, ...). */
  readonly entry?: string
}

/** Static web token → user mapping (M1 single-user deployment). */
export interface StaticToken {
  readonly token: string
  readonly userId: string
}

/**
 * What policy needs from the (not yet built) agents domain.
 *
 * `deviceId` is the transport-authenticated device the message arrived on; the
 * policy refuses an agent whose definition is not bound to it.
 */
export interface RegisteredAgent {
  readonly agentId: AgentId
  readonly deviceId: DeviceId
  readonly peerPolicy: PeerPolicy
}

/**
 * Decoupling point for docs/21 §5 peerPolicy: the agents domain supplies
 * definitions, core-policy never stores them (docs/21 §1.1 "不持有业务数据").
 */
export interface AgentDefinitionProvider {
  getRegisteredAgent(agentId: AgentId): RegisteredAgent | undefined
}

/** One issued capability: principal × scope × validity × uses × attempt. */
export type GrantStatus = 'active' | 'revoked' | 'exhausted'

export interface GrantRecord {
  readonly grantId: GrantId
  readonly subject: string
  readonly principal: Principal
  readonly action: string
  readonly scope: unknown
  readonly attemptId: AttemptId
  readonly maxUses: number
  readonly usesRemaining: number
  readonly issuedAt: string
  readonly expiresAt: string
  readonly status: GrantStatus
  readonly revokedAt?: string
  readonly revokeReason?: string
}

export interface IssueGrantRequest {
  readonly principal: Principal
  /** Action the Grant authorizes (kept opaque to the skeleton). */
  readonly action: string
  /** Action-specific scope, JSON-serializable. */
  readonly scope?: unknown
  readonly attemptId: string
  readonly maxUses: number
  /** Relative lifetime; one of `ttlMs` / `expiresAt` is required. */
  readonly ttlMs?: number
  /** Absolute lifetime; one of `ttlMs` / `expiresAt` is required. */
  readonly expiresAt?: string | Date
}

/**
 * Delegation carried by an agent message (docs/21 §5).
 *
 * B re-authorizes sensitive tools against `scope`, never against its own
 * interactive conversation grant. `parentTaskId` keeps the audit trail tied to
 * the sending Task.
 */
export interface DelegationContext {
  readonly originPrincipal: Principal
  readonly scope: PeerPolicy
  readonly parentTaskId: TaskId
}

/** A sensitive action B wants to perform inside a delegation. */
export interface DelegatedActionRequest {
  readonly action: string
  readonly resourceIds?: readonly string[]
  readonly reply?: {
    readonly classes?: readonly string[]
    readonly bytes?: number
  }
}
