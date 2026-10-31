/**
 * Device identity lifecycle contracts (gateway-plan §7.5, §13).
 *
 * A change of device key is a two-phase operation:
 *
 *   1. the supervisor holding the still-valid old identity generates the next
 *      P-256 key, asks control for a single-use challenge and submits both a
 *      continuity proof (old key) and a possession proof (next key);
 *   2. control reserves the next generation and serial **before** signing,
 *      returns the certificate, and the device confirms it through the
 *      proof-only `/identity/confirm` route. Only that confirmation promotes
 *      the generation and increments `approvalRevision`.
 *
 * Nothing here is a ticket, download URL or shell command. Proofs cover a
 * canonical, domain-separated payload so neither signature can be replayed as
 * an enrollment proof or a different operation.
 *
 * @module @starhive/contracts/identity-v2
 */
import { z } from 'zod'
import { canonicalJson } from './durable.js'
import { deviceIdSchema } from './ids.js'
import {
  enrollmentIdSchema,
  operationIdSchema,
  sha256HexSchema,
} from './deviceV2.js'
import {
  challengeIdSchema,
  isBase64,
  p256SpkiDerSchema,
  popProofSchema,
} from './enrollmentV2.js'
import { controlInstanceIdSchema } from './gatewayV2.js'
import { identityGenerationSchema } from './operationsV2.js'

/** Domain separator for both rotation proofs; never reused elsewhere. */
export const IDENTITY_ROTATION_POP_DOMAIN = 'starhive-identity-rotation-v1' as const
export const IDENTITY_ROTATION_POP_DOMAIN_SEPARATOR = `${IDENTITY_ROTATION_POP_DOMAIN}\n`

/** Old certificates stay usable for this long after promotion (§7.5). */
export const IDENTITY_OVERLAP_MS = 24 * 60 * 60 * 1_000

/** Challenge lifetime for one rotation attempt (single use, server-side). */
export const IDENTITY_ROTATION_CHALLENGE_TTL_MS = 60_000

/** Persisted rotation progression; the generation itself lives separately. */
export const IDENTITY_ROTATION_STATES = [
  'key-pending',
  'issued',
  'current',
  'failed',
] as const
export type IdentityRotationState = (typeof IDENTITY_ROTATION_STATES)[number]

/** Claim modes distinguish a first join from an explicit repair. */
export const IDENTITY_CLAIM_MODES = ['join', 'recovery'] as const
export type IdentityClaimMode = (typeof IDENTITY_CLAIM_MODES)[number]
export const identityClaimModeSchema = z.enum(IDENTITY_CLAIM_MODES)

/**
 * `keep-key` re-signs the current SPKI (no pin change, no revision bump);
 * `new-key` performs the full two-phase rotation.
 */
export const IDENTITY_ROTATION_POLICIES = ['keep-key', 'new-key'] as const
export type IdentityRotationPolicy = (typeof IDENTITY_ROTATION_POLICIES)[number]
export const identityRotationPolicySchema = z.enum(IDENTITY_ROTATION_POLICIES)

/** Certificate serial as reserved by the database (16-64 hex characters). */
export const certificateSerialSchema = z
  .string()
  .regex(/^[0-9A-Fa-f]{16,64}$/, 'expected 16-64 hex characters')

// ---------------------------------------------------------------------------
// Challenge
// ---------------------------------------------------------------------------

/** Freshness value for one rotation attempt; never persisted by the device. */
export const identityRotationChallengeSchema = z
  .object({
    operationId: operationIdSchema,
    deviceId: deviceIdSchema,
    generation: identityGenerationSchema,
    policy: identityRotationPolicySchema,
    challengeId: challengeIdSchema,
    nonce: z
      .string()
      .length(44, 'nonce must be 44 base64 characters')
      .refine(isBase64, 'nonce must be canonical base64'),
    issuedAt: z.string().datetime(),
    expiresAt: z.string().datetime(),
  })
  .strict()
export type IdentityRotationChallenge = z.infer<
  typeof identityRotationChallengeSchema
>

// ---------------------------------------------------------------------------
// Rotation submission
// ---------------------------------------------------------------------------

/**
 * Canonical message both keys sign. The old signature proves continuity, the
 * next-key signature proves possession; `nonce` makes the pair single-use.
 */
export const identityRotationProofInputSchema = z
  .object({
    controlInstanceId: controlInstanceIdSchema,
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    operationId: operationIdSchema,
    generation: identityGenerationSchema,
    policy: identityRotationPolicySchema,
    nextSpkiSha256: sha256HexSchema,
    challengeId: challengeIdSchema,
    nonce: z.string().min(32).max(64),
  })
  .strict()
export type IdentityRotationProofInput = z.infer<
  typeof identityRotationProofInputSchema
>

/**
 * Exact bytes both keys sign. Sharing this function is the only way both
 * sides can reconstruct the canonical, domain-separated message.
 */
export function identityRotationProofMessage(
  input: IdentityRotationProofInput,
): string {
  return IDENTITY_ROTATION_POP_DOMAIN_SEPARATOR + canonicalJson(input)
}

/** Supervisor→control rotation submission (authenticated by the old key). */
export const identityRotationRequestSchema = z
  .object({
    operationId: operationIdSchema,
    requestHash: sha256HexSchema,
    generation: identityGenerationSchema,
    policy: identityRotationPolicySchema,
    spkiDer: p256SpkiDerSchema,
    spkiSha256: sha256HexSchema,
    challengeId: challengeIdSchema,
    proofCurrent: popProofSchema,
    proofNext: popProofSchema,
  })
  .strict()
export type IdentityRotationRequest = z.infer<
  typeof identityRotationRequestSchema
>

/** Control→device issued certificate; the device verifies SPKI and serial. */
export const identityRotationIssuedSchema = z
  .object({
    operationId: operationIdSchema,
    deviceId: deviceIdSchema,
    enrollmentId: enrollmentIdSchema,
    generation: identityGenerationSchema,
    serial: certificateSerialSchema,
    spkiSha256: sha256HexSchema,
    certificate: z.string().min(1).max(64 * 1024),
    notAfter: z.string().datetime(),
    overlapUntil: z.string().datetime(),
    approvalRevision: z.number().int().nonnegative(),
  })
  .strict()
export type IdentityRotationIssued = z.infer<
  typeof identityRotationIssuedSchema
>

// ---------------------------------------------------------------------------
// Confirmation (proof-only route)
// ---------------------------------------------------------------------------

/** The successor presents its own certificate; no shared secret is involved. */
export const identityConfirmRequestSchema = z
  .object({
    operationId: operationIdSchema,
    generation: identityGenerationSchema,
    spkiSha256: sha256HexSchema,
  })
  .strict()
export type IdentityConfirmRequest = z.infer<
  typeof identityConfirmRequestSchema
>

/**
 * Idempotent confirmation result. Replaying after a lost response returns the
 * same current generation (`alreadyCurrent=true`) instead of promoting twice.
 */
export const identityConfirmResultSchema = z
  .object({
    deviceId: deviceIdSchema,
    generation: identityGenerationSchema,
    approvalRevision: z.number().int().nonnegative(),
    spkiSha256: sha256HexSchema,
    notAfter: z.string().datetime(),
    overlapUntil: z.string().datetime(),
    alreadyCurrent: z.boolean(),
    confirmedAt: z.string().datetime(),
  })
  .strict()
export type IdentityConfirmResult = z.infer<typeof identityConfirmResultSchema>

// ---------------------------------------------------------------------------
// Management projection
// ---------------------------------------------------------------------------

/** Public generation row (no certificate body, no private material). */
export const identityGenerationViewSchema = z
  .object({
    deviceId: deviceIdSchema,
    generation: identityGenerationSchema,
    enrollmentId: enrollmentIdSchema,
    serial: certificateSerialSchema,
    spkiSha256: sha256HexSchema,
    notAfter: z.string().datetime(),
    state: z.enum(['pending', 'issued', 'current', 'retired']),
    current: z.boolean(),
    createdAt: z.string().datetime(),
    updatedAt: z.string().datetime(),
  })
  .strict()
export type IdentityGenerationView = z.infer<
  typeof identityGenerationViewSchema
>
