import {
  isAccountSharedWithDevice,
  normalizeAccountRuntimeSnapshotAt,
  type AccountAdoptLocalBody,
  type AccountAdoptLocalPeerResponse,
  type AccountLendBody,
  type AccountLendResponse,
  type AccountRevokeBody,
  type AccountRevokeReason,
  type AccountRevokeResponse,
  type AccountRuntimeSnapshot,
  type AccountStatusBody,
  type AccountStatusResponse,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import {
  ClusterAccountSnapshotStore,
  adoptLocalHostAccount,
  buildSelfAccountSnapshots,
  coordinateTurnAccountFailure,
  preflightTurnAccount,
  selectAccountForRuntime,
  type SelectedSubscriptionAccountRuntime,
  type TurnAccountFailureDecision,
  type TurnAccountPreflightResult,
} from './clusterState.js'
import {
  AccountLeaseClient,
  BORROWER_AGY_RESTART_THRESHOLD_MS,
  BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS,
  type AccountLeasePeerTransport,
  type EnsureAccountLeaseOptions,
  type MaterializedAccountLease,
} from './leaseClient.js'
import { HostQuotaProber, type HostQuotaProberOptions } from './quotaProber.js'
import { HostAccountRefresher, type HostAccountRefresherOptions } from './refresher.js'
import { AccountScheduler } from './scheduler.js'
import { removeAccountStorage } from './store.js'
import { redactAccountSecrets } from './tokenCodec.js'

export type { SelectedSubscriptionAccountRuntime }

const REVOKE_NOTIFY_TIMEOUT_MS = 5_000

export interface AccountServicePeerTransport extends AccountLeasePeerTransport {
  sendRevoke?(peerDeviceId: string, body: AccountRevokeBody, timeoutMs: number): Promise<AccountRevokeResponse>
  requestStatus?(hostDeviceId: string, body: AccountStatusBody, timeoutMs: number): Promise<AccountStatusResponse>
}

export interface AccountServiceOptions {
  root: string
  home?: string
  selfDeviceId: string
  getAccounts: () => readonly SubscriptionAccountConfig[]
  resolveBinPath: (engine: SubscriptionAccountEngine) => string | null
  getProxyEnv?: () => Promise<Record<string, string>>
  getPeerTransport: () => AccountServicePeerTransport | null
  getActiveAccountSessionCounts?: () => Record<string, number>
  onLocalAccountSnapshotsChanged?: (snapshots: AccountRuntimeSnapshot[]) => void
  baseEnv?: Readonly<NodeJS.ProcessEnv>
  refresherOverrides?: Partial<
    Pick<
      HostAccountRefresherOptions,
      | 'runAgyRefresh'
      | 'runCodexRefresh'
      | 'lendWaitMaxMs'
      | 'agyCmdTimeoutMs'
      | 'codexCmdTimeoutMs'
      | 'preRenewPollIntervalMs'
    >
  >
  quotaProberOverrides?: Partial<
    Pick<
      HostQuotaProberOptions,
      | 'fetchCodexWham'
      | 'fetchCodexAppServerRateLimits'
      | 'runAgyQuota'
      | 'codexWhamTimeoutMs'
      | 'codexAppServerTimeoutMs'
      | 'agyCmdTimeoutMs'
      | 'schedulerTickMs'
      | 'forceDebounceMs'
    >
  >
  lendTimeoutMs?: number
  connectWaitMs?: number
  now?: () => number
  random?: () => number
  logger?: Logger
}

export type BorrowedTurnLeaseCheckResult =
  | { action: 'ok'; expiresAtMs: number }
  | { action: 'hot_reloaded'; expiresAtMs: number }
  | { action: 'restart_required'; expiresAtMs: number }

export interface ResolvedBorrowedRuntimePin {
  accountId: string
  agyGeminiDir?: string
  codexAuthJsonPath?: string
  accountLeaseExpiresAtMs: number
  accountIsBorrowed: true
}

/**
 * 订阅账号租借、单点 Quota 采集与多账号调度协调服务：
 * - Host 侧：处理 `account.lend` / `account.status`，维护单主刷新、活跃预续期与单点 Quota 采集；
 * - Borrower 侧：处理 `account.revoke`、按需借用短期凭据、NS2 变更即时 `unlent` 清理；
 * - 集群调度侧：通过 5s 心跳聚合全集群 Quota 与 `activeSessions`，落地 3 条选号铁律与 429/401 故障转移。
 */
export class AccountService {
  readonly selfDeviceId: string
  readonly refresher: HostAccountRefresher
  readonly quotaProber: HostQuotaProber
  readonly leaseClient: AccountLeaseClient
  readonly scheduler: AccountScheduler
  readonly snapshots = new ClusterAccountSnapshotStore()

  private readonly root: string
  private readonly home: string | undefined
  private readonly getAccounts: () => readonly SubscriptionAccountConfig[]
  private readonly getPeerTransport: () => AccountServicePeerTransport | null
  private readonly getActiveAccountSessionCounts: () => Record<string, number>
  private readonly onLocalAccountSnapshotsChanged:
    | ((snapshots: AccountRuntimeSnapshot[]) => void)
    | undefined
  private readonly now: () => number
  private readonly logger: Logger

  /** Host 侧追踪曾借用过某账号的远端 peerDeviceId，用于取消共享/禁用时主动发 `account.revoke`。 */
  private readonly activeBorrowers = new Map<string, Set<string>>()
  /** 上次观察到的本机宿主机账号快照，用于检测禁用/取消共享/删除变更。 */
  private prevHostAccounts = new Map<string, SubscriptionAccountConfig>()
  /** 宿主机本机账号最近一次异步探测到的脱敏运行态缓存（供 5s 心跳纯内存零 I/O 读取）。 */
  private readonly localHostStatusCache = new Map<string, AccountRuntimeSnapshot>()

  constructor(options: AccountServiceOptions) {
    this.root = options.root
    this.home = options.home
    this.selfDeviceId = options.selfDeviceId
    this.getAccounts = options.getAccounts
    this.getPeerTransport = options.getPeerTransport
    this.getActiveAccountSessionCounts = options.getActiveAccountSessionCounts ?? (() => ({}))
    this.onLocalAccountSnapshotsChanged = options.onLocalAccountSnapshotsChanged
    this.now = options.now ?? (() => Date.now())
    this.logger = options.logger ?? silentLogger

    this.refresher = new HostAccountRefresher({
      root: options.root,
      ...(options.home !== undefined ? { home: options.home } : {}),
      selfDeviceId: options.selfDeviceId,
      getAccounts: options.getAccounts,
      resolveBinPath: options.resolveBinPath,
      ...(options.getProxyEnv !== undefined ? { getProxyEnv: options.getProxyEnv } : {}),
      ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
      ...(options.refresherOverrides ?? {}),
      now: this.now,
      ...(options.random !== undefined ? { random: options.random } : {}),
      logger: this.logger,
    })

    this.leaseClient = new AccountLeaseClient({
      root: options.root,
      selfDeviceId: options.selfDeviceId,
      getPeerTransport: options.getPeerTransport,
      ...(options.lendTimeoutMs !== undefined ? { lendTimeoutMs: options.lendTimeoutMs } : {}),
      ...(options.connectWaitMs !== undefined ? { connectWaitMs: options.connectWaitMs } : {}),
      now: this.now,
      logger: this.logger,
    })

    this.scheduler = new AccountScheduler({
      selfDeviceId: options.selfDeviceId,
      getAccounts: options.getAccounts,
      getClusterSnapshots: () => {
        this.refreshSelfSnapshotsIntoStore()
        return this.snapshots.getMap()
      },
      isDeviceOnline: deviceId =>
        deviceId === this.selfDeviceId || (this.getPeerTransport()?.isOnline?.(deviceId) ?? false),
      hasOfflineGraceLease: (account, nowMs) =>
        this.leaseClient.hasCachedGraceLeaseSync(account, nowMs),
      now: this.now,
    })

    this.quotaProber = new HostQuotaProber({
      root: options.root,
      ...(options.home !== undefined ? { home: options.home } : {}),
      selfDeviceId: options.selfDeviceId,
      getAccounts: options.getAccounts,
      resolveBinPath: options.resolveBinPath,
      refresher: this.refresher,
      getActiveSessionCount: accountId => this.getActiveAccountSessionCounts()[accountId] ?? 0,
      ...(options.getProxyEnv !== undefined ? { getProxyEnv: options.getProxyEnv } : {}),
      ...(options.baseEnv !== undefined ? { baseEnv: options.baseEnv } : {}),
      ...(options.quotaProberOverrides ?? {}),
      onQuotaUpdated: (accountId, quota) => {
        const acc = this.getAccounts().find(item => item.id === accountId)
        this.scheduler.onQuotaRefreshed(accountId, quota, acc?.identityFingerprint, this.now())
        const next = this.buildLocalAccountSnapshotsSync()
        this.onLocalAccountSnapshotsChanged?.(next)
      },
      now: this.now,
      ...(options.random !== undefined ? { random: options.random } : {}),
      logger: this.logger,
    })

    this.snapshotHostAccounts(this.getAccounts())
  }

  start(): void {
    this.refresher.startPreRenew()
    this.quotaProber.start()
    void this.refreshLocalHostStatusCache().catch(() => undefined)
    void this.leaseClient.reconcileWithAccounts(this.getAccounts()).catch(error => {
      this.logger.warn(`initial lease reconcile failed: ${redactAccountSecrets(String(error))}`)
    })
  }

  stop(): void {
    this.refresher.stopPreRenew()
    this.quotaProber.stop()
  }

  /** 处理远端 Peer 经 :8445 mTLS 发起的 `account.lend` 请求。 */
  async handlePeerLend(peerDeviceId: string, body: AccountLendBody): Promise<AccountLendResponse> {
    const account = this.findHostedAccount(body.accountId)
    if (account === undefined || account.engine !== body.engine) {
      throw new BrokerRequestError('ACCOUNT_NOT_FOUND', `本宿主机未托管账号 ${body.accountId} (${body.engine})`)
    }
    if (!account.enabled) throw new BrokerRequestError('ACCOUNT_DISABLED', `账号 ${account.id} 已停用`)
    if (!isAccountSharedWithDevice(account, peerDeviceId)) {
      throw new BrokerRequestError('NOT_ALLOWED', `设备 ${peerDeviceId} 不在账号 ${account.id} 的共享白名单内`)
    }
    let borrowers = this.activeBorrowers.get(account.id)
    if (borrowers === undefined) {
      borrowers = new Set()
      this.activeBorrowers.set(account.id, borrowers)
    }
    borrowers.add(peerDeviceId)

    try {
      return await this.refresher.lendAccount(account, {
        ...(body.rejectedTokenHash !== undefined ? { rejectedTokenHash: body.rejectedTokenHash } : {}),
        ...(body.minValidMs !== undefined ? { minValidMs: body.minValidMs } : {}),
      })
    } catch (error) {
      if (error instanceof BrokerRequestError && error.code === 'HOST_AUTH_EXPIRED') {
        void this.notifyBorrowersRevoked(account.id, 'expired', [peerDeviceId])
      }
      throw error
    }
  }

  /** 处理远端 Peer 经 :8445 mTLS 发起的 `account.status` 请求（支持 `forceQuotaRefresh` 单飞刷新）。 */
  async handlePeerStatus(
    peerDeviceId: string,
    body: AccountStatusBody,
  ): Promise<AccountStatusResponse> {
    const account = this.findHostedAccount(body.accountId)
    if (account === undefined) {
      throw new BrokerRequestError('ACCOUNT_NOT_FOUND', `本宿主机未托管账号 ${body.accountId}`)
    }
    if (!isAccountSharedWithDevice(account, peerDeviceId)) {
      throw new BrokerRequestError(
        'NOT_ALLOWED',
        `设备 ${peerDeviceId} 无权查询账号 ${account.id} 状态`,
      )
    }
    if (body.forceQuotaRefresh === true || body.rateLimitHitAtMs !== undefined) {
      await this.quotaProber
        .refreshQuota(account, {
          force: body.forceQuotaRefresh === true,
          urgent: true,
          ...(body.rateLimitHitAtMs !== undefined ? { rateLimitHitAtMs: body.rateLimitHitAtMs } : {}),
        })
        .catch(error => {
          this.logger.warn(`force quota refresh for ${account.id} failed: ${redactAccountSecrets(String(error))}`)
        })
    }
    const base = await this.refresher.getHostAccountStatus(account)
    const quota = this.quotaProber.getQuotaSnapshot(account.id)
    const activeSessions = this.getActiveAccountSessionCounts()[account.id] ?? 0
    const snapshot: AccountRuntimeSnapshot = normalizeAccountRuntimeSnapshotAt(
      { ...base, ...(quota !== undefined ? { quota } : {}), activeSessions },
      this.now(),
    )
    this.localHostStatusCache.set(account.id, snapshot)
    this.onLocalAccountSnapshotsChanged?.(this.buildLocalAccountSnapshotsSync())
    return { snapshot }
  }

  /** 一键纳管本机既有 ~/.gemini / ~/.codex 登录态（仅落盘 meta.json，不复制 refresh_token）。 */
  async handlePeerAdoptLocal(body: AccountAdoptLocalBody): Promise<AccountAdoptLocalPeerResponse> {
    return adoptLocalHostAccount(
      { root: this.root, ...(this.home !== undefined ? { home: this.home } : {}), selfDeviceId: this.selfDeviceId, now: this.now },
      body,
    )
  }

  /** 处理 Host 经 :8445 mTLS 主动发来的 `account.revoke` 通知，立刻清理本地租约。 */
  async handlePeerRevoke(
    peerDeviceId: string,
    body: AccountRevokeBody,
  ): Promise<AccountRevokeResponse> {
    const account = this.getAccounts().find(item => item.id === body.accountId)
    const localLease = await this.leaseClient.getLocalLease(body.accountId).catch(() => null)
    const authorizedSender =
      account === undefined ||
      account.hostDeviceId === peerDeviceId ||
      localLease?.hostDeviceId === peerDeviceId
    if (!authorizedSender) {
      throw new BrokerRequestError(
        'NOT_ALLOWED',
        `设备 ${peerDeviceId} 不是账号 ${body.accountId} 的宿主机，拒绝撤回请求`,
      )
    }
    const cleaned = await this.leaseClient.unlent(body.accountId, `peer_revoke:${body.reason}`)
    return { cleaned }
  }

  /** 响应 NS2 `agent.config` 变更：Borrower 即时清理失权租约，Host 尽力广播 `account.revoke`。 */
  async onAccountsConfigChanged(
    nextAccounts: readonly SubscriptionAccountConfig[] = this.getAccounts(),
  ): Promise<void> {
    await this.leaseClient.reconcileWithAccounts(nextAccounts)

    const nextById = new Map(nextAccounts.map(item => [item.id, item]))
    for (const [id, prev] of this.prevHostAccounts) {
      const next = nextById.get(id)
      const borrowers = this.activeBorrowers.get(id)
      if (next === undefined || next.hostDeviceId !== this.selfDeviceId) {
        if (prev.storageKind === 'managed') {
          await removeAccountStorage(this.root, id).catch(() => undefined)
        }
        if (borrowers !== undefined && borrowers.size > 0) {
          await this.notifyBorrowersRevoked(id, 'deleted', [...borrowers])
          this.activeBorrowers.delete(id)
        }
        continue
      }
      if (borrowers === undefined || borrowers.size === 0) continue
      if (!next.enabled && prev.enabled) {
        await this.notifyBorrowersRevoked(id, 'disabled', [...borrowers])
        this.activeBorrowers.delete(id)
        continue
      }
      const unsharedPeers = [...borrowers].filter(peerId => !isAccountSharedWithDevice(next, peerId))
      if (unsharedPeers.length > 0) {
        await this.notifyBorrowersRevoked(id, 'unshared', unsharedPeers)
        for (const peerId of unsharedPeers) borrowers.delete(peerId)
      }
    }

    this.snapshotHostAccounts(nextAccounts)
    void this.refreshLocalHostStatusCache().catch(() => undefined)
  }

  /** 接收远端节点经 5s 心跳 / `/peer/info` 上报的账号运行态快照，实时驱动调度器与冷却解冻。 */
  onPeerAccountSnapshots(
    peerDeviceId: string,
    list: readonly AccountRuntimeSnapshot[],
  ): void {
    if (peerDeviceId === this.selfDeviceId) return
    const nowMs = this.now()
    this.snapshots.replaceDeviceSnapshots(peerDeviceId, list)
    for (const snap of list) {
      this.scheduler.observeSnapshot(peerDeviceId, snap, nowMs)
    }
  }

  /** 远端节点断线时立刻清零其活跃会话软并发计数。 */
  onPeerDisconnected(peerDeviceId: string): void {
    if (peerDeviceId === this.selfDeviceId) return
    this.snapshots.markDeviceDisconnected(peerDeviceId)
  }

  /** 异步刷新本机托管账号的脱敏认证状态缓存。 */
  async refreshLocalHostStatusCache(): Promise<void> {
    const hosted = this.getAccounts().filter(item => item.hostDeviceId === this.selfDeviceId)
    const hostedIds = new Set(hosted.map(item => item.id))
    for (const id of [...this.localHostStatusCache.keys()]) {
      if (!hostedIds.has(id)) this.localHostStatusCache.delete(id)
    }
    for (const acc of hosted) {
      const snap = await this.refresher.getHostAccountStatus(acc).catch(() => null)
      if (snap !== null) this.localHostStatusCache.set(acc.id, snap)
    }
    this.refreshSelfSnapshotsIntoStore()
  }

  /** 纯内存构造本节点需随 5s 心跳 / `/peer/info` 广播的轻量账号运行态快照数组。 */
  buildLocalAccountSnapshotsSync(): AccountRuntimeSnapshot[] {
    return this.refreshSelfSnapshotsIntoStore()
  }

  /** 统一选号与隔离路径解析（接入 `AgentConfigManager.resolve` 与 `resolveTuiEnv`）。 */
  selectAccountForRuntime(input: {
    engine: SubscriptionAccountEngine
    preferredAccountId?: string
    accountPinned?: boolean
    excludeAccountIds?: readonly string[]
  }): Promise<SelectedSubscriptionAccountRuntime> {
    return selectAccountForRuntime(
      {
        root: this.root,
        ...(this.home !== undefined ? { home: this.home } : {}),
        selfDeviceId: this.selfDeviceId,
        scheduler: this.scheduler,
        quotaProber: this.quotaProber,
        leaseClient: this.leaseClient,
        now: this.now,
        logger: this.logger,
      },
      input,
    )
  }

  /** 回合前预检当前绑定账号健康状态。 */
  preflightTurnAccount(input: {
    engine: SubscriptionAccountEngine; accountId: string; accountPinned?: boolean
  }): TurnAccountPreflightResult {
    return preflightTurnAccount({ getAccounts: this.getAccounts, scheduler: this.scheduler }, input)
  }

  /** 429 / 401 启动期或零副作用回合失败处理与同引擎自动故障转移决策。 */
  handleTurnAccountFailure(input: {
    engine: SubscriptionAccountEngine; accountId: string; accountPinned?: boolean
    failureKind: 'rate_limit' | 'auth'; excludeAccountIds: readonly string[]; authRetriedSameAccount?: boolean
  }): Promise<TurnAccountFailureDecision> {
    const transport = this.getPeerTransport()
    return coordinateTurnAccountFailure(
      {
        selfDeviceId: this.selfDeviceId, getAccounts: this.getAccounts, scheduler: this.scheduler,
        refresher: this.refresher, quotaProber: this.quotaProber, leaseClient: this.leaseClient,
        ...(transport?.requestStatus !== undefined
          ? { requestRemoteStatus: (hostId, body, timeoutMs) => transport.requestStatus!(hostId, body, timeoutMs) }
          : {}),
        onRemoteSnapshotReceived: (deviceId, snapshot) => {
          this.snapshots.upsertDeviceSnapshot(deviceId, snapshot)
          this.scheduler.observeSnapshot(deviceId, snapshot, this.now())
        },
        now: this.now, logger: this.logger,
      },
      input,
    )
  }

  /** 响应设备吊销事件：清理来自被吊销 Host 的本地租约，并从活跃借用记录移除该设备。 */
  async onDeviceRevoked(deviceId: string): Promise<void> {
    for (const borrowers of this.activeBorrowers.values()) {
      borrowers.delete(deviceId)
    }
    await this.leaseClient.unlentByHostDevice(deviceId)
  }

  /** Borrower 按需借用指定远端账号。 */
  async borrowAccount(
    accountId: string,
    options?: EnsureAccountLeaseOptions,
  ): Promise<MaterializedAccountLease> {
    const account = this.getAccounts().find(item => item.id === accountId)
    if (account === undefined) {
      await this.leaseClient.unlent(accountId, 'deleted')
      throw new BrokerRequestError('ACCOUNT_NOT_FOUND', `未找到订阅账号 ${accountId}`)
    }
    return this.leaseClient.ensureLease(account, options)
  }

  /**
   * 为 `AgentConfigManager` 解析跨机借用账号的隔离路径与租约元信息：
   * - 显式指定远端 `accountId` 时借用该账号；
   * - 未指定 `accountId` 时仅在本机无本地账号时按顺序尝试借用首个可用的共享远端账号。
   */
  async resolveBorrowedRuntimePin(input: {
    engine: SubscriptionAccountEngine
    accountId?: string
    accounts?: readonly SubscriptionAccountConfig[]
  }): Promise<ResolvedBorrowedRuntimePin | null> {
    const list = input.accounts ?? this.getAccounts()
    if (input.accountId !== undefined) {
      const account = list.find(item => item.id === input.accountId)
      if (account === undefined || account.hostDeviceId === this.selfDeviceId) return null
      if (account.engine !== input.engine) {
        throw new BrokerRequestError('BAD_REQUEST', `账号 ${account.id} 不属于 ${input.engine}`)
      }
      const lease = await this.leaseClient.ensureLease(account)
      return this.leaseToRuntimePin(lease)
    }

    const remoteCandidates = list.filter(
      item =>
        item.engine === input.engine &&
        item.enabled &&
        item.hostDeviceId !== this.selfDeviceId &&
        isAccountSharedWithDevice(item, this.selfDeviceId),
    )
    let lastError: unknown
    for (const candidate of remoteCandidates) {
      try {
        const lease = await this.leaseClient.ensureLease(candidate)
        return this.leaseToRuntimePin(lease)
      } catch (error) {
        lastError = error
        this.logger.warn(
          `failed to borrow remote ${input.engine} account ${candidate.id}: ${redactAccountSecrets(String(error))}`,
        )
      }
    }
    if (lastError !== undefined && remoteCandidates.length > 0) {
      throw lastError
    }
    return null
  }

  /**
   * 回合前租约检查（`chat.send` 派发前由 `ChatManager` 调用）：
   * - 借用 `codex` 剩余 `< 6h`：续借并原子热覆写 `auth.json`（零进程重启）；
   * - 借用 `agy` 剩余 `< 38m`：续借并更新 `account-leases/<id>/...`，返回 `restart_required` 由上层平滑重建进程。
   */
  async ensureBorrowedTurnLease(input: {
    engine: SubscriptionAccountEngine
    accountId: string
    currentLeaseExpiresAtMs?: number
  }): Promise<BorrowedTurnLeaseCheckResult> {
    const account = this.getAccounts().find(item => item.id === input.accountId)
    if (account === undefined) {
      await this.leaseClient.unlent(input.accountId, 'deleted')
      throw new BrokerRequestError('ACCOUNT_NOT_FOUND', `账号 ${input.accountId} 已被删除`)
    }
    if (account.hostDeviceId === this.selfDeviceId) {
      return { action: 'ok', expiresAtMs: Number.MAX_SAFE_INTEGER }
    }
    if (!account.enabled) {
      await this.leaseClient.unlent(account.id, 'disabled')
      throw new BrokerRequestError('ACCOUNT_DISABLED', `账号 ${account.id} 已停用`)
    }
    if (!isAccountSharedWithDevice(account, this.selfDeviceId)) {
      await this.leaseClient.unlent(account.id, 'unshared')
      throw new BrokerRequestError('NOT_ALLOWED', `当前设备已被移出账号 ${account.id} 共享范围`)
    }

    const nowMs = this.now()
    const thresholdMs =
      input.engine === 'codex'
        ? BORROWER_CODEX_HOT_RENEW_THRESHOLD_MS
        : BORROWER_AGY_RESTART_THRESHOLD_MS

    const localLease = await this.leaseClient.getLocalLease(account.id).catch(() => null)
    const effectiveExpiresAtMs =
      input.engine === 'agy'
        ? (input.currentLeaseExpiresAtMs ?? localLease?.expiresAtMs ?? 0)
        : (localLease?.expiresAtMs ?? input.currentLeaseExpiresAtMs ?? 0)

    if (effectiveExpiresAtMs - nowMs >= thresholdMs && localLease !== null) {
      return { action: 'ok', expiresAtMs: effectiveExpiresAtMs }
    }

    // codex：即便磁盘租约尚未不足阈值，只要需要更新就 forceRefresh 热覆写 auth.json；
    // agy：若磁盘上已由其他会话续好较新租约，可直接复用新租约并触发当前进程重启加载。
    const needNetworkRefresh = localLease === null || localLease.expiresAtMs - nowMs < thresholdMs
    const renewed = needNetworkRefresh
      ? await this.leaseClient.ensureLease(account, { forceRefresh: true })
      : await this.leaseClient.ensureLease(account)

    return input.engine === 'codex'
      ? { action: 'hot_reloaded', expiresAtMs: renewed.expiresAtMs }
      : { action: 'restart_required', expiresAtMs: renewed.expiresAtMs }
  }

  private leaseToRuntimePin(lease: MaterializedAccountLease): ResolvedBorrowedRuntimePin {
    return {
      accountId: lease.accountId,
      ...(lease.agyGeminiDir !== undefined ? { agyGeminiDir: lease.agyGeminiDir } : {}),
      ...(lease.codexAuthJsonPath !== undefined
        ? { codexAuthJsonPath: lease.codexAuthJsonPath }
        : {}),
      accountLeaseExpiresAtMs: lease.expiresAtMs,
      accountIsBorrowed: true,
    }
  }

  private refreshSelfSnapshotsIntoStore(): AccountRuntimeSnapshot[] {
    const list = buildSelfAccountSnapshots({
      selfDeviceId: this.selfDeviceId,
      accounts: this.getAccounts(),
      activeSessionCounts: this.getActiveAccountSessionCounts(),
      localHostStatusCache: this.localHostStatusCache,
      isCircuitBroken: id => this.refresher.isCircuitBroken(id),
      getQuotaSnapshot: id => this.quotaProber.getQuotaSnapshot(id),
      nowMs: this.now(),
    })
    this.snapshots.replaceDeviceSnapshots(this.selfDeviceId, list)
    return list
  }

  private findHostedAccount(accountId: string): SubscriptionAccountConfig | undefined {
    return this.getAccounts().find(
      item => item.id === accountId && item.hostDeviceId === this.selfDeviceId,
    )
  }

  private snapshotHostAccounts(accounts: readonly SubscriptionAccountConfig[]): void {
    this.prevHostAccounts = new Map(
      accounts
        .filter(item => item.hostDeviceId === this.selfDeviceId)
        .map(item => [item.id, item]),
    )
  }

  private async notifyBorrowersRevoked(
    accountId: string,
    reason: AccountRevokeReason,
    peerDeviceIds: readonly string[],
  ): Promise<void> {
    const transport = this.getPeerTransport()
    if (transport?.sendRevoke === undefined) return
    await Promise.allSettled(
      peerDeviceIds.map(async peerId => {
        if (peerId === this.selfDeviceId) return
        if (transport.isOnline !== undefined && !transport.isOnline(peerId)) return
        await transport
          .sendRevoke!(peerId, { accountId, reason }, REVOKE_NOTIFY_TIMEOUT_MS)
          .catch(error => {
            this.logger.debug(
              `best-effort account.revoke to ${peerId} for ${accountId} failed: ${redactAccountSecrets(String(error))}`,
            )
          })
      }),
    )
  }
}
