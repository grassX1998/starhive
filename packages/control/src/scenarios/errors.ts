/**
 * scenarios-domain error codes (docs/21 §1.1).
 *
 * Mirrors the tasks/agents pattern: one Error subclass with a stable
 * machine-readable `code` plus structured details, so the API adapter can
 * forward failures without parsing messages.
 *
 * @module @starhive/control/scenarios/errors
 */
export const SCENARIO_ERROR_CODES = [
  'invalid_scenario',
  'invalid_project',
  'invalid_resource',
  'scenario_not_found',
  'project_not_found',
  'scenario_has_projects',
  'resource_not_found',
] as const

export type ScenarioErrorCode = (typeof SCENARIO_ERROR_CODES)[number]

export class ScenarioError extends Error {
  readonly code: ScenarioErrorCode
  readonly details: Record<string, unknown>

  constructor(code: ScenarioErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'ScenarioError'
    this.code = code
    this.details = details
  }
}
