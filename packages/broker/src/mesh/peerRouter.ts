import {
  BROKER_FEATURES,
  decodeTerminalFrame,
  hasEnginesV2,
  peerProjectsToProjects,
  protocolError,
  type BrokerEvtBody,
  type BrokerEvtOp,
  type BrokerFeature,
  type BrokerReqBody,
  type BrokerReqOp,
  type BrokerRequestFrame,
  type BrokerResBody,
  type DeviceCap,
  type DeviceSummary,
  type PeerLinkMode,
  type Project,
  type UpdateAvailable,
} from '@starhive/protocol'
import type { PeerRouter } from '@starhive/web-server'

import type { PeerPoolCallbacks, MtlsPeerPool } from './peerPool.js'
import type { DeviceRuntime, PeerSession } from './peerSession.js'

const DEFAULT_LOCAL_REQUEST_TIMEOUT_MS = 10_000

function defaultTimeoutForMeshOp(op: BrokerReqOp, base = DEFAULT_LOCAL_REQUEST_TIMEOUT_MS): number {
  if (base < 5_000) return base
  switch (op) {
    case 'task.create':
      return Math.max(base, 180_000)
    case 'task.archive':
    case 'git.worktreeRemove':
    case 'git.worktreeCreate':
    case 'git.fetch':
    case 'git.push':
      return Math.max(base, 65_000)
    case 'git.mergeCheck':
    case 'git.status':
    case 'git.diffBranch':
    case 'git.diffBase':
      return Math.max(base, 20_000)
    default:
      return base
  }
}

export interface MeshPeerRouterOptions {
  selfDeviceId: string
  runtime: DeviceRuntime
  getSelfSummary: () => DeviceSummary
  pool: MtlsPeerPool
  callbacks: PeerPoolCallbacks
  getUpdateAvailable?: (deviceId: string, currentVersion: string) => UpdateAvailable | undefined
}

/**
 * 分布式节点统一路由器（实现 `@starhive/web-server` 的 `PeerRouter`）：
 * - `deviceId === selfDeviceId`：直接走进程内 `LocalPeerSession`（0 跳、零网络、零 TLS、零序列化）；
 * - 其他设备：走 `MtlsPeerPool` 经 Tailnet WireGuard 1 跳直连目标设备 `:8445`！
 */
export class MeshPeerRouter implements PeerRouter {
  readonly selfDeviceId: string
  private readonly runtime: DeviceRuntime
  private readonly getSelfSummary: () => DeviceSummary
  private readonly pool: MtlsPeerPool
  private readonly callbacks: PeerPoolCallbacks
  private readonly getUpdateAvailable?: (
    deviceId: string,
    currentVersion: string,
  ) => UpdateAvailable | undefined
  private readonly localSession: PeerSession
  private readonly localGen = 1
  private readonly activeExecs = new Map<string, Set<string>>()
  private readonly cachedProjects = new Map<string, Project[]>()

  constructor(options: MeshPeerRouterOptions) {
    this.selfDeviceId = options.selfDeviceId
    this.runtime = options.runtime
    this.getSelfSummary = options.getSelfSummary
    this.pool = options.pool
    this.callbacks = options.callbacks
    this.getUpdateAvailable = options.getUpdateAvailable

    this.localSession = this.runtime.createSession({
      peerDeviceId: this.selfDeviceId,
      negotiated: BROKER_FEATURES,
      sink: {
        sendEvent: <Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): boolean => {
          this.handleLocalEvent(op, body)
          return true
        },
        sendBinary: (frame: Uint8Array): void => {
          const decoded = decodeTerminalFrame(frame)
          if (!decoded.ok) return
          this.callbacks.onTerminalData(
            this.selfDeviceId,
            decoded.channelId,
            decoded.payload,
            this.localGen,
          )
        },
        bufferedAmount: () => 0,
      },
    })
  }

  isOnline(deviceId: string): boolean {
    if (deviceId === this.selfDeviceId) return true
    return this.pool.isOnline(deviceId)
  }

  hasCap(deviceId: string, cap: DeviceCap): boolean {
    if (deviceId === this.selfDeviceId) {
      return this.getSelfSummary().caps?.includes(cap) ?? false
    }
    return this.pool.hasCap(deviceId, cap)
  }

  hasFeature(deviceId: string, feature: BrokerFeature): boolean {
    if (deviceId === this.selfDeviceId) return this.localSession.hasFeature(feature)
    return this.pool.hasFeature(deviceId, feature)
  }

  hasEnginesV2(deviceId: string): boolean {
    if (deviceId === this.selfDeviceId) return hasEnginesV2(this.localSession.negotiated)
    return this.pool.hasFeature(deviceId, 'engines.v1') && this.pool.hasFeature(deviceId, 'engines.v2')
  }

  currentGen(deviceId: string): number | undefined {
    if (deviceId === this.selfDeviceId) return this.localGen
    return this.pool.currentGen(deviceId)
  }

  getLinkMode(deviceId: string): PeerLinkMode | 'offline' {
    if (deviceId === this.selfDeviceId) return 'local'
    return this.pool.isOnline(deviceId) ? 'direct' : 'offline'
  }

  enrichSummary(summary: DeviceSummary): DeviceSummary {
    const updateAvailable = this.getUpdateAvailable?.(summary.deviceId, summary.version)
    if (updateAvailable === undefined) {
      if (summary.updateAvailable === undefined) return summary
      const { updateAvailable: _ignored, ...rest } = summary
      return rest
    }
    return { ...summary, updateAvailable }
  }

  getSummary(deviceId: string): DeviceSummary | undefined {
    if (deviceId === this.selfDeviceId) {
      return this.enrichSummary({ ...this.getSelfSummary(), status: 'online', linkMode: 'local' })
    }
    const remote = this.pool.getSummary(deviceId)
    return remote === undefined ? undefined : this.enrichSummary(remote)
  }

  listSummaries(): DeviceSummary[] {
    const selfSummary: DeviceSummary = this.enrichSummary({
      ...this.getSelfSummary(),
      status: 'online',
      linkMode: 'local',
    })
    return [selfSummary, ...this.pool.listSummaries().map(summary => this.enrichSummary(summary))]
  }

  async request<T extends BrokerReqOp>(
    deviceId: string,
    op: T,
    body: BrokerReqBody<T>,
    timeoutMs?: number,
  ): Promise<BrokerResBody<T>> {
    const effectiveTimeoutMs = timeoutMs ?? defaultTimeoutForMeshOp(op)
    if (deviceId === this.selfDeviceId) {
      const frame = { t: 'req', id: 'local', op, body } as unknown as BrokerRequestFrame
      let timer: NodeJS.Timeout | undefined
      try {
        return (await Promise.race([
          this.localSession.dispatch(frame),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              reject(protocolError('TIMEOUT', `${op} timed out after ${effectiveTimeoutMs}ms`))
            }, effectiveTimeoutMs)
            timer.unref?.()
          }),
        ])) as BrokerResBody<T>
      } finally {
        if (timer !== undefined) clearTimeout(timer)
      }
    }
    return this.pool.request(deviceId, op, body, effectiveTimeoutMs)
  }

  async startExec(
    deviceId: string,
    execId: string,
    body: BrokerReqBody<'exec.start'>,
  ): Promise<void> {
    if (!this.isOnline(deviceId)) {
      throw protocolError('BROKER_DISCONNECTED', `device ${deviceId} is not online`)
    }
    let set = this.activeExecs.get(deviceId)
    if (set === undefined) {
      set = new Set()
      this.activeExecs.set(deviceId, set)
    }
    set.add(execId)
    try {
      await this.request(deviceId, 'exec.start', body)
    } catch (error) {
      set.delete(execId)
      throw error
    }
  }

  hasActiveExec(deviceId: string, execId: string): boolean {
    return this.activeExecs.get(deviceId)?.has(execId) ?? false
  }

  markExecExited(deviceId: string, execId: string): void {
    this.activeExecs.get(deviceId)?.delete(execId)
  }

  sendTerminalFrame(deviceId: string, channel: number, payload: Uint8Array, gen?: number): boolean {
    if (deviceId === this.selfDeviceId) {
      if (gen !== undefined && gen !== this.localGen) return false
      return this.localSession.writeTerminal(channel, payload)
    }
    return this.pool.sendTerminalFrame(deviceId, channel, payload, gen)
  }

  async listProjects(): Promise<Project[]> {
    const all: Project[] = []
    const localItems = this.runtime.deps.projects?.list() ?? []
    const localProjects = peerProjectsToProjects(this.selfDeviceId, localItems)
    this.cachedProjects.set(this.selfDeviceId, localProjects)
    all.push(...localProjects)

    const remoteSummaries = this.pool.listSummaries()
    await Promise.all(
      remoteSummaries.map(async summary => {
        if (summary.status === 'online' && this.pool.hasFeature(summary.deviceId, 'mesh.v1')) {
          try {
            const res = await this.pool.request(summary.deviceId, 'projects.list', {}, 3_000)
            const projects = peerProjectsToProjects(summary.deviceId, res.projects)
            this.cachedProjects.set(summary.deviceId, projects)
            all.push(...projects)
            return
          } catch {
            // 降级使用本地缓存。
          }
        }
        const cached = this.cachedProjects.get(summary.deviceId)
        if (cached !== undefined) all.push(...cached)
      }),
    )
    return all
  }

  async addProject(deviceId: string, path: string): Promise<Project> {
    if (deviceId === this.selfDeviceId) {
      if (this.runtime.deps.projects === null) {
        throw protocolError('UNSUPPORTED_BY_DEVICE', 'local projects store unavailable')
      }
      const { project } = this.runtime.deps.projects.add(path)
      return { deviceId, path: project.path, addedAt: project.addedAt }
    }
    const res = await this.pool.request(deviceId, 'projects.add', { path })
    return { deviceId, path: res.project.path, addedAt: res.project.addedAt }
  }

  async deleteProject(deviceId: string, path: string): Promise<void> {
    if (deviceId === this.selfDeviceId) {
      this.runtime.deps.projects?.remove(path)
      return
    }
    await this.pool.request(deviceId, 'projects.remove', { path })
  }

  updateCachedPeerProjects(deviceId: string, items: readonly { path: string; addedAt: string }[]): void {
    this.cachedProjects.set(deviceId, peerProjectsToProjects(deviceId, items))
  }

  async close(): Promise<void> {
    await this.localSession.close()
  }

  private handleLocalEvent<Op extends BrokerEvtOp>(op: Op, body: BrokerEvtBody<Op>): void {
    switch (op) {
      case 'exec.output':
        this.callbacks.onExecOutput(this.selfDeviceId, body as BrokerEvtBody<'exec.output'>)
        return
      case 'exec.exit': {
        const exitBody = body as BrokerEvtBody<'exec.exit'>
        this.markExecExited(this.selfDeviceId, exitBody.execId)
        this.callbacks.onExecExit(this.selfDeviceId, exitBody)
        return
      }
      case 'term.closed': {
        const closed = body as BrokerEvtBody<'term.closed'>
        this.callbacks.onTermClosed(this.selfDeviceId, closed.channel, closed.reason, this.localGen)
        return
      }
      case 'fs.changed':
        this.callbacks.onFsChanged(this.selfDeviceId, body as BrokerEvtBody<'fs.changed'>)
        return
      case 'chat.event':
        this.callbacks.onChatEvent(this.selfDeviceId, body as BrokerEvtBody<'chat.event'>)
        return
      case 'task.setupProgress':
        this.callbacks.onTaskSetupProgress(this.selfDeviceId, body as BrokerEvtBody<'task.setupProgress'>)
        return
      case 'task.remoteStatus':
        this.callbacks.onTaskRemoteStatus(this.selfDeviceId, body as BrokerEvtBody<'task.remoteStatus'>)
        return
      case 'engines.status':
        this.callbacks.onEnginesStatus(this.selfDeviceId, body as BrokerEvtBody<'engines.status'>)
        return
      case 'projects.changed':
        this.callbacks.onProjectsChanged(this.selfDeviceId, body as BrokerEvtBody<'projects.changed'>)
        return
      default:
        return
    }
  }
}
