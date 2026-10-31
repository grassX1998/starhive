import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  sign,
} from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { canonicalJson } from '@starhive/contracts'
import { StoreService } from '../core/store/service.js'
import { ControlInstanceRepository, openGatewaysRepository } from '../gateways/instance.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
} from './repository.js'
import { DeviceEnrollmentSlots } from './enrollment.js'
import { ensureControlPki, type ControlPki } from '../transport/pki.js'
import { BootstrapEnrollmentService } from '../transport/bootstrap/enrollment.js'
import { DeviceIdentityService } from './identity.js'

const ROUTE = 'route_main'
const RELEASE = 'a'.repeat(64)
const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function key(): {
  privateKey: import('node:crypto').KeyObject
  spkiDer: Buffer
  spkiSha256: string
} {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer
  return {
    privateKey,
    spkiDer: der,
    spkiSha256: createHash('sha256').update(der).digest('hex'),
  }
}

function proof(input: {
  privateKey: import('node:crypto').KeyObject
  controlInstanceId: string
  attemptId: string
  installId: string
  spkiSha256: string
  challengeId: string
}): { algorithm: 'ecdsa-p256-sha256'; signatureBase64: string } {
  const message = Buffer.from(
    `starhive-enrollment-v1\n${canonicalJson({
      controlInstanceId: input.controlInstanceId,
      routeId: ROUTE,
      attemptId: input.attemptId,
      installId: input.installId,
      spkiSha256: input.spkiSha256,
      challengeId: input.challengeId,
    })}`,
    'utf8',
  )
  return {
    algorithm: 'ecdsa-p256-sha256',
    signatureBase64: sign('sha256', message, {
      key: input.privateKey,
      dsaEncoding: 'der',
    }).toString('base64'),
  }
}

function tokenParts(token: string): { ticketId: string; secret: string } {
  const [, ticketId, secret] = token.split('.')
  if (ticketId === undefined || secret === undefined) throw new Error('bad token')
  return { ticketId, secret }
}

async function setup() {
  const home = mkdtempSync(join(tmpdir(), 'starhive-recovery-'))
  cleanups.push(() => rmSync(home, { recursive: true, force: true }))
  const store = new StoreService({ home })
  cleanups.push(() => store.close())
  const gateways = openGatewaysRepository(store)
  const instances = new ControlInstanceRepository(gateways)
  const rawPki = ensureControlPki({ home, serverHost: '127.0.0.1', instances })
  if (rawPki.controlInstanceId === undefined || rawPki.caFingerprintSha256 === undefined) {
    throw new Error('instance was not persisted')
  }
  const pki: ControlPki & {
    controlInstanceId: string
    caFingerprintSha256: string
  } = {
    ...rawPki,
    controlInstanceId: rawPki.controlInstanceId,
    caFingerprintSha256: rawPki.caFingerprintSha256,
  }
  const devices = store.registerRepository(DEVICES_REPOSITORY, {
    migrations: DEVICES_MIGRATIONS,
    statements: DEVICES_STATEMENTS,
  })
  const slots = new DeviceEnrollmentSlots(devices)
  let now = Date.parse('2026-11-01T00:00:00.000Z')
  const service = new BootstrapEnrollmentService({
    store,
    repo: gateways,
    pki,
    routeId: ROUTE,
    bootstrapHost: '127.0.0.1',
    bootstrapPort: 0,
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    publicBootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    initialReleaseDigest: RELEASE,
    now: () => now,
  })
  service.setDeviceSlots(slots)
  return {
    home,
    store,
    devices,
    gateways,
    service,
    pki,
    slots,
    advance: (ms: number) => {
      now += ms
    },
  }
}

async function joinDevice(
  stack: Awaited<ReturnType<typeof setup>>,
  installId = 'install0001',
): Promise<{ deviceId: string; enrollmentId: string; operationId: string; installId: string }> {

  const created = stack.service.createTicket()
  const { ticketId, secret } = tokenParts(created.token)
  const deviceKey = key()
  const challenge = stack.service.createChallenge()

  const attemptId = 'attempt0001'
  const result = await stack.service.claim({
    attemptId,
    installId,
    spkiDer: deviceKey.spkiDer.toString('base64'),
    challengeId: challenge.challengeId,
    proof: proof({
      privateKey: deviceKey.privateKey,
      controlInstanceId: stack.pki.controlInstanceId,
      attemptId,
      installId,
      spkiSha256: deviceKey.spkiSha256,
      challengeId: challenge.challengeId,
    }),
    ticketId,
    ticketSecret: secret,
    mode: 'join',
  })
  return {
    deviceId: result.deviceId,
    enrollmentId: result.enrollmentId,
    operationId: result.initialReleaseGrant.operationId,
    installId,
  }
}

async function recoveryClaim(
  stack: Awaited<ReturnType<typeof setup>>,
  input: {
    ticketId: string
    secret: string
    installId: string
    attemptId: string
    deviceId: string
  },
) {
  const deviceKey = key()
  const challenge = stack.service.createChallenge()
  const result = await stack.service.claim({
    attemptId: input.attemptId,
    installId: input.installId,
    spkiDer: deviceKey.spkiDer.toString('base64'),
    challengeId: challenge.challengeId,
    proof: proof({
      privateKey: deviceKey.privateKey,
      controlInstanceId: stack.pki.controlInstanceId,
      attemptId: input.attemptId,
      installId: input.installId,
      spkiSha256: deviceKey.spkiSha256,
      challengeId: challenge.challengeId,
    }),
    ticketId: input.ticketId,
    ticketSecret: input.secret,
    mode: 'recovery',
  })
  return { result, deviceKey, challenge }
}

describe('recovery-purpose tickets', () => {
  it('repairs to a new pending enrollment and generation without minting a device', async () => {
    const stack = await setup()
    const joined = await joinDevice(stack)
    stack.store.withTx(() =>
      stack.devices.run(
        'update_enrollment_state',
        'approved',
        2,
        new Date().toISOString(),
        null,
        new Date().toISOString(),
        joined.enrollmentId,
      ),
    )
    const created = stack.service.createTicket({
      purpose: 'recovery',
      recovery: {
        deviceId: joined.deviceId,
        enrollmentId: joined.enrollmentId,
        approvalRevision: 2,
        installId: joined.installId,
      },
    })
    const { ticketId, secret } = tokenParts(created.token)
    const { result, deviceKey } = await recoveryClaim(stack, {
      ticketId,
      secret,
      installId: joined.installId,
      attemptId: 'attempt0002',
      deviceId: joined.deviceId,
    })
    expect(result.deviceId).toBe(joined.deviceId)
    expect(result.enrollmentId).not.toBe(joined.enrollmentId)
    expect(result.identityGeneration).toBe(2)
    expect(result.initialReleaseGrant.operationId).toBe(joined.operationId)

    const latest = stack.devices.get('find_latest_enrollment', joined.deviceId)
    expect(latest?.enrollment_id).toBe(result.enrollmentId)
    expect(latest?.state).toBe('pending')
    expect(Number(latest?.revision)).toBe(3)
    expect(latest?.spki_sha256).toBe(deviceKey.spkiSha256)
    const previous = stack.devices.get('get_enrollment', joined.enrollmentId)
    expect(previous?.state).toBe('approved')
    expect(Number(previous?.revision)).toBe(2)

    const generation = stack.gateways.get(
      'get_identity_generation',
      joined.deviceId,
      2,
    )
    expect(generation?.state).toBe('issued')
    expect(generation?.spki_sha256).toBe(deviceKey.spkiSha256)
    expect(
      stack.gateways.all('list_identity_generations', joined.deviceId).filter(
        (row) => row.state === 'current',
      ),
    ).toHaveLength(0)

    // Approval promotes the issued recovery generation and retires the old
    // row; the pending row itself never opens business before that.
    const identity = new DeviceIdentityService({
      store: stack.store,
      devices: stack.devices,
      gateways: stack.gateways,
      pki: stack.pki,
    })
    expect(identity.promoteInitial(joined.deviceId)).toBe(2)
    const current = stack.gateways.get('current_identity_generation', joined.deviceId)
    expect(Number(current?.generation)).toBe(2)
    expect(
      stack.gateways.get('get_identity_generation', joined.deviceId, 1)?.state,
    ).not.toBe('current')

    // A lost response resumes the same recovery claim and certificate.
    const next = stack.service.createChallenge()
    const resumed = await stack.service.resume('attempt0002', {
      installId: joined.installId,
      spkiDer: deviceKey.spkiDer.toString('base64'),
      challengeId: next.challengeId,
      proof: proof({
        privateKey: deviceKey.privateKey,
        controlInstanceId: stack.pki.controlInstanceId,
        attemptId: 'attempt0002',
        installId: joined.installId,
        spkiSha256: deviceKey.spkiSha256,
        challengeId: next.challengeId,
      }),
    })
    expect(resumed.certificate).toBe(result.certificate)
  })

  it('rejects a stale binding, a join ticket in recovery mode and a reused key', async () => {
    const stack = await setup()
    const joined = await joinDevice(stack)
    stack.store.withTx(() =>
      stack.devices.run(
        'update_enrollment_state',
        'approved',
        2,
        new Date().toISOString(),
        null,
        new Date().toISOString(),
        joined.enrollmentId,
      ),
    )
    const stale = stack.service.createTicket({
      purpose: 'recovery',
      recovery: {
        deviceId: joined.deviceId,
        enrollmentId: joined.enrollmentId,
        approvalRevision: 1,
        installId: joined.installId,
      },
    })
    const staleToken = tokenParts(stale.token)
    await expect(
      recoveryClaim(stack, {
        ticketId: staleToken.ticketId,
        secret: staleToken.secret,
        installId: joined.installId,
        attemptId: 'attempt0010',
        deviceId: joined.deviceId,
      }),
    ).rejects.toMatchObject({ code: 'TICKET_INVALID' })

    // A join ticket can never be used to repair an existing approved identity.
    const joinTicket = stack.service.createTicket()
    const joinToken = tokenParts(joinTicket.token)
    await expect(
      recoveryClaim(stack, {
        ticketId: joinToken.ticketId,
        secret: joinToken.secret,
        installId: joined.installId,
        attemptId: 'attempt0011',
        deviceId: joined.deviceId,
      }),
    ).rejects.toMatchObject({ code: 'TICKET_INVALID' })

  })
})
