import {
  aggregateUsageReport,
  isHiddenSystemWorkspacePath,
  parseUsageQueryParams,
  peerProjectsToProjects,
  protocolError,
  sinceMsForUsageRange,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type PeerLinkMode,
  type Project,
  type UsageAggregationRow,
  type UsageLedgerRecord,
  type UsageQueryResponse,
} from '@starhive/protocol'
import type { PeerRouter } from '@starhive/web-server'

import type { MtlsPeerPool } from './peerPool.js'
import { defaultTimeoutForMeshOp } from './peerRouter.js'

const DEFAULT_TIMEOUT_MS = 10_000

/**
 * 纯客户端 Mesh 路由器（实现 `@starhive/web-server` 的 `PeerRouter`）：
 * - 零本机 `DeviceRuntime` / `tmux` / `node-pty` 依赖，专供 macOS / Windows 桌面客户端使用；
 * - 支持初始未配对态（`pool === null`）并在配对完成后热挂载 `MtlsPeerPool`；
 * - 客户端自身不出现在计算设备列表中，全部设备级请求经 mTLS 1 跳直连目标节点 `:8445`。
 */
export class ClientOnlyPeerRouter implements PeerRouter {
  private pool: MtlsPeerPool | null = null
  private selfDeviceIdValue: string | undefined
  private unsubscribePool?: () => void
  private readonly activeExecs = new Map<string, Set<string>>()
  private readonly cachedProjects = new Map<string, Project[]>()

  get selfDeviceId(): string | undefined {
    return this.selfDeviceIdValue
  }

  attachPool(pool: MtlsPeerPool, selfDeviceId: string): void {
    this.unsubscribePool?.()
    this.unsubscribePool = undefined
    this.pool = pool
    this.selfDeviceIdValue = selfDeviceId
    if (typeof pool.addEventListener === 'function') {
      this.unsubscribePool = pool.addEventListener({
        onPeerDisconnected: deviceId => this.clearPeerExecs(deviceId),
      })
    }
  }

  detachPool(): void {
    this.unsubscribePool?.()
    this.unsubscribePool = undefined
    this.pool = null
    this.activeExecs.clear()
    this.cachedProjects.clear()
  }

  isOnline(deviceId: string): boolean {
    return this.pool?.isOnline(deviceId) ?? false
  }

  hasCap(deviceId: string, cap: DeviceCap): boolean {
    return this.pool?.hasCap(deviceId, cap) ?? false
  }

  hasFeature(deviceId: string, feature: BrokerFeature): boolean {
    return this.pool?.hasFeature(deviceId, feature) ?? false
  }

  hasEnginesV2(deviceId: string): boolean {
    return (
      (this.pool?.hasFeature(deviceId, 'engines.v1') ?? false) &&
      (this.pool?.hasFeature(deviceId, 'engines.v2') ?? false)
    )
  }

  currentGen(deviceId: string): number | undefined {
    return this.pool?.currentGen(deviceId)
  }

  getSummary(deviceId: string): DeviceSummary | undefined {
    return this.pool?.getSummary(deviceId)
  }

  listSummaries(): DeviceSummary[] {
    return this.pool?.listSummaries() ?? []
  }

  getLinkMode(deviceId: string): PeerLinkMode | 'offline' {
    return this.pool?.isOnline(deviceId) ? 'direct' : 'offline'
  }

  async request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<BrokerResBody<T>> {
    if (this.pool === null) {
      throw protocolError('BROKER_DISCONNECTED', 'desktop client is not paired to any workspace')
    }
    return this.pool.request(deviceId, op, body, defaultTimeoutForMeshOp(op, timeoutMs))
  }

  async startExec(
    deviceId: string,
    execId: string,
    body: BrokerReqBody<'exec.start'>,
  ): Promise<void> {
    if (this.pool === null) {
      throw protocolError('BROKER_DISCONNECTED', 'desktop client is not paired to any workspace')
    }
    let set = this.activeExecs.get(deviceId)
    if (set === undefined) {
      set = new Set()
      this.activeExecs.set(deviceId, set)
    }
    set.add(execId)
    try {
      await this.pool.request(deviceId, 'exec.start', body, DEFAULT_TIMEOUT_MS)
    } catch (error) {
      set.delete(execId)
      if (set.size === 0) this.activeExecs.delete(deviceId)
      throw error
    }
  }

  markExecExited(deviceId: string, execId: string): void {
    const set = this.activeExecs.get(deviceId)
    if (set === undefined) return
    set.delete(execId)
    if (set.size === 0) this.activeExecs.delete(deviceId)
  }

  clearPeerExecs(deviceId: string): void {
    this.activeExecs.delete(deviceId)
  }

  hasActiveExec(deviceId: string, execId: string): boolean {
    return this.activeExecs.get(deviceId)?.has(execId) ?? false
  }

  sendTerminalFrame(
    deviceId: string,
    channel: number,
    payload: Uint8Array,
    gen?: number,
  ): boolean {
    if (this.pool === null) return false
    return this.pool.sendTerminalFrame(deviceId, channel, payload, gen)
  }

  updateCachedPeerProjects(
    deviceId: string,
    projects: readonly { path: string; addedAt: string }[],
  ): void {
    this.cachedProjects.set(deviceId, peerProjectsToProjects(deviceId, projects))
  }

  async listProjects(): Promise<Project[]> {
    const out: Project[] = []
    if (this.pool === null) return out
    const summaries = this.pool.listSummaries()
    await Promise.all(
      summaries.map(async summary => {
        if (summary.status !== 'online') {
          const cached = this.cachedProjects.get(summary.deviceId)
          if (cached !== undefined) out.push(...cached)
          return
        }
        try {
          const res = await this.pool!.request(summary.deviceId, 'projects.list', {}, 4_000)
          const mapped = peerProjectsToProjects(summary.deviceId, res.projects).filter(
            p => !isHiddenSystemWorkspacePath(p.path),
          )
          this.cachedProjects.set(summary.deviceId, mapped)
          out.push(...mapped)
        } catch {
          const cached = this.cachedProjects.get(summary.deviceId)
          if (cached !== undefined) out.push(...cached)
        }
      }),
    )
    return out.sort((a, b) => b.addedAt.localeCompare(a.addedAt))
  }

  async addProject(deviceId: string, path: string): Promise<Project> {
    if (isHiddenSystemWorkspacePath(path)) {
      throw protocolError('BAD_REQUEST', '内部隐藏系统工作区不允许注册为常规项目')
    }
    const res = await this.request(deviceId, 'projects.add', { path })
    return { deviceId, path: res.project.path, addedAt: res.project.addedAt }
  }

  async deleteProject(deviceId: string, path: string): Promise<void> {
    await this.request(deviceId, 'projects.remove', { path })
  }

  async queryUsage(params: URLSearchParams): Promise<UsageQueryResponse> {
    const parsed = parseUsageQueryParams(params)
    if (!parsed.ok) throw protocolError('BAD_REQUEST', parsed.message)
    const filter = parsed.filter
    const range = filter.range ?? '30d'
    const nowMs = Date.now()
    const sinceMs = sinceMsForUsageRange(range, nowMs)
    const summaries = this.listSummaries()
    const rows: UsageAggregationRow[] = []

    const toRow = (deviceId: string, item: UsageLedgerRecord): UsageAggregationRow => {
      const parsedTs = Date.parse(item.ts)
      return {
        deviceId,
        chatId: item.chatId,
        seq: item.seq,
        ts: Number.isFinite(parsedTs) ? parsedTs : 0,
        cwd: item.cwd,
        engine: item.engine,
        authMode: item.authMode,
        ...(item.providerId !== undefined ? { providerId: item.providerId } : {}),
        ...(item.model !== undefined ? { model: item.model } : {}),
        inputTokens: item.inputTokens,
        outputTokens: item.outputTokens,
        reasoningTokens: item.reasoningTokens,
        cacheReadTokens: item.cacheReadTokens,
        cacheWriteTokens: item.cacheWriteTokens,
        totalTokens: item.totalTokens,
        ...(item.nativeCostUsd !== undefined ? { nativeCostUsd: item.nativeCostUsd } : {}),
      }
    }

    if (this.pool !== null) {
      const targets = summaries.filter(
        summary => filter.deviceId === undefined || summary.deviceId === filter.deviceId,
      )
      await Promise.all(
        targets.map(async summary => {
          if (summary.status !== 'online' || !this.pool!.hasFeature(summary.deviceId, 'mesh.v1')) {
            return
          }
          try {
            const res = await this.pool!.request(
              summary.deviceId,
              'usage.query',
              sinceMs !== undefined ? { sinceMs } : {},
              5_000,
            )
            for (const rec of res.records) rows.push(toRow(summary.deviceId, rec))
          } catch {
            // 单节点超时或离线不阻断其他在线节点用量聚合。
          }
        }),
      )
    }

    const projects = await this.listProjects().catch(() => [])
    return aggregateUsageReport({
      filter: { ...filter, range },
      rows,
      devices: summaries.map(summary => ({
        id: summary.deviceId,
        hostname: summary.hostname,
        os: summary.os,
      })),
      projects: projects.map(project => ({
        deviceId: project.deviceId,
        path: project.path,
      })),
      providers: [],
      nowMs,
    })
  }
}
