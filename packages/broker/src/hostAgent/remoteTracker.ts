import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

import {
  DEFAULT_ENGINE,
  type BrokerEvtBody,
  type EngineName,
  type HostAgentPendingDecision,
  type HostAgentTaskDigest,
  type TaskRemoteStatus,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { atomicWriteJsonSync } from '../shared/atomicFs.js'
import { buildRemoteStalledControlEvent, type HostControlEvent } from './eventBus.js'
import type { HostRemoteCluster, HostRemotePeerPool } from './remoteCluster.js'

const MAX_TRACKED_REMOTE_TASKS = 200
const MAX_REPORTED_DECISION_KEYS = 32
const KEEP_ALIVE_REASON = 'host-remote-tracker'
const OVERLAY_RPC_TIMEOUT_MS = 2_500
const OVERLAY_FAILURE_COOLDOWN_MS = 30_000

export interface TrackedRemoteTask {
  deviceId: string
  deviceHostname?: string
  chatId: string
  projectPath: string
  title: string
  engine?: EngineName
  relation: 'owner' | 'watched'
  createdAt: string
  updatedAt: string
  lastTurnState?: string
  lastError?: string
  lastRemoteSignature?: string
  /** 已上报过 task.decision_needed 的未决决策去重键（`${kind}:${requestId}`），跨重连/热重启防重复唤醒。 */
  reportedDecisionKeys?: string[]
}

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

function trackKey(deviceId: string, chatId: string): string { return `${deviceId}\u0000${chatId}` }

function decisionKey(kind: 'question' | 'approval', requestId: string): string { return `${kind}:${requestId}` }

function normalizeReportedDecisionKeys(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const seen = new Set<string>()
  for (const item of raw) {
    if (typeof item === 'string' && item.length > 0 && item.length <= 256) seen.add(item)
  }
  const list = [...seen]
  return list.length === 0 ? undefined : list.slice(-MAX_REPORTED_DECISION_KEYS)
}

function markDecisionReported(entry: TrackedRemoteTask, key: string): boolean {
  const list = entry.reportedDecisionKeys ?? []
  if (list.includes(key)) return false
  entry.reportedDecisionKeys = [...list, key].slice(-MAX_REPORTED_DECISION_KEYS)
  return true
}

function clearDecisionReported(entry: TrackedRemoteTask, key: string): boolean {
  const list = entry.reportedDecisionKeys
  if (list === undefined || !list.includes(key)) return false
  const next = list.filter(k => k !== key)
  if (next.length === 0) delete entry.reportedDecisionKeys
  else entry.reportedDecisionKeys = next
  return true
}

function pruneReportedDecisions(entry: TrackedRemoteTask, activeKeys: ReadonlySet<string> | undefined): boolean {
  const list = entry.reportedDecisionKeys
  if (list === undefined || list.length === 0) return false
  const next = activeKeys === undefined ? [] : list.filter(k => activeKeys.has(k))
  if (next.length === list.length) return false
  if (next.length === 0) delete entry.reportedDecisionKeys
  else entry.reportedDecisionKeys = next
  return true
}

function buildActiveDecisionKeysByChat(decisions: readonly HostAgentPendingDecision[]): Map<string, Set<string>> {
  const map = new Map<string, Set<string>>()
  for (const dec of decisions) {
    const set = map.get(dec.chatId) ?? new Set<string>()
    set.add(decisionKey(dec.kind, dec.requestId))
    map.set(dec.chatId, set)
  }
  return map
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
      for (const item of raw.slice(0, MAX_TRACKED_REMOTE_TASKS)) {
        if (item === null || typeof item !== 'object') continue
        const rec = item as Partial<TrackedRemoteTask>
        if (typeof rec.deviceId !== 'string' || !rec.deviceId || typeof rec.chatId !== 'string' || !rec.chatId || typeof rec.projectPath !== 'string' || !rec.projectPath) continue
        const reportedDecisionKeys = normalizeReportedDecisionKeys(rec.reportedDecisionKeys)
        const nowIso = this.now().toISOString()
        const entry: TrackedRemoteTask = {
          deviceId: rec.deviceId,
          ...(typeof rec.deviceHostname === 'string' ? { deviceHostname: rec.deviceHostname } : {}),
          chatId: rec.chatId,
          projectPath: rec.projectPath,
          title: typeof rec.title === 'string' && rec.title.length > 0 ? rec.title : rec.chatId,
          ...(rec.engine !== undefined ? { engine: rec.engine } : {}),
          relation: rec.relation === 'watched' ? 'watched' : 'owner',
          createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : nowIso,
          updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : nowIso,
          ...(typeof rec.lastTurnState === 'string' ? { lastTurnState: rec.lastTurnState } : {}),
          ...(typeof rec.lastError === 'string' ? { lastError: rec.lastError } : {}),
          ...(typeof rec.lastRemoteSignature === 'string' ? { lastRemoteSignature: rec.lastRemoteSignature } : {}),
          ...(reportedDecisionKeys !== undefined ? { reportedDecisionKeys } : {}),
        }
        this.tracked.set(trackKey(entry.deviceId, entry.chatId), entry)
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
    relation: 'owner' | 'watched'
  }): void {
    if (input.deviceId === this.deps.cluster.selfDeviceId) return
    const key = trackKey(input.deviceId, input.chatId)
    const existing = this.tracked.get(key)
    const nowIso = this.now().toISOString()
    const hostname = input.deviceHostname ?? this.deps.cluster.resolveHostname(input.deviceId)
    if (existing !== undefined) {
      existing.deviceHostname = hostname
      if (input.title !== undefined && input.title.length > 0) existing.title = input.title
      if (input.engine !== undefined) existing.engine = input.engine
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
        relation: input.relation,
        ...(input.relation === 'owner' ? { lastTurnState: 'running' } : {}),
        createdAt: nowIso,
        updatedAt: nowIso,
      })
    }
    this.saveToDisk()
    this.ensureAttached()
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
    const ev = body.event
    if (ev.type === 'question_res' || ev.type === 'approval_res') {
      const key = decisionKey(ev.type === 'approval_res' ? 'approval' : 'question', ev.requestId)
      if (clearDecisionReported(entry, key)) { entry.updatedAt = this.now().toISOString(); this.saveToDisk() }
      return
    }
    if (ev.type !== 'turn_state' && ev.type !== 'error' && ev.type !== 'question_req' && ev.type !== 'approval_req') return
    if (ev.type === 'turn_state' && ev.state !== 'idle' && ev.state !== 'interrupted') {
      if (entry.lastTurnState !== ev.state) {
        entry.lastTurnState = ev.state
        if (entry.relation === 'owner') this.deps.onBoardInvalidated?.()
      }
      return
    }

    const hostLabel = this.deps.cluster.resolveHostname(deviceId)
    entry.deviceHostname = hostLabel
    entry.updatedAt = this.now().toISOString()
    const at = entry.updatedAt
    const scope = { kind: 'device' as const }
    const metaFields = { projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title, deviceId, deviceHostname: hostLabel }

    if (ev.type === 'question_req') {
      if (!markDecisionReported(entry, decisionKey('question', ev.requestId))) return
      this.saveToDisk()
      const qText = ev.questions[0]?.question ?? '子任务提出了一个问题'
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.decision_needed', requestId: ev.requestId,
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 需要你决策（question:${ev.requestId}）：${qText.slice(0, 220)}`,
        dedupeKey: `rem-q:${deviceId}:${entry.chatId}:${ev.requestId}`, at,
      })
      return
    }
    if (ev.type === 'approval_req') {
      if (!markDecisionReported(entry, decisionKey('approval', ev.requestId))) return
      this.saveToDisk()
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.decision_needed', requestId: ev.requestId,
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 等待审批（approval:${ev.requestId}）：${ev.tool} ${ev.summary ?? ''}`.slice(0, 300),
        dedupeKey: `rem-ap:${deviceId}:${entry.chatId}:${ev.requestId}`, at,
      })
      return
    }
    if (ev.type === 'error') {
      entry.lastError = ev.message.slice(0, 220)
      this.saveToDisk()
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.error',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 发生错误：${ev.message.slice(0, 220)}`,
        dedupeKey: `rem-err:${deviceId}:${entry.chatId}:${body.seq}`, at,
      })
      return
    }
    entry.lastTurnState = ev.state
    if (ev.state === 'idle') delete entry.lastError
    this.saveToDisk()
    this.emitEntryControlEvent(entry, {
      scope, ...metaFields, source: 'task.completed',
      summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${ev.state}（reason=${ev.reason ?? 'done'}）`,
      dedupeKey: `rem-end:${deviceId}:${entry.chatId}:${body.seq}`, at,
    })
  }

  private handleRemoteStatus(deviceId: string, body: { chatId: string; status: TaskRemoteStatus }): void {
    if (this.stopped) return
    const entry = this.tracked.get(trackKey(deviceId, body.chatId))
    if (entry === undefined) return
    const status = body.status
    const prState = status.pr?.state ?? 'none'
    const ciState = status.ci?.state ?? 'none'
    const deliveryPhase = status.delivery?.phase ?? 'none'
    const signature = `${prState}|${ciState}|${deliveryPhase}`
    if (entry.lastRemoteSignature === signature) return
    entry.lastRemoteSignature = signature
    entry.updatedAt = this.now().toISOString()
    this.saveToDisk()
    if (entry.relation === 'owner') this.deps.onBoardInvalidated?.()

    const hostLabel = this.deps.cluster.resolveHostname(deviceId)
    const scope = { kind: 'device' as const }
    const at = entry.updatedAt
    const metaFields = { projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title, deviceId, deviceHostname: hostLabel }
    if (prState === 'merged') {
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.pr_merged',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${status.pr?.number ?? '?'} 已合并，可按规则安全归档回收 Worktree`,
        dedupeKey: `rem-merged:${deviceId}:${entry.chatId}`, at,
      })
    } else if (deliveryPhase === 'paused') {
      const reason = status.delivery?.pausedReason ?? '需要人工介入'
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.delivery_paused',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 自动交付已暂停：${reason}`,
        dedupeKey: `rem-paused:${deviceId}:${entry.chatId}:${reason}`, at,
      })
    } else if (ciState === 'failed') {
      this.emitEntryControlEvent(entry, {
        scope, ...metaFields, source: 'task.ci_failed',
        summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${status.pr?.number ?? '?'} CI 检查失败`,
        dedupeKey: `rem-ci:${deviceId}:${entry.chatId}:${status.headSha ?? status.syncedAt}`, at,
      })
    }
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
      const activeDecisionKeysByChat = buildActiveDecisionKeysByChat(res.board.pendingDecisions)
      const hostLabel = res.hostname || this.deps.cluster.resolveHostname(deviceId)
      const nowIso = this.now().toISOString()
      let dirty = false

      for (const entry of peerEntries) {
        const remoteDigest = activeById.get(entry.chatId)
        if (remoteDigest === undefined) {
          this.tracked.delete(trackKey(deviceId, entry.chatId))
          dirty = true
          this.emitMissedArchivedCompletionIfNeeded(entry, hostLabel, nowIso)
          this.notifyRemoteArchived(entry)
          continue
        }
        entry.title = remoteDigest.title
        if (remoteDigest.projectPath) entry.projectPath = remoteDigest.projectPath
        entry.deviceHostname = hostLabel
        entry.updatedAt = remoteDigest.updatedAt
        if (pruneReportedDecisions(entry, activeDecisionKeysByChat.get(entry.chatId))) dirty = true
        this.maybeEmitRemoteStall(deviceId, hostLabel, entry, remoteDigest, nowIso)
        const sig = `${remoteDigest.prState ?? 'none'}|${remoteDigest.ciState ?? 'none'}|${remoteDigest.deliveryPhase ?? 'none'}`
        if (remoteDigest.prState === 'merged' && entry.lastRemoteSignature !== sig) {
          entry.lastRemoteSignature = sig
          dirty = true
          this.emitEntryControlEvent(entry, {
            scope: { kind: 'device' }, projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title,
            deviceId, deviceHostname: hostLabel, source: 'task.pr_merged',
            summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) PR#${remoteDigest.prNumber ?? '?'} 已合并（重连对账发现）`,
            dedupeKey: `rem-merged:${deviceId}:${entry.chatId}`, at: nowIso,
          })
        } else if (entry.lastTurnState !== remoteDigest.turnState) {
          const prevTurnState = entry.lastTurnState
          entry.lastTurnState = remoteDigest.turnState
          dirty = true
          if (
            prevTurnState === 'running' &&
            (remoteDigest.turnState === 'idle' || remoteDigest.turnState === 'interrupted') &&
            remoteDigest.blockedKind === undefined
          ) {
            this.emitEntryControlEvent(entry, {
              scope: { kind: 'device' }, projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title,
              deviceId, deviceHostname: hostLabel, source: 'task.completed',
              summary: `[${hostLabel}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${remoteDigest.turnState}（重连对账发现）`,
              dedupeKey: `rem-reconcile-end:${deviceId}:${entry.chatId}:${remoteDigest.updatedAt}`, at: nowIso,
            })
          }
        }
      }

      for (const dec of res.board.pendingDecisions) {
        const entry = this.tracked.get(trackKey(deviceId, dec.chatId))
        if (entry === undefined) continue
        if (!markDecisionReported(entry, decisionKey(dec.kind, dec.requestId))) continue
        dirty = true
        this.emitEntryControlEvent(entry, {
          scope: { kind: 'device' }, projectPath: dec.projectPath, chatId: dec.chatId, taskTitle: dec.taskTitle,
          ...(dec.branch !== undefined ? { branch: dec.branch } : {}), deviceId, deviceHostname: hostLabel,
          source: 'task.decision_needed', requestId: dec.requestId,
          summary: `[${hostLabel}|${deviceId}] 任务「${dec.taskTitle}」(${dec.chatId}) 等待决策（${dec.kind}:${dec.requestId}）：${dec.summary.slice(0, 200)}`,
          dedupeKey: `rem-${dec.kind === 'approval' ? 'ap' : 'q'}:${deviceId}:${dec.chatId}:${dec.requestId}`, at: nowIso,
        })
      }

      if (dirty) { this.saveToDisk(); this.syncKeepAlive() }
      if (peerEntries.some(e => e.relation === 'owner')) this.deps.onBoardInvalidated?.()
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

  private emitMissedArchivedCompletionIfNeeded(entry: TrackedRemoteTask, hostLabel: string, at: string): void {
    if (entry.relation !== 'owner' || entry.lastTurnState === 'idle' || entry.lastTurnState === 'interrupted') return
    this.deps.onControlEvent({
      scope: { kind: 'device' }, projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title,
      deviceId: entry.deviceId, deviceHostname: hostLabel, source: 'task.completed',
      summary: `[${hostLabel}|${entry.deviceId}] 任务「${entry.title}」(${entry.chatId}) 已在目标节点结束并归档（对账补发，请查看任务详情并向用户汇报）`,
      dedupeKey: `rem-archived-end:${entry.deviceId}:${entry.chatId}`, at,
    })
  }

  private pushOfflineFallback(deviceId: string, fallbackHost: string, items: readonly TrackedRemoteTask[], activeTasks: HostAgentTaskDigest[]): void {
    for (const item of items) {
      activeTasks.push({
        chatId: item.chatId, title: item.title, engine: item.engine ?? this.deps.getDefaultEngine?.() ?? DEFAULT_ENGINE,
        projectPath: item.projectPath, turnState: 'offline', deviceId,
        deviceHostname: item.deviceHostname ?? fallbackHost, isRemote: true, updatedAt: item.updatedAt,
      })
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
    let removedAny = false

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
          const activeIds = new Set<string>()
          const activeDecisionKeysByChat = buildActiveDecisionKeysByChat(res.board.pendingDecisions)
          for (const task of res.board.activeTasks) {
            const entry = this.tracked.get(trackKey(deviceId, task.chatId))
            if (entry === undefined || entry.relation !== 'owner') continue
            activeIds.add(task.chatId)
            entry.title = task.title
            if (task.projectPath) entry.projectPath = task.projectPath
            entry.deviceHostname = hostname
            entry.engine = task.engine
            entry.updatedAt = task.updatedAt
            if (pruneReportedDecisions(entry, activeDecisionKeysByChat.get(task.chatId))) removedAny = true
            this.maybeEmitRemoteStall(deviceId, hostname, entry, task, this.now().toISOString())
            if (
              entry.lastTurnState === 'running' &&
              (task.turnState === 'idle' || task.turnState === 'interrupted') &&
              task.blockedKind === undefined
            ) {
              entry.lastTurnState = task.turnState
              removedAny = true
              this.deps.onControlEvent({
                scope: { kind: 'device' }, projectPath: entry.projectPath, chatId: entry.chatId, taskTitle: entry.title,
                deviceId, deviceHostname: hostname, source: 'task.completed',
                summary: `[${hostname}|${deviceId}] 任务「${entry.title}」(${entry.chatId}) 已进入 ${task.turnState}（状态板对账发现）`,
                dedupeKey: `rem-board-end:${deviceId}:${entry.chatId}:${task.updatedAt}`, at: this.now().toISOString(),
              })
            } else if (task.turnState === 'running' && entry.lastTurnState !== 'running') {
              entry.lastTurnState = 'running'
              removedAny = true
            }
            activeTasks.push({ ...task, deviceId, deviceHostname: hostname, isRemote: true })
          }
          for (const dec of res.board.pendingDecisions) {
            const entry = this.tracked.get(trackKey(deviceId, dec.chatId))
            if (entry === undefined || entry.relation !== 'owner') continue
            pendingDecisions.push({ ...dec, deviceId, deviceHostname: hostname, isRemote: true })
          }
          for (const item of items) {
            if (!activeIds.has(item.chatId)) {
              this.tracked.delete(trackKey(deviceId, item.chatId))
              removedAny = true
              this.emitMissedArchivedCompletionIfNeeded(item, hostname, this.now().toISOString())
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

    if (removedAny) {
      this.saveToDisk()
      this.syncKeepAlive()
    }
    return { activeTasks, pendingDecisions }
  }

  stop(): void { this.stopped = true; this.detachFromPool() }
}
