/**
 * Public types for the vault provider (docs/21 §4.5, docs/16 §2).
 *
 * These describe references and capabilities only. The secret is returned just
 * at the delivery boundary (`consume`/`fill`) and proxy execution keeps it
 * inside the vault process.
 *
 * @module @starhive/vault/types
 */
import type {
  AttemptId,
  GrantId,
  VaultCredentialKind,
} from '@starhive/contracts'

/** Metadata stored alongside a secret; no plaintext. */
export interface VaultCredentialMeta {
  readonly kind: VaultCredentialKind
  readonly note?: string
}

/** `list()` output: metadata only, never the secret. */
export interface VaultCredentialSummary {
  readonly ref: string
  readonly kind: VaultCredentialKind
  readonly note?: string
  readonly createdAt: string
  readonly updatedAt: string
}

export const VAULT_GRANT_STATUSES = ['active', 'revoked', 'exhausted'] as const
export type VaultGrantStatus = (typeof VAULT_GRANT_STATUSES)[number]

/** One vault-side capability. */
export interface VaultGrantRecord {
  readonly grantId: GrantId
  readonly ref: string
  readonly subject: string
  readonly scope: unknown
  readonly attemptId: AttemptId
  readonly maxUses: number
  readonly usesRemaining: number
  readonly issuedAt: string
  readonly expiresAt: string
  readonly status: VaultGrantStatus
  readonly revokedAt?: string
  readonly revokeReason?: string
}

export interface IssueVaultGrantRequest {
  readonly subject: string
  readonly scope?: unknown
  readonly uses: number
  /** Absolute ISO timestamp or Date. */
  readonly expiresAt: string | Date
  readonly attemptId: AttemptId
}

/** A consumed capability plus the delivered secret (delivery boundary only). */
export interface ConsumedGrant {
  readonly grant: VaultGrantRecord
  readonly ref: string
  readonly secret: string
  readonly meta: VaultCredentialMeta
}

/** Proxy operations M4 supports. */
export type VaultProxyOperation = 'http_basic' | 'fill'

export interface VaultHttpBasicProxyCall {
  readonly grantId: GrantId
  readonly attemptId: AttemptId
  readonly url: string
  readonly method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'HEAD'
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly timeoutMs?: number
  /** Basic-auth username override; otherwise the secret carries `user:pass`. */
  readonly username?: string
}

export interface VaultFillProxyCall {
  readonly grantId: GrantId
  readonly attemptId: AttemptId
  readonly field?: string
}

/**
 * Proxy outcome. `uncertainSideEffect` means the request may have reached the
 * target with no observed response; the use is not refunded (docs/21 §4.5).
 */
export interface VaultProxyResult {
  readonly ok: boolean
  readonly uncertainSideEffect: boolean
  readonly status?: number
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  /** `fill` only. */
  readonly value?: string
  readonly error?: string
}

/** Append-only audit event kept inside the encrypted store. */
export interface VaultAuditEvent {
  readonly at: string
  readonly action: string
  readonly actor: string
  readonly subject: string
  readonly detail?: unknown
}

export interface VaultAuditFilter {
  readonly action?: string
  readonly subject?: string
  readonly limit?: number
}

/** Read-probe report (detection only; the vault never claims prevention). */
export interface ReadProbeReport {
  readonly detected: boolean
  readonly detections: number
  readonly changed: readonly string[]
}

export interface LocalVaultProviderOptions {
  /** STARHIVE_HOME override; env is used when absent. */
  readonly home?: string
  /** Explicit `store.enc` path (tests); wins over `home`. */
  readonly storePath?: string
  /** Milliseconds clock, injectable for deterministic expiry tests. */
  readonly now?: () => number
  /** Read-probe interval after unlock; 0 disables the timer (default 5000). */
  readonly readProbeIntervalMs?: number
  /** fetch implementation for `http_basic` (tests inject a stub). */
  readonly fetch?: typeof fetch
  /** Bounded proxy response body kept in the result (default 64 KiB). */
  readonly maxProxyResponseBytes?: number
}
