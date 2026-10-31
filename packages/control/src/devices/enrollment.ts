/**
 * Device-domain implementation of the bootstrap slot port (gateway-plan §2.2).
 *
 * The transport bootstrap listener owns ticket/claim/issuance state in the
 * gateways tables, but the device row, pending enrollment and initial install
 * operation belong to this domain. Both sides run inside one store transaction,
 * so a crash cannot leave a consumed ticket with no device slot (or the
 * reverse).
 *
 * @module @starhive/control/devices/enrollment
 */
import type { RepositoryHandle } from '../core/store/index.js'
import type {
  DeviceEnrollmentSlotPort,
  EnrollmentAdmissionView,
  InitialOperationView,
  IssuedIdentityInput,
  PendingSlotInput,
  RecoveryClaimView,
  RecoveryGrantView,
  RecoveryIssuedInput,
  RecoverySlotInput,
  RecoveryTargetView,
} from '../transport/index.js'
import type { DEVICES_STATEMENTS } from './repository.js'

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>

const APPROVAL_STATES = new Set(['pending', 'approved', 'rejected', 'revoked'])

/** Writes the pending device/enrollment/operation rows for one claim. */
export class DeviceEnrollmentSlots implements DeviceEnrollmentSlotPort {
  readonly #repo: DevicesRepository

  constructor(repo: DevicesRepository) {
    this.#repo = repo
  }

  createPendingSlot(input: PendingSlotInput): void {
    // The display name is the id until the user renames the device; the
    // enrollment starts pending and never inherits approval from install.
    this.#repo.run(
      'insert_device',
      input.deviceId,
      input.deviceId,
      '{}',
      input.now,
      input.now,
    )
    this.#repo.run(
      'insert_enrollment',
      input.enrollmentId,
      input.deviceId,
      1,
      'pending',
      'bootstrap',
      null,
      null,
      input.spkiSha256,
      null,
      null,
      null,
      '[]',
      input.now,
      input.now,
      input.now,
    )
    this.#repo.run(
      'insert_operation',
      input.operationId,
      input.deviceId,
      input.enrollmentId,
      'install',
      input.requestKey,
      input.requestHash,
      'queued',
      'queued',
      input.releaseDigest,
      null,
      null,
      null,
      0,
      '[]',
      input.now,
      input.now,
    )
    this.#repo.run(
      'update_operation_ota',
      input.identityGeneration,
      input.approvalRevision,
      null,
      null,
      input.releaseDigest,
      null,
      0,
      0,
      null,
      input.deadline,
      0,
      input.now,
      input.operationId,
    )
  }

  recordIssuedIdentity(input: IssuedIdentityInput): void {
    this.#repo.run(
      'update_enrollment_identity',
      input.spkiSha256,
      input.serial,
      input.notAfter,
      null,
      '[]',
      input.now,
      input.enrollmentId,
    )
  }

  readAdmission(deviceId: string): EnrollmentAdmissionView | undefined {
    const row = this.#repo.get('find_latest_enrollment', deviceId)
    if (row === undefined) return undefined
    const state = String(row.state)
    if (!APPROVAL_STATES.has(state)) return undefined
    const spki = row.spki_sha256
    const serial = row.serial
    return {
      enrollmentId: String(row.enrollment_id),
      approvalRevision: Number(row.revision),
      approvalState: state as EnrollmentAdmissionView['approvalState'],
      ...(spki === null || spki === undefined ? {} : { spkiSha256: String(spki) }),
      ...(serial === null || serial === undefined ? {} : { serial: String(serial) }),
    }
  }

  readOperation(operationId: string): InitialOperationView | undefined {
    const row = this.#repo.get('get_operation', operationId)
    if (row === undefined) return undefined
    const releaseDigest = row.release_digest
    const deadline = row.deadline
    return {
      ...(releaseDigest === null || releaseDigest === undefined
        ? {}
        : { releaseDigest: String(releaseDigest) }),
      ...(deadline === null || deadline === undefined
        ? {}
        : { deadline: String(deadline) }),
    }
  }

  // -------------------------------------------------------------------------
  // recovery-purpose tickets (§7.5, §13)
  // -------------------------------------------------------------------------

  /**
   * Original enrollment facts. Recovery never trusts caller-supplied bindings:
   * the ticket names the enrollment and revision, this row must still agree.
   */
  readRecoveryTarget(
    deviceId: string,
    enrollmentId: string,
  ): RecoveryTargetView | undefined {
    const row = this.#repo.get('get_enrollment', enrollmentId)
    if (row === undefined || String(row.device_id) !== deviceId) return undefined
    const state = String(row.state)
    if (!APPROVAL_STATES.has(state)) return undefined
    const spki = row.spki_sha256
    return {
      enrollmentId: String(row.enrollment_id),
      approvalRevision: Number(row.revision),
      approvalState: state as RecoveryTargetView['approvalState'],
      ...(spki === null || spki === undefined ? {} : { spkiSha256: String(spki) }),
    }
  }

  /**
   * A recovery creates a **new pending enrollment** for the same device and
   * keeps the original install slot; the old approved enrollment is history.
   * Called inside the ticket-consumption transaction.
   */
  createRecoverySlot(input: RecoverySlotInput): void {
    this.#repo.run(
      'insert_enrollment',
      input.enrollmentId,
      input.deviceId,
      input.previousRevision + 1,
      'pending',
      'recovery',
      null,
      null,
      input.spkiSha256,
      null,
      null,
      null,
      '[]',
      input.now,
      input.now,
      input.now,
    )
    this.#repo.run(
      'insert_identity_recovery',
      input.attemptId,
      input.ticketId,
      input.controlInstanceId,
      input.installId,
      input.deviceId,
      input.previousEnrollmentId,
      input.enrollmentId,
      input.previousRevision,
      input.generation,
      input.spkiSha256,
      input.spkiDerB64,
      input.serial,
      input.challengeId,
      input.expiresAt,
      input.now,
      input.now,
    )
  }

  readRecoveryClaim(attemptId: string): RecoveryClaimView | undefined {
    const row = this.#repo.get('get_identity_recovery', attemptId)
    if (row === undefined) return undefined
    const certificatePem = row.certificate_pem
    const notAfter = row.not_after
    const issuedAt = row.issued_at
    return {
      attemptId: String(row.attempt_id),
      ticketId: String(row.ticket_id),
      installId: String(row.install_id),
      deviceId: String(row.device_id),
      enrollmentId: String(row.enrollment_id),
      previousEnrollmentId: String(row.previous_enrollment_id),
      previousRevision: Number(row.previous_revision),
      generation: Number(row.generation),
      spkiSha256: String(row.spki_sha256),
      spkiDerB64: String(row.spki_der_b64),
      serial: String(row.serial),
      state: String(row.state) as RecoveryClaimView['state'],
      ...(certificatePem === null || certificatePem === undefined
        ? {}
        : { certificatePem: String(certificatePem) }),
      ...(notAfter === null || notAfter === undefined
        ? {}
        : { notAfter: String(notAfter) }),
      expiresAt: String(row.expires_at),
      ...(issuedAt === null || issuedAt === undefined
        ? {}
        : { issuedAt: String(issuedAt) }),
    }
  }

  /** Persist the recovery result and pin the new key on the pending row. */
  completeRecoveryClaim(input: RecoveryIssuedInput): boolean {
    const update = this.#repo.run(
      'mark_identity_recovery_issued',
      input.certificatePem,
      input.notAfter,
      input.now,
      input.now,
      input.attemptId,
    )
    if (Number(update.changes) !== 1) return false
    this.#repo.run(
      'update_enrollment_identity',
      input.spkiSha256,
      input.serial,
      input.notAfter,
      null,
      '[]',
      input.now,
      input.enrollmentId,
    )
    return true
  }

  /** Original install operation, reused as the recovery provisioning grant. */
  readRecoveryGrant(deviceId: string): RecoveryGrantView | undefined {
    const row = this.#repo.get('latest_install_operation_for_device', deviceId)
    if (row === undefined) return undefined
    const releaseDigest = row.release_digest
    const deadline = row.deadline
    return {
      operationId: String(row.id),
      releaseDigest:
        releaseDigest === null || releaseDigest === undefined
          ? null
          : String(releaseDigest),
      deadline:
        deadline === null || deadline === undefined ? null : String(deadline),
    }
  }

  /**
   * Read-only authorization view for the artifact HTTP routes.
   *
   * - pending: only the initial install operation's release digest;
   * - approved: any published manifest, but blobs are limited to the target
   *   digest of this device's **active** OTA operation and its deadline
   *   (`artifacts/http` rejects an expired grant with 403);
   * - rejected/revoked: no grants (the HTTP route already refuses them).
   *
   * The grant is derived from the durable operation row, never from a query,
   * header or the caller's claim of a target.
   */
  readArtifactAuthorization(deviceId: string): DeviceArtifactAuthorization | undefined {
    const enrollment = this.#repo.get('find_latest_enrollment', deviceId)
    if (enrollment === undefined) return undefined
    const state = String(enrollment.state)
    if (state !== 'pending' && state !== 'approved' && state !== 'rejected' && state !== 'revoked') {
      return undefined
    }
    const releases: { releaseDigest: string; expiresAt: string | null }[] = []
    const active = this.#repo.get('find_active_operation', deviceId)
    const source =
      state === 'approved'
        ? active
        : this.#repo.get('latest_operation_for_device', deviceId)
    if (source !== undefined) {
      // Approved maintenance scopes to the operation target; the value being
      // installed is `target_digest` (upgrade/rollback), while the initial
      // provisioning operation used `release_digest`.
      const releaseDigest =
        state === 'approved'
          ? (source.target_digest ?? source.release_digest)
          : source.release_digest
      const expiresAt = source.deadline
      if (typeof releaseDigest === 'string' && releaseDigest.length > 0) {
        releases.push({
          releaseDigest,
          expiresAt:
            expiresAt === null || expiresAt === undefined ? null : String(expiresAt),
        })
      }
    }
    return {
      approvalState: state,
      enrollmentId: String(enrollment.enrollment_id),
      releases,
    }
  }
}

/** Structural view consumed by `artifacts/http.ts` (no compile edge). */
export interface DeviceArtifactAuthorization {
  readonly approvalState: 'pending' | 'approved' | 'rejected' | 'revoked'
  readonly enrollmentId: string
  readonly releases: readonly {
    readonly releaseDigest: string
    readonly expiresAt: string | null
  }[]
}
