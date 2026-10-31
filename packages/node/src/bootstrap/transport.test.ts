import { createHash, generateKeyPairSync, verify } from 'node:crypto'
import { canonicalJson, ENROLLMENT_POP_DOMAIN } from '@starhive/contracts'
import { describe, expect, it } from 'vitest'
import {
  buildClaimBody,
  parseDescriptor,
  signProof,
  trustDescriptor,
} from './transport.js'

const CA_PEM = '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n'

function descriptor(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schemaVersion: 1,
    instanceId: 'ci_' + 'a'.repeat(32),
    routeId: 'route_main',
    bootstrapUrl: 'https://127.0.0.1:8843/bootstrap/v1',
    mtlsUrl: 'wss://127.0.0.1:8791/node',
    caPemBase64: Buffer.from(CA_PEM).toString('base64'),
    caPemSha256: createHash('sha256').update(CA_PEM).digest('hex'),
    bootstrapServerSpkiSha256: 'b'.repeat(64),
    platform: { arch: 'x64', minimumGlibc: '2.28' },
    issuedAt: Math.floor(Date.now() / 1_000),
    ...overrides,
  }
}

function encode(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64')
}

describe('descriptor trust', () => {
  it('accepts the canonical descriptor and rejects http/unsafe shapes', () => {
    const parsed = parseDescriptor(encode(descriptor()))
    expect(parsed.instanceId).toBe('ci_' + 'a'.repeat(32))
    expect(() => parseDescriptor('not base64!!')).toThrow(/not JSON|not base64|shape is invalid/)
    expect(() => trustDescriptor(parseDescriptor(encode({ ...descriptor(), bootstrapUrl: 'http://x/bootstrap/v1' })))).toThrow()
    expect(() =>
      trustDescriptor(parseDescriptor(encode(descriptor({ bootstrapUrl: 'https://x/other' })))),
    ).toThrow(/path is invalid/)
    expect(() =>
      trustDescriptor(parseDescriptor(encode(descriptor({ issuedAt: 1_000 })))),
    ).toThrow(/clock/)
    expect(() =>
      trustDescriptor(
        parseDescriptor(encode(descriptor({ platform: { arch: 'arm64', minimumGlibc: '2.28' } }))),
      ),
    ).toThrow(/architecture/)
  })
})

describe('proof of possession', () => {
  it('signs the domain-separated canonical message and binds the ticket', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
    const spkiDer = publicKey.export({ type: 'spki', format: 'der' }) as Buffer
    const input = {
      controlInstanceId: 'ci_' + 'a'.repeat(32),
      routeId: 'route_main',
      attemptId: 'a'.repeat(16),
      installId: 'i'.repeat(16),
      spkiSha256: createHash('sha256').update(spkiDer).digest('hex'),
      challengeId: 'c'.repeat(16),
    }
    const signature = signProof(input, privateKey)
    const message = Buffer.from(`${ENROLLMENT_POP_DOMAIN}\n${canonicalJson(input)}`, 'utf8')
    expect(
      verify('sha256', message, { key: publicKey, dsaEncoding: 'der' }, Buffer.from(signature, 'base64')),
    ).toBe(true)

    const ticket = `shj1.${'t'.repeat(16)}.${'s'.repeat(48)}`
    const body = buildClaimBody(
      {
        descriptor: parseDescriptor(encode(descriptor())),
        attemptId: input.attemptId,
        installId: input.installId,
        spkiDer,
        privateKey,
        challengeId: input.challengeId,
      },
      ticket,
    )
    expect(body).toMatchObject({
      attemptId: input.attemptId,
      installId: input.installId,
      ticketId: 't'.repeat(16),
      ticketSecret: 's'.repeat(48),
    })
    expect(() =>
      buildClaimBody(
        {
          descriptor: parseDescriptor(encode(descriptor())),
          attemptId: input.attemptId,
          installId: input.installId,
          spkiDer,
          privateKey,
          challengeId: input.challengeId,
        },
        'not-a-token',
      ),
    ).toThrow(/malformed/)
  })
})
