import { randomUUID } from 'node:crypto'

import type { BrokerEvtBody, UpdatePhase, UpdateRecord } from '@starhive/protocol'

import type { AutoUpdateGuardStore } from './autoUpdateState.js'
import { isNewerVersion } from './githubApi.js'

/** 内存中保留的更新记录上限；超出后优先淘汰最早的终态记录，防止长期运行内存无限增长。 */
export const MAX_TRACKED_UPDATES = 200

/**
 * 直连热更新记录状态机：
 * 负责维护设备更新进度、终态对账（succeeded / rolled_back / failed）、僵尸记录超时回收，
 * 并联动 `AutoUpdateGuardStore` 写入/清理持久化防失败循环记录。
 */
export class DirectUpdateTracker {
  private readonly guard: AutoUpdateGuardStore
  private readonly now: () => Date
  private readonly maxTrackedUpdates: number
  private readonly updates = new Map<string, UpdateRecord>()
  private readonly updateMeta = new Map<string, { phase: UpdatePhase; updatedAtMs: number }>()

  constructor(options: {
    guard: AutoUpdateGuardStore
    now?: () => Date
    maxTrackedUpdates?: number
  }) {
    this.guard = options.guard
    this.now = options.now ?? (() => new Date())
    this.maxTrackedUpdates = Math.max(1, options.maxTrackedUpdates ?? MAX_TRACKED_UPDATES)
  }

  private pruneIfNeeded(): void {
    if (this.updates.size <= this.maxTrackedUpdates) return
    for (const [id, record] of this.updates) {
      if (this.updates.size <= this.maxTrackedUpdates) break
      if (record.status === 'running' || record.status === 'pending') continue
      this.updates.delete(id)
      this.updateMeta.delete(id)
    }
  }

  hasActiveUpdate(target: string): boolean {
    this.reapStaleUpdates()
    for (const record of this.updates.values()) {
      if (record.target === target && (record.status === 'running' || record.status === 'pending')) {
        return true
      }
    }
    return false
  }

  discardUpdate(updateId: string): void {
    this.updates.delete(updateId)
    this.updateMeta.delete(updateId)
  }

  recordUpdate(input: {
    target: string
    from: string
    to: string
    status?: UpdateRecord['status']
    detail?: string
  }): UpdateRecord {
    const nowDate = this.now()
    const status = input.status ?? 'running'
    const record: UpdateRecord = {
      updateId: randomUUID(),
      target: input.target,
      from: input.from,
      to: input.to,
      status,
      createdAt: nowDate.toISOString(),
      ...(input.detail !== undefined ? { detail: input.detail } : {}),
    }
    this.updates.set(record.updateId, record)
    if (status === 'running') {
      this.updateMeta.set(record.updateId, { phase: 'prepared', updatedAtMs: nowDate.getTime() })
    }
    this.pruneIfNeeded()
    return record
  }

  updateRecordStatus(
    updateId: string,
    status: UpdateRecord['status'],
    detail?: string,
  ): UpdateRecord | undefined {
    const existing = this.updates.get(updateId)
    if (existing === undefined) return undefined
    const nowDate = this.now()
    const terminal = status === 'succeeded' || status === 'failed' || status === 'rolled_back'
    const next: UpdateRecord = {
      ...existing,
      status,
      ...(terminal ? { finishedAt: nowDate.toISOString() } : {}),
    }
    if (detail !== undefined) {
      next.detail = detail
    } else if (status === 'succeeded') {
      delete next.detail
    }
    this.updates.set(updateId, next)
    if (terminal) {
      this.updateMeta.delete(updateId)
      this.pruneIfNeeded()
    } else {
      const prev = this.updateMeta.get(updateId)
      this.updateMeta.set(updateId, {
        phase: prev?.phase ?? 'prepared',
        updatedAtMs: nowDate.getTime(),
      })
    }
    return next
  }

  /** 处理目标节点回传的 `update.progress` 事件（支持接管对端自主发起的更新进度展示）。 */
  handleUpdateProgress(
    deviceId: string,
    body: BrokerEvtBody<'update.progress'>,
    adopt?: { from: string; to: string },
  ): UpdateRecord | undefined {
    let existing = this.updates.get(body.updateId)
    const nowDate = this.now()
    if (existing === undefined && adopt !== undefined) {
      existing = {
        updateId: body.updateId,
        target: deviceId,
        from: adopt.from,
        to: adopt.to,
        status: 'running',
        createdAt: nowDate.toISOString(),
      }
      this.updates.set(body.updateId, existing)
      this.pruneIfNeeded()
    }
    if (existing === undefined || existing.target !== deviceId || existing.status !== 'running') {
      return undefined
    }
    this.updateMeta.set(body.updateId, { phase: body.phase, updatedAtMs: nowDate.getTime() })
    const detail = body.detail !== undefined && body.detail !== '' ? body.detail : body.phase
    const next: UpdateRecord = { ...existing, detail }
    this.updates.set(body.updateId, next)
    return next
  }

  /** 处理目标节点回传的 `update.failed` 事件：下载瞬态失败走指数退避重试，其余确定性阶段写入永久跳过表。 */
  handleUpdateFailed(
    deviceId: string,
    body: BrokerEvtBody<'update.failed'>,
  ): UpdateRecord | undefined {
    const existing = this.updates.get(body.updateId)
    if (existing === undefined || existing.target !== deviceId || existing.status !== 'running') {
      return undefined
    }
    if (body.phase === 'downloading') {
      this.guard.recordTransientFailure(deviceId, existing.to, `failed:${body.phase}`)
    } else {
      this.guard.markVersionSkipped(deviceId, existing.to, `failed:${body.phase}`)
    }
    return this.updateRecordStatus(body.updateId, 'failed', body.detail)
  }

  /**
   * 当设备重连或刷新 `/peer/info` 上报当前版本时，自动结算进行中或残留异常态的更新记录：
   * - 上报版本已达到或超过目标版本 → `succeeded`（同时清理旧失败 detail）；
   * - 进行中且已进入 `switching` 阶段但重启后仍为旧版本 → `rolled_back` 并写入防循环跳过表。
   */
  reconcileDeviceVersion(deviceId: string, reportedVersion: string): UpdateRecord[] {
    this.guard.clearIfReached(deviceId, reportedVersion)
    const settled: UpdateRecord[] = []
    for (const [updateId, record] of this.updates) {
      if (record.target !== deviceId || record.status === 'succeeded') continue
      const reachedTarget =
        reportedVersion === record.to ||
        (record.from !== record.to && isNewerVersion(reportedVersion, record.to))
      const inProgress = record.status === 'running' || record.status === 'pending'
      if (reachedTarget && (inProgress || reportedVersion !== record.from)) {
        const done = this.updateRecordStatus(updateId, 'succeeded')
        if (done !== undefined) settled.push(done)
        continue
      }
      if (record.status !== 'running') continue
      const meta = this.updateMeta.get(updateId)
      if (
        meta?.phase === 'switching' &&
        reportedVersion === record.from &&
        record.from !== record.to
      ) {
        this.guard.markVersionSkipped(deviceId, record.to, 'rolled_back')
        const rolled = this.updateRecordStatus(
          updateId,
          'rolled_back',
          `节点重启后仍运行 ${reportedVersion}，已自动回滚`,
        )
        if (rolled !== undefined) settled.push(rolled)
      }
    }
    return settled
  }

  /** 回收超过阈值且无任何进展回传的僵尸 `running` 记录，避免前端永久卡在「正在更新...」。 */
  reapStaleUpdates(maxAgeMs = 10 * 60_000): UpdateRecord[] {
    const nowMs = this.now().getTime()
    const expired: UpdateRecord[] = []
    for (const [updateId, record] of this.updates) {
      if (record.status !== 'running') continue
      const meta = this.updateMeta.get(updateId)
      const lastActivityMs = meta?.updatedAtMs ?? Date.parse(record.createdAt)
      if (Number.isFinite(lastActivityMs) && nowMs - lastActivityMs > maxAgeMs) {
        this.guard.recordTransientFailure(record.target, record.to, 'timeout')
        const failed = this.updateRecordStatus(
          updateId,
          'failed',
          '更新超时：未收到目标节点完成或失败回传，请检查节点状态后重试',
        )
        if (failed !== undefined) expired.push(failed)
      }
    }
    return expired
  }

  listUpdates(query?: { target?: string; status?: string; limit?: number }): UpdateRecord[] {
    this.reapStaleUpdates()
    let all = [...this.updates.values()].reverse()
    if (query?.target !== undefined) all = all.filter(u => u.target === query.target)
    if (query?.status !== undefined) all = all.filter(u => u.status === query.status)
    if (query?.limit !== undefined && query.limit > 0) all = all.slice(0, query.limit)
    return all
  }
}
