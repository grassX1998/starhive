/**
 * Structured agents-domain failures (docs/21 §1.1, §5).
 *
 * Resolver rejections (`unsupported_runtime`, `device_offline`) surface as
 * data-shaped `TaskError`s at the tasks acceptance point; inside agents they
 * are `AgentsError`s with a stable code so callers branch without parsing
 * messages.
 *
 * @module @starhive/control/agents/errors
 */
import type { AgentsErrorCode } from './types.js'

/** An agents-domain failure with a stable code. */
export class AgentsError extends Error {
  readonly code: AgentsErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: AgentsErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'AgentsError'
    this.code = code
    this.details = details
  }
}
