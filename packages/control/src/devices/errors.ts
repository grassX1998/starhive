/**
 * devices domain errors (oracle-plan §2.3/§2.4/§4).
 *
 * Codes are stable machine-readable identifiers; details never carry raw SSH
 * output, private keys or full environment (oracle-plan §3.3).
 *
 * @module @starhive/control/devices/errors
 */

export type DeviceErrorCode =
  | 'DEVICE_NOT_FOUND'
  | 'DEVICE_PENDING'
  | 'REVISION_CONFLICT'
  | 'IDENTITY_MISMATCH'
  | 'INVALID_APPROVAL_TRANSITION'
  | 'OPERATION_NOT_FOUND'
  | 'OPERATION_CONFLICT'
  | 'OPERATION_BUSY'
  | 'INVALID_DEPLOYMENT_TRANSITION'
  | 'TOOLCHAIN_UNAVAILABLE'
  | 'STATE_VERSION_UNKNOWN'
  | 'ROLLBACK_INCOMPATIBLE'
  | 'RECOVERY_REQUIRED'
  | 'DEVICE_OFFLINE'
  | 'NOT_IMPLEMENTED'
  | 'OPERATION_BLOCKED'
  | 'BOOTSTRAP_FAILED'
  | 'TARGET_ALREADY_REGISTERED'
  | 'INSTALL_SLOT_CONFLICT'
  | 'CREDENTIAL_REQUIRED'
  | 'CREDENTIAL_NOT_APPLICABLE'
  | 'CREDENTIAL_CORRUPT'
  /** Control's persisted clock guard refuses new authorization (HTTP 503). */
  | 'CLOCK_UNSAFE'

export class DeviceError extends Error {
  readonly code: DeviceErrorCode
  readonly details: Record<string, unknown>

  constructor(code: DeviceErrorCode, message: string, details: Record<string, unknown> = {}) {
    super(message)
    this.name = 'DeviceError'
    this.code = code
    this.details = details
  }
}
