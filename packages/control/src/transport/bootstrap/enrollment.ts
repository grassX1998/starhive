/**
 * Bootstrap enrollment core (gateway-plan §2.2, §3, §13).
 *
 * The listener is public HTTP over server-only TLS; this service owns the
 * security-critical ordering:
 *
 *   1. structural validation + constant-time ticket check (no oracle);
 *   2. single-use challenge consumption and P-256 proof-of-possession;
 *   3. one transaction: conditional ticket consumption → claim + device +
 *      pending enrollment + reserved serial + initial install operation;
 *   4. outside the transaction: sign a certificate for the **device public
 *      key** (control never sees a device private key);
 *   5. one transaction: persist generation `issued`, certificate PEM and the
 *      enrollment pin — only then is anything returned.
 *
 * A crash between 3 and 5 leaves a pending claim with the same ids/serial;
 * `resume` completes the same claim. The ticket is already consumed and can
 * never be redeemed twice.
 *
 * Proof-of-possession (pinned, tested):
 *
 *   algorithm = ECDSA P-256 + SHA-256 (DER signature)
 *   payload   = "starhive-enrollment-v1" + "\n" +
 *               canonicalJson({controlInstanceId, routeId, attemptId,
 *                              installId, spkiSha256, challengeId})
 *
 * The client may not supply deviceId, SAN, extensions or an algorithm choice.
 *
 * @module @starhive/control/transport/bootstrap/enrollment
 */
import {
  createHash,
  randomBytes,
  timingSafeEqual,
  verify,
  X509Certificate,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import {
  canonicalJson,
  deviceIdSchema,
  enrollmentClaimRequestSchema,
  enrollmentIdSchema,
  identityClaimModeSchema,
  installIdSchema,
  newDeviceId,
  p256SpkiDerSchema,
  parseEnrollmentToken,
  popProofSchema,
  ticketIdSchema,
  TICKET_SECRET_PATTERN,
} from '@starhive/contracts'
import { z } from 'zod'
import { ClockUnsafeError } from '../../core/store/index.js'
import type {
  ClockGuardPort,
  RepositoryHandle,
  Row,
  StoreService,
} from '../../core/store/index.js'
import type { GATEWAYS_STATEMENTS } from '../../gateways/repository.js'
import {
  issueDeviceCertificateForPublicKey,
  newCertificateSerial,
  p256PublicKeyFromSpki,
  spkiDerSha256,
  spkiSha256,
  type ControlPki,
} from '../pki.js'
import {
  BootstrapError,
  DEFAULT_CHALLENGE_TTL_MS,
  DEFAULT_CLAIM_TTL_MS,
  DEFAULT_TICKET_TTL_MS,
  POP_DOMAIN_SEPARATOR,
  type BootstrapClaimResult,
  type BootstrapEnrollmentOptions,
  type BootstrapPublicDescriptor,
  type DeviceEnrollmentSlotPort,
  type EnrollmentDeviceConfig,
  type InitialReleaseGrant,
  type RecoveryClaimView,
} from './types.js'

const DUMMY_SECRET_HASH = Buffer.alloc(32)
const MAX_UNUSED_TICKETS = 20
const TICKET_GENERATION_PER_MINUTE = 5
const CLAIM_INSTANCE_PER_MINUTE = 60
const CLAIM_TICKET_PER_MINUTE = 5
const CLAIM_CONCURRENCY = 4
const CHALLENGE_PER_MINUTE = 60
const SERIAL_RESERVATION_ATTEMPTS = 8
/** WP00 candidate lower bound; the packer records the real artifact value. */
const DEFAULT_MINIMUM_GLIBC = '2.28'

function hostBootstrapArch(): 'x64' | 'arm64' {
  if (process.arch === 'arm64') return 'arm64'
  if (process.arch === 'x64') return 'x64'
  throw new BootstrapError(
    'INVALID_REQUEST',
    500,
    `unsupported bootstrap architecture: ${process.arch}`,
  )
}

const ticketSecretSchema = z
  .string()
  .regex(TICKET_SECRET_PATTERN, 'expected a 43-64 character base62 secret')

/** Public claim fields plus the dedicated sensitive credential field. */
export const bootstrapClaimBodySchema = enrollmentClaimRequestSchema.extend({
  ticketId: ticketIdSchema,
  ticketSecret: ticketSecretSchema,
  /** `recovery` is required when the presented ticket is recovery-purpose. */
  mode: identityClaimModeSchema.optional(),
})
export type BootstrapClaimBody = z.infer<typeof bootstrapClaimBodySchema>

/** Resume never carries a ticket; the attempt id comes from the path. */
export const bootstrapResumeBodySchema = z
  .object({
    installId: installIdSchema,
    spkiDer: p256SpkiDerSchema,
    challengeId: z.string().regex(/^[a-z0-9]{8,64}$/),
    proof: popProofSchema,
  })
  .strict()
export type BootstrapResumeBody = z.infer<typeof bootstrapResumeBodySchema>

type GatewaysRepository = RepositoryHandle<typeof GATEWAYS_STATEMENTS>

type RedeemedClaim =
  | { readonly kind: 'join'; readonly claim: Row }
  | { readonly kind: 'recovery'; readonly attemptId: string }

/** One in-memory single-use challenge (60 s). Choices are documented here. */
export interface Challenge {
  readonly challengeId: string
  readonly nonce: string
  readonly issuedAt: string
  readonly expiresAt: string
  used: boolean
}

/**
 * Challenges live in memory: they are 60 s, single-process and carry no
 * durable authority. A restart invalidates them safely (the client simply
 * requests a new one); the ticket and claim authority is in SQLite.
 */
export class ChallengeStore {
  readonly #challenges = new Map<string, Challenge>()
  readonly #now: () => number

  constructor(now: () => number = Date.now) {
    this.#now = now
  }

  create(ttlMs = DEFAULT_CHALLENGE_TTL_MS): Challenge {
    const now = this.#now()
    this.#prune(now)
    const challengeId = randomBytes(8).toString('hex')
    const challenge: Challenge = {
      challengeId,
      nonce: randomBytes(32).toString('base64'),
      issuedAt: new Date(now).toISOString(),
      expiresAt: new Date(now + ttlMs).toISOString(),
      used: false,
    }
    this.#challenges.set(challengeId, challenge)
    return challenge
  }

  /** Read without consuming; proof failures must not burn a challenge. */
  peek(challengeId: string): Challenge | undefined {
    const now = this.#now()
    this.#prune(now)
    const challenge = this.#challenges.get(challengeId)
    if (challenge === undefined || challenge.used) return undefined
    if (Date.parse(challenge.expiresAt) <= now) return undefined
    return challenge
  }

  /** Atomic single-use consumption in the single-threaded request path. */
  consume(challengeId: string): Challenge | undefined {
    const challenge = this.peek(challengeId)
    if (challenge === undefined) return undefined
    challenge.used = true
    this.#challenges.delete(challengeId)
    return challenge
  }

  #prune(now: number): void {
    for (const [id, challenge] of this.#challenges) {
      if (challenge.used || Date.parse(challenge.expiresAt) <= now) {
        this.#challenges.delete(id)
      }
    }
  }
}

/** Sliding-window limiter; keys are instance/ticket/attempt ids, never IPs. */
export class WindowLimiter {
  readonly #events = new Map<string, number[]>()

  take(key: string, limit: number, windowMs: number, now = Date.now()): boolean {
    const cutoff = now - windowMs
    const recent = (this.#events.get(key) ?? []).filter((at) => at > cutoff)
    if (recent.length >= limit) {
      this.#events.set(key, recent)
      return false
    }
    recent.push(now)
    this.#events.set(key, recent)
    return true
  }
}

/** Bounded non-queueing semaphore; excess claims are refused, never queued. */
export class Semaphore {
  readonly #max: number
  #active = 0

  constructor(max: number) {
    this.#max = max
  }

  tryAcquire(): boolean {
    if (this.#active >= this.#max) return false
    this.#active += 1
    return true
  }

  release(): void {
    if (this.#active > 0) this.#active -= 1
  }
}

/** Public ticket projection returned to the management API (no secret). */
export interface CreatedTicket {
  readonly token: string
  readonly ticket: {
    readonly ticketId: string
    readonly purpose: string
    readonly state: string
    readonly controlInstanceId: string
    readonly routeId: string
    readonly createdBy: string
    readonly createdAt: string
    readonly expiresAt: string
  }
}

/** Public ticket projection for the management API (never the secret/hash). */
export interface TicketView {
  readonly ticketId: string
  readonly purpose: string
  readonly state: string
  readonly controlInstanceId: string
  readonly routeId: string
  readonly createdBy: string
  readonly createdAt: string
  readonly expiresAt: string
  readonly claimId?: string
  readonly consumedAt?: string
  readonly revokedAt?: string
  readonly deviceId?: string
  readonly enrollmentId?: string
  readonly installId?: string
}

interface CreateTicketInput {
  readonly purpose?: 'join' | 'recovery'
  readonly createdBy?: string
  readonly ttlMs?: number
  readonly recovery?: {
    readonly deviceId: string
    readonly enrollmentId: string
    readonly approvalRevision: number
    readonly installId: string
  }
}

function nowIso(now: number): string {
  return new Date(now).toISOString()
}

function readString(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

function sha256Hex(value: string | Buffer): string {
  return createHash('sha256').update(value).digest('hex')
}

function claimError(message: string): BootstrapError {
  return new BootstrapError('TICKET_INVALID', 400, message)
}

export class BootstrapEnrollmentService {
  readonly #store: StoreService
  readonly #repo: GatewaysRepository
  readonly #pki: BootstrapEnrollmentOptions['pki']
  readonly #routeId: string
  readonly #bootstrapUrl: string
  readonly #mtlsUrl: string
  readonly #initialReleaseDigest: string | undefined
  readonly #installScriptSha256: string | undefined
  readonly #bootstrapArtifactSha256: string | undefined
  readonly #bootstrapArtifactSize: number | undefined
  readonly #platform: { readonly arch: 'x64' | 'arm64'; readonly minimumGlibc: string }
  readonly #now: () => number
  readonly #clock: ClockGuardPort | undefined
  readonly #log: BootstrapEnrollmentOptions['logger']
  readonly #issuer: BootstrapEnrollmentOptions['issuer']
  readonly #afterIssueBeforeRespond: (() => void) | undefined
  readonly #challenges = new ChallengeStore((): number => this.#nowMs())
  readonly #claimLimiter = new WindowLimiter()
  readonly #challengeLimiter = new WindowLimiter()
  readonly #claimSlots = new Semaphore(CLAIM_CONCURRENCY)
  readonly #issuanceSlots = new Semaphore(CLAIM_CONCURRENCY)
  readonly #caPem: string
  readonly #caPemSha256: string
  readonly #serverSpkiSha256: string
  #deviceSlots: DeviceEnrollmentSlotPort | undefined

  constructor(options: BootstrapEnrollmentOptions) {
    if (options.pki.controlInstanceId === undefined) {
      throw new BootstrapError(
        'PKI_STATE_INVALID',
        500,
        'bootstrap requires a persisted control instance',
      )
    }
    this.#store = options.store
    this.#repo = options.repo
    this.#pki = options.pki
    this.#routeId = options.routeId
    this.#bootstrapUrl =
      options.publicBootstrapUrl ?? `https://${options.bootstrapHost}:${options.bootstrapPort}/bootstrap/v1`
    this.#mtlsUrl = options.mtlsUrl
    this.#initialReleaseDigest = options.initialReleaseDigest
    this.#installScriptSha256 = options.installScriptSha256
    this.#bootstrapArtifactSha256 = options.bootstrapArtifactSha256
    this.#bootstrapArtifactSize = options.bootstrapArtifactSize
    this.#platform = options.platform ?? {
      arch: hostBootstrapArch(),
      minimumGlibc: DEFAULT_MINIMUM_GLIBC,
    }
    this.#now = options.now ?? Date.now
    this.#clock = options.clock
    this.#log = options.logger
    this.#issuer = options.issuer
    this.#afterIssueBeforeRespond = options.afterIssueBeforeRespond
    this.#caPem = readFileSync(options.pki.caCertPath, 'utf8')
    this.#caPemSha256 = sha256Hex(this.#caPem)
    this.#serverSpkiSha256 = spkiSha256FromPem(options.pki.serverCertPath)
  }

  get controlInstanceId(): string {
    return this.#pki.controlInstanceId
  }

  get routeId(): string {
    return this.#routeId
  }

  /** Attached by the devices plugin; claims fail closed until then. */
  setDeviceSlots(slots: DeviceEnrollmentSlotPort | undefined): void {
    this.#deviceSlots = slots
  }

  /**
   * Security time: the guard's non-retreating time when wired, otherwise the
   * injected test clock. Deadlines are always compared against this value so a
   * small backwards step never extends a persisted UTC deadline.
   */
  #nowMs(): number {
    return this.#clock?.now() ?? this.#now()
  }

  /** Persist the high-water mark and refuse new authorization while unsafe. */
  #assertClock(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new BootstrapError('CLOCK_UNSAFE', 503, error.message)
      }
      throw error
    }
  }

  /** Read-only re-check immediately before a business commit. */
  #assertClockStill(context: string): void {
    if (this.#clock === undefined) return
    try {
      this.#clock.assertStillSafe(context)
    } catch (error) {
      if (error instanceof ClockUnsafeError) {
        throw new BootstrapError('CLOCK_UNSAFE', 503, error.message)
      }
      throw error
    }
  }

  /**
   * Close the authorization window after its transaction settled. Runs in
   * `finally` on success and rollback; the guard handles write failure
   * fail-closed and this helper never throws.
   */
  #settleClock(context: string): void {
    this.#clock?.settle(context)
  }

  // -------------------------------------------------------------------------
  // ticket lifecycle (management API, WP04b)
  // -------------------------------------------------------------------------

  createTicket(input: CreateTicketInput = {}): CreatedTicket {
    this.#assertClock('enrollment.ticket.create')
    try {
      return this.#createTicket(input)
    } finally {
      this.#settleClock('enrollment.ticket.create')
    }
  }

  #createTicket(input: CreateTicketInput = {}): CreatedTicket {
    const now = this.#nowMs()
    this.expireTickets(now)
    const purpose = input.purpose ?? 'join'
    this.#assertGenerationBudget(now)
    const unused = this.#count('count_unused_tickets')
    if (unused >= MAX_UNUSED_TICKETS) {
      throw new BootstrapError(
        'RATE_LIMITED',
        429,
        'the instance has reached its unused ticket limit',
      )
    }
    if (purpose === 'recovery' && input.recovery === undefined) {
      throw new BootstrapError(
        'INVALID_REQUEST',
        400,
        'recovery tickets require device/enrollment/revision/install bindings',
      )
    }
    if (purpose === 'join' && input.recovery !== undefined) {
      throw new BootstrapError(
        'INVALID_REQUEST',
        400,
        'join tickets must not carry recovery bindings',
      )
    }

    const ticketId = randomBytes(8).toString('hex')
    const secret = randomBytes(32).toString('hex')
    const createdAt = nowIso(now)
    const expiresAt = nowIso(now + (input.ttlMs ?? DEFAULT_TICKET_TTL_MS))
    const createdBy = input.createdBy ?? 'web_user'
    const recovery = input.recovery
    const instanceId = this.controlInstanceId

    this.#store.withTx(() => {
      this.#assertClockStill('enrollment.ticket.create')
      this.#repo.run(
        'insert_ticket',
        ticketId,
        sha256Hex(secret),
        purpose,
        instanceId,
        this.#routeId,
        recovery?.deviceId ?? null,
        recovery?.enrollmentId ?? null,
        recovery?.approvalRevision ?? null,
        recovery?.installId ?? null,
        createdBy,
        createdAt,
        expiresAt,
        createdAt,
        createdAt,
      )
      this.#store.audit(createdBy, 'enrollment.ticket.created', `ticket:${ticketId}`, {
        ticketId,
        purpose,
        instanceId,
        routeId: this.#routeId,
        expiresAt,
      })
    })

    return {
      token: `shj1.${ticketId}.${secret}`,
      ticket: {
        ticketId,
        purpose,
        state: 'issued',
        controlInstanceId: instanceId,
        routeId: this.#routeId,
        createdBy,
        createdAt,
        expiresAt,
      },
    }
  }

  /** Revoke an unused ticket. A consumed ticket is not a device revocation. */
  revokeTicket(ticketId: string, actor = 'web_user', now = this.#nowMs()): boolean {
    const ticket = this.#repo.get('get_ticket', ticketId)
    let revoked = false
    this.#store.withTx(() => {
      if (ticket !== undefined && ticket.state === 'issued') {
        const result = this.#repo.run('revoke_ticket', nowIso(now), nowIso(now), ticketId)
        revoked = Number(result.changes) === 1
      }
      this.#store.audit(actor, 'enrollment.ticket.revoked', `ticket:${ticketId}`, {
        ticketId,
        instanceId: this.controlInstanceId,
        routeId: this.#routeId,
        state: revoked ? 'revoked' : String(ticket?.state ?? 'missing'),
      })
    })
    return revoked
  }

  /** Control-authoritative expiry; never resurrects a ticket on restart. */
  expireTickets(now = this.#nowMs()): number {
    // Callers may pass a raw wall value (management list/get). With the guard
    // wired, a small backwards step must not expire a ticket early, so the
    // non-retreating security time is the lower bound.
    const effectiveNow = this.#clock === undefined ? now : Math.max(now, this.#nowMs())
    const nowText = nowIso(effectiveNow)
    const expiring = this.#repo.all('list_expiring_tickets', nowText)
    if (expiring.length === 0) return 0
    this.#store.withTx(() => {
      this.#repo.run('expire_tickets', nowText, nowText)
      for (const ticket of expiring) {
        this.#store.audit(
          'control',
          'enrollment.ticket.expired',
          `ticket:${String(ticket.ticket_id)}`,
          {
            ticketId: String(ticket.ticket_id),
            instanceId: this.controlInstanceId,
            routeId: this.#routeId,
          },
        )
      }
    })
    return expiring.length
  }

  listTickets(): TicketView[] {
    return this.#repo
      .all('list_tickets', this.controlInstanceId)
      .map((row) => this.#ticketView(row))
  }

  getTicket(ticketId: string): TicketView | undefined {
    const row = this.#repo.get('get_ticket', ticketId)
    return row === undefined ? undefined : this.#ticketView(row)
  }

  getUnusedTicketCount(): number {
    return this.#count('count_unused_tickets')
  }

  // -------------------------------------------------------------------------
  // challenges
  // -------------------------------------------------------------------------

  createChallenge(): Challenge {
    const now = this.#nowMs()
    if (
      !this.#challengeLimiter.take(
        `challenge:${this.controlInstanceId}`,
        CHALLENGE_PER_MINUTE,
        60_000,
        now,
      )
    ) {
      throw new BootstrapError('RATE_LIMITED', 429, 'challenge rate limit reached')
    }
    return this.#challenges.create(DEFAULT_CHALLENGE_TTL_MS)
  }

  // -------------------------------------------------------------------------
  // claim / resume
  // -------------------------------------------------------------------------

  /** Redeem a ticket; returns only after the certificate is persisted. */
  async claim(body: BootstrapClaimBody): Promise<BootstrapClaimResult> {
    this.#assertClock('enrollment.ticket.claim')
    try {
      return await this.#claim(body)
    } finally {
      this.#settleClock('enrollment.ticket.claim')
    }
  }

  async #claim(body: BootstrapClaimBody): Promise<BootstrapClaimResult> {
    const now = this.#nowMs()
    if (
      !this.#claimLimiter.take(
        `claim-instance:${this.controlInstanceId}`,
        CLAIM_INSTANCE_PER_MINUTE,
        60_000,
        now,
      ) ||
      !this.#claimLimiter.take(
        `claim-ticket:${body.ticketId}`,
        CLAIM_TICKET_PER_MINUTE,
        60_000,
        now,
      )
    ) {
      throw new BootstrapError('RATE_LIMITED', 429, 'claim rate limit reached')
    }
    if (!this.#claimSlots.tryAcquire()) {
      throw new BootstrapError('RATE_LIMITED', 429, 'too many concurrent claims')
    }
    try {
      const redeemed = this.#redeem(body, now)
      const result =
        redeemed.kind === 'join'
          ? await this.#completeIssuance(String(redeemed.claim.attempt_id))
          : await this.#completeRecoveryIssuance(redeemed.attemptId)
      this.#afterIssueBeforeRespond?.()
      return result
    } catch (error) {
      this.#auditFailure('enrollment.claim.failed', body.ticketId, undefined, error)
      throw error
    } finally {
      this.#claimSlots.release()
    }
  }

  /** Recover a claim whose response was lost; the ticket is not reusable. */
  async resume(attemptId: string, body: BootstrapResumeBody): Promise<BootstrapClaimResult> {
    this.#assertClock('enrollment.ticket.resume')
    try {
      return await this.#resume(attemptId, body)
    } finally {
      this.#settleClock('enrollment.ticket.resume')
    }
  }

  async #resume(attemptId: string, body: BootstrapResumeBody): Promise<BootstrapClaimResult> {
    const now = this.#nowMs()
    if (
      !this.#claimLimiter.take(
        `resume-instance:${this.controlInstanceId}`,
        CLAIM_INSTANCE_PER_MINUTE,
        60_000,
        now,
      ) ||
      !this.#claimLimiter.take(
        `resume-attempt:${attemptId}`,
        CLAIM_TICKET_PER_MINUTE,
        60_000,
        now,
      )
    ) {
      throw new BootstrapError('RATE_LIMITED', 429, 'resume rate limit reached')
    }
    try {
      if (!this.#issuanceSlots.tryAcquire()) {
        throw new BootstrapError('RATE_LIMITED', 429, 'too many concurrent signers')
      }
      try {
        const authorized = this.#authorizeResume(attemptId, body, now)
        const result =
          authorized.kind === 'join'
            ? await this.#completeIssuance(attemptId)
            : await this.#completeRecoveryIssuance(attemptId)
        this.#auditSuccess(
          'enrollment.claim.resumed',
          authorized.kind === 'join'
            ? authorized.claim
            : {
                attempt_id: attemptId,
                ticket_id: authorized.ticketId,
                device_id: authorized.deviceId,
                enrollment_id: authorized.enrollmentId,
              },
          {
            claimId: attemptId,
            ticketId:
              authorized.kind === 'join'
                ? String(authorized.claim.ticket_id)
                : authorized.ticketId,
          },
        )
        return result
      } finally {
        this.#issuanceSlots.release()
      }
    } catch (error) {
      this.#auditFailure('enrollment.claim.resume_failed', undefined, attemptId, error)
      throw error
    }
  }

  // -------------------------------------------------------------------------
  // public material
  // -------------------------------------------------------------------------

  /** Configured first-install target; absent when bootstrapping without one. */
  get initialReleaseDigest(): string | undefined {
    return this.#initialReleaseDigest
  }

  buildPublicDescriptor(): BootstrapPublicDescriptor {
    return {
      schemaVersion: 1,
      instanceId: this.controlInstanceId,
      routeId: this.#routeId,
      bootstrapUrl: this.#bootstrapUrl,
      mtlsUrl: this.#mtlsUrl,
      caPemBase64: Buffer.from(this.#caPem, 'utf8').toString('base64'),
      caPemSha256: this.#caPemSha256,
      bootstrapServerSpkiSha256: this.#serverSpkiSha256,
      ...(this.#installScriptSha256 === undefined
        ? {}
        : { installScriptSha256: this.#installScriptSha256 }),
      ...(this.#bootstrapArtifactSha256 === undefined
        ? {}
        : { bootstrapArtifactSha256: this.#bootstrapArtifactSha256 }),
      ...(this.#bootstrapArtifactSize === undefined
        ? {}
        : { bootstrapArtifactSize: this.#bootstrapArtifactSize }),
      platform: {
        arch: this.#platform.arch,
        minimumGlibc: this.#platform.minimumGlibc,
      },
      issuedAt: Math.floor(this.#nowMs() / 1_000),
    }
  }

  /**
   * Render the §2.1 command. The token is an argv parameter by explicit user
   * ruling; the resulting string is sensitive and may only be returned over
   * the future reveal channel (WP04b), never logged or audited.
   */
  buildEnrollmentCommand(descriptor: BootstrapPublicDescriptor, token: string): string {
    // Reveal is an authorization boundary (Desktop hands out the ticket once).
    this.#assertClock('enrollment.ticket.reveal')
    // Read-only path: no transaction follows, so the window closes at once.
    this.#settleClock('enrollment.ticket.reveal')
    const parsed = parseEnrollmentToken(token)
    if (!parsed.ok) {
      throw new BootstrapError('INVALID_REQUEST', 400, 'token is malformed')
    }
    if (descriptor.installScriptSha256 === undefined) {
      throw new BootstrapError(
        'INVALID_REQUEST',
        400,
        'installScriptSha256 is not configured',
      )
    }
    if (!descriptor.bootstrapUrl.startsWith('https://') || descriptor.bootstrapUrl.includes("'")) {
      throw new BootstrapError('INVALID_REQUEST', 400, 'bootstrap URL is not a safe https URL')
    }
    const caBase64 = descriptor.caPemBase64
    const pinBase64 = Buffer.from(descriptor.bootstrapServerSpkiSha256, 'hex').toString(
      'base64',
    )
    const descriptorBase64 = Buffer.from(canonicalJson(descriptor), 'utf8').toString(
      'base64',
    )
    const installUrl = `${descriptor.bootstrapUrl.replace(/\/$/, '')}/install.sh`
    const script = [
      'set -euo pipefail',
      'umask 077',
      't=$(mktemp -d)',
      'trap "rm -rf -- \\"$t\\"" EXIT',
      `printf "%s" "${caBase64}" | base64 --decode >"$t/ca.crt"`,
      `curl --disable --proto "=https" --tlsv1.3 --noproxy "*" --cacert "$t/ca.crt" --pinnedpubkey "sha256//${pinBase64}" --fail --silent --show-error --max-time 60 --output "$t/install.sh" "${installUrl}"`,
      `printf "%s  %s\\n" "${descriptor.installScriptSha256}" "$t/install.sh" | sha256sum -c -`,
      `/bin/bash "$t/install.sh" --descriptor-base64 "${descriptorBase64}" --ticket "${token}"`,
    ].join('; ')
    return `bash --noprofile --norc -c '${script}'`
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #assertGenerationBudget(now: number): void {
    const recent = Number(
      this.#repo.get('count_recent_tickets', this.controlInstanceId, nowIso(now - 60_000))?.n ?? 0,
    )
    if (recent >= TICKET_GENERATION_PER_MINUTE) {
      throw new BootstrapError('RATE_LIMITED', 429, 'ticket generation rate limit reached')
    }
  }

  #count(statement: 'count_unused_tickets'): number {
    return Number(
      this.#repo.get(statement, this.controlInstanceId)?.n ?? 0,
    )
  }

  #ticketView(row: Row): TicketView {
    return {
      ticketId: String(row.ticket_id),
      purpose: String(row.purpose),
      state: String(row.state),
      controlInstanceId: String(row.control_instance_id),
      routeId: String(row.route_id),
      createdBy: String(row.created_by),
      createdAt: String(row.created_at),
      expiresAt: String(row.expires_at),
      ...(readString(row.claim_id) === undefined ? {} : { claimId: String(row.claim_id) }),
      ...(readString(row.consumed_at) === undefined
        ? {}
        : { consumedAt: String(row.consumed_at) }),
      ...(readString(row.revoked_at) === undefined
        ? {}
        : { revokedAt: String(row.revoked_at) }),
      ...(readString(row.device_id) === undefined ? {} : { deviceId: String(row.device_id) }),
      ...(readString(row.enrollment_id) === undefined
        ? {}
        : { enrollmentId: String(row.enrollment_id) }),
      ...(readString(row.install_id) === undefined
        ? {}
        : { installId: String(row.install_id) }),
    }
  }

  #redeem(body: BootstrapClaimBody, now: number): RedeemedClaim {
    if (this.#deviceSlots === undefined) {
      throw new BootstrapError(
        'ENROLLMENT_UNAVAILABLE',
        503,
        'device enrollment is not assembled yet',
      )
    }
    const ticket = this.#repo.get('get_ticket', body.ticketId)
    if (!this.#matchesSecret(ticket, body.ticketSecret)) {
      throw claimError('ticket is invalid')
    }
    if (
      ticket === undefined ||
      ticket.state !== 'issued' ||
      Date.parse(String(ticket.expires_at)) <= now ||
      String(ticket.control_instance_id) !== this.controlInstanceId ||
      String(ticket.route_id) !== this.#routeId
    ) {
      throw claimError('ticket is invalid')
    }

    const spkiDer = Buffer.from(body.spkiDer, 'base64')
    p256PublicKeyFromSpki(spkiDer)
    const spkiSha = spkiDerSha256(spkiDer)
    this.#verifyChallengeAndProof({
      attemptId: body.attemptId,
      installId: body.installId,
      spkiDer,
      spkiSha256: spkiSha,
      challengeId: body.challengeId,
      signatureBase64: body.proof.signatureBase64,
    })

    const existingAttempt = this.#repo.get('get_claim', body.attemptId)
    if (existingAttempt !== undefined) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'attempt id already exists')
    }
    if (this.#deviceSlots.readRecoveryClaim?.(body.attemptId) !== undefined) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'attempt id already exists')
    }
    const purpose = String(ticket.purpose)
    if (purpose === 'join') {
      // A join ticket can never repair an approved identity: it only mints a
      // new device/install slot. Explicit recovery is the only repair path.
      if (body.mode === 'recovery') {
        throw claimError('a join ticket cannot recover an existing identity')
      }
      return { kind: 'join', claim: this.#redeemJoin(body, spkiSha, now) }
    }
    if (purpose !== 'recovery') throw claimError('ticket is invalid')
    return { kind: 'recovery', attemptId: this.#redeemRecovery(body, ticket, spkiSha, now) }
  }

  #redeemJoin(body: BootstrapClaimBody, spkiSha: string, now: number): Row {
    const deviceSlots = this.#deviceSlots
    if (deviceSlots === undefined) {
      throw new BootstrapError('ENROLLMENT_UNAVAILABLE', 503, 'device enrollment is not assembled')
    }
    const installSlot = this.#repo.get(
      'get_claim_by_install_slot',
      this.controlInstanceId,
      body.installId,
    )
    if (installSlot !== undefined) {
      throw new BootstrapError(
        'INSTALL_SLOT_CONFLICT',
        409,
        'install slot already belongs to a claim',
      )
    }

    const deviceId = newDeviceId()
    const enrollmentId = `enr_${randomBytes(16).toString('hex')}`
    const operationId = `op_${randomBytes(16).toString('hex')}`
    const identityGeneration = 1
    const createdAt = nowIso(now)
    const expiresAt = nowIso(now + DEFAULT_CLAIM_TTL_MS)
    const deadline = expiresAt

    this.#store.withTx(() => {
      this.#assertClockStill('enrollment.ticket.claim')
      const consumed = this.#repo.run(
        'consume_ticket',
        body.attemptId,
        createdAt,
        createdAt,
        body.ticketId,
        sha256Hex(body.ticketSecret),
        createdAt,
      )
      if (Number(consumed.changes) !== 1) {
        throw claimError('ticket is invalid')
      }

      // Serial reservation is part of the same transaction: a failed claim
      // rolls the reservation back, and two signers can never share a serial.
      const serial = this.#reserveSerial(deviceId, identityGeneration)
      this.#repo.run(
        'insert_claim_bound',
        body.attemptId,
        body.installId,
        this.controlInstanceId,
        body.ticketId,
        spkiSha,
        body.spkiDer,
        body.challengeId,
        deviceId,
        enrollmentId,
        identityGeneration,
        operationId,
        createdAt,
        expiresAt,
        createdAt,
      )
      const requestHash = sha256Hex(
        canonicalJson({
          instanceId: this.controlInstanceId,
          routeId: this.#routeId,
          attemptId: body.attemptId,
          installId: body.installId,
          spkiSha256: spkiSha,
          operationId,
          releaseDigest: this.#initialReleaseDigest ?? null,
        }),
      )
      deviceSlots.createPendingSlot({
        deviceId,
        enrollmentId,
        operationId,
        requestKey: `bootstrap:${body.attemptId}`,
        requestHash,
        spkiSha256: spkiSha,
        identityGeneration,
        releaseDigest: this.#initialReleaseDigest ?? null,
        approvalRevision: 1,
        now: createdAt,
        deadline,
      })
      this.#repo.run(
        'insert_identity_generation',
        deviceId,
        identityGeneration,
        enrollmentId,
        serial,
        spkiSha,
        nowIso(now + 90 * 24 * 60 * 60 * 1_000),
        'pending',
        createdAt,
        createdAt,
      )
      this.#store.audit(`device:${deviceId}`, 'enrollment.ticket.consumed', `ticket:${body.ticketId}`, {
        ticketId: body.ticketId,
        claimId: body.attemptId,
        instanceId: this.controlInstanceId,
        routeId: this.#routeId,
        deviceId,
        enrollmentId,
        operationId,
      })
    })

    return {
      attempt_id: body.attemptId,
      ticket_id: body.ticketId,
      control_instance_id: this.controlInstanceId,
      install_id: body.installId,
      device_id: deviceId,
      enrollment_id: enrollmentId,
      identity_generation: identityGeneration,
      created_at: createdAt,
      expires_at: expiresAt,
    }
  }

  /**
   * Recovery redemption (§7.5, §13): the ticket binds the original
   * device/enrollment/revision/install slot, the presented SPKI must be new,
   * and the result is a **pending** enrollment that a human must approve.
   */
  #redeemRecovery(
    body: BootstrapClaimBody,
    ticket: Row,
    spkiSha: string,
    now: number,
  ): string {
    if (body.mode !== 'recovery') {
      throw claimError('a recovery ticket requires recovery mode')
    }
    const slots = this.#deviceSlots
    if (
      slots === undefined ||
      slots.createRecoverySlot === undefined ||
      slots.readRecoveryTarget === undefined
    ) {
      throw new BootstrapError(
        'ENROLLMENT_UNAVAILABLE',
        503,
        'recovery support is not assembled yet',
      )
    }
    const deviceId = readString(ticket.device_id)
    const enrollmentId = readString(ticket.enrollment_id)
    const boundInstall = readString(ticket.install_id)
    const boundRevision = Number(ticket.approval_revision)
    if (
      deviceId === undefined ||
      enrollmentId === undefined ||
      boundInstall === undefined ||
      !Number.isFinite(boundRevision) ||
      boundInstall !== body.installId
    ) {
      throw claimError('recovery ticket bindings are invalid')
    }
    const originalClaim = this.#repo.get(
      'get_claim_by_install_slot',
      this.controlInstanceId,
      body.installId,
    )
    if (
      originalClaim === undefined ||
      String(originalClaim.device_id) !== deviceId ||
      String(originalClaim.enrollment_id) !== enrollmentId
    ) {
      throw claimError('recovery ticket does not match the original install slot')
    }
    const target = slots.readRecoveryTarget(deviceId, enrollmentId)
    if (
      target === undefined ||
      target.approvalRevision !== boundRevision ||
      target.approvalState !== 'approved'
    ) {
      throw claimError('recovery binding no longer matches the registration')
    }
    if (target.spkiSha256 !== undefined && target.spkiSha256 === spkiSha) {
      throw claimError('recovery requires a newly generated device key')
    }

    const createdAt = nowIso(now)
    const expiresAt = nowIso(now + DEFAULT_CLAIM_TTL_MS)
    const newEnrollmentId = `enr_${randomBytes(16).toString('hex')}`

    this.#store.withTx(() => {
      this.#assertClockStill('enrollment.ticket.claim')
      const consumed = this.#repo.run(
        'consume_ticket',
        body.attemptId,
        createdAt,
        createdAt,
        body.ticketId,
        sha256Hex(body.ticketSecret),
        createdAt,
      )
      if (Number(consumed.changes) !== 1) {
        throw claimError('ticket is invalid')
      }
      const latest = this.#repo.get('max_identity_generation', deviceId)
      const generation = Number(latest?.generation ?? 0) + 1
      const serial = this.#reserveSerial(deviceId, generation)
      this.#repo.run(
        'insert_identity_generation',
        deviceId,
        generation,
        newEnrollmentId,
        serial,
        spkiSha,
        nowIso(now + 90 * 24 * 60 * 60 * 1_000),
        'pending',
        createdAt,
        createdAt,
      )
      slots.createRecoverySlot?.({
        attemptId: body.attemptId,
        ticketId: body.ticketId,
        controlInstanceId: this.controlInstanceId,
        installId: body.installId,
        deviceId,
        previousEnrollmentId: enrollmentId,
        previousRevision: boundRevision,
        enrollmentId: newEnrollmentId,
        generation,
        spkiSha256: spkiSha,
        spkiDerB64: body.spkiDer,
        serial,
        challengeId: body.challengeId,
        now: createdAt,
        expiresAt,
      })
      this.#store.audit(
        `device:${deviceId}`,
        'enrollment.recovery.consumed',
        `ticket:${body.ticketId}`,
        {
          ticketId: body.ticketId,
          claimId: body.attemptId,
          previousEnrollmentId: enrollmentId,
          previousRevision: boundRevision,
          enrollmentId: newEnrollmentId,
          generation,
        },
      )
    })
    return body.attemptId
  }

  #authorizeResume(
    attemptId: string,
    body: BootstrapResumeBody,
    now: number,
  ):
    | { readonly kind: 'join'; readonly claim: Row }
    | {
        readonly kind: 'recovery'
        readonly ticketId: string
        readonly deviceId: string
        readonly enrollmentId: string
      } {
    const claim = this.#repo.get('get_claim', attemptId)
    if (claim === undefined) {
      const slots = this.#deviceSlots
      const recovery = slots?.readRecoveryClaim?.(attemptId)
      if (recovery === undefined) {
        throw new BootstrapError('CLAIM_CONFLICT', 409, 'claim does not exist')
      }
      if (recovery.installId !== body.installId) {
        throw new BootstrapError('CLAIM_CONFLICT', 409, 'install id does not match the claim')
      }
      const spkiDer = Buffer.from(body.spkiDer, 'base64')
      p256PublicKeyFromSpki(spkiDer)
      const spkiSha = spkiDerSha256(spkiDer)
      if (spkiSha !== recovery.spkiSha256) {
        throw new BootstrapError('CLAIM_CONFLICT', 409, 'claim public key does not match')
      }
      this.#verifyChallengeAndProof({
        attemptId,
        installId: body.installId,
        spkiDer,
        spkiSha256: spkiSha,
        challengeId: body.challengeId,
        signatureBase64: body.proof.signatureBase64,
      })
      if (Date.parse(recovery.expiresAt) <= now) {
        throw new BootstrapError(
          'CLAIM_RECOVERY_EXPIRED',
          410,
          'claim recovery window has expired',
        )
      }
      if (recovery.state !== 'pending' && recovery.state !== 'issued') {
        throw new BootstrapError('CLAIM_RECOVERY_EXPIRED', 410, 'claim can no longer be resumed')
      }
      return {
        kind: 'recovery',
        ticketId: recovery.ticketId,
        deviceId: recovery.deviceId,
        enrollmentId: recovery.enrollmentId,
      }
    }
    if (String(claim.control_instance_id) !== this.controlInstanceId) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'claim belongs to another instance')
    }
    if (String(claim.install_id) !== body.installId) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'install id does not match the claim')
    }
    const spkiDer = Buffer.from(body.spkiDer, 'base64')
    p256PublicKeyFromSpki(spkiDer)
    const spkiSha = spkiDerSha256(spkiDer)
    if (spkiSha !== String(claim.spki_sha256)) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'claim public key does not match')
    }
    this.#verifyChallengeAndProof({
      attemptId,
      installId: body.installId,
      spkiDer,
      spkiSha256: spkiSha,
      challengeId: body.challengeId,
      signatureBase64: body.proof.signatureBase64,
    })
    const expiresAt = Date.parse(String(claim.expires_at))
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      this.#expireClaim(attemptId, now)
      throw new BootstrapError(
        'CLAIM_RECOVERY_EXPIRED',
        410,
        'claim recovery window has expired',
      )
    }
    if (claim.claim_state !== 'pending' && claim.claim_state !== 'issued') {
      throw new BootstrapError(
        'CLAIM_RECOVERY_EXPIRED',
        410,
        'claim can no longer be resumed',
      )
    }
    return { kind: 'join', claim }
  }

  #verifyChallengeAndProof(input: {
    readonly attemptId: string
    readonly installId: string
    readonly spkiDer: Buffer
    readonly spkiSha256: string
    readonly challengeId: string
    readonly signatureBase64: string
  }): void {
    const challenge = this.#challenges.peek(input.challengeId)
    if (challenge === undefined) {
      throw claimError('challenge is missing or expired')
    }
    const message = Buffer.from(
      `${POP_DOMAIN_SEPARATOR}\n${canonicalJson({
        controlInstanceId: this.controlInstanceId,
        routeId: this.#routeId,
        attemptId: input.attemptId,
        installId: input.installId,
        spkiSha256: input.spkiSha256,
        challengeId: input.challengeId,
      })}`,
      'utf8',
    )
    let ok = false
    try {
      ok = verify(
        'sha256',
        message,
        { key: p256PublicKeyFromSpki(input.spkiDer), dsaEncoding: 'der' },
        Buffer.from(input.signatureBase64, 'base64'),
      )
    } catch {
      ok = false
    }
    if (!ok) throw claimError('proof of possession is invalid')
    // Consumption happens only after a structurally valid proof; a failed
    // attempt must not let another party burn the honest client's challenge.
    if (this.#challenges.consume(input.challengeId) === undefined) {
      throw claimError('challenge is missing or expired')
    }
  }

  async #completeIssuance(attemptId: string): Promise<BootstrapClaimResult> {
    const claimRow = this.#repo.get('get_claim', attemptId)
    if (claimRow === undefined) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'claim does not exist')
    }
    if (claimRow.claim_state === 'issued') return this.#buildResult(claimRow, undefined)
    if (claimRow.claim_state !== 'pending') {
      throw new BootstrapError('CLAIM_RECOVERY_EXPIRED', 410, 'claim is terminal')
    }
    const now = this.#nowMs()
    if (Date.parse(String(claimRow.expires_at)) <= now) {
      this.#expireClaim(attemptId, now)
      throw new BootstrapError(
        'CLAIM_RECOVERY_EXPIRED',
        410,
        'claim recovery window has expired',
      )
    }

    const deviceId = String(claimRow.device_id)
    const enrollmentId = String(claimRow.enrollment_id)
    const generation = Number(claimRow.identity_generation)
    const generationRow = this.#repo.get('get_identity_generation', deviceId, generation)
    if (generationRow === undefined) {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'identity generation is missing')
    }
    // The clock may have stepped while the proof/claim was read; re-check and
    // persist the watermark immediately before signing.
    this.#assertClock('enrollment.claim.issue')

    let certificatePem: string
    let notAfter: string
    if (generationRow.state === 'pending') {
      const serial = String(generationRow.serial)
      const spkiDer = Buffer.from(String(claimRow.spki_der_b64), 'base64')
      if (this.#issuer === undefined) {
        const issued = issueDeviceCertificateForPublicKey({
          pki: this.#pki,
          deviceId,
          spkiDer,
          serial,
          directory: join(this.#pki.root, 'devices', deviceId),
        })
        certificatePem = readFileSync(issued.certPath, 'utf8')
        notAfter = issued.identity.notAfter
      } else {
        const issued = this.#issuer({
          pki: this.#pki,
          deviceId,
          spkiDer,
          serial,
        })
        certificatePem = issued.certificatePem
        notAfter = issued.notAfter
      }
      const issuedAt = nowIso(this.#nowMs())
      this.#store.withTx(() => {
        this.#assertClockStill('enrollment.claim.issue')
        this.#repo.run(
          'mark_identity_generation_issued',
          notAfter,
          issuedAt,
          deviceId,
          generation,
        )
        const claimUpdate = this.#repo.run(
          'mark_claim_issued_with_certificate',
          issuedAt,
          certificatePem,
          issuedAt,
          attemptId,
        )
        // A concurrent resume may have committed first. Never overwrite its
        // enrollment pin or audit a second issuance; the caller re-reads the
        // persisted certificate below.
        if (Number(claimUpdate.changes) === 0) return
        this.#deviceSlots?.recordIssuedIdentity({
          deviceId,
          enrollmentId,
          spkiSha256: String(claimRow.spki_sha256),
          serial,
          notAfter,
          now: issuedAt,
        })
        this.#store.audit(`device:${deviceId}`, 'enrollment.claim.issued', `claim:${attemptId}`, {
          ticketId: String(claimRow.ticket_id),
          claimId: attemptId,
          instanceId: this.controlInstanceId,
          routeId: this.#routeId,
          deviceId,
          enrollmentId,
          identityGeneration: generation,
        })
      })
    } else if (generationRow.state === 'issued' && readString(claimRow.certificate_pem) === undefined) {
      // Defensive: a prior partial writer left the generation issued but the
      // claim without the PEM. The public certificate file is the source.
      const certPath = join(this.#pki.root, 'devices', deviceId, `${deviceId}.crt`)
      certificatePem = readFileSync(certPath, 'utf8')
      notAfter = String(generationRow.not_after)
      this.#store.withTx(() => {
        this.#assertClockStill('enrollment.claim.issue')
        this.#repo.run(
          'mark_claim_issued_with_certificate',
          nowIso(now),
          certificatePem,
          nowIso(now),
          attemptId,
        )
        this.#deviceSlots?.recordIssuedIdentity({
          deviceId,
          enrollmentId,
          spkiSha256: String(claimRow.spki_sha256),
          serial: String(generationRow.serial),
          notAfter,
          now: nowIso(now),
        })
      })
    } else {
      certificatePem = String(claimRow.certificate_pem ?? '')
      notAfter = String(generationRow.not_after)
      if (certificatePem.length === 0) {
        throw new BootstrapError('PKI_STATE_INVALID', 500, 'issued claim has no certificate')
      }
    }

    const finalClaim = this.#repo.get('get_claim', attemptId) ?? claimRow
    return this.#buildResult(finalClaim, { certificatePem, notAfter })
  }

  async #completeRecoveryIssuance(attemptId: string): Promise<BootstrapClaimResult> {
    const slots = this.#deviceSlots
    if (
      slots === undefined ||
      slots.readRecoveryClaim === undefined ||
      slots.completeRecoveryClaim === undefined
    ) {
      throw new BootstrapError('ENROLLMENT_UNAVAILABLE', 503, 'recovery support is not assembled')
    }
    const claim = slots.readRecoveryClaim(attemptId)
    if (claim === undefined) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'recovery claim does not exist')
    }
    if (claim.state === 'issued') return this.#buildRecoveryResult(claim, undefined)
    if (claim.state !== 'pending') {
      throw new BootstrapError('CLAIM_RECOVERY_EXPIRED', 410, 'recovery claim is terminal')
    }
    const now = this.#nowMs()
    if (Date.parse(claim.expiresAt) <= now) {
      throw new BootstrapError(
        'CLAIM_RECOVERY_EXPIRED',
        410,
        'claim recovery window has expired',
      )
    }
    const generationRow = this.#repo.get(
      'get_identity_generation',
      claim.deviceId,
      claim.generation,
    )
    if (generationRow === undefined || generationRow.state !== 'pending') {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'recovery generation is not pending')
    }
    const serial = String(generationRow.serial)
    const spkiDer = Buffer.from(claim.spkiDerB64, 'base64')
    this.#assertClock('enrollment.claim.issue')
    let certificatePem: string
    let notAfter: string
    if (this.#issuer === undefined) {
      const issued = issueDeviceCertificateForPublicKey({
        pki: this.#pki,
        deviceId: claim.deviceId,
        spkiDer,
        serial,
        directory: join(this.#pki.root, 'devices', claim.deviceId, 'recovery'),
        name: `g${claim.generation}`,
      })
      certificatePem = readFileSync(issued.certPath, 'utf8')
      notAfter = issued.identity.notAfter
    } else {
      const issued = this.#issuer({
        pki: this.#pki,
        deviceId: claim.deviceId,
        spkiDer,
        serial,
      })
      certificatePem = issued.certificatePem
      notAfter = issued.notAfter
    }
    const issuedAt = nowIso(this.#nowMs())
    let committed = false
    this.#store.withTx(() => {
      this.#assertClockStill('enrollment.claim.issue')
      this.#repo.run(
        'mark_identity_generation_issued',
        notAfter,
        issuedAt,
        claim.deviceId,
        claim.generation,
      )
      committed = slots.completeRecoveryClaim?.({
        attemptId,
        enrollmentId: claim.enrollmentId,
        deviceId: claim.deviceId,
        spkiSha256: claim.spkiSha256,
        serial,
        certificatePem,
        notAfter,
        now: issuedAt,
      }) ?? false
      if (!committed) return
      this.#store.audit(
        `device:${claim.deviceId}`,
        'enrollment.recovery.issued',
        `claim:${attemptId}`,
        {
          ticketId: claim.ticketId,
          claimId: attemptId,
          previousEnrollmentId: claim.previousEnrollmentId,
          enrollmentId: claim.enrollmentId,
          generation: claim.generation,
          approvalState: 'pending',
        },
      )
    })
    if (!committed) {
      throw new BootstrapError('CLAIM_CONFLICT', 409, 'recovery claim was already settled')
    }
    const finalClaim = slots.readRecoveryClaim(attemptId) ?? claim
    return this.#buildRecoveryResult(finalClaim, { certificatePem, notAfter })
  }

  #buildRecoveryResult(
    claim: RecoveryClaimView,
    issued: { readonly certificatePem: string; readonly notAfter: string } | undefined,
  ): BootstrapClaimResult {
    const certificate = issued?.certificatePem ?? claim.certificatePem
    if (certificate === undefined) {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'recovery claim has no certificate')
    }
    const slot = this.#deviceSlots?.readRecoveryGrant?.(claim.deviceId)
    if (slot === undefined) {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'recovery grant is unavailable')
    }
    const now = this.#nowMs()
    const slotDeadline = slot.deadline === null ? Number.NaN : Date.parse(slot.deadline)
    const grantDeadline =
      Number.isFinite(slotDeadline) && slotDeadline > now
        ? (slot.deadline as string)
        : nowIso(now + DEFAULT_CLAIM_TTL_MS)
    const deviceId = deviceIdSchema.parse(claim.deviceId)
    const enrollmentId = enrollmentIdSchema.parse(claim.enrollmentId)
    const grant: InitialReleaseGrant = {
      scope: 'install',
      operationId: slot.operationId,
      deviceId,
      enrollmentId,
      releaseDigest: slot.releaseDigest,
      expiresAt: grantDeadline,
    }
    const config: EnrollmentDeviceConfig = {
      schemaVersion: 1,
      controlInstanceId: this.controlInstanceId,
      routeId: this.#routeId,
      mtlsUrl: this.#mtlsUrl,
      caPemSha256: this.#caPemSha256,
      bootstrapServerSpkiSha256: this.#serverSpkiSha256,
    }
    return {
      deviceId,
      enrollmentId,
      identityGeneration: claim.generation,
      certificate,
      caBundle: this.#caPem,
      config,
      initialReleaseGrant: grant,
    }
  }

  #buildResult(
    claim: Row,
    issued: { readonly certificatePem: string; readonly notAfter: string } | undefined,
  ): BootstrapClaimResult {
    const certificate = issued?.certificatePem ?? readString(claim.certificate_pem)
    if (certificate === undefined) {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'claim has no persisted certificate')
    }
    const deviceId = deviceIdSchema.parse(String(claim.device_id))
    const enrollmentId = enrollmentIdSchema.parse(String(claim.enrollment_id))
    const operationId = readString(claim.operation_id)
    if (operationId === undefined) {
      throw new BootstrapError('PKI_STATE_INVALID', 500, 'claim has no install operation')
    }
    const operation = this.#deviceSlots?.readOperation(operationId)
    const grant: InitialReleaseGrant = {
      scope: 'install',
      operationId,
      deviceId,
      enrollmentId,
      releaseDigest: operation?.releaseDigest ?? null,
      expiresAt:
        operation?.deadline ?? nowIso(this.#nowMs() + DEFAULT_CLAIM_TTL_MS),
    }
    const config: EnrollmentDeviceConfig = {
      schemaVersion: 1,
      controlInstanceId: this.controlInstanceId,
      routeId: this.#routeId,
      mtlsUrl: this.#mtlsUrl,
      caPemSha256: this.#caPemSha256,
      bootstrapServerSpkiSha256: this.#serverSpkiSha256,
    }
    return {
      deviceId,
      enrollmentId,
      identityGeneration: Number(claim.identity_generation),
      certificate,
      caBundle: this.#caPem,
      config,
      initialReleaseGrant: grant,
    }
  }

  #reserveSerial(deviceId: string, generation: number): string {
    for (let attempt = 0; attempt < SERIAL_RESERVATION_ATTEMPTS; attempt += 1) {
      const serial = newCertificateSerial()
      const result = this.#repo.run(
        'reserve_identity_serial',
        serial,
        deviceId,
        generation,
        nowIso(this.#nowMs()),
      )
      if (Number(result.changes) === 1) return serial
    }
    throw new BootstrapError('PKI_STATE_INVALID', 500, 'could not reserve a certificate serial')
  }

  #matchesSecret(ticket: Row | undefined, secret: string): boolean {
    const presented = createHash('sha256').update(secret, 'utf8').digest()
    const expected =
      ticket === undefined ? DUMMY_SECRET_HASH : Buffer.from(String(ticket.secret_hash), 'hex')
    const equal =
      presented.length === expected.length && timingSafeEqual(presented, expected)
    return ticket !== undefined && equal
  }

  #expireClaim(attemptId: string, now: number): void {
    try {
      this.#store.withTx(() => {
        this.#repo.run('expire_claim', nowIso(now), attemptId)
        this.#store.audit('control', 'enrollment.claim.expired', `claim:${attemptId}`, {
          claimId: attemptId,
          instanceId: this.controlInstanceId,
          routeId: this.#routeId,
        })
      })
    } catch (error) {
      this.#log?.warn('[starhive-bootstrap] claim expiry failed', {
        error: error instanceof Error ? error.name : 'unknown',
      })
    }
  }

  #auditFailure(
    action: string,
    ticketId: string | undefined,
    claimId: string | undefined,
    error: unknown,
  ): void {
    const code =
      error instanceof BootstrapError ? error.code : 'INTERNAL'
    try {
      this.#store.withTx(() => {
        this.#store.audit('bootstrap', action, claimId === undefined ? 'bootstrap' : `claim:${claimId}`, {
          ...(ticketId === undefined ? {} : { ticketId }),
          ...(claimId === undefined ? {} : { claimId }),
          instanceId: this.controlInstanceId,
          routeId: this.#routeId,
          code,
        })
      })
    } catch {
      this.#log?.warn('[starhive-bootstrap] audit write failed', { code })
    }
  }

  #auditSuccess(action: string, claim: Row, detail: Record<string, unknown>): void {
    const deviceId = readString(claim.device_id)
    this.#store.withTx(() => {
      this.#store.audit(
        deviceId === undefined ? 'bootstrap' : `device:${deviceId}`,
        action,
        `claim:${String(claim.attempt_id)}`,
        {
          ...detail,
          ...(deviceId === undefined ? {} : { deviceId }),
          instanceId: this.controlInstanceId,
          routeId: this.#routeId,
        },
      )
    })
  }
}

function spkiSha256FromPem(certPath: string): string {
  // Reuse the X.509 parser so the pin is the SPKI, not the certificate hash.
  return spkiSha256(new X509Certificate(readFileSync(certPath, 'utf8')))
}
