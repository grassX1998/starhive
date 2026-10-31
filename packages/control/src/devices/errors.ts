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
  | 'REVISION_CONFLICT'
  | 'IDENTITY_MISMATCH'
  | 'INVALID_APPROVAL_TRANSITION'
  | 'OPERATION_NOT_FOUND'
  | 'OPERATION_CONFLICT'
  | 'OPERATION_BUSY'
  | 'INVALID_DEPLOYMENT_TRANSITION'
  | 'TOOLCHAIN_UNAVAILABLE'
  | 'DEVICE_OFFLINE'
  | 'NOT_IMPLEMENTED'
  | 'OPERATION_BLOCKED'
  | 'BOOTSTRAP_FAILED'
  | 'TARGET_ALREADY_REGISTERED'
  | 'INSTALL_SLOT_CONFLICT'
  | 'CREDENTIAL_REQUIRED'
  | 'CREDENTIAL_NOT_APPLICABLE'
  | 'CREDENTIAL_CORRUPT'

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
