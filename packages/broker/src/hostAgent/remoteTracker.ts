import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_ENGINE,
  type BrokerEvtBody,
  type EngineName,
  type HostAgentPendingDecision,
  type HostAgentTaskDigest,
  type TaskKind,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { buildRemoteStalledControlEvent, type HostControlEvent } from './eventBus.js'
import type { HostRemoteCluster, HostRemotePeerPool } from './remoteCluster.js'
import {
  applyReconcileDigestTransition,
  buildActiveDecisionKeysByChat,
  buildMissedArchivedControlEvent,
  buildOfflineFallbackDigest,
  buildReconcileDecisionControlEvent,
  collectLinkedOwnerRemoteIds,
  createTrackedEntryFromDigest,
  decisionKey,
  markDecisionReported,
  parseTrackedRemoteTask,
  pruneReportedDecisions,
  syncTrackedEntryFromDigest,
  translateRemoteChatControlEvent,
  translateRemoteStatusControlEvent,
  type TrackedRemoteTask,
} from './remoteTrackerHelpers.js'

export type { TrackedRemoteTask }

const MAX_TRACKED_REMOTE_TASKS = 200
const KEEP_ALIVE_REASON = 'host-remote-tracker'
const OVERLAY_RPC_TIMEOUT_MS = 2_500
const OVERLAY_FAILURE_COOLDOWN_MS = 30_000

export interface RemoteArchivedInfo {
  abnormal: boolean
  reason?: string
}

export interface RemoteTaskTrackerDeps {
  brokerRoot: string
  stateDir?: string
  cluster: HostRemoteCluster
  getPeerPool: () => HostRemotePeerPool | null
  onControlEvent: (event: HostControlEvent) => void
  onBoardInvalidated?: () => void
  onRemoteArchived?: (entry: TrackedRemoteTask, info?: RemoteArchivedInfo) => void
  getDefaultEngine?: () => EngineName
  overlayRpcTimeoutMs?: number
  overlayFailureCooldownMs?: number
  now?: () => Date
  logger?: Logger
}

function trackKey(deviceId: string, chatId: string): string {
  return `${deviceId}\u0000${chatId}`
}

/**
 * 发起方跨设备任务持久化追踪与实时事件回传器：
 * - 持久化 `<brokerRoot>/state/host-agents/device-self/tracked-remote-tasks.json`；
 * - 通过 `MtlsPeerPool.addEventListener` 实时接收远端 `chat.event` / `task.remoteStatus` 并按追踪表过滤；
 * - 仅将高信号事件（completed / decision_needed / pr_merged / ci_failed / delivery_paused / error）
 *   翻译并投递至本地 Device Host EventBus；
 * - 在 Peer 重连或启动时自动调用 `hostAgent.remote.board({ chatIds })` 对账补齐断线期间状态变化。
 */
export class RemoteTaskTracker {
  private readonly storePath: string
  private readonly keepAliveReason: string
  private readonly tracked = new Map<string, TrackedRemoteTask>()
  private readonly knownArchivedLinked = new Set<string>()
  private readonly overlayFailedAt = new Map<string, number>()
  private readonly lastStalledSig = new Map<string, string>()
  private readonly overlayRpcTimeoutMs: number
  private readonly overlayFailureCooldownMs: number
  private readonly now: () => Date
  private readonly logger: Logger
  private attachedPool: HostRemotePeerPool | null = null
  private unsubscribePool: (() => void) | null = null
  private keepAliveHeld = false
  private stopped = false

  constructor(private readonly deps: RemoteTaskTrackerDeps) {
    this.storePath =
      deps.stateDir !== undefined
        ? join(deps.stateDir, 'tracked-remote-tasks.json')
        : join(deps.brokerRoot, 'state', 'host-agents', 'device-self', 'tracked-remote-tasks.json')
    this.keepAliveReason =
      deps.stateDir !== undefined ? `${KEEP_ALIVE_REASON}:${deps.stateDir}` : KEEP_ALIVE_REASON
    this.overlayRpcTimeoutMs = deps.overlayRpcTimeoutMs ?? OVERLAY_RPC_TIMEOUT_MS
    this.overlayFailureCooldownMs = deps.overlayFailureCooldownMs ?? OVERLAY_FAILURE_COOLDOWN_MS
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
    this.loadFromDisk()
  }

  private loadFromDisk(): void {
    if (!existsSync(this.storePath)) return
    try {
      const raw = JSON.parse(readFileSync(this.storePath, 'utf8')) as unknown
      if (!Array.isArray(raw)) return
      const nowIso = this.now().toISOString()
      for (const item of raw.slice(0, MAX_TRACKED_REMOTE_TASKS)) {
        const entry = parseTrackedRemoteTask(item, nowIso)
        if (entry !== null) {
          this.tracked.set(trackKey(entry.deviceId, entry.chatId), entry)
        }
      }
    } catch (error) {
      this.logger.warn(`failed to load tracked-remote-tasks.json: ${String(error)}`)
    }
  }

  private saveToDisk(): void {
    try {
      mkdirSync(dirname(this.storePath), { recursive: true, mode: 0o700 })
      atomicWriteJsonSync(this.storePath, [...this.tracked.values()].slice(0, MAX_TRACKED_REMOTE_TASKS))
    } catch (error) {
      this.logger.warn(`failed to save tracked-remote-tasks.json: ${String(error)}`)
    }
  }

  /** 将追踪器挂载到当前活跃的 MtlsPeerPool（支持延迟初始化，幂等）。 */
  ensureAttached(): void {
    if (this.stopped) return
    const pool = this.deps.getPeerPool()
    if (pool === null) return
    if (this.attachedPool !== pool) {
      this.detachFromPool()
      this.attachedPool = pool
      this.unsubscribePool =
        pool.addEventListener?.({
          onChatEvent: (deviceId, body) => this.handleRemoteChatEvent(deviceId, body),
          onTaskRemoteStatus: (deviceId, body) => this.handleRemoteStatus(deviceId, body),
          onProjectsChanged: deviceId => {
            this.deps.cluster.invalidatePeerCache(deviceId)
          },
          onPeerConnected: deviceId => {
            this.overlayFailedAt.delete(deviceId)
            this.clearArchivedLinkedForDevice(deviceId)
            this.deps.cluster.invalidatePeerCache(deviceId)
            void this.reconcilePeer(deviceId)
          },
          onPeerDisconnected: deviceId => {
            this.overlayFailedAt.delete(deviceId)
            this.deps.cluster.invalidatePeerCache(deviceId)
            this.deps.onBoardInvalidated?.()
          },
        }) ?? null
    }
    this.syncKeepAlive()
  }

  private detachFromPool(): void {
    if (this.keepAliveHeld && this.attachedPool !== null) {
      this.attachedPool.releaseKeepAlive?.(this.keepAliveReason)
      this.keepAliveHeld = false
    }
    this.unsubscribePool?.()
    this.unsubscribePool = null
    this.attachedPool = null
  }

  private syncKeepAlive(): void {
    if (this.attachedPool === null) return
    const shouldHold = this.tracked.size > 0 && !this.stopped
    if (shouldHold && !this.keepAliveHeld) {
      this.attachedPool.acquireKeepAlive?.(this.keepAliveReason)
      this.keepAliveHeld = true
    } else if (!shouldHold && this.keepAliveHeld) {
      this.attachedPool.releaseKeepAlive?.(this.keepAliveReason)
      this.keepAliveHeld = false
    }
  }

  track(input: {
    deviceId: string
    deviceHostname?: string
    chatId: string
    projectPath: string
    title?: string
    engine?: EngineName
    taskKind?: TaskKind
    managedMissionId?: string
    ownerPlanChatId?: string
    relation: 'owner' | 'watched'
  }): void {
    if (input.deviceId === this.deps.cluster.selfDeviceId) return
    const key = trackKey(input.deviceId, input.chatId)
    this.knownArchivedLinked.delete(key)
    const existing = this.tracked.get(key)
    const nowIso = this.now().toISOString()
    const hostname = input.deviceHostname ?? this.deps.cluster.resolveHostname(input.deviceId)
    if (existing !== undefined) {
      existing.deviceHostname = hostname
      if (input.title !== undefined && input.title.length > 0) existing.title = input.title
      if (input.engine !== undefined) existing.engine = input.engine
      if (input.taskKind !== undefined) existing.taskKind = input.taskKind
      if (input.managedMissionId !== undefined) existing.managedMissionId = input.managedMissionId
      if (input.ownerPlanChatId !== undefined) existing.ownerPlanChatId = input.ownerPlanChatId
      if (input.relation === 'owner') existing.relation = 'owner'
      existing.updatedAt = nowIso
    } else {
      if (this.tracked.size >= MAX_TRACKED_REMOTE_TASKS) {
        const oldestKey = this.tracked.keys().next().value
        if (oldestKey !== undefined) this.tracked.delete(oldestKey)
      }
      this.tracked.set(key, {
        deviceId: input.deviceId,
        deviceHostname: hostname,
        chatId: input.chatId,
        projectPath: input.projectPath,
        title: input.title && input.title.length > 0 ? input.title : input.chatId,
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.taskKind !== undefined ? { taskKind: input.taskKind } : {}),
        ...(input.managedMissionId !== undefined ? { managedMissionId: input.managedMissionId } : {}),
        ...(input.ownerPlanChatId !== undefined ? { ownerPlanChatId: input.ownerPlanChatId } : {}),
        relation: input.relation,
        ...(input.relation === 'owner' ? { lastTurnState: 'running' } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }
    this.saveToDisk()
    this.ensureAttached()
  }

  private clearArchivedLinkedForDevice(deviceId: string): void {
    const prefix = `${deviceId}\u0000`
    for (const key of this.knownArchivedLinked) {
      if (key.startsWith(prefix)) this.knownArchivedLinked.delete(key)
    }
  }

  private upsertAutoTrackedOwnerTask(
    deviceId: string,
    hostname: string,
    digest: HostAgentTaskDigest,
    nowIso: string,
  ): TrackedRemoteTask {
    const key = trackKey(deviceId, digest.chatId)
    this.knownArchivedLinked.delete(key)
    const existing = this.tracked.get(key)
    if (existing !== undefined) {
      existing.relation = 'owner'
      syncTrackedEntryFromDigest(existing, digest, hostname)
      return existing
    }
    if (this.tracked.size >= MAX_TRACKED_REMOTE_TASKS) {
      const oldestKey = this.tracked.keys().next().value
      if (oldestKey !== undefined) this.tracked.delete(oldestKey)
    }
    const created = createTrackedEntryFromDigest(deviceId, hostname, digest, nowIso)
    this.tracked.set(key, created)
    return created
  }

  private async discoverLinkedOwnerTasks(input: {
    deviceId: string
    hostname: string
    nowIso: string
    ownerActiveDigests: readonly HostAgentTaskDigest[]
    boardById: ReadonlyMap<string, HostAgentTaskDigest>
    timeoutMs?: number
    connectIfOffline?: boolean
  }): Promise<{
    discoveredTasks: HostAgentTaskDigest[]
    extraDecisions: HostAgentPendingDecision[]
    dirty: boolean
  }> {
    const discovered = collectLinkedOwnerRemoteIds(
      input.ownerActiveDigests,
      input.boardById,
      chatId => this.tracked.get(trackKey(input.deviceId, chatId))?.relation === 'owner',
      chatId => this.knownArchivedLinked.has(trackKey(input.deviceId, chatId)),
    )
    const discoveredTasks: HostAgentTaskDigest[] = []
    const extraDecisions: HostAgentPendingDecision[] = []
    const seenIds = new Set<string>()
    let dirty = false

    for (const linkedTask of discovered.inBatch) {
      if (seenIds.has(linkedTask.chatId)) continue
      seenIds.add(linkedTask.chatId)
      this.upsertAutoTrackedOwnerTask(input.deviceId, input.hostname, linkedTask, input.nowIso)
      discoveredTasks.push(linkedTask)
      dirty = true
    }

    if (discovered.missingIds.length > 0) {
      const extra = await this.deps.cluster
        .getRemoteBoard(input.deviceId, {
          chatIds: discovered.missingIds,
          ...(input.timeoutMs !== undefined ? { timeoutMs: input.timeoutMs } : {}),
          ...(input.connectIfOffline !== undefined ? { connectIfOffline: input.connectIfOffline } : {}),
        })
        .catch(() => null)
      if (extra !== null) {
        const foundIds = new Set<string>()
        const wanted = new Set(discovered.missingIds)
        for (const linkedTask of extra.board.activeTasks) {
          if (!wanted.has(linkedTask.chatId) || seenIds.has(linkedTask.chatId)) continue
          foundIds.add(linkedTask.chatId)
          seenIds.add(linkedTask.chatId)
          this.upsertAutoTrackedOwnerTask(input.deviceId, input.hostname, linkedTask, input.nowIso)
          discoveredTasks.push(linkedTask)
          dirty = true
        }
        for (const missingId of discovered.missingIds) {
          if (!foundIds.has(missingId)) {
            this.knownArchivedLinked.add(trackKey(input.deviceId, missingId))
          }
        }
        extraDecisions.push(...extra.board.pendingDecisions)
      }
    }

    return { discoveredTasks, extraDecisions, dirty }
  }

  untrack(deviceId: string, chatId: string): boolean {
    const key = trackKey(deviceId, chatId)
    const existed = this.tracked.delete(key)
    if (existed) { this.saveToDisk(); this.syncKeepAlive(); this.deps.onBoardInvalidated?.() }
    return existed
  }

  untrackWatched(deviceId: string, chatId: string): boolean {
    const entry = this.tracked.get(trackKey(deviceId, chatId))
    if (entry === undefined || entry.relation !== 'watched') return false
    return this.untrack(deviceId, chatId)
  }

  list(): TrackedRemoteTask[] { return [...this.tracked.values()] }
  isOwner(deviceId: string, chatId: string): boolean { return this.tracked.get(trackKey(deviceId, chatId))?.relation === 'owner' }

  private emitEntryControlEvent(entry: TrackedRemoteTask, event: HostControlEvent): void {
    this.deps.onControlEvent(entry.relation === 'watched' ? { ...event, triggerOnly: true } : event)
  }

  private handleRemoteChatEvent(deviceId: string, body: BrokerEvtBody<'chat.event'>): void {
    if (this.stopped || body.subscriptionId !== undefined) return
    const entry = this.tracked.get(trackKey(deviceId, body.chatId))
    if (entry === undefined) return
    const hostLabel = this.deps.cluster.resolveHostname(deviceId)
    const translated = translateRemoteChatControlEvent(
      deviceId,
      hostLabel,
      entry,
      body,
      this.now().toISOString(),
    )
    if (translated.invalidateOwnerBoard === true) this.deps.onBoardInvalidated?.()
    if (translated.shouldSave) this.saveToDisk()
    if (translated.event !== undefined) this.emitEntryControlEvent(entry, translated.event)
  }

  private handleRemoteStatus(deviceId: string, body: { chatId: string; status: TaskRemoteStatus }): void {
    if (this.stopped) return
    const entry = this.tracked.get(trackKey(deviceId, body.chatId))
    if (entry === undefined) return
    const status = body.status
    const signature = `${status.pr?.state ?? 'none'}|${status.ci?.state ?? 'none'}|${status.delivery?.phase ?? 'none'}`
    if (entry.lastRemoteSignature === signature) return
    entry.lastRemoteSignature = signature
    entry.updatedAt = this.now().toISOString()
    this.saveToDisk()
    if (entry.relation === 'owner') this.deps.onBoardInvalidated?.()
    const event = translateRemoteStatusControlEvent(
      deviceId,
      this.deps.cluster.resolveHostname(deviceId),
      entry,
      status,
      entry.updatedAt,
    )
    if (event !== undefined) this.emitEntryControlEvent(entry, event)
  }

  /** Peer 重连时对账：补发断线期间遗漏的阻塞/合并事件，并清理已归档任务。 */
  async reconcilePeer(deviceId: string): Promise<void> {
    if (this.stopped) return
    const peerEntries = [...this.tracked.values()].filter(item => item.deviceId === deviceId)
    if (peerEntries.length === 0) return
    try {
      const res = await this.deps.cluster.getRemoteBoard(deviceId, {
        chatIds: peerEntries.map(e => e.chatId),
      })
      const activeById = new Map(res.board.activeTasks.map(t => [t.chatId, t]))
      const hostLabel = res.hostname || this.deps.cluster.resolveHostname(deviceId)
      const nowIso = this.now().toISOString()
      let dirty = false
      const ownerActiveDigests: HostAgentTaskDigest[] = []
      const allDecisions: HostAgentPendingDecision[] = [...res.board.pendingDecisions]

      for (const entry of peerEntries) {
        const remoteDigest = activeById.get(entry.chatId)
        if (remoteDigest === undefined) {
          this.tracked.delete(trackKey(deviceId, entry.chatId))
          dirty = true
          this.emitMissedArchivedCompletionIfNeeded(entry, hostLabel, nowIso)
          this.notifyRemoteArchived(entry)
          continue
        }
        if (syncTrackedEntryFromDigest(entry, remoteDigest, hostLabel)) dirty = true
        if (entry.relation === 'owner') ownerActiveDigests.push(remoteDigest)
        this.maybeEmitRemoteStall(deviceId, hostLabel, entry, remoteDigest, nowIso)
        const transition = applyReconcileDigestTransition(deviceId, hostLabel, entry, remoteDigest, nowIso)
        if (transition.dirty) dirty = true
        if (transition.event !== undefined) this.emitEntryControlEvent(entry, transition.event)
      }

      const linked = await this.discoverLinkedOwnerTasks({
        deviceId,
        hostname: hostLabel,
        nowIso,
        ownerActiveDigests,
        boardById: activeById,
      })
      if (linked.dirty) dirty = true
      allDecisions.push(...linked.extraDecisions)

      const activeDecisionKeysByChat = buildActiveDecisionKeysByChat(allDecisions)
      for (const entry of peerEntries) {
        const current = this.tracked.get(trackKey(deviceId, entry.chatId))
        if (current !== undefined && pruneReportedDecisions(current, activeDecisionKeysByChat.get(current.chatId))) {
          dirty = true
        }
      }

      const seenDec = new Set<string>()
      for (const dec of allDecisions) {
        const entry = this.tracked.get(trackKey(deviceId, dec.chatId))
        if (entry === undefined) continue
        const decKey = `${dec.chatId}\u0000${dec.kind}\u0000${dec.requestId}`
        if (seenDec.has(decKey)) continue
        seenDec.add(decKey)
        if (!markDecisionReported(entry, decisionKey(dec.kind, dec.requestId))) continue
        dirty = true
        this.emitEntryControlEvent(entry, buildReconcileDecisionControlEvent(deviceId, hostLabel, dec, nowIso))
      }

      if (dirty) { this.saveToDisk(); this.syncKeepAlive() }
      if (peerEntries.some(e => e.relation === 'owner') || linked.discoveredTasks.length > 0) {
        this.deps.onBoardInvalidated?.()
      }
    } catch (error) {
      this.logger.debug(`reconcile remote tasks for ${deviceId} failed: ${String(error)}`)
    }
  }

  private maybeEmitRemoteStall(deviceId: string, hostname: string, entry: TrackedRemoteTask, task: HostAgentTaskDigest, nowIso: string): void {
    if (entry.relation !== 'owner') return
    const key = trackKey(deviceId, entry.chatId)
    if (task.stallLevel !== 'critical' || task.turnState !== 'running' || task.blockedKind !== undefined) { this.lastStalledSig.delete(key); return }
    const sig = task.stalledSince ?? task.runningSince ?? task.updatedAt
    if (this.lastStalledSig.get(key) === sig) return
    this.lastStalledSig.set(key, sig)
    this.deps.onControlEvent(buildRemoteStalledControlEvent({ deviceId, hostname, projectPath: entry.projectPath, task, nowIso }))
  }

  private notifyRemoteArchived(entry: TrackedRemoteTask): void {
    if (entry.relation !== 'owner') return
    const abnormal = entry.lastTurnState === 'interrupted' || entry.lastError !== undefined
    const reason = entry.lastError ?? (entry.lastTurnState === 'interrupted' ? '任务被中断' : undefined)
    this.deps.onRemoteArchived?.(entry, { abnormal, ...(reason !== undefined ? { reason } : {}) })
  }

  private emitMissedArchivedCompletionIfNeeded(
    entry: TrackedRemoteTask,
    hostLabel: string,
    at: string,
  ): void {
    const event = buildMissedArchivedControlEvent(entry, hostLabel, at)
    if (event !== undefined) this.deps.onControlEvent(event)
  }

  private pushOfflineFallback(
    deviceId: string,
    fallbackHost: string,
    items: readonly TrackedRemoteTask[],
    activeTasks: HostAgentTaskDigest[],
  ): void {
    const defaultEngine = this.deps.getDefaultEngine?.() ?? DEFAULT_ENGINE
    for (const item of items) {
      activeTasks.push(buildOfflineFallbackDigest(deviceId, fallbackHost, item, defaultEngine))
    }
  }

  /** 为 Device Host 状态板拉取所有由当前 Bot 主控（relation='owner'）的远端任务摘要与待决策；严禁混入 watched 旁观条目。 */
  async collectBoardOverlay(): Promise<{
    activeTasks: HostAgentTaskDigest[]
    pendingDecisions: HostAgentPendingDecision[]
  }> {
    this.ensureAttached()
    const byDevice = new Map<string, TrackedRemoteTask[]>()
    for (const item of this.tracked.values()) {
      if (item.relation !== 'owner') continue
      const list = byDevice.get(item.deviceId) ?? []
      list.push(item)
      byDevice.set(item.deviceId, list)
    }
    if (byDevice.size === 0) return { activeTasks: [], pendingDecisions: [] }

    const activeTasks: HostAgentTaskDigest[] = []
    const pendingDecisions: HostAgentPendingDecision[] = []
    const pool = this.deps.getPeerPool()
    const nowMs = this.now().getTime()
    let dirty = false

    await Promise.all(
      [...byDevice.entries()].map(async ([deviceId, items]) => {
        const fallbackHost = this.deps.cluster.resolveHostname(deviceId)
        const failedAt = this.overlayFailedAt.get(deviceId)
        const inCooldown = failedAt !== undefined && nowMs - failedAt < this.overlayFailureCooldownMs
        if (pool === null || !pool.isOnline(deviceId) || inCooldown) {
          this.pushOfflineFallback(deviceId, fallbackHost, items, activeTasks)
          return
        }
        try {
          const res = await this.deps.cluster.getRemoteBoard(deviceId, {
            chatIds: items.map(i => i.chatId),
            timeoutMs: this.overlayRpcTimeoutMs,
            connectIfOffline: false,
          })
          this.overlayFailedAt.delete(deviceId)
          const hostname = res.hostname || fallbackHost
          const nowIso = this.now().toISOString()
          const activeIds = new Set<string>()
          const boardById = new Map(res.board.activeTasks.map(t => [t.chatId, t]))
          const ownerActiveDigests: HostAgentTaskDigest[] = []
          const deviceDecisions: HostAgentPendingDecision[] = [...res.board.pendingDecisions]

          for (const task of res.board.activeTasks) {
            const entry = this.tracked.get(trackKey(deviceId, task.chatId))
            if (entry === undefined || entry.relation !== 'owner') continue
            activeIds.add(task.chatId)
            ownerActiveDigests.push(task)
            if (syncTrackedEntryFromDigest(entry, task, hostname)) dirty = true
            this.maybeEmitRemoteStall(deviceId, hostname, entry, task, nowIso)
            if (
              entry.lastTurnState === 'running' &&
              (task.turnState === 'idle' || task.turnState === 'interrupted') &&
              task.blockedKind === undefined
            ) {
              entry.lastTurnState = task.turnState
              dirty = true
              this.deps.onControlEvent({
                scope: { kind: 'device' }, projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title,
                deviceId, deviceHostname: hostname, source: 'task.completed',
                summary: `[${hostname}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${task.turnState}（状态板对账发现）`,
                dedupeKey: `rem-board-end:${deviceId}:${entry.chatId}:${task.updatedAt}`,
                at: nowIso,
              })
            } else if (task.turnState === 'running' && entry.lastTurnState !== 'running') {
              entry.lastTurnState = 'running'
              dirty = true
            }
            activeTasks.push({ ...task, deviceId, deviceHostname: hostname, isRemote: true })
          }

          // 自动双向发现已追踪 owner 任务在远端新孵化/绑定的 Mission 或来源 Plan，同批纳入追踪与板面
          const linked = await this.discoverLinkedOwnerTasks({
            deviceId,
            hostname,
            nowIso,
            ownerActiveDigests,
            boardById,
            timeoutMs: this.overlayRpcTimeoutMs,
            connectIfOffline: false,
          })
          if (linked.dirty) dirty = true
          for (const linkedTask of linked.discoveredTasks) {
            if (activeIds.has(linkedTask.chatId)) continue
            activeIds.add(linkedTask.chatId)
            activeTasks.push({
              ...linkedTask,
              deviceId,
              deviceHostname: hostname,
              isRemote: true,
            })
          }
          deviceDecisions.push(...linked.extraDecisions)

          const activeDecisionKeysByChat = buildActiveDecisionKeysByChat(deviceDecisions)
          for (const chatId of activeIds) {
            const entry = this.tracked.get(trackKey(deviceId, chatId))
            if (entry !== undefined && pruneReportedDecisions(entry, activeDecisionKeysByChat.get(chatId))) {
              dirty = true
            }
          }

          const seenDecisionKey = new Set<string>()
          for (const dec of deviceDecisions) {
            const entry = this.tracked.get(trackKey(deviceId, dec.chatId))
            if (entry === undefined || entry.relation !== 'owner') continue
            const decKey = `${dec.chatId}\u0000${dec.kind}\u0000${dec.requestId}`
            if (seenDecisionKey.has(decKey)) continue
            seenDecisionKey.add(decKey)
            pendingDecisions.push({
              ...dec,
              deviceId,
              deviceHostname: hostname,
              isRemote: true,
            })
          }
          for (const item of items) {
            if (!activeIds.has(item.chatId)) {
              this.tracked.delete(trackKey(deviceId, item.chatId))
              dirty = true
              this.emitMissedArchivedCompletionIfNeeded(item, hostname, nowIso)
              this.notifyRemoteArchived(item)
            }
          }
        } catch {
          this.overlayFailedAt.set(deviceId, this.now().getTime())
          // 远端离线或超时时保留缓存条目以便前端置灰显示，不误删追踪记录
          this.pushOfflineFallback(deviceId, fallbackHost, items, activeTasks)
        }
      }),
    )

    if (dirty) {
      this.saveToDisk()
      this.syncKeepAlive()
    }
    return { activeTasks, pendingDecisions }
  }

  stop(): void { this.stopped = true; this.detachFromPool() }
}
