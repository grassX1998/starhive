import type {
  DeviceSummary,
  HostAgentScope,
  HostAgentStateBoard,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import type { HostControlEvent, HostEventBatch } from './eventBus.js'
import { HostOwnerGuard } from './ownerGuard.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { RemoteTaskTracker, type TrackedRemoteTask } from './remoteTracker.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostAgentRpcCallerContext, PeerEffectiveRole } from './types.js'

export interface HostRemoteBridgeOptions {
  selfDeviceId: string
  getSelfHostname?: () => string
  getSelfSummary?: () => DeviceSummary | undefined
  getSelfRole?: () => PeerEffectiveRole
  getPeerRole?: (deviceId: string) => PeerEffectiveRole
  getPeerPool?: () => HostRemotePeerPool | null
  hasInboundPeer?: (deviceId: string) => boolean
  isPeerRevoked?: (deviceId: string) => boolean
  ownerOfflineGraceMs?: number
}

export interface HostRemoteCoordinatorDeps {
  brokerRoot: string
  hostname: string
  taskBridge: HostTaskBridge
  listManagedProjects: () => string[]
  publishControlEvent: (event: HostControlEvent) => void
  onBoardInvalidated: (scope: HostAgentScope) => void
  onRemoteArchived: (entry: TrackedRemoteTask) => void
  delegateLocalHost: (
    scope: HostAgentScope,
    instruction: string,
    opts: { delegatedFromDeviceId: string; delegationChain: string[] },
  ) => Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }>
  remote?: HostRemoteBridgeOptions
  now: () => Date
  logger: Logger
}

/**
 * 封装 Host Agent 跨设备能力的统一协调器（组合 OwnerGuard + RemoteCluster + RemoteTaskTracker + RemoteRpcHandler），
 * 避免 `HostAgentManager` 膨胀超限。
 */
export class HostRemoteCoordinator {
  readonly selfDeviceId: string
  readonly ownerGuard: HostOwnerGuard
  readonly cluster: HostRemoteCluster
  readonly tracker: RemoteTaskTracker
  readonly rpcHandler: HostRemoteRpcHandler

  constructor(private readonly deps: HostRemoteCoordinatorDeps) {
    const r = deps.remote
    this.selfDeviceId = r?.selfDeviceId ?? 'local-self'
    const getSelfHostname = r?.getSelfHostname ?? (() => deps.hostname)
    const getPeerPool = r?.getPeerPool ?? (() => null)

    this.ownerGuard = new HostOwnerGuard({
      selfDeviceId: this.selfDeviceId,
      hasActivePeer: deviceId =>
        r?.hasInboundPeer?.(deviceId) === true || getPeerPool()?.isOnline(deviceId) === true,
      ...(r?.isPeerRevoked !== undefined ? { isPeerRevoked: r.isPeerRevoked } : {}),
      ...(r?.ownerOfflineGraceMs !== undefined ? { graceMs: r.ownerOfflineGraceMs } : {}),
      now: deps.now,
    })

    this.cluster = new HostRemoteCluster({
      selfDeviceId: this.selfDeviceId,
      getSelfHostname,
      ...(r?.getSelfSummary !== undefined ? { getSelfSummary: r.getSelfSummary } : {}),
      ...(r?.getSelfRole !== undefined ? { getSelfRole: r.getSelfRole } : {}),
      ...(r?.getPeerRole !== undefined ? { getPeerRole: r.getPeerRole } : {}),
      listLocalManagedProjects: deps.listManagedProjects,
      getLocalDeviceBoard: () => deps.taskBridge.buildStateBoard({ kind: 'device' }),
      getPeerPool,
      now: deps.now,
      logger: deps.logger,
    })

    this.tracker = new RemoteTaskTracker({
      brokerRoot: deps.brokerRoot,
      cluster: this.cluster,
      getPeerPool,
      onControlEvent: ev => deps.publishControlEvent(ev),
      onBoardInvalidated: () => deps.onBoardInvalidated({ kind: 'device' }),
      onRemoteArchived: entry => deps.onRemoteArchived(entry),
      now: deps.now,
      logger: deps.logger,
    })

    this.rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: deps.brokerRoot,
      selfDeviceId: this.selfDeviceId,
      hostname: getSelfHostname(),
      taskBridge: deps.taskBridge,
      ownerGuard: this.ownerGuard,
      listManagedProjects: deps.listManagedProjects,
      delegateLocalHost: deps.delegateLocalHost,
      onBoardMutated: projectPath => {
        if (projectPath !== undefined) {
          deps.onBoardInvalidated({ kind: 'project', projectPath })
        }
        deps.onBoardInvalidated({ kind: 'device' })
      },
      now: deps.now,
    })

    this.tracker.ensureAttached()
  }

  /** 为 Device Host 构建融合集群设备概览与远端追踪任务的状态板；Project Host 原样返回本机状态板。 */
  async buildEnrichedBoard(scope: HostAgentScope): Promise<HostAgentStateBoard> {
    const localBoard = await this.deps.taskBridge.buildStateBoard(scope)
    if (scope.kind !== 'device') return localBoard

    this.tracker.ensureAttached()
    const [clusterDevices, overlay] = await Promise.all([
      this.cluster.listDevices(true),
      this.tracker.collectBoardOverlay(),
    ])
    const activeTasks = [...localBoard.activeTasks, ...overlay.activeTasks]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 200)
    const pendingDecisions = [...localBoard.pendingDecisions, ...overlay.pendingDecisions].slice(
      0,
      100,
    )
    return {
      ...localBoard,
      activeTasks,
      pendingDecisions,
      ...(clusterDevices.length > 0 ? { clusterDevices } : {}),
    }
  }

  /**
   * 评估整批事件是否应抑制本地 LLM 自动唤醒（Owner Binding）：
   * 若批内全部事件均归属在线远端 Owner，则仅静默刷新本地状态板；
   * 若存在 Owner 离线超时降级接管事件，则为对应摘要附加接管提示并正常唤醒。
   */
  filterBatchForLocalWakeup(batch: HostEventBatch): {
    wakeEvents: HostControlEvent[]
    suppressedOnly: boolean
  } {
    const wakeEvents: HostControlEvent[] = []
    for (const ev of batch.events) {
      const verdict = this.ownerGuard.shouldSuppressLocalWakeup(ev.orchestrator, ev.source)
      if (verdict.suppress) continue
      if (verdict.failoverTakeover && ev.orchestrator !== undefined) {
        const ownerLabel = ev.orchestrator.hostname ?? ev.orchestrator.deviceId
        wakeEvents.push({
          ...ev,
          summary: `${ev.summary}（原发起总控 [${ownerLabel}] 离线超时，已由本机降级接管提醒）`,
        })
      } else {
        wakeEvents.push(ev)
      }
    }
    return { wakeEvents, suppressedOnly: wakeEvents.length === 0 }
  }

  dispatchRemoteRpc(
    op: string,
    body: Record<string, unknown>,
    caller?: HostAgentRpcCallerContext,
  ): Promise<unknown> {
    return this.rpcHandler.dispatch(op, body, caller)
  }

  stop(): void {
    this.tracker.stop()
  }
}
