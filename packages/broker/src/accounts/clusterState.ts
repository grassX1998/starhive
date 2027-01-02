import {
  normalizeAccountRuntimeSnapshotAt,
  type AccountAdoptLocalBody,
  type AccountAdoptLocalPeerResponse,
  type AccountRuntimeSnapshot,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import type { AccountLeaseClient } from './leaseClient.js'
import type { HostQuotaProber } from './quotaProber.js'
import type { HostAccountRefresher } from './refresher.js'
import type { AccountScheduler } from './scheduler.js'
import {
  AccountStoreError,
  bindHostHomeAccount,
  resolveHostAccountCredentialLocation,
} from './store.js'
import { redactAccountSecrets } from './tokenCodec.js'

const STATUS_REFRESH_TIMEOUT_MS = 15_000

export type SelectedSubscriptionAccountRuntime =
  | {
      ok: true
      accountId: string
      agyGeminiDir?: string
      codexAuthJsonPath?: string
      accountLeaseExpiresAtMs?: number
      accountIsBorrowed?: boolean
      switchedFrom?: string
      switchReason?: string
    }
  | {
      ok: false
      noConfiguredAccounts: boolean
      reason: string
    }

export interface SelectAccountForRuntimeDeps {
  root: string
  home?: string
  selfDeviceId: string
  scheduler: AccountScheduler
  quotaProber: HostQuotaProber
  leaseClient: AccountLeaseClient
  now: () => number
  logger?: Logger
}

/**
 * 统一选号与隔离路径解析（接入 `AgentConfigManager.resolve` 与 `resolveTuiEnv`）：
 * - 按 3 条选号铁律与会话粘性选出最优同引擎账号；
 * - 本机托管直接解析本地隔离目录，远端托管自动借用短期租约；
 * - 若未锁定且远端借用瞬间失败，自动排除并重试下一个可用账号。
 */
export async function selectAccountForRuntime(
  deps: SelectAccountForRuntimeDeps,
  input: {
    engine: SubscriptionAccountEngine
    preferredAccountId?: string
    accountPinned?: boolean
    excludeAccountIds?: readonly string[]
  },
): Promise<SelectedSubscriptionAccountRuntime> {
  const logger = deps.logger ?? silentLogger
  const tried = new Set<string>(input.excludeAccountIds ?? [])
  let firstSwitchedFrom: string | undefined
  let firstSwitchReason: string | undefined

  for (let attempt = 0; attempt < 8; attempt += 1) {
    const picked = deps.scheduler.pickAccount({
      engine: input.engine,
      ...(input.preferredAccountId !== undefined
        ? { preferredAccountId: input.preferredAccountId }
        : {}),
      ...(input.accountPinned === true ? { accountPinned: true } : {}),
      ...(tried.size > 0 ? { excludeAccountIds: [...tried] } : {}),
    })
    if (!picked.ok) {
      return { ok: false, noConfiguredAccounts: picked.noConfiguredAccounts, reason: picked.reason }
    }
    if (firstSwitchedFrom === undefined && picked.switchedFrom !== undefined) {
      firstSwitchedFrom = picked.switchedFrom
      firstSwitchReason = picked.switchReason
    }
    const account = picked.account
    deps.quotaProber.noteAccountActivity(account.id)

    if (account.hostDeviceId === deps.selfDeviceId) {
      const loc = resolveHostAccountCredentialLocation(deps.root, deps.home, account)
      if (loc === null || loc.engine !== input.engine) {
        if (input.accountPinned === true) {
          return {
            ok: false,
            noConfiguredAccounts: false,
            reason: `无法解析账号 ${account.label} 的本地凭据目录`,
          }
        }
        tried.add(account.id)
        continue
      }
      return {
        ok: true,
        accountId: account.id,
        ...(loc.engine === 'agy' ? { agyGeminiDir: loc.geminiDir } : {}),
        ...(loc.engine === 'codex' ? { codexAuthJsonPath: loc.authJsonPath } : {}),
        ...(firstSwitchedFrom !== undefined ? { switchedFrom: firstSwitchedFrom } : {}),
        ...(firstSwitchReason !== undefined ? { switchReason: firstSwitchReason } : {}),
      }
    }

    try {
      const lease = await deps.leaseClient.ensureLease(account)
      return {
        ok: true,
        accountId: lease.accountId,
        ...(lease.agyGeminiDir !== undefined ? { agyGeminiDir: lease.agyGeminiDir } : {}),
        ...(lease.codexAuthJsonPath !== undefined
          ? { codexAuthJsonPath: lease.codexAuthJsonPath }
          : {}),
        accountLeaseExpiresAtMs: lease.expiresAtMs,
        accountIsBorrowed: true,
        ...(firstSwitchedFrom !== undefined ? { switchedFrom: firstSwitchedFrom } : {}),
        ...(firstSwitchReason !== undefined ? { switchReason: firstSwitchReason } : {}),
      }
    } catch (error) {
      if (error instanceof BrokerRequestError && error.code === 'HOST_AUTH_EXPIRED') {
        deps.scheduler.markAuthExpired(account.id, error.message, deps.now())
      }
      const safeMsg = redactAccountSecrets(error instanceof Error ? error.message : String(error))
      if (input.accountPinned === true) {
        return { ok: false, noConfiguredAccounts: false, reason: safeMsg }
      }
      logger.warn(`scheduled account ${account.id} borrow failed; trying next candidate: ${safeMsg}`)
      tried.add(account.id)
    }
  }
  return { ok: false, noConfiguredAccounts: false, reason: `当前无可用 ${input.engine} 订阅账号` }
}

export interface TurnAccountPreflightResult {
  action: 'keep' | 'switch' | 'blocked'
  nextAccountId?: string
  nextLabel?: string
  previousLabel?: string
  reason?: string
}

export type TurnAccountFailureDecision =
  | {
      action: 'retry_same'
      accountId: string
      expiresAtMs?: number
      isBorrowed: boolean
      noticeMessage: string
    }
  | {
      action: 'switch'
      previousAccountId: string
      previousLabel: string
      nextAccountId: string
      nextLabel: string
      noticeMessage: string
    }
  | {
      action: 'abort'
      reason: string
    }

export interface AccountFailureCoordinatorDeps {
  selfDeviceId: string
  getAccounts: () => readonly SubscriptionAccountConfig[]
  scheduler: AccountScheduler
  refresher: HostAccountRefresher
  quotaProber: HostQuotaProber
  leaseClient: AccountLeaseClient
  requestRemoteStatus?: (
    hostDeviceId: string,
    body: { accountId: string; forceQuotaRefresh?: boolean; rateLimitHitAtMs?: number },
    timeoutMs: number,
  ) => Promise<{ snapshot: AccountRuntimeSnapshot }>
  onRemoteSnapshotReceived: (deviceId: string, snapshot: AccountRuntimeSnapshot) => void
  now: () => number
  logger?: Logger
}

/**
 * 集群账号快照内存聚合表（deviceId -> accountId -> snapshot）：
 * - 宿主机上报权威 `authState` / `quota` / `identityFingerprint`；
 * - 所有在线节点上报各自的 `activeSessions` 软并发计数；
 * - 节点断线时立刻清零该节点的 `activeSessions`，避免僵尸并发计数阻塞调度。
 */
export class ClusterAccountSnapshotStore {
  private readonly byDevice = new Map<string, Map<string, AccountRuntimeSnapshot>>()

  getMap(): ReadonlyMap<string, ReadonlyMap<string, AccountRuntimeSnapshot>> {
    return this.byDevice
  }

  replaceDeviceSnapshots(
    deviceId: string,
    snapshots: readonly AccountRuntimeSnapshot[],
  ): void {
    const next = new Map<string, AccountRuntimeSnapshot>()
    for (const snap of snapshots) {
      next.set(snap.accountId, snap)
    }
    if (next.size === 0) {
      this.byDevice.delete(deviceId)
    } else {
      this.byDevice.set(deviceId, next)
    }
  }

  upsertDeviceSnapshot(deviceId: string, snapshot: AccountRuntimeSnapshot): void {
    let devMap = this.byDevice.get(deviceId)
    if (devMap === undefined) {
      devMap = new Map()
      this.byDevice.set(deviceId, devMap)
    }
    devMap.set(snapshot.accountId, snapshot)
  }

  /** 远端节点断线时清零其 `activeSessions`（保留 Host 最近 Quota 供离线宽限判断）。 */
  markDeviceDisconnected(deviceId: string): void {
    const devMap = this.byDevice.get(deviceId)
    if (devMap === undefined) return
    for (const [accId, snap] of devMap) {
      if (snap.activeSessions > 0) {
        devMap.set(accId, { ...snap, activeSessions: 0 })
      }
    }
  }

  /** 读取并无感归零全集群指定节点上报的快照列表。 */
  listDeviceSnapshotsAt(deviceId: string, nowMs: number): AccountRuntimeSnapshot[] {
    const devMap = this.byDevice.get(deviceId)
    if (devMap === undefined) return []
    return [...devMap.values()].map(s => normalizeAccountRuntimeSnapshotAt(s, nowMs))
  }
}

/** 纯内存构造本节点需随 5s 心跳 / `/peer/info` 广播的轻量账号运行态快照数组。 */
export function buildSelfAccountSnapshots(input: {
  selfDeviceId: string
  accounts: readonly SubscriptionAccountConfig[]
  activeSessionCounts: Readonly<Record<string, number>>
  localHostStatusCache: ReadonlyMap<string, AccountRuntimeSnapshot>
  isCircuitBroken: (accountId: string) => boolean
  getQuotaSnapshot: (accountId: string) => AccountRuntimeSnapshot['quota']
  nowMs: number
}): AccountRuntimeSnapshot[] {
  const list: AccountRuntimeSnapshot[] = []
  for (const acc of input.accounts) {
    const activeSessions = Math.max(0, Math.floor(input.activeSessionCounts[acc.id] ?? 0))
    if (acc.hostDeviceId === input.selfDeviceId) {
      const cached = input.localHostStatusCache.get(acc.id)
      const quota = input.getQuotaSnapshot(acc.id)
      const authState = input.isCircuitBroken(acc.id) ? 'expired' : (cached?.authState ?? 'ok')
      const email = cached?.accountEmail ?? acc.accountEmail
      const fp = cached?.identityFingerprint ?? acc.identityFingerprint
      list.push(
        normalizeAccountRuntimeSnapshotAt(
          {
            accountId: acc.id,
            engine: acc.engine,
            authState,
            ...(cached?.authError !== undefined ? { authError: cached.authError } : {}),
            ...(email !== undefined ? { accountEmail: email } : {}),
            ...(fp !== undefined ? { identityFingerprint: fp } : {}),
            ...(quota !== undefined ? { quota } : {}),
            activeSessions,
            updatedAtMs: Math.max(cached?.updatedAtMs ?? 0, quota?.checkedAtMs ?? 0, input.nowMs),
          },
          input.nowMs,
        ),
      )
    } else if (activeSessions > 0) {
      list.push({
        accountId: acc.id,
        engine: acc.engine,
        authState: 'ok',
        ...(acc.identityFingerprint !== undefined
          ? { identityFingerprint: acc.identityFingerprint }
          : {}),
        activeSessions,
        updatedAtMs: input.nowMs,
      })
    }
  }
  return list
}

/** 回合前预检：校验会话已绑定账号是否仍健康，不可用且未锁定时择优切换同引擎账号。 */
export function preflightTurnAccount(
  deps: Pick<AccountFailureCoordinatorDeps, 'getAccounts' | 'scheduler'>,
  input: {
    engine: SubscriptionAccountEngine
    accountId: string
    accountPinned?: boolean
  },
): TurnAccountPreflightResult {
  const prevAcc = deps.getAccounts().find(item => item.id === input.accountId)
  const previousLabel = prevAcc?.label ?? input.accountId
  const outcome = deps.scheduler.pickAccount({
    engine: input.engine,
    preferredAccountId: input.accountId,
    ...(input.accountPinned === true ? { accountPinned: true } : {}),
  })
  if (!outcome.ok) {
    return {
      action: input.accountPinned === true ? 'blocked' : 'keep',
      previousLabel,
      reason: outcome.reason,
    }
  }
  if (outcome.account.id === input.accountId) {
    return { action: 'keep' }
  }
  return {
    action: 'switch',
    nextAccountId: outcome.account.id,
    nextLabel: outcome.account.label,
    previousLabel,
    ...(outcome.switchReason !== undefined ? { reason: outcome.switchReason } : {}),
  }
}

/**
 * 429 / 401 回合故障转移协调器：
 * - `rate_limit`：标记 5min 冷却 + 触发 Host Quota 单飞刷新（新 Quota <96% 提前解冻），再选下一个同引擎账号；
 * - `auth`：先携 `rejectedTokenHash` 重借 1 次（或本机刷新 1 次），失败再标 expired 并切换同引擎下一个可用账号。
 */
export async function coordinateTurnAccountFailure(
  deps: AccountFailureCoordinatorDeps,
  input: {
    engine: SubscriptionAccountEngine
    accountId: string
    accountPinned?: boolean
    failureKind: 'rate_limit' | 'auth'
    excludeAccountIds: readonly string[]
    authRetriedSameAccount?: boolean
  },
): Promise<TurnAccountFailureDecision> {
  const logger = deps.logger ?? silentLogger
  const nowMs = deps.now()
  const accounts = deps.getAccounts()
  const failedAccount = accounts.find(item => item.id === input.accountId)
  const previousLabel = failedAccount?.label ?? input.accountId

  if (input.failureKind === 'rate_limit') {
    deps.scheduler.markRateLimited(input.accountId, '上游返回 429 / 配额耗尽', nowMs)
    // 异步触发宿主机单飞 Quota 刷新（新 Quota <96% 时将立即提前解冻冷却）
    if (failedAccount !== undefined) {
      triggerHostQuotaRefreshAfterRateLimit(deps, failedAccount, nowMs, logger)
    }
    if (input.accountPinned === true) {
      return {
        action: 'abort',
        reason: `已锁定账号 ${previousLabel} 触发限流，已进入 5 分钟冷却（未自动切换）`,
      }
    }
    const exclude = [...new Set([...input.excludeAccountIds, input.accountId])]
    const next = deps.scheduler.pickAccount({
      engine: input.engine,
      excludeAccountIds: exclude,
    })
    if (!next.ok) {
      return { action: 'abort', reason: next.reason }
    }
    return {
      action: 'switch',
      previousAccountId: input.accountId,
      previousLabel,
      nextAccountId: next.account.id,
      nextLabel: next.account.label,
      noticeMessage: `账号「${previousLabel}」触发限流（已冷却 5 分钟），已自动切换至「${next.account.label}」继续执行`,
    }
  }

  // 401 / HOST_AUTH_EXPIRED：先携 rejectedTokenHash 重借一次（或宿主机单飞刷新一次）
  if (input.authRetriedSameAccount !== true && failedAccount !== undefined && failedAccount.enabled) {
    try {
      if (failedAccount.hostDeviceId === deps.selfDeviceId) {
        const refreshed = await deps.refresher.triggerSingleFlightRefresh(failedAccount)
        deps.scheduler.clearAuthExpired(failedAccount.id, failedAccount.identityFingerprint)
        return {
          action: 'retry_same',
          accountId: failedAccount.id,
          expiresAtMs: refreshed.expiresAtMs,
          isBorrowed: false,
          noticeMessage: `账号「${previousLabel}」凭据刚过期，已自动刷新并重试本轮`,
        }
      }
      const localLease = await deps.leaseClient.getLocalLease(failedAccount.id).catch(() => null)
      const renewed = await deps.leaseClient.ensureLease(failedAccount, {
        forceRefresh: true,
        ...(localLease?.accessTokenHash !== undefined
          ? { rejectedTokenHash: localLease.accessTokenHash }
          : {}),
      })
      deps.scheduler.clearAuthExpired(failedAccount.id, renewed.identityFingerprint)
      return {
        action: 'retry_same',
        accountId: failedAccount.id,
        expiresAtMs: renewed.expiresAtMs,
        isBorrowed: true,
        noticeMessage: `借用账号「${previousLabel}」短期令牌失效，已向宿主机重借新令牌并重试本轮`,
      }
    } catch (error) {
      logger.warn(
        `auth retry for account ${failedAccount.id} failed; marking expired: ${redactAccountSecrets(String(error))}`,
      )
    }
  }

  deps.scheduler.markAuthExpired(input.accountId, '上游认证失败（401）', nowMs)
  if (input.accountPinned === true) {
    return {
      action: 'abort',
      reason: `已锁定账号 ${previousLabel} 认证已过期，请在宿主机重新登录`,
    }
  }
  const exclude = [...new Set([...input.excludeAccountIds, input.accountId])]
  const next = deps.scheduler.pickAccount({
    engine: input.engine,
    excludeAccountIds: exclude,
  })
  if (!next.ok) {
    return { action: 'abort', reason: next.reason }
  }
  return {
    action: 'switch',
    previousAccountId: input.accountId,
    previousLabel,
    nextAccountId: next.account.id,
    nextLabel: next.account.label,
    noticeMessage: `账号「${previousLabel}」认证已过期，已自动切换至「${next.account.label}」继续执行`,
  }
}

function triggerHostQuotaRefreshAfterRateLimit(
  deps: AccountFailureCoordinatorDeps,
  account: SubscriptionAccountConfig,
  rateLimitHitAtMs: number,
  logger: Logger,
): void {
  if (account.hostDeviceId === deps.selfDeviceId) {
    void deps.quotaProber
      .refreshQuota(account, {
        force: true,
        urgent: true,
        rateLimitHitAtMs,
      })
      .then(quota => {
        if (quota !== undefined) {
          deps.scheduler.onQuotaRefreshed(account.id, quota, account.identityFingerprint, deps.now())
        }
      })
      .catch(error => {
        logger.debug(
          `host quota refresh after rate limit failed for ${account.id}: ${redactAccountSecrets(String(error))}`,
        )
      })
    return
  }

  if (deps.requestRemoteStatus === undefined) return
  void deps
    .requestRemoteStatus(
      account.hostDeviceId,
      {
        accountId: account.id,
        forceQuotaRefresh: true,
        rateLimitHitAtMs,
      },
      STATUS_REFRESH_TIMEOUT_MS,
    )
    .then(res => {
      deps.onRemoteSnapshotReceived(account.hostDeviceId, res.snapshot)
    })
    .catch(error => {
      logger.debug(
        `remote account.status quota refresh failed for ${account.id}: ${redactAccountSecrets(String(error))}`,
      )
    })
}

/** 一键纳管本机既有 ~/.gemini / ~/.codex 登录态为 `host-home` 订阅账号（绝不复制 refresh_token）。 */
export async function adoptLocalHostAccount(
  deps: { root: string; home?: string; selfDeviceId: string; now: () => number },
  body: AccountAdoptLocalBody,
): Promise<AccountAdoptLocalPeerResponse> {
  if (deps.home === undefined || deps.home.trim().length === 0) {
    throw new BrokerRequestError('NOT_FOUND', '当前节点未配置宿主 HOME 目录，无法纳管本机登录')
  }
  const defaultLabel = body.engine === 'agy' ? 'Antigravity 本机订阅' : 'Codex 本机订阅'
  try {
    const account = await bindHostHomeAccount({
      root: deps.root,
      home: deps.home,
      engine: body.engine,
      hostDeviceId: deps.selfDeviceId,
      label: body.label?.trim() || defaultLabel,
      ...(body.accountId !== undefined ? { accountId: body.accountId } : {}),
      ...(body.sharedTo !== undefined ? { sharedTo: body.sharedTo } : {}),
      ...(body.maxConcurrent !== undefined ? { maxConcurrent: body.maxConcurrent } : {}),
      ...(body.egressHint !== undefined ? { egressHint: body.egressHint } : {}),
      now: () => new Date(deps.now()),
    })
    return { account }
  } catch (error) {
    if (error instanceof AccountStoreError && error.code === 'HOST_HOME_UNAVAILABLE') {
      throw new BrokerRequestError('NOT_FOUND', `本机未检测到可用的 ${body.engine} 官方订阅登录态`)
    }
    throw error
  }
}
