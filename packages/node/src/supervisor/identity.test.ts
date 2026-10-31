import { execFileSync } from 'node:child_process'
import { generateKeyPairSync } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type {
  IdentityRotationChallenge,
  IdentityRotationIssued,
} from '@starhive/contracts'
import { IdentityRotationExecutor, type IdentityHttpResult } from './identity.js'
import type {
  OperationCommand,
  OperationEvent,
  OperationExecutionContext,
  OperationResult,
} from './operations.js'
import { SupervisorStore, type SupervisorIntent } from './state-store.js'

const cleanups: Array<() => void> = []
afterEach(() => {
  for (const cleanup of cleanups.splice(0).reverse()) cleanup()
})

function keyPair(directory: string): { keyPath: string } {
  const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const keyPath = join(directory, 'device.key')
  writeFileSync(keyPath, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), {
    mode: 0o600,
  })
  return { keyPath }
}

function selfSigned(keyPath: string, certPath: string, commonName: string): void {
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-new',
      '-key',
      keyPath,
      '-subj',
      `/CN=${commonName}`,
      '-days',
      '1',
      '-sha256',
      '-out',
      certPath,
    ],
    { stdio: ['ignore', 'ignore', 'ignore'] },
  )
}

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), 'starhive-identity-'))
  cleanups.push(() => rmSync(dataDir, { recursive: true, force: true }))
  const deviceId = 'dev_rotation_test'
  const enrollmentId = 'enr_rotation_test'
  const controlInstanceId = `ci_${'a'.repeat(32)}`
  writeFileSync(
    join(dataDir, 'identity'),
    JSON.stringify({
      schemaVersion: 1,
      controlInstanceId,
      deviceId,
      enrollmentId,
      identityGeneration: 1,
    }),
    { mode: 0o600 },
  )
  const generation1 = join(dataDir, 'pki', 'generations', '1')
  const old = keyPair(generation1)
  writeFileSync(join(generation1, 'ca.crt'), '-----BEGIN CERTIFICATE-----\nAA\n-----END CERTIFICATE-----\n')
  selfSigned(old.keyPath, join(generation1, 'device.crt'), deviceId)
  mkdirSync(join(dataDir, 'pki'), { recursive: true })
  symlinkSync(join('generations', '1'), join(dataDir, 'pki', 'current'))
  return {
    dataDir,
    deviceId,
    enrollmentId,
    controlInstanceId,
    tls: {
      caPath: join(dataDir, 'pki', 'current', 'ca.crt'),
      certPath: join(dataDir, 'pki', 'current', 'device.crt'),
      keyPath: join(dataDir, 'pki', 'current', 'device.key'),
      controlSpkiSha256: 'c'.repeat(64),
    },
  }
}

const COMMAND: OperationCommand = {
  operationId: `op_${'2'.repeat(32)}`,
  requestHash: 'b'.repeat(64),
  kind: 'rotate-identity',
  expectedCurrentDigest: null,
  targetDigest: null,
  manifestDigest: null,
  expectedStateVersion: 0,
  identityGeneration: 1,
  rotationPolicy: 'new-key',
}

function context(store: SupervisorStore): {
  readonly context: OperationExecutionContext
  readonly events: OperationEvent[]
  readonly results: OperationResult[]
} {
  const intent: SupervisorIntent = {
    operationId: COMMAND.operationId,
    requestHash: COMMAND.requestHash,
    kind: 'rotate-identity',
    expectedCurrentDigest: null,
    targetDigest: null,
    manifestDigest: null,
    expectedStateVersion: 0,
    maintenanceEpoch: '00000000-0000-4000-8000-000000000000',
    approvalRevision: 1,
    identityGeneration: 1,
    state: 'probing',
    phaseSeq: 1,
    journal: { rotationPolicy: 'new-key' },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  const events: OperationEvent[] = []
  const results: OperationResult[] = []
  let seq = intent.phaseSeq
  return {
    events,
    results,
    context: {
      store,
      intent,
      emitEvent: (event) => events.push(event),
      emitResult: (result) => results.push(result),
      commit: (_state, nextSeq) => {
        seq = nextSeq
      },
    },
  }
}

describe('identity rotation executor', () => {
  it('generates a candidate key, rotates, confirms and switches current', async () => {
    const stack = setup()
    const store = new SupervisorStore({ path: join(stack.dataDir, 'state', 'supervisor.db') })
    cleanups.push(() => store.close())
    const calls: string[] = []
    let confirmTlsKeyPath = ''
    const http = async (
      method: 'GET' | 'POST',
      url: string,
      body: unknown,
      tls: { keyPath: string },
    ): Promise<IdentityHttpResult> => {
      calls.push(`${method} ${url}`)
      if (url.includes('/identity/challenge/')) {
        return {
          status: 200,
          body: {
            operationId: COMMAND.operationId,
            deviceId: stack.deviceId as IdentityRotationChallenge['deviceId'],
            generation: 2,
            policy: 'new-key',
            challengeId: 'challenge1',
            nonce: 'A'.repeat(43) + '=',
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          } satisfies IdentityRotationChallenge,
        }
      }
      if (url.includes('/identity/rotate/')) {
        const request = body as { spkiDer: string; serial?: string }
        const candidateKeyPath = join(
          stack.dataDir,
          'pki',
          'generations',
          '2',
          'device.key',
        )
        const certPath = join(
          stack.dataDir,
          'pki',
          'generations',
          '2',
          'device.crt',
        )
        selfSigned(candidateKeyPath, certPath, stack.deviceId)
        const issued: IdentityRotationIssued = {
          operationId: COMMAND.operationId,
          deviceId: stack.deviceId as IdentityRotationIssued['deviceId'],
          enrollmentId: stack.enrollmentId,
          generation: 2,
          serial: 'D'.repeat(32),
          spkiSha256: (() => {
            const { createHash, createPublicKey, createPrivateKey } =
              globalThis.process.getBuiltinModule('node:crypto') as typeof import('node:crypto')
            const der = createPublicKey(
              createPrivateKey(readFileSync(candidateKeyPath, 'utf8')),
            ).export({ type: 'spki', format: 'der' }) as Buffer
            return createHash('sha256').update(der).digest('hex')
          })(),
          certificate: readFileSync(certPath, 'utf8'),
          notAfter: new Date(Date.now() + 90 * 86_400_000).toISOString(),
          overlapUntil: new Date(Date.now() + 86_400_000).toISOString(),
          approvalRevision: 2,
        }
        void request
        return { status: 200, body: issued }
      }
      if (url.endsWith('/identity/confirm')) {
        confirmTlsKeyPath = tls.keyPath
        return {
          status: 200,
          body: { alreadyCurrent: false },
        }
      }
      return { status: 404, body: undefined }
    }

    const activated: number[] = []
    const executor = new IdentityRotationExecutor({
      dataDir: stack.dataDir,
      serverUrl: 'wss://127.0.0.1:9/node',
      tls: stack.tls,
      http,
      onActivated: (generation) => {
        activated.push(generation)
      },
    })
    const harness = context(store)
    await executor.execute(COMMAND, harness.context)

    expect(calls).toEqual([
      `GET https://127.0.0.1:9/identity/challenge/${COMMAND.operationId}`,
      `POST https://127.0.0.1:9/identity/rotate/${COMMAND.operationId}`,
      'POST https://127.0.0.1:9/identity/confirm',
    ])
    expect(confirmTlsKeyPath).toContain(join('generations', '2', 'device.key'))
    expect(readlinkSync(join(stack.dataDir, 'pki', 'current'))).toBe(
      join('generations', '2'),
    )
    expect(readlinkSync(join(stack.dataDir, 'pki', 'device.key'))).toBe(
      join('current', 'device.key'),
    )
    expect(existsSync(join(stack.dataDir, 'pki', 'generations', '2', 'device.crt'))).toBe(true)
    expect(store.getMeta('identityGeneration')).toBe('2')
    // Broker + supervisor reconnect hook runs with the new generation.
    expect(activated).toEqual([2])
    expect(harness.results).toEqual([
      expect.objectContaining({ status: 'succeeded', phase: 'succeeded' }),
    ])
    expect(harness.events.map((event) => event.phase)).toEqual([
      'probing',
      'installing',
      'activating',
      'succeeded',
    ])

    // A resumed already-switched intent emits the result without new HTTP.
    const resumed = context(store)
    const before = calls.length
    await executor.resume(
      { ...resumed.context.intent, journal: { switched: true } },
      resumed.context,
    )
    expect(calls).toHaveLength(before)
    expect(resumed.results[0]).toMatchObject({ status: 'succeeded' })
  })

  it('reports a failed rotation without switching current', async () => {
    const stack = setup()
    const store = new SupervisorStore({ path: join(stack.dataDir, 'state', 'supervisor.db') })
    cleanups.push(() => store.close())
    const http = async (
      method: 'GET' | 'POST',
      url: string,
    ): Promise<IdentityHttpResult> => {
      if (url.includes('/identity/challenge/')) {
        return {
          status: 200,
          body: {
            operationId: COMMAND.operationId,
            deviceId: stack.deviceId as IdentityRotationChallenge['deviceId'],
            generation: 2,
            policy: 'new-key',
            challengeId: 'challenge1',
            nonce: 'A'.repeat(43) + '=',
            issuedAt: new Date().toISOString(),
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        }
      }
      return { status: 403, body: { error: { code: 'IDENTITY_MISMATCH' } } }
    }
    const activated: number[] = []
    const executor = new IdentityRotationExecutor({
      dataDir: stack.dataDir,
      serverUrl: 'wss://127.0.0.1:9/node',
      tls: stack.tls,
      http,
      onActivated: (generation) => {
        activated.push(generation)
      },
    })
    const harness = context(store)
    await executor.execute(COMMAND, harness.context)
    expect(harness.results[0]).toMatchObject({
      status: 'failed',
      errorCode: 'RECOVERY_REQUIRED',
    })
    expect(readlinkSync(join(stack.dataDir, 'pki', 'current'))).toBe(
      join('generations', '1'),
    )
  })
})
