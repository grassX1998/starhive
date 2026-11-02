/**
 * Idempotency key derivation for task submission.
 *
 * The web draft id is the caller key; the request hash binds every field that
 * changes the task's meaning, so resubmitting the same draft with a different
 * prompt is a different request. This module depends on types only.
 */
import { createHash } from 'node:crypto'
import { requestKeySchema, type Principal, type RequestKey } from '@starhive/contracts'

export function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

/** The subset of `tasks/submit` that determines the request hash. */
export interface RequestKeyInput {
  readonly agentDefId: string
  readonly version: string
  readonly deviceId: string
  readonly kind?: string
  readonly prompt: string
  readonly command?: unknown
  readonly conversationId?: string
  readonly draftId: string
}

export function requestKeyFor(principal: Principal, input: RequestKeyInput): RequestKey {
  const requestHash = sha256(
    JSON.stringify({
      agentDefId: input.agentDefId,
      version: input.version,
      deviceId: input.deviceId,
      kind: input.kind ?? 'job',
      prompt: input.prompt,
      command: input.command ?? null,
      conversationId: input.conversationId ?? null,
    }),
  )
  return requestKeySchema.parse({
    key: input.draftId,
    requestHash,
    callerScope: `web_user:${principal.kind === 'web_user' ? principal.userId : 'web'}`,
  })
}
