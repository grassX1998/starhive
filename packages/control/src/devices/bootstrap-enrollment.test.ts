/**
 * WP04a bootstrap acceptance/negative tests.
 *
 * Real TLS 1.3 over an ephemeral loopback port, real P-256 device keys and
 * proof-of-possession signatures, and the actual gateways/devices migrations.
 * No fake crypto: the certificate chain, SAN, EKU, serial and stored rows are
 * all asserted end to end.
 */
import { createHash, generateKeyPairSync, sign, X509Certificate, type KeyObject } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { canonicalJson, type BootstrapChallenge, type DeviceId } from '@starhive/contracts'
import { WebSocket } from 'ws'
import { StoreService } from '../core/store/service.js'
import { ClockUnsafeError, type ClockGuardPort } from '../core/store/index.js'
import {
  ControlInstanceRepository,
  openGatewaysRepository,
} from '../gateways/instance.js'
import {
  DeviceEnrollmentSlots,
} from './enrollment.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
} from './repository.js'
import { ensureControlPki, spkiSha256, type ControlPki } from '../transport/pki.js'
import { AdmissionGate } from '../transport/index.js'
import {
  BootstrapEnrollmentService,
  type BootstrapClaimBody,
  type BootstrapResumeBody,
} from '../transport/bootstrap/enrollment.js'
import type { BootstrapAssets } from '../transport/bootstrap/assets.js'
import { BootstrapServer } from '../transport/bootstrap/server.js'
import { BootstrapError, type BootstrapLogger } from '../transport/bootstrap/types.js'

const RELEASE = 'a'.repeat(64)
const SCRIPT = 'b'.repeat(64)
const ARTIFACT = 'c'.repeat(64)
const ROUTE = 'route_main'
const INSTANCE = 'ci_' + '1'.repeat(32)

interface LogCapture {
  readonly logger: BootstrapLogger
  readonly messages: string[]
}

function captureLogger(): LogCapture {
  const messages: string[] = []
  const push = (level: string, message: string, meta?: unknown): void => {
    messages.push(`${level} ${message} ${JSON.stringify(meta ?? null)}`)
  }
  return {
    messages,
    logger: {
      info: (message, meta) => push('info', message, meta),
      warn: (message, meta) => push('warn', message, meta),
      error: (message, meta) => push('error', message, meta),
    },
  }
}

interface DeviceKey {
  readonly privateKey: KeyObject
  readonly spkiDer: Buffer
  readonly spkiBase64: string
  readonly spkiSha256: string
}

function makeDeviceKey(): DeviceKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  return {
    privateKey,
    spkiDer,
    spkiBase64: spkiDer.toString('base64'),
    spkiSha256: createHash('sha256').update(spkiDer).digest('hex'),
  }
}

function proof(
  key: KeyObject,
  input: {
    controlInstanceId: string
    routeId: string
    attemptId: string
    installId: string
    spkiSha256: string
    challengeId: string
  },
): { algorithm: 'ecdsa-p256-sha256'; signatureBase64: string } {
  const message = Buffer.from(
    `starhive-enrollment-v1\n${canonicalJson(input)}`,
    'utf8',
  )
  return {
    algorithm: 'ecdsa-p256-sha256',
    signatureBase64: sign('sha256', message, { key, dsaEncoding: 'der' }).toString('base64'),
  }
}

interface Stack {
  readonly home: string
  readonly store: StoreService
  readonly gateways: ReturnType<typeof openGatewaysRepository>
  readonly instanceRepo: ControlInstanceRepository
  readonly pki: ControlPki & { controlInstanceId: string; caFingerprintSha256: string }
  readonly devicesRepo: ReturnType<typeof openDevicesRepository>
  readonly slots: DeviceEnrollmentSlots
  readonly service: BootstrapEnrollmentService
  readonly server: BootstrapServer
  readonly caPem: string
  readonly log: LogCapture
  now: number
}

function openDevicesRepository(store: StoreService) {
  return store.registerRepository(DEVICES_REPOSITORY, {
    migrations: DEVICES_MIGRATIONS,
    statements: DEVICES_STATEMENTS,
  })
}

function serviceFor(
  stack: Pick<Stack, 'store' | 'gateways' | 'pki' | 'slots' | 'log'>,
  now: () => number,
  overrides: {
    issuer?: (input: {
      pki: ControlPki
      deviceId: string
      spkiDer: Buffer
      serial: string
    }) => { certificatePem: string; notAfter: string }
    afterIssueBeforeRespond?: () => void
    installScriptSha256?: string | undefined
    bootstrapArtifactSha256?: string | undefined
    bootstrapArtifactSize?: number | undefined
    initialReleaseDigest?: string | undefined
    clock?: ClockGuardPort | undefined
  } = {},
): BootstrapEnrollmentService {
  const installScriptSha256 = Object.prototype.hasOwnProperty.call(
    overrides,
    'installScriptSha256',
  )
    ? overrides.installScriptSha256
    : SCRIPT
  const bootstrapArtifactSha256 =
    overrides.bootstrapArtifactSha256 ?? ARTIFACT
  const service = new BootstrapEnrollmentService({
    store: stack.store,
    repo: stack.gateways,
    pki: stack.pki,
    routeId: ROUTE,
    bootstrapHost: '127.0.0.1',
    bootstrapPort: 0,
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    publicBootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    initialReleaseDigest: overrides.initialReleaseDigest ?? RELEASE,
    ...(installScriptSha256 === undefined ? {} : { installScriptSha256 }),
    bootstrapArtifactSha256,
    ...(overrides.bootstrapArtifactSize === undefined
      ? {}
      : { bootstrapArtifactSize: overrides.bootstrapArtifactSize }),
    now,
    ...(overrides.clock === undefined ? {} : { clock: overrides.clock }),
    logger: stack.log.logger,
    ...(overrides.issuer === undefined ? {} : { issuer: overrides.issuer }),
    ...(overrides.afterIssueBeforeRespond === undefined
      ? {}
      : { afterIssueBeforeRespond: overrides.afterIssueBeforeRespond }),
  })
  service.setDeviceSlots(stack.slots)
  return service
}

async function createStack(
  overrides: Parameters<typeof serviceFor>[2] = {},
  assets?: BootstrapAssets,
): Promise<Stack> {
  const home = mkdtempSync(join(tmpdir(), 'starhive-bootstrap-'))
  const store = new StoreService({ home })
  const gateways = openGatewaysRepository(store)
  const instanceRepo = new ControlInstanceRepository(gateways)
  const rawPki = ensureControlPki({ home, serverHost: '127.0.0.1', instances: instanceRepo })
  if (rawPki.controlInstanceId === undefined || rawPki.caFingerprintSha256 === undefined) {
    throw new Error('instance was not persisted')
  }
  const pki = {
    ...rawPki,
    controlInstanceId: rawPki.controlInstanceId,
    caFingerprintSha256: rawPki.caFingerprintSha256,
  }
  const devicesRepo = openDevicesRepository(store)
  const slots = new DeviceEnrollmentSlots(devicesRepo)
  const log = captureLogger()
  let now = Date.now()
  const service = serviceFor(
    { store, gateways, pki, slots, log },
    () => now,
    overrides,
  )
  const server = new BootstrapServer({
    pki,
    host: '127.0.0.1',
    port: 0,
    service,
    logger: log.logger,
    ...(assets === undefined ? {} : { assets }),
  })
  await server.start()
  return {
    home,
    store,
    gateways,
    instanceRepo,
    pki,
    devicesRepo,
    slots,
    service,
    server,
    caPem: readFileSync(pki.caCertPath, 'utf8'),
    log,
    get now() {
      return now
    },
    set now(value: number) {
      now = value
    },
  }
}

interface HttpResult {
  readonly status: number
  readonly text: string
  readonly json: any
}

function post(
  stack: Stack,
  path: string,
  body?: unknown,
  rawBody?: string,
  method = 'POST',
): Promise<HttpResult> {
  const payload = rawBody ?? (body === undefined ? undefined : JSON.stringify(body))
  return new Promise<HttpResult>((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port: stack.server.port,
        path,
        method,
        ca: stack.caPem,
        headers:
          payload === undefined
            ? {}
            : {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
      },
      (response) => {
        let text = ''
        response.setEncoding('utf8')
        response.on('data', (chunk: string) => {
          text += chunk
        })
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            text,
            json: text.length === 0 ? undefined : JSON.parse(text),
          })
        })
      },
    )
    request.on('error', reject)
    if (payload !== undefined) request.write(payload)
    request.end()
  })
}

function requestRaw(
  stack: Stack,
  path: string,
  method = 'GET',
  headers: Record<string, string> = {},
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port: stack.server.port,
        path,
        method,
        ca: stack.caPem,
        headers,
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          })
        })
      },
    )
    request.on('error', reject)
    request.end()
  })
}

function challenge(stack: Stack): Promise<BootstrapChallenge> {
  return post(stack, '/bootstrap/v1/challenges').then((response) => {
    expect(response.status).toBe(200)
    return response.json as BootstrapChallenge
  })
}

function claimBody(
  stack: Stack,
  device: DeviceKey,
  token: string,
  challengeRow: BootstrapChallenge,
  attemptId = 'a'.repeat(16),
  installId = 'i'.repeat(16),
): BootstrapClaimBody {
  const [, ticketId, ticketSecret] = token.split('.')
  if (ticketId === undefined || ticketSecret === undefined) {
    throw new Error('bad token fixture')
  }
  return {
    attemptId,
    installId,
    spkiDer: device.spkiBase64,
    challengeId: challengeRow.challengeId,
    proof: proof(device.privateKey, {
      controlInstanceId: stack.service.controlInstanceId,
      routeId: ROUTE,
      attemptId,
      installId,
      spkiSha256: device.spkiSha256,
      challengeId: challengeRow.challengeId,
    }),
    ticketId,
    ticketSecret,
  }
}

function resumeBody(
  stack: Stack,
  device: DeviceKey,
  challengeRow: BootstrapChallenge,
  attemptId = 'a'.repeat(16),
  installId = 'i'.repeat(16),
): BootstrapResumeBody {
  return {
    installId,
    spkiDer: device.spkiBase64,
    challengeId: challengeRow.challengeId,
    proof: proof(device.privateKey, {
      controlInstanceId: stack.service.controlInstanceId,
      routeId: ROUTE,
      attemptId,
      installId,
      spkiSha256: device.spkiSha256,
      challengeId: challengeRow.challengeId,
    }),
  }
}

let stack: Stack

beforeEach(async () => {
  stack = await createStack()
})

afterEach(async () => {
  await stack.server.stop()
  stack.store.close()
  rmSync(stack.home, { recursive: true, force: true })
})

describe('bootstrap claim flow', () => {
  it('redeems once, issues a chained P-256 certificate and persists every slot', async () => {
    const device = makeDeviceKey()
    const created = stack.service.createTicket()
    const challengeRow = await challenge(stack)
    const body = claimBody(stack, device, created.token, challengeRow)
    const response = await post(stack, '/bootstrap/v1/claims', body)
    expect(response.status, response.text).toBe(200)
    const result = response.json

    expect(result.deviceId).toMatch(/^dev_/)
    expect(result.enrollmentId).toMatch(/^enr_/)
    expect(result.identityGeneration).toBe(1)
    expect(result.caBundle).toBe(stack.caPem)
    expect(result.config).toMatchObject({
      schemaVersion: 1,
      controlInstanceId: stack.service.controlInstanceId,
      routeId: ROUTE,
      mtlsUrl: 'wss://127.0.0.1:8791/node',
    })
    expect(result.initialReleaseGrant).toMatchObject({
      scope: 'install',
      deviceId: result.deviceId,
      enrollmentId: result.enrollmentId,
      releaseDigest: RELEASE,
    })

    const certificate = new X509Certificate(result.certificate)
    expect(certificate.subject).toContain(`CN=${result.deviceId}`)
    expect(certificate.subjectAltName).toContain(
      `URI:urn:starhive:device:${result.deviceId}`,
    )
    expect(certificate.keyUsage).toContain('1.3.6.1.5.5.7.3.2')
    expect(spkiSha256(certificate)).toBe(device.spkiSha256)
    const ca = new X509Certificate(stack.caPem)
    expect(certificate.checkIssued(ca)).toBe(true)
    expect(certificate.verify(ca.publicKey)).toBe(true)
    const validityDays =
      (Date.parse(certificate.validTo) - Date.parse(certificate.validFrom)) /
      (24 * 60 * 60 * 1_000)
    expect(validityDays).toBeCloseTo(90, 0)

    const deviceRow = stack.devicesRepo.get('get_device', result.deviceId)
    expect(deviceRow?.name).toBe(result.deviceId)
    const enrollment = stack.devicesRepo.get('get_enrollment', result.enrollmentId)
    expect(enrollment?.state).toBe('pending')
    expect(enrollment?.spki_sha256).toBe(device.spkiSha256)
    expect(enrollment?.serial).toBe(certificate.serialNumber)
    const operation = stack.devicesRepo.get(
      'get_operation',
      result.initialReleaseGrant.operationId,
    )
    expect(operation?.kind).toBe('install')
    expect(operation?.state).toBe('queued')
    expect(operation?.release_digest).toBe(RELEASE)
    expect(operation?.identity_generation).toBe(1)
    expect(
      Date.parse(String(operation?.deadline)) - stack.now,
    ).toBeCloseTo(24 * 60 * 60 * 1_000, -4)

    const generation = stack.gateways.get(
      'get_identity_generation',
      result.deviceId,
      1,
    )
    expect(generation?.state).toBe('issued')
    expect(generation?.serial).toBe(certificate.serialNumber)
    const claim = stack.gateways.get('get_claim', body.attemptId)
    expect(claim?.claim_state).toBe('issued')
    expect(claim?.certificate_pem).toBe(result.certificate)
    expect(stack.gateways.get('get_ticket', created.ticket.ticketId)?.state).toBe(
      'consumed',
    )

    // Resume returns the same persisted claim, not a second certificate.
    const resumeChallenge = await challenge(stack)
    const resumed = await post(
      stack,
      `/bootstrap/v1/claims/${body.attemptId}/resume`,
      resumeBody(stack, device, resumeChallenge),
    )
    expect(resumed.status, resumed.text).toBe(200)
    expect(resumed.json.certificate).toBe(result.certificate)
    expect(resumed.json.deviceId).toBe(result.deviceId)
    expect(resumed.json.enrollmentId).toBe(result.enrollmentId)

    // The consumed bearer token can never be redeemed again.
    const replayChallenge = await challenge(stack)
    const replay = await post(
      stack,
      '/bootstrap/v1/claims',
      claimBody(stack, makeDeviceKey(), created.token, replayChallenge, 'b'.repeat(16), 'j'.repeat(16)),
    )
    expect(replay.status).toBe(400)
    expect(replay.json.error.code).toBe('TICKET_INVALID')

    const audit = stack.store.listAudit({ limit: 500 })
    const actions = audit.map((row) => row.action)
    expect(actions).toContain('enrollment.ticket.consumed')
    expect(actions).toContain('enrollment.claim.issued')
    expect(actions).toContain('enrollment.claim.resumed')
    const secret = created.token.split('.')[2]
    expect(JSON.stringify(audit)).not.toContain(secret)
  })

  it('rejects a second claim on the same ticket (one winner)', async () => {
    const created = stack.service.createTicket()
    const first = makeDeviceKey()
    const second = makeDeviceKey()
    const [firstChallenge, secondChallenge] = await Promise.all([
      challenge(stack),
      challenge(stack),
    ])
    const [a, b] = await Promise.all([
      post(
        stack,
        '/bootstrap/v1/claims',
        claimBody(stack, first, created.token, firstChallenge, 'a'.repeat(16), 'i'.repeat(16)),
      ),
      post(
        stack,
        '/bootstrap/v1/claims',
        claimBody(stack, second, created.token, secondChallenge, 'b'.repeat(16), 'j'.repeat(16)),
      ),
    ])
    const statuses = [a.status, b.status].sort((x, y) => x - y)
    expect(statuses).toEqual([200, 400])
    const loser = a.status === 400 ? a : b
    expect(loser.json.error.code).toBe('TICKET_INVALID')
  })

  it('rejects wrong keys, instances and replayed challenges', async () => {
    const created = stack.service.createTicket()
    const device = makeDeviceKey()
    const other = makeDeviceKey()

    const challengeRow = await challenge(stack)
    const wrongKey = claimBody(stack, device, created.token, challengeRow)
    wrongKey.proof = proof(other.privateKey, {
      controlInstanceId: stack.service.controlInstanceId,
      routeId: ROUTE,
      attemptId: wrongKey.attemptId,
      installId: wrongKey.installId,
      spkiSha256: device.spkiSha256,
      challengeId: challengeRow.challengeId,
    })
    expect((await post(stack, '/bootstrap/v1/claims', wrongKey)).status).toBe(400)

    const wrongInstanceChallenge = await challenge(stack)
    const wrongInstance = claimBody(stack, device, created.token, wrongInstanceChallenge)
    wrongInstance.proof = proof(device.privateKey, {
      controlInstanceId: INSTANCE,
      routeId: ROUTE,
      attemptId: wrongInstance.attemptId,
      installId: wrongInstance.installId,
      spkiSha256: device.spkiSha256,
      challengeId: wrongInstanceChallenge.challengeId,
    })
    expect((await post(stack, '/bootstrap/v1/claims', wrongInstance)).status).toBe(400)

    const spentChallenge = await challenge(stack)
    const good = claimBody(stack, device, created.token, spentChallenge)
    expect((await post(stack, '/bootstrap/v1/claims', good)).status).toBe(200)
    const secondTicket = stack.service.createTicket()
    const replay = claimBody(stack, makeDeviceKey(), secondTicket.token, spentChallenge, 'c'.repeat(16), 'k'.repeat(16))
    expect((await post(stack, '/bootstrap/v1/claims', replay)).status).toBe(400)
  })

  it('refuses a different key or install slot on resume', async () => {
    const created = stack.service.createTicket()
    const device = makeDeviceKey()
    const challengeRow = await challenge(stack)
    const body = claimBody(stack, device, created.token, challengeRow)
    expect((await post(stack, '/bootstrap/v1/claims', body)).status).toBe(200)

    const otherKey = makeDeviceKey()
    const otherChallenge = await challenge(stack)
    const wrongKey = await post(
      stack,
      `/bootstrap/v1/claims/${body.attemptId}/resume`,
      resumeBody(stack, otherKey, otherChallenge),
    )
    expect(wrongKey.status).toBe(409)
    expect(wrongKey.json.error.code).toBe('CLAIM_CONFLICT')

    const slotChallenge = await challenge(stack)
    const wrongSlot = await post(
      stack,
      `/bootstrap/v1/claims/${body.attemptId}/resume`,
      resumeBody(stack, device, slotChallenge, body.attemptId, 'z'.repeat(16)),
    )
    expect(wrongSlot.status).toBe(409)

    const missingChallenge = await challenge(stack)
    const missing = await post(
      stack,
      `/bootstrap/v1/claims/${'q'.repeat(16)}/resume`,
      resumeBody(stack, device, missingChallenge, 'q'.repeat(16), body.installId),
    )
    expect(missing.status).toBe(409)
  })
})

describe('ticket lifecycle', () => {
  it('enforces the 15-minute TTL at the exact boundary', async () => {
    const created = stack.service.createTicket()
    const ttl = Date.parse(created.ticket.expiresAt) - Date.parse(created.ticket.createdAt)
    expect(ttl).toBe(15 * 60 * 1_000)

    stack.now = Date.parse(created.ticket.expiresAt)
    const challengeRow = await challenge(stack)
    const response = await post(
      stack,
      '/bootstrap/v1/claims',
      claimBody(stack, makeDeviceKey(), created.token, challengeRow),
    )
    expect(response.status).toBe(400)
    expect(response.json.error.code).toBe('TICKET_INVALID')
  })

  it('rejects revoked and expired tickets and audits the terminal state', async () => {
    const revoked = stack.service.createTicket()
    expect(stack.service.revokeTicket(revoked.ticket.ticketId)).toBe(true)
    const revokedChallenge = await challenge(stack)
    expect(
      (
        await post(
          stack,
          '/bootstrap/v1/claims',
          claimBody(stack, makeDeviceKey(), revoked.token, revokedChallenge),
        )
      ).status,
    ).toBe(400)

    const expired = stack.service.createTicket()
    stack.now = Date.parse(expired.ticket.expiresAt) + 1
    expect(stack.service.expireTickets()).toBeGreaterThanOrEqual(1)
    const expiredRow = stack.service.getTicket(expired.ticket.ticketId)
    expect(expiredRow?.state).toBe('expired')
    const expiredChallenge = await challenge(stack)
    expect(
      (
        await post(
          stack,
          '/bootstrap/v1/claims',
          claimBody(stack, makeDeviceKey(), expired.token, expiredChallenge),
        )
      ).status,
    ).toBe(400)

    const actions = stack.store.listAudit({ limit: 500 }).map((row) => row.action)
    expect(actions).toContain('enrollment.ticket.revoked')
    expect(actions).toContain('enrollment.ticket.expired')
  })

  it('limits generation to five per minute and 20 unused tickets per instance', () => {
    for (let index = 0; index < 5; index += 1) stack.service.createTicket()
    expect(() => stack.service.createTicket()).toThrow(BootstrapError)
    stack.now += 61_000
    for (let index = 0; index < 5; index += 1) stack.service.createTicket()
    stack.now += 61_000
    for (let index = 0; index < 5; index += 1) stack.service.createTicket()
    stack.now += 61_000
    for (let index = 0; index < 5; index += 1) stack.service.createTicket()
    expect(stack.service.getUnusedTicketCount()).toBe(20)
    stack.now += 61_000
    expect(() => stack.service.createTicket()).toThrow(/unused ticket limit/)
  })

  it('refuses create/claim/resume while the clock guard is paused, but allows revoke', async () => {
    const created = stack.service.createTicket()
    const ticketsBefore = stack.service.listTickets().length
    const pausedGuard: ClockGuardPort = {
      assertSafe: () => {
        throw new ClockUnsafeError('CLOCK_ROLLBACK', 'control clock is unsafe')
      },
      assertStillSafe: () => {
        throw new ClockUnsafeError('CLOCK_ROLLBACK', 'control clock is unsafe')
      },
      settle: () => {},
      now: () => stack.now,
      monotonicMs: () => 0,
    }
    const paused = serviceFor(stack, () => stack.now, { clock: pausedGuard })

    const expectUnsafe = async (fn: () => unknown): Promise<void> => {
      try {
        await fn()
      } catch (error) {
        expect(error).toBeInstanceOf(BootstrapError)
        expect(error).toMatchObject({ code: 'CLOCK_UNSAFE', status: 503 })
        return
      }
      throw new Error('expected CLOCK_UNSAFE')
    }

    await expectUnsafe(() => paused.createTicket())
    expect(stack.service.listTickets()).toHaveLength(ticketsBefore)

    const device = makeDeviceKey()
    const challengeRow = paused.createChallenge()
    await expectUnsafe(() => paused.claim(claimBody(stack, device, created.token, challengeRow)))
    // The ticket was not consumed and no claim was written.
    expect(stack.service.getTicket(created.ticket.ticketId)?.state).toBe('issued')
    expect(stack.service.getTicket(created.ticket.ticketId)?.claimId).toBeUndefined()

    await expectUnsafe(() =>
      paused.resume(
        'b'.repeat(16),
        resumeBody(stack, device, challengeRow, 'b'.repeat(16)),
      ),
    )

    // Reveal (the one-shot command) is also inside the pause scope.
    await expectUnsafe(() =>
      paused.buildEnrollmentCommand(paused.buildPublicDescriptor(), created.token),
    )

    // Revoke is outside the pause scope and still reaches the durable state.
    expect(paused.revokeTicket(created.ticket.ticketId)).toBe(true)
    expect(stack.service.getTicket(created.ticket.ticketId)?.state).toBe('revoked')
  })

  it('aborts issuance when the clock becomes unsafe after ticket consumption', async () => {
    const created = stack.service.createTicket()
    const device = makeDeviceKey()
    const attemptId = 'd'.repeat(16)
    let calls = 0
    const jumpGuard: ClockGuardPort = {
      assertSafe: () => {
        calls += 1
        // Call 1: claim entry. Call 2: the pre-signing check in
        // #completeIssuance, after the ticket/claim transaction committed.
        if (calls >= 2) {
          throw new ClockUnsafeError('CLOCK_ROLLBACK', 'control clock is unsafe')
        }
        return stack.now
      },
      assertStillSafe: () => stack.now,
      settle: () => {},
      now: () => stack.now,
      monotonicMs: () => 0,
    }
    const guarded = serviceFor(stack, () => stack.now, { clock: jumpGuard })
    const challengeRow = guarded.createChallenge()

    await expect(
      guarded.claim(claimBody(stack, device, created.token, challengeRow, attemptId)),
    ).rejects.toMatchObject({ code: 'CLOCK_UNSAFE' })

    // The ticket is consumed and the claim is pending, but nothing was signed.
    const claim = stack.gateways.get('get_claim', attemptId)
    expect(claim?.claim_state).toBe('pending')
    expect(claim?.certificate_pem ?? null).toBeNull()
    const generation = stack.gateways.get(
      'get_identity_generation',
      String(claim?.device_id),
      1,
    )
    expect(generation?.state).toBe('pending')
    expect(stack.service.getTicket(created.ticket.ticketId)?.state).toBe('consumed')
  })
})

describe('crash recovery and admission fail-closed', () => {
  it('resumes the same claim after a crash before signing', async () => {
    await stack.server.stop()
    const crashing = serviceFor(stack, () => stack.now, {
      issuer: () => {
        throw new Error('simulated crash before signing')
      },
    })
    stack = { ...stack, service: crashing }
    const crashingServer = new BootstrapServer({
      pki: stack.pki,
      host: '127.0.0.1',
      port: 0,
      service: crashing,
      logger: stack.log.logger,
    })
    await crashingServer.start()
    stack = { ...stack, server: crashingServer }

    const device = makeDeviceKey()
    const created = stack.service.createTicket()
    const challengeRow = await challenge(stack)
    const body = claimBody(stack, device, created.token, challengeRow)
    const response = await post(stack, '/bootstrap/v1/claims', body)
    expect(response.status).toBe(500)

    const pending = stack.gateways.get('get_claim', body.attemptId)
    expect(pending?.claim_state).toBe('pending')
    const generation = stack.gateways.get(
      'get_identity_generation',
      String(pending?.device_id),
      1,
    )
    expect(generation?.state).toBe('pending')
    const serial = String(generation?.serial)

    // Admission view is pending and has no serial before issuance.
    const admission = stack.slots.readAdmission(String(pending?.device_id))
    expect(admission?.approvalState).toBe('pending')
    expect(admission?.serial).toBeUndefined()

    // The transport admission gate therefore never grants an approved state
    // to a device whose identity generation is still pending.
    const gate = new AdmissionGate({
      provider: {
        getAdmission: (deviceId: string) => {
          const view = stack.slots.readAdmission(deviceId)
          return view === undefined
            ? undefined
            : { ...view, deviceId: deviceId as DeviceId }
        },
      },
      logger: stack.log.logger,
    })
    const gateDecision = gate.lookup(String(pending?.device_id))
    expect(gateDecision?.approvalState).toBe('pending')
    expect(gateDecision?.serial).toBeUndefined()

    const recovered = serviceFor(stack, () => stack.now)
    const resumeChallenge = recovered.createChallenge()
    const resumed = await recovered.resume(
      body.attemptId,
      resumeBody(stack, device, resumeChallenge),
    )
    expect(resumed.deviceId).toBe(String(pending?.device_id))
    expect(resumed.enrollmentId).toBe(String(pending?.enrollment_id))
    expect(new X509Certificate(resumed.certificate).serialNumber).toBe(serial)
    expect(
      stack.gateways.get('get_claim', body.attemptId)?.claim_state,
    ).toBe('issued')
  })

  it('replays the persisted certificate after a crash after issuance', async () => {
    await stack.server.stop()
    const crashing = serviceFor(stack, () => stack.now, {
      afterIssueBeforeRespond: () => {
        throw new Error('simulated response loss')
      },
    })
    const crashingServer = new BootstrapServer({
      pki: stack.pki,
      host: '127.0.0.1',
      port: 0,
      service: crashing,
      logger: stack.log.logger,
    })
    await crashingServer.start()
    stack = { ...stack, service: crashing, server: crashingServer }

    const device = makeDeviceKey()
    const created = stack.service.createTicket()
    const challengeRow = await challenge(stack)
    const body = claimBody(stack, device, created.token, challengeRow)
    expect((await post(stack, '/bootstrap/v1/claims', body)).status).toBe(500)

    const persisted = stack.gateways.get('get_claim', body.attemptId)
    expect(persisted?.claim_state).toBe('issued')
    expect(typeof persisted?.certificate_pem).toBe('string')

    const recovered = serviceFor(stack, () => stack.now)
    const resumeChallenge = recovered.createChallenge()
    const resumed = await recovered.resume(
      body.attemptId,
      resumeBody(stack, device, resumeChallenge),
    )
    expect(resumed.certificate).toBe(persisted?.certificate_pem)
  })

  it('expires a pending claim after the 24h recovery window', async () => {
    await stack.server.stop()
    const crashing = serviceFor(stack, () => stack.now, {
      issuer: () => {
        throw new Error('crash before signing')
      },
    })
    const crashingServer = new BootstrapServer({
      pki: stack.pki,
      host: '127.0.0.1',
      port: 0,
      service: crashing,
      logger: stack.log.logger,
    })
    await crashingServer.start()
    stack = { ...stack, service: crashing, server: crashingServer }

    const device = makeDeviceKey()
    const created = stack.service.createTicket()
    const challengeRow = await challenge(stack)
    const body = claimBody(stack, device, created.token, challengeRow)
    expect((await post(stack, '/bootstrap/v1/claims', body)).status).toBe(500)
    const claim = stack.gateways.get('get_claim', body.attemptId)
    stack.now = Date.parse(String(claim?.expires_at)) + 1

    const recovered = serviceFor(stack, () => stack.now)
    const resumeChallenge = recovered.createChallenge()
    await expect(
      recovered.resume(body.attemptId, resumeBody(stack, device, resumeChallenge)),
    ).rejects.toMatchObject({ code: 'CLAIM_RECOVERY_EXPIRED' })
  })
})

describe('bootstrap listener boundary', () => {
  it('serves without a client certificate but is not a /node channel', async () => {
    expect((await challenge(stack)).challengeId).toMatch(/^[a-z0-9]{8,64}$/)
    const notNode = await post(stack, '/node', {})
    expect(notNode.status).toBe(404)
    const wrongMethod = await post(stack, '/bootstrap/v1/challenges', undefined, undefined, 'GET')
    expect(wrongMethod.status).toBe(405)

    const upgrade = await new Promise<string>((resolve) => {
      const socket = new WebSocket(`wss://127.0.0.1:${stack.server.port}/node`, {
        ca: stack.caPem,
      })
      const timer = setTimeout(() => {
        socket.terminate()
        resolve('timeout')
      }, 2_000)
      socket.once('error', () => {
        clearTimeout(timer)
        resolve('error')
      })
      socket.once('open', () => {
        clearTimeout(timer)
        socket.terminate()
        resolve('open')
      })
    })
    expect(upgrade).not.toBe('open')
  })

  it('rejects path variants, oversized bodies and unknown fields', async () => {
    const variants = [
      '/bootstrap/v1/challenges/',
      '/bootstrap/v1/challenges?x=1',
      '/bootstrap/v1/%63hallenges',
      '/bootstrap/v1/CHALLENGES',
      '//bootstrap/v1/challenges',
    ]
    for (const path of variants) {
      expect((await post(stack, path, {})).status).toBe(404)
    }
    const oversized = await post(
      stack,
      '/bootstrap/v1/claims',
      undefined,
      JSON.stringify({ padding: 'x'.repeat(17 * 1024) }),
    )
    expect(oversized.status).toBe(413)

    const challengeRow = await challenge(stack)
    const created = stack.service.createTicket()
    const device = makeDeviceKey()
    const body = claimBody(stack, device, created.token, challengeRow)
    const unknown = await post(stack, '/bootstrap/v1/claims', { ...body, extra: true })
    expect(unknown.status).toBe(400)
    expect(unknown.json.error.code).toBe('INVALID_REQUEST')
  })

  it('keeps the token canary out of DB/WAL/audit/logs/errors and DTOs', async () => {
    const created = stack.service.createTicket()
    const secret = created.token.split('.')[2] ?? ''
    const challengeRow = await challenge(stack)
    const device = makeDeviceKey()
    const body = claimBody(stack, device, created.token, challengeRow)
    const success = await post(stack, '/bootstrap/v1/claims', body)
    expect(success.status).toBe(200)
    expect(success.text).not.toContain(secret)

    // A failed attempt's error body must not echo the credential either.
    const failed = await post(
      stack,
      '/bootstrap/v1/claims',
      claimBody(stack, device, created.token, challengeRow, 'e'.repeat(16), 'm'.repeat(16)),
    )
    expect(failed.text).not.toContain(secret)

    const needles = [
      secret,
      Buffer.from(secret, 'utf8').toString('base64'),
      Buffer.from(secret, 'hex').toString('base64'),
      encodeURIComponent(secret),
    ].filter((value) => value.length > 0)

    const files = listFiles(stack.home)
    const audit = JSON.stringify(stack.store.listAudit({ limit: 500 }))
    const logs = stack.log.messages.join('\n')
    const tickets = JSON.stringify(stack.service.listTickets())
    for (const needle of needles) {
      expect(audit).not.toContain(needle)
      expect(logs).not.toContain(needle)
      expect(tickets).not.toContain(needle)
      for (const file of files) {
        const body = readFileSync(file)
        expect(body.includes(Buffer.from(needle))).toBe(false)
      }
    }
  })
})

describe('public descriptor and command', () => {
  it('builds the pinned command and keeps the descriptor token-free', () => {
    const descriptor = stack.service.buildPublicDescriptor()
    expect(descriptor).toMatchObject({
      schemaVersion: 1,
      instanceId: stack.service.controlInstanceId,
      routeId: ROUTE,
      bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
      mtlsUrl: 'wss://127.0.0.1:8791/node',
      caPemSha256: createHash('sha256').update(stack.caPem).digest('hex'),
      installScriptSha256: SCRIPT,
      bootstrapArtifactSha256: ARTIFACT,
    })
    expect(descriptor.bootstrapServerSpkiSha256).toBe(
      spkiSha256(new X509Certificate(readFileSync(stack.pki.serverCertPath))),
    )

    const created = stack.service.createTicket()
    const command = stack.service.buildEnrollmentCommand(descriptor, created.token)
    expect(command).toContain('curl --disable')
    expect(command).toContain('--proto "=https"')
    expect(command).toContain('--tlsv1.3')
    expect(command).toContain('--noproxy "*"')
    expect(command).toContain('--cacert "$t/ca.crt"')
    expect(command).toContain('--pinnedpubkey "sha256//')
    expect(command).toContain('sha256sum -c -')
    expect(command).toContain(`--ticket "${created.token}"`)
    expect(command).toContain('--descriptor-base64')

    const encoded = /--descriptor-base64 "([^"]+)"/.exec(command)?.[1]
    expect(encoded).toBeDefined()
    const decoded = Buffer.from(String(encoded), 'base64').toString('utf8')
    expect(JSON.parse(decoded)).toEqual(descriptor)
    expect(decoded).not.toContain(created.token)
  })

  it('serves the install script and artifact as exact pinned blobs', async () => {
    const installScript = Buffer.from('#!/bin/bash\necho trusted\n', 'utf8')
    const artifact = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0xde, 0xad, 0xbe, 0xef])
    const assets: BootstrapAssets = {
      installScript: {
        bytes: installScript,
        size: installScript.length,
        sha256: createHash('sha256').update(installScript).digest('hex'),
      },
      bootstrapArtifact: {
        bytes: artifact,
        size: artifact.length,
        sha256: createHash('sha256').update(artifact).digest('hex'),
      },
    }
    const assetStack = await createStack(
      {
        installScriptSha256: assets.installScript?.sha256,
        bootstrapArtifactSha256: assets.bootstrapArtifact?.sha256,
        bootstrapArtifactSize: assets.bootstrapArtifact?.size,
      },
      assets,
    )
    try {
      const script = await requestRaw(assetStack, '/bootstrap/v1/install.sh')
      expect(script.status).toBe(200)
      expect(script.body.equals(installScript)).toBe(true)
      expect(script.headers['content-length']).toBe(String(installScript.length))
      expect(script.headers['content-type']).toContain('text/x-shellscript')
      const etag = script.headers.etag
      expect(typeof etag).toBe('string')

      const cached = await requestRaw(assetStack, '/bootstrap/v1/install.sh', 'GET', {
        'if-none-match': String(etag),
      })
      expect(cached.status).toBe(304)
      expect(cached.body.length).toBe(0)

      const blob = await requestRaw(assetStack, '/bootstrap/v1/bootstrap.tar.gz')
      expect(blob.status).toBe(200)
      expect(blob.body.equals(artifact)).toBe(true)
      expect(blob.headers['content-length']).toBe(String(artifact.length))

      expect((await requestRaw(assetStack, '/bootstrap/v1/install.sh', 'POST')).status).toBe(405)
      expect((await requestRaw(assetStack, '/bootstrap/v1/../install.sh')).status).toBe(404)
      expect((await requestRaw(assetStack, '/bootstrap/v1/install.sh?x=1')).status).toBe(404)
      expect((await requestRaw(assetStack, '/bootstrap/v1/%2e%2e/install.sh')).status).toBe(404)

      const descriptor = assetStack.service.buildPublicDescriptor()
      expect(descriptor.installScriptSha256).toBe(assets.installScript?.sha256)
      expect(descriptor.bootstrapArtifactSha256).toBe(assets.bootstrapArtifact?.sha256)
      expect(descriptor.bootstrapArtifactSize).toBe(artifact.length)
    } finally {
      await assetStack.server.stop()
      assetStack.store.close()
      rmSync(assetStack.home, { recursive: true, force: true })
    }
  })

  it('refuses to build a command without the install script digest', () => {
    const service = serviceFor(stack, () => stack.now, { installScriptSha256: undefined })
    const descriptor = service.buildPublicDescriptor()
    expect(descriptor.installScriptSha256).toBeUndefined()
    const created = stack.service.createTicket()
    expect(() => service.buildEnrollmentCommand(descriptor, created.token)).toThrow(
      /installScriptSha256/,
    )
  })
})

function listFiles(root: string): string[] {
  const out: string[] = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (entry.isFile()) out.push(path)
    }
  }
  walk(root)
  return out
}
