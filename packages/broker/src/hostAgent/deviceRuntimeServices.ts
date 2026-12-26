import {
  isHostAgentRemoteOp,
  type HostAgentScope,
  type MemoryScopeTarget,
  type TaskTriggerCategory,
  type TaskTriggerStatus,
} from '@starhive/protocol'

import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { silentLogger, type Logger } from '../log.js'
import {
  HierarchicalMemoryStore,
  clearMemoryScopeForOps,
  deleteMemoryTopicForOps,
  inspectMemoryScopes,
  migrateLegacyMemoryOnce,
  readMemoryTopicForOps,
} from '../memory/index.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import type { ScmManager } from '../scm/manager.js'
import { BrokerRequestError } from '../shared/errors.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import {
  cancelDeviceWorkspaceWarmup,
  ensureDeviceWorkspace,
  scheduleDeviceWorkspaceWarmup,
  waitForDeviceWorkspaceWarmup,
} from './deviceWorkspace.js'
import { registerManagedProject } from './projectAdmin.js'
import {
  HostRemoteCoordinator,
  type HostRemoteBridgeOptions,
} from './remoteCoordinator.js'
import { SharedStateBoardCache } from './stateBoardCache.js'
import { HostAgentStore } from './store.js'
import { DEVICE_HOST_SCOPE } from './storeHelpers.js'
import { HostTaskBridge } from './taskBridge.js'
import { createHostToolsBackend } from './toolsBackend.js'
import type { TaskTriggerEngine } from './triggerEngine.js'
import { cancelScopedTriggers, countActiveTriggers, listScopedTriggers } from './triggerRpc.js'
import { createTriggerEngineForManager, resolveNodeVersionFromRemote } from './triggerWiring.js'
import type { HostAgentRpcCallerContext } from './types.js'

export interface DeviceRuntimeServicesOptions {
  brokerRoot: string
  homeDir?: string
  extraAllowedProjectRoots?: readonly string[]
  hostname?: string
  brokerVersion?: string
  getChat: () => ChatManager | null
  git: GitManager
  getScm?: () => ScmManager | null
  getDeliveryAutopilot?: () => DeliveryAutopilot | null
  onTriggerTaskMonitorRepo?: (repoRoot: string) => void
  onTriggerTaskMonitorChat?: (chatId: string) => void
  localProjects?: LocalProjectsStore | null
  remote?: HostRemoteBridgeOptions
  sharedBoardCache?: SharedStateBoardCache
  /** 将设备级 Trigger 的 wake 事件路由给宿主上的 `bot:starhive` 或其他兜底处理器。 */
  onWakeControlEvent?: (event: import('./eventBus.js').HostControlEvent) => void
  now?: () => Date
  logger?: Logger
}

/**
 * 轻量设备级无状态基础设施服务（取代常驻单机 `HostAgentManager`）：
 * - 统一承载本机 `taskBridge`、`triggers`、`remote`（`remoteRpcHandler` / `cluster` / `tracker` / `ownerGuard`）、
 *   `sharedBoardCache`、`memoryStore` 运维查询与 `deviceWorkspace` 预热；
 * - 零 LLM 依赖、无独立聊天角色、无队列/压缩/Cron 定时器；
 * - 供 `BotManager`、`MissionRunner`、`SubtaskIpc` 与入站 Peer `hostAgent.remote.*` RPC 共享。
 */
export class DeviceRuntimeServices {
  readonly memoryStore: HierarchicalMemoryStore
  readonly confirmations: TaskConfirmationStore
  readonly sharedBoardCache: SharedStateBoardCache
  readonly taskBridge: HostTaskBridge
  readonly remote: HostRemoteCoordinator
  readonly triggers: TaskTriggerEngine
  private readonly store: HostAgentStore
  private readonly now: () => Date
  private readonly logger: Logger
  private missionWakeupHandler:
    | ((missionChatId: string, stageId: string, reason?: string) => Promise<void>)
    | null = null

  constructor(private readonly options: DeviceRuntimeServicesOptions) {
    this.now = options.now ?? (() => new Date())
    this.logger = options.logger ?? silentLogger
    const listManaged = (): string[] => (options.localProjects?.list() ?? []).map(p => p.path)

    this.store = new HostAgentStore(options.brokerRoot)
    this.memoryStore = new HierarchicalMemoryStore(options.brokerRoot, { now: this.now })
    migrateLegacyMemoryOnce({
      brokerRoot: options.brokerRoot,
      managedProjects: listManaged(),
      now: this.now,
    })
    this.confirmations = new TaskConfirmationStore(options.brokerRoot)
    this.sharedBoardCache = options.sharedBoardCache ?? new SharedStateBoardCache()

    let remoteRef: HostRemoteCoordinator | null = null
    let triggersRef: TaskTriggerEngine | null = null

    this.taskBridge = new HostTaskBridge({
      brokerRoot: options.brokerRoot,
      getChat: options.getChat,
      getGit: () => options.git,
      ...(options.getScm !== undefined ? { getScm: options.getScm } : {}),
      ...(options.getDeliveryAutopilot !== undefined
        ? { getDeliveryAutopilot: options.getDeliveryAutopilot }
        : {}),
      ...(options.onTriggerTaskMonitorRepo !== undefined
        ? { onTriggerTaskMonitorRepo: options.onTriggerTaskMonitorRepo }
        : {}),
      ...(options.onTriggerTaskMonitorChat !== undefined
        ? { onTriggerTaskMonitorChat: options.onTriggerTaskMonitorChat }
        : {}),
      logger: this.logger,
      listManagedProjects: listManaged,
      confirmations: this.confirmations,
      countEnabledCrons: () => 0,
      countActiveTriggers: () => countActiveTriggers(triggersRef),
      getExtraActiveChatIds: () => remoteRef?.trackedRemoteChatIds() ?? new Set<string>(),
      checkArchiveOwnership: (meta, origin, actorDeviceId) =>
        remoteRef?.ownerGuard.checkArchiveOwnership(meta, origin, actorDeviceId) ?? { allowed: true },
      sharedBoardCache: this.sharedBoardCache,
      now: this.now,
    })

    this.remote = new HostRemoteCoordinator({
      brokerRoot: options.brokerRoot,
      hostname: options.hostname ?? 'local',
      taskBridge: this.taskBridge,
      confirmations: this.confirmations,
      listManagedProjects: listManaged,
      publishControlEvent: ev => {
        this.options.onWakeControlEvent?.(ev)
      },
      onBoardInvalidated: () => {
        this.sharedBoardCache.invalidateBoard()
      },
      onRemoteArchived: () => {
        this.sharedBoardCache.invalidateBoard()
      },
      ensureDeviceWorkspace: () => ensureDeviceWorkspace(options.brokerRoot, options.git),
      registerProject: input =>
        registerManagedProject(
          {
            brokerRoot: options.brokerRoot,
            ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
            ...(options.extraAllowedProjectRoots !== undefined
              ? { extraAllowedRoots: options.extraAllowedProjectRoots }
              : {}),
            store: this.store,
            ...(options.localProjects !== undefined ? { localProjects: options.localProjects } : {}),
            git: options.git,
            now: this.now,
            onRegistered: () => {
              this.taskBridge.invalidateProjectVcsCache()
              this.sharedBoardCache.invalidateBoard()
            },
          },
          input,
        ),
      ...(options.remote !== undefined ? { remote: options.remote } : {}),
      now: this.now,
      logger: this.logger,
    })
    remoteRef = this.remote

    const buildTriggerBackend = () =>
      createHostToolsBackend({
        brokerRoot: options.brokerRoot,
        taskBridge: this.taskBridge,
        remote: this.remote,
        store: this.store,
        memoryStore: this.memoryStore,
        confirmations: this.confirmations,
        listManagedProjects: listManaged,
        getCronBridge: () => null,
        emit: () => undefined,
        now: this.now,
      })

    this.triggers = createTriggerEngineForManager({
      brokerRoot: options.brokerRoot,
      getBackend: buildTriggerBackend,
      getNodeVersion: nodeId =>
        resolveNodeVersionFromRemote(options.remote, nodeId) ??
        (nodeId === undefined || nodeId === this.remote.selfDeviceId
          ? (options.brokerVersion ?? null)
          : null),
      onRemoteTargetReferenced: target => {
        if (target.deviceId !== this.remote.selfDeviceId) {
          this.remote.tracker.track({
            deviceId: target.deviceId,
            chatId: target.chatId,
            projectPath: target.projectPath || '/',
            title: target.title || target.chatId,
            relation: 'watched',
          })
        }
      },
      publishWakeControlEvent: ev => {
        this.options.onWakeControlEvent?.(ev)
      },
      onWakeMission: async (missionChatId, stageId, reason) => {
        if (this.missionWakeupHandler !== null) {
          await this.missionWakeupHandler(missionChatId, stageId, reason)
        }
      },
      onChanged: () => {
        this.sharedBoardCache.invalidateBoard()
      },
      now: this.now,
      logger: this.logger,
    })
    triggersRef = this.triggers
  }

  /** 绑定 Broker MissionRunner 的 0-Token 唤醒回调（用于 time_gate 定时与 INPLACE_LOCKED 退避触发）。 */
  setMissionWakeupHandler(
    handler: (missionChatId: string, stageId: string, reason?: string) => Promise<void>,
  ): void {
    this.missionWakeupHandler = handler
  }

  getTaskBridge(): HostTaskBridge {
    return this.taskBridge
  }

  start(): void {
    this.triggers.start()
    scheduleDeviceWorkspaceWarmup(this.options.brokerRoot, this.options.git, this.logger)
  }

  attachRemotePool(): void {
    this.remote.tracker.ensureAttached()
  }

  invalidateStateBoardCache(): void {
    this.taskBridge.invalidateStateBoardCache()
  }

  invalidateProjectVcsCache(projectPath?: string): void {
    this.taskBridge.invalidateProjectVcsCache(projectPath)
  }

  stop(): void {
    this.triggers.stop()
    this.remote.stop()
    cancelDeviceWorkspaceWarmup(this.options.brokerRoot)
  }

  async drainAndStop(): Promise<void> {
    this.stop()
    await waitForDeviceWorkspaceWarmup(this.options.brokerRoot)
  }

  /**
   * 分发发往设备级基础设施的 `hostAgent.*` RPC：
   * - `hostAgent.remote.*`：跨节点工作面 Peer RPC（taskCreate / board / diff / archive 等）；
   * - `hostAgent.memory.*`：设备级分层记忆只读诊断与清理（设置页「记忆目录」）；
   * - `hostAgent.triggers.{list,cancel}`：设备级 Trigger 查询与取消。
   */
  async dispatch(
    op: string,
    body: Record<string, unknown>,
    callerCtx?: HostAgentRpcCallerContext,
  ): Promise<unknown> {
    if (isHostAgentRemoteOp(op)) {
      return this.remote.dispatchRemoteRpc(op, body, callerCtx)
    }
    const listManaged = (): string[] => (this.options.localProjects?.list() ?? []).map(p => p.path)
    switch (op) {
      case 'hostAgent.memory.inspect':
        return inspectMemoryScopes({
          store: this.memoryStore,
          managedProjects: listManaged(),
          ...(body.scope !== undefined ? { scope: body.scope as MemoryScopeTarget } : {}),
        })
      case 'hostAgent.memory.readTopic':
        return readMemoryTopicForOps(
          this.memoryStore,
          body.target as MemoryScopeTarget,
          body.slug as string,
        )
      case 'hostAgent.memory.deleteTopic':
        return deleteMemoryTopicForOps(
          this.memoryStore,
          body.target as MemoryScopeTarget,
          body.slug as string,
        )
      case 'hostAgent.memory.clearScope':
        return clearMemoryScopeForOps(this.memoryStore, body.target as MemoryScopeTarget)
      case 'hostAgent.triggers.list':
        return listScopedTriggers(
          {
            brokerRoot: this.options.brokerRoot,
            selfDeviceId: this.remote.selfDeviceId,
            triggers: this.triggers,
            assertManagedScope: scope => (scope.kind === 'device' ? DEVICE_HOST_SCOPE : scope),
          },
          {
            ...(body.scope !== undefined ? { scope: body.scope as HostAgentScope } : {}),
            ...(body.status !== undefined
              ? { status: body.status as TaskTriggerStatus | 'active' | 'all' }
              : {}),
            ...(body.chatId !== undefined ? { chatId: body.chatId as string } : {}),
            ...(body.ownerChatId !== undefined ? { ownerChatId: body.ownerChatId as string } : {}),
            ...(body.category !== undefined ? { category: body.category as TaskTriggerCategory } : {}),
            ...(body.limit !== undefined ? { limit: body.limit as number } : {}),
          },
        )
      case 'hostAgent.triggers.cancel':
        return cancelScopedTriggers(
          {
            brokerRoot: this.options.brokerRoot,
            selfDeviceId: this.remote.selfDeviceId,
            triggers: this.triggers,
            assertManagedScope: scope => (scope.kind === 'device' ? DEVICE_HOST_SCOPE : scope),
          },
          {
            ...(body.scope !== undefined ? { scope: body.scope as HostAgentScope } : {}),
            ...(body.triggerId !== undefined ? { triggerId: body.triggerId as string } : {}),
            ...(body.chatId !== undefined ? { chatId: body.chatId as string } : {}),
            ...(body.ownerChatId !== undefined ? { ownerChatId: body.ownerChatId as string } : {}),
            ...(body.category !== undefined ? { category: body.category as TaskTriggerCategory } : {}),
            ...(body.reason !== undefined ? { reason: body.reason as string } : {}),
          },
        )
      default:
        throw new BrokerRequestError(
          'UNSUPPORTED_BY_DEVICE',
          `${op} 已随单机 Host Agent 退场，请改用 bot.rpc 访问 bot:starhive 或 Scenario Bot`,
        )
    }
  }
}
