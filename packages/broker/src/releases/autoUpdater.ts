import type { BrokerDirectUpdateBody, DeviceSummary, UpdateRecord } from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { UpdateInProgressError, type Updater } from '../updater.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import type { BrokerDirectReleaseService } from './directReleaseService.js'
import { isNewerVersion } from './githubApi.js'

/** Trusted 管理节点本地 Web 提供的远端设备编排传输接口。 */
export interface PeerAutoUpdateTransport {
  listRemoteOnlineSummaries(): DeviceSummary[]
  dispatchDirectUpdate(deviceId: string, body: BrokerDirectUpdateBody): Promise<unknown>
  notifyUpdateStatus(record: UpdateRecord): void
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
  /** 对端断连/超时后的派发冷却时间（默认 10s），防止闪断时持续刷出失败记录。 */
  disconnectCooldownMs?: number
  /** 本机事务尚在 confirming 未落盘 committed 时的延迟重试间隔（默认 1.5s）。 */
  confirmRetryDelayMs?: number
  /** 本机 confirming 态冲突的最大延迟重试次数（默认 5 次）。 */
  maxConfirmRetries?: number
  logger?: Logger
}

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
  private readonly disconnectCooldownMs: number
  private readonly confirmRetryDelayMs: number
  private readonly maxConfirmRetries: number
  private readonly logger: Logger
  private readonly unsubscribers: Array<() => void> = []
  private readonly peerCooldownUntil = new Map<string, number>()
  private confirmRetryTimer: ReturnType<typeof setTimeout> | null = null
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
    this.disconnectCooldownMs = options.disconnectCooldownMs ?? 10_000
    this.confirmRetryDelayMs = options.confirmRetryDelayMs ?? 1_500
    this.maxConfirmRetries = options.maxConfirmRetries ?? 5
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

    // 1. 若当前为管理节点且连有在线 Peer，先向远端在线设备派发（避免本机先重启导致远端延迟）。
    const canOrchestratePeers =
      transport !== null && (this.workspace === null || this.workspace.isTrusted)
    if (canOrchestratePeers) {
      const peers = transport.listRemoteOnlineSummaries()
      for (const peer of peers) {
        if (this.closing) return
        if (peer.deviceId === this.selfDeviceId || peer.status !== 'online') continue
        await this.tryDispatchRemotePeer(peer, policy.devices[peer.deviceId] === true, transport, reason)
      }
    }

    // 2. 评估本机节点自主热更新（任意节点独立自治，不依赖中心或 Web UI）。
    if (this.closing) return
    this.tryUpdateSelf(policy.devices[this.selfDeviceId] === true, transport, reason)
  }

  private async tryDispatchRemotePeer(
    peer: DeviceSummary,
    enabled: boolean,
    transport: PeerAutoUpdateTransport,
    reason: string,
  ): Promise<void> {
    if (!enabled) return
    this.directReleases.clearSkippedIfReached(peer.deviceId, peer.version)
    if (this.directReleases.hasActiveUpdate(peer.deviceId)) return

    const available = this.directReleases.getUpdateAvailable(peer.os, peer.arch, peer.version)
    if (available === undefined || !isNewerVersion(available.version, peer.version)) {
      this.peerCooldownUntil.delete(peer.deviceId)
      return
    }
    if (this.directReleases.isVersionSkipped(peer.deviceId, available.version)) return

    const nowMs = this.now().getTime()
    const cooldownUntil = this.peerCooldownUntil.get(peer.deviceId)
    if (cooldownUntil !== undefined && nowMs < cooldownUntil) return
    this.peerCooldownUntil.delete(peer.deviceId)

    const resolved = this.directReleases.resolveBrokerDirectUpdate(
      available.version,
      peer.os,
      peer.arch,
    )
    if (resolved === undefined) return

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
    } catch (error) {
      const code = errorCodeOf(error)
      if (code === 'CONFLICT') {
        // 对端已自主启动更新：静默丢弃本次重复记录并进入短冷却，不标记失败也不加入跳过表。
        this.directReleases.discardUpdate(record.updateId)
        this.peerCooldownUntil.set(peer.deviceId, this.now().getTime() + this.conflictCooldownMs)
        this.logger.info(
          `auto-update (${reason}): peer ${peer.deviceId} already updating; skipping duplicate dispatch`,
        )
        return
      }
      const msg = errorMessageOf(error)
      const failed = this.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
      if (failed !== undefined) transport.notifyUpdateStatus(failed)
      // 仅对非临时断连错误记录防循环跳过，避免设备短暂离线后永久不再自动更新；
      // 临时断连/超时则施加短冷却，防止瞬断重连期间持续刷出失败记录。
      if (code !== 'BROKER_DISCONNECTED' && code !== 'TIMEOUT') {
        this.directReleases.markVersionSkipped(peer.deviceId, resolved.version, `dispatch:${code ?? 'error'}`)
      } else {
        this.peerCooldownUntil.set(peer.deviceId, this.now().getTime() + this.disconnectCooldownMs)
      }
      this.logger.warn(
        `auto-update (${reason}): failed to dispatch ${peer.deviceId} -> ${resolved.version}: ${msg}`,
      )
    }
  }

  private tryUpdateSelf(
    enabled: boolean,
    transport: PeerAutoUpdateTransport | null,
    reason: string,
  ): void {
    if (!enabled || this.updater === null) return
    const self = this.getSelfSummary()
    this.directReleases.clearSkippedIfReached(this.selfDeviceId, self.version)
    if (this.updater.isUpdating() || this.directReleases.hasActiveUpdate(this.selfDeviceId)) return

    const available = this.directReleases.getUpdateAvailable(self.os, self.arch, self.version)
    if (available === undefined) return
    if (!isNewerVersion(available.version, self.version)) return
    if (this.directReleases.isVersionSkipped(this.selfDeviceId, available.version)) return

    const resolved = this.directReleases.resolveBrokerDirectUpdate(
      available.version,
      self.os,
      self.arch,
    )
    if (resolved === undefined) return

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
      this.updater.startDirect({
        updateId: record.updateId,
        ...resolved,
      })
      this.confirmRetryCount = 0
      this.clearConfirmRetryTimer()
    } catch (error) {
      this.directReleases.clearSelfAttempt(this.selfDeviceId)
      const code = errorCodeOf(error)
      if (code === 'CONFLICT') {
        this.directReleases.discardUpdate(record.updateId)
        if (!this.updater.isUpdating()) {
          this.scheduleConfirmRetry(reason)
        }
        return
      }
      const msg = errorMessageOf(error)
      const failed = this.directReleases.updateRecordStatus(record.updateId, 'failed', msg)
      if (failed !== undefined) transport?.notifyUpdateStatus(failed)
      this.directReleases.markVersionSkipped(this.selfDeviceId, resolved.version, `self:${code ?? 'error'}`)
      this.logger.warn(
        `auto-update (${reason}): self update -> ${resolved.version} failed to start: ${msg}`,
      )
    }
  }

  private clearConfirmRetryTimer(): void {
    if (this.confirmRetryTimer !== null) {
      clearTimeout(this.confirmRetryTimer)
      this.confirmRetryTimer = null
    }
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
    this.confirmRetryTimer = setTimeout(() => {
      this.confirmRetryTimer = null
      this.scheduleEvaluate('post_confirm')
    }, this.confirmRetryDelayMs)
    this.confirmRetryTimer.unref?.()
  }

  close(): void {
    this.closing = true
    this.clearConfirmRetryTimer()
    while (this.unsubscribers.length > 0) {
      this.unsubscribers.pop()?.()
    }
  }
}
