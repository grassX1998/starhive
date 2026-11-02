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
import type { ClockGuardPort, RepositoryHandle, StoreService } from '../../core/store/index.js'
import type { GATEWAYS_STATEMENTS } from '../../gateways/repository.js'
import type { ControlPki } from '../pki.js'
import { ENROLLMENT_POP_DOMAIN } from '@starhive/contracts'

/** Domain separator for every enrollment proof-of-possession signature. */
export const POP_DOMAIN_SEPARATOR = ENROLLMENT_POP_DOMAIN

export type {
  BootstrapClaimResult,
  BootstrapPublicDescriptor,
  EnrollmentDeviceConfig,
  InitialReleaseGrant,
} from '@starhive/contracts'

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
  | 'CLOCK_UNSAFE'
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

/** Facts control checks before accepting a recovery ticket (§7.5, §13). */
export interface RecoveryTargetView {
  readonly enrollmentId: string
  readonly approvalRevision: number
  readonly approvalState: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly spkiSha256?: string
}

/** One recovery claim written in the same transaction as ticket consumption. */
export interface RecoverySlotInput {
  readonly attemptId: string
  readonly ticketId: string
  readonly controlInstanceId: string
  readonly installId: string
  readonly deviceId: string
  readonly previousEnrollmentId: string
  readonly previousRevision: number
  readonly enrollmentId: string
  readonly generation: number
  readonly spkiSha256: string
  readonly spkiDerB64: string
  readonly serial: string
  readonly challengeId: string
  readonly now: string
  readonly expiresAt: string
}

/** Persisted recovery claim (no private key ever). */
export interface RecoveryClaimView {
  readonly attemptId: string
  readonly ticketId: string
  readonly installId: string
  readonly deviceId: string
  readonly enrollmentId: string
  readonly previousEnrollmentId: string
  readonly previousRevision: number
  readonly generation: number
  readonly spkiSha256: string
  readonly spkiDerB64: string
  readonly serial: string
  readonly state: 'pending' | 'issued' | 'failed' | 'expired'
  readonly certificatePem?: string
  readonly notAfter?: string
  readonly expiresAt: string
  readonly issuedAt?: string
}

/** Original install operation reused as the recovery provisioning grant. */
export interface RecoveryGrantView {
  readonly operationId: string
  readonly releaseDigest: string | null
  readonly deadline: string | null
}

export interface RecoveryIssuedInput {
  readonly attemptId: string
  readonly enrollmentId: string
  readonly deviceId: string
  readonly spkiSha256: string
  readonly serial: string
  readonly certificatePem: string
  readonly notAfter: string
  readonly now: string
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
  /** Enrollment facts a recovery ticket is checked against (§7.5). */
  readRecoveryTarget?(
    deviceId: string,
    enrollmentId: string,
  ): RecoveryTargetView | undefined
  /** New pending enrollment + durable recovery claim, in the caller's tx. */
  createRecoverySlot?(input: RecoverySlotInput): void
  readRecoveryClaim?(attemptId: string): RecoveryClaimView | undefined
  /** Issuance commit: recovery row + the new enrollment pin, one tx. */
  completeRecoveryClaim?(input: RecoveryIssuedInput): boolean
  /** Original install operation used as the recovery provisioning grant. */
  readRecoveryGrant?(deviceId: string): RecoveryGrantView | undefined
}

export interface BootstrapLogger {
  info(message: string, meta?: unknown): void
  warn(message: string, meta?: unknown): void
  error(message: string, meta?: unknown): void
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
  readonly bootstrapArtifactSize?: number
  /** Target platform of the packed bootstrap artifact; defaults to this host. */
  readonly platform?: { readonly arch: 'x64' | 'arm64'; readonly minimumGlibc: string }
  readonly now?: () => number
  /** GW-P2 §1 non-retreating clock guard; production passes `store.clock`. */
  readonly clock?: ClockGuardPort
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
