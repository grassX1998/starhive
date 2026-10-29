/**
 * Structured policy failures.
 *
 * Authentication and Grant operations throw {@link PolicyError} so callers can
 * branch on `code` instead of parsing messages. `authorize()` never throws for
 * a business denial; it returns a {@link Decision} with `allowed: false`.
 *
 * @module @starhive/control/core/policy/errors
 */

/** Machine-readable reasons a policy operation failed. */
export const POLICY_ERROR_CODES = [
  'POLICY_AUTH_FAILED',
  'POLICY_UNSUPPORTED_PRINCIPAL',
  'POLICY_INVALID_REQUEST',
  'POLICY_GRANT_NOT_FOUND',
  'POLICY_GRANT_EXPIRED',
  'POLICY_GRANT_EXHAUSTED',
  'POLICY_GRANT_REVOKED',
  'POLICY_GRANT_ATTEMPT_MISMATCH',
  'POLICY_GRANT_NOT_CONSUMABLE',
] as const

export type PolicyErrorCode = (typeof POLICY_ERROR_CODES)[number]

/**
 * A policy failure with a stable code.
 *
 * Secrets (tokens, prompts, credentials) must never be placed in `message` or
 * `details`; audit rows and logs read both fields.
 */
export class PolicyError extends Error {
  readonly code: PolicyErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: PolicyErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'PolicyError'
    this.code = code
    this.details = details
  }
}
