import {
  areProjectPathsEqual,
  type DeviceSummary,
  type HostAgentScope,
  type HostAgentStateBoard,
  type HostAgentTaskRef,
} from '@starhive/protocol'

import type { Logger } from '../log.js'
import { fenceUntrustedContent } from '../shared/untrustedFence.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import type { HostControlEvent, HostEventBatch } from './eventBus.js'
import { HostOwnerGuard } from './ownerGuard.js'
import type { RegisterProjectInput, RegisterProjectResult } from './projectAdmin.js'
import { HostRemoteCluster, type HostRemotePeerPool } from './remoteCluster.js'
import { HostRemoteRpcHandler } from './remoteRpcHandler.js'
import { RemoteTaskTracker, type RemoteArchivedInfo, type TrackedRemoteTask } from './remoteTracker.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, normalizeProjectPath } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import { isTaskOwnedByBot, type BotTaskOwnershipFilter } from './taskBridgeHelpers.js'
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
  /** 校验宿主在 untrusted 设备上的受控 Bot 横向调用是否已获 NS2 签名与领地授权。 */
  isAuthorizedBotCaller?: (input: {
    peerDeviceId: string
    callerBotId: string
    op: string
    projectPath?: string
  }) => boolean
  ownerOfflineGraceMs?: number
  overviewRpcTimeoutMs?: number
  overviewFailureCooldownMs?: number
  overlayRpcTimeoutMs?: number
  overlayFailureCooldownMs?: number
}

export interface HostRemoteCoordinatorDeps {
  brokerRoot: string
  stateDir?: string
  hostname: string
  taskOwnershipFilter?: BotTaskOwnershipFilter
  taskBridge: HostTaskBridge
  confirmations: TaskConfirmationStore
  listManagedProjects: () => string[]
  publishControlEvent: (event: HostControlEvent) => void
  onBoardInvalidated: (scope: HostAgentScope) => void
  onRemoteArchived: (entry: TrackedRemoteTask, info?: RemoteArchivedInfo) => void
  delegateLocalHost: (
    scope: HostAgentScope,
    instruction: string,
    opts: { delegatedFromDeviceId: string; delegationChain: string[] },
  ) => Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }>
  ensureDeviceWorkspace?: () => Promise<string>
  registerProject?: (input: RegisterProjectInput) => Promise<RegisterProjectResult>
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
      ...(deps.taskOwnershipFilter?.botId !== undefined
        ? { getCallerBotId: () => deps.taskOwnershipFilter?.botId }
        : {}),
      listLocalManagedProjects: deps.listManagedProjects,
      getLocalDeviceBoard: () =>
        deps.taskBridge.buildStateBoard({ kind: 'device' }, undefined, { includeAllBots: true }),
      getPeerPool,
      ...(r?.overviewRpcTimeoutMs !== undefined
        ? { overviewRpcTimeoutMs: r.overviewRpcTimeoutMs }
        : {}),
      ...(r?.overviewFailureCooldownMs !== undefined
        ? { overviewFailureCooldownMs: r.overviewFailureCooldownMs }
        : {}),
      onOverviewUpdated: () => deps.onBoardInvalidated({ kind: 'device' }),
      now: deps.now,
      logger: deps.logger,
    })

    this.tracker = new RemoteTaskTracker({
      brokerRoot: deps.brokerRoot,
      ...(deps.stateDir !== undefined ? { stateDir: deps.stateDir } : {}),
      cluster: this.cluster,
      getPeerPool,
      onControlEvent: ev => deps.publishControlEvent(ev),
      onBoardInvalidated: () => deps.onBoardInvalidated({ kind: 'device' }),
      onRemoteArchived: (entry, info) => deps.onRemoteArchived(entry, info),
      ...(r?.overlayRpcTimeoutMs !== undefined ? { overlayRpcTimeoutMs: r.overlayRpcTimeoutMs } : {}),
      ...(r?.overlayFailureCooldownMs !== undefined
        ? { overlayFailureCooldownMs: r.overlayFailureCooldownMs }
        : {}),
      now: deps.now,
      logger: deps.logger,
    })

    this.rpcHandler = new HostRemoteRpcHandler({
      brokerRoot: deps.brokerRoot,
      selfDeviceId: this.selfDeviceId,
      hostname: getSelfHostname(),
      taskBridge: deps.taskBridge,
      confirmations: deps.confirmations,
      ownerGuard: this.ownerGuard,
      listManagedProjects: deps.listManagedProjects,
      delegateLocalHost: deps.delegateLocalHost,
      ...(deps.ensureDeviceWorkspace !== undefined
        ? { ensureDeviceWorkspace: deps.ensureDeviceWorkspace }
        : {}),
      ...(deps.registerProject !== undefined ? { registerProject: deps.registerProject } : {}),
      onBoardMutated: () => {
        deps.taskBridge.invalidateStateBoardCache()
        deps.onBoardInvalidated({ kind: 'device' })
      },
      ...(r?.isAuthorizedBotCaller !== undefined
        ? { isAuthorizedBotCaller: r.isAuthorizedBotCaller }
        : {}),
      now: deps.now,
    })

    this.tracker.ensureAttached()
  }

  /** 返回所有已追踪远端任务的 chatId 集合，防止本地 TaskConfirmationStore 对账误清。 */
  trackedRemoteChatIds(): ReadonlySet<string> {
    return new Set(this.tracker.list().map(item => item.chatId))
  }

  /** 根据追踪表解析远端任务的 HostAgentTaskRef（含 deviceId / deviceHostname）。 */
  resolveTrackedTaskRef(chatId: string, deviceId?: string): HostAgentTaskRef | null {
    const found = this.tracker
      .list()
      .find(item => item.chatId === chatId && (deviceId === undefined || item.deviceId === deviceId))
    if (found === undefined) return null
    return {
      chatId: found.chatId,
      title: found.title,
      projectPath: found.projectPath,
      deviceId: found.deviceId,
      deviceHostname: found.deviceHostname ?? this.cluster.resolveHostname(found.deviceId),
    }
  }

  /** 为单机 Device Host 构建融合集群设备概览与远端追踪任务的状态板（支持可选项目过滤）。 */
  async buildEnrichedBoard(
    scope: HostAgentScope,
    projectFilter?: string,
  ): Promise<HostAgentStateBoard> {
    const localBoard = await this.deps.taskBridge.buildStateBoard(scope, projectFilter)
    if (scope.kind !== 'device') return localBoard

    this.tracker.ensureAttached()
    const [clusterDevices, overlay] = await Promise.all([
      this.cluster.listDevices(true, {
        backgroundRefresh: true,
        ...(projectFilter === undefined ? { localBoard } : {}),
      }),
      this.tracker.collectBoardOverlay(),
    ])
    const normFilter = projectFilter !== undefined ? normalizeProjectPath(projectFilter) : undefined
    const ownershipFilter = this.deps.taskOwnershipFilter
    const ownedRemoteTasks =
      ownershipFilter !== undefined
        ? overlay.activeTasks.filter(
            t => t.orchestrator === undefined || isTaskOwnedByBot(t.orchestrator, ownershipFilter),
          )
        : overlay.activeTasks
    const ownedRemoteTaskIds =
      ownershipFilter !== undefined ? new Set(ownedRemoteTasks.map(t => t.chatId)) : undefined
    const remoteTasks =
      normFilter !== undefined
        ? ownedRemoteTasks.filter(t => areProjectPathsEqual(t.projectPath, normFilter))
        : ownedRemoteTasks
    const ownedRemoteDecisions =
      ownedRemoteTaskIds !== undefined
        ? overlay.pendingDecisions.filter(d => ownedRemoteTaskIds.has(d.chatId))
        : overlay.pendingDecisions
    const remoteDecisions =
      normFilter !== undefined
        ? ownedRemoteDecisions.filter(d => areProjectPathsEqual(d.projectPath, normFilter))
        : ownedRemoteDecisions
    const activeTasks = [...localBoard.activeTasks, ...remoteTasks]
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      .slice(0, 200)
    const pendingDecisions = [...localBoard.pendingDecisions, ...remoteDecisions].slice(0, 100)
    const nowIso = this.deps.now().toISOString()
    const allActiveIds = new Set(activeTasks.map(t => t.chatId))
    const reconciledConfirmations = this.deps.confirmations.reconcile(
      allActiveIds,
      pendingDecisions,
      nowIso,
    )
    const filteredConfirmations =
      normFilter !== undefined
        ? reconciledConfirmations.filter(
            c => areProjectPathsEqual(c.taskRef.projectPath, normFilter),
          )
        : reconciledConfirmations
    return {
      ...localBoard,
      activeTasks,
      pendingDecisions,
      pendingTaskConfirmations: filteredConfirmations.slice(0, 200),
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

/** 供 HostAgentManager 构造跨设备协调器的瘦身辅助工厂。 */
export function createRemoteCoordinatorForManager(input: {
  brokerRoot: string
  stateDir?: string
  hostname: string
  taskOwnershipFilter?: BotTaskOwnershipFilter
  store: HostAgentStore
  taskBridge: HostTaskBridge
  confirmations: TaskConfirmationStore
  listManagedProjects: () => string[]
  publishControlEvent: (event: HostControlEvent) => void
  broadcastDeviceState: () => Promise<void>
  runDelegatedTurn: (scope: HostAgentScope, text: string) => Promise<{ ok: boolean; text: string }>
  ensureDeviceWorkspace?: () => Promise<string>
  registerProject?: (input: RegisterProjectInput) => Promise<RegisterProjectResult>
  remote?: HostRemoteBridgeOptions
  now: () => Date
  logger: Logger
}): HostRemoteCoordinator {
  return new HostRemoteCoordinator({
    brokerRoot: input.brokerRoot,
    ...(input.stateDir !== undefined ? { stateDir: input.stateDir } : {}),
    hostname: input.hostname,
    ...(input.taskOwnershipFilter !== undefined ? { taskOwnershipFilter: input.taskOwnershipFilter } : {}),
    taskBridge: input.taskBridge,
    confirmations: input.confirmations,
    listManagedProjects: input.listManagedProjects,
    publishControlEvent: input.publishControlEvent,
    onBoardInvalidated: () => {
      void input.broadcastDeviceState().catch(() => undefined)
    },
    onRemoteArchived: (entry, info) => {
      const nowIso = input.now().toISOString()
      const hostLabel = entry.deviceHostname ?? entry.deviceId
      const abnormal = info?.abnormal === true
      if (abnormal) {
        input.confirmations.upsertPending(
          {
            taskRef: {
              chatId: entry.chatId,
              title: entry.title,
              projectPath: entry.projectPath,
              deviceId: entry.deviceId,
              deviceHostname: hostLabel,
            },
            category: 'ci_or_error',
            severity: 'high',
            retainAfterArchive: true,
            summary: `远端任务 [${hostLabel}]「${entry.title}」异常终止并已归档${info.reason ? `：${info.reason}` : ''}`,
          },
          nowIso,
        )
      } else {
        input.confirmations.resolve(entry.chatId, nowIso)
      }
      input.store.appendArchiveDigest(DEVICE_HOST_ID, {
        at: nowIso,
        kind: 'task',
        refId: entry.chatId,
        projectPath: entry.projectPath,
        autoArchived: true,
        deviceId: entry.deviceId,
        deviceHostname: hostLabel,
        taskTitle: entry.title,
        line: abnormal
          ? `远端任务 [${hostLabel}]「${entry.title}」(${entry.chatId}) 异常终止并归档${info.reason ? `：${info.reason}` : ''}`
          : `远端任务 [${hostLabel}]「${entry.title}」(${entry.chatId}) 已在目标节点自动安全归档`,
      })
    },
    delegateLocalHost: async (scope, instruction, opts) => {
      const projHint = scope.kind === 'project' ? `【聚焦项目：${scope.projectPath}】\n` : ''
      const fencedInstruction = fenceUntrustedContent(instruction, {
        source: 'bot_delegation',
        label: `remote-host@${opts.delegatedFromDeviceId}`,
      })
      return input.runDelegatedTurn(
        scope,
        `【跨设备远端委托 · 来源节点 ${opts.delegatedFromDeviceId}】\n${projHint}${fencedInstruction}`,
      )
    },
    ...(input.ensureDeviceWorkspace !== undefined
      ? { ensureDeviceWorkspace: input.ensureDeviceWorkspace }
      : {}),
    ...(input.registerProject !== undefined ? { registerProject: input.registerProject } : {}),
    ...(input.remote !== undefined ? { remote: input.remote } : {}),
    now: input.now,
    logger: input.logger,
  })
}
