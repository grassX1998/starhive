/**
 * Review-domain errors (docs/21 §1.1, §4.6).
 *
 * @module @starhive/control/review/errors
 */
export const REVIEW_ERROR_CODES = [
  'invalid_config',
  'definition_not_found',
  'config_not_found',
  'run_not_found',
  'run_not_finished',
  'not_review_run',
] as const
export type ReviewErrorCode = (typeof REVIEW_ERROR_CODES)[number]

export class ReviewError extends Error {
  readonly code: ReviewErrorCode
  readonly details: Record<string, unknown>

  constructor(code: ReviewErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ReviewError'
    this.code = code
    this.details = details
  }
}
