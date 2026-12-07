import type { TaskOrchestratorRef } from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { HostControlEvent } from './eventBus.js'

export const DEFAULT_OWNER_OFFLINE_GRACE_MS = 120_000

const BLOCKING_EVENT_SOURCES = new Set<HostControlEvent['source']>([
  'task.decision_needed',
  'task.error',
  'task.delivery_paused',
])

export interface OwnerGuardDeps {
  selfDeviceId: string
  hasActivePeer?: (deviceId: string) => boolean
  isPeerRevoked?: (deviceId: string) => boolean
  graceMs?: number
  now?: () => Date
}

/**
 * Owner Binding 防双端重复唤醒与防双端归档守卫：
 * - 远端发起并主控的任务（meta.orchestrator.deviceId !== selfDeviceId）在 Owner 在线或离线宽限期内，
 *   目标节点本地 Host 仅静默更新状态板、不自动触发 LLM event Turn，消除双端双倍 Token 与冲突指令；
 * - Owner 离线超过宽限期或被吊销时，仅对高优先级阻塞事件自动降级接管提醒；
 * - 后台 event Turn 严禁非 Owner 节点自动归档外部主控任务。
 */
export class HostOwnerGuard {
  private readonly ownerLastSeenAt = new Map<string, number>()
  private readonly graceMs: number
  private readonly now: () => Date

  constructor(private readonly deps: OwnerGuardDeps) {
    this.graceMs = deps.graceMs ?? DEFAULT_OWNER_OFFLINE_GRACE_MS
    this.now = deps.now ?? (() => new Date())
  }

  markOwnerSeen(deviceId: string): void {
    this.ownerLastSeenAt.set(deviceId, this.now().getTime())
  }

  /**
   * 判断当前节点是否应抑制本地 LLM 自动唤醒（返回 true 表示抑制，仅更新状态板）。
   */
  shouldSuppressLocalWakeup(
    orchestrator: TaskOrchestratorRef | undefined,
    source: HostControlEvent['source'],
  ): { suppress: boolean; failoverTakeover: boolean } {
    if (orchestrator === undefined || orchestrator.deviceId === this.deps.selfDeviceId) {
      return { suppress: false, failoverTakeover: false }
    }
    const ownerId = orchestrator.deviceId
    if (this.deps.isPeerRevoked?.(ownerId) === true) {
      return {
        suppress: !BLOCKING_EVENT_SOURCES.has(source),
        failoverTakeover: BLOCKING_EVENT_SOURCES.has(source),
      }
    }
    const nowMs = this.now().getTime()
    if (this.deps.hasActivePeer?.(ownerId) === true) {
      this.ownerLastSeenAt.set(ownerId, nowMs)
      return { suppress: true, failoverTakeover: false }
    }
    const boundMs = Date.parse(orchestrator.boundAt)
    const lastSeen = this.ownerLastSeenAt.get(ownerId) ?? (Number.isFinite(boundMs) ? boundMs : 0)
    if (nowMs - lastSeen < this.graceMs) {
      return { suppress: true, failoverTakeover: false }
    }
    if (BLOCKING_EVENT_SOURCES.has(source)) {
      return { suppress: false, failoverTakeover: true }
    }
    return { suppress: true, failoverTakeover: false }
  }

  /**
   * 校验归档是否允许执行：后台 event Turn 禁止非 Owner 节点自动回收外部总控任务。
   */
  checkArchiveOwnership(
    meta: Pick<ChatMeta, 'orchestrator'>,
    origin: 'user' | 'event',
    actorDeviceId?: string,
  ): { allowed: true } | { allowed: false; reason: string } {
    if (origin !== 'event') return { allowed: true }
    if (meta.orchestrator === undefined) return { allowed: true }
    const effectiveActor = actorDeviceId ?? this.deps.selfDeviceId
    if (meta.orchestrator.deviceId !== effectiveActor) {
      const label = meta.orchestrator.hostname ?? meta.orchestrator.deviceId
      return {
        allowed: false,
        reason: `该任务由远端总控节点 [${label}] 主控，后台事件禁止非 Owner 节点自动归档（OWNED_BY_REMOTE_HOST）`,
      }
    }
    return { allowed: true }
  }
}
