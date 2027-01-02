import {
  isAccountSharedWithDevice,
  normalizeQuotaSnapshotAt,
  type AccountAuthState,
  type AccountQuotaSnapshot,
  type AccountRuntimeSnapshot,
  type QuotaWindow,
  type SubscriptionAccountConfig,
  type SubscriptionAccountEngine,
} from '@starhive/protocol'

/** 429 / 配额耗尽默认冷却时长：5 分钟。 */
export const ACCOUNT_RATE_LIMIT_COOLDOWN_MS = 5 * 60 * 1000
/** 新 Quota 刷新后最大窗口占用严格低于此阈值（<96%）时，立即提前解冻冷却。 */
export const ACCOUNT_COOLDOWN_EARLY_THAW_PERCENT = 96
/** 短窗口拥挤判定阈值（<80% 归入 Tier 1 非拥挤层）。 */
export const ACCOUNT_SHORT_WINDOW_CROWDED_PERCENT = 80
/** 长短窗口分界线（分钟）：> 1440 分钟（24h）视作长窗口（如周窗口），<= 1440 视作短窗口。 */
export const LONG_WINDOW_THRESHOLD_MINUTES = 1440
/** 本机宿主机账号轻微加权系数（分数相差 <=5% 时本机优先，降低跨机网络依赖）。 */
export const LOCAL_HOST_SCORE_BIAS = 0.95

export interface AccountSchedulerOptions {
  selfDeviceId: string
  getAccounts: () => readonly SubscriptionAccountConfig[]
  /** 获取全集群各节点最近上报的账号运行态快照（key: deviceId -> accountId -> snapshot）。 */
  getClusterSnapshots: () => ReadonlyMap<string, ReadonlyMap<string, AccountRuntimeSnapshot>>
  /** 判断目标宿主机当前是否在线（本机恒为 true）。 */
  isDeviceOnline: (deviceId: string) => boolean
  /** 当远端宿主机离线时，检查本地是否持有处于安全宽限期内的离线租约缓存。 */
  hasOfflineGraceLease?: (account: SubscriptionAccountConfig, nowMs: number) => boolean
  now?: () => number
}

export interface PickAccountInput {
  engine: SubscriptionAccountEngine
  /** 当前会话已绑定或首选的账号 ID（用于粘性保持或手动锁定）。 */
  preferredAccountId?: string
  /** 为 true 时严格锁定 `preferredAccountId`，绝不自动故障转移至其他账号。 */
  accountPinned?: boolean
  /** 本回合已失败需排除的账号 ID 集合（含其相同去重指纹的兄弟账号）。 */
  excludeAccountIds?: readonly string[]
}

export interface PickedAccountResult {
  ok: true
  account: SubscriptionAccountConfig
  /** 是否沿用了会话粘性账号（未切换）。 */
  sticky: boolean
  /** 若由原账号自动切换而来，记录原账号 ID 与切换原因。 */
  switchedFrom?: string
  switchReason?: string
  tier: 1 | 2
  score: number
  clusterActiveSessions: number
}

export interface PickAccountUnavailableResult {
  ok: false
  /** 仅当集群在该引擎下根本没有配置任何可访问订阅账号时为 true（允许回退原生单机隐式登录）。 */
  noConfiguredAccounts: boolean
  reason: string
}

export type PickAccountOutcome = PickedAccountResult | PickAccountUnavailableResult

export interface AggregatedAccountView {
  account: SubscriptionAccountConfig
  groupKey: string
  identityFingerprint?: string
  authState: AccountAuthState
  quota?: AccountQuotaSnapshot
  clusterActiveSessions: number
  cooldownUntilMs?: number
  hostReachable: boolean
  exhausted: boolean
  shortUsedMax: number
  atSoftCap: boolean
}

interface CooldownEntry {
  untilMs: number
  triggeredAtMs: number
  reason: string
}

interface ExpiredOverrideEntry {
  markedAtMs: number
  reason: string
}

interface ScoredCandidate {
  view: AggregatedAccountView
  tier: 1 | 2
  rawScore: number
  effectiveScore: number
  lastPickedAtMs: number
}

function isLongWindow(win: QuotaWindow): boolean {
  return win.windowMinutes !== undefined && win.windowMinutes > LONG_WINDOW_THRESHOLD_MINUTES
}

function maxUsedPercentOf(windows: readonly QuotaWindow[]): number {
  let max = 0
  for (const win of windows) {
    if (win.usedPercent > max) max = win.usedPercent
  }
  return max
}

/**
 * 计算单个候选账号的 Pace 紧迫度打分（数值越小越优）：
 * - 长窗口紧迫度：`pace = ((100 - usedPercent)/100 * windowMinutes) / max((resetsAtMs - now)/60000, 1440)`
 *   （快重置且剩余额度多者 pace 更大，优先消耗避免过期浪费）；
 * - 无长窗口时退化为短窗口剩余比例 `(100 - shortUsedMax) / 100`；
 * - 综合权重：`weight = max(0.01, pace * shortRoom)`，打分 `(clusterActiveSessions + 1) / weight`；
 * - 本机宿主机账号乘以 0.95 轻微加权优先。
 */
export function computeAccountScheduleScore(input: {
  quota?: AccountQuotaSnapshot
  clusterActiveSessions: number
  isLocalHost: boolean
  nowMs: number
}): {
  shortUsedMax: number
  exhausted: boolean
  rawScore: number
  effectiveScore: number
} {
  const normalized =
    input.quota !== undefined ? normalizeQuotaSnapshotAt(input.quota, input.nowMs) : undefined
  const windows = normalized?.state === 'ok' ? normalized.windows : []

  let shortUsedMax = 0
  let hasShort = false
  let exhausted = false
  const longWindows: QuotaWindow[] = []

  for (const win of windows) {
    if (win.usedPercent >= 100) exhausted = true
    if (isLongWindow(win)) {
      longWindows.push(win)
    } else {
      hasShort = true
      if (win.usedPercent > shortUsedMax) shortUsedMax = win.usedPercent
    }
  }
  if (!hasShort && longWindows.length > 0) {
    // 仅有长窗口时用长窗口最大占用兜底短窗口判断
    shortUsedMax = maxUsedPercentOf(longWindows)
  }

  let pace: number
  if (longWindows.length > 0) {
    // 多长窗口时取最紧迫（pace 最大）作为紧迫度代表
    let bestPace = 0
    for (const lw of longWindows) {
      const remainingRatio = Math.max(0, (100 - lw.usedPercent) / 100)
      const windowMin = lw.windowMinutes ?? LONG_WINDOW_THRESHOLD_MINUTES
      const remainingMin =
        lw.resetsAtMs !== undefined
          ? Math.max((lw.resetsAtMs - input.nowMs) / 60_000, LONG_WINDOW_THRESHOLD_MINUTES)
          : windowMin
      const p = (remainingRatio * windowMin) / remainingMin
      if (p > bestPace) bestPace = p
    }
    pace = Math.max(0.01, bestPace)
  } else {
    pace = Math.max(0.01, (100 - shortUsedMax) / 100)
  }

  const shortRoom = Math.max(0.01, (100 - shortUsedMax) / 100)
  const weight = Math.max(0.01, pace * shortRoom)
  const rawScore = (Math.max(0, input.clusterActiveSessions) + 1) / weight
  const effectiveScore = input.isLocalHost ? rawScore * LOCAL_HOST_SCORE_BIAS : rawScore
  return { shortUsedMax, exhausted, rawScore, effectiveScore }
}

/**
 * 简易多账号调度器（AC-8）：
 * - 3 条核心铁律：健康未耗尽优先 -> 短窗口 `< 80%` 非拥挤且未达软并发上限优先 ->
 *   Pace 紧迫度加权 `(clusterActiveSessions + 1) / weight` + LRU + 本机轻微加权优先；
 * - 跨机 `identityFingerprint` 去重合并冷却、最新 Quota 与全集群活跃会话数；
 * - 会话默认粘性（`accountPinned: true` 严格锁定绝不切号）；
 * - 429/耗尽 5min 冷却（新 Quota `< 96%` 立即提前解冻）与 401 过期熔断。
 */
export class AccountScheduler {
  private readonly selfDeviceId: string
  private readonly getAccounts: () => readonly SubscriptionAccountConfig[]
  private readonly getClusterSnapshots: () => ReadonlyMap<
    string,
    ReadonlyMap<string, AccountRuntimeSnapshot>
  >
  private readonly isDeviceOnline: (deviceId: string) => boolean
  private readonly hasOfflineGraceLease: (
    account: SubscriptionAccountConfig,
    nowMs: number,
  ) => boolean
  private readonly now: () => number

  private readonly cooldowns = new Map<string, CooldownEntry>()
  private readonly expiredOverrides = new Map<string, ExpiredOverrideEntry>()
  private readonly lastPickedAt = new Map<string, number>()

  constructor(options: AccountSchedulerOptions) {
    this.selfDeviceId = options.selfDeviceId
    this.getAccounts = options.getAccounts
    this.getClusterSnapshots = options.getClusterSnapshots
    this.isDeviceOnline = options.isDeviceOnline
    this.hasOfflineGraceLease = options.hasOfflineGraceLease ?? (() => false)
    this.now = options.now ?? (() => Date.now())
  }

  /** 标记账号（及其同指纹兄弟账号）进入 5 分钟 429/耗尽冷却期。 */
  markRateLimited(
    accountId: string,
    reason = 'upstream rate limit (429)',
    nowMs = this.now(),
  ): { groupKey: string; untilMs: number } {
    const groupKey = this.resolveGroupKeyForAccountId(accountId)
    const untilMs = nowMs + ACCOUNT_RATE_LIMIT_COOLDOWN_MS
    this.cooldowns.set(groupKey, { untilMs, triggeredAtMs: nowMs, reason })
    return { groupKey, untilMs }
  }

  /**
   * 收到新的 Quota 快照后检查是否可提前解冻冷却：
   * 若刷新时间戳晚于限流触发时间、快照健康且所有归零后窗口最大占用 `< 96%`，立即解冻！
   */
  onQuotaRefreshed(
    accountId: string,
    quota: AccountQuotaSnapshot,
    identityFingerprint?: string,
    nowMs = this.now(),
  ): boolean {
    const groupKey = this.resolveGroupKeyForAccountId(accountId, identityFingerprint)
    const cooldown = this.cooldowns.get(groupKey)
    if (cooldown === undefined) return false
    if (cooldown.untilMs <= nowMs) {
      this.cooldowns.delete(groupKey)
      return true
    }
    if (quota.state !== 'ok') return false
    if (quota.checkedAtMs < cooldown.triggeredAtMs) return false
    const normalized = normalizeQuotaSnapshotAt(quota, nowMs)
    const maxUsed = maxUsedPercentOf(normalized.windows)
    if (maxUsed < ACCOUNT_COOLDOWN_EARLY_THAW_PERCENT) {
      this.cooldowns.delete(groupKey)
      return true
    }
    return false
  }

  /** 标记账号（及其同指纹兄弟账号）认证已过期（401 / HOST_AUTH_EXPIRED）。 */
  markAuthExpired(
    accountId: string,
    reason = 'auth expired (401)',
    nowMs = this.now(),
  ): string {
    const groupKey = this.resolveGroupKeyForAccountId(accountId)
    this.expiredOverrides.set(groupKey, { markedAtMs: nowMs, reason })
    return groupKey
  }

  /** 当宿主机上报恢复健康或用户重登后清除认证过期覆盖标记。 */
  clearAuthExpired(accountId: string, identityFingerprint?: string): void {
    const groupKey = this.resolveGroupKeyForAccountId(accountId, identityFingerprint)
    this.expiredOverrides.delete(groupKey)
  }

  /** 查询账号当前是否处于冷却中（含过期自动清理）。 */
  getCooldownUntilMs(accountId: string, nowMs = this.now()): number | undefined {
    const groupKey = this.resolveGroupKeyForAccountId(accountId)
    const entry = this.cooldowns.get(groupKey)
    if (entry === undefined) return undefined
    if (entry.untilMs <= nowMs) {
      this.cooldowns.delete(groupKey)
      return undefined
    }
    return entry.untilMs
  }

  /** 同步处理集群新快照：若宿主机刷新了最新健康 auth/quota，自动更新解冻与过期复位状态。 */
  observeSnapshot(
    sourceDeviceId: string,
    snapshot: AccountRuntimeSnapshot,
    nowMs = this.now(),
  ): void {
    const account = this.getAccounts().find(item => item.id === snapshot.accountId)
    const isAuthoritativeHost = account === undefined || account.hostDeviceId === sourceDeviceId
    if (!isAuthoritativeHost) return
    const groupKey = this.resolveGroupKeyForAccountId(
      snapshot.accountId,
      snapshot.identityFingerprint,
    )
    const expired = this.expiredOverrides.get(groupKey)
    if (expired !== undefined && snapshot.authState === 'ok' && snapshot.updatedAtMs > expired.markedAtMs) {
      this.expiredOverrides.delete(groupKey)
    }
    if (snapshot.quota !== undefined) {
      this.onQuotaRefreshed(snapshot.accountId, snapshot.quota, snapshot.identityFingerprint, nowMs)
    }
  }

  /** 构建指定引擎所有可访问订阅账号的集群去重聚合视图（供调度与诊断）。 */
  buildEngineViews(
    engine: SubscriptionAccountEngine,
    nowMs = this.now(),
  ): AggregatedAccountView[] {
    const cluster = this.getClusterSnapshots()
    const engineAccounts = this.getAccounts().filter(
      item =>
        item.engine === engine &&
        (item.hostDeviceId === this.selfDeviceId || isAccountSharedWithDevice(item, this.selfDeviceId)),
    )
    if (engineAccounts.length === 0) return []

    // 第一遍：按 accountId 提取宿主机权威快照并确定去重 groupKey
    const hostSnapById = new Map<string, AccountRuntimeSnapshot>()
    const groupKeyById = new Map<string, string>()
    const fpById = new Map<string, string | undefined>()

    for (const acc of engineAccounts) {
      const hostSnap = cluster.get(acc.hostDeviceId)?.get(acc.id)
      if (hostSnap !== undefined) hostSnapById.set(acc.id, hostSnap)
      const fp = hostSnap?.identityFingerprint ?? acc.identityFingerprint
      fpById.set(acc.id, fp)
      groupKeyById.set(acc.id, fp !== undefined ? `${engine}:fp:${fp}` : `${engine}:id:${acc.id}`)
    }

    // 第二遍：按 groupKey 聚合最新 Quota、认证态与全集群活跃会话总数
    const groupQuota = new Map<string, AccountQuotaSnapshot>()
    const groupAuthState = new Map<string, AccountAuthState>()
    const groupActiveSessions = new Map<string, number>()

    for (const acc of engineAccounts) {
      const gk = groupKeyById.get(acc.id)!
      const hostSnap = hostSnapById.get(acc.id)
      if (hostSnap?.quota !== undefined) {
        const prev = groupQuota.get(gk)
        if (prev === undefined || hostSnap.quota.checkedAtMs >= prev.checkedAtMs) {
          groupQuota.set(gk, normalizeQuotaSnapshotAt(hostSnap.quota, nowMs))
        }
      }
      const snapAuth = hostSnap?.authState ?? 'ok'
      const prevAuth = groupAuthState.get(gk)
      if (prevAuth === undefined || snapAuth === 'expired' || snapAuth === 'missing') {
        groupAuthState.set(gk, snapAuth)
      }
      // 汇总全集群所有在线节点对该账号上报的 activeSessions
      let accActive = 0
      for (const [devId, devMap] of cluster) {
        if (devId !== this.selfDeviceId && !this.isDeviceOnline(devId)) continue
        const s = devMap.get(acc.id)
        if (s !== undefined) accActive += Math.max(0, s.activeSessions)
      }
      groupActiveSessions.set(gk, (groupActiveSessions.get(gk) ?? 0) + accActive)
    }

    // 第三遍：生成每个账号实体的聚合视图
    return engineAccounts.map(acc => {
      const gk = groupKeyById.get(acc.id)!
      const quota = groupQuota.get(gk)
      const clusterActiveSessions = groupActiveSessions.get(gk) ?? 0
      const cooldown = this.cooldowns.get(gk)
      const cooldownUntilMs =
        cooldown !== undefined && cooldown.untilMs > nowMs ? cooldown.untilMs : undefined
      if (cooldown !== undefined && cooldown.untilMs <= nowMs) {
        this.cooldowns.delete(gk)
      }
      const hostSnap = hostSnapById.get(acc.id)
      const expOverride = this.expiredOverrides.get(gk)
      let authState: AccountAuthState = groupAuthState.get(gk) ?? 'ok'
      if (expOverride !== undefined) {
        if (hostSnap?.authState === 'ok' && hostSnap.updatedAtMs > expOverride.markedAtMs) {
          this.expiredOverrides.delete(gk)
        } else {
          authState = 'expired'
        }
      }
      const isLocal = acc.hostDeviceId === this.selfDeviceId
      const hostReachable =
        isLocal || this.isDeviceOnline(acc.hostDeviceId) || this.hasOfflineGraceLease(acc, nowMs)
      const score = computeAccountScheduleScore({
        ...(quota !== undefined ? { quota } : {}),
        clusterActiveSessions,
        isLocalHost: isLocal,
        nowMs,
      })
      const atSoftCap =
        acc.maxConcurrent !== undefined && clusterActiveSessions >= acc.maxConcurrent
      const fp = fpById.get(acc.id)
      return {
        account: acc,
        groupKey: gk,
        ...(fp !== undefined ? { identityFingerprint: fp } : {}),
        authState,
        ...(quota !== undefined ? { quota } : {}),
        clusterActiveSessions,
        ...(cooldownUntilMs !== undefined ? { cooldownUntilMs } : {}),
        hostReachable,
        exhausted: score.exhausted,
        shortUsedMax: score.shortUsedMax,
        atSoftCap,
      }
    })
  }

  /**
   * 选号主入口：落地 3 条选号铁律、跨机指纹去重、会话默认粘性与手动锁定语义。
   */
  pickAccount(input: PickAccountInput): PickAccountOutcome {
    const nowMs = this.now()
    const allViews = this.buildEngineViews(input.engine, nowMs)
    const enabledViews = allViews.filter(v => v.account.enabled)

    // 1. 用户手动锁定（accountPinned: true）：绝不自动切号
    if (input.accountPinned === true && input.preferredAccountId !== undefined) {
      const target = allViews.find(v => v.account.id === input.preferredAccountId)
      if (target === undefined) {
        return {
          ok: false,
          noConfiguredAccounts: false,
          reason: `锁定的 ${input.engine} 账号 ${input.preferredAccountId} 不存在或无权在本机使用`,
        }
      }
      const blockReason = this.describeUnavailableReason(target, nowMs)
      if (blockReason !== null) {
        return {
          ok: false,
          noConfiguredAccounts: false,
          reason: `已锁定账号 ${target.account.label} 不可用：${blockReason}`,
        }
      }
      const score = computeAccountScheduleScore({
        ...(target.quota !== undefined ? { quota: target.quota } : {}),
        clusterActiveSessions: target.clusterActiveSessions,
        isLocalHost: target.account.hostDeviceId === this.selfDeviceId,
        nowMs,
      })
      this.lastPickedAt.set(target.account.id, nowMs)
      return {
        ok: true,
        account: target.account,
        sticky: true,
        tier: target.shortUsedMax < ACCOUNT_SHORT_WINDOW_CROWDED_PERCENT && !target.atSoftCap ? 1 : 2,
        score: score.effectiveScore,
        clusterActiveSessions: target.clusterActiveSessions,
      }
    }

    if (enabledViews.length === 0) {
      return {
        ok: false,
        noConfiguredAccounts: allViews.length === 0,
        reason:
          allViews.length === 0
            ? `未配置 ${input.engine} 订阅账号`
            : `所有 ${input.engine} 订阅账号均已停用`,
      }
    }

    const excludedIds = new Set(input.excludeAccountIds ?? [])
    const excludedGroups = new Set<string>()
    for (const id of excludedIds) {
      excludedGroups.add(this.resolveGroupKeyForAccountId(id))
    }

    // 2. 会话默认粘性：若 preferredAccountId 仍健康可用且未被排除，直接沿用保护 Prompt Cache
    let switchedFrom: string | undefined
    let switchReason: string | undefined
    if (input.preferredAccountId !== undefined) {
      const preferred = allViews.find(v => v.account.id === input.preferredAccountId)
      if (preferred === undefined) {
        switchedFrom = input.preferredAccountId
        switchReason = '原账号已被删除或取消共享'
      } else if (excludedIds.has(preferred.account.id) || excludedGroups.has(preferred.groupKey)) {
        switchedFrom = preferred.account.id
        switchReason = '原账号本轮失败，切换其他可用账号'
      } else {
        const reason = this.describeUnavailableReason(preferred, nowMs)
        if (reason === null) {
          const score = computeAccountScheduleScore({
            ...(preferred.quota !== undefined ? { quota: preferred.quota } : {}),
            clusterActiveSessions: preferred.clusterActiveSessions,
            isLocalHost: preferred.account.hostDeviceId === this.selfDeviceId,
            nowMs,
          })
          this.lastPickedAt.set(preferred.account.id, nowMs)
          return {
            ok: true,
            account: preferred.account,
            sticky: true,
            tier:
              preferred.shortUsedMax < ACCOUNT_SHORT_WINDOW_CROWDED_PERCENT && !preferred.atSoftCap
                ? 1
                : 2,
            score: score.effectiveScore,
            clusterActiveSessions: preferred.clusterActiveSessions,
          }
        }
        switchedFrom = preferred.account.id
        switchReason = reason
      }
    }

    // 3. 过滤健康候选并按去重 groupKey 仅保留最优代表实体（本机托管优先于远端重复实体）
    const healthyByGroup = new Map<string, AggregatedAccountView>()
    const rejectionReasons: string[] = []
    for (const view of enabledViews) {
      if (excludedIds.has(view.account.id) || excludedGroups.has(view.groupKey)) continue
      const reason = this.describeUnavailableReason(view, nowMs)
      if (reason !== null) {
        rejectionReasons.push(`${view.account.label}: ${reason}`)
        continue
      }
      const prev = healthyByGroup.get(view.groupKey)
      if (prev === undefined || this.preferGroupRepresentative(view, prev)) {
        healthyByGroup.set(view.groupKey, view)
      }
    }

    if (healthyByGroup.size === 0) {
      const detail =
        rejectionReasons.length > 0 ? `（${rejectionReasons.slice(0, 3).join('；')}）` : ''
      return {
        ok: false,
        noConfiguredAccounts: false,
        reason: `当前无可用 ${input.engine} 订阅账号${detail}`,
      }
    }

    // 4. 按 Tier 1 / Tier 2 分层 + Pace 加权得分 + LRU + 本机优先排序
    const scored: ScoredCandidate[] = []
    for (const view of healthyByGroup.values()) {
      const isLocal = view.account.hostDeviceId === this.selfDeviceId
      const s = computeAccountScheduleScore({
        ...(view.quota !== undefined ? { quota: view.quota } : {}),
        clusterActiveSessions: view.clusterActiveSessions,
        isLocalHost: isLocal,
        nowMs,
      })
      const tier: 1 | 2 =
        view.shortUsedMax < ACCOUNT_SHORT_WINDOW_CROWDED_PERCENT && !view.atSoftCap ? 1 : 2
      scored.push({
        view,
        tier,
        rawScore: s.rawScore,
        effectiveScore: s.effectiveScore,
        lastPickedAtMs: this.lastPickedAt.get(view.account.id) ?? 0,
      })
    }

    scored.sort((a, b) => {
      if (a.tier !== b.tier) return a.tier - b.tier
      const scoreDiff = a.effectiveScore - b.effectiveScore
      if (Math.abs(scoreDiff) > 1e-6) return scoreDiff
      if (a.lastPickedAtMs !== b.lastPickedAtMs) return a.lastPickedAtMs - b.lastPickedAtMs
      const aLocal = a.view.account.hostDeviceId === this.selfDeviceId ? 0 : 1
      const bLocal = b.view.account.hostDeviceId === this.selfDeviceId ? 0 : 1
      if (aLocal !== bLocal) return aLocal - bLocal
      return a.view.account.id.localeCompare(b.view.account.id)
    })

    const winner = scored[0]!
    this.lastPickedAt.set(winner.view.account.id, nowMs)
    return {
      ok: true,
      account: winner.view.account,
      sticky: false,
      ...(switchedFrom !== undefined ? { switchedFrom } : {}),
      ...(switchReason !== undefined ? { switchReason } : {}),
      tier: winner.tier,
      score: winner.effectiveScore,
      clusterActiveSessions: winner.view.clusterActiveSessions,
    }
  }

  private describeUnavailableReason(view: AggregatedAccountView, nowMs: number): string | null {
    if (!view.account.enabled) return '账号已停用'
    if (!view.hostReachable) return `宿主机 ${view.account.hostDeviceId} 离线且无有效宽限缓存`
    if (view.authState === 'expired') return '登录凭据已过期，需宿主机重新登录'
    if (view.authState === 'missing') return '宿主机缺少有效订阅凭据'
    if (view.quota?.state === 'blocked') return '账号触发风控验证（blocked）'
    if (view.cooldownUntilMs !== undefined && view.cooldownUntilMs > nowMs) {
      const remainSec = Math.max(1, Math.ceil((view.cooldownUntilMs - nowMs) / 1000))
      return `限流冷却中（剩余约 ${remainSec}s）`
    }
    if (view.exhausted) return '额度已耗尽（100%）'
    return null
  }

  private preferGroupRepresentative(
    next: AggregatedAccountView,
    prev: AggregatedAccountView,
  ): boolean {
    const nextLocal = next.account.hostDeviceId === this.selfDeviceId
    const prevLocal = prev.account.hostDeviceId === this.selfDeviceId
    if (nextLocal !== prevLocal) return nextLocal
    const nextOnline = this.isDeviceOnline(next.account.hostDeviceId)
    const prevOnline = this.isDeviceOnline(prev.account.hostDeviceId)
    if (nextOnline !== prevOnline) return nextOnline
    return next.account.id < prev.account.id
  }

  private resolveGroupKeyForAccountId(
    accountId: string,
    explicitFingerprint?: string,
  ): string {
    const account = this.getAccounts().find(item => item.id === accountId)
    const engine = account?.engine ?? 'unknown'
    if (explicitFingerprint !== undefined) return `${engine}:fp:${explicitFingerprint}`
    if (account !== undefined) {
      const hostSnap = this.getClusterSnapshots().get(account.hostDeviceId)?.get(account.id)
      const fp = hostSnap?.identityFingerprint ?? account.identityFingerprint
      if (fp !== undefined) return `${account.engine}:fp:${fp}`
      return `${account.engine}:id:${account.id}`
    }
    return `id:${accountId}`
  }
}
