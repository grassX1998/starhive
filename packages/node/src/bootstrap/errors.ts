/**
 * Bootstrap client stable errors (gateway-plan §2.2/§2.3).
 *
 * Messages are deliberately value-free: they never echo the enrollment token,
 * the private key or a response body. The machine-readable `code` is the wire
 * and test contract.
 *
 * @module @starhive/node/bootstrap/errors
 */
export type BootstrapErrorCode =
  | 'BOOTSTRAP_DESCRIPTOR_INVALID'
  | 'BOOTSTRAP_TRUST_MISMATCH'
  | 'BOOTSTRAP_HTTP_ERROR'
  | 'BOOTSTRAP_MANIFEST_MISSING'
  | 'BOOTSTRAP_MANIFEST_INVALID'
  | 'BOOTSTRAP_ARTIFACT_UNSAFE'
  | 'ARTIFACT_DIGEST_MISMATCH'
  | 'ARTIFACT_CONFLICT'
  | 'RELEASE_FETCH_UNAVAILABLE'
  | 'RELEASE_MISSING'
  | 'ARTIFACT_FORBIDDEN'
  | 'ARTIFACT_DOWNLOAD_FAILED'
  | 'ARTIFACT_RANGE_MISMATCH'
  | 'DOWNLOAD_DEADLINE_EXCEEDED'
  | 'INSUFFICIENT_DISK'
  | 'INSTALL_SLOT_CONFLICT'
  | 'INSTALL_LOCKED'
  | 'IDENTITY_CORRUPT'
  | 'IDENTITY_CONFLICT'
  | 'CLAIM_INVALID'
  | 'TICKET_INVALID'
  | 'CLAIM_CONFLICT'
  | 'CLAIM_RECOVERY_EXPIRED'
  | 'RECOVERY_REQUIRED'
  | 'MIGRATION_NOT_IMPLEMENTED'
  | 'MIGRATION_PREFLIGHT_FAILED'
  | 'UNSUPPORTED_PLATFORM'
  | 'CLOCK_SKEW_TOO_LARGE'
  | 'SERVICE_START_FAILED'
  | 'BOOTSTRAP_ASSET_CONFLICT'
  | 'INTERNAL'

export class BootstrapClientError extends Error {
  readonly code: BootstrapErrorCode

  constructor(code: BootstrapErrorCode, message: string = code) {
    super(message)
    this.name = 'BootstrapClientError'
    this.code = code
  }
}

/** Stable code from any thrown value; unknown values become `INTERNAL`. */
export function bootstrapErrorCode(error: unknown): BootstrapErrorCode {
  return error instanceof BootstrapClientError ? error.code : 'INTERNAL'
}
