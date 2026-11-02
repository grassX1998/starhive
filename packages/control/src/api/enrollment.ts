/**
 * Enrollment-ticket management surface and one-shot reveal (gateway-plan §3,
 * §12; WP04b).
 *
 * The dispatcher endpoints return a **public** ticket projection only
 * (`ticketId`/`state`/`expiresAt`/`purpose`, plus the bound device once
 * consumed). The rendered install command embeds the ticket secret and is
 * therefore served by a separate `application/octet-stream` + `no-store` route
 * that bypasses the generic RPC DTO/log path.
 *
 * Secret handoff: the bootstrap service persists only the secret hash, while
 * `createTicket` returns the plaintext token exactly once. This adapter keeps
 * that token in process memory until the first reveal and then drops it. The
 * plaintext is never written to the database, audit, logs, the public DTO or
 * the idempotency hash. If the process restarts (or the response was lost)
 * before reveal, the command can no longer be produced; the user revokes the
 * ticket and creates a new one, as §3 requires.
 *
 * One reveal per ticket is enforced durably by `enrollment_ticket_reveals`
 * (`revealedAt`), so even a memory replay cannot show the command twice.
 *
 * @module @starhive/control/api/enrollment
 */
import { createHash } from 'node:crypto'
import { z } from 'zod'
import {
  deviceIdSchema,
  installIdSchema,
  ticketIdSchema,
  type Principal,
} from '@starhive/contracts'
import type { RepositoryHandle, StoreService } from '../core/store/index.js'

/** Exact Fetch path owned by the one-shot reveal channel. */
export const ENROLLMENT_REVEAL_PATH = '/api/starhive/enrollment-reveal'

/** Repository name owned by this adapter (no secret material is stored). */
export const ENROLLMENT_ADMIN_REPOSITORY = 'starhive-api.enrollment-admin'

/**
 * Adapter-owned persistence: requestKey idempotency and the durable
 * one-reveal-per-ticket marker. Both tables carry public ids/hashes only.
 */
export const ENROLLMENT_ADMIN_MIGRATIONS = [
  {
    id: 'starhive-api/0001-enrollment-admin',
    up({ exec }: { exec(sql: string): void }) {
      exec(`
        CREATE TABLE enrollment_ticket_requests (
          caller_scope TEXT NOT NULL,
          request_key TEXT NOT NULL,
          request_hash TEXT NOT NULL CHECK (length(request_hash) = 64),
          ticket_id TEXT NOT NULL,
          created_at TEXT NOT NULL,
          PRIMARY KEY (caller_scope, request_key)
        ) STRICT;

        CREATE TABLE enrollment_ticket_reveals (
          ticket_id TEXT PRIMARY KEY,
          revealed_at TEXT NOT NULL
        ) STRICT;
      `)
    },
  },
] as const

/** Every statement this adapter may execute. */
export const ENROLLMENT_ADMIN_STATEMENTS = {
  get_ticket_request: `
    SELECT * FROM enrollment_ticket_requests
    WHERE caller_scope = ? AND request_key = ?
  `,
  insert_ticket_request: `
    INSERT INTO enrollment_ticket_requests
      (caller_scope, request_key, request_hash, ticket_id, created_at)
    VALUES (?, ?, ?, ?, ?)
  `,
  get_ticket_reveal: `
    SELECT * FROM enrollment_ticket_reveals WHERE ticket_id = ?
  `,
  insert_ticket_reveal: `
    INSERT INTO enrollment_ticket_reveals (ticket_id, revealed_at) VALUES (?, ?)
  `,
} as const

/** Register (or reuse) this adapter's repository on the shared store. */
export function openEnrollmentAdminRepository(
  store: StoreService,
): RepositoryHandle<typeof ENROLLMENT_ADMIN_STATEMENTS> {
  if (store.hasRepository(ENROLLMENT_ADMIN_REPOSITORY)) {
    return store.repo(ENROLLMENT_ADMIN_REPOSITORY) as RepositoryHandle<
      typeof ENROLLMENT_ADMIN_STATEMENTS
    >
  }
  return store.registerRepository(ENROLLMENT_ADMIN_REPOSITORY, {
    migrations: ENROLLMENT_ADMIN_MIGRATIONS,
    statements: ENROLLMENT_ADMIN_STATEMENTS,
  })
}

/**
 * Public ticket fields returned by the management endpoints. Never includes
 * `secret_hash`, the secret or the rendered command.
 */
export interface EnrollmentTicketPublicDto {
  readonly ticketId: string
  readonly purpose: string
  readonly state: string
  readonly expiresAt: string
  readonly createdAt?: string
  readonly claimId?: string
  readonly consumedAt?: string
  readonly revokedAt?: string
  /** Bound device, present for recovery bindings and consumed join tickets. */
  readonly deviceId?: string
}

/** Response shape of `enrollment-tickets/create` (public metadata only). */
export interface EnrollmentTicketCreatedDto {
  readonly ticketId: string
  readonly expiresAt: string
  /** `issued` on creation; an idempotent replay reports the current state. */
  readonly state: string
  readonly purpose: string
}

/** Result of the one-shot reveal channel. */
export interface EnrollmentCommandReveal {
  readonly ticketId: string
  readonly command: string
}

/** Ticket projection the upstream bootstrap service already exposes. */
export interface EnrollmentTicketRecord {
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

/** A newly created ticket (the token is the sensitive, one-time credential). */
export interface EnrollmentTicketCreated {
  readonly token: string
  readonly ticket: EnrollmentTicketRecord
}

/**
 * Structural port of `BootstrapEnrollmentService` (transport/bootstrap). Kept
 * local so this adapter does not import the bootstrap module directly.
 */
export interface EnrollmentTicketPort {
  readonly controlInstanceId: string
  readonly routeId: string
  createTicket(input?: {
    readonly purpose?: 'join' | 'recovery'
    readonly createdBy?: string
    readonly ttlMs?: number
    readonly recovery?: {
      readonly deviceId: string
      readonly enrollmentId: string
      readonly approvalRevision: number
      readonly installId: string
    }
  }): EnrollmentTicketCreated
  revokeTicket(ticketId: string, actor?: string, now?: number): boolean
  expireTickets(now?: number): number
  listTickets(): EnrollmentTicketRecord[]
  getTicket(ticketId: string): EnrollmentTicketRecord | undefined
  /**
   * Opaque public descriptor. WP05 owns its exact schema; this adapter only
   * passes it back to `buildEnrollmentCommand` unchanged.
   */
  buildPublicDescriptor(): object
  buildEnrollmentCommand(descriptor: object, token: string): string
}

/** Dispatcher-facing port (implemented by {@link EnrollmentAdminService}). */
export interface EnrollmentAdminPort {
  create(payload: unknown): EnrollmentTicketCreatedDto
  list(payload: unknown): { readonly tickets: EnrollmentTicketPublicDto[] }
  get(payload: unknown): EnrollmentTicketPublicDto
  revoke(payload: unknown): {
    readonly ticket: EnrollmentTicketPublicDto
    readonly revoked: boolean
  }
}

/** Stable failure with an HTTP status (the reveal route maps this directly). */
export class EnrollmentAdminError extends Error {
  readonly code: string
  readonly status: number
  readonly details: Record<string, unknown>

  constructor(
    code: string,
    status: number,
    message: string,
    details: Record<string, unknown> = {},
  ) {
    super(message)
    this.name = 'EnrollmentAdminError'
    this.code = code
    this.status = status
    this.details = details
  }
}

const requestKeyField = z.string().min(1).max(256)

export const createTicketInputSchema = z
  .object({
    requestKey: requestKeyField,
    /** Optional display label; only participates in the idempotency hash. */
    name: z.string().trim().min(1).max(120).optional(),
    /** `recovery` requires a device whose registration is bound server-side. */
    purpose: z.enum(['join', 'recovery']).optional(),
    deviceId: deviceIdSchema.optional(),
    /** Original install slot; required for an explicit recovery ticket. */
    installId: installIdSchema.optional(),
  })
  .strict()

const listTicketsInputSchema = z.object({}).strict()

const getTicketInputSchema = z.object({ ticketId: ticketIdSchema }).strict()

const revokeTicketInputSchema = z
  .object({ requestKey: requestKeyField, ticketId: ticketIdSchema })
  .strict()

/** Body of the dedicated reveal route; never part of a generic DTO. */
export const revealTicketInputSchema = z
  .object({ requestKey: requestKeyField, ticketId: ticketIdSchema })
  .strict()

export interface EnrollmentAdminOptions {
  readonly enrollment: EnrollmentTicketPort
  readonly store: Pick<StoreService, 'withTx' | 'audit'>
  readonly repo: RepositoryHandle<typeof ENROLLMENT_ADMIN_STATEMENTS>
  readonly principal: Principal
  readonly now?: () => number
  /** Effective gateway route for this control instance (demo "no-route"). */
  readonly routeReady?: () => boolean
  /** Published initial release usable for first install ("no-initial-release"). */
  readonly releaseReady?: () => boolean
  /** Resolve the device bound to a consumed ticket (from enrollment_claims). */
  readonly claimDevice?: (ticketId: string) => string | undefined
  /**
   * Server-derived recovery binding. The UI supplies only a device id; control
   * reads the approved enrollment revision and original install slot. A value
   * that changes after ticket creation makes redemption fail closed.
   */
  readonly recoveryBinding?: (deviceId: string, installId: string) =>
    | { readonly enrollmentId: string; readonly approvalRevision: number }
    | undefined
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex')
}

function parse<S extends z.ZodTypeAny>(
  schema: S,
  payload: unknown,
  endpoint: string,
): z.output<S> {
  const result = schema.safeParse(payload)
  if (!result.success) {
    throw new EnrollmentAdminError('INVALID_REQUEST', 400, `invalid payload for ${endpoint}`, {
      issues: result.error.issues,
    })
  }
  return result.data
}

function actorFor(principal: Principal): string {
  return principal.kind === 'web_user' ? principal.userId : 'web'
}

function scopeFor(principal: Principal): string {
  return `web_user:${principal.kind === 'web_user' ? principal.userId : 'web'}`
}

const STATUS_BY_CODE: Readonly<Record<string, number>> = {
  TICKET_INVALID: 400,
  TICKET_ALREADY_REVEALED: 409,
  CLAIM_CONFLICT: 409,
  CLAIM_RECOVERY_EXPIRED: 410,
  INSTALL_SLOT_CONFLICT: 409,
  RATE_LIMITED: 429,
  REQUEST_TOO_LARGE: 413,
  INVALID_REQUEST: 400,
  NOT_FOUND: 404,
  METHOD_NOT_ALLOWED: 405,
  ENROLLMENT_UNAVAILABLE: 503,
  PKI_STATE_INVALID: 500,
  INTERNAL: 500,
}

/**
 * Convert an upstream/domain error into this adapter's stable shape. Unknown
 * errors are deliberately collapsed to a generic `INTERNAL` message so no
 * raw detail (which might echo request data) reaches the response.
 */
function asAdminError(error: unknown): EnrollmentAdminError {
  if (error instanceof EnrollmentAdminError) return error
  if (typeof error === 'object' && error !== null) {
    const record = error as Record<string, unknown>
    const code = typeof record.code === 'string' ? record.code : undefined
    if (code !== undefined) {
      const status =
        typeof record.status === 'number'
          ? record.status
          : (STATUS_BY_CODE[code] ?? 500)
      const message =
        typeof record.message === 'string' && record.message.length > 0
          ? record.message
          : code
      const details =
        typeof record.details === 'object' && record.details !== null
          ? (record.details as Record<string, unknown>)
          : {}
      return new EnrollmentAdminError(code, status, message, details)
    }
  }
  return new EnrollmentAdminError('INTERNAL', 500, 'internal enrollment error')
}

/**
 * Management + reveal service. All methods are synchronous; the API request
 * path is single-threaded, so the "check then write" sequences below cannot
 * interleave with another request from this process.
 */
export class EnrollmentAdminService implements EnrollmentAdminPort {
  readonly #enrollment: EnrollmentTicketPort
  readonly #store: Pick<StoreService, 'withTx' | 'audit'>
  readonly #repo: RepositoryHandle<typeof ENROLLMENT_ADMIN_STATEMENTS>
  readonly #principal: Principal
  readonly #now: () => number
  readonly #routeReady: () => boolean
  readonly #releaseReady: () => boolean
  readonly #claimDevice: ((ticketId: string) => string | undefined) | undefined
  readonly #recoveryBinding:
    | ((deviceId: string, installId: string) =>
        | { readonly enrollmentId: string; readonly approvalRevision: number }
        | undefined)
    | undefined
  /**
   * Transient plaintext handoff between create and reveal. Entries are dropped
   * on reveal/revoke/expiry and never persisted or logged.
   */
  readonly #tokens = new Map<string, { readonly token: string; readonly expiresAt: number }>()

  constructor(options: EnrollmentAdminOptions) {
    this.#enrollment = options.enrollment
    this.#store = options.store
    this.#repo = options.repo
    this.#principal = options.principal
    this.#now = options.now ?? Date.now
    this.#routeReady = options.routeReady ?? (() => true)
    this.#releaseReady = options.releaseReady ?? (() => true)
    this.#claimDevice = options.claimDevice
    this.#recoveryBinding = options.recoveryBinding
  }

  // -------------------------------------------------------------------------
  // management endpoints
  // -------------------------------------------------------------------------

  create(payload: unknown): EnrollmentTicketCreatedDto {
    const input = parse(createTicketInputSchema, payload, 'enrollment-tickets/create')
    const scope = scopeFor(this.#principal)
    const purpose = input.purpose ?? 'join'
    const recovery =
      purpose === 'recovery'
        ? this.#recoveryFor(input.deviceId, input.installId)
        : undefined
    const requestHash = sha256(
      JSON.stringify({
        endpoint: 'enrollment-tickets/create',
        name: input.name ?? null,
        purpose,
        deviceId: input.deviceId ?? null,
        recovery: recovery ?? null,
      }),
    )

    // Idempotent replay: return the original ticket metadata, never a new
    // secret and never a second ticket. A different payload under the same key
    // is a conflict.
    const replay = this.#repo.get('get_ticket_request', scope, input.requestKey)
    if (replay !== undefined) {
      if (String(replay.request_hash) !== requestHash) {
        throw new EnrollmentAdminError(
          'OPERATION_CONFLICT',
          409,
          'requestKey was already used with a different payload',
          { requestKey: input.requestKey },
        )
      }
      const ticketId = String(replay.ticket_id)
      const existing = this.#enrollment.getTicket(ticketId)
      if (existing === undefined) {
        throw new EnrollmentAdminError('NOT_FOUND', 404, 'ticket does not exist', { ticketId })
      }
      return this.#createdDto(existing)
    }

    this.#assertAvailable()

    try {
      const created = this.#enrollment.createTicket({
        purpose,
        createdBy: actorFor(this.#principal),
        ...(recovery === undefined ? {} : { recovery }),
      })
      this.#repo.run(
        'insert_ticket_request',
        scope,
        input.requestKey,
        requestHash,
        created.ticket.ticketId,
        this.#isoNow(),
      )
      this.#remember(created.ticket.ticketId, created.token, created.ticket.expiresAt)
      return this.#createdDto(created.ticket)
    } catch (error) {
      throw asAdminError(error)
    }
  }

  list(payload: unknown): { readonly tickets: EnrollmentTicketPublicDto[] } {
    parse(listTicketsInputSchema, payload ?? {}, 'enrollment-tickets/list')
    this.#enrollment.expireTickets(this.#now())
    return { tickets: this.#enrollment.listTickets().map((ticket) => this.#publicDto(ticket)) }
  }

  get(payload: unknown): EnrollmentTicketPublicDto {
    const input = parse(getTicketInputSchema, payload, 'enrollment-tickets/get')
    this.#enrollment.expireTickets(this.#now())
    const ticket = this.#enrollment.getTicket(input.ticketId)
    if (ticket === undefined) {
      throw new EnrollmentAdminError('NOT_FOUND', 404, 'ticket does not exist', {
        ticketId: input.ticketId,
      })
    }
    return this.#publicDto(ticket)
  }

  revoke(payload: unknown): {
    readonly ticket: EnrollmentTicketPublicDto
    readonly revoked: boolean
  } {
    const input = parse(revokeTicketInputSchema, payload, 'enrollment-tickets/revoke')
    this.#enrollment.expireTickets(this.#now())
    const ticket = this.#enrollment.getTicket(input.ticketId)
    if (ticket === undefined) {
      throw new EnrollmentAdminError('NOT_FOUND', 404, 'ticket does not exist', {
        ticketId: input.ticketId,
      })
    }

    if (ticket.state === 'issued') {
      let revoked = false
      try {
        revoked = this.#enrollment.revokeTicket(
          input.ticketId,
          actorFor(this.#principal),
          this.#now(),
        )
      } catch (error) {
        throw asAdminError(error)
      }
      this.#forget(input.ticketId)
      const updated = this.#enrollment.getTicket(input.ticketId) ?? ticket
      return { ticket: this.#publicDto(updated), revoked }
    }

    if (ticket.state === 'revoked') {
      // Terminal states are irreversible; repeating the same revoke is a
      // no-op success rather than an error.
      return { ticket: this.#publicDto(ticket), revoked: false }
    }

    if (ticket.state === 'consumed') {
      throw new EnrollmentAdminError(
        'TICKET_INVALID',
        409,
        'ticket is already consumed; revoke the device enrollment instead of the ticket',
        {
          ticketId: input.ticketId,
          state: 'consumed',
          next: 'devices/reject|devices/revoke',
        },
      )
    }

    throw new EnrollmentAdminError('TICKET_INVALID', 400, 'ticket has expired', {
      ticketId: input.ticketId,
      state: ticket.state,
    })
  }

  // -------------------------------------------------------------------------
  // one-shot reveal
  // -------------------------------------------------------------------------

  reveal(payload: unknown): EnrollmentCommandReveal {
    const input = parse(revealTicketInputSchema, payload, 'enrollment-reveal')
    const now = this.#now()
    this.#enrollment.expireTickets(now)
    const ticket = this.#enrollment.getTicket(input.ticketId)

    // Revoked/expired/consumed tickets never reveal, even if a stale memory
    // entry survived.
    if (
      ticket === undefined ||
      ticket.state !== 'issued' ||
      ticket.controlInstanceId !== this.#enrollment.controlInstanceId
    ) {
      this.#forget(input.ticketId)
      throw new EnrollmentAdminError(
        'TICKET_INVALID',
        400,
        'ticket is invalid, expired, revoked or already used',
        { ticketId: input.ticketId },
      )
    }
    if (this.#repo.get('get_ticket_reveal', input.ticketId) !== undefined) {
      throw new EnrollmentAdminError(
        'TICKET_ALREADY_REVEALED',
        409,
        'enrollment command was already revealed once',
        { ticketId: input.ticketId },
      )
    }

    const held = this.#tokens.get(input.ticketId)
    if (held === undefined || held.expiresAt <= now) {
      this.#forget(input.ticketId)
      throw new EnrollmentAdminError(
        'TICKET_INVALID',
        400,
        'enrollment command is no longer available; revoke the ticket and create a new one',
        { ticketId: input.ticketId },
      )
    }

    try {
      const command = this.#enrollment.buildEnrollmentCommand(
        this.#enrollment.buildPublicDescriptor(),
        held.token,
      )
      // Record the reveal fact and its audit row atomically. The command and
      // the secret are deliberately absent from both.
      this.#store.withTx(() => {
        this.#repo.run('insert_ticket_reveal', input.ticketId, this.#isoNow())
        this.#store.audit(
          actorFor(this.#principal),
          'enrollment.ticket.revealed',
          `ticket:${input.ticketId}`,
          {
            ticketId: input.ticketId,
            instanceId: this.#enrollment.controlInstanceId,
            routeId: this.#enrollment.routeId,
          },
        )
      })
      // The command was rendered and its one-shot record committed: drop the
      // plaintext regardless of what the caller does next.
      this.#forget(input.ticketId)
      return { ticketId: input.ticketId, command }
    } catch (error) {
      // Before a successful commit, keep the transient token so the user can
      // retry a failed reveal instead of losing the command forever.
      throw asAdminError(error)
    }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  /**
   * Derive and validate recovery bindings. Only an approved device with a
   * known original install slot can receive a recovery ticket.
   */
  #recoveryFor(
    deviceId: string | undefined,
    installId: string | undefined,
  ): {
    readonly deviceId: string
    readonly enrollmentId: string
    readonly approvalRevision: number
    readonly installId: string
  } {
    if (deviceId === undefined || installId === undefined) {
      throw new EnrollmentAdminError(
        'INVALID_REQUEST',
        400,
        'recovery tickets require deviceId and the original installId',
      )
    }
    const binding = this.#recoveryBinding?.(deviceId, installId)
    if (binding === undefined) {
      throw new EnrollmentAdminError(
        'ENROLLMENT_UNAVAILABLE',
        503,
        'recovery binding is not available for this device/install slot',
        { deviceId },
      )
    }
    return { deviceId, installId, ...binding }
  }

  #assertAvailable(): void {
    if (!this.#routeReady()) {
      throw new EnrollmentAdminError(
        'ENROLLMENT_UNAVAILABLE',
        503,
        'no usable gateway route is configured; enrollment cannot be generated',
        { reason: 'route' },
      )
    }
    if (!this.#releaseReady()) {
      throw new EnrollmentAdminError(
        'ENROLLMENT_UNAVAILABLE',
        503,
        'no installable initial release is published; enrollment cannot be generated',
        { reason: 'release' },
      )
    }
  }

  #remember(ticketId: string, token: string, expiresAt: string): void {
    const now = this.#now()
    for (const [id, entry] of this.#tokens) {
      if (entry.expiresAt <= now) this.#tokens.delete(id)
    }
    const parsed = Date.parse(expiresAt)
    this.#tokens.set(ticketId, {
      token,
      expiresAt: Number.isFinite(parsed) ? parsed : now,
    })
  }

  #forget(ticketId: string): void {
    this.#tokens.delete(ticketId)
  }

  #createdDto(ticket: EnrollmentTicketRecord): EnrollmentTicketCreatedDto {
    return {
      ticketId: ticket.ticketId,
      expiresAt: ticket.expiresAt,
      state: ticket.state,
      purpose: ticket.purpose,
    }
  }

  #publicDto(ticket: EnrollmentTicketRecord): EnrollmentTicketPublicDto {
    const bound =
      ticket.deviceId ??
      (ticket.state === 'consumed' && this.#claimDevice !== undefined
        ? this.#claimDevice(ticket.ticketId)
        : undefined)
    return {
      ticketId: ticket.ticketId,
      purpose: ticket.purpose,
      state: ticket.state,
      expiresAt: ticket.expiresAt,
      createdAt: ticket.createdAt,
      ...(ticket.claimId === undefined ? {} : { claimId: ticket.claimId }),
      ...(ticket.consumedAt === undefined ? {} : { consumedAt: ticket.consumedAt }),
      ...(ticket.revokedAt === undefined ? {} : { revokedAt: ticket.revokedAt }),
      ...(bound === undefined ? {} : { deviceId: bound }),
    }
  }

  #isoNow(): string {
    return new Date(this.#now()).toISOString()
  }
}

/** Canonicalize one configured/observed origin; malformed values never match. */
function canonicalOrigin(value: string): string | undefined {
  try {
    return new URL(value).origin
  } catch {
    return undefined
  }
}

/** Exact origin membership in the configured trusted-origin allowlist. */
export function isTrustedOrigin(
  origin: string | null | undefined,
  trustedOrigins: readonly string[],
): boolean {
  if (origin === null || origin === undefined || origin.length === 0) return false
  const observed = canonicalOrigin(origin)
  if (observed === undefined) return false
  return trustedOrigins.some((candidate) => canonicalOrigin(candidate) === observed)
}

/**
 * Same-origin / Fetch-Metadata fence for the sensitive route. Connection
 * already authenticates the owner Peer; this is defense in depth against a
 * cross-site POST that somehow reaches the route.
 *
 * A reverse proxy/carrier may rewrite the request URL (DSH rewrites it to
 * `http://dsh.internal`), so a real Origin is accepted when it is either the
 * rewritten same origin or an explicitly configured trusted origin. Private
 * networks are never trusted implicitly.
 */
export function isSameOriginRequest(
  request: Request,
  trustedOrigins: readonly string[] = [],
): boolean {
  const origin = request.headers.get('origin')
  if (origin !== null) {
    let expected: string
    try {
      expected = new URL(request.url).origin
    } catch {
      return false
    }
    if (origin !== expected && !isTrustedOrigin(origin, trustedOrigins)) return false
  }
  const site = request.headers.get('sec-fetch-site')
  if (site !== null && site !== 'same-origin' && site !== 'none') return false
  return true
}

/**
 * Build the exact Fetch handler for `POST /api/starhive/enrollment-reveal`.
 * Success is raw octet-stream; failures stay ordinary JSON.
 */
export function createEnrollmentRevealFetch(
  service: Pick<EnrollmentAdminService, 'reveal'>,
  options: { readonly trustedOrigins?: readonly string[] } = {},
): (request: Request) => Promise<Response> {
  const trustedOrigins = options.trustedOrigins ?? []
  return async (request) => {
    try {
      if (request.method !== 'POST') {
        throw new EnrollmentAdminError('METHOD_NOT_ALLOWED', 405, 'reveal requires POST')
      }
      if (!isSameOriginRequest(request, trustedOrigins)) {
        throw new EnrollmentAdminError('INVALID_REQUEST', 403, 'untrusted request origin')
      }
      let raw: unknown
      try {
        raw = await request.json()
      } catch {
        throw new EnrollmentAdminError('INVALID_REQUEST', 400, 'body is not JSON')
      }
      const result = service.reveal(raw)
      return new Response(result.command, {
        status: 200,
        headers: {
          'content-type': 'application/octet-stream',
          'cache-control': 'no-store',
          'x-content-type-options': 'nosniff',
        },
      })
    } catch (error) {
      const failure = asAdminError(error)
      return Response.json(
        {
          ok: false,
          error: {
            code: failure.code,
            message: failure.message,
            details: failure.details,
          },
        },
        { status: failure.status },
      )
    }
  }
}
