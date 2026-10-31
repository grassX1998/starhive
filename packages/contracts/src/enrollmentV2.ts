/**
 * Device-initiated enrollment contracts (gateway-plan §2, §3).
 *
 * Flow: a control-minted single-use ticket is presented over the bootstrap TLS
 * listener together with a device-local P-256 public key and a proof of
 * possession. Control consumes the ticket exactly once, persists the claim and
 * identity pin, and only then returns a certificate. Nothing here imports IO;
 * these are pure shapes shared by control and the bootstrap client.
 *
 * Secret handling is deliberately asymmetric:
 *
 * - a ticket is rendered as `shj1.<ticketId>.<secret>`; `ticketId` is a public
 *   selector, the secret is the authority;
 * - **no schema or DTO in this module carries the secret**. Control persists
 *   only a fixed-length `secretHash` (own persistence shape); the claim request
 *   schema covers public fields only and the credential travels on a separate
 *   sensitive channel parsed by {@link parseEnrollmentToken};
 * - errors are unified as `TICKET_INVALID` and never echo the presented value.
 *
 * @module @starhive/contracts/enrollment-v2
 */
import { z } from 'zod'
import { deviceIdSchema } from './ids.js'
import {
  enrollmentIdSchema,
  sha256HexSchema,
} from './deviceV2.js'
import {
  controlInstanceIdSchema,
  routeIdSchema,
} from './gatewayV2.js'

// ---------------------------------------------------------------------------
// Base64 helpers (pure; contracts has no Buffer dependency)
// ---------------------------------------------------------------------------

const BASE64_PATTERN =
  /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/

/** True for canonical padded standard base64 (empty string is rejected). */
export function isBase64(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length % 4 === 0 &&
    BASE64_PATTERN.test(value)
  )
}

/** Decoded byte length of canonical padded base64, or `-1` when invalid. */
export function base64DecodedByteLength(value: string): number {
  if (!isBase64(value)) return -1
  const padding = value.endsWith('==') ? 2 : value.endsWith('=') ? 1 : 0
  return (value.length / 4) * 3 - padding
}

// ---------------------------------------------------------------------------
// Ticket (public projection + pure format checks)
// ---------------------------------------------------------------------------

/** Wire prefix of an enrollment token. */
export const TICKET_TOKEN_PREFIX = 'shj1'

/** Public ticket selector format (§3). */
export const TICKET_ID_PATTERN = /^[a-z0-9]{8,32}$/

/** Ticket selector schema; not itself an authorization. */
export const ticketIdSchema = z
  .string()
  .regex(TICKET_ID_PATTERN, 'expected 8-32 lowercase alphanumerics')
export type TicketId = z.infer<typeof ticketIdSchema>

/** Secret format: 256-bit entropy rendered as 43-64 base62 characters. */
export const TICKET_SECRET_PATTERN = /^[A-Za-z0-9]{43,64}$/

/** True only for a well-formed ticket secret (never logged or persisted). */
export function isTicketSecretFormat(value: unknown): value is string {
  return typeof value === 'string' && TICKET_SECRET_PATTERN.test(value)
}

/**
 * Fixed length of the persisted secret digest. The digest algorithm is an
 * implementation detail; its shape is pinned so persistence and constant-time
 * comparison stay uniform. The digest itself is not a DTO field.
 */
export const TICKET_SECRET_HASH_HEX_LENGTH = 64

/** Server-side-only secret hash shape; never serialize it into a DTO. */
export const ticketSecretHashSchema = z
  .string()
  .regex(/^[0-9a-f]{64}$/, 'expected lowercase SHA-256 hex')

/** What a ticket may be used for. */
export const TICKET_PURPOSES = ['join', 'recovery'] as const
export type TicketPurpose = (typeof TICKET_PURPOSES)[number]

/** Single-use lifecycle; every terminal state is irreversible. */
export const TICKET_STATES = ['issued', 'consumed', 'revoked', 'expired'] as const
export type TicketState = (typeof TICKET_STATES)[number]

/** One rendered token: public selector plus secret, never persisted together. */
export interface EnrollmentTokenParts {
  readonly ticketId: string
  readonly secret: string
}

export type EnrollmentTokenParseResult =
  | { readonly ok: true; readonly token: EnrollmentTokenParts }
  | { readonly ok: false; readonly code: 'TICKET_INVALID' }

/**
 * Parse `shj1.<ticketId>.<secret>` without throwing.
 *
 * The failure branch is intentionally value-free so callers can return the
 * unified public `TICKET_INVALID` error without echoing user input.
 */
export function parseEnrollmentToken(input: unknown): EnrollmentTokenParseResult {
  if (typeof input !== 'string') return { ok: false, code: 'TICKET_INVALID' }
  const parts = input.split('.')
  if (parts.length !== 3) return { ok: false, code: 'TICKET_INVALID' }
  const [prefix, ticketId, secret] = parts
  if (
    prefix !== TICKET_TOKEN_PREFIX ||
    ticketId === undefined ||
    secret === undefined ||
    !TICKET_ID_PATTERN.test(ticketId) ||
    !TICKET_SECRET_PATTERN.test(secret)
  ) {
    return { ok: false, code: 'TICKET_INVALID' }
  }
  return { ok: true, token: { ticketId, secret } }
}

/** Convenience predicate around {@link parseEnrollmentToken}. */
export function isEnrollmentTokenFormat(input: unknown): boolean {
  return parseEnrollmentToken(input).ok
}

/** Compact id used to correlate bootstrap challenge/claim attempts. */
export const claimAttemptIdSchema = z
  .string()
  .regex(/^[a-z0-9]{8,64}$/, 'expected 8-64 lowercase alphanumerics')
export type ClaimAttemptId = z.infer<typeof claimAttemptIdSchema>

/** Device-local install slot id (control never generates it). */
export const installIdSchema = z
  .string()
  .regex(/^[a-z0-9]{8,64}$/, 'expected 8-64 lowercase alphanumerics')
export type InstallId = z.infer<typeof installIdSchema>

/** Public ticket projection. It has no secret and no secret hash field. */
export const enrollmentTicketDtoSchema = z
  .object({
    ticketId: ticketIdSchema,
    purpose: z.enum(TICKET_PURPOSES),
    state: z.enum(TICKET_STATES),
    controlInstanceId: controlInstanceIdSchema,
    routeId: routeIdSchema,
    createdBy: z.string().min(1).max(128),
    createdAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    claimId: z.string().min(1).max(128).optional(),
    consumedAt: z.string().datetime().optional(),
    revokedAt: z.string().datetime().optional(),
    /** Recovery tickets bind the original registration (§7.5). */
    recoveryDeviceId: deviceIdSchema.optional(),
    recoveryEnrollmentId: enrollmentIdSchema.optional(),
    recoveryApprovalRevision: z.number().int().nonnegative().optional(),
    recoveryInstallId: installIdSchema.optional(),
  })
  .strict()
  .superRefine((ticket, ctx) => {
    const bindings = [
      ticket.recoveryDeviceId,
      ticket.recoveryEnrollmentId,
      ticket.recoveryApprovalRevision,
      ticket.recoveryInstallId,
    ]
    const present = bindings.filter((value) => value !== undefined).length
    if (ticket.purpose === 'recovery' && present !== bindings.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message:
          'recovery tickets require device/enrollment/revision/install bindings',
      })
    }
    if (ticket.purpose === 'join' && present !== 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: [],
        message: 'join tickets must not carry recovery bindings',
      })
    }
  })
export type EnrollmentTicketDto = z.infer<typeof enrollmentTicketDtoSchema>

// ---------------------------------------------------------------------------
// Challenge + proof of possession (§2.2 steps 3-4)
// ---------------------------------------------------------------------------

/** Challenge nonce entropy; rendered as 44 base64 characters. */
export const CHALLENGE_NONCE_BYTES = 32
export const CHALLENGE_NONCE_BASE64_LENGTH = 44

export const challengeIdSchema = z
  .string()
  .regex(/^[a-z0-9]{8,64}$/, 'expected 8-64 lowercase alphanumerics')
export type ChallengeId = z.infer<typeof challengeIdSchema>

function fixedBase64Schema(label: string, bytes: number) {
  const length = Math.ceil(bytes / 3) * 4
  return z
    .string()
    .length(length, `${label} must be ${length} base64 characters`)
    .refine(isBase64, `${label} must be canonical base64`)
    .refine(
      (value) => base64DecodedByteLength(value) === bytes,
      `${label} must decode to ${bytes} bytes`,
    )
}

/** Short-lived single-use challenge returned by the bootstrap listener. */
export const bootstrapChallengeSchema = z
  .object({
    challengeId: challengeIdSchema,
    nonce: fixedBase64Schema('nonce', CHALLENGE_NONCE_BYTES),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict()
export type BootstrapChallenge = z.infer<typeof bootstrapChallengeSchema>

/** P-256 SPKI DER is 91 bytes; the public key algorithm is not negotiable. */
export const P256_SPKI_DER_BYTES = 91
export const P256_SPKI_DER_BASE64_LENGTH = Math.ceil(P256_SPKI_DER_BYTES / 3) * 4

/** Device public key in DER SubjectPublicKeyInfo, base64 (P-256 only). */
export const p256SpkiDerSchema = fixedBase64Schema(
  'spkiDer',
  P256_SPKI_DER_BYTES,
).describe('P-256 SPKI DER (91 bytes, base64)')
export type P256SpkiDer = z.infer<typeof p256SpkiDerSchema>

/** Protocol domain separator; the signed message is `<domain>\n<canonical JSON>`. */
export const ENROLLMENT_POP_DOMAIN = 'starhive-enrollment-v1' as const

/** The message the device signs; control reconstructs it from the request. */
export const popProofInputSchema = z
  .object({
    controlInstanceId: controlInstanceIdSchema,
    routeId: routeIdSchema,
    attemptId: claimAttemptIdSchema,
    installId: installIdSchema,
    spkiSha256: sha256HexSchema,
    challengeId: challengeIdSchema,
  })
  .strict()
export type PopProofInput = z.infer<typeof popProofInputSchema>

/** ECDSA P-256/SHA-256 signature over the protocol-separated proof input. */
export const popProofSchema = z
  .object({
    algorithm: z.literal('ecdsa-p256-sha256'),
    signatureBase64: z
      .string()
      .min(64)
      .max(128)
      .refine(isBase64, 'signatureBase64 must be canonical base64'),
  })
  .strict()
export type PopProof = z.infer<typeof popProofSchema>

/**
 * Public claim material (§2.2 step 4).
 *
 * The ticket credential is deliberately absent: it is read from the dedicated
 * sensitive request field and validated with {@link parseEnrollmentToken}. This
 * schema therefore can never leak or persist the secret by accident.
 */
export const enrollmentClaimRequestSchema = z
  .object({
    attemptId: claimAttemptIdSchema,
    installId: installIdSchema,
    spkiDer: p256SpkiDerSchema,
    challengeId: challengeIdSchema,
    proof: popProofSchema,
  })
  .strict()
export type EnrollmentClaimRequest = z.infer<typeof enrollmentClaimRequestSchema>

export const CLAIM_STATES = ['pending', 'issued', 'failed', 'expired'] as const
export type ClaimState = (typeof CLAIM_STATES)[number]

/** Public claim projection used by resume and by the device details page. */
export const enrollmentClaimDtoSchema = z
  .object({
    attemptId: claimAttemptIdSchema,
    installId: installIdSchema,
    ticketId: ticketIdSchema,
    controlInstanceId: controlInstanceIdSchema,
    state: z.enum(CLAIM_STATES),
    spkiSha256: sha256HexSchema,
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
    deviceId: deviceIdSchema.optional(),
    enrollmentId: enrollmentIdSchema.optional(),
    identityGeneration: z.number().int().positive().optional(),
    issuedAt: z.string().datetime().optional(),
  })
  .strict()
export type EnrollmentClaimDto = z.infer<typeof enrollmentClaimDtoSchema>

// ---------------------------------------------------------------------------
// Public trust descriptor (§2.1, §2.2)
// ---------------------------------------------------------------------------

/** SHA-256 of a 32-byte SPKI digest pinned via `curl --pinnedpubkey`. */
export const spkiPinSha256Base64Schema = fixedBase64Schema(
  'spkiPinSha256Base64',
  32,
)

export const BOOTSTRAP_DESCRIPTOR_SCHEMA_VERSION = 1

/** Broker release architectures supported by the bootstrap artifact. */
export const BOOTSTRAP_ARCHES = ['x64', 'arm64'] as const
export type BootstrapArch = (typeof BOOTSTRAP_ARCHES)[number]

/** glibc lower bound carried by the packed artifact (`undefined` = unknown). */
export const GLIBC_VERSION_PATTERN = /^\d+\.\d+$/

/**
 * Out-of-band trust bundle (§2.1). Everything here is public material: the CA
 * bundle, its fingerprint, the bootstrap server SPKI pin, the install-script and
 * bootstrap-artifact digests and the target platform. There is no token,
 * private key or command string in this shape.
 *
 * `bootstrapUrl` is the listener base (`https://host:port/bootstrap/v1`); the
 * install script and the artifact are downloaded from its fixed child paths.
 * The CA is base64-encoded PEM so the descriptor contains no raw newlines and
 * can be parsed by the Bash install script without jq.
 */
export const bootstrapPublicDescriptorSchema = z
  .object({
    schemaVersion: z.literal(BOOTSTRAP_DESCRIPTOR_SCHEMA_VERSION),
    instanceId: controlInstanceIdSchema,
    routeId: routeIdSchema,
    bootstrapUrl: z
      .string()
      .url()
      .max(2_048)
      .refine((value) => value.startsWith('https://'), 'bootstrapUrl must be https')
      .refine((value) => !/[?#]/.test(value), 'bootstrapUrl must not carry query or fragment'),
    mtlsUrl: z
      .string()
      .url()
      .max(2_048)
      .refine(
        (value) => value.startsWith('wss://') || value.startsWith('https://'),
        'mtlsUrl must be wss or https',
      ),
    caPemBase64: z
      .string()
      .min(1)
      .max(96 * 1024)
      .refine(isBase64, 'caPemBase64 must be canonical base64'),
    caPemSha256: sha256HexSchema,
    bootstrapServerSpkiSha256: sha256HexSchema,
    installScriptSha256: sha256HexSchema.optional(),
    bootstrapArtifactSha256: sha256HexSchema.optional(),
    /** Compressed artifact size in bytes; drives the pre-download disk check. */
    bootstrapArtifactSize: z.number().int().positive().max(512 * 1024 * 1024).optional(),
    platform: z
      .object({
        arch: z.enum(BOOTSTRAP_ARCHES),
        minimumGlibc: z.string().regex(GLIBC_VERSION_PATTERN),
      })
      .strict(),
    /** Unix seconds when control rendered the descriptor (clock-skew probe). */
    issuedAt: z.number().int().nonnegative(),
  })
  .strict()
export type BootstrapPublicDescriptor = z.infer<
  typeof bootstrapPublicDescriptorSchema
>

// ---------------------------------------------------------------------------
// Claim result (§2.2 steps 7-8)
// ---------------------------------------------------------------------------

/** Endpoints returned with the certificate; all public, no token. */
export const enrollmentDeviceConfigSchema = z
  .object({
    schemaVersion: z.literal(1),
    controlInstanceId: controlInstanceIdSchema,
    routeId: routeIdSchema,
    mtlsUrl: z.string().url().max(2_048),
    caPemSha256: sha256HexSchema,
    bootstrapServerSpkiSha256: sha256HexSchema,
  })
  .strict()
export type EnrollmentDeviceConfig = z.infer<typeof enrollmentDeviceConfigSchema>

/** Operation-scoped initial install authorization (24h), never a bearer URL. */
export const initialReleaseGrantSchema = z
  .object({
    scope: z.literal('install'),
    operationId: z.string().min(1).max(128),
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    releaseDigest: sha256HexSchema.nullable(),
    expiresAt: z.string().datetime(),
  })
  .strict()
export type InitialReleaseGrant = z.infer<typeof initialReleaseGrantSchema>

/** The exact public material replayed by resume; it never contains a key. */
export const bootstrapClaimResultSchema = z
  .object({
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    identityGeneration: z.number().int().positive(),
    certificate: z.string().min(1).max(64 * 1024),
    caBundle: z.string().min(1).max(128 * 1024),
    config: enrollmentDeviceConfigSchema,
    initialReleaseGrant: initialReleaseGrantSchema,
  })
  .strict()
export type BootstrapClaimResult = z.infer<typeof bootstrapClaimResultSchema>
