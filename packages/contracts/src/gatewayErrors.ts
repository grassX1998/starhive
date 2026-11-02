/**
 * Stable gateway/enrollment/OTA error codes (gateway-plan §2.3, §7.7, §11.1).
 *
 * These codes are part of the wire contract: control, gateway provisioning and
 * the device supervisor must map local failures onto this closed set instead of
 * inventing per-implementation strings. Messages remain human-readable and are
 * never allowed to echo tokens, PEM material or raw download bodies.
 *
 * @module @starhive/contracts/gateway-errors
 */
import { z } from 'zod'

/** Closed stable error-code set shared by bootstrap, mTLS and maintenance. */
export const GATEWAY_ERROR_CODES = [
  // §2.3 bootstrap/enrollment
  'TICKET_INVALID',
  /** A ticket could already be revealed once (WP04b one-shot channel). */
  'TICKET_ALREADY_REVEALED',
  'CLAIM_CONFLICT',
  'CLAIM_RECOVERY_EXPIRED',
  'INSTALL_SLOT_CONFLICT',
  'BOOTSTRAP_TRUST_MISMATCH',
  'ARTIFACT_DIGEST_MISMATCH',
  'DEVICE_PENDING',
  'OPERATION_BUSY',
  'RECOVERY_REQUIRED',
  // §3 management/preflight
  'RATE_LIMITED',
  'INVALID_REQUEST',
  'NOT_FOUND',
  'METHOD_NOT_ALLOWED',
  'REQUEST_TOO_LARGE',
  'ENROLLMENT_UNAVAILABLE',
  'PKI_STATE_INVALID',
  /** Control's persisted clock guard refuses new authorization (HTTP 503). */
  'CLOCK_UNSAFE',
  'INTERNAL',
  // §7.3/§7.4/§7.7 OTA lifecycle
  'ROLLBACK_INCOMPATIBLE',
  'MANUAL_RECOVERY_REQUIRED',
  'OPERATION_CONFLICT',
  'MAINTENANCE_NOT_READY',
  /** The device never declared the maintenance capability (WP02). */
  'MAINTENANCE_NOT_SUPPORTED',
] as const
export type GatewayErrorCode = (typeof GATEWAY_ERROR_CODES)[number]

/**
 * Stable, human-readable defaults for every code. Callers may add contextual
 * detail, but must never echo tokens, PEM material or raw download bodies.
 */
export const GATEWAY_ERROR_MESSAGES: Readonly<Record<GatewayErrorCode, string>> = {
  TICKET_INVALID: 'enrollment ticket is invalid, expired, revoked or already used',
  TICKET_ALREADY_REVEALED: 'enrollment command was already revealed once',
  CLAIM_CONFLICT: 'enrollment claim conflicts with an existing claim',
  CLAIM_RECOVERY_EXPIRED: 'claim recovery window has expired',
  INSTALL_SLOT_CONFLICT: 'install slot already belongs to another claim',
  BOOTSTRAP_TRUST_MISMATCH: 'bootstrap trust material does not match',
  ARTIFACT_DIGEST_MISMATCH: 'artifact digest does not match the published manifest',
  DEVICE_PENDING: 'device is pending approval',
  OPERATION_BUSY: 'another operation occupies the device slot',
  RECOVERY_REQUIRED: 'manual recovery is required',
  RATE_LIMITED: 'request rate limit reached',
  INVALID_REQUEST: 'request is invalid',
  NOT_FOUND: 'requested resource does not exist',
  METHOD_NOT_ALLOWED: 'request method is not allowed on this endpoint',
  REQUEST_TOO_LARGE: 'request body exceeds the allowed size',
  ENROLLMENT_UNAVAILABLE: 'device enrollment is not available',
  PKI_STATE_INVALID: 'control PKI state is invalid',
  CLOCK_UNSAFE: 'control clock is unsafe; new authorization is refused',
  INTERNAL: 'internal control error',
  ROLLBACK_INCOMPATIBLE: 'rollback target is not compatible',
  MANUAL_RECOVERY_REQUIRED: 'manual recovery is required',
  OPERATION_CONFLICT: 'operation conflicts with an existing request',
  MAINTENANCE_NOT_READY: 'device maintenance channel is not ready',
  MAINTENANCE_NOT_SUPPORTED: 'device does not declare the maintenance capability',
}

/** Stable message for one code, e.g. for error responses and UI fallbacks. */
export function gatewayErrorMessage(code: GatewayErrorCode): string {
  return GATEWAY_ERROR_MESSAGES[code]
}

/** Strict schema for a stable code value. */
export const gatewayErrorCodeSchema = z.enum(GATEWAY_ERROR_CODES)

/** True when `value` is one of {@link GATEWAY_ERROR_CODES}. */
export function isGatewayErrorCode(value: unknown): value is GatewayErrorCode {
  return (
    typeof value === 'string' &&
    (GATEWAY_ERROR_CODES as readonly string[]).includes(value)
  )
}

/**
 * Structured stable error. Unlike the free-form v2 envelope error, `code` is
 * constrained to the closed set above; `retryable` is a transport hint only.
 */
export const gatewayErrorSchema = z
  .object({
    code: gatewayErrorCodeSchema,
    message: z.string().min(1).max(512),
    retryable: z.boolean(),
  })
  .strict()
export type GatewayError = z.infer<typeof gatewayErrorSchema>
