import { describe, expect, it } from 'vitest'
import {
  IDENTITY_OVERLAP_MS,
  IDENTITY_ROTATION_POP_DOMAIN,
  IDENTITY_ROTATION_POP_DOMAIN_SEPARATOR,
  identityConfirmRequestSchema,
  identityConfirmResultSchema,
  identityGenerationViewSchema,
  identityRotationChallengeSchema,
  identityRotationIssuedSchema,
  identityRotationProofInputSchema,
  identityRotationRequestSchema,
} from './identityV2.js'

const OPERATION = 'op_0123456789abcdef0123456789abcdef'
const DEVICE = 'dev_test_device'
const ENROLLMENT = 'enr_0123456789abcdef0123456789abcdef'
const HASH = 'a'.repeat(64)
const NONCE = 'A'.repeat(43) + '='

const proof = { algorithm: 'ecdsa-p256-sha256', signatureBase64: 'A'.repeat(88) }
const spki = Buffer.alloc(91, 1).toString('base64')

function challenge(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationId: OPERATION,
    deviceId: DEVICE,
    generation: 2,
    policy: 'new-key',
    challengeId: 'challenge1',
    nonce: NONCE,
    issuedAt: '2026-11-01T00:00:00.000Z',
    expiresAt: '2026-11-01T00:01:00.000Z',
    ...overrides,
  }
}

function request(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationId: OPERATION,
    requestHash: HASH,
    generation: 2,
    policy: 'new-key',
    spkiDer: spki,
    spkiSha256: HASH,
    challengeId: 'challenge1',
    proofCurrent: proof,
    proofNext: proof,
    ...overrides,
  }
}

function issued(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    operationId: OPERATION,
    deviceId: DEVICE,
    enrollmentId: ENROLLMENT,
    generation: 2,
    serial: 'A'.repeat(32),
    spkiSha256: HASH,
    certificate: '-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n',
    notAfter: '2027-01-30T00:00:00.000Z',
    overlapUntil: '2026-11-02T00:00:00.000Z',
    approvalRevision: 2,
    ...overrides,
  }
}

describe('identity rotation contracts', () => {
  it('pins the domain separator and the 24h overlap', () => {
    expect(IDENTITY_ROTATION_POP_DOMAIN).toBe('starhive-identity-rotation-v1')
    expect(IDENTITY_ROTATION_POP_DOMAIN_SEPARATOR).toBe(
      'starhive-identity-rotation-v1\n',
    )
    expect(IDENTITY_OVERLAP_MS).toBe(24 * 60 * 60 * 1_000)
  })

  it('accepts a complete challenge and rejects unknown fields', () => {
    expect(identityRotationChallengeSchema.parse(challenge())).toMatchObject({
      generation: 2,
      challengeId: 'challenge1',
    })
    expect(
      identityRotationChallengeSchema.safeParse({ ...challenge(), extra: true }).success,
    ).toBe(false)
  })

  it('accepts the canonical proof tuple and requires a valid generation', () => {
    const input = {
      controlInstanceId: 'ci_0123456789abcdef0123456789abcdef',
      deviceId: DEVICE,
      enrollmentId: ENROLLMENT,
      operationId: OPERATION,
      generation: 2,
      policy: 'new-key',
      nextSpkiSha256: HASH,
      challengeId: 'challenge1',
      nonce: NONCE,
    }
    expect(identityRotationProofInputSchema.parse(input)).toMatchObject({ generation: 2 })
    expect(
      identityRotationProofInputSchema.safeParse({ ...input, generation: 0 }).success,
    ).toBe(false)
  })

  it('accepts a rotation submission with both proofs and rejects a missing one', () => {
    expect(identityRotationRequestSchema.parse(request())).toMatchObject({ generation: 2 })
    expect(
      identityRotationRequestSchema.safeParse({ ...request(), proofNext: undefined }).success,
    ).toBe(false)
    expect(
      identityRotationRequestSchema.safeParse({ ...request(), spkiDer: 'not-base64' }).success,
    ).toBe(false)
  })

  it('accepts an issued certificate result and rejects a short serial', () => {
    expect(identityRotationIssuedSchema.parse(issued())).toMatchObject({ generation: 2 })
    expect(identityRotationIssuedSchema.safeParse({ ...issued(), serial: 'ab' }).success).toBe(
      false,
    )
  })

  it('keeps confirmation idempotent through an explicit alreadyCurrent flag', () => {
    const body = { operationId: OPERATION, generation: 2, spkiSha256: HASH }
    expect(identityConfirmRequestSchema.safeParse(body).success).toBe(true)
    const result = identityConfirmResultSchema.parse({
      deviceId: DEVICE,
      generation: 2,
      approvalRevision: 2,
      spkiSha256: HASH,
      notAfter: '2027-01-30T00:00:00.000Z',
      overlapUntil: '2026-11-02T00:00:00.000Z',
      alreadyCurrent: true,
      confirmedAt: '2026-11-01T00:00:00.000Z',
    })
    expect(result.alreadyCurrent).toBe(true)
  })

  it('projects a generation without any private or certificate body', () => {
    const view = identityGenerationViewSchema.parse({
      deviceId: DEVICE,
      generation: 2,
      enrollmentId: ENROLLMENT,
      serial: 'A'.repeat(32),
      spkiSha256: HASH,
      notAfter: '2027-01-30T00:00:00.000Z',
      state: 'current',
      current: true,
      createdAt: '2026-11-01T00:00:00.000Z',
      updatedAt: '2026-11-01T00:00:00.000Z',
    })
    expect(view.current).toBe(true)
    expect(
      identityGenerationViewSchema.safeParse({ ...view, state: 'revoked' }).success,
    ).toBe(false)
  })
})
