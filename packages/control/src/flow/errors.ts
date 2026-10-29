/**
 * flow-domain error codes (docs/21 §1.1, §3, §3.11).
 *
 * Same shape as tasks/todo/scenarios: one Error subclass with a stable
 * machine-readable `code` plus structured details, so the API adapter can
 * forward failures without parsing prose.
 *
 * @module @starhive/control/flow/errors
 */
export const FLOW_ERROR_CODES = [
  'invalid_definition',
  'invalid_trigger',
  'definition_not_found',
  'definition_version_exists',
  'trigger_not_found',
  'run_not_found',
  'invalid_transition',
] as const

export type FlowErrorCode = (typeof FLOW_ERROR_CODES)[number]

export class FlowError extends Error {
  readonly code: FlowErrorCode
  readonly details: Record<string, unknown>

  constructor(code: FlowErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'FlowError'
    this.code = code
    this.details = details
  }
}
