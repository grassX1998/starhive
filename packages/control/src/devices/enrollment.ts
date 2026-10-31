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
