import {
  isStrictlyNewerSemver,
  type BrokerDirectUpdateBody,
  type DeviceSummary,
  type UpdateRecord,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { UpdateInProgressError, type Updater } from '../updater.js'
import { extractUpdateGuardReason, UPDATE_GUARD_REASON_PREFIXES } from '../updaterGuard.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { DEFAULT_SWITCH_COOLDOWN_MS } from './autoUpdateState.js'
import type { BrokerDirectReleaseService } from './directReleaseService.js'
import { isNewerVersion } from './githubApi.js'

/** Trusted 管理节点本地 Web 提供的远端设备编排传输接口。 */
export interface PeerAutoUpdateTransport {
  listRemoteOnlineSummaries(): DeviceSummary[]
  dispatchDirectUpdate(deviceId: string, body: BrokerDirectUpdateBody): Promise<unknown>
  notifyUpdateStatus(record: UpdateRecord): void
  /** 可选：对端因版本不一致/已最新/防降级拒绝时触发刷新 `/peer/info` 视图。 */
  refreshPeerInfo?(deviceId: string): Promise<void> | void
}

export interface BrokerAutoUpdateControllerOptions {
  selfDeviceId: string
  getSelfSummary: () => DeviceSummary
  directReleases: BrokerDirectReleaseService
  updater: Updater | null
  workspace?: WorkspaceRuntime | null
  getPeerTransport?: () => PeerAutoUpdateTransport | null
  now?: () => Date
  /** 对端返回 CONFLICT（正在更新）后的派发冷却时间（默认 30s），防止反复重连触发派发风暴。 */
  conflictCooldownMs?: number
  /** 对端持续返回 CONFLICT 超过该阈值（默认 10 分钟）后由 info 升级为 warn 告警。 */
  conflictWarnAfterMs?: number
  /** 对端断连/超时后的派发冷却时间（默认 10s），防止闪断时持续刷出失败记录。 */
  disconnectCooldownMs?: number
  /** 成功向远端派发后的冷却时间（默认 60s），防止对端重启切换前后重复派发。 */
  postDispatchCooldownMs?: number
  /** 本机事务尚在 confirming 未落盘 committed 时的延迟重试间隔（默认 1.5s）。 */
  confirmRetryDelayMs?: number
  /** 本机 confirming 态冲突的最大延迟重试次数（默认 5 次）。 */
  maxConfirmRetries?: number
  /** 单批次最大并发更新设备数（含远端与本机，默认 3；防止多节点同时打满共享代理带宽）。 */
  maxConcurrentDispatches?: number
  /** 同批次派发多台设备时的错峰间隔毫秒数（默认 3s，0 表示不错峰）。 */
  staggerDelayMs?: number
  /** 因并发上限延后派发后，自动检查下一批次的间隔毫秒数（默认 15s）。 */
  batchRetryDelayMs?: number
  /** 判断本机 Host Agent / Scenario Bot 是否正忙（流式回复或有待处理消息）；为 true 时推迟本机自动更新。 */
  isSelfBusy?: () => boolean
  /** 本机因 Host Agent 忙碌推迟自动更新后的复查间隔毫秒数（默认 15s）。 */
  busyRetryDelayMs?: number
  logger?: Logger
}

/** 远端派发连续出现 BROKER_DISCONNECTED / TIMEOUT 达到该次数后熔断跳过该候选版本。 */
const MAX_DISPATCH_TRANSIENT_ATTEMPTS = 3

function errorCodeOf(error: unknown): string | undefined {
  if (error instanceof UpdateInProgressError) return error.code
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code
    return typeof code === 'string' ? code : undefined
  }
  return undefined
}

function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Zero-Hub 双模自动更新编排器：
 * 1. **Trusted 管理节点远端编排**：若当前节点是 `root`/`trusted` 且持有在线 Peer 通道，
 *    优先为已开启自动更新且在线的远端设备派发 `broker.directUpdate`（兼容旧版节点、立即响应开关与进度推送）；
 * 2. **节点独立自治自更新**：所有节点（含 `untrusted` 及无本地 Web 的无头节点）均会在自身开启自动更新时，
 *    直接通过本地 `Updater.startDirect` 自主拉取验签三件套并完成热切换；
 * 3. **安全护栏**：严格禁止降级、对 `CONFLICT` 并发竞态静默退让、持久化记录失败/回滚版本防止重启死循环。
 */
export class BrokerAutoUpdateController {
  private readonly selfDeviceId: string
  private readonly getSelfSummary: () => DeviceSummary
  private readonly directReleases: BrokerDirectReleaseService
  private readonly updater: Updater | null
  private readonly workspace: WorkspaceRuntime | null
  private readonly getPeerTransport: () => PeerAutoUpdateTransport | null
  private readonly now: () => Date
  private readonly conflictCooldownMs: number
  private readonly conflictWarnAfterMs: number
  private readonly disconnectCooldownMs: number
  private readonly postDispatchCooldownMs: number
  private readonly confirmRetryDelayMs: number
  private readonly maxConfirmRetries: number
  private readonly maxConcurrentDispatches: number
  private readonly staggerDelayMs: number
  private readonly batchRetryDelayMs: number
  private readonly isSelfBusy: () => boolean
  private readonly busyRetryDelayMs: number
  private readonly logger: Logger
  private readonly unsubscribers: Array<() => void> = []
  private readonly peerCooldownUntil = new Map<string, number>()
  private readonly peerConflictSince = new Map<string, number>()
  private confirmRetryTimer: ReturnType<typeof setTimeout> | null = null
  private batchRetryTimer: ReturnType<typeof setTimeout> | null = null
  private busyRetryTimer: ReturnType<typeof setTimeout> | null = null
  private retryBackoffTimer: ReturnType<typeof setTimeout> | null = null
  private retryBackoffAtMs: number | null = null
  private confirmRetryCount = 0
  private closing = false
  private inflight: Promise<void> | null = null
  private rerunRequested = false
  private pendingReason = ''

  constructor(options: BrokerAutoUpdateControllerOptions) {
    this.selfDeviceId = options.selfDeviceId
    this.getSelfSummary = options.getSelfSummary
    this.directReleases = options.directReleases
    this.updater = options.updater
    this.workspace = options.workspace ?? null
    this.getPeerTransport = options.getPeerTransport ?? (() => null)
    this.now = options.now ?? (() => new Date())
    this.conflictCooldownMs = options.conflictCooldownMs ?? 30_000
    this.conflictWarnAfterMs = options.conflictWarnAfterMs ?? 10 * 60_000
    this.disconnectCooldownMs = options.disconnectCooldownMs ?? 10_000
    this.postDispatchCooldownMs = Math.max(0, options.postDispatchCooldownMs ?? DEFAULT_SWITCH_COOLDOWN_MS)
    this.confirmRetryDelayMs = options.confirmRetryDelayMs ?? 1_500
    this.maxConfirmRetries = options.maxConfirmRetries ?? 5
    this.maxConcurrentDispatches = Math.max(1, options.maxConcurrentDispatches ?? 3)
    this.staggerDelayMs = Math.max(0, options.staggerDelayMs ?? 3_000)
    this.batchRetryDelayMs = Math.max(10, options.batchRetryDelayMs ?? 15_000)
    this.isSelfBusy = options.isSelfBusy ?? (() => false)
    this.busyRetryDelayMs = Math.max(10, options.busyRetryDelayMs ?? 15_000)
    this.logger = options.logger ?? silentLogger

    const selfSummary = this.getSelfSummary()
    this.directReleases.reconcileStartupGuard(this.selfDeviceId, selfSummary.version)

    this.unsubscribers.push(
      this.directReleases.addSyncListener(() => {
        this.scheduleEvaluate('release_synced')
      }),
    )
    this.unsubscribers.push(
      this.directReleases.addAutoUpdateListener(policy => {
        const anyEnabled = Object.values(policy.devices).some(Boolean)
        if (!anyEnabled) return
        const state = this.directReleases.getState()
        if (state.releases.length === 0 && state.source.enabled) {
          void this.directReleases.sync().catch(error => {
            this.logger.warn(`auto-update initial release sync failed: ${errorMessageOf(error)}`)
          })
          return
        }
        this.scheduleEvaluate('policy_changed')
      }),
    )
  }

  /** 调度一次异步评估；若正在评估则合并为下一轮重跑。 */
  scheduleEvaluate(reason: string): void {
    if (this.closing) return
    void this.evaluate(reason).catch(error => {
      this.logger.warn(`auto-update evaluation (${reason}) failed: ${errorMessageOf(error)}`)
    })
  }

  /** 串行执行自动更新评估（若已有进行中评估则等待合并重跑完成）。 */
  async evaluate(reason = 'manual'): Promise<void> {
    if (this.closing) return
    if (this.inflight !== null) {
      this.rerunRequested = true
      this.pendingReason = reason
      await this.inflight
      return
    }
    const run = (async () => {
      let currentReason = reason
      do {
        this.rerunRequested = false
        await this.evaluateOnce(currentReason)
        currentReason = this.pendingReason || reason
      } while (this.rerunRequested && !this.closing)
    })().finally(() => {
      if (this.inflight === run) this.inflight = null
    })
    this.inflight = run
    await run
  }

  private async evaluateOnce(reason: string): Promise<void> {
    if (this.closing) return
    const transport = this.getPeerTransport()
    for (const expired of this.directReleases.reapStaleUpdates()) {
      transport?.notifyUpdateStatus(expired)
    }

    const policy = this.directReleases.getAutoUpdateState()
    const activeTargets = this.collectActiveUpdateTargets()
    let dispatchedInBatch = 0
    let deferredDueToConcurrency = false
    let deferredDueToBusy = false

    const waitStaggerIfNeeded = async (): Promise<boolean> => {
      if (dispatchedInBatch === 0 || this.staggerDelayMs <= 0) return !this.closing
      await new Promise<void>(resolve => {
        const timer = setTimeout(resolve, this.staggerDelayMs)
        timer.unref?.()
      })
      return !this.closing
    }

    // 1. 若当前为活跃入域成员节点且连有在线 Peer，先向远端在线设备派发（避免本机先重启导致远端延迟）。
    const canOrchestratePeers =
      transport !== null && (this.workspace === null || this.workspace.canWrite)
    if (canOrchestratePeers) {
      const peers = transport.listRemoteOnlineSummaries()
      for (const peer of peers) {
        if (this.closing) return
        if (peer.deviceId === this.selfDeviceId || peer.status !== 'online') continue
        if (!this.isRemotePeerEligible(peer, policy.devices[peer.deviceId] === true)) continue
        if (activeTargets.size >= this.maxConcurrentDispatches) {
          deferredDueToConcurrency = true
          continue
        }
        if (!(await waitStaggerIfNeeded())) return
        const dispatched = await this.tryDispatchRemotePeer(
          peer,
          policy.devices[peer.deviceId] === true,
          transport,
          reason,
        )
        if (dispatched) {
          activeTargets.add(peer.deviceId)
          dispatchedInBatch += 1
        }
      }
    }

    // 2. 评估本机节点自主热更新（任意节点独立自治，不依赖中心或 Web UI）。
    if (this.closing) return
    if (this.isSelfEligible(policy.devices[this.selfDeviceId] === true)) {
      if (this.isSelfBusy()) {
        this.logger.info(
          `auto-update (${reason}): deferring self update while Host Agent is busy`,
        )
        deferredDueToBusy = true
      } else if (activeTargets.size >= this.maxConcurrentDispatches) {
        deferredDueToConcurrency = true
      } else {
        if (!(await waitStaggerIfNeeded())) return
        if (this.isSelfBusy()) {
          this.logger.info(
            `auto-update (${reason}): deferring self update after stagger while Host Agent is busy`,
          )
          deferredDueToBusy = true
        } else {
          const started = this.tryUpdateSelf(policy.devices[this.selfDeviceId] === true, transport, reason)
          if (started) {
            activeTargets.add(this.selfDeviceId)
            dispatchedInBatch += 1
          }
        }
      }
    }

    if (deferredDueToConcurrency) {
      this.scheduleBatchRetry()
    } else {
      this.clearBatchRetryTimer()
    }
    if (deferredDueToBusy) {
      this.scheduleBusyRetry()
    } else if (!this.isSelfBusy()) {
      this.clearBusyRetryTimer()
    }
    this.syncRetryBackoffTimer()
  }

  private collectActiveUpdateTargets(): Set<string> {
    const active = new Set<string>()
    for (const record of this.directReleases.listUpdates()) {
      if (record.status === 'running' || record.status === 'pending') {
        active.add(record.target)
      }
    }
    if (this.updater?.isUpdating() === true) {
      active.add(this.selfDeviceId)
    }
    return active
  }

  private isDeferredByStaleSelfCache(candidateVersion: string): boolean {
    const self = this.getSelfSummary()
    return (
      this.directReleases.isCacheBehindVersion(self.version, self.os, self.arch) &&
      isStrictlyNewerSemver(self.version, candidateVersion)
    )
  }

  private isRemotePeerEligible(peer: DeviceSummary, enabled: boolean): boolean {
    if (!enabled) return false
    this.directReleases.clearSkippedIfReached(peer.deviceId, peer.version)
    if (this.directReleases.hasActiveUpdate(peer.deviceId)) return false
    const available = this.directReleases.getUpdateAvailable(peer.os, peer.arch, peer.version)
    if (available === undefined || !isNewerVersion(available.version, peer.version)) {
      this.peerCooldownUntil.delete(peer.deviceId)
      this.peerConflictSince.delete(peer.deviceId)
      return false
    }
    if (this.isDeferredByStaleSelfCache(available.version)) return false
    if (this.directReleases.isVersionSkipped(peer.deviceId, available.version)) return false
    if (this.directReleases.isRetryCoolingDown(peer.deviceId, available.version)) return false
    const nowMs = this.now().getTime()
    const cooldownUntil = this.peerCooldownUntil.get(peer.deviceId)
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) return false
    return this.directReleases.resolveBrokerDirectUpdate(available.version, peer.os, peer.arch) !== undefined
  }

  private isSelfEligible(enabled: boolean): boolean {
    if (!enabled || this.updater === null) return false
    const self = this.getSelfSummary()
    this.directReleases.clearSkippedIfReached(this.selfDeviceId, self.version)
    if (this.updater.isUpdating() || this.directReleases.hasActiveUpdate(this.selfDeviceId)) return false
    const available = this.directReleases.getUpdateAvailable(self.os, self.arch, self.version)
    if (available === undefined || !isNewerVersion(available.version, self.version)) return false
    if (this.directReleases.isVersionSkipped(this.selfDeviceId, available.version)) return false
    if (this.directReleases.isRetryCoolingDown(this.selfDeviceId, available.version)) return false
    return this.directReleases.resolveBrokerDirectUpdate(available.version, self.os, self.arch) !== undefined
  }

  private async tryDispatchRemotePeer(
    peer: DeviceSummary,
    enabled: boolean,
    transport: PeerAutoUpdateTransport,
    reason: string,
  ): Promise<boolean> {
    if (!enabled) return false
    this.directReleases.clearSkippedIfReached(peer.deviceId, peer.version)
    if (this.directReleases.hasActiveUpdate(peer.deviceId)) return false

    const available = this.directReleases.getUpdateAvailable(peer.os, peer.arch, peer.version)
    if (available === undefined || !isNewerVersion(available.version, peer.version)) {
      this.peerCooldownUntil.delete(peer.deviceId)
      this.peerConflictSince.delete(peer.deviceId)
      return false
    }
    if (this.isDeferredByStaleSelfCache(available.version)) {
      this.logger.info(
        `auto-update (${reason}): deferring peer ${peer.deviceId} -> ${available.version} while local release cache lags behind self version ${this.getSelfSummary().version}`,
      )
      return false
    }
    if (this.directReleases.isVersionSkipped(peer.deviceId, available.version)) return false
    if (this.directReleases.isRetryCoolingDown(peer.deviceId, available.version)) return false

    const nowMs = this.now().getTime()
    const cooldownUntil = this.peerCooldownUntil.get(peer.deviceId)
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) return false
    this.peerCooldownUntil.delete(peer.deviceId)

    const resolved = this.directReleases.resolveBrokerDirectUpdate(
      available.version,
      peer.os,
      peer.arch,
    )
    if (resolved === undefined) return false

    const record = this.directReleases.recordUpdate({
      target: peer.deviceId,
      from: peer.version,
      to: resolved.version,
    })
    transport.notifyUpdateStatus(record)

    try {
      this.logger.info(
        `auto-update (${reason}): dispatching broker ${peer.deviceId} (${peer.hostname}) ${peer.version} -> ${resolved.version}`,
      )
      await transport.dispatchDirectUpdate(peer.deviceId, {
        updateId: record.updateId,
        ...resolved,
      })
      this.peerConflictSince.delete(peer.deviceId)
      if (this.postDispatchCooldownMs > 0) {
        this.peerCooldownUntil.set(peer.deviceId, this.now().getTime() + this.postDispatchCooldownMs)
      }
      return true
    } catch (error) {
      const code = errorCodeOf(error)
      const msg = errorMessageOf(error)
      const guardReason = extractUpdateGuardReason(msg)
      if (guardReason !== undefined) {
        // 远端防降级/同版本/版本漂移/冷却/熔断守卫拒绝：静默丢弃重复记录、不写永久 skipped、进入短冷却。
        this.directReleases.discardUpdate(record.updateId)
        this.peerCooldownUntil.set(peer.deviceId, this.now().getTime() + this.conflictCooldownMs)
        if (
          guardReason === UPDATE_GUARD_REASON_PREFIXES.DOWNGRADE_REJECTED ||
          guardReason === UPDATE_GUARD_REASON_PREFIXES.ALREADY_AT_VERSION ||
          guardReason === UPDATE_GUARD_REASON_PREFIXES.VERSION_MISMATCH
        ) {
          void Promise.resolve(transport.refreshPeerInfo?.(peer.deviceId)).catch(() => undefined)
        }
        this.logger.info(
          `auto-update (${reason}): peer ${peer.deviceId} rejected dispatch (${guardReason}); discarding record and cooling down`,
        )
        return false
      }
      if (code === 'CONFLICT') {
        // 对端已自主启动更新：静默丢弃本次重复记录并进入短冷却，不标记失败也不加入跳过表；
        // 若连续 CONFLICT 超过阈值（默认 10 分钟），升级为 warn 告警以暴露旧版节点卡死。
        this.directReleases.discardUpdate(record.updateId)
        const conflictNowMs = this.now().getTime()
        this.peerCooldownUntil.set(peer.deviceId, conflictNowMs + this.conflictCooldownMs)
        const firstConflictMs = this.peerConflictSince.get(peer.deviceId) ?? conflictNowMs
        this.peerConflictSince.set(peer.deviceId, firstConflictMs)
        const elapsedMs = conflictNowMs - firstConflictMs
        if (elapsedMs >= this.conflictWarnAfterMs) {
          this.logger.warn(
            `auto-update (${reason}): peer ${peer.deviceId} stuck in CONFLICT for ${Math.round(elapsedMs / 60_000)}m; remote updater may be wedged`,
          )
        } else {
          this.logger.info(
            `auto-update (${reason}): peer ${peer.deviceId} already updating; skipping duplicate dispatch`,
          )
        }
        return false
      }
      if (code === 'BROKER_DISCONNECTED' || code === 'TIMEOUT') {
        // 远端派发临时断连/超时纳入持久化指数退避（2m → 10m → ...）；
        // 连续 3 次仍断连则熔断跳过该候选版本；第 2 次及以上自动重试失败静默丢弃不向 UI 广播。
        const retryEntry = this.directReleases.recordTransientFailure(
          peer.deviceId,
          resolved.version,
          `dispatch:${code}`,
        )
        const attempts = retryEntry?.attempts ?? 1
        if (attempts >= MAX_DISPATCH_TRANSIENT_ATTEMPTS) {
          this.directReleases.markVersionSkipped(
            peer.deviceId,
            resolved.version,
            `dispatch:${code}:circuit_open`,
          )
          this.logger.warn(
            `auto-update (${reason}): peer ${peer.deviceId} -> ${resolved.version} hit ${attempts} consecutive ${code}; circuit opened`,
          )
        } else {
          this.peerCooldownUntil.set(peer.deviceId, this.now().getTime() + this.disconnectCooldownMs)
          this.logger.warn(
            `auto-update (${reason}): failed to dispatch ${peer.deviceId} -> ${resolved.version} (attempt ${attempts}/${MAX_DISPATCH_TRANSIENT_ATTEMPTS}): ${msg}`,
          )
        }
        if (attempts >= 2) {
          this.directReleases.discardUpdate(record.updateId)
        } else {
          const failed = this.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
          if (failed !== undefined) transport.notifyUpdateStatus(failed)
        }
        return false
      }
      const failed = this.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
      if (failed !== undefined) transport.notifyUpdateStatus(failed)
      this.directReleases.markVersionSkipped(peer.deviceId, resolved.version, `dispatch:${code ?? 'error'}`)
      this.logger.warn(
        `auto-update (${reason}): failed to dispatch ${peer.deviceId} -> ${resolved.version}: ${msg}`,
      )
      return false
    }
  }

  private tryUpdateSelf(
    enabled: boolean,
    transport: PeerAutoUpdateTransport | null,
    reason: string,
  ): boolean {
    if (!enabled || this.updater === null) return false
    const self = this.getSelfSummary()
    this.directReleases.clearSkippedIfReached(this.selfDeviceId, self.version)
    if (this.updater.isUpdating() || this.directReleases.hasActiveUpdate(this.selfDeviceId)) return false

    const available = this.directReleases.getUpdateAvailable(self.os, self.arch, self.version)
    if (available === undefined) return false
    if (!isNewerVersion(available.version, self.version)) return false
    if (this.directReleases.isVersionSkipped(this.selfDeviceId, available.version)) return false
    if (this.directReleases.isRetryCoolingDown(this.selfDeviceId, available.version)) return false

    const resolved = this.directReleases.resolveBrokerDirectUpdate(
      available.version,
      self.os,
      self.arch,
    )
    if (resolved === undefined) return false

    const record = this.directReleases.recordUpdate({
      target: this.selfDeviceId,
      from: self.version,
      to: resolved.version,
    })
    transport?.notifyUpdateStatus(record)

    try {
      this.logger.info(
        `auto-update (${reason}): starting self update ${this.selfDeviceId} (${self.hostname}) ${self.version} -> ${resolved.version}`,
      )
      this.directReleases.recordSelfAttempt(this.selfDeviceId, resolved.version)
      this.updater.startDirect(
        {
          updateId: record.updateId,
          ...resolved,
        },
        {
          deferIfHostBusy: true,
          onDeferred: deferReason => {
            this.directReleases.clearSelfAttempt(this.selfDeviceId)
            this.directReleases.discardUpdate(record.updateId)
            this.logger.info(
              `auto-update (${reason}): deferred self update -> ${resolved.version} (${deferReason}); will retry when idle`,
            )
            this.scheduleBusyRetry()
          },
        },
      )
      this.confirmRetryCount = 0
      this.clearConfirmRetryTimer()
      return true
    } catch (error) {
      this.directReleases.clearSelfAttempt(this.selfDeviceId)
      const code = errorCodeOf(error)
      const msg = errorMessageOf(error)
      const guardReason = extractUpdateGuardReason(msg)
      if (guardReason !== undefined) {
        this.directReleases.discardUpdate(record.updateId)
        this.logger.info(
          `auto-update (${reason}): self update -> ${resolved.version} blocked by guard (${guardReason}); discarding record`,
        )
        return false
      }
      if (code === 'CONFLICT') {
        this.directReleases.discardUpdate(record.updateId)
        if (!this.updater.isUpdating()) {
          this.scheduleConfirmRetry(reason)
        }
        return false
      }
      const failed = this.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
      if (failed !== undefined) transport?.notifyUpdateStatus(failed)
      this.directReleases.markVersionSkipped(this.selfDeviceId, resolved.version, `self:${code ?? 'error'}`)
      this.logger.warn(
        `auto-update (${reason}): self update -> ${resolved.version} failed to start: ${msg}`,
      )
      return false
    }
  }

  private clearBusyRetryTimer(): void {
    if (this.busyRetryTimer !== null) { clearTimeout(this.busyRetryTimer); this.busyRetryTimer = null }
  }

  private scheduleBusyRetry(): void {
    if (this.closing || this.busyRetryTimer !== null) return
    this.busyRetryTimer = setTimeout(() => { this.busyRetryTimer = null; this.scheduleEvaluate('post_busy') }, this.busyRetryDelayMs)
    this.busyRetryTimer.unref?.()
  }

  private clearBatchRetryTimer(): void {
    if (this.batchRetryTimer !== null) { clearTimeout(this.batchRetryTimer); this.batchRetryTimer = null }
  }

  private scheduleBatchRetry(): void {
    if (this.closing || this.batchRetryTimer !== null) return
    this.batchRetryTimer = setTimeout(() => { this.batchRetryTimer = null; this.scheduleEvaluate('batch_next') }, this.batchRetryDelayMs)
    this.batchRetryTimer.unref?.()
  }

  private clearConfirmRetryTimer(): void {
    if (this.confirmRetryTimer !== null) { clearTimeout(this.confirmRetryTimer); this.confirmRetryTimer = null }
  }

  private scheduleConfirmRetry(reason: string): void {
    if (this.closing || this.confirmRetryTimer !== null) return
    if (this.confirmRetryCount >= this.maxConfirmRetries) {
      this.logger.info(
        `auto-update (${reason}): self update still blocked by in-flight txn after ${this.confirmRetryCount} retries; deferring to next sync`,
      )
      return
    }
    this.confirmRetryCount += 1
    this.logger.info(
      `auto-update (${reason}): deferring self update while update transaction is confirming (retry ${this.confirmRetryCount}/${this.maxConfirmRetries})`,
    )
    this.confirmRetryTimer = setTimeout(() => { this.confirmRetryTimer = null; this.scheduleEvaluate('post_confirm') }, this.confirmRetryDelayMs)
    this.confirmRetryTimer.unref?.()
  }

  private clearRetryBackoffTimer(): void {
    if (this.retryBackoffTimer !== null) { clearTimeout(this.retryBackoffTimer); this.retryBackoffTimer = null }
    this.retryBackoffAtMs = null
  }

  private syncRetryBackoffTimer(): void {
    if (this.closing) return
    const nextRetryAtMs = this.directReleases.getNextRetryAtMs()
    if (nextRetryAtMs === undefined) {
      this.clearRetryBackoffTimer()
      return
    }
    if (this.retryBackoffTimer !== null && this.retryBackoffAtMs === nextRetryAtMs) return
    this.clearRetryBackoffTimer()
    const delayMs = Math.max(10, nextRetryAtMs - this.now().getTime())
    this.retryBackoffAtMs = nextRetryAtMs
    this.retryBackoffTimer = setTimeout(() => {
      this.retryBackoffTimer = null
      this.retryBackoffAtMs = null
      this.scheduleEvaluate('retry_backoff')
    }, delayMs)
    this.retryBackoffTimer.unref?.()
  }

  close(): void {
    this.closing = true
    this.clearConfirmRetryTimer()
    this.clearBatchRetryTimer()
    this.clearBusyRetryTimer()
    this.clearRetryBackoffTimer()
    while (this.unsubscribers.length > 0) {
      this.unsubscribers.pop()?.()
    }
  }
}
