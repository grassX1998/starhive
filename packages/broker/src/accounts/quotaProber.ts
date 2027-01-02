import { readFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import {
  normalizeQuotaSnapshotAt,
  type AccountQuotaSnapshot,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  AGY_QUOTA_CMD_TIMEOUT_MS,
  AgyQuotaLane,
  CODEX_APP_SERVER_QUOTA_TIMEOUT_MS,
  CODEX_WHAM_TIMEOUT_MS,
  defaultFetchCodexAppServerRateLimits,
  defaultFetchCodexWhamUsage,
  defaultRunAgyQuotaCommand,
  parseAgyUsageOutput,
  parseCodexAppServerRateLimits,
  parseCodexWhamUsagePayload,
  parseRetryAfterMs,
  type AgyQuotaCommandInput,
  type AgyQuotaCommandOutput,
  type CodexAppServerRateLimitsInput,
  type CodexAppServerRateLimitsOutput,
  type CodexWhamFetchInput,
  type CodexWhamFetchOutput,
} from './quotaProberRunners.js'
import type { HostAccountRefresher } from './refresher.js'
import {
  accountsRootDir,
  readPrivateFileNoFollow,
  resolveHostAccountCredentialLocation,
} from './store.js'
import { parseCodexAuthJson, redactAccountSecrets, sha256Hex } from './tokenCodec.js'

/** 活跃态默认轮询周期：10m ± 1m。 */
export const QUOTA_POLL_ACTIVE_BASE_MS = 10 * 60 * 1000
export const QUOTA_POLL_JITTER_MS = 60 * 1000
/** 空闲态默认轮询周期：30m ± 1m（无活跃会话时放宽频率降风控）。 */
export const QUOTA_POLL_IDLE_BASE_MS = 30 * 60 * 1000
/** 定时扫描检查周期（仅检查到期账号，未到期零 I/O）。 */
export const QUOTA_SCHEDULER_TICK_MS = 30_000
/** 强制刷新单飞最小防抖间隔（防并发撞墙触发风暴）。 */
export const QUOTA_FORCE_DEBOUNCE_MS = 30_000
/** 429/5xx 指数退避阶梯：10m → 20m → 40m → 60m。 */
export const QUOTA_BACKOFF_STEPS_MS = [
  10 * 60 * 1000,
  20 * 60 * 1000,
  40 * 60 * 1000,
  60 * 60 * 1000,
] as const

export interface HostQuotaProberOptions {
  root: string
  home?: string
  selfDeviceId: string
  getAccounts: () => readonly SubscriptionAccountConfig[]
  resolveBinPath: (engine: SubscriptionAccountEngine) => string | null
  refresher?: Pick<HostAccountRefresher, 'triggerSingleFlightRefresh' | 'isCircuitBroken'>
  getActiveSessionCount?: (accountId: string) => number
  getProxyEnv?: () => Promise<Record<string, string>>
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  fetchCodexWham?: (input: CodexWhamFetchInput) => Promise<CodexWhamFetchOutput>
  fetchCodexAppServerRateLimits?: (
    input: CodexAppServerRateLimitsInput,
  ) => Promise<CodexAppServerRateLimitsOutput>
  runAgyQuota?: (input: AgyQuotaCommandInput) => Promise<AgyQuotaCommandOutput>
  onQuotaUpdated?: (accountId: string, snapshot: AccountQuotaSnapshot) => void
  codexWhamTimeoutMs?: number
  codexAppServerTimeoutMs?: number
  agyCmdTimeoutMs?: number
  schedulerTickMs?: number
  forceDebounceMs?: number
  now?: () => number
  random?: () => number
  logger?: Logger
}

export interface RefreshQuotaOptions {
  force?: boolean
  urgent?: boolean
  rateLimitHitAtMs?: number
}

interface ProbeAccountState {
  snapshot?: AccountQuotaSnapshot
  nextPollAtMs: number
  consecutiveErrors: number
  lastForceRefreshAtMs: number
  /** 401/永久失效暂停轮询时的凭据摘要；宿主机重新登录更新文件后自动恢复。 */
  authPausedDigest?: string
  lastActivityAtMs: number
}

interface ProbeOutcome {
  snapshot: AccountQuotaSnapshot
  kind: 'ok' | 'blocked' | 'rate_or_server_error' | 'auth_permanent' | 'transient'
  retryAfterMs?: number
}

/**
 * Host 单点 Quota 采集器（AC-7）：
 * - 仅在 `hostDeviceId === selfDeviceId` 的宿主机采集 Quota，禁止 Borrower 重复轮询上游；
 * - `codex`：主路径 `wham/usage`（15s 超时，复用 `outboundHttp.ts` 代理，401 刷新重试一次），
 *   失败时兜底 `codex app-server` `account/rateLimits/read`；
 * - `agy`：走本机单通道串行队列 `AgyQuotaLane` 执行 `agy -p /usage --output-format json`（25s 超时，隔离 env），
 *   归一化 `gemini`/`3p` 窗口并识别 `validation_required` 标 `blocked`；
 * - 支持活跃 10m±1m / 空闲 30m±1m 错峰轮询、429/5xx Retry-After + 指数退避（10m→20m→40m→60m）、
 *   401 永久失效暂停、按 `accountId`/`identityFingerprint` 单飞去重（30s 防抖）以及内存过 `resetsAtMs` 无感归零。
 */
export class HostQuotaProber {
  readonly agyLane = new AgyQuotaLane()

  private readonly root: string
  private readonly home: string | undefined
  private readonly selfDeviceId: string
  private readonly getAccounts: () => readonly SubscriptionAccountConfig[]
  private readonly resolveBinPath: (engine: SubscriptionAccountEngine) => string | null
  private readonly refresher:
    | Pick<HostAccountRefresher, 'triggerSingleFlightRefresh' | 'isCircuitBroken'>
    | undefined
  private readonly getActiveSessionCount: (accountId: string) => number
  private readonly getProxyEnv: () => Promise<Record<string, string>>
  private readonly baseEnv: Readonly<NodeJS.ProcessEnv> | undefined
  private readonly fetchCodexWham: (input: CodexWhamFetchInput) => Promise<CodexWhamFetchOutput>
  private readonly fetchCodexAppServerRateLimits: (
    input: CodexAppServerRateLimitsInput,
  ) => Promise<CodexAppServerRateLimitsOutput>
  private readonly runAgyQuota: (input: AgyQuotaCommandInput) => Promise<AgyQuotaCommandOutput>
  private readonly onQuotaUpdated:
    | ((accountId: string, snapshot: AccountQuotaSnapshot) => void)
    | undefined
  private readonly codexWhamTimeoutMs: number
  private readonly codexAppServerTimeoutMs: number
  private readonly agyCmdTimeoutMs: number
  private readonly schedulerTickMs: number
  private readonly forceDebounceMs: number
  private readonly now: () => number
  private readonly random: () => number
  private readonly logger: Logger

  private readonly states = new Map<string, ProbeAccountState>()
  private readonly inFlightProbes = new Map<string, Promise<AccountQuotaSnapshot | undefined>>()
  private pollTimer: NodeJS.Timeout | null = null
  private tickRunning = false

  constructor(options: HostQuotaProberOptions) {
    this.root = options.root
    this.home = options.home
    this.selfDeviceId = options.selfDeviceId
    this.getAccounts = options.getAccounts
    this.resolveBinPath = options.resolveBinPath
    this.refresher = options.refresher
    this.getActiveSessionCount = options.getActiveSessionCount ?? (() => 0)
    this.getProxyEnv = options.getProxyEnv ?? (async () => ({}))
    this.baseEnv = options.baseEnv
    this.fetchCodexWham = options.fetchCodexWham ?? defaultFetchCodexWhamUsage
    this.fetchCodexAppServerRateLimits =
      options.fetchCodexAppServerRateLimits ?? defaultFetchCodexAppServerRateLimits
    this.runAgyQuota = options.runAgyQuota ?? defaultRunAgyQuotaCommand
    this.onQuotaUpdated = options.onQuotaUpdated
    this.codexWhamTimeoutMs = options.codexWhamTimeoutMs ?? CODEX_WHAM_TIMEOUT_MS
    this.codexAppServerTimeoutMs =
      options.codexAppServerTimeoutMs ?? CODEX_APP_SERVER_QUOTA_TIMEOUT_MS
    this.agyCmdTimeoutMs = options.agyCmdTimeoutMs ?? AGY_QUOTA_CMD_TIMEOUT_MS
    this.schedulerTickMs = options.schedulerTickMs ?? QUOTA_SCHEDULER_TICK_MS
    this.forceDebounceMs = options.forceDebounceMs ?? QUOTA_FORCE_DEBOUNCE_MS
    this.now = options.now ?? (() => Date.now())
    this.random = options.random ?? Math.random
    this.logger = options.logger ?? silentLogger
  }

  start(): void {
    if (this.pollTimer !== null) return
    this.pollTimer = setInterval(() => {
      void this.runScheduledTick().catch(error => {
        this.logger.warn(`host quota tick failed: ${redactAccountSecrets(String(error))}`)
      })
    }, this.schedulerTickMs)
    this.pollTimer.unref?.()
    // 启动后异步执行首次到期检查（对本机托管账号做错峰首次采集）
    queueMicrotask(() => {
      if (this.pollTimer !== null) {
        void this.runScheduledTick().catch(() => undefined)
      }
    })
  }

  stop(): void {
    if (this.pollTimer !== null) {
      clearInterval(this.pollTimer)
      this.pollTimer = null
    }
    this.agyLane.stop()
  }

  /** 记录某本机账号的活跃事件，用于将轮询周期保持在 10m 活跃档。 */
  noteAccountActivity(accountId: string, atMs = this.now()): void {
    const st = this.getOrCreateState(accountId)
    st.lastActivityAtMs = Math.max(st.lastActivityAtMs, atMs)
  }

  /** 宿主机重登后复位 401 暂停标记并允许下轮立即采集。 */
  clearAuthPause(accountId: string): void {
    const st = this.states.get(accountId)
    if (st === undefined) return
    delete st.authPausedDigest
    st.consecutiveErrors = 0
    st.nextPollAtMs = 0
  }

  /** 是否已因 401 永久失效暂停定时轮询。 */
  isAuthPaused(accountId: string): boolean {
    return this.states.get(accountId)?.authPausedDigest !== undefined
  }

  /** 查询下一次计划轮询时间（供单测与诊断使用）。 */
  getNextPollAtMs(accountId: string): number | undefined {
    return this.states.get(accountId)?.nextPollAtMs
  }

  /**
   * 内存读取最新 Quota 快照：自动执行 `resetsAtMs <= now` 无感归零，绝不返回过期的非零占用率。
   */
  getQuotaSnapshot(accountId: string): AccountQuotaSnapshot | undefined {
    const snap = this.states.get(accountId)?.snapshot
    if (snap === undefined) return undefined
    return normalizeQuotaSnapshotAt(snap, this.now())
  }

  /**
   * 单飞刷新指定本机托管账号 Quota（支持 `account.status { forceQuotaRefresh: true }` 与限流刷新）：
   * - 非本机托管或已停用账号直接返回 undefined（严禁 Borrower 轮询上游）；
   * - 按 `identityFingerprint ?? accountId` 单飞去重；
   * - 30s 防抖：若距上次强制刷新 `< 30s` 直接复用内存快照（含无感归零）。
   */
  async refreshQuota(
    account: SubscriptionAccountConfig,
    options: RefreshQuotaOptions = {},
  ): Promise<AccountQuotaSnapshot | undefined> {
    if (account.hostDeviceId !== this.selfDeviceId || !account.enabled) {
      return undefined
    }
    const nowMs = this.now()
    const state = this.getOrCreateState(account.id)
    if (options.rateLimitHitAtMs !== undefined) {
      state.lastActivityAtMs = Math.max(state.lastActivityAtMs, options.rateLimitHitAtMs)
      if (state.snapshot !== undefined) {
        state.snapshot = { ...state.snapshot, limitHitAtMs: options.rateLimitHitAtMs }
      }
    }

    const dedupKey = this.dedupKeyOf(account)
    const existing = this.inFlightProbes.get(dedupKey)
    if (existing !== undefined) {
      const result = await existing
      return result !== undefined ? normalizeQuotaSnapshotAt(result, this.now()) : undefined
    }

    if (options.force === true && state.lastForceRefreshAtMs > 0) {
      const elapsed = nowMs - state.lastForceRefreshAtMs
      if (elapsed >= 0 && elapsed < this.forceDebounceMs && state.snapshot !== undefined) {
        return normalizeQuotaSnapshotAt(state.snapshot, nowMs)
      }
    }

    const task = this.executeSingleProbe(account, options).finally(() => {
      if (this.inFlightProbes.get(dedupKey) === task) {
        this.inFlightProbes.delete(dedupKey)
      }
    })
    this.inFlightProbes.set(dedupKey, task)
    const result = await task
    return result !== undefined ? normalizeQuotaSnapshotAt(result, this.now()) : undefined
  }

  /** 执行一轮到期定时轮询（仅扫描本机 `hostDeviceId === selfDeviceId && enabled` 的账号）。 */
  async runScheduledTick(): Promise<number> {
    if (this.tickRunning) return 0
    this.tickRunning = true
    try {
      const nowMs = this.now()
      const hosted = this.getAccounts().filter(
        item => item.hostDeviceId === this.selfDeviceId && item.enabled,
      )
      const activeIds = new Set(hosted.map(item => item.id))
      for (const id of [...this.states.keys()]) {
        if (!activeIds.has(id)) this.states.delete(id)
      }
      let probed = 0
      const seenDedup = new Set<string>()
      for (const account of hosted) {
        const dedupKey = this.dedupKeyOf(account)
        if (seenDedup.has(dedupKey)) continue
        const state = this.getOrCreateState(account.id)
        if (state.authPausedDigest !== undefined) {
          const digest = await this.readCredentialDigest(account).catch(() => null)
          if (digest === null || digest === state.authPausedDigest) continue
          delete state.authPausedDigest
          state.consecutiveErrors = 0
          state.nextPollAtMs = 0
        }
        if (this.refresher?.isCircuitBroken(account.id) === true) continue
        if (state.nextPollAtMs > nowMs) continue
        seenDedup.add(dedupKey)
        await this.refreshQuota(account, { force: false, urgent: false }).catch(error => {
          this.logger.warn(
            `scheduled quota probe for ${account.id} failed: ${redactAccountSecrets(String(error))}`,
          )
        })
        probed += 1
      }
      return probed
    } finally {
      this.tickRunning = false
    }
  }

  private dedupKeyOf(account: SubscriptionAccountConfig): string {
    return account.identityFingerprint !== undefined
      ? `${account.engine}:fp:${account.identityFingerprint}`
      : `${account.engine}:id:${account.id}`
  }

  private getOrCreateState(accountId: string): ProbeAccountState {
    let state = this.states.get(accountId)
    if (state === undefined) {
      state = {
        nextPollAtMs: 0,
        consecutiveErrors: 0,
        lastForceRefreshAtMs: 0,
        lastActivityAtMs: 0,
      }
      this.states.set(accountId, state)
    }
    return state
  }

  private computeRegularIntervalMs(accountId: string, nowMs: number): number {
    const activeSessions = this.getActiveSessionCount(accountId)
    const state = this.states.get(accountId)
    const recentlyActive =
      activeSessions > 0 || (state !== undefined && nowMs - state.lastActivityAtMs < QUOTA_POLL_IDLE_BASE_MS)
    const base = recentlyActive ? QUOTA_POLL_ACTIVE_BASE_MS : QUOTA_POLL_IDLE_BASE_MS
    const jitter = Math.round((this.random() * 2 - 1) * QUOTA_POLL_JITTER_MS)
    return Math.max(60_000, base + jitter)
  }

  private computeBackoffMs(consecutiveErrors: number, retryAfterMs?: number): number {
    const idx = Math.min(Math.max(0, consecutiveErrors - 1), QUOTA_BACKOFF_STEPS_MS.length - 1)
    const base = QUOTA_BACKOFF_STEPS_MS[idx]!
    // ±20% 抖动
    const jittered = Math.round(base * (0.8 + this.random() * 0.4))
    const maxCap = QUOTA_BACKOFF_STEPS_MS[QUOTA_BACKOFF_STEPS_MS.length - 1]!
    const candidate = retryAfterMs !== undefined ? Math.max(jittered, retryAfterMs) : jittered
    return Math.min(maxCap, Math.max(60_000, candidate))
  }

  private async executeSingleProbe(
    account: SubscriptionAccountConfig,
    options: RefreshQuotaOptions,
  ): Promise<AccountQuotaSnapshot | undefined> {
    const startMs = this.now()
    const state = this.getOrCreateState(account.id)
    if (options.force === true) {
      state.lastForceRefreshAtMs = startMs
    }

    const outcome =
      account.engine === 'codex'
        ? await this.probeCodex(account)
        : await this.probeAgy(account, options.urgent === true || options.force === true)

    const finishMs = this.now()
    const finalSnapshot: AccountQuotaSnapshot =
      options.rateLimitHitAtMs !== undefined
        ? { ...outcome.snapshot, limitHitAtMs: options.rateLimitHitAtMs }
        : outcome.snapshot

    // 更新本账号及宿主机上拥有相同去重指纹的兄弟账号状态
    const siblings = this.findHostedSiblings(account)
    for (const target of siblings) {
      const targetState = this.getOrCreateState(target.id)
      if (options.force === true) targetState.lastForceRefreshAtMs = startMs

      if (outcome.kind === 'ok' || outcome.kind === 'blocked') {
        targetState.snapshot = finalSnapshot
        targetState.consecutiveErrors = 0
        delete targetState.authPausedDigest
        targetState.nextPollAtMs = finishMs + this.computeRegularIntervalMs(target.id, finishMs)
      } else if (outcome.kind === 'auth_permanent') {
        const digest = await this.readCredentialDigest(target).catch(() => null)
        targetState.authPausedDigest = digest ?? `paused:${finishMs}`
        targetState.snapshot = finalSnapshot
        targetState.nextPollAtMs = Number.MAX_SAFE_INTEGER
      } else if (outcome.kind === 'rate_or_server_error') {
        targetState.consecutiveErrors += 1
        // 保留已有有效窗口以便调度降级参考，但无历史快照时写入 unavailable
        if (targetState.snapshot === undefined) targetState.snapshot = finalSnapshot
        targetState.nextPollAtMs =
          finishMs + this.computeBackoffMs(targetState.consecutiveErrors, outcome.retryAfterMs)
      } else {
        targetState.consecutiveErrors += 1
        if (targetState.snapshot === undefined) targetState.snapshot = finalSnapshot
        targetState.nextPollAtMs = finishMs + this.computeBackoffMs(targetState.consecutiveErrors)
      }

      if (targetState.snapshot !== undefined) {
        this.onQuotaUpdated?.(target.id, normalizeQuotaSnapshotAt(targetState.snapshot, finishMs))
      }
    }

    return state.snapshot
  }

  private findHostedSiblings(account: SubscriptionAccountConfig): SubscriptionAccountConfig[] {
    const key = this.dedupKeyOf(account)
    const matches = this.getAccounts().filter(
      item =>
        item.hostDeviceId === this.selfDeviceId &&
        item.enabled &&
        this.dedupKeyOf(item) === key,
    )
    return matches.length > 0 ? matches : [account]
  }

  private async readCredentialDigest(account: SubscriptionAccountConfig): Promise<string | null> {
    const loc = resolveHostAccountCredentialLocation(this.root, this.home, account)
    if (loc === null) return null
    const rootAccounts = accountsRootDir(this.root)
    const filePath =
      loc.engine === 'codex'
        ? loc.authJsonPath
        : `${loc.geminiDir}/antigravity-cli/antigravity-oauth-token`
    const raw =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, filePath).catch(() => null)
        : await readFile(filePath, 'utf8').catch(() => null)
    return raw !== null ? sha256Hex(raw) : null
  }

  private async readCodexAuth(account: SubscriptionAccountConfig): Promise<{
    accessToken: string
    accountId?: string
    codexHomeDir: string
  } | null> {
    const loc = resolveHostAccountCredentialLocation(this.root, this.home, account)
    if (loc === null || loc.engine !== 'codex') return null
    const rootAccounts = accountsRootDir(this.root)
    const raw =
      loc.storageKind === 'managed'
        ? await readPrivateFileNoFollow(rootAccounts, loc.authJsonPath).catch(() => null)
        : await readFile(loc.authJsonPath, 'utf8').catch(() => null)
    if (raw === null || raw.trim().length === 0) return null
    const parsed = parseCodexAuthJson(raw)
    if (parsed === null) return null
    return {
      accessToken: parsed.accessToken,
      ...(parsed.accountId !== undefined ? { accountId: parsed.accountId } : {}),
      codexHomeDir: dirname(loc.authJsonPath),
    }
  }

  private async probeCodex(account: SubscriptionAccountConfig): Promise<ProbeOutcome> {
    const checkedAtMs = this.now()
    let auth = await this.readCodexAuth(account)
    if (auth === null) {
      return {
        kind: 'auth_permanent',
        snapshot: { state: 'unavailable', windows: [], detail: '宿主机缺少有效的 codex auth.json 凭据', checkedAtMs },
      }
    }
    const proxyEnv = await this.getProxyEnv().catch(() => ({}))
    const callWham = (accessToken: string, accountId?: string) =>
      this.fetchCodexWham({
        accessToken,
        ...(accountId !== undefined ? { accountId } : {}),
        timeoutMs: this.codexWhamTimeoutMs,
        proxyEnv,
        ...(this.baseEnv !== undefined ? { baseEnv: this.baseEnv } : {}),
      })

    let whamRes: CodexWhamFetchOutput | null = null
    let whamError: string | undefined
    try {
      whamRes = await callWham(auth.accessToken, auth.accountId)
      if (whamRes.status === 401) {
        if (this.refresher !== undefined) {
          try {
            await this.refresher.triggerSingleFlightRefresh(account)
            auth = await this.readCodexAuth(account)
            if (auth !== null) whamRes = await callWham(auth.accessToken, auth.accountId)
          } catch (refreshError) {
            if (refreshError instanceof BrokerRequestError && refreshError.code === 'HOST_AUTH_EXPIRED') {
              return {
                kind: 'auth_permanent',
                snapshot: {
                  state: 'unavailable', windows: [],
                  detail: redactAccountSecrets(refreshError.message).slice(0, 260),
                  checkedAtMs: this.now(),
                },
              }
            }
            whamError = redactAccountSecrets(String(refreshError))
          }
        }
        if (whamRes.status === 401) {
          return {
            kind: 'auth_permanent',
            snapshot: {
              state: 'unavailable', windows: [],
              detail: 'codex wham/usage 返回 401，已暂停轮询直到重新登录',
              checkedAtMs: this.now(),
            },
          }
        }
      }
    } catch (error) {
      whamError = redactAccountSecrets(error instanceof Error ? error.message : String(error))
    }

    if (whamRes !== null) {
      if (whamRes.status >= 200 && whamRes.status < 300) {
        let parsedBody: unknown = null
        try { parsedBody = JSON.parse(whamRes.bodyText) } catch { parsedBody = null }
        const snap = parseCodexWhamUsagePayload(parsedBody, this.now())
        if (snap !== null) return { kind: 'ok', snapshot: snap }
        whamError = 'codex wham/usage 响应结构不匹配'
      } else if (whamRes.status === 429 || whamRes.status >= 500) {
        const retryAfterMs = parseRetryAfterMs(whamRes.headers['retry-after'], this.now())
        return {
          kind: 'rate_or_server_error',
          ...(retryAfterMs !== null ? { retryAfterMs } : {}),
          snapshot: { state: 'unavailable', windows: [], detail: `codex wham/usage 返回 HTTP ${whamRes.status}`, checkedAtMs: this.now() },
        }
      } else {
        whamError = `codex wham/usage 返回 HTTP ${whamRes.status}`
      }
    }

    const binPath = this.resolveBinPath('codex')
    if (binPath !== null && binPath.trim().length > 0 && auth !== null) {
      try {
        const fallback = await this.fetchCodexAppServerRateLimits({
          binPath,
          codexHomeDir: auth.codexHomeDir,
          timeoutMs: this.codexAppServerTimeoutMs,
          proxyEnv,
          ...(this.baseEnv !== undefined ? { baseEnv: this.baseEnv } : {}),
        })
        if (fallback.ok) {
          const snap = parseCodexAppServerRateLimits(fallback.payload, this.now())
          if (snap !== null) return { kind: 'ok', snapshot: snap }
        }
      } catch (fallbackErr) {
        this.logger.debug(`codex app-server quota fallback failed for ${account.id}: ${redactAccountSecrets(String(fallbackErr))}`)
      }
    }
    return {
      kind: 'transient',
      snapshot: { state: 'unavailable', windows: [], detail: redactAccountSecrets(whamError ?? 'codex quota 探测失败').slice(0, 260), checkedAtMs: this.now() },
    }
  }

  /** Agy 采集：经本机串行队列 `AgyQuotaLane` 执行 `agy -p /usage --output-format json`。 */
  private async probeAgy(account: SubscriptionAccountConfig, urgent: boolean): Promise<ProbeOutcome> {
    const loc = resolveHostAccountCredentialLocation(this.root, this.home, account)
    if (loc === null || loc.engine !== 'agy') {
      return {
        kind: 'auth_permanent',
        snapshot: {
          state: 'unavailable',
          windows: [],
          detail: '宿主机无法解析 agy 账号凭据目录',
          checkedAtMs: this.now(),
        },
      }
    }
    const binPath = this.resolveBinPath('agy')
    if (binPath === null || binPath.trim().length === 0) {
      return {
        kind: 'transient',
        snapshot: {
          state: 'unavailable',
          windows: [],
          detail: '宿主机未安装 agy 可执行文件',
          checkedAtMs: this.now(),
        },
      }
    }

    const proxyEnv = await this.getProxyEnv().catch(() => ({}))
    let output: AgyQuotaCommandOutput
    try {
      output = await this.agyLane.enqueue(urgent ? 'urgent' : 'waiting', () =>
        this.runAgyQuota({
          binPath,
          geminiDir: loc.geminiDir,
          timeoutMs: this.agyCmdTimeoutMs,
          proxyEnv,
          ...(this.baseEnv !== undefined ? { baseEnv: this.baseEnv } : {}),
        }),
      )
    } catch (error) {
      return {
        kind: 'transient',
        snapshot: {
          state: 'unavailable',
          windows: [],
          detail: redactAccountSecrets(error instanceof Error ? error.message : String(error)).slice(0, 260),
          checkedAtMs: this.now(),
        },
      }
    }

    const checkedAtMs = this.now()
    if (output.timedOut) {
      return {
        kind: 'rate_or_server_error',
        snapshot: {
          state: 'unavailable',
          windows: [],
          detail: `agy /usage 执行超时（${this.agyCmdTimeoutMs}ms）`,
          checkedAtMs,
        },
      }
    }

    const parsed = parseAgyUsageOutput(output.stdout, output.stderrTail, checkedAtMs)
    if (parsed.snapshot.state === 'ok') return { kind: 'ok', snapshot: parsed.snapshot }
    if (parsed.snapshot.state === 'blocked') return { kind: 'blocked', snapshot: parsed.snapshot }
    if (parsed.authFailed) return { kind: 'auth_permanent', snapshot: parsed.snapshot }
    if (parsed.rateLimited) return { kind: 'rate_or_server_error', snapshot: parsed.snapshot }
    return { kind: 'transient', snapshot: parsed.snapshot }
  }
}
