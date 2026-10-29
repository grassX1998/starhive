/**
 * Delegation context for agent messages (docs/21 §5).
 *
 * The sender's peer policy is snapshotted into the delegation. When B handles
 * the message turn, sensitive tools are re-authorized against this snapshot —
 * not against B's own interactive conversation grant.
 *
 * @module @starhive/control/core/policy/delegation
 */
import {
  peerPolicySchema,
  principalSchema,
  taskIdSchema,
  type PeerPolicy,
  type Principal,
  type TaskId,
} from '@starhive/contracts'
import { PolicyError } from './errors.js'
import type { DelegatedActionRequest, DelegationContext, PolicyDenialCode } from './types.js'

export interface DelegationDecision {
  readonly allowed: boolean
  readonly reason: string
  readonly code?: PolicyDenialCode
}

function invalid(message: string): never {
  throw new PolicyError('POLICY_INVALID_REQUEST', message)
}

/** Deep-copy a peer policy so later provider changes cannot widen a delegation. */
function snapshot(policy: PeerPolicy): PeerPolicy {
  return {
    deliverableConversations: [...policy.deliverableConversations],
    wakeableTargets: [...policy.wakeableTargets],
    requestableActions: {
      actions: [...policy.requestableActions.actions],
      resourceIds: [...policy.requestableActions.resourceIds],
    },
    replyableData: {
      classes: [...policy.replyableData.classes],
      maxBytes: policy.replyableData.maxBytes,
    },
  }
}

/**
 * Build the delegation object attached to an agent message.
 *
 * Invalid input is a programming error at the sender boundary and throws;
 * authorization outcomes are returned as data by `authorizeDelegated`.
 */
export function createDelegation(
  originPrincipal: Principal,
  peerPolicy: PeerPolicy,
  parentTaskId: TaskId,
): DelegationContext {
  const principal = principalSchema.safeParse(originPrincipal)
  if (!principal.success) invalid('delegation originPrincipal is not a valid Principal')
  const policy = peerPolicySchema.safeParse(peerPolicy)
  if (!policy.success) invalid('delegation scope is not a valid PeerPolicy')
  const taskId = taskIdSchema.safeParse(parentTaskId)
  if (!taskId.success) invalid('delegation parentTaskId is not a valid TaskId')

  return {
    originPrincipal: principal.data,
    scope: snapshot(policy.data),
    parentTaskId: taskId.data,
  }
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function parseStringArray(value: unknown): string[] | undefined | null {
  if (value === undefined) return undefined
  if (!Array.isArray(value)) return null
  const result: string[] = []
  for (const item of value) {
    if (typeof item !== 'string' || item.length === 0) return null
    result.push(item)
  }
  return result
}

/**
 * Evaluate one sensitive action against a delegation snapshot.
 *
 * This deliberately does not consult B's own AgentDefinition: a delegation is
 * the complete authority for the message turn (docs/21 §5).
 */
export function evaluateDelegatedRequest(
  delegation: DelegationContext,
  request: DelegatedActionRequest,
): DelegationDecision {
  const principal = principalSchema.safeParse(delegation?.originPrincipal)
  const policy = peerPolicySchema.safeParse(delegation?.scope)
  const parentTaskId = taskIdSchema.safeParse(delegation?.parentTaskId)
  if (!principal.success || !policy.success || !parentTaskId.success) {
    return {
      allowed: false,
      code: 'POLICY_MALFORMED_SCOPE',
      reason: 'delegation is incomplete or malformed',
    }
  }

  const scope = asRecord(request)
  const action = scope?.action
  if (typeof action !== 'string' || action.length === 0) {
    return {
      allowed: false,
      code: 'POLICY_MALFORMED_SCOPE',
      reason: 'delegated action must be a non-empty string',
    }
  }

  const resourceIds = parseStringArray(scope?.resourceIds)
  const replyRecord = scope?.reply === undefined ? undefined : asRecord(scope.reply)
  const replyClasses = parseStringArray(replyRecord?.classes)
  const replyBytes = replyRecord?.bytes
  if (
    resourceIds === null ||
    replyClasses === null ||
    (replyBytes !== undefined &&
      (typeof replyBytes !== 'number' ||
        !Number.isFinite(replyBytes) ||
        replyBytes < 0)) ||
    (scope?.reply !== undefined && replyRecord === undefined)
  ) {
    return {
      allowed: false,
      code: 'POLICY_MALFORMED_SCOPE',
      reason: 'delegated request has invalid fields',
    }
  }

  if (!policy.data.requestableActions.actions.includes(action)) {
    return {
      allowed: false,
      code: 'POLICY_PEER_REQUESTABLE_ACTION',
      reason: `action ${action} is outside the delegated requestable actions`,
    }
  }

  const allowedResources = policy.data.requestableActions.resourceIds
  const unknownResource = (resourceIds ?? []).find(
    (resourceId) => !allowedResources.some((allowed) => allowed === resourceId),
  )
  if (unknownResource !== undefined) {
    return {
      allowed: false,
      code: 'POLICY_PEER_REQUESTABLE_ACTION',
      reason: `resource ${unknownResource} is outside the delegated scope`,
    }
  }

  const allowedClasses = policy.data.replyableData.classes
  const unknownClass = (replyClasses ?? []).find(
    (className) => !allowedClasses.some((allowed) => allowed === className),
  )
  if (unknownClass !== undefined) {
    return {
      allowed: false,
      code: 'POLICY_PEER_REPLYABLE_DATA',
      reason: `reply class ${unknownClass} is outside the delegated scope`,
    }
  }

  if (replyBytes !== undefined && replyBytes > policy.data.replyableData.maxBytes) {
    return {
      allowed: false,
      code: 'POLICY_PEER_REPLYABLE_DATA',
      reason: `reply of ${replyBytes} bytes exceeds the delegated ${policy.data.replyableData.maxBytes}-byte limit`,
    }
  }

  return { allowed: true, reason: 'action is within the delegated scope' }
}
