/**
 * todo-domain error codes (docs/21 §1.1, INV-2).
 *
 * Stable machine-readable codes so the API adapter can forward failures and
 * tests can assert the decision guard without matching prose.
 *
 * @module @starhive/control/todo/errors
 */
export const TODO_ERROR_CODES = [
  'invalid_proposal',
  'invalid_decision',
  'illegal_transition',
  'todo_not_found',
  'todo_not_accepted',
  'tasks_unavailable',
  'dispatch_conflict',
] as const

export type TodoErrorCode = (typeof TODO_ERROR_CODES)[number]

export class TodoError extends Error {
  readonly code: TodoErrorCode
  readonly details: Record<string, unknown>

  constructor(code: TodoErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'TodoError'
    this.code = code
    this.details = details
  }
}
