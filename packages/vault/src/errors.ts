/**
 * Structured vault failures.
 *
 * Callers branch on `code`, never on messages. Secrets and plaintext must never
 * appear in `message`/`details`: both may reach audit rows and logs.
 *
 * @module @starhive/vault/errors
 */

/** Machine-readable reasons a vault operation failed. */
export const VAULT_ERROR_CODES = [
  'VAULT_LOCKED',
  'VAULT_ALREADY_UNLOCKED',
  'VAULT_BAD_PASSPHRASE',
  'VAULT_INVALID_REQUEST',
  'VAULT_CREDENTIAL_NOT_FOUND',
  'VAULT_GRANT_NOT_FOUND',
  'VAULT_GRANT_EXPIRED',
  'VAULT_GRANT_EXHAUSTED',
  'VAULT_GRANT_REVOKED',
  'VAULT_GRANT_NOT_CONSUMABLE',
  'VAULT_GRANT_ATTEMPT_MISMATCH',
  'VAULT_GRANT_REF_MISMATCH',
  'VAULT_FILL_NOT_ALLOWED',
  'VAULT_PROXY_FAILED',
  'VAULT_IO_ERROR',
] as const

export type VaultErrorCode = (typeof VAULT_ERROR_CODES)[number]

/** A vault failure with a stable code. */
export class VaultError extends Error {
  readonly code: VaultErrorCode
  readonly details: Record<string, unknown>

  constructor(code: VaultErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'VaultError'
    this.code = code
    this.details = details
  }
}
