/**
 * Device identity lifecycle on control (gateway-plan §7.5, §13).
 *
 * This service owns the *only* path that can change an approved device key:
 *
 *   1. a web_user rotation operation is accepted by the devices domain;
 *   2. the supervisor holding the old key requests a single-use challenge and
 *      submits a continuity proof (old key) plus a possession proof (next key);
 *   3. control reserves and **persists** the next generation/serial pin before
 *      signing, then returns the certificate;
 *   4. the successor proves possession of its own certificate on the
 *      proof-only `/identity/confirm` route; that call promotes `current`,
 *      retires the old row in the same transaction, increments
 *      `approvalRevision` and audits the change;
 *   5. the retired certificate remains acceptable only inside an explicit
 *      overlap window.
 *
 * The old key is never deleted by control and the new one never enters control
 * storage: only public SPKI/ serial/ certificate facts are persisted.
 *
 * @module @starhive/control/devices/identity
 */
import {
  createHash,
  createPublicKey,
  randomBytes,
  verify,
  X509Certificate,
} from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  identityRotationChallengeSchema,
  identityRotationIssuedSchema,
  identityRotationProofInputSchema,
  identityRotationProofMessage,
  identityRotationRequestSchema,
  identityConfirmRequestSchema,
  identityConfirmResultSchema,
  IDENTITY_OVERLAP_MS,
  IDENTITY_ROTATION_CHALLENGE_TTL_MS,
  type IdentityConfirmResult,
  type IdentityGenerationView,
  type IdentityRotationChallenge,
  type IdentityRotationIssued,
} from '@starhive/contracts'
import type { RepositoryHandle } from '../core/store/index.js'
import type { StoreService } from '../core/store/index.js'
import { ClockUnsafeError, type ClockGuardPort } from '../core/store/index.js'
import type { GATEWAYS_STATEMENTS } from '../gateways/repository.js'
import { DEVICES_STATEMENTS } from './repository.js'
import {
  issueDeviceCertificateForPublicKey,
  newCertificateSerial,
  spkiDerSha256,
  type AdmissionApprovalState,
  type AdmissionDecision,
  type ControlPki,
  type SecurePeerIdentity,
  type TransportHttpRouteSpec,
  type TransportService,
} from '../transport/index.js'

type DevicesRepository = RepositoryHandle<typeof DEVICES_STATEMENTS>
type GatewaysRepository = RepositoryHandle<typeof GATEWAYS_STATEMENTS>

const MAX_BODY_BYTES = 16 * 1024
const SERIAL_ATTEMPTS = 8
const OPERATION_PREFIX = /^op_[A-Za-z0-9_.-]{1,120}$/

/** Stable identity failure with an HTTP status; messages never echo secrets. */
export class IdentityError extends Error {
  readonly code: string
  readonly status: number

  constructor(code: string, status: number, message: string) {
    super(message)
    this.name = 'IdentityError'
    this.code = code
    this.status = status
  }
}

export interface IdentityChallenge {
  readonly challengeId: string
  readonly operationId: string
  readonly deviceId: string
  readonly generation: number
  readonly policy: 'keep-key' | 'new-key'
  readonly nonce: string
  readonly issuedAt: string
  readonly expiresAt: string
  used: boolean
}

export interface DeviceIdentityOptions {
  readonly store: StoreService
  readonly devices: DevicesRepository
  readonly gateways: GatewaysRepository
  readonly pki: ControlPki
  readonly now?: () => number
  /** GW-P2 §1 non-retreating clock guard; production passes `store.clock`. */
  readonly clock?: ClockGuardPort
  /** Test seam for a deterministic signer; production uses local OpenSSL. */
  readonly issuer?: (input: {
    readonly pki: ControlPki
    readonly deviceId: string
    readonly spkiDer: Buffer
    readonly serial: string
    readonly generation: number
  }) => { readonly certificatePem: string; readonly notAfter: string }
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

const TERMINAL_OPERATION_STATES = new Set([
  'succeeded',
  'failed',
  'rolled_back',
  'rollback_failed',
])

export { identityRotationProofMessage }

/** ECDSA P-256/SHA-256 verification over the canonical rotation payload. */
export function verifyRotationProof(input: {
  readonly publicKeyDer: Buffer
  readonly message: string
  readonly signatureBase64: string
}): boolean {
  try {
    const signature = Buffer.from(input.signatureBase64, 'base64')
    if (signature.length === 0) return false
    return verify(
      'sha256',
      Buffer.from(input.message, 'utf8'),
      {
        key: createPublicKey({ key: input.publicKeyDer, format: 'der', type: 'spki' }),
        dsaEncoding: 'der',
      },
      signature,
    )
  } catch {
    return false
  }
}

/** Bounded JSON body reader for the proof-only routes. */
async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  let total = 0
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    total += buffer.length
    if (total > MAX_BODY_BYTES) {
      throw new IdentityError('REQUEST_TOO_LARGE', 413, 'identity request body is too large')
    }
    chunks.push(buffer)
  }
  if (total === 0) return undefined
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    throw new IdentityError('INVALID_REQUEST', 400, 'identity request body is not JSON')
  }
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  if (response.headersSent) {
    response.destroy()
    return
  }
  const body = JSON.stringify(value)
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  })
  response.end(body)
}

function sendIdentityError(response: ServerResponse, error: unknown): void {
  if (error instanceof IdentityError) {
    sendJson(response, error.status, { error: { code: error.code, message: error.message } })
    return
  }
  sendJson(response, 500, { error: { code: 'INTERNAL', message: 'internal identity error' } })
}

function parseOrThrow<T>(schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } }, value: unknown): T {
  const parsed = schema.safeParse(value)
  if (!parsed.success) {
    throw new IdentityError('INVALID_REQUEST', 400, 'identity request is invalid')
  }
  return parsed.data
}

function approvalStateOf(value: unknown): AdmissionApprovalState {
  return value === 'approved' || value === 'rejected' || value === 'revoked'
    ? value
    : 'pending'
}

export class DeviceIdentityService {
  readonly store: StoreService
  readonly #devices: DevicesRepository
  readonly #gateways: GatewaysRepository
  readonly #pki: ControlPki
  readonly #now: () => number
  readonly #clock: ClockGuardPort | undefined
  readonly #issuer: DeviceIdentityOptions['issuer']
  readonly #challenges = new Map<string, IdentityChallenge>()

  constructor(options: DeviceIdentityOptions) {
    this.store = options.store
    this.#devices = options.devices
    this.#gateways = options.gateways
    this.#pki = options.pki
    this.#now = options.now ?? Date.now
    this.#clock = options.clock
    this.#issuer = options.issuer
  }

  // -------------------------------------------------------------------------
  // reads
  // -------------------------------------------------------------------------

  /** Current generation; `0` when no generation row exists yet. */
  currentGeneration(deviceId: string): number {
    const current = this.#gateways.get('current_identity_generation', deviceId)
    if (current !== undefined) return Number(current.generation)
    const latest = this.#gateways.get('latest_identity_generation', deviceId)
    return latest === undefined ? 0 : Number(latest.generation)
  }

  /** All generations for one device, oldest first (management projection). */
  listGenerations(deviceId: string): IdentityGenerationView[] {
    const rows = this.#gateways.all('list_identity_generations', deviceId)
    return rows.map((row) => ({
      deviceId: deviceId as IdentityGenerationView['deviceId'],
      generation: Number(row.generation),
      enrollmentId: String(row.enrollment_id),
      serial: String(row.serial),
      spkiSha256: String(row.spki_sha256),
      notAfter: String(row.not_after),
      state: String(row.state) as IdentityGenerationView['state'],
      current: String(row.state) === 'current',
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }))
  }

  /**
   * Admission overlap: a just-retired certificate is accepted only while its
   * explicit deadline is in the future. Never a general "old pinned key" pass.
   */
  allowsRetiredIdentity(
    deviceId: string,
    spkiSha256: string,
    serial: string | undefined,
    now = this.#nowMs(),
  ): { readonly validUntil: string } | undefined {
    const row = this.#devices.get('find_retired_identity_rotation', deviceId, spkiSha256)
    if (row === undefined) return undefined
    const validUntil = readString(row.overlap_until)
    if (validUntil === undefined || Date.parse(validUntil) <= now) return undefined
    const recordedSerial = readString(row.serial)
    if (serial !== undefined && recordedSerial !== undefined && recordedSerial !== serial) {
      return undefined
    }
    return { validUntil }
  }

  /** Every retired certificate still inside its overlap window. */
  retiredOverlaps(
    deviceId: string,
    now = this.#nowMs(),
  ): { spkiSha256: string; serial?: string; validUntil: string }[] {
    return this.#devices
      .all('list_identity_rotations', deviceId)
      .filter((row) => String(row.state) === 'retired')
      .map((row) => ({
        spkiSha256: String(row.spki_sha256),
        serial: readString(row.serial),
        validUntil: readString(row.overlap_until) ?? '',
      }))
      .filter((entry) => Date.parse(entry.validUntil) > now)
      .map((entry) =>
        entry.serial === undefined
          ? { spkiSha256: entry.spkiSha256, validUntil: entry.validUntil }
          : entry,
      )
  }

  /**
   * Promote an `issued` generation to `current` when an enrollment becomes
   * approved (first install and recovery). A recovery issues a new generation
   * while the old row may still be current, so the old row is retired here.
   * Idempotent; rotations use `/identity/confirm` instead.
   */
  promoteInitial(deviceId: string, now = this.#nowMs()): number | undefined {
    const latest = this.#gateways.get('latest_identity_generation', deviceId)
    if (latest === undefined) return undefined
    if (String(latest.state) === 'current') return undefined
    if (String(latest.state) !== 'issued') return undefined
    const generation = Number(latest.generation)
    const current = this.#gateways.get('current_identity_generation', deviceId)
    const at = new Date(now).toISOString()
    this.store.withTx(() => {
      if (current !== undefined && Number(current.generation) !== generation) {
        this.#gateways.run(
          'set_identity_generation_state',
          'retired',
          at,
          deviceId,
          Number(current.generation),
        )
      }
      this.#gateways.run(
        'set_identity_generation_state',
        'current',
        at,
        deviceId,
        generation,
      )
    })
    return generation
  }

  // -------------------------------------------------------------------------
  // challenge
  // -------------------------------------------------------------------------

  /** Issue one 60 s single-use challenge bound to the old authenticated key. */
  createChallenge(
    operationId: string,
    deviceId: string,
    certificate: X509Certificate,
    now = this.#nowMs(),
  ): IdentityRotationChallenge {
    const operation = this.#rotationOperation(operationId, deviceId, now)
    const current = this.currentGeneration(deviceId)
    if (current <= 0) {
      throw new IdentityError('RECOVERY_REQUIRED', 409, 'device has no current identity generation')
    }
    const enrollment = this.#requireApprovedEnrollment(deviceId)
    const pinned = readString(enrollment.spki_sha256)
    const peerSpki = this.#certificateSpki(certificate)
    if (pinned === undefined || pinned !== peerSpki) {
      throw new IdentityError(
        'IDENTITY_MISMATCH',
        403,
        'the rotation must be requested with the current device key',
      )
    }
    if (readInt(operation.identity_generation) !== current) {
      throw new IdentityError(
        'IDENTITY_GENERATION_CONFLICT',
        409,
        'rotation operation targets a stale identity generation',
      )
    }
    this.#pruneChallenges(now)
    const policy = this.#operationPolicy(operation)
    const challenge: IdentityChallenge = {
      challengeId: randomBytes(16).toString('hex'),
      operationId,
      deviceId,
      generation: current + 1,
      policy,
      nonce: randomBytes(32).toString('base64'),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + IDENTITY_ROTATION_CHALLENGE_TTL_MS).toISOString(),
      used: false,
    }
    this.#challenges.set(challenge.challengeId, challenge)
    return identityRotationChallengeSchema.parse({
      operationId,
      deviceId,
      generation: challenge.generation,
      policy: challenge.policy,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
      issuedAt: challenge.issuedAt,
      expiresAt: challenge.expiresAt,
    })
  }

  // -------------------------------------------------------------------------
  // rotation
  // -------------------------------------------------------------------------

  /** Reserve, persist the next pin, sign, and persist the issued certificate. */
  beginRotation(input: {
    readonly deviceId: string
    readonly certificate: X509Certificate
    readonly body: unknown
    readonly now?: number
  }): IdentityRotationIssued {
    this.#assertClock('devices.identity.rotate')
    try {
      return this.#beginRotation(input)
    } finally {
      this.#settleClock('devices.identity.rotate')
    }
  }

  #beginRotation(input: {
    readonly deviceId: string
    readonly certificate: X509Certificate
    readonly body: unknown
    readonly now?: number
  }): IdentityRotationIssued {
    const now = input.now ?? this.#nowMs()
    const body = parseOrThrow(identityRotationRequestSchema, input.body)
    const operation = this.#rotationOperation(body.operationId, input.deviceId, now)
    if (String(operation.request_hash) !== body.requestHash) {
      throw new IdentityError(
        'IDENTITY_MISMATCH',
        403,
        'rotation submission does not match the operation request hash',
      )
    }
    const current = this.currentGeneration(input.deviceId)
    if (body.generation !== current + 1) {
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'rotation generation is not the next generation',
      )
    }
    const enrollment = this.#requireApprovedEnrollment(input.deviceId)
    const pinned = readString(enrollment.spki_sha256)
    const currentSpki = this.#certificateSpki(input.certificate)
    if (pinned === undefined || pinned !== currentSpki) {
      throw new IdentityError(
        'IDENTITY_MISMATCH',
        403,
        'rotation submission did not use the current device key',
      )
    }

    const challenge = this.#consumeChallenge(body.challengeId, body.operationId, input.deviceId, now)
    const policy = this.#operationPolicy(operation)
    if (body.policy !== policy) {
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'rotation policy does not match the accepted operation',
      )
    }
    const spkiDer = Buffer.from(body.spkiDer, 'base64')
    const nextSpki = spkiDerSha256(spkiDer)
    if (nextSpki !== body.spkiSha256) {
      throw new IdentityError('INVALID_REQUEST', 400, 'spkiSha256 does not match spkiDer')
    }
    if (policy === 'new-key' && nextSpki === currentSpki) {
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'a key rotation must present a different key',
      )
    }
    if (policy === 'keep-key' && nextSpki !== currentSpki) {
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'a keep-key renewal must present the current key',
      )
    }

    const proofInput = identityRotationProofInputSchema.parse({
      controlInstanceId: this.#pki.controlInstanceId,
      deviceId: input.deviceId,
      enrollmentId: String(enrollment.enrollment_id),
      operationId: body.operationId,
      generation: body.generation,
      policy,
      nextSpkiSha256: nextSpki,
      challengeId: body.challengeId,
      nonce: challenge.nonce,
    })
    const message = identityRotationProofMessage(proofInput)
    const currentPublicDer = input.certificate.publicKey.export({
      type: 'spki',
      format: 'der',
    })
    if (
      !verifyRotationProof({
        publicKeyDer: currentPublicDer,
        message,
        signatureBase64: body.proofCurrent.signatureBase64,
      })
    ) {
      throw new IdentityError(
        'IDENTITY_MISMATCH',
        403,
        'the current key did not prove continuity',
      )
    }
    if (
      !verifyRotationProof({
        publicKeyDer: spkiDer,
        message,
        signatureBase64: body.proofNext.signatureBase64,
      })
    ) {
      throw new IdentityError('IDENTITY_MISMATCH', 403, 'the next key did not prove possession')
    }

    const existing = this.#devices.get('get_identity_rotation', body.operationId)
    if (existing !== undefined) {
      if (String(existing.spki_sha256) !== nextSpki) {
        throw new IdentityError(
          'OPERATION_CONFLICT',
          409,
          'operation was already used for a different next key',
        )
      }
      return this.#issuedFromRow(existing)
    }
    const sameGeneration = this.#devices.get(
      'get_identity_rotation_by_generation',
      input.deviceId,
      body.generation,
    )
    if (sameGeneration !== undefined) {
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'the next generation is already reserved by another operation',
      )
    }

    const serial = this.#reserveSerial(input.deviceId, body.generation, now)
    const createdAt = new Date(now).toISOString()
    this.store.withTx(() => {
      this.#assertClockStill('devices.identity.rotate')
      this.#gateways.run(
        'insert_identity_generation',
        input.deviceId,
        body.generation,
        String(enrollment.enrollment_id),
        serial,
        nextSpki,
        new Date(now + 90 * 24 * 60 * 60 * 1_000).toISOString(),
        'pending',
        createdAt,
        createdAt,
      )
      this.#devices.run(
        'insert_identity_rotation',
        body.operationId,
        input.deviceId,
        current,
        body.generation,
        String(enrollment.enrollment_id),
        nextSpki,
        body.spkiDer,
        serial,
        policy,
        'key-pending',
        createdAt,
        createdAt,
      )
      this.store.audit(
        `device:${input.deviceId}`,
        'identity.rotation.reserved',
        `operation:${body.operationId}`,
        {
          previousGeneration: current,
          generation: body.generation,
          serial,
          spkiSha256: nextSpki,
        },
      )
    })

    this.#assertClock('devices.identity.rotate')
    const issued = this.#issue(input.deviceId, body.generation, spkiDer, serial)
    const overlapUntil = new Date(now + IDENTITY_OVERLAP_MS).toISOString()
    this.store.withTx(() => {
      this.#assertClockStill('devices.identity.rotate')
      this.#gateways.run(
        'mark_identity_generation_issued',
        issued.notAfter,
        new Date(this.#nowMs()).toISOString(),
        input.deviceId,
        body.generation,
      )
      this.#devices.run(
        'mark_identity_rotation_issued',
        issued.certificatePem,
        issued.notAfter,
        overlapUntil,
        new Date(this.#nowMs()).toISOString(),
        body.operationId,
      )
      this.store.audit(
        `device:${input.deviceId}`,
        'identity.rotation.issued',
        `operation:${body.operationId}`,
        {
          generation: body.generation,
          serial,
          notAfter: issued.notAfter,
        },
      )
    })
    const row = this.#devices.get('get_identity_rotation', body.operationId)
    if (row === undefined) {
      throw new IdentityError('PKI_STATE_INVALID', 500, 'rotation row disappeared after issuance')
    }
    return this.#issuedFromRow(row)
  }

  // -------------------------------------------------------------------------
  // confirmation
  // -------------------------------------------------------------------------

  /**
   * Custom authorizer for `/identity/confirm`: the presented certificate must
   * match an `issued`/`current` generation, not the enrollment pin (which is
   * still the old key until confirmation).
   */
  authorizeConfirm(input: {
    readonly certificate: X509Certificate
    readonly peer: SecurePeerIdentity
    readonly decision: AdmissionDecision | undefined
  }): { readonly ok: true; readonly decision?: AdmissionDecision; readonly identityGeneration?: number } | { readonly ok: false; readonly status: number; readonly code: string } {
    if (input.decision === undefined) {
      return { ok: false, status: 403, code: 'UNKNOWN_DEVICE' }
    }
    if (input.decision.approvalState === 'rejected' || input.decision.approvalState === 'revoked') {
      return {
        ok: false,
        status: 403,
        code:
          input.decision.approvalState === 'rejected'
            ? 'DEVICE_REJECTED'
            : 'DEVICE_REVOKED',
      }
    }
    const deviceId = input.peer.deviceId
    if (deviceId === undefined) {
      return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
    }
    const spki = this.#certificateSpki(input.certificate)
    const serial = input.certificate.serialNumber
    const rows = this.#gateways.all('list_identity_generations', deviceId)
    const row = rows.find(
      (candidate) =>
        String(candidate.spki_sha256) === spki &&
        String(candidate.serial) === serial &&
        (String(candidate.state) === 'issued' || String(candidate.state) === 'current') &&
        Date.parse(String(candidate.not_after)) > this.#nowMs(),
    )
    if (row === undefined) {
      return { ok: false, status: 403, code: 'IDENTITY_MISMATCH' }
    }
    return {
      ok: true,
      decision: input.decision,
      identityGeneration: Number(row.generation),
    }
  }

  /** Atomic promotion; a lost response is safe to retry with the same key. */
  confirm(input: {
    readonly deviceId: string
    readonly certificate: X509Certificate
    readonly body: unknown
    readonly now?: number
  }): IdentityConfirmResult {
    const now = input.now ?? this.#nowMs()
    const body = parseOrThrow(identityConfirmRequestSchema, input.body)
    const spki = this.#certificateSpki(input.certificate)
    if (spki !== body.spkiSha256) {
      throw new IdentityError('IDENTITY_MISMATCH', 403, 'confirm body does not match the certificate')
    }
    const generationRow = this.#gateways.get(
      'get_identity_generation',
      input.deviceId,
      body.generation,
    )
    if (generationRow === undefined) {
      throw new IdentityError('NOT_FOUND', 404, 'identity generation does not exist')
    }
    if (
      String(generationRow.spki_sha256) !== spki ||
      String(generationRow.serial) !== input.certificate.serialNumber
    ) {
      throw new IdentityError('IDENTITY_MISMATCH', 403, 'certificate does not match its generation')
    }
    const rotation = this.#devices.get('get_identity_rotation', body.operationId)
    if (
      rotation === undefined ||
      String(rotation.device_id) !== input.deviceId ||
      Number(rotation.generation) !== body.generation ||
      String(rotation.spki_sha256) !== spki
    ) {
      throw new IdentityError('NOT_FOUND', 404, 'rotation operation does not exist')
    }
    if (String(generationRow.state) === 'current') {
      return this.#confirmResult(input.deviceId, generationRow, rotation, true, now)
    }
    if (String(generationRow.state) !== 'issued') {
      throw new IdentityError('OPERATION_CONFLICT', 409, 'generation is not awaiting confirmation')
    }
    const operation = this.#devices.get('get_operation', body.operationId)
    if (operation !== undefined && TERMINAL_OPERATION_STATES.has(String(operation.state))) {
      // A settled operation cannot promote a successor that was never
      // confirmed (for example after an explicit cancellation).
      throw new IdentityError(
        'OPERATION_CONFLICT',
        409,
        'rotation operation is already settled',
      )
    }
    const enrollment = this.#requireApprovedEnrollment(input.deviceId)
    if (String(rotation.enrollment_id) !== String(enrollment.enrollment_id)) {
      throw new IdentityError('OPERATION_CONFLICT', 409, 'rotation enrollment changed')
    }
    const previousGeneration = Number(rotation.previous_generation)
    const previousRow = this.#gateways.get(
      'get_identity_generation',
      input.deviceId,
      previousGeneration,
    )
    const keepKey = String(rotation.policy) === 'keep-key'
    const overlapUntil = new Date(now + IDENTITY_OVERLAP_MS).toISOString()
    const at = new Date(now).toISOString()
    this.store.withTx(() => {
      // Retire the outgoing row and promote the successor in one transaction.
      const currentRows = this.#gateways.all('list_identity_generations', input.deviceId)
      for (const row of currentRows) {
        if (String(row.state) !== 'current') continue
        this.#gateways.run(
          'set_identity_generation_state',
          'retired',
          at,
          input.deviceId,
          Number(row.generation),
        )
      }
      this.#gateways.run(
        'set_identity_generation_state',
        'current',
        at,
        input.deviceId,
        body.generation,
      )
      // The outgoing certificate keeps an explicit, bounded overlap. A
      // keep-key renewal keeps the same SPKI/serial pin, so no alternate and
      // no approvalRevision bump is needed.
      if (!keepKey && previousRow !== undefined) {
        const retired = this.#devices.run(
          'retire_identity_rotation',
          overlapUntil,
          at,
          input.deviceId,
          previousGeneration,
        )
        if (Number(retired.changes) === 0) {
          this.#devices.run(
            'insert_retired_identity_rotation',
            `retired:${input.deviceId}:${previousGeneration}`,
            input.deviceId,
            Math.max(0, previousGeneration - 1),
            previousGeneration,
            String(previousRow.enrollment_id),
            String(previousRow.spki_sha256),
            readString(previousRow.spki_der_b64) ?? '',
            String(previousRow.serial),
            'new-key',
            String(previousRow.not_after),
            overlapUntil,
            at,
            at,
          )
        }
      }
      this.#devices.run(
        'mark_identity_rotation_current',
        at,
        body.operationId,
      )
      if (!keepKey) {
        this.#devices.run(
          'rotate_enrollment_identity',
          Number(enrollment.revision) + 1,
          spki,
          input.certificate.serialNumber,
          String(generationRow.not_after),
          at,
          String(enrollment.enrollment_id),
        )
      }
      this.store.audit(
        `device:${input.deviceId}`,
        keepKey ? 'identity.renewal.confirmed' : 'identity.rotation.confirmed',
        `operation:${body.operationId}`,
        {
          previousGeneration,
          generation: body.generation,
          policy: keepKey ? 'keep-key' : 'new-key',
          approvalRevision: keepKey ? Number(enrollment.revision) : Number(enrollment.revision) + 1,
          spkiSha256: spki,
          ...(keepKey ? {} : { overlapUntil }),
        },
      )
    })
    const finalRow = this.#gateways.get(
      'get_identity_generation',
      input.deviceId,
      body.generation,
    )
    const finalRotation = this.#devices.get('get_identity_rotation', body.operationId)
    if (finalRow === undefined || finalRotation === undefined) {
      throw new IdentityError('PKI_STATE_INVALID', 500, 'identity promotion did not persist')
    }
    return this.#confirmResult(input.deviceId, finalRow, finalRotation, false, now)
  }

  // -------------------------------------------------------------------------
  // HTTP routes (mounted on the mTLS listener)
  // -------------------------------------------------------------------------

  /** Restricted routes; each one verifies identity from the TLS peer only. */
  routes(): readonly TransportHttpRouteSpec[] {
    return [
      {
        pathPrefix: '/identity/challenge/',
        httpMethods: ['GET'],
        segmentPattern: OPERATION_PREFIX,
        handler: (request, response, context) => {
          try {
            const operationId = this.#segment(request.url, '/identity/challenge/')
            requireCertificate(context)
            const challenge = this.createChallenge(
              operationId,
              context.deviceId,
              context.certificate,
            )
            sendJson(response, 200, challenge)
          } catch (error) {
            sendIdentityError(response, error)
          }
        },
      },
      {
        pathPrefix: '/identity/rotate/',
        httpMethods: ['POST'],
        segmentPattern: OPERATION_PREFIX,
        handler: async (request, response, context) => {
          try {
            const operationId = this.#segment(request.url, '/identity/rotate/')
            requireCertificate(context)
            const body = await readJson(request)
            const issued = this.beginRotation({
              deviceId: context.deviceId,
              certificate: context.certificate,
              body: { ...(asRecord(body)), operationId },
            })
            sendJson(response, 200, issued)
          } catch (error) {
            sendIdentityError(response, error)
          }
        },
      },
      {
        pathPrefix: '/identity/confirm',
        exact: true,
        httpMethods: ['POST'],
        authorize: (input) => this.authorizeConfirm(input),
        handler: async (request, response, context) => {
          try {
            requireCertificate(context)
            const body = await readJson(request)
            const result = this.confirm({
              deviceId: context.deviceId,
              certificate: context.certificate,
              body,
            })
            sendJson(response, 200, result)
          } catch (error) {
            sendIdentityError(response, error)
          }
        },
      },
    ]
  }

  /** Mount the identity routes on the secure transport when available. */
  mount(transport: TransportService): void {
    transport.mountHttpRoutes?.(this.routes())
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #segment(url: string | undefined, prefix: string): string {
    if (url === undefined || !url.startsWith(prefix)) {
      throw new IdentityError('NOT_FOUND', 404, 'identity route is not mounted')
    }
    return url.slice(prefix.length)
  }

  #certificateSpki(certificate: X509Certificate): string {
    return sha256Hex(certificate.publicKey.export({ type: 'spki', format: 'der' }))
  }

  #rotationOperation(operationId: string, deviceId: string, now: number): Record<string, unknown> {
    if (!OPERATION_PREFIX.test(operationId)) {
      throw new IdentityError('INVALID_REQUEST', 400, 'operation id is malformed')
    }
    const operation = this.#devices.get('get_operation', operationId)
    if (operation === undefined) {
      throw new IdentityError('NOT_FOUND', 404, 'rotation operation does not exist')
    }
    if (String(operation.device_id) !== deviceId) {
      throw new IdentityError('IDENTITY_MISMATCH', 403, 'operation belongs to another device')
    }
    if (String(operation.kind) !== 'rotate-identity') {
      throw new IdentityError('OPERATION_CONFLICT', 409, 'operation is not a key rotation')
    }
    if (TERMINAL_OPERATION_STATES.has(String(operation.state))) {
      throw new IdentityError('OPERATION_CONFLICT', 409, 'rotation operation is settled')
    }
    const deadline = readString(operation.deadline)
    if (deadline !== undefined && Date.parse(deadline) <= now) {
      throw new IdentityError('EXPIRED', 410, 'rotation operation deadline has passed')
    }
    return operation
  }

  #operationPolicy(operation: Record<string, unknown>): 'keep-key' | 'new-key' {
    return operation.rotation_policy === 'keep-key' ? 'keep-key' : 'new-key'
  }

  #requireApprovedEnrollment(deviceId: string): Record<string, unknown> {
    const enrollment = this.#devices.get('find_latest_enrollment', deviceId)
    if (enrollment === undefined) {
      throw new IdentityError('NOT_FOUND', 404, 'device has no enrollment')
    }
    if (approvalStateOf(enrollment.state) !== 'approved') {
      throw new IdentityError(
        'DEVICE_PENDING',
        409,
        'device must be approved for maintenance',
      )
    }
    return enrollment
  }

  #pruneChallenges(now: number): void {
    for (const [id, challenge] of this.#challenges) {
      if (Date.parse(challenge.expiresAt) <= now || challenge.used) {
        this.#challenges.delete(id)
      }
    }
  }

  #consumeChallenge(
    challengeId: string,
    operationId: string,
    deviceId: string,
    now: number,
  ): IdentityChallenge {
    this.#pruneChallenges(now)
    const challenge = this.#challenges.get(challengeId)
    if (
      challenge === undefined ||
      challenge.used ||
      challenge.operationId !== operationId ||
      challenge.deviceId !== deviceId ||
      Date.parse(challenge.expiresAt) <= now
    ) {
      throw new IdentityError('IDENTITY_MISMATCH', 403, 'rotation challenge is invalid or expired')
    }
    challenge.used = true
    this.#challenges.delete(challengeId)
    return challenge
  }

  #reserveSerial(deviceId: string, generation: number, now: number): string {
    for (let attempt = 0; attempt < SERIAL_ATTEMPTS; attempt += 1) {
      const serial = newCertificateSerial()
      const reserved = this.#gateways.run(
        'reserve_identity_serial',
        serial,
        deviceId,
        generation,
        new Date(now).toISOString(),
      )
      if (Number(reserved.changes) === 1) return serial
    }
    throw new IdentityError('PKI_STATE_INVALID', 500, 'could not reserve a certificate serial')
  }

  #issue(
    deviceId: string,
    generation: number,
    spkiDer: Buffer,
    serial: string,
  ): { readonly certificatePem: string; readonly notAfter: string } {
    if (this.#issuer !== undefined) {
      return this.#issuer({ pki: this.#pki, deviceId, spkiDer, serial, generation })
    }
    const issued = issueDeviceCertificateForPublicKey({
      pki: this.#pki,
      deviceId,
      spkiDer,
      serial,
      directory: join(this.#pki.root, 'devices', deviceId, 'rotations'),
      name: `g${generation}`,
    })
    return {
      certificatePem: readFileSync(issued.certPath, 'utf8'),
      notAfter: issued.identity.notAfter,
    }
  }

  #issuedFromRow(row: Record<string, unknown>): IdentityRotationIssued {
    const certificate = readString(row.certificate_pem)
    const notAfter = readString(row.not_after)
    const overlapUntil = readString(row.overlap_until)
    if (certificate === undefined || notAfter === undefined) {
      throw new IdentityError('PKI_STATE_INVALID', 500, 'rotation has no issued certificate')
    }
    return identityRotationIssuedSchema.parse({
      operationId: String(row.operation_id),
      deviceId: String(row.device_id),
      enrollmentId: String(row.enrollment_id),
      generation: Number(row.generation),
      serial: String(row.serial),
      spkiSha256: String(row.spki_sha256),
      certificate,
      notAfter,
      overlapUntil: overlapUntil ?? new Date(this.#nowMs() + IDENTITY_OVERLAP_MS).toISOString(),
      approvalRevision: this.#enrollmentRevision(String(row.device_id)),
    })
  }

  #enrollmentRevision(deviceId: string): number {
    const enrollment = this.#devices.get('find_latest_enrollment', deviceId)
    return enrollment === undefined ? 0 : Number(enrollment.revision)
  }

  /** Security time for comparing persisted UTC deadlines. */
  #nowMs(): number {
    return this.#clock?.now() ?? this.#now()
  }

  /** Persist the high-water mark and refuse new certificate authorization. */
  #assertClock(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new IdentityError('CLOCK_UNSAFE', 503, error.message)
      }
      throw error
    }
  }

  /** Read-only re-check immediately before the issuance commit. */
  #assertClockStill(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertStillSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new IdentityError('CLOCK_UNSAFE', 503, error.message)
      }
      throw error
    }
  }

  /** Close the rotation authorization window after the transaction settled. */
  #settleClock(context: string): void {
    this.#clock?.settle(context)
  }

  #confirmResult(
    deviceId: string,
    generationRow: Record<string, unknown>,
    rotation: Record<string, unknown>,
    alreadyCurrent: boolean,
    now: number,
  ): IdentityConfirmResult {
    const overlapUntil = readString(rotation.overlap_until)
    return identityConfirmResultSchema.parse({
      deviceId,
      generation: Number(generationRow.generation),
      approvalRevision: this.#enrollmentRevision(deviceId),
      spkiSha256: String(generationRow.spki_sha256),
      notAfter: String(generationRow.not_after),
      overlapUntil: overlapUntil ?? new Date(now).toISOString(),
      alreadyCurrent,
      confirmedAt: new Date(now).toISOString(),
    })
  }
}

function requireCertificate(context: {
  readonly certificate?: X509Certificate
}): asserts context is { readonly certificate: X509Certificate } {
  if (context.certificate === undefined) {
    throw new IdentityError('CLIENT_CERT_REQUIRED', 401, 'client certificate is required')
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}
