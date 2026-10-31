/**
 * Bootstrap wire vocabulary and the device-slot port (gateway-plan §2.2).
 *
 * This module is the only part of the transport bootstrap listener that needs
 * device-domain writes. The concrete port lives in `devices/enrollment.ts`;
 * transport never imports the devices implementation. `createPendingSlot` and
 * `recordIssuedIdentity` are called **inside** the caller's store transaction,
 * so the gateways tables and the device/enrollment/operation tables commit or
 * roll back together.
 *
 * @module @starhive/control/transport/bootstrap/types
 */
import type { RepositoryHandle, StoreService } from '../../core/store/index.js'
import type { GATEWAYS_STATEMENTS } from '../../gateways/repository.js'
import type { ControlPki } from '../pki.js'

/** Domain separator for every enrollment proof-of-possession signature. */
export const POP_DOMAIN_SEPARATOR = 'starhive-enrollment-v1'

export const DEFAULT_CHALLENGE_TTL_MS = 60_000
export const DEFAULT_CLAIM_TTL_MS = 24 * 60 * 60 * 1_000
export const DEFAULT_TICKET_TTL_MS = 15 * 60 * 1_000
export const MAX_CLAIM_BODY_BYTES = 16 * 1024

/** Machine-readable bootstrap failures; messages never echo the credential. */
export type BootstrapErrorCode =
  | 'TICKET_INVALID'
  | 'CLAIM_CONFLICT'
  | 'CLAIM_RECOVERY_EXPIRED'
  | 'INSTALL_SLOT_CONFLICT'
  | 'RATE_LIMITED'
  | 'REQUEST_TOO_LARGE'
  | 'INVALID_REQUEST'
  | 'NOT_FOUND'
  | 'METHOD_NOT_ALLOWED'
  | 'ENROLLMENT_UNAVAILABLE'
  | 'PKI_STATE_INVALID'
  | 'INTERNAL'

export class BootstrapError extends Error {
  readonly code: BootstrapErrorCode
  readonly status: number

  constructor(code: BootstrapErrorCode, status: number, message: string) {
    super(message)
    this.name = 'BootstrapError'
    this.code = code
    this.status = status
  }
}

/** One pending device slot written with the claim transaction. */
export interface PendingSlotInput {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly operationId: string
  readonly requestKey: string
  readonly requestHash: string
  readonly spkiSha256: string
  readonly identityGeneration: number
  readonly releaseDigest: string | null
  readonly approvalRevision: number
  readonly now: string
  readonly deadline: string
}

/** Pin the issued certificate facts onto the pending enrollment. */
export interface IssuedIdentityInput {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly spkiSha256: string
  readonly serial: string
  readonly notAfter: string
  readonly now: string
}

/** Read-only admission view; structurally compatible with `AdmissionDecision`. */
export interface EnrollmentAdmissionView {
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly approvalState: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly spkiSha256?: string
  readonly serial?: string
}

/** Public fields of the initial install operation (grant material). */
export interface InitialOperationView {
  readonly releaseDigest?: string
  readonly deadline?: string
}

/**
 * Device-domain port. Every write must run in the caller's `withTx`; an
 * unregistered port fails claim redemption closed (`ENROLLMENT_UNAVAILABLE`)
 * until the devices plugin attaches it.
 */
export interface DeviceEnrollmentSlotPort {
  createPendingSlot(input: PendingSlotInput): void
  recordIssuedIdentity(input: IssuedIdentityInput): void
  readAdmission(deviceId: string): EnrollmentAdmissionView | undefined
  readOperation(operationId: string): InitialOperationView | undefined
}

export interface BootstrapLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
}

/** Public trust descriptor produced for the management API (§2.1). */
export interface BootstrapPublicDescriptor {
  readonly schemaVersion: 1
  readonly instanceId: string
  readonly routeId: string
  readonly bootstrapUrl: string
  readonly mtlsUrl: string
  readonly caPem: string
  readonly caPemSha256: string
  readonly bootstrapServerSpkiSha256: string
  readonly installScriptSha256?: string
  readonly bootstrapArtifactSha256?: string
}

/** Device config returned with the certificate; endpoints are public. */
export interface EnrollmentDeviceConfig {
  readonly schemaVersion: 1
  readonly controlInstanceId: string
  readonly routeId: string
  readonly mtlsUrl: string
  readonly caPemSha256: string
  readonly bootstrapServerSpkiSha256: string
}

/** Initial install authorization; `releaseDigest` is configured by WP05. */
export interface InitialReleaseGrant {
  readonly scope: 'install'
  readonly operationId: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly releaseDigest: string | null
  readonly expiresAt: string
}

/** The exact object persisted and replayed by resume (no device key). */
export interface BootstrapClaimResult {
  readonly deviceId: string
  readonly enrollmentId: string
  readonly identityGeneration: number
  readonly certificate: string
  readonly caBundle: string
  readonly config: EnrollmentDeviceConfig
  readonly initialReleaseGrant: InitialReleaseGrant
}

export interface BootstrapEnrollmentOptions {
  readonly store: StoreService
  readonly repo: RepositoryHandle<typeof GATEWAYS_STATEMENTS>
  readonly pki: ControlPki & {
    readonly controlInstanceId: string
    readonly caFingerprintSha256: string
  }
  readonly routeId: string
  /** Listener bind address used to derive public URLs when not configured. */
  readonly bootstrapHost: string
  readonly bootstrapPort: number
  readonly mtlsUrl: string
  readonly publicBootstrapUrl?: string
  readonly initialReleaseDigest?: string
  readonly installScriptSha256?: string
  readonly bootstrapArtifactSha256?: string
  readonly now?: () => number
  readonly logger?: BootstrapLogger
  /** Test seam for crash points; production uses the real OpenSSL issuer. */
  readonly issuer?: (input: {
    readonly pki: ControlPki
    readonly deviceId: string
    readonly spkiDer: Buffer
    readonly serial: string
  }) => { readonly certificatePem: string; readonly notAfter: string }
  /** Test seam invoked after issuance is persisted, before the response. */
  readonly afterIssueBeforeRespond?: () => void
}
