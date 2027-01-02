import { readFile, rm } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import type {
  AccountLendResponse,
  AccountRuntimeSnapshot,
  SubscriptionAccountConfig,
  SubscriptionAccountEngine,
} from '@starhive/protocol'

import { KeyedLock } from '../chat/shared/keyed-lock.js'
import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  AGY_RENEW_CMD_TIMEOUT_MS,
  CODEX_RENEW_TIMEOUT_MS,
  defaultRunAgyRefreshCommand,
  defaultRunCodexRefreshCommand,
  raceWithTimeout,
  readHostAccountCredential,
  writeAtomicMode0600,
  type AgyRefreshCommandInput,
  type AgyRefreshCommandOutput,
  type CodexRefreshCommandInput,
  type CodexRefreshCommandOutput,
} from './refresherRunners.js'
import {
  accountAgyDir,
  accountDir,
  accountsRootDir,
  assertValidAccountId,
  ensurePrivateDirNoFollow,
  readPrivateFileNoFollow,
  resolveHostAccountCredentialLocation,
  writePrivateFileNoFollow,
} from './store.js'
import {
  createExpiredAgyTokenCopy,
  isPermanentAgyAuthError,
  isPermanentCodexAuthError,
  mergeAgyTokenJson,
  parseAgyTokenJson,
  parseCodexAuthJson,
  redactAccountSecrets,
  sha256Hex,
} from './tokenCodec.js'

export const AGY_MIN_VALID_MS = 42 * 60 * 1000
export const AGY_PRE_RENEW_MS = 51 * 60 * 1000
export const CODEX_MIN_VALID_MS = 60 * 60 * 1000
export const CODEX_PRE_RENEW_MS = 24 * 60 * 60 * 1000
export const LEND_WAIT_MAX_MS = 24_000
export const ACTIVE_LEND_WINDOW_MS = 4 * 60 * 60 * 1000
export const PRE_RENEW_MAX_CONCURRENCY = 2
export const PRE_RENEW_FAIL_BACKOFF_MIN_MS = 4 * 60 * 1000
export const PRE_RENEW_FAIL_BACKOFF_MAX_MS = 6 * 60 * 1000
export const PRE_RENEW_POLL_INTERVAL_MS = 60_000

export interface HostAccountRefresherOptions {
  root: string
  home?: string
  selfDeviceId: string
  getAccounts: () => readonly SubscriptionAccountConfig[]
  resolveBinPath: (engine: SubscriptionAccountEngine) => string | null
  getProxyEnv?: () => Promise<Record<string, string>>
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  runAgyRefresh?: (input: AgyRefreshCommandInput) => Promise<AgyRefreshCommandOutput>
  runCodexRefresh?: (input: CodexRefreshCommandInput) => Promise<CodexRefreshCommandOutput>
  lendWaitMaxMs?: number
  agyCmdTimeoutMs?: number
  codexCmdTimeoutMs?: number
  preRenewPollIntervalMs?: number
  now?: () => number
  random?: () => number
  logger?: Logger
}

export interface LendRequestOptions {
  rejectedTokenHash?: string
  minValidMs?: number
}

interface PermanentCircuitState {
  reason: string
  /** 熔断时宿主机正式凭据文件的内容哈希；宿主机重登更新文件后自动复位熔断。 */
  credentialDigest: string
  failedAtMs: number
}

interface RefreshOutcome {
  ok: true
  expiresAtMs: number
}

/**
 * Host 单主串行刷新器：
 * - 单飞去重（`inFlightRefresh`）+ 最长同步等待 24s；
 * - `agy` 副本过期法（`.renewing` 临时目录改 `expiry=1970` + `agy models` 再原子 merge，严禁硬编码 Client Secret）；
 * - `codex` `KeyedLock` 串行保护 + 轻量 `codex app-server` `account/read { refreshToken: true }`；
 * - 永久失效（`saved token invalid` / `invalid_grant` / `refresh_token_expired` / 401）熔断防无限重试；
 * - 后台活跃预续期仅扫描近 4h 被借用过的账号（最大并发 2，失败退避 5m±1m，无活跃共享零唤醒）。
 */
export class HostAccountRefresher {
  private readonly root: string
  private readonly home: string | undefined
  private readonly selfDeviceId: string
  private readonly getAccounts: () => readonly SubscriptionAccountConfig[]
  private readonly resolveBinPath: (engine: SubscriptionAccountEngine) => string | null
  private readonly getProxyEnv: () => Promise<Record<string, string>>
  private readonly baseEnv: Readonly<NodeJS.ProcessEnv> | undefined
  private readonly runAgyRefresh: (input: AgyRefreshCommandInput) => Promise<AgyRefreshCommandOutput>
  private readonly runCodexRefresh: (
    input: CodexRefreshCommandInput,
  ) => Promise<CodexRefreshCommandOutput>
  private readonly lendWaitMaxMs: number
  private readonly agyCmdTimeoutMs: number
  private readonly codexCmdTimeoutMs: number
  private readonly preRenewPollIntervalMs: number
  private readonly now: () => number
  private readonly random: () => number
  private readonly logger: Logger

  private readonly fileLock = new KeyedLock()
  private readonly inFlightRefresh = new Map<string, Promise<RefreshOutcome>>()
  private readonly circuitBreakers = new Map<string, PermanentCircuitState>()
  private readonly recentlyLentAt = new Map<string, number>()
  private readonly preRenewBackoffUntil = new Map<string, number>()
  private preRenewTimer: NodeJS.Timeout | null = null
  private preRenewRunning = false

  constructor(options: HostAccountRefresherOptions) {
    this.root = options.root
    this.home = options.home
    this.selfDeviceId = options.selfDeviceId
    this.getAccounts = options.getAccounts
    this.resolveBinPath = options.resolveBinPath
    this.getProxyEnv = options.getProxyEnv ?? (async () => ({}))
    this.baseEnv = options.baseEnv
    this.runAgyRefresh = options.runAgyRefresh ?? defaultRunAgyRefreshCommand
    this.runCodexRefresh = options.runCodexRefresh ?? defaultRunCodexRefreshCommand
    this.lendWaitMaxMs = options.lendWaitMaxMs ?? LEND_WAIT_MAX_MS
    this.agyCmdTimeoutMs = options.agyCmdTimeoutMs ?? AGY_RENEW_CMD_TIMEOUT_MS
    this.codexCmdTimeoutMs = options.codexCmdTimeoutMs ?? CODEX_RENEW_TIMEOUT_MS
    this.preRenewPollIntervalMs = options.preRenewPollIntervalMs ?? PRE_RENEW_POLL_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? Math.random
    this.logger = options.logger ?? silentLogger
  }

  /** 启动后台活跃预续期定时器（仅对近 4h 被借用过的活跃账号工作，无活跃记录时零 I/O）。 */
  startPreRenew(): void {
    if (this.preRenewTimer !== null) return
    this.preRenewTimer = setInterval(() => {
      if (this.recentlyLentAt.size === 0) return
      void this.runPreRenewTick().catch(error => {
        this.logger.warn(`account pre-renew tick failed: ${redactAccountSecrets(String(error))}`)
      })
    }, this.preRenewPollIntervalMs)
    this.preRenewTimer.unref?.()
  }

  stopPreRenew(): void {
    if (this.preRenewTimer !== null) {
      clearInterval(this.preRenewTimer)
      this.preRenewTimer = null
    }
  }

  /** 宿主机重新登录指定账号后，主动复位熔断与退避状态。 */
  clearCircuitBreaker(accountId: string): void {
    this.circuitBreakers.delete(accountId)
    this.preRenewBackoffUntil.delete(accountId)
  }

  isCircuitBroken(accountId: string): boolean {
    return this.circuitBreakers.has(accountId)
  }

  /** 记录一次活跃借用（同时供单测或外部状态追踪使用）。 */
  markRecentlyLent(accountId: string, atMs = this.now()): void {
    this.recentlyLentAt.set(accountId, atMs)
  }

  /** 读取宿主机某账号的当前脱敏运行态快照（绝不返回 token）。 */
  async getHostAccountStatus(account: SubscriptionAccountConfig): Promise<AccountRuntimeSnapshot> {
    const nowMs = this.now()
    const breaker = this.circuitBreakers.get(account.id)
    const cred = await this.readHostCredential(account).catch(() => null)
    if (breaker !== undefined) {
      if (cred !== null && cred.rawDigest !== breaker.credentialDigest) {
        this.circuitBreakers.delete(account.id)
      } else {
        return {
          accountId: account.id,
          engine: account.engine,
          authState: 'expired',
          authError: redactAccountSecrets(breaker.reason).slice(0, 300),
          ...(account.accountEmail !== undefined ? { accountEmail: account.accountEmail } : {}),
          ...(account.identityFingerprint !== undefined
            ? { identityFingerprint: account.identityFingerprint }
            : {}),
          activeSessions: 0,
          updatedAtMs: nowMs,
        }
      }
    }
    if (cred === null) {
      return {
        accountId: account.id,
        engine: account.engine,
        authState: 'missing',
        authError: '宿主机未找到有效订阅凭据',
        ...(account.accountEmail !== undefined ? { accountEmail: account.accountEmail } : {}),
        ...(account.identityFingerprint !== undefined
          ? { identityFingerprint: account.identityFingerprint }
          : {}),
        activeSessions: 0,
        updatedAtMs: nowMs,
      }
    }
    const email = cred.accountEmail ?? account.accountEmail
    const fingerprint = cred.identityFingerprint ?? account.identityFingerprint
    return {
      accountId: account.id,
      engine: account.engine,
      authState: cred.expiresAtMs <= nowMs && !cred.hasRefreshToken ? 'expired' : 'ok',
      ...(email !== undefined ? { accountEmail: email } : {}),
      ...(fingerprint !== undefined ? { identityFingerprint: fingerprint } : {}),
      activeSessions: 0,
      updatedAtMs: nowMs,
    }
  }

  /**
   * Host 侧处理 `account.lend` 的核心闭环：
   * - 校验凭据存在性与熔断状态；
   * - 有效期内直接借出（零等待）；
   * - 不足阈值或命中 `rejectedTokenHash` 时走单飞刷新（最多同步等 24s）；
   * - 严格返回剥离 `refresh_token` 的短期 `AccountLendResponse`。
   */
  async lendAccount(
    account: SubscriptionAccountConfig,
    options: LendRequestOptions = {},
  ): Promise<AccountLendResponse> {
    assertValidAccountId(account.id)
    const startMs = this.now()
    this.markRecentlyLent(account.id, startMs)

    let cred = await this.readHostCredential(account)
    const breaker = this.circuitBreakers.get(account.id)
    if (breaker !== undefined) {
      if (cred !== null && cred.rawDigest !== breaker.credentialDigest) {
        this.circuitBreakers.delete(account.id)
      } else {
        throw new BrokerRequestError(
          'HOST_AUTH_EXPIRED',
          `宿主机账号 ${account.id} 登录已永久失效，请在宿主机重新登录：${breaker.reason}`,
        )
      }
    }

    if (cred === null) {
      throw new BrokerRequestError('HOST_AUTH_EXPIRED', `宿主机账号 ${account.id} 缺少有效 OAuth 凭据`)
    }

    const defaultMinValid = account.engine === 'agy' ? AGY_MIN_VALID_MS : CODEX_MIN_VALID_MS
    const requiredMinValid = Math.max(defaultMinValid, options.minValidMs ?? 0)
    const rejectedMatch =
      options.rejectedTokenHash !== undefined &&
      cred.accessTokenHash !== undefined &&
      cred.accessTokenHash === options.rejectedTokenHash
    const needsRefresh = rejectedMatch || cred.expiresAtMs - startMs < requiredMinValid

    if (needsRefresh) {
      const refreshPromise = this.triggerSingleFlightRefresh(account)
      await raceWithTimeout(refreshPromise, this.lendWaitMaxMs, () =>
        new BrokerRequestError(
          'RENEW_IN_PROGRESS',
          `宿主机账号 ${account.id} 正在刷新，超过 ${this.lendWaitMaxMs}ms 等待上限`,
        ),
      )
      cred = await this.readHostCredential(account)
      if (cred === null) {
        throw new BrokerRequestError('HOST_AUTH_EXPIRED', `宿主机账号 ${account.id} 刷新后凭据缺失`)
      }
      if (
        options.rejectedTokenHash !== undefined &&
        cred.accessTokenHash === options.rejectedTokenHash
      ) {
        throw new BrokerRequestError(
          'RENEW_TRANSIENT_FAILED',
          `宿主机账号 ${account.id} 刷新未产生新的 access_token`,
        )
      }
    }

    const waitedMs = Math.max(0, this.now() - startMs)
    const email = cred.accountEmail ?? account.accountEmail
    const fingerprint = cred.identityFingerprint ?? account.identityFingerprint
    if (cred.lendPayload.engine === 'agy') {
      return {
        engine: 'agy',
        tokenPayloadJson: cred.lendPayload.tokenPayloadJson,
        expiresAtMs: cred.expiresAtMs,
        ...(email !== undefined ? { accountEmail: email } : {}),
        ...(fingerprint !== undefined ? { identityFingerprint: fingerprint } : {}),
        waitedMs,
      }
    }
    return {
      engine: 'codex',
      tokens: cred.lendPayload.tokens,
      expiresAtMs: cred.expiresAtMs,
      ...(email !== undefined ? { accountEmail: email } : {}),
      ...(fingerprint !== undefined ? { identityFingerprint: fingerprint } : {}),
      waitedMs,
    }
  }

  /** 执行一轮活跃共享账号的后台预续期（单飞去重 + 并发上限 2 + 失败退避 5m±1m）。 */
  async runPreRenewTick(): Promise<number> {
    if (this.preRenewRunning || this.recentlyLentAt.size === 0) return 0
    this.preRenewRunning = true
    try {
      const nowMs = this.now()
      // 清理超过 4h 未被借用的记录
      for (const [id, ts] of [...this.recentlyLentAt]) {
        if (nowMs - ts > ACTIVE_LEND_WINDOW_MS) {
          this.recentlyLentAt.delete(id)
        }
      }
      if (this.recentlyLentAt.size === 0) return 0

      const accountsById = new Map(this.getAccounts().map(item => [item.id, item]))
      const dueAccounts: SubscriptionAccountConfig[] = []
      for (const id of this.recentlyLentAt.keys()) {
        const account = accountsById.get(id)
        if (account === undefined || !account.enabled || account.hostDeviceId !== this.selfDeviceId) {
          this.recentlyLentAt.delete(id)
          continue
        }
        if (this.circuitBreakers.has(id)) continue
        const backoffUntil = this.preRenewBackoffUntil.get(id) ?? 0
        if (backoffUntil > nowMs) continue
        const cred = await this.readHostCredential(account).catch(() => null)
        if (cred === null) continue
        const threshold = account.engine === 'agy' ? AGY_PRE_RENEW_MS : CODEX_PRE_RENEW_MS
        if (cred.expiresAtMs - nowMs < threshold) {
          dueAccounts.push(account)
        }
      }
      if (dueAccounts.length === 0) return 0

      let refreshedCount = 0
      let cursor = 0
      const workers = Array.from(
        { length: Math.min(PRE_RENEW_MAX_CONCURRENCY, dueAccounts.length) },
        async () => {
          while (cursor < dueAccounts.length) {
            const target = dueAccounts[cursor++]!
            try {
              await this.triggerSingleFlightRefresh(target)
              this.preRenewBackoffUntil.delete(target.id)
              refreshedCount += 1
            } catch (error) {
              if (error instanceof BrokerRequestError && error.code === 'HOST_AUTH_EXPIRED') {
                this.preRenewBackoffUntil.delete(target.id)
              } else {
                const span = PRE_RENEW_FAIL_BACKOFF_MAX_MS - PRE_RENEW_FAIL_BACKOFF_MIN_MS
                const backoffMs = PRE_RENEW_FAIL_BACKOFF_MIN_MS + Math.floor(this.random() * span)
                this.preRenewBackoffUntil.set(target.id, this.now() + backoffMs)
                this.logger.warn(
                  `pre-renew for ${target.id} failed (backing off ${Math.round(backoffMs / 1000)}s): ${redactAccountSecrets(String(error))}`,
                )
              }
            }
          }
        },
      )
      await Promise.all(workers)
      return refreshedCount
    } finally {
      this.preRenewRunning = false
    }
  }

  /** 单飞刷新入口：同一 `accountId` 并发请求共享同一次刷新 Promise。 */
  triggerSingleFlightRefresh(account: SubscriptionAccountConfig): Promise<RefreshOutcome> {
    const existing = this.inFlightRefresh.get(account.id)
    if (existing !== undefined) return existing
    const task = this.fileLock
      .run(account.id, () =>
        account.engine === 'agy' ? this.refreshAgyAccount(account) : this.refreshCodexAccount(account),
      )
      .finally(() => {
        if (this.inFlightRefresh.get(account.id) === task) {
          this.inFlightRefresh.delete(account.id)
        }
      })
    this.inFlightRefresh.set(account.id, task)
    return task
  }

  private readHostCredential(account: SubscriptionAccountConfig) {
    return readHostAccountCredential(this.root, this.home, account)
  }

  private tripCircuitBreaker(accountId: string, credentialDigest: string, reason: string): never {
    const cleanReason = redactAccountSecrets(reason).slice(0, 260)
    this.circuitBreakers.set(accountId, {
      reason: cleanReason,
      credentialDigest,
      failedAtMs: this.now(),
    })
    throw new BrokerRequestError(
      'HOST_AUTH_EXPIRED',
      `宿主机账号 ${accountId} 登录已永久失效，请在宿主机重新登录：${cleanReason}`,
    )
  }

  /**
   * Agy 刷新闭环（副本过期法）：
   * 1. 读取正式 token 并验证含 refresh_token；
   * 2. 复制到 `.renewing/.gemini/antigravity-cli/antigravity-oauth-token`，仅改 `token.expiry=1970`；
   * 3. 隔离环境执行 `agy models`（超时 22s）；
   * 4. 读取更新后副本确认 `expiry > now`，merge 保留原始字段原子写回正式 0600 文件；
   * 5. 失败时解析日志尾部 64KB 识别 `saved token invalid:` / `invalid_grant` 永久熔断；
   * 6. `finally` 彻底清理 `.renewing` 临时目录。
   */
  private async refreshAgyAccount(account: SubscriptionAccountConfig): Promise<RefreshOutcome> {
    const loc = resolveHostAccountCredentialLocation(this.root, this.home, account)
    if (loc === null || loc.engine !== 'agy') {
      throw new BrokerRequestError('HOST_AUTH_EXPIRED', `无法解析 agy 账号 ${account.id} 凭据路径`)
    }
    const rootAccounts = accountsRootDir(this.root)
    const formalTokenPath = join(loc.geminiDir, 'antigravity-cli', 'antigravity-oauth-token')
    const rawFormal =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, formalTokenPath)
        : await readFile(formalTokenPath, 'utf8').catch(() => null)
    if (rawFormal === null || rawFormal.trim().length === 0) {
      throw new BrokerRequestError('HOST_AUTH_EXPIRED', `agy 账号 ${account.id} 正式 token 不存在`)
    }
    const formalDigest = sha256Hex(rawFormal)
    const parsedFormal = parseAgyTokenJson(rawFormal)
    if (parsedFormal === null || !parsedFormal.hasRefreshToken) {
      this.tripCircuitBreaker(account.id, formalDigest, 'agy token 缺少 refresh_token')
    }

    const binPath = this.resolveBinPath('agy')
    if (binPath === null || binPath.trim().length === 0) {
      throw new BrokerRequestError('RENEW_TRANSIENT_FAILED', '宿主机未安装 agy 可执行文件')
    }

    const renewingRoot = join(accountAgyDir(this.root, account.id), '.renewing')
    const renewingGeminiDir = join(renewingRoot, '.gemini')
    const renewingTokenPath = join(renewingGeminiDir, 'antigravity-cli', 'antigravity-oauth-token')

    await rm(renewingRoot, { recursive: true, force: true }).catch(() => undefined)
    try {
      await ensurePrivateDirNoFollow(rootAccounts, join(renewingGeminiDir, 'antigravity-cli'))
      const expiredCopy = createExpiredAgyTokenCopy(parsedFormal.rawObject)
      await writePrivateFileNoFollow(
        rootAccounts,
        renewingTokenPath,
        `${JSON.stringify(expiredCopy, null, 2)}\n`,
      )

      const proxyEnv = await this.getProxyEnv().catch(() => ({}))
      const cmdResult = await this.runAgyRefresh({
        binPath,
        renewingGeminiDir,
        timeoutMs: this.agyCmdTimeoutMs,
        ...(this.baseEnv !== undefined ? { baseEnv: this.baseEnv } : {}),
        proxyEnv,
      })

      const combinedDiag = [cmdResult.logTail, cmdResult.stderrTail, cmdResult.stdoutTail]
        .filter(Boolean)
        .join('\n')

      const refreshedRaw = await readPrivateFileNoFollow(rootAccounts, renewingTokenPath).catch(
        () => null,
      )
      const parsedRefreshed = refreshedRaw !== null ? parseAgyTokenJson(refreshedRaw) : null
      const nowMs = this.now()

      if (
        !cmdResult.timedOut &&
        parsedRefreshed !== null &&
        parsedRefreshed.expiresAtMs !== null &&
        parsedRefreshed.expiresAtMs > nowMs
      ) {
        const merged = mergeAgyTokenJson(parsedFormal.rawObject, parsedRefreshed.rawObject)
        const serialized = `${JSON.stringify(merged, null, 2)}\n`
        if (loc.storageKind === 'managed') {
          await writePrivateFileNoFollow(rootAccounts, formalTokenPath, serialized)
        } else {
          await writeAtomicMode0600(formalTokenPath, serialized)
        }
        this.circuitBreakers.delete(account.id)
        return { ok: true, expiresAtMs: parsedRefreshed.expiresAtMs }
      }

      if (isPermanentAgyAuthError(combinedDiag)) {
        this.tripCircuitBreaker(
          account.id,
          formalDigest,
          'agy OAuth refresh token 已失效（invalid_grant / saved token invalid）',
        )
      }

      const detail = cmdResult.timedOut
        ? `agy models 刷新超时（${this.agyCmdTimeoutMs}ms）`
        : `agy models 未能延长 token 有效期（exitCode=${String(cmdResult.exitCode)}）`
      throw new BrokerRequestError('RENEW_TRANSIENT_FAILED', redactAccountSecrets(detail))
    } finally {
      await rm(renewingRoot, { recursive: true, force: true }).catch(() => undefined)
      // 保留空托管父目录整洁但不删除 meta.json 等正式目录
      void accountDir(this.root, account.id)
    }
  }

  /**
   * Codex 刷新闭环（KeyedLock 串行保护 + 轻量 `codex app-server`）：
   * 1. 读取当前 `auth.json` 验证存在且含 `refresh_token`；
   * 2. 在对应 `CODEX_HOME` 下调用 `account/read { refreshToken: true }`（超时 22s）；
   * 3. 重新读盘校验 `exp > now`；
   * 4. 命中 401 / `refresh_token_expired` / `invalid_grant` 时永久熔断。
   */
  private async refreshCodexAccount(account: SubscriptionAccountConfig): Promise<RefreshOutcome> {
    const loc = resolveHostAccountCredentialLocation(this.root, this.home, account)
    if (loc === null || loc.engine !== 'codex') {
      throw new BrokerRequestError('HOST_AUTH_EXPIRED', `无法解析 codex 账号 ${account.id} 凭据路径`)
    }
    const rootAccounts = accountsRootDir(this.root)
    const rawBefore =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, loc.authJsonPath)
        : await readFile(loc.authJsonPath, 'utf8').catch(() => null)
    if (rawBefore === null || rawBefore.trim().length === 0) {
      throw new BrokerRequestError('HOST_AUTH_EXPIRED', `codex 账号 ${account.id} auth.json 不存在`)
    }
    const beforeDigest = sha256Hex(rawBefore)
    const parsedBefore = parseCodexAuthJson(rawBefore)
    if (parsedBefore === null || parsedBefore.refreshToken === undefined) {
      this.tripCircuitBreaker(account.id, beforeDigest, 'codex auth.json 缺少 refresh_token')
    }

    const binPath = this.resolveBinPath('codex')
    if (binPath === null || binPath.trim().length === 0) {
      throw new BrokerRequestError('RENEW_TRANSIENT_FAILED', '宿主机未安装 codex 可执行文件')
    }

    const codexHomeDir = dirname(loc.authJsonPath)
    const proxyEnv = await this.getProxyEnv().catch(() => ({}))
    const cmdResult = await this.runCodexRefresh({
      binPath,
      codexHomeDir,
      timeoutMs: this.codexCmdTimeoutMs,
      ...(this.baseEnv !== undefined ? { baseEnv: this.baseEnv } : {}),
      proxyEnv,
    })

    const combinedDiag = [cmdResult.errorMessage ?? '', cmdResult.stderrTail]
      .filter(Boolean)
      .join('\n')

    if (!cmdResult.ok) {
      if (isPermanentCodexAuthError(combinedDiag)) {
        this.tripCircuitBreaker(
          account.id,
          beforeDigest,
          'codex refresh_token 已失效（401 / refresh_token_expired / invalid_grant）',
        )
      }
      throw new BrokerRequestError(
        'RENEW_TRANSIENT_FAILED',
        redactAccountSecrets(cmdResult.errorMessage ?? 'codex 刷新失败'),
      )
    }

    const rawAfter =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, loc.authJsonPath)
        : await readFile(loc.authJsonPath, 'utf8').catch(() => null)
    const parsedAfter = rawAfter !== null ? parseCodexAuthJson(rawAfter) : null
    const nowMs = this.now()
    if (parsedAfter === null || parsedAfter.expiresAtMs === null || parsedAfter.expiresAtMs <= nowMs) {
      throw new BrokerRequestError('RENEW_TRANSIENT_FAILED', 'codex 刷新完成但 auth.json 未获得有效新令牌')
    }
    this.circuitBreakers.delete(account.id)
    return { ok: true, expiresAtMs: parsedAfter.expiresAtMs }
  }
}
