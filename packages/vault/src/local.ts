/**
 * `LocalVaultProvider` — M4 B′ vault broker (docs/21 §4.5, docs/16 §2).
 *
 * Shape: one encrypted blob at `STARHIVE_HOME/vault/store.enc` holding
 * credentials (plaintext inside the AEAD envelope), vault-side Grants and the
 * audit stream. The KEK is scrypt-derived from the unlock passphrase and lives
 * only in process memory; `lock()` zeroizes it and drops the decrypted store.
 *
 * Honest threat model: this protects against accidental disclosure, logs and
 * transcripts. It does **not** protect against a malicious same-UID process:
 * such a process can read the ciphertext, and a read-probe detection is an
 * audit signal only — the vault never claims to prevent the read.
 *
 * @module @starhive/vault/local
 */
import {
  chmodSync,
  closeSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import {
  attemptIdSchema,
  newGrantId,
  VAULT_CREDENTIAL_KINDS,
  type AttemptId,
  type GrantId,
  type VaultCredentialKind,
} from '@starhive/contracts'
import {
  decryptStore,
  deriveKek,
  encryptStore,
  isVaultStoreFile,
  newSalt,
  saltFromFile,
  zeroizeBuffer,
} from './crypto.js'
import { VaultError } from './errors.js'
import type {
  ConsumedGrant,
  IssueVaultGrantRequest,
  LocalVaultProviderOptions,
  ReadProbeReport,
  VaultAuditEvent,
  VaultAuditFilter,
  VaultCredentialMeta,
  VaultCredentialSummary,
  VaultFillProxyCall,
  VaultGrantRecord,
  VaultGrantStatus,
  VaultHttpBasicProxyCall,
  VaultProxyOperation,
  VaultProxyResult,
} from './types.js'

/** On-disk plaintext structure (encrypted as one blob). */
interface StoredCredential {
  readonly ref: string
  readonly secret: string
  readonly kind: VaultCredentialKind
  readonly note?: string
  readonly createdAt: string
  readonly updatedAt: string
}

interface StoredGrant {
  readonly grantId: GrantId
  readonly ref: string
  readonly subject: string
  readonly scope: unknown
  readonly attemptId: AttemptId
  readonly maxUses: number
  usesRemaining: number
  readonly issuedAt: string
  readonly expiresAt: string
  status: VaultGrantStatus
  revokedAt?: string
  revokeReason?: string
}

interface VaultStoreData {
  readonly version: 1
  readonly credentials: Record<string, StoredCredential>
  readonly grants: Record<string, StoredGrant>
  readonly audit: VaultAuditEvent[]
}

interface FileBaseline {
  readonly mtimeMs: number
  readonly atimeMs: number
  readonly size: number
  readonly ino: number
}

const AUDIT_CAP = 2000
const DEFAULT_PROBE_MS = 5_000
const DEFAULT_MAX_PROXY_BYTES = 64 * 1024
const DEFAULT_PROXY_TIMEOUT_MS = 10_000

function emptyStore(): VaultStoreData {
  return { version: 1, credentials: {}, grants: {}, audit: [] }
}

function resolveHome(explicit?: string): string {
  const value = explicit?.trim() || process.env.STARHIVE_HOME?.trim() || undefined
  return path.resolve(
    value === undefined ? path.join(homedir(), '.local', 'share', 'starhive') : value,
  )
}

function invalid(message: string, details: Record<string, unknown> = {}): never {
  throw new VaultError('VAULT_INVALID_REQUEST', message, details)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isKind(value: unknown): value is VaultCredentialKind {
  return (VAULT_CREDENTIAL_KINDS as readonly unknown[]).includes(value)
}

function parseData(raw: string): VaultStoreData {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new VaultError('VAULT_IO_ERROR', 'vault store plaintext is not JSON')
  }
  if (!isRecord(parsed) || parsed.version !== 1) {
    throw new VaultError('VAULT_IO_ERROR', 'vault store has an unsupported shape')
  }
  if (
    !isRecord(parsed.credentials) ||
    !isRecord(parsed.grants) ||
    !Array.isArray(parsed.audit)
  ) {
    throw new VaultError('VAULT_IO_ERROR', 'vault store sections are malformed')
  }
  return parsed as unknown as VaultStoreData
}

/** Extract a Basic-auth identity without ever logging the secret. */
function basicCredentials(secret: string, username?: string): { username: string; password: string } {
  if (username !== undefined && username.length > 0) return { username, password: secret }
  const trimmed = secret.trim()
  if (trimmed.startsWith('{')) {
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (
        isRecord(parsed) &&
        typeof parsed.username === 'string' &&
        typeof parsed.password === 'string'
      ) {
        return { username: parsed.username, password: parsed.password }
      }
    } catch {
      // fall through to the user:pass form
    }
  }
  const colon = secret.indexOf(':')
  if (colon > 0) {
    return { username: secret.slice(0, colon), password: secret.slice(colon + 1) }
  }
  throw new VaultError(
    'VAULT_INVALID_REQUEST',
    'http_basic secrets must be `user:pass`, JSON {username,password}, or paired with a username',
  )
}

function headersRecord(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {}
  headers.forEach((value, key) => {
    result[key] = value
  })
  return result
}

/** The B′ local vault provider. All mutating methods are synchronous/atomic. */
export class LocalVaultProvider {
  readonly storePath: string

  readonly #now: () => number
  readonly #fetchImpl: typeof fetch
  readonly #probeIntervalMs: number
  readonly #maxProxyBytes: number

  #data: VaultStoreData | undefined
  #kek: Buffer | undefined
  #salt: Buffer | undefined
  #baseline: FileBaseline | undefined
  #probeTimer: ReturnType<typeof setInterval> | undefined
  #readProbeDetections = 0

  constructor(options: LocalVaultProviderOptions = {}) {
    this.storePath =
      options.storePath ?? path.join(resolveHome(options.home), 'vault', 'store.enc')
    this.#now = options.now ?? Date.now
    this.#fetchImpl =
      options.fetch ?? ((input, init) => globalThis.fetch(input, init))
    this.#probeIntervalMs = options.readProbeIntervalMs ?? DEFAULT_PROBE_MS
    this.#maxProxyBytes = options.maxProxyResponseBytes ?? DEFAULT_MAX_PROXY_BYTES
  }

  get isUnlocked(): boolean {
    return this.#data !== undefined && this.#kek !== undefined
  }

  /** Alias kept for the docs/21 interface wording. */
  get isOpen(): boolean {
    return this.isUnlocked
  }

  get readProbeDetections(): number {
    return this.#readProbeDetections
  }

  // -------------------------------------------------------------------------
  // lifecycle
  // -------------------------------------------------------------------------

  /**
   * Derive the KEK and load the encrypted blob. A missing store is initialized
   * with a fresh salt under this passphrase. A wrong passphrase is an AEAD
   * failure and leaves the provider locked.
   */
  unlock(passphrase: string): void {
    if (typeof passphrase !== 'string' || passphrase.length === 0) {
      invalid('passphrase must be a non-empty string')
    }
    if (this.isUnlocked) {
      throw new VaultError('VAULT_ALREADY_UNLOCKED', 'vault is already unlocked')
    }

    let file: Buffer | undefined
    let salt: Buffer
    let kek: Buffer
    let data: VaultStoreData

    try {
      file = readFileSync(this.storePath)
    } catch (error) {
      if (!isRecord(error) || error.code !== 'ENOENT') {
        throw new VaultError('VAULT_IO_ERROR', 'vault store cannot be read')
      }
    }

    if (file === undefined) {
      salt = newSalt()
      kek = deriveKek(passphrase, salt)
      data = emptyStore()
    } else {
      let envelope: unknown
      try {
        envelope = JSON.parse(file.toString('utf8'))
      } catch {
        throw new VaultError('VAULT_IO_ERROR', 'vault store envelope is not JSON')
      }
      if (!isVaultStoreFile(envelope)) {
        throw new VaultError('VAULT_IO_ERROR', 'vault store envelope has an unsupported shape')
      }
      salt = saltFromFile(envelope)
      kek = deriveKek(passphrase, salt)
      try {
        data = parseData(decryptStore(envelope, kek))
      } catch (error) {
        zeroizeBuffer(kek)
        if (error instanceof VaultError) throw error
        throw new VaultError(
          'VAULT_BAD_PASSPHRASE',
          'vault store could not be decrypted (wrong passphrase or corrupted blob)',
        )
      }
    }

    this.#salt = salt
    this.#kek = kek
    this.#data = data
    this.#recordAudit('vault.unlock', 'vault', 'store.enc', {
      initialized: file === undefined,
    })
    this.#persist()
    this.#startProbe()
  }

  /** Zeroize the KEK and drop the decrypted store; safe to call when locked. */
  lock(): void {
    this.#stopProbe()
    if (!this.isUnlocked) {
      this.#data = undefined
      this.#kek = undefined
      this.#salt = undefined
      this.#baseline = undefined
      return
    }
    try {
      this.#recordAudit('vault.lock', 'vault', 'store.enc', {})
      this.#persist()
    } finally {
      this.#kek = zeroizeBuffer(this.#kek)
      this.#salt = undefined
      this.#data = undefined
      this.#baseline = undefined
    }
  }

  /** Lock (best effort) and stop timers. */
  close(): void {
    try {
      this.lock()
    } finally {
      this.#stopProbe()
    }
  }

  // -------------------------------------------------------------------------
  // credentials
  // -------------------------------------------------------------------------

  /** Store or replace one credential. The ref is the vault-internal key. */
  put(ref: string, secret: string, meta: VaultCredentialMeta): VaultCredentialSummary {
    const data = this.#requireUnlocked()
    if (typeof ref !== 'string' || ref.length === 0) invalid('credential ref must be non-empty')
    if (typeof secret !== 'string' || secret.length === 0) {
      invalid('credential secret must be a non-empty string')
    }
    if (!isRecord(meta) || !isKind(meta.kind)) {
      invalid('credential meta.kind must be one of high|low|token')
    }
    const at = this.#at()
    const existing = data.credentials[ref]
    const credential: StoredCredential = {
      ref,
      secret,
      kind: meta.kind,
      ...(meta.note === undefined ? {} : { note: meta.note }),
      createdAt: existing?.createdAt ?? at,
      updatedAt: at,
    }
    data.credentials[ref] = credential
    this.#recordAudit(existing === undefined ? 'vault.put' : 'vault.put.rotate', 'vault', `credential:${ref}`, {
      kind: credential.kind,
    })
    this.#persist()
    return this.#summary(credential)
  }

  /** Metadata only: the secret is never returned by `list()`. */
  list(): VaultCredentialSummary[] {
    const data = this.#requireUnlocked()
    return Object.values(data.credentials)
      .map((credential) => this.#summary(credential))
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.ref.localeCompare(b.ref))
  }

  // -------------------------------------------------------------------------
  // grants
  // -------------------------------------------------------------------------

  /** Issue a vault-side capability bound to one attempt. */
  issue(ref: string, request: IssueVaultGrantRequest): VaultGrantRecord {
    const data = this.#requireUnlocked()
    if (typeof ref !== 'string' || ref.length === 0) invalid('credential ref must be non-empty')
    if (!isRecord(request)) invalid('issue request must be an object')
    if (data.credentials[ref] === undefined) {
      throw new VaultError('VAULT_CREDENTIAL_NOT_FOUND', 'credential ref does not exist', { ref })
    }
    if (typeof request.subject !== 'string' || request.subject.length === 0) {
      invalid('grant subject must be a non-empty string')
    }
    if (!Number.isInteger(request.uses) || request.uses < 1) {
      invalid('grant uses must be a positive integer')
    }
    const attempt = attemptIdSchema.safeParse(request.attemptId)
    if (!attempt.success) invalid('grant attemptId is not a valid AttemptId')
    const expiresAt = this.#expiry(request.expiresAt)

    const grant: StoredGrant = {
      grantId: newGrantId(),
      ref,
      subject: request.subject,
      scope: request.scope ?? null,
      attemptId: attempt.data,
      maxUses: request.uses,
      usesRemaining: request.uses,
      issuedAt: this.#at(),
      expiresAt,
      status: 'active',
    }
    data.grants[grant.grantId] = grant
    this.#recordAudit('vault.grant.issue', grant.subject, `grant:${grant.grantId}`, {
      ref,
      attemptId: grant.attemptId,
      uses: grant.maxUses,
      expiresAt: grant.expiresAt,
    })
    this.#persist()
    return { ...grant }
  }

  /**
   * Atomically consume one use and return the delivered secret.
   *
   * The check-and-decrement happens in one synchronous step; there is no
   * read-then-write gap a second caller could slip into.
   */
  consume(grantId: GrantId, attemptId: AttemptId): ConsumedGrant {
    const data = this.#requireUnlocked()
    const grant = this.#readGrant(data, grantId)
    const attempt = attemptIdSchema.safeParse(attemptId)
    if (!attempt.success) invalid('consume attemptId is not a valid AttemptId')
    if (grant === undefined) {
      this.#denyConsume(grantId, undefined, 'VAULT_GRANT_NOT_FOUND', 'grant does not exist')
    }
    const failure = this.#consumeFailure(grant, attempt.data)
    if (failure !== undefined) {
      this.#denyConsume(grantId, grant, failure.code, failure.message)
    }

    grant.usesRemaining -= 1
    grant.status = grant.usesRemaining <= 0 ? 'exhausted' : 'active'
    const credential = data.credentials[grant.ref]
    if (credential === undefined) {
      this.#denyConsume(
        grantId,
        grant,
        'VAULT_CREDENTIAL_NOT_FOUND',
        'credential backing the grant no longer exists',
      )
    }
    this.#recordAudit('vault.grant.consume', grant.subject, `grant:${grantId}`, {
      ref: grant.ref,
      attemptId: grant.attemptId,
      usesRemaining: grant.usesRemaining,
      status: grant.status,
    })
    this.#persist()
    return {
      grant: { ...grant },
      ref: grant.ref,
      secret: credential.secret,
      meta: {
        kind: credential.kind,
        ...(credential.note === undefined ? {} : { note: credential.note }),
      },
    }
  }

  /** Revoke an active grant; non-active grants are a no-op with an audit row. */
  revoke(grantId: GrantId, reason?: string): VaultGrantRecord {
    const data = this.#requireUnlocked()
    const grant = this.#readGrant(data, grantId)
    if (grant === undefined) {
      this.#recordAudit('vault.grant.revoke.deny', 'unknown', `grant:${grantId}`, {
        code: 'VAULT_GRANT_NOT_FOUND',
      })
      this.#persist()
      throw new VaultError('VAULT_GRANT_NOT_FOUND', 'grant does not exist', { grantId })
    }
    if (grant.status === 'active') {
      grant.status = 'revoked'
      grant.revokedAt = this.#at()
      if (reason !== undefined) grant.revokeReason = reason
    }
    this.#recordAudit('vault.grant.revoke', grant.subject, `grant:${grantId}`, {
      status: grant.status,
      reason: reason ?? null,
    })
    this.#persist()
    return { ...grant }
  }

  /** Grants are observable metadata (no secrets). */
  listGrants(ref?: string): VaultGrantRecord[] {
    const data = this.#requireUnlocked()
    return Object.values(data.grants)
      .filter((grant) => ref === undefined || grant.ref === ref)
      .map((grant) => ({ ...grant }))
      .sort((a, b) => a.issuedAt.localeCompare(b.issuedAt))
  }

  // -------------------------------------------------------------------------
  // proxy / fill
  // -------------------------------------------------------------------------

  /**
   * Execute a capability on the caller's behalf.
   *
   * - `http_basic`: the vault performs the request; on timeout/network error the
   *   use is **not** refunded and the result is flagged `uncertainSideEffect`.
   * - `fill`: returns a one-time value to control, only for `kind=low`.
   */
  async useProxy(
    ref: string,
    operation: VaultProxyOperation,
    call: VaultHttpBasicProxyCall | VaultFillProxyCall,
  ): Promise<VaultProxyResult> {
    this.#requireUnlocked()
    if (operation !== 'http_basic' && operation !== 'fill') {
      invalid(`unsupported vault proxy operation: ${String(operation)}`)
    }
    const data = this.#requireUnlocked()
    const credential = data.credentials[ref]
    if (credential === undefined) {
      throw new VaultError('VAULT_CREDENTIAL_NOT_FOUND', 'credential ref does not exist', { ref })
    }
    const grant = this.#readGrant(data, call.grantId)
    if (grant === undefined) {
      throw new VaultError('VAULT_GRANT_NOT_FOUND', 'grant does not exist', {
        grantId: call.grantId,
      })
    }
    if (grant.ref !== ref) {
      throw new VaultError('VAULT_GRANT_REF_MISMATCH', 'grant is bound to a different credential', {
        grantId: call.grantId,
        ref,
      })
    }
    if (operation === 'fill' && credential.kind !== 'low') {
      throw new VaultError(
        'VAULT_FILL_NOT_ALLOWED',
        'fill delivery is limited to low-sensitivity credentials; use proxy for high/token',
        { ref, kind: credential.kind },
      )
    }

    if (operation === 'fill') {
      // Validate the attempt before touching uses; consume() is the atomic gate.
      const consumed = this.consume(call.grantId, call.attemptId)
      this.#recordAudit('vault.fill', consumed.grant.subject, `credential:${ref}`, {
        field: (call as VaultFillProxyCall).field ?? null,
        usesRemaining: consumed.grant.usesRemaining,
      })
      this.#persist()
      return { ok: true, uncertainSideEffect: false, value: consumed.secret }
    }

    const httpCall = call as VaultHttpBasicProxyCall
    if (typeof httpCall.url !== 'string' || httpCall.url.length === 0) {
      invalid('http_basic url must be a non-empty string')
    }
    const basic = basicCredentials(credential.secret, httpCall.username)
    const authorization = `Basic ${Buffer.from(
      `${basic.username}:${basic.password}`,
      'utf8',
    ).toString('base64')}`
    const timeoutMs =
      httpCall.timeoutMs !== undefined && Number.isFinite(httpCall.timeoutMs)
        ? Math.max(1, httpCall.timeoutMs)
        : DEFAULT_PROXY_TIMEOUT_MS

    // Consume before the side effect: a request may be delivered even if the
    // response is never observed, so uses are never refunded.
    const consumed = this.consume(call.grantId, call.attemptId)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    let response: Response
    try {
      response = await this.#fetchImpl(httpCall.url, {
        method: httpCall.method ?? 'POST',
        headers: {
          ...(httpCall.headers ?? {}),
          authorization,
        },
        ...(httpCall.body === undefined ? {} : { body: httpCall.body }),
        signal: controller.signal,
      })
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.#recordAudit(
        'vault.proxy.uncertain',
        consumed.grant.subject,
        `credential:${ref}`,
        {
          method: httpCall.method ?? 'POST',
          host: safeHost(httpCall.url),
          error: message,
          note: 'request may have reached the target; use not refunded',
        },
      )
      this.#persistIfUnlocked()
      return {
        ok: false,
        uncertainSideEffect: true,
        error: `proxy request failed or timed out: ${message}`,
      }
    } finally {
      clearTimeout(timer)
    }

    let body: string | undefined
    try {
      body = (await response.text()).slice(0, this.#maxProxyBytes)
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error)
      this.#recordAudit('vault.proxy', consumed.grant.subject, `credential:${ref}`, {
        method: httpCall.method ?? 'POST',
        host: safeHost(httpCall.url),
        status: response.status,
        error: `response body unreadable: ${message}`,
      })
      this.#persistIfUnlocked()
      return {
        ok: false,
        uncertainSideEffect: false,
        status: response.status,
        error: `response body unreadable: ${message}`,
      }
    }

    this.#recordAudit('vault.proxy', consumed.grant.subject, `credential:${ref}`, {
      method: httpCall.method ?? 'POST',
      host: safeHost(httpCall.url),
      status: response.status,
      ok: response.ok,
      usesRemaining: consumed.grant.usesRemaining,
    })
    this.#persistIfUnlocked()
    return {
      ok: response.ok,
      uncertainSideEffect: false,
      status: response.status,
      headers: headersRecord(response.headers),
      body,
    }
  }

  // -------------------------------------------------------------------------
  // audit / read probe
  // -------------------------------------------------------------------------

  /** Read audit rows from the encrypted store (newest first). */
  listAudit(filter: VaultAuditFilter = {}): VaultAuditEvent[] {
    const data = this.#requireUnlocked()
    const limit = filter.limit ?? 100
    if (!Number.isInteger(limit) || limit <= 0 || limit > 1000) {
      invalid('audit limit must be an integer in 1..1000')
    }
    return data.audit
      .filter(
        (event) =>
          (filter.action === undefined || event.action === filter.action) &&
          (filter.subject === undefined || event.subject === filter.subject),
      )
      .slice(-limit)
      .reverse()
      .map((event) => ({ ...event }))
  }

  /** Metrics for the API status endpoint. */
  status(): { credentialCount: number; activeGrants: number; readProbeDetections: number } {
    const data = this.#requireUnlocked()
    return {
      credentialCount: Object.keys(data.credentials).length,
      activeGrants: Object.values(data.grants).filter((grant) => grant.status === 'active')
        .length,
      readProbeDetections: this.#readProbeDetections,
    }
  }

  /**
   * Compare the current `store.enc` stat with the post-write baseline.
   *
   * Detection only: an external same-UID reader may already have copied the
   * ciphertext, and this method never claims to have prevented that.
   */
  checkReadProbe(): ReadProbeReport {
    this.#requireUnlocked()
    let current: FileBaseline
    try {
      current = this.#statBaseline()
    } catch {
      return { detected: false, detections: this.#readProbeDetections, changed: [] }
    }
    const baseline = this.#baseline
    if (baseline === undefined) {
      this.#baseline = current
      return { detected: false, detections: this.#readProbeDetections, changed: [] }
    }

    const changed: string[] = []
    if (current.mtimeMs !== baseline.mtimeMs) changed.push('mtime')
    if (current.atimeMs !== baseline.atimeMs) changed.push('atime')
    if (current.size !== baseline.size) changed.push('size')
    if (current.ino !== baseline.ino) changed.push('inode')
    if (changed.length === 0) {
      return { detected: false, detections: this.#readProbeDetections, changed: [] }
    }

    this.#readProbeDetections += 1
    this.#recordAudit('credential.read_attempt', 'vault', 'store.enc', {
      changed,
      detections: this.#readProbeDetections,
      note: 'detection only; a same-UID process can read the ciphertext and the vault cannot prevent it',
    })
    try {
      this.#persist()
    } catch {
      // The detection is best-effort; never break the caller over it.
      this.#baseline = current
    }
    return { detected: true, detections: this.#readProbeDetections, changed }
  }

  // -------------------------------------------------------------------------
  // internals
  // -------------------------------------------------------------------------

  #requireUnlocked(): VaultStoreData {
    if (this.#data === undefined || this.#kek === undefined) {
      throw new VaultError('VAULT_LOCKED', 'vault is locked')
    }
    return this.#data
  }

  #at(): string {
    return new Date(this.#now()).toISOString()
  }

  #expiry(value: string | Date): string {
    const millis = value instanceof Date ? value.getTime() : Date.parse(value)
    if (!Number.isFinite(millis)) invalid('grant expiresAt is not a valid timestamp')
    return new Date(millis).toISOString()
  }

  #summary(credential: StoredCredential): VaultCredentialSummary {
    return {
      ref: credential.ref,
      kind: credential.kind,
      ...(credential.note === undefined ? {} : { note: credential.note }),
      createdAt: credential.createdAt,
      updatedAt: credential.updatedAt,
    }
  }

  #readGrant(data: VaultStoreData, grantId: GrantId): StoredGrant | undefined {
    return data.grants[grantId]
  }

  #consumeFailure(
    grant: StoredGrant,
    attemptId: AttemptId,
  ): { code: VaultError['code']; message: string } | undefined {
    if (grant.status === 'revoked') {
      return { code: 'VAULT_GRANT_REVOKED', message: 'grant has been revoked' }
    }
    if (grant.expiresAt <= this.#at()) {
      return { code: 'VAULT_GRANT_EXPIRED', message: 'grant has expired' }
    }
    if (grant.status === 'exhausted' || grant.usesRemaining <= 0) {
      return { code: 'VAULT_GRANT_EXHAUSTED', message: 'grant has no uses remaining' }
    }
    if (grant.attemptId !== attemptId) {
      return { code: 'VAULT_GRANT_ATTEMPT_MISMATCH', message: 'grant is bound to a different attempt' }
    }
    if (grant.status !== 'active') {
      return { code: 'VAULT_GRANT_NOT_CONSUMABLE', message: 'grant is not consumable' }
    }
    return undefined
  }

  #denyConsume(
    grantId: GrantId,
    grant: StoredGrant | undefined,
    code: VaultError['code'],
    message: string,
  ): never {
    this.#recordAudit('vault.grant.consume.deny', grant?.subject ?? 'unknown', `grant:${grantId}`, {
      code,
      reason: message,
    })
    this.#persist()
    throw new VaultError(code, message, { grantId })
  }

  #recordAudit(action: string, actor: string, subject: string, detail: unknown): void {
    const data = this.#data
    if (data === undefined) return
    data.audit.push({ at: this.#at(), action, actor, subject, detail })
    if (data.audit.length > AUDIT_CAP) data.audit.splice(0, data.audit.length - AUDIT_CAP)
  }

  /** Encrypt and atomically replace the store blob. */
  #persist(): void {
    const data = this.#data
    const kek = this.#kek
    const salt = this.#salt
    if (data === undefined || kek === undefined || salt === undefined) {
      throw new VaultError('VAULT_LOCKED', 'vault is locked')
    }

    const envelope = encryptStore(JSON.stringify(data), kek, salt)
    const dir = path.dirname(this.storePath)
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${this.storePath}.tmp-${process.pid}-${Date.now()}`
    try {
      writeFileSync(tmp, JSON.stringify(envelope), { mode: 0o600 })
      const fd = openSync(tmp, 'r+')
      try {
        fsyncSync(fd)
      } finally {
        closeSync(fd)
      }
      renameSync(tmp, this.storePath)
      chmodSync(this.storePath, 0o600)
    } catch {
      throw new VaultError('VAULT_IO_ERROR', 'vault store could not be written')
    }
    this.#baseline = this.#statBaseline()
  }

  /** Persist only if still unlocked; async proxy callbacks must not throw on a race. */
  #persistIfUnlocked(): void {
    if (this.isUnlocked) this.#persist()
  }

  #statBaseline(): FileBaseline {
    const stat = statSync(this.storePath)
    return {
      mtimeMs: stat.mtimeMs,
      atimeMs: stat.atimeMs,
      size: stat.size,
      ino: stat.ino,
    }
  }

  #startProbe(): void {
    this.#stopProbe()
    if (this.#probeIntervalMs <= 0) return
    this.#baseline = this.#statBaseline()
    this.#probeTimer = setInterval(() => {
      try {
        this.checkReadProbe()
      } catch {
        // Locked between ticks or the file vanished; the next tick re-checks.
      }
    }, this.#probeIntervalMs)
    if (typeof this.#probeTimer === 'object' && 'unref' in this.#probeTimer) {
      this.#probeTimer.unref()
    }
  }

  #stopProbe(): void {
    if (this.#probeTimer !== undefined) {
      clearInterval(this.#probeTimer)
      this.#probeTimer = undefined
    }
  }
}

/** Audit-friendly host (never the full URL/query, which may carry tokens). */
function safeHost(url: string): string {
  try {
    return new URL(url).host
  } catch {
    return '<invalid-url>'
  }
}
