/**
 * Vault wire contracts (docs/21 §4.5, docs/16 §2).
 *
 * These schemas describe the *reference* side of credentials only: ids,
 * metadata, Grant state and proxy/fill requests. Plaintext never appears in a
 * DTO, an audit row or a log (INV-5, D-7).
 *
 * The M4 wire shape is control API DTOs; no new envelope type is added because
 * node-side env injection is P1 (the node executor does not yet read an `env`
 * field from `task.dispatch`).
 *
 * @module @starhive/contracts/vault
 */
import { z } from 'zod'
import { attemptIdSchema, credentialIdSchema, grantIdSchema, taskIdSchema } from './ids.js'

/** Sensitivity class chosen when a credential is stored. */
export const VAULT_CREDENTIAL_KINDS = ['high', 'low', 'token'] as const
export type VaultCredentialKind = (typeof VAULT_CREDENTIAL_KINDS)[number]
export const vaultCredentialKindSchema = z.enum(VAULT_CREDENTIAL_KINDS)

/**
 * The strongest delivery form a credential may use (docs/16 §2.3):
 * high → proxy only, low → env injection (weak isolation, explicitly flagged),
 * token → short-lived token.
 */
export const VAULT_DELIVERY_FORMS = ['proxy', 'env_injection', 'short_lived'] as const
export type VaultDeliveryForm = (typeof VAULT_DELIVERY_FORMS)[number]
export const vaultDeliveryFormSchema = z.enum(VAULT_DELIVERY_FORMS)

/** Immutable metadata supplied with `put`; the secret is a separate argument. */
export const vaultCredentialMetaSchema = z
  .object({
    kind: vaultCredentialKindSchema,
    note: z.string().max(512).optional(),
  })
  .strict()
export type VaultCredentialMeta = z.infer<typeof vaultCredentialMetaSchema>

/** CredentialRef metadata exposed to control/web; never carries the secret. */
export const vaultCredentialDtoSchema = z
  .object({
    credId: credentialIdSchema,
    label: z.string().min(1),
    kind: vaultCredentialKindSchema,
    note: z.string().optional(),
    deliveryForm: vaultDeliveryFormSchema,
    /** Number of non-terminal Grants for this credential (metadata only). */
    activeGrants: z.number().int().nonnegative().optional(),
    createdAt: z.string().min(1),
    updatedAt: z.string().min(1),
  })
  .strict()
export type VaultCredentialDto = z.infer<typeof vaultCredentialDtoSchema>

export const VAULT_GRANT_STATUSES = ['active', 'revoked', 'exhausted'] as const
export type VaultGrantStatus = (typeof VAULT_GRANT_STATUSES)[number]
export const vaultGrantStatusSchema = z.enum(VAULT_GRANT_STATUSES)

/**
 * One capability. `grantId` is the control policy Grant (bound to an attempt);
 * `vaultGrantId` is the vault-side capability that consumes uses and releases
 * the secret. Callers only ever see references.
 */
export const vaultGrantDtoSchema = z
  .object({
    grantId: grantIdSchema,
    vaultGrantId: grantIdSchema,
    credId: credentialIdSchema,
    subject: z.string().min(1),
    attemptId: attemptIdSchema,
    maxUses: z.number().int().positive(),
    usesRemaining: z.number().int().nonnegative(),
    issuedAt: z.string().min(1),
    expiresAt: z.string().min(1),
    status: vaultGrantStatusSchema,
    deliveryForm: vaultDeliveryFormSchema,
    scope: z.unknown().optional(),
  })
  .strict()
export type VaultGrantDto = z.infer<typeof vaultGrantDtoSchema>

/** Proxy operation: vault performs the request, plaintext never leaves it. */
export const vaultHttpBasicProxySchema = z
  .object({
    credId: credentialIdSchema,
    grantId: grantIdSchema,
    attemptId: attemptIdSchema,
    operation: z.literal('http_basic'),
    url: z.string().url(),
    method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    timeoutMs: z.number().int().positive().max(120_000).optional(),
    /**
     * Basic-auth username override. When omitted the secret must be
     * `user:pass` or a JSON `{username,password}` object.
     */
    username: z.string().min(1).optional(),
  })
  .strict()

/** Fill operation: low-sensitivity one-time value handed to control. */
export const vaultFillProxySchema = z
  .object({
    credId: credentialIdSchema,
    grantId: grantIdSchema,
    attemptId: attemptIdSchema,
    operation: z.literal('fill'),
    field: z.string().min(1).optional(),
  })
  .strict()

export const vaultProxyInputSchema = z.discriminatedUnion('operation', [
  vaultHttpBasicProxySchema,
  vaultFillProxySchema,
])
export type VaultProxyInput = z.infer<typeof vaultProxyInputSchema>
export type VaultHttpBasicProxyInput = z.infer<typeof vaultHttpBasicProxySchema>
export type VaultFillProxyInput = z.infer<typeof vaultFillProxySchema>

/**
 * Proxy result. `uncertainSideEffect` is true whenever the request may have
 * reached the target but no response was observed (timeout/network error): the
 * use is *not* refunded (docs/21 §4.5).
 */
export const vaultProxyResultSchema = z
  .object({
    ok: z.boolean(),
    uncertainSideEffect: z.boolean(),
    status: z.number().int().optional(),
    headers: z.record(z.string(), z.string()).optional(),
    body: z.string().optional(),
    /** `fill` only: the one-time value. */
    value: z.string().optional(),
    error: z.string().optional(),
  })
  .strict()
export type VaultProxyResult = z.infer<typeof vaultProxyResultSchema>

// ---------------------------------------------------------------------------
// Control API DTOs
// ---------------------------------------------------------------------------

export const vaultUnlockInputSchema = z
  .object({ passphrase: z.string().min(1) })
  .strict()
export type VaultUnlockInput = z.infer<typeof vaultUnlockInputSchema>

export const vaultStatusDtoSchema = z
  .object({
    unlocked: z.boolean(),
    credentialCount: z.number().int().nonnegative(),
    activeGrants: z.number().int().nonnegative(),
    waitingTasks: z.number().int().nonnegative(),
    /** Read-probe detections since unlock (detection only, never prevention). */
    readProbeDetections: z.number().int().nonnegative(),
  })
  .strict()
export type VaultStatusDto = z.infer<typeof vaultStatusDtoSchema>

export const vaultPutInputSchema = z
  .object({
    label: z.string().min(1).max(200),
    secret: z.string().min(1),
    kind: vaultCredentialKindSchema,
    note: z.string().max(512).optional(),
  })
  .strict()
export type VaultPutInput = z.infer<typeof vaultPutInputSchema>

export const vaultListResultSchema = z
  .object({ credentials: z.array(vaultCredentialDtoSchema) })
  .strict()
export type VaultListResult = z.infer<typeof vaultListResultSchema>

export const vaultIssueInputSchema = z
  .object({
    credId: credentialIdSchema,
    /** Defaults to the authenticated principal's audit actor. */
    subject: z.string().min(1).optional(),
    scope: z.record(z.string(), z.unknown()).optional(),
    uses: z.number().int().positive(),
    expiresAt: z.string().min(1),
    attemptId: attemptIdSchema,
    /** Task the Grant is bound to; used for locked-wait bookkeeping. */
    taskId: taskIdSchema.optional(),
  })
  .strict()
export type VaultIssueInput = z.infer<typeof vaultIssueInputSchema>

/** Either a usable Grant or a locked queue entry (never a silent downgrade). */
export const vaultIssueResultSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('issued'), grant: vaultGrantDtoSchema }).strict(),
  z
    .object({
      status: z.literal('waiting'),
      deferredId: z.string().min(1),
      taskId: taskIdSchema.optional(),
    })
    .strict(),
])
export type VaultIssueResult = z.infer<typeof vaultIssueResultSchema>

export const vaultRevokeInputSchema = z
  .object({
    grantId: grantIdSchema,
    reason: z.string().max(512).optional(),
  })
  .strict()
export type VaultRevokeInput = z.infer<typeof vaultRevokeInputSchema>
