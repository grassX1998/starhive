import { randomUUID } from 'node:crypto'

import {
  normalizePlatform,
  type ArtifactKind,
  type DevicePlatform,
  type UpdateAvailable,
  type UpdateReceipt,
  type UpdateRecord,
  type UpdateStatus,
} from '@starhive/protocol'

import type { BrokerHub } from './brokerHub.js'
import { ArtifactStore } from './releases/artifactStore.js'
import {
  HUB_ARTIFACT_KINDS,
  ReleasesError,
  artifactInfo,
  artifactKindOf,
  assertSafePlatform,
  assertSafeVersion,
  hostArtifactPlatform,
  verifiedArtifactPin,
  type HubArtifactKind,
  type StoredArtifact,
  type VerifiedInstallPin,
} from './releases/paths.js'
import { GatewaySelfUpdater } from './releases/selfUpdater.js'
import {
  addTrustedKey,
  readCurrentVersion,
  readTrustedKeys,
  type TrustedKey,
} from './releases/trust.js'
import type { Store, UpdateRow } from './store.js'
import { nowIso, type Clock, type Logger } from './types.js'

export {
  HUB_ARTIFACT_KINDS,
  ReleasesError,
  addTrustedKey,
  artifactInfo,
  artifactKindOf,
  assertSafePlatform,
  assertSafeVersion,
  hostArtifactPlatform,
  readCurrentVersion,
  readTrustedKeys,
  verifiedArtifactPin,
  type HubArtifactKind,
  type StoredArtifact,
  type TrustedKey,
  type VerifiedInstallPin,
}

export const DEFAULT_UPDATE_TIMEOUTS = {
  /** broker 离线超过该时长仍未对账 → unknown。 */
  offlineUnknownMs: 10 * 60 * 1000,
  /** `--selfcheck` 子进程超时。 */
  selfCheckTimeoutMs: 30_000,
  /** 自升级后轮询事务结果（等待 launcher 写 committed）。 */
  gatewayConfirmPollMs: 100,
  gatewayConfirmTimeoutMs: 60_000,
  /** 自升级快照保留份数。 */
  snapshotKeep: 3,
} as const

export interface UpdateTimeouts {
  offlineUnknownMs: number
  selfCheckTimeoutMs: number
  gatewayConfirmPollMs: number
  gatewayConfirmTimeoutMs: number
  snapshotKeep: number
}

function toUpdateRecord(row: UpdateRow): UpdateRecord {
  const record: UpdateRecord = {
    updateId: row.updateId,
    target: row.target,
    from: row.from,
    to: row.to,
    status: row.status,
    createdAt: row.createdAt,
  }
  if (row.finishedAt !== null) record.finishedAt = row.finishedAt
  if (row.detail !== null) record.detail = row.detail
  return record
}

function terminalStatusForPhase(phase: string): UpdateStatus {
  switch (phase) {
    case 'committed':
      return 'succeeded'
    case 'rolled_back':
      return 'rolled_back'
    case 'halted':
      return 'halted'
    default:
      return 'failed'
  }
}

function statusForReceipt(receipt: UpdateReceipt): UpdateStatus {
  switch (receipt.result) {
    case 'succeeded':
      return 'succeeded'
    case 'rolled_back':
      return 'rolled_back'
    case 'halted':
      return 'halted'
    case 'unknown':
      return 'unknown'
  }
}

/** broker 升级扣动后离线的未知态定时器。 */
interface UnknownTimer {
  timer: NodeJS.Timeout
  deviceId: string
}

export interface ReleasesDeps {
  root: string
  store: Store
  brokerHub: BrokerHub
  clock: Clock
  logger: Logger
  getGatewayVersion: () => string
  onUpdateStatus: (update: UpdateRecord) => void
  timeouts?: Partial<UpdateTimeouts>
}

/**
 * 制品仓库 + 升级编排（architecture.md §3）。
 *
 * - 制品：`state/artifacts/<name>-<version>/{artifact.tgz,manifest.json,manifest.sig,meta.json}`。
 * - 更新记录：updates 表；同一 target 至多一个进行中，gateway 自升级与任一 broker 升级互斥。
 * - gateway 自升级委托给 `GatewaySelfUpdater`，在进程内完成验签/解压/prepare/快照/selfcheck/切链后 exit(75)。
 * - broker 升级只发 `broker.update`，靠 update.progress/failed 与 hello.update 对账。
 */
export class ReleasesHub {
  private readonly deps: ReleasesDeps
  private readonly timeouts: UpdateTimeouts
  private readonly artifacts: ArtifactStore
  private readonly selfUpdater: GatewaySelfUpdater
  private closing = false
  private readonly unknownTimers = new Map<string, UnknownTimer>()

  constructor(deps: ReleasesDeps) {
    this.deps = deps
    this.timeouts = { ...DEFAULT_UPDATE_TIMEOUTS, ...(deps.timeouts ?? {}) }
    this.artifacts = new ArtifactStore({ root: deps.root, clock: deps.clock })
    this.selfUpdater = new GatewaySelfUpdater({
      root: deps.root,
      store: deps.store,
      clock: deps.clock,
      logger: deps.logger,
      timeouts: this.timeouts,
      emit: updateId => this.emit(updateId),
      failUpdate: (updateId, status, detail) => this.failUpdate(updateId, status, detail),
    })
  }

  /** 读上一次自升级事务结果，回填 updates 行（新版本启动时调用）。 */
  reconcileStartup(): void {
    this.selfUpdater.reconcileStartup()
  }

  /** 监听完成且 ready 已上报后调用；launcher 会在 ready 后写 committed。 */
  markReady(): void {
    this.selfUpdater.markReady()
  }

  isMaintenance(): boolean {
    return this.selfUpdater.isMaintenance()
  }

  close(): void {
    this.closing = true
    this.selfUpdater.close()
    for (const entry of this.unknownTimers.values()) clearTimeout(entry.timer)
    this.unknownTimers.clear()
  }

  // -------------------------------------------------------------------------
  // artifacts
  // -------------------------------------------------------------------------

  listArtifacts(): StoredArtifact[] {
    return this.artifacts.listArtifacts()
  }

  getArtifact(
    kind: HubArtifactKind,
    version: string,
    platform: string | undefined,
  ): StoredArtifact | undefined {
    return this.artifacts.getArtifact(kind, version, platform)
  }

  latestArtifact(kind: HubArtifactKind, platform: string | undefined): StoredArtifact | undefined {
    return this.artifacts.latestArtifact(kind, platform)
  }

  installPin(kind: HubArtifactKind, platform: DevicePlatform): VerifiedInstallPin | undefined {
    return this.artifacts.installPin(kind, platform)
  }

  getUpdateAvailable(
    kind: ArtifactKind,
    currentVersion: string,
    platform: string | undefined,
  ): UpdateAvailable | undefined {
    return this.artifacts.getUpdateAvailable(kind, currentVersion, platform)
  }

  uploadArtifact(input: {
    tgz: Uint8Array
    manifestBytes: Uint8Array
    signature: string
  }): Promise<StoredArtifact> {
    return this.artifacts.uploadArtifact(input)
  }

  // -------------------------------------------------------------------------
  // updates
  // -------------------------------------------------------------------------

  getUpdate(updateId: string): UpdateRecord | undefined {
    const row = this.deps.store.getUpdate(updateId)
    return row === undefined ? undefined : toUpdateRecord(row)
  }

  listUpdates(
    query: { target?: string; status?: UpdateStatus; limit?: number } = {},
  ): UpdateRecord[] {
    return this.deps.store.listUpdates(query).map(toUpdateRecord)
  }

  /**
   * POST /api/updates：同 target 重复点击返回已有 updateId；gateway 自升级与任一
   * broker 升级互斥（409）。gateway 目标在后台执行，本方法立即返回记录。
   */
  async requestUpdate(target: string, version: string): Promise<UpdateRecord> {
    if (this.isMaintenance()) {
      throw new ReleasesError('SERVICE_UNAVAILABLE', 'gateway is updating')
    }
    if (target === 'gateway') return this.requestGatewayUpdate(version)
    return this.requestBrokerUpdate(target, version)
  }

  private requestGatewayUpdate(version: string): UpdateRecord {
    const existing = this.deps.store.findActiveUpdate('gateway')
    if (existing !== undefined) {
      if (existing.to === version) return toUpdateRecord(existing)
      throw new ReleasesError(
        'CONFLICT',
        `gateway update ${existing.updateId} to ${existing.to} is still in progress`,
      )
    }
    const brokerUpdate = this.deps.store.findActiveBrokerUpdate()
    if (brokerUpdate !== undefined) {
      throw new ReleasesError(
        'CONFLICT',
        `broker update ${brokerUpdate.updateId} on ${brokerUpdate.target} is in progress`,
      )
    }
    const artifact = this.artifacts.requireUpgradeArtifact(
      'gateway',
      version,
      hostArtifactPlatform(),
    )
    const from = this.deps.getGatewayVersion()
    const updateId = randomUUID()
    this.deps.store.createUpdate({
      updateId,
      target: 'gateway',
      from,
      to: version,
      status: 'pending',
      createdAt: nowIso(this.deps.clock),
      phase: 'prepared',
    })
    const record = this.emit(updateId)
    this.selfUpdater.startUpgrade(updateId, artifact)
    return record
  }

  private async requestBrokerUpdate(deviceId: string, version: string): Promise<UpdateRecord> {
    const device = this.deps.store.getDevice(deviceId)
    if (device === undefined) {
      throw new ReleasesError('NOT_FOUND', `unknown device ${deviceId}`)
    }
    const existing = this.deps.store.findActiveUpdate(deviceId)
    if (existing !== undefined) {
      if (existing.to === version) return toUpdateRecord(existing)
      throw new ReleasesError(
        'CONFLICT',
        `device ${deviceId} already has update ${existing.updateId} to ${existing.to}`,
      )
    }
    const gatewayUpdate = this.deps.store.findActiveGatewayUpdate()
    if (gatewayUpdate !== undefined) {
      throw new ReleasesError(
        'CONFLICT',
        `gateway update ${gatewayUpdate.updateId} is in progress`,
      )
    }
    if (!this.deps.brokerHub.isOnline(deviceId)) {
      throw new ReleasesError('BROKER_DISCONNECTED', `device ${deviceId} is offline`)
    }
    const platform = normalizePlatform(device.os, device.arch)
    const artifact = this.artifacts.requireUpgradeArtifact('broker', version, platform)
    const updateId = randomUUID()
    this.deps.store.createUpdate({
      updateId,
      target: deviceId,
      from: device.version,
      to: version,
      status: 'pending',
      createdAt: nowIso(this.deps.clock),
      phase: 'prepared',
    })
    this.emit(updateId)
    try {
      await this.deps.brokerHub.request(deviceId, 'broker.update', { updateId, version })
    } catch (error) {
      this.failUpdate(updateId, 'failed', `broker.update failed: ${String(error)}`)
      throw error
    }
    if (this.deps.store.getUpdate(updateId)?.status === 'pending') {
      this.deps.store.updateUpdate(updateId, { status: 'running', phase: 'prepared' })
    }
    this.clearUnknownTimer(updateId)
    this.emit(updateId)
    this.deps.logger.info(
      `broker update ${updateId} started on ${deviceId}: ${device.version} -> ${artifact.version}`,
    )
    return this.getUpdate(updateId) as UpdateRecord
  }

  /** broker 事件：update.progress */
  onUpdateProgress(
    deviceId: string,
    body: { updateId: string; phase: string; detail?: string },
  ): void {
    if (this.isMaintenance()) return
    const row = this.deps.store.getUpdate(body.updateId)
    if (row === undefined || row.target !== deviceId) return
    if (row.status === 'succeeded' || row.status === 'rolled_back' || row.status === 'halted') {
      return
    }
    this.clearUnknownTimer(body.updateId)
    this.deps.store.updateUpdate(body.updateId, {
      status: 'running',
      phase: body.phase,
      detail: body.detail ?? body.phase,
    })
    this.emit(body.updateId)
  }

  /** broker 事件：update.failed（phase 可能已是 rolled_back/halted）。 */
  onUpdateFailed(
    deviceId: string,
    body: { updateId: string; phase: string; detail?: string },
  ): void {
    if (this.isMaintenance()) return
    const row = this.deps.store.getUpdate(body.updateId)
    if (row === undefined || row.target !== deviceId) return
    this.failUpdate(body.updateId, terminalStatusForPhase(body.phase), body.detail ?? body.phase)
  }

  /** broker 重连（hello 已接受）：即使没有 update 回执，也取消该设备的 unknown 超时。 */
  onBrokerConnected(deviceId: string): void {
    for (const [updateId, entry] of [...this.unknownTimers]) {
      if (entry.deviceId !== deviceId) continue
      this.clearUnknownTimer(updateId)
    }
  }

  /** broker 重连 hello 携带 update 回执：对账（含 unknown 的补记）。 */
  reconcileBrokerReceipt(deviceId: string, receipt: UpdateReceipt | undefined): void {
    if (receipt === undefined || this.isMaintenance()) return
    const row = this.deps.store.getUpdate(receipt.updateId)
    if (row === undefined || row.target !== deviceId) return
    this.clearUnknownTimer(receipt.updateId)
    const status = statusForReceipt(receipt)
    if (row.status === status) return
    // 同 updateId 以最后一次 hello 回执为准：新版本可能先报 succeeded（launcher 尚未确认），
    // 候选在 ready 前崩溃回滚后，旧版本会用同一 updateId 再报 rolled_back/halted。
    const detail =
      row.detail === null
        ? `hello.update ${receipt.result} (was ${row.status})`
        : `${row.detail}; hello.update ${receipt.result} (was ${row.status})`
    this.deps.store.updateUpdate(receipt.updateId, {
      status,
      phase: receipt.phase,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.emit(receipt.updateId)
  }

  /** broker 断线：进行中的升级超过 offlineUnknownMs 仍未对账则记 unknown。 */
  onBrokerDisconnected(deviceId: string): void {
    if (this.isMaintenance()) return
    for (const row of this.deps.store.listUpdates({ target: deviceId, limit: 500 })) {
      if (row.status !== 'pending' && row.status !== 'running') continue
      this.scheduleUnknown(deviceId, row.updateId)
    }
  }

  private scheduleUnknown(deviceId: string, updateId: string): void {
    if (this.closing || this.unknownTimers.has(updateId)) return
    const timer = setTimeout(() => {
      this.unknownTimers.delete(updateId)
      const row = this.deps.store.getUpdate(updateId)
      if (row === undefined || (row.status !== 'pending' && row.status !== 'running')) return
      this.deps.store.updateUpdate(updateId, {
        status: 'unknown',
        detail: 'broker offline; awaiting hello.update reconciliation',
        finishedAt: nowIso(this.deps.clock),
      })
      this.emit(updateId)
    }, Math.max(10, this.timeouts.offlineUnknownMs))
    timer.unref()
    this.unknownTimers.set(updateId, { timer, deviceId })
  }

  private clearUnknownTimer(updateId: string): void {
    const entry = this.unknownTimers.get(updateId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    this.unknownTimers.delete(updateId)
  }

  private failUpdate(updateId: string, status: UpdateStatus, detail: string): void {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) return
    this.deps.store.updateUpdate(updateId, {
      status,
      detail,
      finishedAt: nowIso(this.deps.clock),
    })
    this.emit(updateId)
  }

  private emit(updateId: string): UpdateRecord {
    const row = this.deps.store.getUpdate(updateId)
    if (row === undefined) throw new Error(`unknown update ${updateId}`)
    const record = toUpdateRecord(row)
    this.deps.onUpdateStatus(record)
    return record
  }
}
