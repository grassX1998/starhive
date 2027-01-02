import { lstat, readdir, rm } from 'node:fs/promises'
import { join } from 'node:path'

import {
  accountLendResponseSchema,
  containsRefreshTokenField,
  isAccountSharedWithDevice,
  type AccountLendBody,
  type AccountLendResponse,
  type ErrorCode,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError, isBrokerDomainError } from '../shared/errors.js'
import {
  accountLeaseAgyGeminiDir,
  accountLeaseCodexAuthPath,
  accountLeaseDir,
  accountLeasesRootDir,
  assertValidAccountId,
  ensurePrivateDirNoFollow,
  readPrivateFileNoFollow,
  writePrivateFileNoFollow,
} from './store.js'
import {
  buildBorrowedCodexAuthJson,
  buildSanitizedAgyLendPayloadJson,
  parseAgyTokenJson,
  redactAccountSecrets,
  sha256Hex,
} from './tokenCodec.js'

/** Borrower 离线宽限缓存最小安全余量：codex >= 60m，agy >= 10m（agy CLI 拒绝 <5m）。 */
export const BORROWER_CODEX_GRACE_MIN_MS = 60 * 60 * 1000
export const BORROWER_AGY_GRACE_MIN_MS = 10 * 60 * 1000

/** Borrower 回合前租约续借阈值：codex < 6h 热覆写；agy < 38m 续借并平滑重建进程。 */
export const BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS = 6 * 60 * 60 * 1000
export const BORROWER_AGY_RESTART_THRESHOLD_MS = 38 * 60 * 1000

/** `account.lend` 单次 mTLS RPC 超时（覆盖 Host 端最长 24s 同步等待）。 */
export const ACCOUNT_LEND_RPC_TIMEOUT_MS = 30_000

/** 收到以下明确拒绝错误码时必须立刻 `unlent` 清理本地租约，严禁复用离线缓存。 */
const UNLENT_ON_ERROR_CODES = new Set<ErrorCode>([
  'NOT_ALLOWED',
  'ACCOUNT_DISABLED',
  'ACCOUNT_NOT_FOUND',
  'UNAUTHORIZED',
])

/** 仅以下传输级/临时不可达错误允许检查离线宽限缓存。 */
const OFFLINE_GRACE_ERROR_CODES = new Set<ErrorCode>([
  'BROKER_DISCONNECTED',
  'TIMEOUT',
  'SERVICE_UNAVAILABLE',
  'RENEW_IN_PROGRESS',
  'RENEW_TRANSIENT_FAILED',
])

export interface AccountLeasePeerTransport {
  isOnline?(deviceId: string): boolean
  ensureConnected?(deviceId: string, timeoutMs?: number): Promise<boolean>
  requestLend(
    hostDeviceId: string,
    body: AccountLendBody,
    timeoutMs: number,
  ): Promise<AccountLendResponse>
}

export interface StoredAccountLeaseMeta {
  accountId: string
  engine: SubscriptionAccountEngine
  hostDeviceId: string
  expiresAtMs: number
  lentAtMs: number
  generation: number
  accessTokenHash?: string
  accountEmail?: string
  identityFingerprint?: string
}

export interface MaterializedAccountLease extends StoredAccountLeaseMeta {
  agyGeminiDir?: string
  codexAuthJsonPath?: string
  fromOfflineGraceCache: boolean
}

export interface EnsureAccountLeaseOptions {
  forceRefresh?: boolean
  rejectedTokenHash?: string
  minValidMs?: number
}

export interface AccountLeaseClientOptions {
  root: string
  selfDeviceId: string
  getPeerTransport: () => AccountLeasePeerTransport | null
  lendTimeoutMs?: number
  connectWaitMs?: number
  now?: () => number
  logger?: Logger
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function leaseMetaPath(root: string, accountId: string): string {
  return join(accountLeaseDir(root, accountId), 'lease.json')
}

function leaseAgyTokenPath(root: string, accountId: string): string {
  return join(accountLeaseAgyGeminiDir(root, accountId), 'antigravity-cli', 'antigravity-oauth-token')
}

function parseLeaseMeta(raw: string | null): StoredAccountLeaseMeta | null {
  if (raw === null) return null
  try {
    const parsed: unknown = JSON.parse(raw)
    if (!isRecord(parsed)) return null
    const accountId = parsed.accountId
    const engine = parsed.engine
    const hostDeviceId = parsed.hostDeviceId
    const expiresAtMs = parsed.expiresAtMs
    const lentAtMs = parsed.lentAtMs
    const generation = parsed.generation
    if (
      typeof accountId !== 'string' ||
      (engine !== 'agy' && engine !== 'codex') ||
      typeof hostDeviceId !== 'string' ||
      typeof expiresAtMs !== 'number' ||
      typeof lentAtMs !== 'number' ||
      typeof generation !== 'number'
    ) {
      return null
    }
    return {
      accountId,
      engine,
      hostDeviceId,
      expiresAtMs,
      lentAtMs,
      generation,
      ...(typeof parsed.accessTokenHash === 'string'
        ? { accessTokenHash: parsed.accessTokenHash }
        : {}),
      ...(typeof parsed.accountEmail === 'string' ? { accountEmail: parsed.accountEmail } : {}),
      ...(typeof parsed.identityFingerprint === 'string'
        ? { identityFingerprint: parsed.identityFingerprint }
        : {}),
    }
  } catch {
    return null
  }
}

/**
 * Borrower 侧跨机短期租约管理器：
 * - 将借回的短期凭据落地至 `<root>/state/account-leases/<id>/`（0600 + 防 symlink）；
 * - codex 强制写入占位 `refresh_token = "lent-by-starhive-host"`，agy 严格二次剥离 `refresh_token`；
 * - 取消共享 / 禁用 / 吊销 / `NOT_ALLOWED` / `UNAUTHORIZED` 立刻物理 `unlent` 清理；
 * - Host 传输层临时离线（非拒绝、非 `rejectedTokenHash`）时在安全余量内复用本地缓存（codex >=60m / agy >=10m）。
 */
export class AccountLeaseClient {
  private readonly root: string
  private readonly selfDeviceId: string
  private readonly getPeerTransport: () => AccountLeasePeerTransport | null
  private readonly lendTimeoutMs: number
  private readonly connectWaitMs: number
  private readonly now: () => number
  private readonly logger: Logger

  private readonly leases = new Map<string, StoredAccountLeaseMeta>()
  private readonly inFlight = new Map<string, Promise<MaterializedAccountLease>>()

  constructor(options: AccountLeaseClientOptions) {
    this.root = options.root
    this.selfDeviceId = options.selfDeviceId
    this.getPeerTransport = options.getPeerTransport
    this.lendTimeoutMs = options.lendTimeoutMs ?? ACCOUNT_LEND_RPC_TIMEOUT_MS
    this.connectWaitMs = options.connectWaitMs ?? 1_500
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? silentLogger
  }

  /** 确保本机持有目标远端账号的有效短期租约，必要时经 :8445 mTLS 向 Host 借用。 */
  async ensureLease(
    account: SubscriptionAccountConfig,
    options: EnsureAccountLeaseOptions = {},
  ): Promise<MaterializedAccountLease> {
    assertValidAccountId(account.id)
    if (!account.enabled) {
      await this.unlent(account.id, 'disabled')
      throw new BrokerRequestError('ACCOUNT_DISABLED', `账号 ${account.id} 已停用`)
    }
    if (!isAccountSharedWithDevice(account, this.selfDeviceId)) {
      await this.unlent(account.id, 'unshared')
      throw new BrokerRequestError('NOT_ALLOWED', `当前设备无权借用账号 ${account.id}`)
    }
    if (account.hostDeviceId === this.selfDeviceId) {
      throw new BrokerRequestError('BAD_REQUEST', `账号 ${account.id} 归属本机，无需跨机借用`)
    }

    const nowMs = this.now()
    const freshThreshold = Math.max(
      account.engine === 'codex'
        ? BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS
        : BORROWER_AGY_RESTART_THRESHOLD_MS,
      options.minValidMs ?? 0,
    )

    if (options.forceRefresh !== true && options.rejectedTokenHash === undefined) {
      const cached = await this.readValidLocalLease(account, freshThreshold, nowMs)
      if (cached !== null) return cached
    }

    const key =
      options.rejectedTokenHash !== undefined
        ? `${account.id}:rej:${options.rejectedTokenHash}`
        : account.id
    const existing = this.inFlight.get(key)
    if (existing !== undefined) return existing

    const task = this.fetchAndPersistLease(account, options).finally(() => {
      if (this.inFlight.get(key) === task) {
        this.inFlight.delete(key)
      }
    })
    this.inFlight.set(key, task)
    return task
  }

  /** 读取内存或磁盘上的本地租约元数据（不触发网络请求）。 */
  async getLocalLease(accountId: string): Promise<StoredAccountLeaseMeta | null> {
    assertValidAccountId(accountId)
    const mem = this.leases.get(accountId)
    if (mem !== undefined) return mem
    const raw = await readPrivateFileNoFollow(
      accountLeasesRootDir(this.root),
      leaseMetaPath(this.root, accountId),
    ).catch(() => null)
    const parsed = parseLeaseMeta(raw)
    if (parsed !== null) this.leases.set(accountId, parsed)
    return parsed
  }

  /** 纯内存检查本地是否持有处于安全宽限期内的远端租约（供调度器同步择优，零磁盘 I/O）。 */
  hasCachedGraceLeaseSync(account: SubscriptionAccountConfig, nowMs = this.now()): boolean {
    const meta = this.leases.get(account.id)
    if (meta === undefined) return false
    if (meta.hostDeviceId !== account.hostDeviceId || meta.engine !== account.engine) return false
    const graceMinMs =
      account.engine === 'codex' ? BORROWER_CODEX_GRACE_MIN_MS : BORROWER_AGY_GRACE_MIN_MS
    return meta.expiresAtMs - nowMs >= graceMinMs
  }

  /** 立刻物理删除本地租约目录与内存缓存（unlent）。 */
  async unlent(accountId: string, reason?: string): Promise<boolean> {
    const validId = assertValidAccountId(accountId)
    const hadMem = this.leases.delete(validId)
    const dir = accountLeaseDir(this.root, validId)
    const st = await lstat(dir).catch(() => null)
    if (st === null) return hadMem
    await rm(dir, { recursive: true, force: true })
    this.logger.info(
      `unlent local account lease ${validId}${reason !== undefined ? ` (reason=${reason})` : ''}`,
    )
    return true
  }

  /**
   * 对账本地全部租约与最新 NS2 `accounts[]`：
   * 凡被删除、禁用、不再共享给本机、或宿主机已变更为本机的账号，立刻物理 `unlent`。
   */
  async reconcileWithAccounts(accounts: readonly SubscriptionAccountConfig[]): Promise<string[]> {
    const byId = new Map(accounts.map(item => [item.id, item]))
    const candidateIds = new Set<string>(this.leases.keys())
    const entries = await readdir(accountLeasesRootDir(this.root), { withFileTypes: true }).catch(
      () => [],
    )
    for (const entry of entries) {
      if (entry.isDirectory()) candidateIds.add(entry.name)
    }

    const cleaned: string[] = []
    for (const id of candidateIds) {
      let validId: string
      try {
        validId = assertValidAccountId(id)
      } catch {
        continue
      }
      const account = byId.get(validId)
      const localLease = await this.getLocalLease(validId).catch(() => null)
      const shouldClean =
        account === undefined ||
        !account.enabled ||
        account.hostDeviceId === this.selfDeviceId ||
        !isAccountSharedWithDevice(account, this.selfDeviceId) ||
        (localLease !== null &&
          (localLease.hostDeviceId !== account.hostDeviceId ||
            localLease.engine !== account.engine))
      if (shouldClean) {
        const reason =
          account === undefined
            ? 'deleted'
            : !account.enabled
              ? 'disabled'
              : !isAccountSharedWithDevice(account, this.selfDeviceId)
                ? 'unshared'
                : 'host_changed'
        if (await this.unlent(validId, reason)) {
          cleaned.push(validId)
        }
      }
    }
    return cleaned
  }

  /** 当某台 Host 设备被吊销时，立即清理来自该 Host 的全部本地租约。 */
  async unlentByHostDevice(hostDeviceId: string): Promise<string[]> {
    const candidateIds = new Set<string>(this.leases.keys())
    const entries = await readdir(accountLeasesRootDir(this.root), { withFileTypes: true }).catch(
      () => [],
    )
    for (const entry of entries) {
      if (entry.isDirectory()) candidateIds.add(entry.name)
    }
    const cleaned: string[] = []
    for (const id of candidateIds) {
      try {
        const lease = await this.getLocalLease(id)
        if (lease?.hostDeviceId === hostDeviceId) {
          if (await this.unlent(id, 'host_revoked')) cleaned.push(id)
        }
      } catch {
        // ignore invalid directory name
      }
    }
    return cleaned
  }

  private async fetchAndPersistLease(
    account: SubscriptionAccountConfig,
    options: EnsureAccountLeaseOptions,
  ): Promise<MaterializedAccountLease> {
    const transport = this.getPeerTransport()
    const attemptFallback = async (cause: Error): Promise<MaterializedAccountLease> => {
      if (options.rejectedTokenHash !== undefined) throw cause
      const graceMinMs =
        account.engine === 'codex' ? BORROWER_CODEX_GRACE_MIN_MS : BORROWER_AGY_GRACE_MIN_MS
      const cached = await this.readValidLocalLease(account, graceMinMs, this.now())
      if (cached !== null) {
        const remainMin = Math.max(0, Math.floor((cached.expiresAtMs - this.now()) / 60_000))
        this.logger.warn(
          `host ${account.hostDeviceId} unreachable for account ${account.id}; using offline grace lease (${remainMin}m remaining)`,
        )
        return { ...cached, fromOfflineGraceCache: true }
      }
      throw cause
    }

    if (transport === null) {
      return attemptFallback(
        new BrokerRequestError(
          'BROKER_DISCONNECTED',
          `peer transport unavailable to reach host ${account.hostDeviceId}`,
        ),
      )
    }

    if (transport.isOnline !== undefined && !transport.isOnline(account.hostDeviceId)) {
      const connected =
        transport.ensureConnected !== undefined
          ? await transport.ensureConnected(account.hostDeviceId, this.connectWaitMs).catch(() => false)
          : false
      if (!connected) {
        return attemptFallback(
          new BrokerRequestError(
            'BROKER_DISCONNECTED',
            `host ${account.hostDeviceId} is offline`,
          ),
        )
      }
    }

    const reqBody: AccountLendBody = {
      accountId: account.id,
      engine: account.engine,
      ...(options.rejectedTokenHash !== undefined
        ? { rejectedTokenHash: options.rejectedTokenHash }
        : {}),
      ...(options.minValidMs !== undefined ? { minValidMs: options.minValidMs } : {}),
    }

    let rawResponse: AccountLendResponse
    try {
      rawResponse = await transport.requestLend(
        account.hostDeviceId,
        reqBody,
        this.lendTimeoutMs,
      )
    } catch (error) {
      if (isBrokerDomainError(error) && UNLENT_ON_ERROR_CODES.has(error.code)) {
        await this.unlent(account.id, error.code.toLowerCase())
        throw error
      }
      if (isBrokerDomainError(error) && OFFLINE_GRACE_ERROR_CODES.has(error.code)) {
        return attemptFallback(error)
      }
      throw error
    }

    const validated = accountLendResponseSchema.safeParse(rawResponse)
    if (!validated.success || validated.data.engine !== account.engine) {
      throw new BrokerRequestError(
        'BAD_REQUEST',
        `invalid account.lend response for ${account.id}`,
      )
    }

    return this.persistLeaseResponse(account, validated.data)
  }

  private async persistLeaseResponse(
    account: SubscriptionAccountConfig,
    response: AccountLendResponse,
  ): Promise<MaterializedAccountLease> {
    const leasesRoot = accountLeasesRootDir(this.root)
    const dir = accountLeaseDir(this.root, account.id)
    await ensurePrivateDirNoFollow(leasesRoot, dir)

    const prev = await this.getLocalLease(account.id).catch(() => null)
    const nextGeneration = (prev?.generation ?? 0) + 1
    const lentAtMs = this.now()
    let accessTokenHash: string | undefined
    let agyGeminiDir: string | undefined
    let codexAuthJsonPath: string | undefined

    if (response.engine === 'agy') {
      const parsed = parseAgyTokenJson(response.tokenPayloadJson)
      if (parsed === null) {
        throw new BrokerRequestError('BAD_REQUEST', `invalid agy token payload for ${account.id}`)
      }
      if (containsRefreshTokenField(parsed.rawObject)) {
        throw new BrokerRequestError(
          'BAD_REQUEST',
          `refused agy lease for ${account.id}: unexpected refresh_token field`,
        )
      }
      const sanitizedJson = buildSanitizedAgyLendPayloadJson(parsed.rawObject)
      const tokenPath = leaseAgyTokenPath(this.root, account.id)
      await writePrivateFileNoFollow(leasesRoot, tokenPath, `${sanitizedJson}\n`)
      if (parsed.accessToken !== undefined) accessTokenHash = sha256Hex(parsed.accessToken)
      agyGeminiDir = accountLeaseAgyGeminiDir(this.root, account.id)
    } else {
      const authJson = buildBorrowedCodexAuthJson(response.tokens)
      const authPath = accountLeaseCodexAuthPath(this.root, account.id)
      await writePrivateFileNoFollow(leasesRoot, authPath, authJson)
      accessTokenHash = sha256Hex(response.tokens.access_token)
      codexAuthJsonPath = authPath
    }

    const meta: StoredAccountLeaseMeta = {
      accountId: account.id,
      engine: account.engine,
      hostDeviceId: account.hostDeviceId,
      expiresAtMs: response.expiresAtMs,
      lentAtMs,
      generation: nextGeneration,
      ...(accessTokenHash !== undefined ? { accessTokenHash } : {}),
      ...(response.accountEmail !== undefined ? { accountEmail: response.accountEmail } : {}),
      ...(response.identityFingerprint !== undefined
        ? { identityFingerprint: response.identityFingerprint }
        : {}),
    }
    await writePrivateFileNoFollow(
      leasesRoot,
      leaseMetaPath(this.root, account.id),
      `${JSON.stringify(meta, null, 2)}\n`,
    )
    this.leases.set(account.id, meta)
    this.logger.debug(
      `persisted ${account.engine} lease for ${account.id} (gen=${nextGeneration}, waited=${response.waitedMs}ms)`,
    )

    return {
      ...meta,
      ...(agyGeminiDir !== undefined ? { agyGeminiDir } : {}),
      ...(codexAuthJsonPath !== undefined ? { codexAuthJsonPath } : {}),
      fromOfflineGraceCache: false,
    }
  }

  private async readValidLocalLease(
    account: SubscriptionAccountConfig,
    minRemainingMs: number,
    nowMs: number,
  ): Promise<MaterializedAccountLease | null> {
    const meta = await this.getLocalLease(account.id).catch(() => null)
    if (meta === null) return null
    if (meta.hostDeviceId !== account.hostDeviceId || meta.engine !== account.engine) return null
    if (meta.expiresAtMs - nowMs < minRemainingMs) return null

    const leasesRoot = accountLeasesRootDir(this.root)
    try {
      if (account.engine === 'agy') {
        const raw = await readPrivateFileNoFollow(leasesRoot, leaseAgyTokenPath(this.root, account.id))
        if (raw === null || raw.trim().length === 0) return null
        return {
          ...meta,
          agyGeminiDir: accountLeaseAgyGeminiDir(this.root, account.id),
          fromOfflineGraceCache: false,
        }
      }
      const authPath = accountLeaseCodexAuthPath(this.root, account.id)
      const raw = await readPrivateFileNoFollow(leasesRoot, authPath)
      if (raw === null || raw.trim().length === 0) return null
      return {
        ...meta,
        codexAuthJsonPath: authPath,
        fromOfflineGraceCache: false,
      }
    } catch (error) {
      this.logger.warn(
        `local lease validation failed for ${account.id}: ${redactAccountSecrets(String(error))}`,
      )
      return null
    }
  }
}
