import type { Server, Socket } from 'node:net'

import type {
  BrokerEvtBody,
  ChatEngine,
  ChatMode,
  ChatStallLevel,
  ChatStreamEvent,
  ChatTurnState,
  FlowStagingDraft,
  LinkedSubtaskRef,
  MissionProgress,
  NodeDeliveryDefaults,
  ProjectDeliveryDefaults,
  SubtaskNodeOp,
  TaskIntent,
  TaskOrchestratorRef,
  TaskRecyclePolicy,
  TaskRemoteStatus,
  TaskWorkspaceMode,
  UsageLedgerRecord,
} from '@starhive/protocol'

import type { GitManager } from '../../git/runner.js'
import type { Logger } from '../../log.js'
import type { TmuxManager } from '../../tmux.js'
import type {
  AgentRuntimeProvider,
  EngineRuntime,
  EngineRuntimeUnavailable,
} from '../contracts.js'
import type { AgentHostLauncher } from '../launcher.js'
import type { ChatMeta, LoggedChatEvent } from '../log.js'
import type { ChatHostOp } from '../wire.js'

export interface ChatActivitySnapshot {
  runningSince: string
  lastActivityAt: string
  silentMs: number
  stallLevel: ChatStallLevel
  stalledSince?: string
  activeToolSummary?: string
  stallMutedTurnId?: string
  currentTurnId?: string
}

export interface TaskStalledNotice {
  chatId: string
  turnId: string
  title: string
  engine: ChatEngine
  projectPath: string
  branch?: string
  orchestrator?: TaskOrchestratorRef
  runningSince: string
  lastActivityAt: string
  stalledSince: string
  silentMs: number
  activeToolSummary?: string
}

export interface StallThresholdConfig {
  noToolWarnMs: number
  noToolCriticalMs: number
  withToolWarnMs: number
  withToolCriticalMs: number
}

export interface StallWatchdogOptions {
  /** 扫描间隔（毫秒），默认 30_000。 */
  scanIntervalMs?: number
  /** 显式开启后，仅对纯只读且无挂起工具的任务允许每轮最多 1 次只读探针；默认关闭。 */
  enableReadonlyProbe?: boolean
  /** 项目/任务级双档阈值覆盖。 */
  resolveThresholds?: (meta: ChatMeta) => Partial<StallThresholdConfig> | undefined
}

export interface RemoteMergeStatus {
  merged: boolean
  mergedHeadSha?: string
  prState?: 'open' | 'merged' | 'closed'
  prUrl?: string
  ciState?: 'none' | 'pending' | 'running' | 'passed' | 'failed' | 'cancelled'
}

export interface ChatManagerSink {
  sendEvent(body: BrokerEvtBody<'chat.event'>): boolean
  /** 对话列表发生变化（新建/关闭/模式或标题变化）；由 gateway 车道发送 chats.changed。 */
  onChatsChanged?(): void
  /** tasks.v1：Task 延迟创建 5 阶段流水线实时进度事件。 */
  sendTaskSetupProgress?(body: BrokerEvtBody<'task.setupProgress'>): boolean
}

export interface ChatManagerOptions {
  root: string
  home: string
  /** 额外受保护的敏感根目录（除默认系统敏感目录与 `<root>/state` 外）。 */
  deniedRoots?: readonly string[]
  /** 显式豁免的受控子目录白名单（除 `<root>/state/device-workspace` 外）。 */
  allowedRoots?: readonly string[]
  runtimeProvider: AgentRuntimeProvider
  launcher: AgentHostLauncher
  sink: ChatManagerSink
  git?: GitManager
  tmux?: TmuxManager
  logger?: Logger
  random?: () => number
  /** host 启动/重连等待上限；默认 10s。 */
  hostConnectTimeoutMs?: number
  /** 单个 host op 超时；默认 15s。 */
  hostOpTimeoutMs?: number
  /** Task setup-script 命令超时；默认 120s。 */
  setupScriptTimeoutMs?: number
  /** task.archive 远端合并态检查超时；默认 3s，超时降级避免卡死归档。 */
  archiveRemoteCheckTimeoutMs?: number
  /** 环境变量（供 setup-script 登录 shell 使用）。 */
  env?: NodeJS.ProcessEnv
  now?: () => Date
  /** 可选远端合并校验回调（Phase 3 接入）；若未配置则仅检查本地合并状态。 */
  checkRemoteMerged?: (
    meta: ChatMeta,
    opts?: { localHeadSha?: string },
  ) => Promise<RemoteMergeStatus | null>
  /** scm.v1 / tasks.v2：读取项目级默认 worktreeCopy / setupCommand / defaultTaskMode。 */
  getProjectTaskDefaults?: (
    projectPath: string,
  ) => Promise<{
    copyPatterns?: string[]
    setupCommand?: string
    defaultTaskMode?: TaskWorkspaceMode
    symlinkIgnoredDeps?: boolean
    autoApplyCopy?: boolean
    deliveryDefaults?: ProjectDeliveryDefaults
  } | null>
  /** scm.v1：读取节点级默认交付策略（用于任务意图热切时实时重算有效策略）。 */
  getNodeDeliveryDefaults?: () => Promise<NodeDeliveryDefaults | undefined>
  /** tasks.v2：探测项目是否已绑定有效 SCM 账号（供 project.inspect 返回 scmBound）。 */
  isProjectScmBound?: (projectPath: string) => Promise<boolean>
  /** tasks.v2：受控副本隔离根目录（默认 `<root>/worktrees`）。 */
  worktreesDir?: string
  /** 当前运行的 broker 版本；提供后会在空闲时自动重启旧版 agent-host 以启用新版适配器。 */
  brokerVersion?: string
  /** 每轮带 token 明细的 usage 事件回调（供 UsageReporter 异步落盘与批量上报）。 */
  onUsage?: (record: UsageLedgerRecord) => void
  /** subtasks.v1：当前节点的稳定标识（兼容 deviceId / 分布式 nodeId）。 */
  selfNodeId?: string
  /** subtasks.v1：向远端节点发起跨节点 subtask.* RPC（用于父 Task 归档时自动级联回收远端 Subtask）。 */
  callClusterNode?: (targetNodeId: string, op: SubtaskNodeOp, body: unknown) => Promise<unknown>
  /** subtasks.v1：为指定对话签发受限本机 IPC 环境变量与内置 MCP 入口。 */
  subtaskRuntimeFor?: (
    chatId: string,
    meta: ChatMeta,
  ) => {
    env: Record<string, string>
    acpMcpServer?: {
      name: string
      command: string
      args: string[]
      env: Array<{ name: string; value: string }>
    }
  } | null
  /** 为 Task 会话注入专属交付环境变量、受限桥接 CLI PATH 与项目只读记忆索引（不污染普通 Session）。 */
  resolveTaskRuntimePatch?: (
    meta: ChatMeta,
  ) => Promise<{
    env: Record<string, string>
    extraPathDirs?: string[]
    taskProjectMemoryIndex?: string
  } | null>
  /** 用户手动中断对话回调（用于 DeliveryAutopilot 人工接管立即暂停）。 */
  onChatInterrupt?: (chatId: string) => void | Promise<void>
  /** 用户手动向对话发送新消息回调（用于清理挂起的自唤醒触发器，不含内部系统/Host 投递）。 */
  onUserChatSend?: (chatId: string) => void
  /** 对话关闭回调（用于吊销该会话的 Task Bridge 令牌与清理触发器）。 */
  onChatClosed?: (chatId: string) => void
  /** 对话/任务归档完成回调（用于驱动 archived 触发器与 MissionRunner）。 */
  onChatArchived?: (chatId: string) => void
  /** 任务意图热切换或晋升完成回调（用于实时通知 starhive-tasks MCP 刷新可见工具集）。 */
  onTaskIntentChanged?: (chatId: string, taskIntent: TaskIntent) => void
  /** 任务自动回收策略变更回调（用于实时取消或重新挂起 TaskAutoRecycler 定时器）。 */
  onTaskRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  /** 任务工作区晋升完成回调（用于注册 TaskMonitor 远端 PR/CI 监控）。 */
  onTaskWorkspacePromoted?: (chatId: string) => void
  /** 非 Git copy 任务副本回写主目录完成回调（用于驱动 copy_applied 触发器与 MissionRunner）。 */
  onTaskCopyApplied?: (chatId: string) => void
  /** 查询指定任务当前挂起的自动归档预计时间（ISO8601），供 ChatSummary 透出倒计时。 */
  getTaskAutoRecycleAt?: (chatId: string) => string | undefined
  /** 确定性执行 Plan Task 挂载的外部 StagingDraft 写回（如 GitHub Issue 评论/标签）。 */
  executeStagingDraft?: (
    context: { chatId: string; projectPath?: string },
    draft: FlowStagingDraft,
  ) => Promise<{ url?: string } | void>
  /** 任务达到 critical 卡死阈值时回调（推送 task.stalled 至归属 Bot）。 */
  onTaskStalled?: (notice: TaskStalledNotice) => void
  /** 跨机借用账号回合前租约检查（codex <6h 热覆写，agy <38m 续借并重建进程）。 */
  ensureBorrowedTurnLease?: (input: {
    engine: 'agy' | 'codex'
    accountId: string
    currentLeaseExpiresAtMs?: number
  }) => Promise<{ action: 'ok' | 'hot_reloaded' | 'restart_required'; expiresAtMs: number }>
  /** 回合前账号预检（当前绑定账号不可用时决定锁定拒绝或切换新账号）。 */
  preflightTurnAccount?: (input: {
    engine: 'agy' | 'codex'
    accountId: string
    accountPinned?: boolean
  }) => {
    action: 'keep' | 'switch' | 'blocked'
    nextAccountId?: string
    nextLabel?: string
    previousLabel?: string
    reason?: string
  }
  /** 429/401 启动期或零副作用回合失败处理与自动故障转移决策。 */
  handleTurnAccountFailure?: (input: {
    engine: 'agy' | 'codex'
    accountId: string
    accountPinned?: boolean
    failureKind: 'rate_limit' | 'auth'
    excludeAccountIds: readonly string[]
    authRetriedSameAccount?: boolean
  }) => Promise<import('../../accounts/clusterState.js').TurnAccountFailureDecision>
  /** 低误报卡死 Watchdog 配置（可选）。 */
  stallWatchdog?: StallWatchdogOptions
}

export interface SendSystemPromptInput {
  chatId: string
  clientMessageId: string
  text: string
  delivery?: 'queue' | 'steer'
}

export interface ChatManager {
  start(): Promise<void>
  stop(): Promise<void>
  dispatch(op: string, body: unknown): Promise<unknown>
  /**
   * 进程内受信任系统消息通道（仅供 DeliveryAutopilot 等 Broker 内部托管引擎调用，不暴露给公共 RPC）：
   * 跳过 SUBTASK_READ_ONLY 守卫，但仍强校验会话未关闭且未归档。
   */
  sendSystemPrompt?(input: SendSystemPromptInput): Promise<void>
  /** agentConfig.apply 同步密钥后通知：补发延迟的 runtime 并触发待回收的旧版 host。 */
  onAgentConfigApplied(): void
  /** 检查指定工作区目录是否存在运行中的对话（共享 Checkout 切分支保护）。 */
  hasRunningChatInCheckout(checkoutRoot: string): Promise<boolean>
  /** 外部 git 切分支后对账更新对应 Task 的 worktree.branch。 */
  syncWorktreeBranch(worktreePath: string, branch: string | null): Promise<void>
  /** 检查指定对话的 agent-host 是否处于存活连接状态（用于后台任务计数防幽灵态）。 */
  isHostAlive?(chatId: string): boolean
  /** scm.v1 / Phase 3：远端 PR/CI 状态更新后刷新摘要缓存并通知列表变更。 */
  invalidateChatSummary?(chatId: string): void
  /** subtasks.v1：把跨项目 Subtask 出边安全写入父 Task 的 meta.json。 */
  attachSubtaskLink?(parentChatId: string, link: LinkedSubtaskRef): Promise<ChatMeta>
  /** subtasks.v1：更新父 Task 中指定 Subtask 出边的本地轻量快照（如跨节点归档后回写 archived/merged）。 */
  updateSubtaskLinkSnapshot?(
    parentChatId: string,
    linkId: string,
    patch: Partial<NonNullable<LinkedSubtaskRef['snapshot']>>,
  ): Promise<void>
  /** 向指定对话原子追加并广播一条 chat.v3 事件（用于交互确认卡、里程碑等）。 */
  appendAndEmitEvent?(chatId: string, event: ChatStreamEvent): Promise<number>
  /** 读取对话内存态活跃度与卡死探测快照（0 磁盘 I/O）。 */
  getActivitySnapshot?(chatId: string): ChatActivitySnapshot | undefined
  /** 统计当前节点上按订阅账号 ID 分组的活跃运行中会话数（0 磁盘 I/O，供 5s 心跳软并发上报）。 */
  getActiveAccountSessionCounts?(): Record<string, number>
}

export interface PendingHostOp {
  resolve: (body: unknown) => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface ConnectWaiter {
  resolve: () => void
  reject: (error: Error) => void
  timer: NodeJS.Timeout
}

export interface ChatRuntime {
  chatId: string
  server: Server | null
  serverPromise: Promise<void> | null
  socket: Socket | null
  connected: boolean
  unoperable: boolean
  stopping: boolean
  runtime: EngineRuntime | { unavailable: EngineRuntimeUnavailable } | null
  runtimeSending: Promise<void> | null
  starting: Promise<void> | null
  attaching: Promise<void> | null
  pendingOps: Map<string, PendingHostOp>
  opCounter: number
  connectWaiters: ConnectWaiter[]
  liveBuffer: LoggedChatEvent[]
  replayDepth: number
  maxReplayTo: number
  /** host hello 里声明的能力（本期只记录，不外露）。 */
  hostCaps: string[]
  /** host hello 里声明的运行版本；旧 host 省略（undefined）。 */
  hostVersion: string | undefined
  recycling: Promise<void> | null
  recycleAttempted: boolean
  /** Provider 网络代理策略变更但当前对话正在生成中，待空闲后自动重启 host 生效。 */
  configRecyclePending: boolean
  /** 内存态活跃度与卡死追踪（0 磁盘写放大，不落盘 meta.json）。 */
  runningSinceMs: number | null
  lastActivityAtMs: number | null
  lastActivityKind: string | null
  activeToolSummary: string | null
  activeTools: Map<string, string>
  stallLevel: ChatStallLevel
  stalledSinceMs: number | null
  stallMutedTurnId: string | null
  currentTurnId: string | null
}

export interface CachedListSummary {
  sig: string
  turnState: ChatTurnState
  mode: ChatMode
  pendingApprovals: number
  runningSubagents: number
  runningBgTasks: number
  lastSeq: number
  fallbackTitle?: string
  remoteStatus?: TaskRemoteStatus
  missionProgress?: MissionProgress
  ownerPlanChatId?: string
}

export interface ChatManagerOpsContext {
  root: string
  home?: string
  deniedRoots?: readonly string[]
  logger: Logger
  now: () => Date
  sink: ChatManagerSink
  launcher: AgentHostLauncher
  git?: GitManager
  tmux?: TmuxManager
  env: NodeJS.ProcessEnv
  setupScriptTimeoutMs: number
  archiveRemoteCheckTimeoutMs: number
  isStopping: () => boolean
  selfNodeId?: string
  callClusterNode?: (targetNodeId: string, op: SubtaskNodeOp, body: unknown) => Promise<unknown>
  checkRemoteMerged?: (
    meta: ChatMeta,
    opts?: { localHeadSha?: string },
  ) => Promise<RemoteMergeStatus | null>
  getProjectTaskDefaults?: (
    projectPath: string,
  ) => Promise<{
    copyPatterns?: string[]
    setupCommand?: string
    defaultTaskMode?: TaskWorkspaceMode
    symlinkIgnoredDeps?: boolean
    autoApplyCopy?: boolean
    deliveryDefaults?: ProjectDeliveryDefaults
  } | null>
  /** scm.v1：读取节点级默认交付策略（用于任务意图热切时实时重算有效策略）。 */
  getNodeDeliveryDefaults?: () => Promise<NodeDeliveryDefaults | undefined>
  isProjectScmBound?: (projectPath: string) => Promise<boolean>
  worktreesDir?: string
  onChatInterrupt?: (chatId: string) => void | Promise<void>
  onUserChatSend?: (chatId: string) => void
  onChatClosed?: (chatId: string) => void
  onChatArchived?: (chatId: string) => void
  onTaskIntentChanged?: (chatId: string, taskIntent: TaskIntent) => void
  onTaskRecyclePolicyChanged?: (chatId: string, policy: TaskRecyclePolicy) => void
  onTaskWorkspacePromoted?: (chatId: string) => void
  onTaskCopyApplied?: (chatId: string) => void
  getTaskAutoRecycleAt?: (chatId: string) => string | undefined
  executeStagingDraft?: (
    context: { chatId: string; projectPath?: string },
    draft: FlowStagingDraft,
  ) => Promise<{ url?: string } | void>
  notifyChatsChanged: () => void
  runtimes: Map<string, ChatRuntime>
  listSummaryCache: Map<string, CachedListSummary>
  withChatLifecycleLock?: <T>(chatId: string, action: () => Promise<T>) => Promise<T>
  inFlightTaskMutations?: Set<string>
  withCwdLock: <T>(cwd: string, action: () => Promise<T>) => Promise<T>
  runtimeFor: (chatId: string) => ChatRuntime
  resolveChatCwd: (cwd: string) => Promise<string>
  allocateChatId: () => Promise<string>
  requireMeta: (chatId: string) => Promise<ChatMeta>
  closeServer: (runtime: ChatRuntime, removeFile: boolean) => Promise<void>
  disposeRuntime?: (chatId: string, removeFile?: boolean) => Promise<void>
  ensureServer: (runtime: ChatRuntime) => Promise<void>
  waitForConnection: (runtime: ChatRuntime) => Promise<void>
  waitForAttach: (runtime: ChatRuntime, meta: ChatMeta) => Promise<void>
  recoverAfterHostDeath: (runtime: ChatRuntime) => Promise<void>
  ensureHost: (chatId: string) => Promise<ChatMeta>
  recycleIfStale: (runtime: ChatRuntime) => Promise<void>
  appendAndEmitEvent?: (chatId: string, event: ChatStreamEvent) => Promise<number>
  requestHost: (
    runtime: ChatRuntime,
    op: ChatHostOp,
    body: unknown,
    timeoutMs?: number,
  ) => Promise<unknown>
  emit: (chatId: string, seq: number, event: ChatStreamEvent, subscriptionId?: string) => void
  handleLiveEvent: (runtime: ChatRuntime, seq: number, event: ChatStreamEvent) => void
  restartHostEngine?: (runtime: ChatRuntime) => Promise<boolean>
  ensureBorrowedTurnLease?: ChatManagerOptions['ensureBorrowedTurnLease']
  preflightTurnAccount?: ChatManagerOptions['preflightTurnAccount']
  onTurnSendStarted?: (chatId: string, body: unknown) => void
  tryHandleSyncSendError?: (chatId: string, error: unknown) => Promise<boolean>
}
