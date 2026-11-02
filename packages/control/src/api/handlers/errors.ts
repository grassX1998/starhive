/**
 * Adapter-level failure shape and the final exception projection.
 *
 * Route factories throw `ApiError`; the façade's catch-all converts anything
 * thrown into the wire failure via {@link failureFrom}.
 */
import type { StarhiveApiFailure } from './types.js'

/** Adapter-level failure with a stable machine-readable code. */
export class ApiError extends Error {
  readonly code: string
  readonly details: Record<string, unknown>

  constructor(code: string, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ApiError'
    this.code = code
    this.details = details
  }
}

export function failureFrom(error: unknown): StarhiveApiFailure {
  if (error instanceof ApiError) {
    return { code: error.code, message: error.message, details: error.details }
  }
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    if (typeof record.code === 'string' && record.code.length > 0) {
      return {
        code: record.code,
        message: typeof record.message === 'string' ? record.message : record.code,
        details:
          typeof record.details === 'object' && record.details !== null
            ? (record.details as Record<string, unknown>)
            : {},
      }
    }
  }
  return {
    code: 'internal',
    message: error instanceof Error ? error.message : String(error),
    details: {},
  }
}
