/**
 * Memory-domain errors (docs/21 §1.1, §4.6; docs/16 §1).
 *
 * @module @starhive/control/memory/errors
 */
export const MEMORY_ERROR_CODES = [
  'invalid_request',
  'transcript_unavailable',
  'transcript_gap',
  'not_archived',
  'watermark_regression',
  'fact_not_found',
  'candidate_not_found',
  'candidate_conflict',
  'invalid_fact_file',
  'flow_unavailable',
] as const
export type MemoryErrorCode = (typeof MEMORY_ERROR_CODES)[number]

export class MemoryError extends Error {
  readonly code: MemoryErrorCode
  readonly details: Record<string, unknown>

  constructor(code: MemoryErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'MemoryError'
    this.code = code
    this.details = details
  }
}
