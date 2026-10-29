/**
 * Structured vaultsvc failures.
 *
 * Secrets must never appear in `message`/`details`; only ids and codes.
 *
 * @module @starhive/control/vaultsvc/errors
 */

export const VAULTSVC_ERROR_CODES = [
  'VAULTSVC_INVALID_REQUEST',
  'VAULTSVC_POLICY_DENIED',
  'VAULTSVC_CREDENTIAL_NOT_FOUND',
  'VAULTSVC_GRANT_NOT_FOUND',
  'VAULTSVC_GRANT_BRIDGE_BROKEN',
  'VAULTSVC_LOCKED',
  'VAULTSVC_STORE_ERROR',
] as const

export type VaultServiceErrorCode = (typeof VAULTSVC_ERROR_CODES)[number]

export class VaultServiceError extends Error {
  readonly code: VaultServiceErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: VaultServiceErrorCode,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'VaultServiceError'
    this.code = code
    this.details = details
  }
}
