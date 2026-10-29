/**
 * Four-segment peer policy evaluation (docs/21 §5).
 *
 * The segments are independent; the first miss decides the denial code. Only
 * the requested dimensions are checked, so a message that does not target a
 * conversation or agent does not need the corresponding segment to be
 * non-empty.
 *
 * @module @starhive/control/core/policy/peer-policy
 */
import type { PeerPolicy } from '@starhive/contracts'
import type { PolicyDenialCode } from './types.js'

export type PeerSegment =
  | 'deliverableConversations'
  | 'wakeableTargets'
  | 'requestableActions'
  | 'replyableData'

/** Requested message dimensions; absent fields are not checked. */
export interface PeerRequest {
  readonly deliverableConversationId?: string
  readonly wakeableTarget?: string
  readonly requestable?: {
    readonly actions: readonly string[]
    readonly resourceIds: readonly string[]
  }
  readonly reply?: {
    readonly classes: readonly string[]
    readonly bytes?: number
  }
}

export type PeerCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false
      readonly segment: PeerSegment
      readonly code: PolicyDenialCode
      readonly reason: string
    }

function deny(
  segment: PeerSegment,
  code: PolicyDenialCode,
  reason: string,
): PeerCheckResult {
  return { ok: false, segment, code, reason }
}

/** Evaluate a peer policy against the requested dimensions, fail-closed. */
export function evaluatePeerPolicy(
  policy: PeerPolicy,
  request: PeerRequest,
): PeerCheckResult {
  const conversationId = request.deliverableConversationId
  if (
    conversationId !== undefined &&
    !policy.deliverableConversations.some((id) => id === conversationId)
  ) {
    return deny(
      'deliverableConversations',
      'POLICY_PEER_DELIVERABLE_CONVERSATION',
      `conversation ${conversationId} is not deliverable under this peer policy`,
    )
  }

  const targetAgentId = request.wakeableTarget
  if (
    targetAgentId !== undefined &&
    !policy.wakeableTargets.some((id) => id === targetAgentId)
  ) {
    return deny(
      'wakeableTargets',
      'POLICY_PEER_WAKEABLE_TARGET',
      `agent ${targetAgentId} is not wakeable under this peer policy`,
    )
  }

  if (request.requestable !== undefined) {
    const allowedActions = policy.requestableActions.actions
    const unknownAction = request.requestable.actions.find(
      (action) => !allowedActions.includes(action),
    )
    if (unknownAction !== undefined) {
      return deny(
        'requestableActions',
        'POLICY_PEER_REQUESTABLE_ACTION',
        `action ${unknownAction} is not requestable under this peer policy`,
      )
    }

    const allowedResources = policy.requestableActions.resourceIds
    const unknownResource = request.requestable.resourceIds.find(
      (resourceId) => !allowedResources.some((id) => id === resourceId),
    )
    if (unknownResource !== undefined) {
      return deny(
        'requestableActions',
        'POLICY_PEER_REQUESTABLE_ACTION',
        `resource ${unknownResource} is not requestable under this peer policy`,
      )
    }
  }

  if (request.reply !== undefined) {
    const allowedClasses = policy.replyableData.classes
    const unknownClass = request.reply.classes.find(
      (className) => !allowedClasses.some((allowed) => allowed === className),
    )
    if (unknownClass !== undefined) {
      return deny(
        'replyableData',
        'POLICY_PEER_REPLYABLE_DATA',
        `reply class ${unknownClass} is not allowed under this peer policy`,
      )
    }

    if (
      request.reply.bytes !== undefined &&
      request.reply.bytes > policy.replyableData.maxBytes
    ) {
      return deny(
        'replyableData',
        'POLICY_PEER_REPLYABLE_DATA',
        `reply of ${request.reply.bytes} bytes exceeds the ${policy.replyableData.maxBytes}-byte limit`,
      )
    }
  }

  return { ok: true }
}
