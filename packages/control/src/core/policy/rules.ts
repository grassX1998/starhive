/**
 * Fail-closed authorization rule table (docs/21 §1.1 core-policy, §4.4 tty).
 *
 * Rules are data: one row per (action, entry) pair plus an evaluator. Anything
 * not matched by a row is denied, and an unknown action never falls through to
 * an allow.
 *
 * M3 replaces the tty placeholders with the four permission segments
 * (`view`/`input`/`createShell`/`terminate`). `view`/`input` default-allow the
 * single-user web principal; `createShell`/`terminate` additionally require
 * explicit target parameters. A configured device allowlist limits every
 * segment. M4 replaces the `vault.use` placeholder: the web user may use vault
 * capabilities, every other principal is denied and audited.
 *
 * @module @starhive/control/core/policy/rules
 */
import {
  principalIdentity,
  principalSchema,
  type AgentId,
  type PeerPolicy,
  type Principal,
} from '@starhive/contracts'
import { evaluatePeerPolicy, type PeerRequest } from './peer-policy.js'
import type { PolicyDenialCode } from './types.js'

/** What a single rule row may inspect while deciding. */
export interface RuleContext {
  readonly principal: Principal
  readonly scope: unknown
  readonly peerPolicyFor: (agentId: AgentId) => PeerPolicy | undefined
  /** Empty = no device allowlist; otherwise every tty segment is limited. */
  readonly ttyDevices: readonly string[]
}

export interface RuleOutcome {
  readonly allowed: boolean
  readonly reason: string
  readonly code?: PolicyDenialCode
}

export interface PolicyRule {
  readonly action: string
  /** `'*'` matches any entry; otherwise the scope's `entry` must equal it. */
  readonly entry: '*' | string
  readonly description: string
  readonly evaluate: (context: RuleContext) => RuleOutcome
}

const allow = (reason: string): RuleOutcome => ({ allowed: true, reason })
const deny = (code: PolicyDenialCode, reason: string): RuleOutcome => ({
  allowed: false,
  code,
  reason,
})

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

/** Read `scope.entry`; absent/malformed entries match no specific row. */
export function readEntry(scope: unknown): string | undefined {
  const record = asRecord(scope)
  const entry = record?.entry
  return typeof entry === 'string' && entry.length > 0 ? entry : undefined
}

/** `undefined` = absent, `null` = malformed. */
function optionalString(value: unknown): string | undefined | null {
  if (value === undefined) return undefined
  if (typeof value !== 'string' || value.length === 0) return null
  return value
}

/** `undefined` = absent, `null` = malformed. */
function optionalStringArray(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return null
    result.push(item)
  }
  return result
}

type ParsedRequestable = NonNullable<PeerRequest['requestable']>
type ParsedReply = NonNullable<PeerRequest['reply']>

function parseRequestable(value: unknown): ParsedRequestable | undefined | null {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined) return null
  const actions = optionalStringArray(record.actions)
  const resourceIds = optionalStringArray(record.resourceIds)
  if (actions === null || resourceIds === null) return null
  return { actions: actions ?? [], resourceIds: resourceIds ?? [] }
}

function parseReply(value: unknown): ParsedReply | undefined | null {
  if (value === undefined) return undefined
  const record = asRecord(value)
  if (record === undefined) return null
  const classes = optionalStringArray(record.classes)
  if (classes === null) return null
  let bytes: number | undefined
  if (record.bytes !== undefined) {
    if (
      typeof record.bytes !== 'number' ||
      !Number.isFinite(record.bytes) ||
      record.bytes < 0
    ) {
      return null
    }
    bytes = record.bytes
  }
  return { classes: classes ?? [], bytes }
}

/**
 * Principal identity in audit rows, tables and Grant subjects.
 *
 * Delegates to contracts so policy and the mainagent idempotency scope cannot
 * drift (docs/21 §4.4: native sessions use `mainagent:native:<id>`).
 */
export function principalActor(principal: Principal): string {
  return principalIdentity(principal)
}

/** Same principal identity (including the flow_run step attempt). */
export function samePrincipal(a: Principal, b: Principal): boolean {
  if (a.kind !== b.kind) return false
  switch (a.kind) {
    case 'web_user':
      return b.kind === 'web_user' && a.userId === b.userId
    case 'mainagent_session':
      return (
        b.kind === 'mainagent_session' &&
        a.conversationId === b.conversationId &&
        a.nativeSessionId === b.nativeSessionId
      )
    case 'agent':
      return b.kind === 'agent' && a.agentId === b.agentId
    case 'flow_run':
      return (
        b.kind === 'flow_run' &&
        a.flowRunId === b.flowRunId &&
        a.stepAttemptId === b.stepAttemptId
      )
  }
}

/**
 * Direct and relayed entries: human-facing principals only. An agent principal
 * must use the `agent_message` entry, where its peer policy applies.
 */
function submitDirect(context: RuleContext): RuleOutcome {
  if (
    context.principal.kind === 'web_user' ||
    context.principal.kind === 'mainagent_session'
  ) {
    return allow(`${context.principal.kind} may use the direct/relayed entry`)
  }
  return deny(
    'POLICY_PRINCIPAL_NOT_PERMITTED',
    `${context.principal.kind} may not use the direct/relayed entry; agent messages use the peer-policy entry`,
  )
}

/**
 * Agent message entry: the source agent's AgentDefinition peerPolicy is the
 * only authority. The four segments are checked independently.
 */
function submitAgentMessage(context: RuleContext): RuleOutcome {
  const scope = asRecord(context.scope)
  if (scope === undefined) {
    return deny('POLICY_MALFORMED_SCOPE', 'agent_message scope must be an object')
  }
  if (context.principal.kind !== 'agent') {
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      'only an agent principal may use the agent_message entry',
    )
  }

  const policy = context.peerPolicyFor(context.principal.agentId)
  if (policy === undefined) {
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      `agent ${context.principal.agentId} has no registered AgentDefinition with a peer policy`,
    )
  }

  const conversationId = optionalString(scope.deliverableConversationId)
  const wakeableTarget = optionalString(scope.wakeableTarget)
  const requestable = parseRequestable(scope.requestable)
  const reply = parseReply(scope.reply)
  if (
    conversationId === null ||
    wakeableTarget === null ||
    requestable === null ||
    reply === null
  ) {
    return deny('POLICY_MALFORMED_SCOPE', 'agent_message scope has invalid fields')
  }

  const check = evaluatePeerPolicy(policy, {
    deliverableConversationId: conversationId,
    wakeableTarget,
    requestable,
    reply,
  })
  if (!check.ok) return deny(check.code, check.reason)
  return allow('peer policy allows every requested segment')
}

/** Cancellation: only the initiating principal itself or a web user. */
function cancelTask(context: RuleContext): RuleOutcome {
  const scope = asRecord(context.scope)
  const target = principalSchema.safeParse(scope?.targetPrincipal)
  if (!target.success) {
    return deny(
      'POLICY_MALFORMED_SCOPE',
      'task.cancel scope must carry a valid targetPrincipal',
    )
  }
  if (context.principal.kind === 'web_user') {
    return allow('web user may cancel any task')
  }
  if (samePrincipal(context.principal, target.data)) {
    return allow('initiator may cancel its own task')
  }
  return deny(
    'POLICY_CANCEL_NOT_INITIATOR',
    'only the initiating principal or a web user may cancel this task',
  )
}

/**
 * `vault.use` (M4): the single-user deployment lets the web user request
 * capabilities; every other principal is denied. The vault broker still
 * re-checks Grant state/attempt independently (docs/16 §2.2 L2/L3).
 */
function vaultUse(context: RuleContext): RuleOutcome {
  if (context.principal.kind === 'web_user') {
    return allow('web user may use vault capabilities')
  }
  return deny(
    'POLICY_PRINCIPAL_NOT_PERMITTED',
    `${context.principal.kind} may not use vault capabilities`,
  )
}

// ---------------------------------------------------------------------------
// device governance (oracle-plan §4)
// ---------------------------------------------------------------------------

/**
 * `device.view`: the web user and the mainagent may read devices. The
 * mainagent is read-only by design and never receives deploy/approve/revoke.
 */
function deviceView(context: RuleContext): RuleOutcome {
  if (
    context.principal.kind === 'web_user' ||
    context.principal.kind === 'mainagent_session'
  ) {
    return allow(`${context.principal.kind} may read approved devices`)
  }
  return deny(
    'POLICY_PRINCIPAL_NOT_PERMITTED',
    `${context.principal.kind} may not read devices`,
  )
}

/** Deploy/approve/revoke are security governance: web user only. */
function deviceGovernance(action: string): (context: RuleContext) => RuleOutcome {
  return (context) => {
    if (context.principal.kind === 'web_user') {
      return allow(`web user may ${action}`)
    }
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      `${context.principal.kind} may not ${action}; device governance requires a web user`,
    )
  }
}

// ---------------------------------------------------------------------------
// tty segments (docs/21 §4.4)
// ---------------------------------------------------------------------------

interface TtyTarget {
  readonly deviceId: string
  readonly streamId?: string
}

type TtyTargetResult =
  | { readonly ok: true; readonly target: TtyTarget }
  | { readonly ok: false; readonly code: PolicyDenialCode; readonly reason: string }

/** Parse the target parameters every tty segment requires. */
function readTtyTarget(scope: unknown): TtyTargetResult {
  const record = asRecord(scope)
  if (record === undefined) {
    return { ok: false, code: 'POLICY_MALFORMED_SCOPE', reason: 'tty scope must be an object' }
  }
  const deviceId = optionalString(record.deviceId)
  const streamId = optionalString(record.streamId)
  if (deviceId === null || streamId === null) {
    return {
      ok: false,
      code: 'POLICY_MALFORMED_SCOPE',
      reason: 'tty scope fields must be non-empty strings',
    }
  }
  if (deviceId === undefined) {
    return {
      ok: false,
      code: 'POLICY_MALFORMED_SCOPE',
      reason: 'tty scope requires an explicit deviceId',
    }
  }
  return {
    ok: true,
    target: streamId === undefined ? { deviceId } : { deviceId, streamId },
  }
}

function humanTtyPrincipal(principal: Principal): boolean {
  return principal.kind === 'web_user' || principal.kind === 'mainagent_session'
}

function ttyDeviceAllowed(context: RuleContext, deviceId: string): boolean {
  return context.ttyDevices.length === 0 || context.ttyDevices.includes(deviceId)
}

/** `view` / `input`: the single-user M3 default is allow, bounded by the allowlist. */
function observeTty(context: RuleContext, segment: 'view' | 'input'): RuleOutcome {
  if (!humanTtyPrincipal(context.principal)) {
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      `${context.principal.kind} may not ${segment} a terminal stream`,
    )
  }
  const parsed = readTtyTarget(context.scope)
  if (!parsed.ok) return deny(parsed.code, parsed.reason)
  if (!ttyDeviceAllowed(context, parsed.target.deviceId)) {
    return deny(
      'POLICY_TTY_DEVICE_NOT_ALLOWED',
      `device ${parsed.target.deviceId} is outside the tty allowlist`,
    )
  }
  return allow(`tty.${segment} allowed for ${context.principal.kind}`)
}

/** `createShell`: explicit deviceId, human principal, allowlist. */
function createTtyShell(context: RuleContext): RuleOutcome {
  if (!humanTtyPrincipal(context.principal)) {
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      `${context.principal.kind} may not create a shell`,
    )
  }
  const parsed = readTtyTarget(context.scope)
  if (!parsed.ok) return deny(parsed.code, parsed.reason)
  if (!ttyDeviceAllowed(context, parsed.target.deviceId)) {
    return deny(
      'POLICY_TTY_DEVICE_NOT_ALLOWED',
      `device ${parsed.target.deviceId} is outside the tty allowlist`,
    )
  }
  return allow('shell creation allowed with an explicit device target')
}

/** `terminate`: deviceId + streamId are both mandatory; the api re-checks claim. */
function terminateTty(context: RuleContext): RuleOutcome {
  if (context.principal.kind !== 'web_user') {
    return deny(
      'POLICY_PRINCIPAL_NOT_PERMITTED',
      'only a web user may terminate a terminal session',
    )
  }
  const parsed = readTtyTarget(context.scope)
  if (!parsed.ok) return deny(parsed.code, parsed.reason)
  if (parsed.target.streamId === undefined) {
    return deny('POLICY_MALFORMED_SCOPE', 'tty.terminate requires an explicit streamId')
  }
  if (!ttyDeviceAllowed(context, parsed.target.deviceId)) {
    return deny(
      'POLICY_TTY_DEVICE_NOT_ALLOWED',
      `device ${parsed.target.deviceId} is outside the tty allowlist`,
    )
  }
  return allow('terminate allowed for an explicitly targeted stream')
}

/**
 * The whole M1 rule set as data. Adding an action means adding rows here; no
 * code path can allow an action that has no row.
 */
export const POLICY_RULES: readonly PolicyRule[] = [
  {
    action: 'task.submit',
    entry: 'direct',
    description: 'direct UI submission',
    evaluate: submitDirect,
  },
  {
    action: 'task.submit',
    entry: 'relay',
    description: 'mainagent relayed submission',
    evaluate: submitDirect,
  },
  {
    action: 'task.submit',
    entry: 'agent_message',
    description: 'agent message submission, subject to the source peer policy',
    evaluate: submitAgentMessage,
  },
  {
    action: 'task.cancel',
    entry: '*',
    description: 'cancellation by the initiator or a web user',
    evaluate: cancelTask,
  },
  {
    action: 'tty.view',
    entry: '*',
    description: 'observe a terminal stream (single-user M3 default allow, allowlist-bounded)',
    evaluate: (context) => observeTty(context, 'view'),
  },
  {
    action: 'tty.input',
    entry: '*',
    description: 'type into a terminal stream (single-user M3 default allow)',
    evaluate: (context) => observeTty(context, 'input'),
  },
  {
    action: 'tty.createShell',
    entry: '*',
    description: 'create/spawn an ops shell (explicit deviceId required)',
    evaluate: createTtyShell,
  },
  {
    action: 'tty.terminate',
    entry: '*',
    description: 'kill a terminal session (explicit deviceId + streamId required)',
    evaluate: terminateTty,
  },
  {
    action: 'vault.use',
    entry: '*',
    description: 'vault capability use: web user allowed, other principals denied',
    evaluate: vaultUse,
  },
  {
    action: 'device.view',
    entry: '*',
    description: 'read devices: web user and mainagent, never governance-only facts',
    evaluate: deviceView,
  },
  {
    action: 'device.deploy',
    entry: '*',
    description: 'deploy/upgrade/rollback/uninstall/rotate: web user only',
    evaluate: deviceGovernance('deploy devices'),
  },
  {
    action: 'device.approve',
    entry: '*',
    description: 'approve/reject a pending enrollment: web user only',
    evaluate: deviceGovernance('approve devices'),
  },
  {
    action: 'device.revoke',
    entry: '*',
    description: 'revoke an approved device: web user only',
    evaluate: deviceGovernance('revoke devices'),
  },
  {
    action: 'fs.list',
    entry: '*',
    description: 'list remote directories: web user only',
    evaluate: deviceGovernance('list remote directories'),
  },
]

/** Look up the row for `(action, entry)`; undefined means deny. */
export function resolveRule(action: string, scope: unknown): PolicyRule | undefined {
  const entry = readEntry(scope)
  return POLICY_RULES.find(
    (rule) => rule.action === action && (rule.entry === '*' || rule.entry === entry),
  )
}
