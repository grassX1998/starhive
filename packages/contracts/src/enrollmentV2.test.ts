import { describe, expect, it } from 'vitest'
import { newDeviceId } from './ids.js'
import {
  BOOTSTRAP_DESCRIPTOR_SCHEMA_VERSION,
  P256_SPKI_DER_BASE64_LENGTH,
  base64DecodedByteLength,
  bootstrapPublicDescriptorSchema,
  enrollmentClaimDtoSchema,
  enrollmentClaimRequestSchema,
  enrollmentTicketDtoSchema,
  isBase64,
  isEnrollmentTokenFormat,
  isTicketSecretFormat,
  parseEnrollmentToken,
} from './enrollmentV2.js'

const INSTANCE = `ci_${'a'.repeat(32)}`
const DIGEST = 'a'.repeat(64)
const TICKET_ID = 'abcd1234'
const SECRET = 'A'.repeat(43)
const TOKEN = `shj1.${TICKET_ID}.${SECRET}`
// 91 zero bytes: 30 full groups + one trailing byte.
const SPKI_DER = `${'A'.repeat(122)}==`
// 32 zero bytes: 10 full groups + two trailing bytes.
const NONCE = `${'A'.repeat(43)}=`
const SIGNATURE = 'A'.repeat(88)

function ticket(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    ticketId: TICKET_ID,
    purpose: 'join',
    state: 'issued',
    controlInstanceId: INSTANCE,
    routeId: 'route_main',
    createdBy: 'web_user',
    createdAt: '2026-10-31T00:00:00.000Z',
    expiresAt: '2026-10-31T00:15:00.000Z',
    ...overrides,
  }
}

function claimRequest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    attemptId: 'attempt12345',
    installId: 'install12345',
    spkiDer: SPKI_DER,
    challengeId: 'challenge123',
    proof: { algorithm: 'ecdsa-p256-sha256', signatureBase64: SIGNATURE },
    ...overrides,
  }
}

describe('ticket token format', () => {
  it('parses the public selector and secret without echoing failures', () => {
    expect(parseEnrollmentToken(TOKEN)).toEqual({
      ok: true,
      token: { ticketId: TICKET_ID, secret: SECRET },
    })
    expect(isEnrollmentTokenFormat(TOKEN)).toBe(true)
    expect(isTicketSecretFormat(SECRET)).toBe(true)
  })

  it('rejects wrong prefix, bad selector/secret and extra segments', () => {
    const invalid = [
      `shj2.${TICKET_ID}.${SECRET}`,
      `shj1.${TICKET_ID.toUpperCase()}.${SECRET}`,
      `shj1.short.${SECRET}`,
      `shj1.${TICKET_ID}.${'A'.repeat(42)}`,
      `shj1.${TICKET_ID}.${'A'.repeat(65)}`,
      `shj1.${TICKET_ID}.${SECRET}.extra`,
      `${TICKET_ID}.${SECRET}`,
      '',
      42,
    ]
    for (const value of invalid) {
      expect(parseEnrollmentToken(value)).toEqual({ ok: false, code: 'TICKET_INVALID' })
      expect(isEnrollmentTokenFormat(value)).toBe(false)
    }
    expect(isTicketSecretFormat('a'.repeat(20))).toBe(false)
  })

  it('never exposes a secret or secret hash in the ticket DTO', () => {
    expect(enrollmentTicketDtoSchema.safeParse(ticket()).success).toBe(true)
    expect(enrollmentTicketDtoSchema.safeParse(ticket({ secret: SECRET })).success).toBe(
      false,
    )
    expect(
      enrollmentTicketDtoSchema.safeParse(ticket({ secretHash: DIGEST })).success,
    ).toBe(false)
  })

  it('binds recovery tickets to the original registration', () => {
    const recovery = {
      ...ticket({ purpose: 'recovery' }),
      recoveryDeviceId: newDeviceId(),
      recoveryEnrollmentId: 'enr_original',
      recoveryApprovalRevision: 2,
      recoveryInstallId: 'install12345',
    }
    expect(enrollmentTicketDtoSchema.safeParse(recovery).success).toBe(true)
    const { recoveryDeviceId: _device, ...missingDevice } = recovery
    expect(enrollmentTicketDtoSchema.safeParse(missingDevice).success).toBe(false)
    expect(
      enrollmentTicketDtoSchema.safeParse({
        ...ticket(),
        recoveryDeviceId: newDeviceId(),
        recoveryEnrollmentId: 'enr_original',
        recoveryApprovalRevision: 2,
        recoveryInstallId: 'install12345',
      }).success,
    ).toBe(false)
  })
})

describe('claim material', () => {
  it('validates a P-256 claim request and rejects a secret-shaped field', () => {
    expect(enrollmentClaimRequestSchema.safeParse(claimRequest()).success).toBe(true)
    for (const field of ['ticketSecret', 'secret', 'ticketId', 'url', 'command']) {
      const parsed = enrollmentClaimRequestSchema.safeParse(
        claimRequest({ [field]: 'smuggled' }),
      )
      expect(parsed.success).toBe(false)
    }
  })

  it('pins the SPKI DER length to 91 bytes and base64 to canonical form', () => {
    expect(SPKI_DER).toHaveLength(P256_SPKI_DER_BASE64_LENGTH)
    expect(base64DecodedByteLength(SPKI_DER)).toBe(91)
    expect(isBase64(NONCE)).toBe(true)
    expect(base64DecodedByteLength(NONCE)).toBe(32)
    for (const spkiDer of [`${'A'.repeat(120)}AAA=`, 'A'.repeat(124), 'not base64!!', '']) {
      expect(enrollmentClaimRequestSchema.safeParse(claimRequest({ spkiDer })).success).toBe(
        false,
      )
    }
    expect(
      enrollmentClaimRequestSchema.safeParse(
        claimRequest({
          proof: { algorithm: 'ed25519', signatureBase64: SIGNATURE },
        }),
      ).success,
    ).toBe(false)
  })

  it('keeps the claim DTO public and strictly shaped', () => {
    const dto = {
      attemptId: 'attempt12345',
      installId: 'install12345',
      ticketId: TICKET_ID,
      controlInstanceId: INSTANCE,
      state: 'pending',
      spkiSha256: DIGEST,
      createdAt: '2026-10-31T00:00:00.000Z',
      updatedAt: '2026-10-31T00:00:00.000Z',
      expiresAt: '2026-11-01T00:00:00.000Z',
    }
    expect(enrollmentClaimDtoSchema.safeParse(dto).success).toBe(true)
    expect(enrollmentClaimDtoSchema.safeParse({ ...dto, secret: SECRET }).success).toBe(
      false,
    )
    expect(enrollmentClaimDtoSchema.safeParse({ ...dto, spkiDer: SPKI_DER }).success).toBe(
      false,
    )
  })
})

describe('bootstrapPublicDescriptorSchema', () => {
  it('accepts public trust material only', () => {
    const descriptor = {
      schemaVersion: BOOTSTRAP_DESCRIPTOR_SCHEMA_VERSION,
      instanceId: INSTANCE,
      routeId: 'route_main',
      bootstrapUrl: 'https://10.156.217.13:8843/bootstrap/v1',
      mtlsUrl: 'wss://10.156.217.13:8844/node',
      caPemBase64: 'A'.repeat(40),
      caPemSha256: DIGEST,
      bootstrapServerSpkiSha256: DIGEST,
      installScriptSha256: DIGEST,
      bootstrapArtifactSha256: DIGEST,
      bootstrapArtifactSize: 12_345,
      platform: { arch: 'x64', minimumGlibc: '2.28' },
      issuedAt: 1_760_000_000,
    }
    expect(bootstrapPublicDescriptorSchema.safeParse(descriptor).success).toBe(true)
    expect(
      bootstrapPublicDescriptorSchema.safeParse({
        ...descriptor,
        bootstrapArtifactSize: undefined,
        installScriptSha256: undefined,
        bootstrapArtifactSha256: undefined,
      }).success,
    ).toBe(true)

    expect(
      bootstrapPublicDescriptorSchema.safeParse({
        ...descriptor,
        bootstrapUrl: 'http://10.156.217.13:8843/bootstrap/v1',
      }).success,
    ).toBe(false)
    expect(
      bootstrapPublicDescriptorSchema.safeParse({
        ...descriptor,
        bootstrapUrl: 'https://10.156.217.13:8843/bootstrap/v1?x=1',
      }).success,
    ).toBe(false)
    expect(
      bootstrapPublicDescriptorSchema.safeParse({
        ...descriptor,
        platform: { arch: 'riscv64', minimumGlibc: '2.28' },
      }).success,
    ).toBe(false)
    for (const field of ['ticket', 'token', 'command', 'caPrivateKey', 'url', 'caPem']) {
      expect(
        bootstrapPublicDescriptorSchema.safeParse({ ...descriptor, [field]: 'x' }).success,
      ).toBe(false)
    }
  })
})
