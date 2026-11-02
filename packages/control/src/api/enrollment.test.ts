/**
 * WP04b — enrollment-ticket management API and the one-shot reveal channel.
 *
 * Two layers are covered:
 *   - adapter semantics against a structural fake (idempotency, terminal
 *     states, one-shot reveal, origin fence, canary scans);
 *   - the real `BootstrapEnrollmentService` for the §3 limits (20 unused,
 *     5/min) and for a real rendered command.
 *
 * @module @starhive/control/api/enrollment.test
 */
import { existsSync, readFileSync } from 'node:fs'
import { describe, expect, it, vi } from 'vitest'
import type { Principal } from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import {
  ControlInstanceRepository,
  openGatewaysRepository,
} from '../gateways/instance.js'
import { BootstrapEnrollmentService, ensureControlPki } from '../transport/index.js'
import {
  createEnrollmentRevealFetch,
  EnrollmentAdminError,
  EnrollmentAdminService,
  openEnrollmentAdminRepository,
  type EnrollmentTicketPort,
  type EnrollmentTicketRecord,
} from './enrollment.js'
import { createStarhiveApiHandler, type StarhiveApiDeps } from './handlers.js'

const { tempHome, openStore } = useTempStores()
const PRINCIPAL: Principal = { kind: 'web_user', userId: 'web' }
const INSTANCE = 'ci_' + '1'.repeat(32)
const ROUTE = 'route_main'
const SCRIPT = 'b'.repeat(64)
const ARTIFACT = 'c'.repeat(64)
const BASE_TIME = Date.parse('2026-10-31T00:00:00.000Z')

function iso(at: number): string {
  return new Date(at).toISOString()
}

function expectAdminError(
  fn: () => unknown,
  code: string,
  status?: number,
): EnrollmentAdminError {
  try {
    fn()
  } catch (error) {
    expect(error).toBeInstanceOf(EnrollmentAdminError)
    const adminError = error as EnrollmentAdminError
    expect(adminError.code).toBe(code)
    if (status !== undefined) expect(adminError.status).toBe(status)
    return adminError
  }
  throw new Error(`expected EnrollmentAdminError ${code}`)
}

class FakeEnrollment implements EnrollmentTicketPort {
  readonly controlInstanceId = INSTANCE
  readonly routeId = ROUTE
  readonly tickets = new Map<string, EnrollmentTicketRecord>()
  readonly tokens = new Map<string, string>()
  secret = 'fixtureTicketSecret0123456789abcdefghijklmnopqrstuvwxyzABCD'
  #sequence = 0

  constructor(readonly now: () => number = () => BASE_TIME) {}

  createTicket(input?: {
    readonly purpose?: 'join' | 'recovery'
    readonly createdBy?: string
    readonly ttlMs?: number
  }): { token: string; ticket: EnrollmentTicketRecord } {
    this.#sequence += 1
    const ticketId = `t${String(this.#sequence).padStart(9, '0')}`
    const created = this.now()
    const token = `shj1.${ticketId}.${this.secret}`
    const ticket: EnrollmentTicketRecord = {
      ticketId,
      purpose: input?.purpose ?? 'join',
      state: 'issued',
      controlInstanceId: INSTANCE,
      routeId: ROUTE,
      createdBy: input?.createdBy ?? 'web',
      createdAt: iso(created),
      expiresAt: iso(created + (input?.ttlMs ?? 15 * 60 * 1_000)),
    }
    this.tickets.set(ticketId, ticket)
    this.tokens.set(ticketId, token)
    return { token, ticket }
  }

  revokeTicket(ticketId: string, _actor?: string, now = this.now()): boolean {
    const ticket = this.tickets.get(ticketId)
    if (ticket === undefined || ticket.state !== 'issued') return false
    this.tickets.set(ticketId, { ...ticket, state: 'revoked', revokedAt: iso(now) })
    return true
  }

  expireTickets(now = this.now()): number {
    let count = 0
    for (const [ticketId, ticket] of this.tickets) {
      if (ticket.state === 'issued' && Date.parse(ticket.expiresAt) <= now) {
        this.tickets.set(ticketId, { ...ticket, state: 'expired' })
        count += 1
      }
    }
    return count
  }

  listTickets(): EnrollmentTicketRecord[] {
    return [...this.tickets.values()]
  }

  getTicket(ticketId: string): EnrollmentTicketRecord | undefined {
    return this.tickets.get(ticketId)
  }

  buildPublicDescriptor(): object {
    return {
      installScriptSha256: SCRIPT,
      bootstrapArtifactSha256: ARTIFACT,
    }
  }

  buildEnrollmentCommand(_descriptor: object, token: string): string {
    return `bash --noprofile --norc -c 'install --ticket "${token}"'`
  }

  setState(ticketId: string, state: string): void {
    const ticket = this.tickets.get(ticketId)
    if (ticket === undefined) throw new Error('missing fixture ticket')
    this.tickets.set(ticketId, { ...ticket, state })
  }
}

function makeAdmin(options: {
  now?: () => number
  routeReady?: () => boolean
  releaseReady?: () => boolean
  claimDevice?: (ticketId: string) => string | undefined
} = {}): {
  admin: EnrollmentAdminService
  fake: FakeEnrollment
  store: ReturnType<typeof openStore>
  repo: ReturnType<typeof openEnrollmentAdminRepository>
} {
  const home = tempHome()
  const store = openStore({ home })
  const repo = openEnrollmentAdminRepository(store)
  const fake = new FakeEnrollment(options.now)
  const admin = new EnrollmentAdminService({
    enrollment: fake,
    store,
    repo,
    principal: PRINCIPAL,
    now: options.now ?? (() => BASE_TIME),
    ...(options.routeReady === undefined ? {} : { routeReady: options.routeReady }),
    ...(options.releaseReady === undefined ? {} : { releaseReady: options.releaseReady }),
    ...(options.claimDevice === undefined ? {} : { claimDevice: options.claimDevice }),
  })
  return { admin, fake, store, repo }
}

function dbContains(store: ReturnType<typeof openStore>, needle: string): boolean {
  const haystack = Buffer.from(needle, 'utf8')
  return [store.dbPath, `${store.dbPath}-wal`, `${store.dbPath}-shm`].some(
    (path) => existsSync(path) && readFileSync(path).includes(haystack),
  )
}

describe('enrollment ticket management', () => {
  it('creates only the public metadata and is idempotent per requestKey', () => {
    const { admin, fake } = makeAdmin()
    const first = admin.create({ requestKey: 'create-1' })
    expect(Object.keys(first).sort()).toEqual(
      ['expiresAt', 'purpose', 'state', 'ticketId'].sort(),
    )
    expect(first).toMatchObject({ state: 'issued', purpose: 'join' })
    expect(JSON.stringify(first)).not.toContain(fake.secret)

    const replay = admin.create({ requestKey: 'create-1' })
    expect(replay).toEqual(first)
    expect(fake.tickets.size).toBe(1)

    const conflict = expectAdminError(
      () => admin.create({ requestKey: 'create-1', name: 'different payload' }),
      'OPERATION_CONFLICT',
      409,
    )
    expect(conflict.details).toMatchObject({ requestKey: 'create-1' })
  })

  it('blocks generation without a usable route or installable release', () => {
    const noRoute = makeAdmin({ routeReady: () => false })
    const routeError = expectAdminError(
      () => noRoute.admin.create({ requestKey: 'k' }),
      'ENROLLMENT_UNAVAILABLE',
      503,
    )
    expect(routeError.details).toMatchObject({ reason: 'route' })
    expect(noRoute.fake.tickets.size).toBe(0)

    const noRelease = makeAdmin({ releaseReady: () => false })
    const error = expectAdminError(
      () => noRelease.admin.create({ requestKey: 'k' }),
      'ENROLLMENT_UNAVAILABLE',
      503,
    )
    expect(error.details).toMatchObject({ reason: 'release' })
  })

  it('lists and gets tickets without the secret or secret hash', () => {
    const { admin, fake } = makeAdmin({ claimDevice: () => 'dev_bound' })
    const created = admin.create({ requestKey: 'k' })
    fake.setState(created.ticketId, 'consumed')

    const list = admin.list({})
    expect(list.tickets).toHaveLength(1)
    expect(list.tickets[0]).toMatchObject({
      ticketId: created.ticketId,
      state: 'consumed',
      deviceId: 'dev_bound',
    })
    const get = admin.get({ ticketId: created.ticketId })
    expect(get).toMatchObject({ ticketId: created.ticketId, deviceId: 'dev_bound' })

    for (const value of [list, get]) {
      const text = JSON.stringify(value)
      expect(text).not.toContain(fake.secret)
      expect(text).not.toContain('secretHash')
      expect(text).not.toContain(fake.tokens.get(created.ticketId) ?? '<missing>')
    }
    expectAdminError(() => admin.get({ ticketId: 'missingid' }), 'NOT_FOUND', 404)
  })

  it('revokes an issued ticket irreversibly and rejects consumed tickets', () => {
    const { admin, fake } = makeAdmin()
    const created = admin.create({ requestKey: 'k' })

    const first = admin.revoke({ requestKey: 'r1', ticketId: created.ticketId })
    expect(first.revoked).toBe(true)
    expect(first.ticket.state).toBe('revoked')

    const again = admin.revoke({ requestKey: 'r2', ticketId: created.ticketId })
    expect(again.revoked).toBe(false)
    expect(again.ticket.state).toBe('revoked')

    const consumed = admin.create({ requestKey: 'k2' })
    fake.setState(consumed.ticketId, 'consumed')
    const error = expectAdminError(
      () => admin.revoke({ requestKey: 'r3', ticketId: consumed.ticketId }),
      'TICKET_INVALID',
      409,
    )
    expect(error.message).toContain('revoke the device enrollment')
    expect(error.details).toMatchObject({
      state: 'consumed',
      next: 'devices/reject|devices/revoke',
    })
  })

  it('rejects revoke after expiry and for unknown tickets', () => {
    let now = BASE_TIME
    const { admin, fake } = makeAdmin({ now: () => now })
    const created = admin.create({ requestKey: 'k' })
    now += 16 * 60 * 1_000
    fake.expireTickets(now)
    const error = expectAdminError(
      () => admin.revoke({ requestKey: 'r', ticketId: created.ticketId }),
      'TICKET_INVALID',
      400,
    )
    expect(error.details).toMatchObject({ state: 'expired' })
    expectAdminError(() => admin.revoke({ requestKey: 'r', ticketId: 'missingid' }), 'NOT_FOUND')
  })
})

describe('one-shot reveal', () => {
  it('reveals the command exactly once', () => {
    const { admin, fake } = makeAdmin()
    const created = admin.create({ requestKey: 'k' })
    const reveal = admin.reveal({ requestKey: 'reveal-1', ticketId: created.ticketId })
    expect(reveal.ticketId).toBe(created.ticketId)
    expect(reveal.command).toContain(fake.tokens.get(created.ticketId) ?? '<missing>')

    expectAdminError(
      () => admin.reveal({ requestKey: 'reveal-2', ticketId: created.ticketId }),
      'TICKET_ALREADY_REVEALED',
      409,
    )
  })

  it('never reveals a revoked, expired or consumed ticket', () => {
    let now = BASE_TIME
    const { admin, fake } = makeAdmin({ now: () => now })

    const revoked = admin.create({ requestKey: 'k1' })
    admin.revoke({ requestKey: 'r1', ticketId: revoked.ticketId })
    expectAdminError(
      () => admin.reveal({ requestKey: 'x1', ticketId: revoked.ticketId }),
      'TICKET_INVALID',
    )

    const expiring = admin.create({ requestKey: 'k2' })
    now += 16 * 60 * 1_000
    fake.expireTickets(now)
    expectAdminError(
      () => admin.reveal({ requestKey: 'x2', ticketId: expiring.ticketId }),
      'TICKET_INVALID',
    )

    now = BASE_TIME
    const consumed = admin.create({ requestKey: 'k3' })
    fake.setState(consumed.ticketId, 'consumed')
    expectAdminError(
      () => admin.reveal({ requestKey: 'x3', ticketId: consumed.ticketId }),
      'TICKET_INVALID',
    )
  })

  it('fails closed when the transient plaintext is gone (restart/lost response)', () => {
    const { admin, fake, store, repo } = makeAdmin()
    const created = admin.create({ requestKey: 'k' })
    // A second process has no in-memory token for this ticket.
    const restarted = new EnrollmentAdminService({
      enrollment: fake,
      store,
      repo,
      principal: PRINCIPAL,
      now: () => BASE_TIME,
    })
    const error = expectAdminError(
      () => restarted.reveal({ requestKey: 'r', ticketId: created.ticketId }),
      'TICKET_INVALID',
      400,
    )
    expect(error.message).toContain('no longer available')
    // The user revokes the stale ticket and creates a new one.
    admin.revoke({ requestKey: 'r2', ticketId: created.ticketId })
    const replacement = admin.create({ requestKey: 'k2' })
    expect(admin.reveal({ requestKey: 'r3', ticketId: replacement.ticketId }).command).toContain(
      'shj1.',
    )
  })

  it('serves octet-stream plus no-store and keeps failures as JSON', async () => {
    const { admin, fake } = makeAdmin()
    const created = admin.create({ requestKey: 'k' })
    const fetchReveal = createEnrollmentRevealFetch(admin)
    const url = 'http://localhost/api/starhive/enrollment-reveal'

    const response = await fetchReveal(
      new Request(url, {
        method: 'POST',
        headers: { origin: 'http://localhost' },
        body: JSON.stringify({ requestKey: 'reveal-1', ticketId: created.ticketId }),
      }),
    )
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toBe('application/octet-stream')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(await response.text()).toContain(fake.tokens.get(created.ticketId) ?? '<missing>')

    const replay = await fetchReveal(
      new Request(url, {
        method: 'POST',
        body: JSON.stringify({ requestKey: 'reveal-2', ticketId: created.ticketId }),
      }),
    )
    expect(replay.status).toBe(409)
    expect(replay.headers.get('content-type')).toContain('application/json')
    await expect(replay.json()).resolves.toMatchObject({
      ok: false,
      error: { code: 'TICKET_ALREADY_REVEALED' },
    })
  })

  it('rejects cross-origin and non-POST requests', async () => {
    const { admin } = makeAdmin()
    const fetchReveal = createEnrollmentRevealFetch(admin)
    const url = 'http://localhost/api/starhive/enrollment-reveal'
    const body = JSON.stringify({ requestKey: 'r', ticketId: 'missingid' })

    const crossOrigin = await fetchReveal(
      new Request(url, {
        method: 'POST',
        headers: { origin: 'http://evil.example' },
        body,
      }),
    )
    expect(crossOrigin.status).toBe(403)

    const crossSite = await fetchReveal(
      new Request(url, {
        method: 'POST',
        headers: { 'sec-fetch-site': 'cross-site' },
        body,
      }),
    )
    expect(crossSite.status).toBe(403)

    const wrongMethod = await fetchReveal(
      new Request(url, { method: 'GET', headers: { origin: 'http://localhost' } }),
    )
    expect(wrongMethod.status).toBe(405)
  })

  it('accepts a configured trusted origin through a carrier URL rewrite', async () => {
    const { admin } = makeAdmin()
    const trusted = 'http://10.156.217.13:3081'
    const fetchReveal = createEnrollmentRevealFetch(admin, { trustedOrigins: [trusted] })
    const created = admin.create({ requestKey: 'carrier-ticket' })
    // DSH rewrites the inner URL to dsh.internal; the browser still sends the
    // real Origin, which is what the allowlist must judge.
    const rewrittenUrl = 'http://dsh.internal/api/starhive/enrollment-reveal'
    const body = JSON.stringify({ requestKey: 'carrier-reveal', ticketId: created.ticketId })

    const accepted = await fetchReveal(
      new Request(rewrittenUrl, {
        method: 'POST',
        headers: { origin: trusted, 'sec-fetch-site': 'same-origin' },
        body,
      }),
    )
    expect(accepted.status).toBe(200)
    expect(await accepted.text()).toContain('shj1.')

    const rebuilt = admin.create({ requestKey: 'carrier-ticket-2' })
    const untrusted = await fetchReveal(
      new Request(rewrittenUrl, {
        method: 'POST',
        headers: { origin: 'http://10.156.217.99:3081' },
        body: JSON.stringify({ requestKey: 'carrier-reveal-2', ticketId: rebuilt.ticketId }),
      }),
    )
    expect(untrusted.status).toBe(403)

    const rebuiltCrossSite = admin.create({ requestKey: 'carrier-ticket-3' })
    const crossSite = await fetchReveal(
      new Request(rewrittenUrl, {
        method: 'POST',
        headers: { origin: trusted, 'sec-fetch-site': 'cross-site' },
        body: JSON.stringify({ requestKey: 'carrier-reveal-3', ticketId: rebuiltCrossSite.ticketId }),
      }),
    )
    expect(crossSite.status).toBe(403)
  })

  it('keeps the secret out of the database, audit and generic DTOs', () => {
    const canary = 'CANARYSECRET0123456789abcdefghijklmnopqrstuvwxyzABCD'
    const { admin, fake, store } = makeAdmin()
    fake.secret = canary
    const created = admin.create({ requestKey: 'k' })

    expect(JSON.stringify(created)).not.toContain(canary)
    expect(JSON.stringify(admin.list({}))).not.toContain(canary)
    expect(JSON.stringify(admin.get({ ticketId: created.ticketId }))).not.toContain(canary)
    expect(JSON.stringify(store.listAudit())).not.toContain(canary)
    expect(dbContains(store, canary)).toBe(false)

    // Only the dedicated reveal response is allowed to carry it.
    const revealed = admin.reveal({ requestKey: 'reveal-1', ticketId: created.ticketId })
    expect(revealed.command).toContain(canary)
    expect(JSON.stringify(store.listAudit())).not.toContain(canary)
    expect(dbContains(store, canary)).toBe(false)
    const audit = store.listAudit({ action: 'enrollment.ticket.revealed' })
    expect(audit).toHaveLength(1)
    expect(audit[0]?.detail).toMatchObject({ ticketId: created.ticketId, routeId: ROUTE })
  })
})

describe('dispatcher wiring', () => {
  it('routes all four endpoints and requires the surface to be mounted', async () => {
    const port = {
      create: vi.fn(() => ({ ticketId: 't1', expiresAt: iso(BASE_TIME), state: 'issued', purpose: 'join' })),
      list: vi.fn(() => ({ tickets: [] })),
      get: vi.fn(() => ({ ticketId: 't1', purpose: 'join', state: 'issued', expiresAt: iso(BASE_TIME) })),
      revoke: vi.fn(() => ({
        ticket: { ticketId: 't1', purpose: 'join', state: 'revoked', expiresAt: iso(BASE_TIME) },
        revoked: true,
      })),
    }
    const handler = createStarhiveApiHandler(
      { enrollmentAdmin: port } as unknown as StarhiveApiDeps,
      { principal: PRINCIPAL },
    )
    const signal = new AbortController().signal
    const cases: [string, Record<string, unknown>][] = [
      ['enrollment-tickets/create', { requestKey: 'k' }],
      ['enrollment-tickets/list', {}],
      ['enrollment-tickets/get', { ticketId: 't1' }],
      ['enrollment-tickets/revoke', { requestKey: 'r', ticketId: 't1' }],
    ]
    for (const [endpoint, payload] of cases) {
      const result = await handler(endpoint, payload, signal, undefined)
      expect(result.ok).toBe(true)
    }
    expect(port.create).toHaveBeenCalledWith({ requestKey: 'k' })
    expect(port.list).toHaveBeenCalledWith({})
    expect(port.get).toHaveBeenCalledWith({ ticketId: 't1' })
    expect(port.revoke).toHaveBeenCalledWith({ requestKey: 'r', ticketId: 't1' })

    const unmounted = createStarhiveApiHandler({} as StarhiveApiDeps, { principal: PRINCIPAL })
    await expect(
      unmounted('enrollment-tickets/list', {}, signal, undefined),
    ).resolves.toMatchObject({ ok: false, error: { code: 'not_configured' } })
  })

  it('exposes the server-authoritative enrollment origin trust on gateways/list', async () => {
    const origin = 'http://10.156.217.13:3081'
    const handler = createStarhiveApiHandler(
      { gateways: { list: () => ({ gateways: [] }) } } as unknown as StarhiveApiDeps,
      { principal: PRINCIPAL, trustedOrigins: [origin] },
    )
    const signal = new AbortController().signal

    const trusted = await handler('gateways/list', {}, signal, undefined, { origin })
    expect(trusted).toMatchObject({
      ok: true,
      value: { gateways: [], enrollmentOriginTrusted: true },
    })

    const untrusted = await handler('gateways/list', {}, signal, undefined, {
      origin: 'http://10.156.217.99:3081',
    })
    expect(untrusted).toMatchObject({
      ok: true,
      value: { gateways: [], enrollmentOriginTrusted: false },
    })

    const missing = await handler('gateways/list', {}, signal, undefined)
    expect(missing).toMatchObject({
      ok: true,
      value: { gateways: [], enrollmentOriginTrusted: false },
    })
  })
})

describe('real bootstrap service limits and command', () => {
  function realAdmin(): {
    admin: EnrollmentAdminService
    service: BootstrapEnrollmentService
    advance: (ms: number) => void
  } {
    const home = tempHome()
    const store = openStore({ home })
    const gateways = openGatewaysRepository(store)
    const instanceRepo = new ControlInstanceRepository(gateways)
    const pki = ensureControlPki({
      home,
      serverHost: '127.0.0.1',
      instances: instanceRepo,
    })
    if (pki.controlInstanceId === undefined || pki.caFingerprintSha256 === undefined) {
      throw new Error('control instance was not persisted')
    }
    let now = BASE_TIME
    const service = new BootstrapEnrollmentService({
      store,
      repo: gateways,
      pki: {
        ...pki,
        controlInstanceId: pki.controlInstanceId,
        caFingerprintSha256: pki.caFingerprintSha256,
      },
      routeId: ROUTE,
      bootstrapHost: '127.0.0.1',
      bootstrapPort: 8843,
      mtlsUrl: 'wss://127.0.0.1:8791/node',
      publicBootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
      initialReleaseDigest: 'a'.repeat(64),
      installScriptSha256: SCRIPT,
      bootstrapArtifactSha256: ARTIFACT,
      platform: { arch: 'x64', minimumGlibc: '2.28' },
      now: () => now,
    })
    const admin = new EnrollmentAdminService({
      enrollment: service,
      store,
      repo: openEnrollmentAdminRepository(store),
      principal: PRINCIPAL,
      now: () => now,
      routeReady: () => true,
      releaseReady: () => true,
    })
    return {
      admin,
      service,
      advance: (ms: number) => {
        now += ms
      },
    }
  }

  it('enforces five generations per minute', () => {
    const { admin } = realAdmin()
    for (let index = 0; index < 5; index += 1) {
      admin.create({ requestKey: `minute-${index}` })
    }
    expectAdminError(() => admin.create({ requestKey: 'minute-5' }), 'RATE_LIMITED', 429)
  })

  it('enforces twenty unused tickets per instance', () => {
    const { admin, service, advance } = realAdmin()
    for (let batch = 0; batch < 4; batch += 1) {
      for (let index = 0; index < 5; index += 1) {
        admin.create({ requestKey: `batch-${batch}-${index}` })
      }
      advance(61_000)
    }
    expect(service.getUnusedTicketCount()).toBe(20)
    const error = expectAdminError(
      () => admin.create({ requestKey: 'overflow' }),
      'RATE_LIMITED',
      429,
    )
    expect(error.message).toMatch(/unused ticket limit/)
  })

  it('renders a real command once through the reveal channel', () => {
    const { admin } = realAdmin()
    const created = admin.create({ requestKey: 'reveal-real' })
    const reveal = admin.reveal({ requestKey: 'r1', ticketId: created.ticketId })
    expect(reveal.command).toContain(`--ticket "shj1.${created.ticketId}.`)
    expectAdminError(
      () => admin.reveal({ requestKey: 'r2', ticketId: created.ticketId }),
      'TICKET_ALREADY_REVEALED',
      409,
    )
  })
})
