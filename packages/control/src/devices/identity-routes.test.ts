import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  X509Certificate,
} from 'node:crypto'
import { readFileSync } from 'node:fs'
import { request as httpsRequest } from 'node:https'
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
import { DeviceIdentityService, identityRotationProofMessage } from './identity.js'
import {
  ensureControlPki,
  issueDeviceCertificateForPublicKey,
  spkiDerSha256,
} from '../transport/pki.js'
import { ControlTransportServer } from '../transport/control/server.js'

const { tempHome, openStore } = useTempStores()
const INSTANCE = `ci_${'a'.repeat(32)}`
const NOW = Date.parse('2026-11-01T00:00:00.000Z')
const DEADLINE = '2026-11-02T00:00:00.000Z'

type Key = { privatePem: string; spkiDer: Buffer; spkiSha256: string }

function newKey(): Key {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  const privatePem = privateKey.export({ type: 'pkcs8', format: 'pem' }) as string
  const der = createPublicKey(privateKey).export({ type: 'spki', format: 'der' }) as Buffer
  return { privatePem, spkiDer: der, spkiSha256: spkiDerSha256(der) }
}

function signProof(privatePem: string, message: string) {
  return {
    algorithm: 'ecdsa-p256-sha256' as const,
    signatureBase64: sign('sha256', Buffer.from(message, 'utf8'), {
      key: createPrivateKey(privatePem),
      dsaEncoding: 'der',
    }).toString('base64'),
  }
}

function httpsCall(input: {
  port: number
  method: 'GET' | 'POST'
  path: string
  body?: unknown
  keyPem: string
  certPem: string
  caPem: string
}): Promise<{ status: number; json: unknown }> {
  const payload = input.body === undefined ? undefined : JSON.stringify(input.body)
  return new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port: input.port,
        path: input.path,
        method: input.method,
        ca: input.caPem,
        cert: input.certPem,
        key: input.keyPem,
        rejectUnauthorized: true,
        ...(payload === undefined
          ? {}
          : {
              headers: {
                'content-type': 'application/json',
                'content-length': Buffer.byteLength(payload),
              },
            }),
      },
      (response) => {
        const chunks: Buffer[] = []
        response.on('data', (chunk: Buffer) => chunks.push(chunk))
        response.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: response.statusCode ?? 0,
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

async function setup() {
  const home = tempHome()
  const store = openStore({ home })
  const devices = store.registerRepository(DEVICES_REPOSITORY, {
    migrations: DEVICES_MIGRATIONS,
    statements: DEVICES_STATEMENTS,
  })
  const gateways = openGatewaysRepository(store)
  const basePki = ensureControlPki({ home, serverHost: '127.0.0.1' })
  const pki = {
    ...basePki,
    controlInstanceId: INSTANCE,
    caFingerprintSha256: basePki.caFingerprintSha256 ?? 'f'.repeat(64),
  }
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
    devices.run('set_operation_rotation_policy', 'new-key', at, operationId)
  })
  const old = issueDeviceCertificateForPublicKey({
    pki,
    deviceId,
    spkiDer: key.spkiDer,
    serial: oldSerial,
    directory: join(home, 'old'),
    name: 'old',
  })
  const identity = new DeviceIdentityService({
    store,
    devices,
    gateways,
    pki,
    now: () => NOW,
  })
  const server = new ControlTransportServer({
    store,
    pki,
    host: '127.0.0.1',
    port: 0,
    path: '/node',
    admission: {
      getAdmission: (id) =>
        id === deviceId
          ? {
              deviceId,
              enrollmentId,
              approvalRevision: 1,
              approvalState: 'approved',
              spkiSha256: key.spkiSha256,
              serial: oldSerial,
            }
          : undefined,
    },
    drainIntervalMs: 0,
    httpRoutes: identity.routes(),
    logger: { info: () => {}, warn: () => {}, error: () => {} },
  })
  await server.start()
  return {
    home,
    server,
    pki,
    caPem: readFileSync(pki.caCertPath, 'utf8'),
    old,
    oldKey: key,
    deviceId,
    enrollmentId,
    operationId,
  }
}

describe('/identity/confirm route semantics', () => {
  it('requires the successor certificate and promotes exactly once', async () => {
    const stack = await setup()
    try {
      const port = stack.server.port
      if (port === undefined) throw new Error('server did not listen')
      const oldCertPem = readFileSync(stack.old.certPath, 'utf8')

      const challenge = await httpsCall({
        port,
        method: 'GET',
        path: `/identity/challenge/${stack.operationId}`,
        keyPem: stack.oldKey.privatePem,
        certPem: oldCertPem,
        caPem: stack.caPem,
      })
      expect(challenge.status).toBe(200)
      const challengeBody = challenge.json as Record<string, unknown>
      const next = newKey()
      const message = identityRotationProofMessage(
        identityRotationProofInputSchema.parse({
          controlInstanceId: INSTANCE,
          deviceId: stack.deviceId,
          enrollmentId: stack.enrollmentId,
          operationId: stack.operationId,
          generation: 2,
          policy: 'new-key',
          nextSpkiSha256: next.spkiSha256,
          challengeId: String(challengeBody.challengeId),
          nonce: String(challengeBody.nonce),
        }),
      )
      const request: IdentityRotationRequest = {
        operationId: stack.operationId,
        requestHash: 'b'.repeat(64),
        generation: 2,
        policy: 'new-key',
        spkiDer: next.spkiDer.toString('base64'),
        spkiSha256: next.spkiSha256,
        challengeId: String(challengeBody.challengeId),
        proofCurrent: signProof(stack.oldKey.privatePem, message),
        proofNext: signProof(next.privatePem, message),
      }
      const rotated = await httpsCall({
        port,
        method: 'POST',
        path: `/identity/rotate/${stack.operationId}`,
        body: request,
        keyPem: stack.oldKey.privatePem,
        certPem: oldCertPem,
        caPem: stack.caPem,
      })
      expect(rotated.status).toBe(200)
      const issued = rotated.json as { certificate: string; serial: string }

      const confirm = await httpsCall({
        port,
        method: 'POST',
        path: '/identity/confirm',
        body: {
          operationId: stack.operationId,
          generation: 2,
          spkiSha256: next.spkiSha256,
        },
        keyPem: next.privatePem,
        certPem: issued.certificate,
        caPem: stack.caPem,
      })
      expect(confirm.status).toBe(200)
      expect((confirm.json as { alreadyCurrent: boolean }).alreadyCurrent).toBe(false)

      // A lost response is a safe retry with the same certificate.
      const replay = await httpsCall({
        port,
        method: 'POST',
        path: '/identity/confirm',
        body: {
          operationId: stack.operationId,
          generation: 2,
          spkiSha256: next.spkiSha256,
        },
        keyPem: next.privatePem,
        certPem: issued.certificate,
        caPem: stack.caPem,
      })
      expect(replay.status).toBe(200)
      expect((replay.json as { alreadyCurrent: boolean }).alreadyCurrent).toBe(true)

      // The old current certificate is not a successor certificate.
      const oldConfirm = await httpsCall({
        port,
        method: 'POST',
        path: '/identity/confirm',
        body: {
          operationId: stack.operationId,
          generation: 2,
          spkiSha256: next.spkiSha256,
        },
        keyPem: stack.oldKey.privatePem,
        certPem: oldCertPem,
        caPem: stack.caPem,
      })
      expect(oldConfirm.status).toBe(403)

      // Query strings, trailing segments and wrong methods never reach the ACL.
      for (const call of [
        { method: 'GET' as const, path: '/identity/confirm' },
        { method: 'POST' as const, path: '/identity/confirm?x=1' },
        { method: 'POST' as const, path: '/identity/confirm/extra' },
      ]) {
        const response = await httpsCall({
          port,
          method: call.method,
          path: call.path,
          keyPem: stack.oldKey.privatePem,
          certPem: oldCertPem,
          caPem: stack.caPem,
        })
        expect([403, 404, 405]).toContain(response.status)
      }
    } finally {
      await stack.server.stop()
    }
  })
})
