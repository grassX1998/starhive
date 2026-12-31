import {
  normalizeCrossPlatformPath,
  type BrokerReqBody, type BrokerReqOp, type BrokerResBody,
  type ChatAttachment,
  type DeviceSummary, type EngineName, type HostAgentConfirmationRecommendedAction,
  type HostAgentDeviceOverview,
  type HostAgentRemoteBoardResponse,
  type HostAgentRemoteProjectRegisterResponse, type HostAgentRemoteTaskApplyCopyResponse,
  type HostAgentRemoteTaskConfirmationResponse, type HostAgentRemoteTaskCreateResponse,
  type HostAgentRemoteTaskDiffResponse, type HostAgentRemoteTaskMergeLocalResponse,
  type HostAgentRemoteTaskOkResponse, type HostAgentRemoteTaskPromoteResponse,
  type HostAgentRemoteTaskReopenResponse, type HostAgentRemoteTaskResumeDeliveryResponse,
  type HostAgentRemoteTaskRollbackResponse, type HostAgentStateBoard,
  type TaskConfirmationCategory, type TaskDeliveryOverride, type TaskIntent,
  type TaskLocalMergeStrategy, type TaskPromoteTargetMode, type TaskPromoteUncommittedStrategy,
  type TaskRecyclePolicy, type TaskReopenRecyclePolicy,
} from '@starhive/protocol'

import { silentLogger, type Logger } from '../log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { normalizeTaskDetailTextOptions, type TaskDetailTextOptions } from '../shared/textSlice.js'
import { assertTargetDeviceEngineReady } from './engineGuard.js'
import {
  extractEngines, isTrustedRole, projectNameOf, remoteProjectKey, withRpcTimeout,
  type CachedPeerOverview, type ClusterProjectItem, type HostRemoteClusterDeps, type HostRemotePeerPool,
} from './remoteClusterTypes.js'
import { normalizeProjectPath } from './store.js'
import { forwardAttachmentsToRemoteDevice } from './taskAttachments.js'
import type { PeerEffectiveRole } from './types.js'

export type { ClusterProjectItem, HostRemoteClusterDeps, HostRemotePeerPool }

const OVERVIEW_CACHE_TTL_MS = 30_000
const OVERVIEW_RPC_TIMEOUT_MS = 2_500
const OVERVIEW_FAILURE_COOLDOWN_MS = 30_000
const CONNECT_TIMEOUT_MS = 3_500
const READ_RPC_TIMEOUT_MS = 10_000
const WRITE_RPC_TIMEOUT_MS = 30_000
const CREATE_RPC_TIMEOUT_MS = 180_000
const ARCHIVE_RPC_TIMEOUT_MS = 65_000
const MAX_CLUSTER_PROJECTS_TOTAL = 100

/**
 * 跨设备感知、轻量概览缓存与统一 mTLS 1 跳路由器：
 * - 聚合本机与 `MtlsPeerPool` 在线节点元数据及 NS1 有效角色；
 * - 读操作对 `root` / `trusted` / `untrusted` 开放；
 * - 写操作在发起端预检本机角色（纵深防御第 2 层），最终由目标节点入站 PeerServer 硬拦截。
 */
export class HostRemoteCluster {
  private readonly overviewCache = new Map<string, CachedPeerOverview>()
  private readonly overviewFailedAt = new Map<string, number>()
  private readonly overviewInflight = new Map<string, Promise<CachedPeerOverview | null>>()
  private readonly overviewRpcTimeoutMs: number
  private readonly overviewFailureCooldownMs: number
  private readonly now: () => Date
  private readonly logger: Logger

  constructor(private readonly deps: HostRemoteClusterDeps) {
    this.overviewRpcTimeoutMs = deps.overviewRpcTimeoutMs ?? OVERVIEW_RPC_TIMEOUT_MS
    this.overviewFailureCooldownMs = deps.overviewFailureCooldownMs ?? OVERVIEW_FAILURE_COOLDOWN_MS
    this.now = deps.now ?? (() => new Date())
    this.logger = deps.logger ?? silentLogger
  }

  get selfDeviceId(): string { return this.deps.selfDeviceId }
  get selfHostname(): string { return this.deps.getSelfHostname() }
  get selfRole(): PeerEffectiveRole { return this.deps.getSelfRole?.() ?? 'root' }
  getPeerRole(deviceId: string): PeerEffectiveRole { return this.deps.getPeerRole?.(deviceId) ?? 'unknown' }
  canDispatchRemoteWrite(): boolean { return isTrustedRole(this.selfRole) }
  private canProbePeerOverview(): boolean { return isTrustedRole(this.selfRole) }

  invalidatePeerCache(deviceId: string): void {
    this.overviewCache.delete(deviceId)
    this.overviewFailedAt.delete(deviceId)
  }

  getCachedDeviceProjects(deviceId: string): string[] { return (this.overviewCache.get(deviceId)?.projects ?? []).map(p => p.projectPath) }

  resolveHostname(deviceId: string): string {
    if (deviceId === this.deps.selfDeviceId) return this.deps.getSelfHostname()
    return this.deps.getPeerPool()?.getSummary(deviceId)?.hostname ?? deviceId
  }

  private assertSelfCanWriteRemote(): void {
    if (!this.canDispatchRemoteWrite()) {
      throw new Error(
        `权限拒绝：当前节点角色为 "${this.selfRole}"，仅允许跨设备只读查询；如需跨设备派发或操控任务，请在 root / trusted 管理节点发起（FORBIDDEN_UNTRUSTED_PEER）`,
      )
    }
  }

  private async requirePeer(
    deviceId: string,
    options: { requireRemoteHost: boolean; connectIfOffline?: boolean },
  ): Promise<HostRemotePeerPool> {
    const pool = this.deps.getPeerPool()
    if (pool === null) {
      throw new BrokerRequestError('BROKER_DISCONNECTED', `跨设备连接池未就绪，无法访问目标设备 ${deviceId}`)
    }
    const summary = pool.getSummary(deviceId)
    if (summary === undefined) {
      throw new Error(`未在集群目录中找到设备 "${deviceId}"（可能未入域或已吊销）`)
    }
    const connected =
      pool.isOnline(deviceId) ||
      (options.connectIfOffline !== false && (await pool.ensureConnected(deviceId, CONNECT_TIMEOUT_MS)))
    if (!connected) {
      throw new BrokerRequestError('BROKER_DISCONNECTED', `目标设备 "${summary.hostname}" (${deviceId}) 当前离线或不可达`)
    }
    if (options.requireRemoteHost && !pool.hasFeature(deviceId, 'hostAgent.remote.v1')) {
      throw new Error(
        `目标设备 "${summary.hostname}" (${deviceId}) 尚未升级支持 hostAgent.remote.v1，请先更新该节点 broker`,
      )
    }
    return pool
  }

  private isOverviewInCooldown(deviceId: string, nowMs: number): boolean {
    const failedAt = this.overviewFailedAt.get(deviceId)
    return failedAt !== undefined && nowMs - failedAt < this.overviewFailureCooldownMs
  }

  private async refreshPeerOverview(
    pool: HostRemotePeerPool,
    summary: DeviceSummary,
    force = false,
  ): Promise<CachedPeerOverview | null> {
    const cached = this.overviewCache.get(summary.deviceId)
    if (!this.canProbePeerOverview()) return cached ?? null
    const nowMs = this.now().getTime()
    if (!force && cached !== undefined && nowMs - cached.fetchedAt < OVERVIEW_CACHE_TTL_MS) {
      return cached
    }
    if (!pool.isOnline(summary.deviceId)) return cached ?? null
    if (force) {
      this.overviewFailedAt.delete(summary.deviceId)
    } else if (this.isOverviewInCooldown(summary.deviceId, nowMs)) {
      return cached ?? null
    }

    const inflight = this.overviewInflight.get(summary.deviceId)
    if (inflight !== undefined) return inflight

    const task = this.fetchPeerOverview(pool, summary, cached)
    this.overviewInflight.set(summary.deviceId, task)
    try {
      return await task
    } finally {
      if (this.overviewInflight.get(summary.deviceId) === task) {
        this.overviewInflight.delete(summary.deviceId)
      }
    }
  }

  private async fetchPeerOverview(
    pool: HostRemotePeerPool,
    summary: DeviceSummary,
    cached: CachedPeerOverview | undefined,
  ): Promise<CachedPeerOverview | null> {
    const timeoutMs = this.overviewRpcTimeoutMs
    try {
      if (pool.hasFeature(summary.deviceId, 'hostAgent.remote.v1')) {
        const res = await withRpcTimeout(
          pool.request(summary.deviceId, 'hostAgent.remote.board', {}, timeoutMs),
          timeoutMs,
          `hostAgent.remote.board(${summary.deviceId})`,
        )
        const byKey = new Map(
          (res.board.projectOverviews ?? []).map(o => {
            const norm = normalizeCrossPlatformPath(o.projectPath)
            return [remoteProjectKey(norm), { path: norm, overview: o }] as const
          }),
        )
        const canonicalByKey = new Map<string, string>()
        for (const rawPath of res.managedProjects) {
          const norm = normalizeCrossPlatformPath(rawPath)
          const key = remoteProjectKey(norm)
          if (!canonicalByKey.has(key)) canonicalByKey.set(key, norm)
        }
        for (const [key, entry] of byKey) if (!canonicalByKey.has(key)) canonicalByKey.set(key, entry.path)
        const host = res.hostname || summary.hostname
        const projects: ClusterProjectItem[] = [...canonicalByKey.entries()]
          .sort((a, b) => a[1].localeCompare(b[1]))
          .map(([key, p]) => {
            const ov = byKey.get(key)?.overview
            return {
              deviceId: summary.deviceId, hostname: host, online: true, projectPath: p, projectName: projectNameOf(p),
              activeTasks: ov?.activeTasks ?? 0, blockedDecisions: ov?.blockedDecisions ?? 0,
            }
          })
        const next: CachedPeerOverview = {
          fetchedAt: this.now().getTime(), managedProjectsCount: projects.length,
          activeTasksCount: res.board.activeTasks.length, blockedDecisionsCount: res.board.pendingDecisions.length, projects,
        }
        this.overviewFailedAt.delete(summary.deviceId)
        this.overviewCache.set(summary.deviceId, next)
        return next
      }

      if (pool.hasFeature(summary.deviceId, 'mesh.v1')) {
        const res = await withRpcTimeout(
          pool.request(summary.deviceId, 'projects.list', {}, timeoutMs),
          timeoutMs,
          `projects.list(${summary.deviceId})`,
        )
        const projects: ClusterProjectItem[] = res.projects.map(p => {
          const norm = normalizeCrossPlatformPath(p.path)
          return {
            deviceId: summary.deviceId, hostname: summary.hostname, online: true,
            projectPath: norm, projectName: projectNameOf(norm), activeTasks: 0, blockedDecisions: 0,
          }
        })
        const next: CachedPeerOverview = {
          fetchedAt: this.now().getTime(), managedProjectsCount: projects.length, activeTasksCount: 0, blockedDecisionsCount: 0, projects,
        }
        this.overviewFailedAt.delete(summary.deviceId)
        this.overviewCache.set(summary.deviceId, next)
        return next
      }
    } catch (error) {
      this.overviewFailedAt.set(summary.deviceId, this.now().getTime())
      this.logger.debug(`hostAgent remote overview skipped for ${summary.deviceId}: ${String(error)}`)
    }
    return cached ?? null
  }

  private triggerBackgroundOverviewRefresh(
    pool: HostRemotePeerPool,
    summary: DeviceSummary,
    prev: CachedPeerOverview | null,
  ): void {
    void this.refreshPeerOverview(pool, summary)
      .then(next => {
        if (next === null) return
        const changed =
          prev === null ||
          prev.managedProjectsCount !== next.managedProjectsCount ||
          prev.activeTasksCount !== next.activeTasksCount ||
          prev.blockedDecisionsCount !== next.blockedDecisionsCount
        if (changed) {
          this.deps.onOverviewUpdated?.(summary.deviceId)
        }
      })
      .catch(() => undefined)
  }

  async listDevices(
    includeOffline = true,
    opts?: { backgroundRefresh?: boolean; localBoard?: HostAgentStateBoard },
  ): Promise<HostAgentDeviceOverview[]> {
    const localBoard = opts?.localBoard ?? (await this.deps.getLocalDeviceBoard())
    const selfSummary = this.deps.getSelfSummary?.()
    const selfRole = this.selfRole
    const selfEngines = extractEngines(selfSummary)
    const selfItem: HostAgentDeviceOverview = {
      deviceId: this.deps.selfDeviceId,
      hostname: this.deps.getSelfHostname(),
      isSelf: true,
      online: true,
      role: selfRole === 'revoked' ? 'unknown' : selfRole,
      ...(selfSummary?.os !== undefined ? { os: selfSummary.os } : {}),
      ...(selfSummary?.arch !== undefined ? { arch: selfSummary.arch } : {}),
      ...(selfEngines !== undefined ? { engines: selfEngines } : {}),
      ...(selfSummary?.tailnet !== undefined ? { tailnet: selfSummary.tailnet } : {}),
      ...(selfSummary?.metrics !== undefined ? { metrics: selfSummary.metrics } : {}),
      supportsRemoteHost: true,
      canDispatch: true,
      ...(selfSummary?.terminalReady !== undefined ? { terminalReady: selfSummary.terminalReady } : {}),
      managedProjectsCount: this.deps.listLocalManagedProjects().length,
      activeTasksCount: localBoard.activeTasks.filter(t => t.isRemote !== true).length,
      blockedDecisionsCount: localBoard.pendingDecisions.filter(d => d.isRemote !== true).length,
    }

    const pool = this.deps.getPeerPool()
    if (pool === null) return [selfItem]

    const summaries = pool.listSummaries()
    const selfCanWrite = this.canDispatchRemoteWrite()
    const canProbeOverview = this.canProbePeerOverview()
    const backgroundRefresh = opts?.backgroundRefresh === true
    const nowMs = this.now().getTime()
    const peers = await Promise.all(
      summaries.map(async summary => {
        const online = pool.isOnline(summary.deviceId)
        if (!online && !includeOffline) return null
        let ov: CachedPeerOverview | null = null
        if (online) {
          if (!canProbeOverview) {
            ov = this.overviewCache.get(summary.deviceId) ?? null
          } else if (backgroundRefresh) {
            ov = this.overviewCache.get(summary.deviceId) ?? null
            const stale = ov === null || nowMs - ov.fetchedAt >= OVERVIEW_CACHE_TTL_MS
            const canProbe = pool.hasFeature(summary.deviceId, 'hostAgent.remote.v1') || pool.hasFeature(summary.deviceId, 'mesh.v1')
            if (stale && canProbe && !this.isOverviewInCooldown(summary.deviceId, nowMs) && !this.overviewInflight.has(summary.deviceId)) {
              this.triggerBackgroundOverviewRefresh(pool, summary, ov)
            }
          } else {
            ov = await this.refreshPeerOverview(pool, summary)
          }
        }
        const rawRole = this.deps.getPeerRole?.(summary.deviceId) ?? 'unknown'
        const supportsRemoteHost = online && pool.hasFeature(summary.deviceId, 'hostAgent.remote.v1')
        const peerEngines = extractEngines(summary)
        const item: HostAgentDeviceOverview = {
          deviceId: summary.deviceId,
          hostname: summary.hostname,
          isSelf: false,
          online,
          role: rawRole === 'revoked' ? 'unknown' : rawRole,
          ...(summary.os !== undefined ? { os: summary.os } : {}),
          ...(summary.arch !== undefined ? { arch: summary.arch } : {}),
          ...(peerEngines !== undefined ? { engines: peerEngines } : {}),
          ...(summary.tailnet !== undefined ? { tailnet: summary.tailnet } : {}),
          ...(summary.metrics !== undefined ? { metrics: summary.metrics } : {}),
          supportsRemoteHost,
          canDispatch: online && supportsRemoteHost && selfCanWrite,
          ...(summary.terminalReady !== undefined ? { terminalReady: summary.terminalReady } : {}),
          managedProjectsCount: ov?.managedProjectsCount ?? 0,
          activeTasksCount: ov?.activeTasksCount ?? 0,
          blockedDecisionsCount: ov?.blockedDecisionsCount ?? 0,
        }
        return item
      }),
    )

    const validPeers = peers
      .filter((item): item is HostAgentDeviceOverview => item !== null)
      .sort((a, b) => Number(b.online) - Number(a.online) || a.hostname.localeCompare(b.hostname))
    return [selfItem, ...validPeers].slice(0, 64)
  }

  async listProjects(deviceId?: string): Promise<ClusterProjectItem[]> {
    const buildLocalProjects = async (): Promise<ClusterProjectItem[]> => {
      const board = await this.deps.getLocalDeviceBoard()
      const byPath = new Map(
        (board.projectOverviews ?? []).map(o => [normalizeProjectPath(o.projectPath), o]),
      )
      const allPaths = new Set([
        ...this.deps.listLocalManagedProjects().map(normalizeProjectPath),
        ...byPath.keys(),
      ])
      return [...allPaths]
        .sort((a, b) => a.localeCompare(b))
        .map(p => {
          const ov = byPath.get(p)
          return {
            deviceId: this.deps.selfDeviceId,
            hostname: this.deps.getSelfHostname(),
            online: true,
            projectPath: p,
            projectName: projectNameOf(p),
            activeTasks: ov?.activeTasks ?? 0,
            blockedDecisions: ov?.blockedDecisions ?? 0,
          }
        })
    }

    if (deviceId === undefined || deviceId === this.deps.selfDeviceId) {
      return buildLocalProjects()
    }

    const pool = this.deps.getPeerPool()
    if (deviceId === '*') {
      const local = await buildLocalProjects()
      if (pool === null) return local
      const peerLists = await Promise.all(
        pool.listSummaries().map(async summary => {
          const online =
            pool.isOnline(summary.deviceId) ||
            (await pool.ensureConnected(summary.deviceId, CONNECT_TIMEOUT_MS).catch(() => false))
          if (!online) return [] as ClusterProjectItem[]
          const ov = await this.refreshPeerOverview(pool, summary, true)
          return (ov?.projects ?? []).slice(0, 30)
        }),
      )
      return [...local, ...peerLists.flat()].slice(0, MAX_CLUSTER_PROJECTS_TOTAL)
    }

    const activePool = await this.requirePeer(deviceId, { requireRemoteHost: false })
    const summary = activePool.getSummary(deviceId)!
    const ov = await this.refreshPeerOverview(activePool, summary, true)
    return ov?.projects ?? []
  }

  async getRemoteBoard(
    deviceId: string,
    opts?: { projectPath?: string; chatIds?: string[]; callerBotId?: string; timeoutMs?: number; connectIfOffline?: boolean },
  ): Promise<HostAgentRemoteBoardResponse> {
    const pool = await this.requirePeer(deviceId, { requireRemoteHost: true, ...(opts?.connectIfOffline !== undefined ? { connectIfOffline: opts.connectIfOffline } : {}) })
    const timeoutMs = opts?.timeoutMs ?? READ_RPC_TIMEOUT_MS
    const callerBotId = (opts?.callerBotId ?? this.deps.getCallerBotId?.())?.trim()
    const body = {
      ...(opts?.projectPath !== undefined ? { projectPath: normalizeCrossPlatformPath(opts.projectPath) } : {}),
      ...(opts?.chatIds !== undefined ? { chatIds: opts.chatIds } : {}),
      ...(callerBotId ? { callerBotId } : {}),
    }
    return withRpcTimeout(pool.request(deviceId, 'hostAgent.remote.board', body, timeoutMs), timeoutMs, `hostAgent.remote.board(${deviceId})`)
  }

  async getRemoteTaskDetail(
    deviceId: string,
    chatId: string,
    options?: TaskDetailTextOptions & { callerBotId?: string },
  ): Promise<Record<string, unknown>> {
    const pool = await this.requirePeer(deviceId, { requireRemoteHost: true })
    const sliceOpts = normalizeTaskDetailTextOptions(options)
    const callerBotId = (options?.callerBotId ?? this.deps.getCallerBotId?.())?.trim()
    const res = await pool.request(deviceId, 'hostAgent.remote.taskDetail', { chatId, ...sliceOpts, ...(callerBotId ? { callerBotId } : {}) }, READ_RPC_TIMEOUT_MS)
    return { ...res.detail, deviceId, deviceHostname: this.resolveHostname(deviceId), isRemote: true }
  }

  private resolveCallerBotId(explicit?: string): string | undefined {
    const id = (explicit ?? this.deps.getCallerBotId?.())?.trim()
    return id && id.length > 0 ? id : undefined
  }

  private async invokeRemoteWrite<Op extends BrokerReqOp>(
    deviceId: string,
    op: Op,
    body: BrokerReqBody<Op>,
    timeoutMs: number,
    invalidate = true,
  ): Promise<BrokerResBody<Op>> {
    this.assertSelfCanWriteRemote()
    const pool = await this.requirePeer(deviceId, { requireRemoteHost: true })
    if (invalidate) this.invalidatePeerCache(deviceId)
    return pool.request(deviceId, op, body, timeoutMs)
  }

  async forwardAttachmentsToRemote(
    deviceId: string,
    attachments: readonly ChatAttachment[],
    options?: { home?: string },
  ): Promise<ChatAttachment[]> {
    if (attachments.length === 0) return []
    this.assertSelfCanWriteRemote()
    const pool = await this.requirePeer(deviceId, { requireRemoteHost: true })
    return forwardAttachmentsToRemoteDevice(pool, deviceId, attachments, options)
  }

  async createRemoteTask(
    deviceId: string,
    input: {
      projectPath: string; title: string; prompt: string; engine?: EngineName; model?: string
      branch?: string; baseRef?: string; workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy' | 'none'
      allowSharedInplace?: boolean; deliveryOverride?: TaskDeliveryOverride; taskIntent?: TaskIntent
      recyclePolicy?: TaskRecyclePolicy; idempotencyKey?: string; blueprintRef?: import('@starhive/protocol').TaskBlueprintRef; callerHostId?: string
      callerBotId?: string; callerBotName?: string; attachments?: ChatAttachment[]
    },
  ): Promise<HostAgentRemoteTaskCreateResponse> {
    if (input.engine !== undefined) {
      const peerSummary = this.deps.getPeerPool()?.listSummaries().find(s => s.deviceId === deviceId)
      assertTargetDeviceEngineReady(peerSummary, input.engine, this.resolveHostname(deviceId))
    }
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskCreate', {
      ...input, projectPath: normalizeCrossPlatformPath(input.projectPath), callerHostname: this.deps.getSelfHostname(),
    }, CREATE_RPC_TIMEOUT_MS)
  }

  async createRemoteDeviceTask(
    deviceId: string,
    input: {
      title: string; prompt: string; engine?: EngineName; model?: string; branch?: string; baseRef?: string
      workspaceMode?: 'auto' | 'worktree' | 'inplace' | 'copy' | 'none'; allowSharedInplace?: boolean
      taskIntent?: TaskIntent; idempotencyKey?: string; callerHostId?: string; callerBotId?: string; callerBotName?: string
      attachments?: ChatAttachment[]
    },
  ): Promise<HostAgentRemoteTaskCreateResponse> {
    if (input.engine !== undefined) {
      const peerSummary = this.deps.getPeerPool()?.listSummaries().find(s => s.deviceId === deviceId)
      assertTargetDeviceEngineReady(peerSummary, input.engine, this.resolveHostname(deviceId))
    }
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.deviceTaskCreate', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}), callerHostname: this.deps.getSelfHostname(),
    }, CREATE_RPC_TIMEOUT_MS)
  }

  async registerRemoteProject(
    deviceId: string,
    input: {
      projectPath: string; name?: string; createDir?: boolean; initGit?: boolean
      scaffold?: boolean; description?: string; callerBotId?: string
    },
  ): Promise<HostAgentRemoteProjectRegisterResponse> {
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.projectRegister', {
      ...input, projectPath: input.projectPath.trim(), ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, ARCHIVE_RPC_TIMEOUT_MS)
  }

  async mergeRemoteTaskLocal(
    deviceId: string,
    input: { chatId: string; strategy?: TaskLocalMergeStrategy; autoArchive?: boolean; origin?: 'user' | 'event'; callerBotId?: string },
  ): Promise<HostAgentRemoteTaskMergeLocalResponse> {
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskMergeLocal', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, ARCHIVE_RPC_TIMEOUT_MS)
  }

  async applyRemoteTaskCopy(
    deviceId: string,
    input: {
      chatId: string; overwriteConflicts?: boolean; paths?: string[]
      autoArchive?: boolean; autoApply?: boolean; origin?: 'user' | 'event'; callerBotId?: string
    },
  ): Promise<HostAgentRemoteTaskApplyCopyResponse> {
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskApplyCopy', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, ARCHIVE_RPC_TIMEOUT_MS)
  }

  async getRemoteTaskDiff(
    deviceId: string,
    input: { chatId: string; baseRef?: string; maxChars?: number; callerBotId?: string },
  ): Promise<HostAgentRemoteTaskDiffResponse> {
    const pool = await this.requirePeer(deviceId, { requireRemoteHost: true })
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return pool.request(deviceId, 'hostAgent.remote.taskDiff', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, 20_000)
  }

  async rollbackRemoteTaskChanges(
    deviceId: string,
    input: { chatId: string; paths?: string[]; origin?: 'user' | 'event'; callerBotId?: string },
  ): Promise<HostAgentRemoteTaskRollbackResponse> {
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskRollback', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, ARCHIVE_RPC_TIMEOUT_MS)
  }

  async reopenRemoteTask(
    deviceId: string,
    input: { chatId: string; recyclePolicy?: TaskReopenRecyclePolicy; callerBotId?: string },
  ): Promise<HostAgentRemoteTaskReopenResponse> {
    const callerBotId = this.resolveCallerBotId(input.callerBotId)
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskReopen', {
      ...input, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, WRITE_RPC_TIMEOUT_MS)
  }

  async sendToRemoteTask(
    deviceId: string,
    input: {
      chatId: string; text: string; delivery?: 'queue' | 'steer' | 'interrupt'
      taskIntent?: TaskIntent; notifyOn?: 'terminal' | 'every_turn' | 'silent'; origin?: 'user' | 'event'
      attachments?: ChatAttachment[]
    },
  ): Promise<HostAgentRemoteTaskOkResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskSend', input, WRITE_RPC_TIMEOUT_MS, false)
  }

  async promoteRemoteTask(
    deviceId: string,
    input: {
      chatId: string; targetMode?: TaskPromoteTargetMode; baseRef?: string; branch?: string
      fetchRemote?: boolean; deliveryOverride?: TaskDeliveryOverride; notifyOn?: 'terminal' | 'every_turn' | 'silent'; carryUncommitted?: TaskPromoteUncommittedStrategy
      handoffNotes?: string; message?: string; origin?: 'user' | 'event'; callerBotId?: string
    },
  ): Promise<HostAgentRemoteTaskPromoteResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskPromote', input, CREATE_RPC_TIMEOUT_MS)
  }

  async stopRemoteTask(deviceId: string, chatId: string): Promise<HostAgentRemoteTaskOkResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskStop', { chatId }, WRITE_RPC_TIMEOUT_MS, false)
  }

  async archiveRemoteTask(
    deviceId: string, chatId: string, force: boolean, origin: 'user' | 'event', callerBotId?: string,
  ): Promise<HostAgentRemoteTaskOkResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskArchive', {
      chatId, force, origin, ...(callerBotId !== undefined ? { callerBotId } : {}),
    }, ARCHIVE_RPC_TIMEOUT_MS)
  }

  async answerRemoteDecision(
    deviceId: string,
    input: {
      chatId: string; kind: 'question' | 'approval'; requestId: string
      decision?: 'once' | 'session' | 'reject'; answers?: Record<string, string | string[]>; note?: string
    },
  ): Promise<HostAgentRemoteTaskOkResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskAnswer', input, WRITE_RPC_TIMEOUT_MS)
  }

  async setRemoteConfirmationState(
    deviceId: string,
    input: {
      chatId: string
      state: 'awaiting_confirmation' | 'resolved'
      category?: TaskConfirmationCategory
      summary?: string
      recommendedAction?: HostAgentConfirmationRecommendedAction
    },
  ): Promise<HostAgentRemoteTaskConfirmationResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskConfirmation', input, WRITE_RPC_TIMEOUT_MS)
  }

  async resumeRemoteTaskDelivery(
    deviceId: string,
    input: { chatId: string; reason?: string; callerBotId?: string },
  ): Promise<HostAgentRemoteTaskResumeDeliveryResponse> {
    return this.invokeRemoteWrite(deviceId, 'hostAgent.remote.taskResumeDelivery', input, WRITE_RPC_TIMEOUT_MS)
  }
}
