/**
 * Structured task-domain failures (docs/21 §4.2, §4.3).
 *
 * Business rejections carry a stable `code` so callers (mainagent tools, web
 * RPC) can branch without parsing messages. Accepted receipts never throw:
 * late/stale evidence is audited and returned as data.
 *
 * @module @starhive/control/tasks/errors
 */

/** Machine-readable reasons a task operation failed. */
export const TASK_ERROR_CODES = [
  'invalid_request',
  'conflict',
  'policy_denied',
  'unsupported_runtime',
  'not_found',
  'invalid_state',
] as const

export type TaskErrorCode = (typeof TASK_ERROR_CODES)[number]

/** A task-domain failure with a stable code. Prompts/tokens stay out of details. */
export class TaskError extends Error {
  readonly code: TaskErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: TaskErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'TaskError'
    this.code = code
    this.details = details
  }
}
