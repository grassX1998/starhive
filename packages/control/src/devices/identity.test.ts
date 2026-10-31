import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  verify,
  X509Certificate,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  identityRotationProofInputSchema,
  newDeviceId,
  type IdentityRotationRequest,
} from '@starhive/contracts'
import { useTempStores } from '../core/store/test-helpers.js'
import { openGatewaysRepository } from '../gateways/instance.js'
import {
  DEVICES_MIGRATIONS,
  DEVICES_REPOSITORY,
  DEVICES_STATEMENTS,
} from './repository.js'
import {
  DeviceIdentityService,
  identityRotationProofMessage,
} from './identity.js'
import {
  ensureControlPki,
  issueDeviceCertificateForPublicKey,
  spkiDerSha256,
} from '../transport/pki.js'
import { verifyAdmission } from '../transport/control/tls-auth.js'

const { tempHome, openStore } = useTempStores()

const INSTANCE = `ci_${'a'.repeat(32)}`
const NOW = Date.parse('2026-11-01T00:00:00.000Z')
const DEADLINE = '2026-11-02T00:00:00.000Z'

interface Key {
  readonly privatePem: string
  readonly spkiDer: Buffer
  readonly spkiSha256: string
}

function newKey(): Key {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer
  return { privatePem, spkiDer: der, spkiSha256: spkiDerSha256(der) }
}

function proof(privatePem: string, message: string): {
  algorithm: 'ecdsa-p256-sha256'
  signatureBase64: string
} {
  return {
    algorithm: 'ecdsa-p256-sha256',
    signatureBase64: sign('sha256', Buffer.from(message, 'utf8'), {
      key: createPrivateKey(privatePem),
      dsaEncoding: 'der',
    }).toString('base64'),
  }
}

function messageFor(input: {
  deviceId: string
  enrollmentId: string
  operationId: string
  generation: number
  policy: 'keep-key' | 'new-key'
  nextSpkiSha256: string
  challengeId: string
  nonce: string
}): string {
  return identityRotationProofMessage(
    identityRotationProofInputSchema.parse({
      controlInstanceId: INSTANCE,
      deviceId: input.deviceId,
      enrollmentId: input.enrollmentId,
      operationId: input.operationId,
      generation: input.generation,
      policy: input.policy,
      nextSpkiSha256: input.nextSpkiSha256,
      challengeId: input.challengeId,
      nonce: input.nonce,
    }),
  )
}

async function setup(options: { policy?: 'keep-key' | 'new-key' } = {}) {
  const home = tempHome()
  const store = openStore({ home })
  const devices = store.registerRepository(DEVICES_REPOSITORY, {
    migrations: DEVICES_MIGRATIONS,
    statements: DEVICES_STATEMENTS,
  })
  const gateways = openGatewaysRepository(store)
  const basePki = ensureControlPki({ home })
  const pki = {
    ...basePki,
    controlInstanceId: INSTANCE,
    caFingerprintSha256: basePki.caFingerprintSha256 ?? 'f'.repeat(64),
  }
  const policy = options.policy ?? 'new-key'
  const deviceId = newDeviceId()
  const enrollmentId = `enr_${'1'.repeat(32)}`
  const operationId = `op_${'2'.repeat(32)}`
  const key = newKey()
  const oldSerial = 'A'.repeat(32)
  const at = new Date(NOW).toISOString()

  store.withTx(() => {
    devices.run('insert_device', deviceId, deviceId, '{}', at, at)
    devices.run(
      'insert_enrollment',
      enrollmentId,
      deviceId,
      1,
      'approved',
      'bootstrap',
      null,
      null,
      key.spkiSha256,
      oldSerial,
      new Date(NOW + 90 * 24 * 60 * 60 * 1_000).toISOString(),
      null,
      '[]',
      at,
      at,
      at,
    )
    gateways.run(
      'insert_identity_generation',
      deviceId,
      1,
      enrollmentId,
      oldSerial,
      key.spkiSha256,
      new Date(NOW + 90 * 24 * 60 * 60 * 1_000).toISOString(),
      'current',
      at,
      at,
    )
    devices.run(
      'insert_operation',
      operationId,
      deviceId,
      enrollmentId,
      'rotate-identity',
      'req-1',
      'b'.repeat(64),
      'queued',
      'queued',
      null,
      null,
      null,
      null,
      0,
      '[]',
      at,
      at,
    )
    devices.run(
      'update_operation_ota',
      1,
      1,
      null,
      null,
      null,
      null,
      0,
      0,
      'unverified',
      DEADLINE,
      0,
      at,
      operationId,
    )
    devices.run('set_operation_rotation_policy', policy, at, operationId)
  })

  const oldCertificate = new X509Certificate(
    readFileSync(
      issueDeviceCertificateForPublicKey({
        pki,
        deviceId,
        spkiDer: key.spkiDer,
        serial: oldSerial,
        directory: join(home, 'old-cert'),
        name: 'old',
      }).certPath,
      'utf8',
    ),
  )

  const issuerCalls: Array<{ generation: number; state: string; rotation: string }> = []
  const service = new DeviceIdentityService({
    store,
    devices,
    gateways,
    pki,
    now: () => NOW,
    issuer: (input) => {
      const generationRow = gateways.get(
        'get_identity_generation',
        input.deviceId,
        input.generation,
      )
      const rotation = devices.get('get_identity_rotation', operationId)
      issuerCalls.push({
        generation: input.generation,
        state: String(generationRow?.state),
        rotation: String(rotation?.state),
      })
      const issued = issueDeviceCertificateForPublicKey({
        pki,
        deviceId: input.deviceId,
        spkiDer: input.spkiDer,
        serial: input.serial,
        directory: join(home, 'issuer', String(input.generation)),
        name: `g${input.generation}`,
      })
      return {
        certificatePem: readFileSync(issued.certPath, 'utf8'),
        notAfter: issued.identity.notAfter,
      }
    },
  })

  return {
    home,
    store,
    devices,
    gateways,
    pki,
    service,
    policy,
    deviceId,
    enrollmentId,
    operationId,
    key,
    oldSerial,
    oldCertificate,
    issuerCalls,
  }
}

async function rotate(
  stack: Awaited<ReturnType<typeof setup>>,
  nextKey: Key,
): Promise<{ request: IdentityRotationRequest; nonce: string; challengeId: string; issued: ReturnType<DeviceIdentityService['beginRotation']> }> {
  const challenge = stack.service.createChallenge(
    stack.operationId,
    stack.deviceId,
    stack.oldCertificate,
  )
  const message = messageFor({
    deviceId: stack.deviceId,
    enrollmentId: stack.enrollmentId,
    operationId: stack.operationId,
    generation: challenge.generation,
    policy: challenge.policy,
    nextSpkiSha256: nextKey.spkiSha256,
    challengeId: challenge.challengeId,
    nonce: challenge.nonce,
  })
  const request: IdentityRotationRequest = {
    operationId: stack.operationId,
    requestHash: 'b'.repeat(64),
    generation: challenge.generation,
    policy: challenge.policy,
    spkiDer: nextKey.spkiDer.toString('base64'),
    spkiSha256: nextKey.spkiSha256,
    challengeId: challenge.challengeId,
    proofCurrent: proof(stack.key.privatePem, message),
    proofNext: proof(nextKey.privatePem, message),
  }
  const certDer = stack.oldCertificate.publicKey.export({ type: 'spki', format: 'der' }) as Buffer
  expect(spkiDerSha256(certDer)).toBe(stack.key.spkiSha256)
  expect(
    verify(
      'sha256',
      Buffer.from(message, 'utf8'),
      { key: stack.oldCertificate.publicKey, dsaEncoding: 'der' },
      Buffer.from(request.proofCurrent.signatureBase64, 'base64'),
    ),
  ).toBe(true)
  const issued = stack.service.beginRotation({
    deviceId: stack.deviceId,
    certificate: stack.oldCertificate,
    body: request,
  })
  return {
    request,
    nonce: challenge.nonce,
    challengeId: challenge.challengeId,
    issued,
  }
}

describe('device identity rotation', () => {
  it('persists the next generation pin before signing, then promotes on confirm', async () => {
    const stack = await setup()
    const next = newKey()
    const { issued } = await rotate(stack, next)

    // The signer observed a persisted pending generation + key-pending row.
    expect(stack.issuerCalls).toEqual([
      { generation: 2, state: 'pending', rotation: 'key-pending' },
    ])
    const pending = stack.gateways.get('get_identity_generation', stack.deviceId, 2)
    expect(pending?.state).toBe('issued')
    expect(pending?.spki_sha256).toBe(next.spkiSha256)
    expect(issued.spkiSha256).toBe(next.spkiSha256)

    const result = stack.service.confirm({
      deviceId: stack.deviceId,
      certificate: new X509Certificate(issued.certificate),
      body: {
        operationId: stack.operationId,
        generation: 2,
        spkiSha256: next.spkiSha256,
      },
    })
    expect(result.alreadyCurrent).toBe(false)
    expect(result.approvalRevision).toBe(2)

    const rows = stack.gateways.all('list_identity_generations', stack.deviceId)
    // Per-device single-current index holds after promotion.
    expect(rows.filter((row) => row.state === 'current')).toHaveLength(1)
    expect(rows.find((row) => row.state === 'current')?.generation).toBe(2)
    expect(rows.find((row) => row.generation === 1)?.state).toBe('retired')

    const enrollment = stack.devices.get('find_latest_enrollment', stack.deviceId)
    expect(enrollment?.spki_sha256).toBe(next.spkiSha256)
    expect(Number(enrollment?.revision)).toBe(2)

    // A lost response is retried with the same successor key: idempotent.
    const replay = stack.service.confirm({
      deviceId: stack.deviceId,
      certificate: new X509Certificate(issued.certificate),
      body: {
        operationId: stack.operationId,
        generation: 2,
        spkiSha256: next.spkiSha256,
      },
    })
    expect(replay.alreadyCurrent).toBe(true)
    expect(replay.approvalRevision).toBe(2)
  })

  it('rejects a challenge replay, wrong proof and an old generation certificate', async () => {
    const stack = await setup()
    const next = newKey()
    const first = await rotate(stack, next)

    // Challenge is single use: a second submission cannot reuse it.
    expect(() =>
      stack.service.beginRotation({
        deviceId: stack.deviceId,
        certificate: stack.oldCertificate,
        body: first.request,
      }),
    ).toThrow(/challenge/i)

    // The old certificate cannot confirm the successor generation.
    const authorize = stack.service.authorizeConfirm({
      certificate: stack.oldCertificate,
      peer: {
        subject: stack.oldCertificate.subject,
        serial: stack.oldCertificate.serialNumber,
        notBefore: new Date(stack.oldCertificate.validFrom).toISOString(),
        notAfter: new Date(stack.oldCertificate.validTo).toISOString(),
        spkiSha256: stack.key.spkiSha256,
        deviceId: stack.deviceId,
        tlsVersion: 'TLSv1.3',
      },
      decision: {
        deviceId: stack.deviceId,
        enrollmentId: stack.enrollmentId,
        approvalRevision: 1,
        approvalState: 'approved',
        spkiSha256: stack.key.spkiSha256,
        serial: stack.oldSerial,
      },
    })
    // Authorization accepts the still-current old certificate, but the
    // confirm handler must reject it for the successor generation.
    expect(authorize.ok).toBe(true)
    expect(() =>
      stack.service.confirm({
        deviceId: stack.deviceId,
        certificate: stack.oldCertificate,
        body: {
          operationId: first.request.operationId,
          generation: 2,
          spkiSha256: first.request.spkiSha256,
        },
      }),
    ).toThrow(/does not match the certificate/i)

    // A certificate from an unrelated key is refused before the handler.
    const foreign = new X509Certificate(
      readFileSync(
        issueDeviceCertificateForPublicKey({
          pki: stack.pki,
          deviceId: stack.deviceId,
          spkiDer: newKey().spkiDer,
          serial: 'C'.repeat(32),
          directory: join(stack.home, 'foreign'),
          name: 'foreign',
        }).certPath,
        'utf8',
      ),
    )
    const denied = stack.service.authorizeConfirm({
      certificate: foreign,
      peer: {
        subject: foreign.subject,
        serial: foreign.serialNumber,
        notBefore: new Date(foreign.validFrom).toISOString(),
        notAfter: new Date(foreign.validTo).toISOString(),
        spkiSha256: spkiDerSha256(
          foreign.publicKey.export({ type: 'spki', format: 'der' }) as Buffer,
        ),
        deviceId: stack.deviceId,
        tlsVersion: 'TLSv1.3',
      },
      decision: {
        deviceId: stack.deviceId,
        enrollmentId: stack.enrollmentId,
        approvalRevision: 1,
        approvalState: 'approved',
        spkiSha256: stack.key.spkiSha256,
        serial: stack.oldSerial,
      },
    })
    expect(denied.ok).toBe(false)
  })

  it('rejects a non-rotation operation and a mismatched next key', async () => {
    const stack = await setup()
    const foreignOperation = `op_${'3'.repeat(32)}`
    stack.store.withTx(() => {
      const at = new Date(NOW).toISOString()
      stack.devices.run(
        'insert_operation',
        foreignOperation,
        stack.deviceId,
        stack.enrollmentId,
        'upgrade',
        'req-2',
        'd'.repeat(64),
        'queued',
        'queued',
        null,
        null,
        null,
        null,
        0,
        '[]',
        at,
        at,
      )
    })
    expect(() =>
      stack.service.createChallenge(
        foreignOperation,
        stack.deviceId,
        stack.oldCertificate,
      ),
    ).toThrow(/not a key rotation/i)

    const next = newKey()
    const challenge = stack.service.createChallenge(
      stack.operationId,
      stack.deviceId,
      stack.oldCertificate,
    )
    const message = messageFor({
      deviceId: stack.deviceId,
      enrollmentId: stack.enrollmentId,
      operationId: stack.operationId,
      generation: challenge.generation,
      policy: challenge.policy,
      nextSpkiSha256: next.spkiSha256,
      challengeId: challenge.challengeId,
      nonce: challenge.nonce,
    })
    const other = newKey()
    expect(() =>
      stack.service.beginRotation({
        deviceId: stack.deviceId,
        certificate: stack.oldCertificate,
        body: {
          operationId: stack.operationId,
          requestHash: 'b'.repeat(64),
          generation: challenge.generation,
          policy: challenge.policy,
          spkiDer: next.spkiDer.toString('base64'),
          spkiSha256: other.spkiSha256,
          challengeId: challenge.challengeId,
          proofCurrent: proof(stack.key.privatePem, message),
          proofNext: proof(next.privatePem, message),
        },
      }),
    ).toThrow(/spkiSha256/i)
  })

  it('keeps the same SPKI pin and revision for keep-key renewal', async () => {
    const stack = await setup({ policy: 'keep-key' })
    // A keep-key renewal reuses the current key; no new pair is presented.
    const { issued } = await rotate(stack, stack.key)
    const result = stack.service.confirm({
      deviceId: stack.deviceId,
      certificate: new X509Certificate(issued.certificate),
      body: {
        operationId: stack.operationId,
        generation: 2,
        spkiSha256: stack.key.spkiSha256,
      },
    })
    expect(result.approvalRevision).toBe(1)
    const enrollment = stack.devices.get('find_latest_enrollment', stack.deviceId)
    expect(enrollment?.spki_sha256).toBe(stack.key.spkiSha256)
    expect(Number(enrollment?.revision)).toBe(1)
    const current = stack.gateways.get('current_identity_generation', stack.deviceId)
    expect(Number(current?.generation)).toBe(2)
  })

  it('accepts the retired certificate only inside the overlap window', async () => {
    const stack = await setup()
    const next = newKey()
    const { issued } = await rotate(stack, next)
    stack.service.confirm({
      deviceId: stack.deviceId,
      certificate: new X509Certificate(issued.certificate),
      body: {
        operationId: stack.operationId,
        generation: 2,
        spkiSha256: next.spkiSha256,
      },
    })
    const within = stack.service.allowsRetiredIdentity(
      stack.deviceId,
      stack.key.spkiSha256,
      stack.oldSerial,
      NOW + 1_000,
    )
    expect(within).toBeDefined()
    const after = stack.service.allowsRetiredIdentity(
      stack.deviceId,
      stack.key.spkiSha256,
      stack.oldSerial,
      NOW + 24 * 60 * 60 * 1_000 + 1,
    )
    expect(after).toBeUndefined()

    // Transport admission mirrors the same window for an old pinned identity.
    const decision = {
      deviceId: stack.deviceId,
      enrollmentId: stack.enrollmentId,
      approvalRevision: 2,
      approvalState: 'approved' as const,
      spkiSha256: next.spkiSha256,
      serial: issued.serial,
      alternateSpki: [
        {
          spkiSha256: stack.key.spkiSha256,
          serial: stack.oldSerial,
          validUntil: within?.validUntil ?? '',
        },
      ],
    }
    const peer = {
      subject: stack.oldCertificate.subject,
      serial: stack.oldCertificate.serialNumber,
      notBefore: new Date(stack.oldCertificate.validFrom).toISOString(),
      notAfter: new Date(stack.oldCertificate.validTo).toISOString(),
      spkiSha256: stack.key.spkiSha256,
      deviceId: stack.deviceId,
      tlsVersion: 'TLSv1.3',
    }
    expect(verifyAdmission(decision, stack.oldCertificate, peer, NOW + 1_000).ok).toBe(true)
    expect(
      verifyAdmission(
        decision,
        stack.oldCertificate,
        peer,
        NOW + 24 * 60 * 60 * 1_000 + 1,
      ).ok,
    ).toBe(false)
  })
})
