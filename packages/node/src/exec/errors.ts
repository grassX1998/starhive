/**
 * Stable error codes for the node executor and its DSH adapter.
 *
 * Executor failures are classified before they become receipts: a failure
 * before any side effect is a `failed` result, while an unobservable stop or
 * post-prompt failure is an `uncertainty` (docs/21 §4.3).
 *
 * @module @starhive/node/exec/errors
 */

export type ExecErrorCode =
  | 'invalid_config'
  | 'invalid_dispatch'
  | 'invalid_cancel'
  | 'dsh_session_create_failed'
  | 'dsh_session_resume_failed'
  | 'dsh_prompt_failed'
  | 'dsh_cancel_failed'
  | 'dsh_transcript_failed'
  | 'command_failed'

export class ExecError extends Error {
  override readonly name = 'ExecError'

  constructor(
    readonly code: ExecErrorCode,
    message: string,
    readonly detail?: unknown,
  ) {
    super(message)
  }
}

/** Normalize an arbitrary thrown value into an {@link ExecError}. */
export function normalizeExecError(error: unknown, code: ExecErrorCode): ExecError {
  if (error instanceof ExecError) return error
  const message = error instanceof Error ? error.message : String(error)
  return new ExecError(code, message, error)
}
