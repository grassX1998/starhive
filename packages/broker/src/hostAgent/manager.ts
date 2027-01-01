import { join } from 'node:path'
import {
  STARHIVE_BOT_ID, areProjectPathsEqual, ChatSummaryChangeTracker, isHostAgentRemoteOp, shouldTaskWakeBot,
  type BotTaskOwnershipFilter, type BrokerEvtBody, type ChatAttachment, type HostAgentClearResponse, type HostAgentCompressResponse, type HostAgentConfigureResponse, type HostAgentConfirmationDismissResponse, type HostAgentGetResponse, type HostAgentHistoryResponse, type HostAgentListResponse, type HostAgentModelOption, type HostAgentModelSelection, type HostAgentReplyContext, type HostAgentRetryResponse, type HostAgentScope, type HostAgentSendResponse, type HostAgentStateBoard, type HostAgentStreamEvent, type HostAgentSubscribeResponse, type HostAgentSummary, type HostAgentTurnState, type ScenarioFlow, type TaskRecyclePolicy, type TaskRemoteStatus,
} from '@starhive/protocol'

import type { ResolvedHostLlmRoute } from '../agentConfig/hostLlmRoute.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { ChatManager } from '../chat/manager.js'; import type { TaskStalledNotice } from '../chat/managerParts/types.js'
import type { GitManager } from '../git/runner.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'; import type { ScmManager } from '../scm/manager.js'
import { silentLogger, type Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import { HierarchicalMemoryStore, clearMemoryScopeForOps, deleteMemoryTopicForOps, inspectMemoryScopes, readMemoryTopicForOps } from '../memory/index.js'
import { KeyedLock } from '../shared/keyedLock.js'
import { validateHostAttachments } from './attachments.js'
import { InFlightDecisionEventGuard } from './attentionGate.js'
import type { HostCheckpointStore, HostTurnCheckpoint } from './checkpointStore.js'
import { TaskConfirmationStore } from './confirmationStore.js'
import { matchesAutoRecycleOwner, TaskAutoRecycler } from './taskAutoRecycle.js'
import { cancelDeviceWorkspaceWarmup, deviceWorkspacePathFor, ensureDeviceWorkspace, waitForDeviceWorkspaceWarmup } from './deviceWorkspace.js'; import { registerManagedProject } from './projectAdmin.js'
import { createHostEventAutonomyBridge, EventAutonomyBudgetTracker } from './eventAutonomy.js'
import { HostEventBus, buildTaskStalledControlEvent, formatEventBatchSummary, type HostControlEvent, type HostEventBatch } from './eventBus.js'
import { HostIdleCompressor, type HostIdleCompressionOptions } from './idleCompression.js'
import type { HostLlmFetch } from './llmClient.js'
import {
  appendDeviceAssistantSegment, appendDeviceQueueUserEntry, buildDeviceHostSummary, buildDeviceToolsBackend, buildDrainedSteerResult, captureHostTranscriptBestEffort, clearDeviceHostContext, compressDeviceHostContext, configureDeviceHost, forwardChatEventToDeviceHost, forwardRemoteStatusToDeviceHost, processDeviceEventBatch, recordExternalAutoArchivedTask, waitWithTimeout, type ExternalAutoArchivedTaskInput, type ManagerHelperDeps,
} from './managerHelpers.js'
import { HostPendingSeqs } from './pendingSeqs.js'
import { HostAgentQueueOrchestrator, type HostSendQueueInput } from './queueOrchestrator.js'
import { HostAgentLifecycle, type HostAgentDrainOptions } from './recovery.js'
import { createRemoteCoordinatorForManager, type HostRemoteBridgeOptions, type HostRemoteCoordinator } from './remoteCoordinator.js'
import { dispatchHostAgentRpc } from './rpcDispatch.js'
import { CoalescedBroadcaster, type SharedStateBoardCache } from './stateBoardCache.js'
import type { HostAgentBotContext } from './stateProjection.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, HostAgentStore, normalizeProjectPath, type HostAgentMetaRecord } from './store.js'
import { HostTaskBridge } from './taskBridge.js'
import { matchSafeBotUiWorkspacePath } from './botUiWorkspaceAuth.js'
import { buildHostControlTools, type HostToolsBackend } from './tools.js'; import { createHostBotUiBridge } from './toolsBotUi.js'; import { createHostIdeasBridge } from './toolsIdeas.js'
import type { HostBotCollaborationBridge } from './toolsShared.js'
import { FailedHostTurnStore, HostTurnRetryCancels, effectiveModelChanged, requireRetryableFailedTurn } from './turnRetry.js'
import { DEFAULT_HARD_BUDGET_WAIT_MS, HostPostTurnCompressionController, type PostTurnCompressionTask } from './postTurnController.js'
import { HostShadowSummaryController, type ShadowPreSummaryTask } from './shadowSummary.js'
import { ToolContractRouteHealthTracker } from './toolContractHealth.js'
import { executeHostTurn, type ExecuteHostTurnDeps } from './turnRunner.js'
import { createTriggerEngineForManager, createTriggerToolsBridge, notifyTriggerArchived, notifyTriggerCopyApplied, notifyTriggersFromControlEvent, notifyTriggersFromRemoteStatus, resolveNodeVersionFromRemote } from './triggerWiring.js'
import { cancelScopedTriggers, countActiveTriggers, listScopedTriggers } from './triggerRpc.js'; import type { TaskTriggerEngine } from './triggerEngine.js'; import { isActiveTriggerStatus, triggerInvolvesChatId } from './triggerStore.js'
import type { DelegatedCreatedTask, DelegatedTurnContext, HostAgentRpcCallerContext, HostTurnOrigin, LlmStreamRequest, LlmStreamResponse } from './types.js'

export type { HostAgentDrainOptions, HostIdleCompressionOptions, HostRemoteBridgeOptions }

export interface HostAgentManagerOptions {
  brokerRoot: string
  homeDir?: string
  extraAllowedProjectRoots?: readonly string[]
  hostname?: string
  brokerVersion?: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined
  getScm?: () => ScmManager | null; getDeliveryAutopilot?: () => DeliveryAutopilot | null; getMissionService?: () => import('../mission/missionService.js').MissionService | null
  onTriggerTaskMonitorRepo?: (repoRoot: string) => void; onTriggerTaskMonitorChat?: (chatId: string) => void
  listManagedProjects: () => string[]
  localProjects?: LocalProjectsStore | null
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  listLlmModels: () => HostAgentModelOption[]
  resolveLlmRoute: (selection?: HostAgentModelSelection) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  resolveDreamLlmRoute?: (selection?: HostAgentModelSelection) => { ok: true; route: ResolvedHostLlmRoute } | { ok: false; reason: string }
  isLlmConfigPendingSync?: () => boolean
  publishEvent: (body: BrokerEvtBody<'hostAgent.event'>) => boolean
  getFlowToolsContext?: () => import('../flow/botFlowTools.js').BotFlowToolContext | null
  isIgnoredChat?: (chatId: string) => boolean
  onCronEventTrigger?: (event: 'ci_failed' | 'task_merged', scope: HostAgentScope) => void
  eventCoalesceWindowMs?: number
  now?: () => Date
  logger?: Logger
  fetchImpl?: HostLlmFetch
  streamImpl?: (route: ResolvedHostLlmRoute, req: LlmStreamRequest) => Promise<LlmStreamResponse>
  getProxyEnv?: () => Promise<Record<string, string>>
  /** 测试注入：轮次级自动重试退避与等待实现。 */
  turnRetry?: Pick<ExecuteHostTurnDeps, 'retryDelaysMs' | 'retrySleep'>
  /** hostAgent.remote.v1：跨设备集群调度、Owner Binding 与远端事件回传桥接。 */
  remote?: HostRemoteBridgeOptions
  /** 空闲上下文静默压缩策略（默认空闲 6 分钟后触发，避开 5 分钟 Prompt Cache TTL）。 */
  idleCompression?: HostIdleCompressionOptions
  /** 无交付任务自动安全回收静置宽限期（`on_idle_grace` 默认 10 分钟 / `on_stage_done` 默认 60 秒）。 */
  cronAutoRecycleGraceMs?: number; taskAutoRecycleStageDoneGraceMs?: number
  stateDir?: string; botContext?: HostAgentBotContext; hostBotId?: string; onBotMemoryMutated?: (botId: string) => void | Promise<void>; getTelemetryRoutingContext?: () => import('../telemetry/phase2Runner.js').TelemetryPhase2RoutingContext | null; publishBotEvent?: (botId: string, event: HostAgentStreamEvent) => boolean; getBotCollaboration?: () => HostBotCollaborationBridge | null; listActiveScenarioBotIds?: () => ReadonlySet<string>; sharedBoardCache?: SharedStateBoardCache; broadcastDebounceMs?: number; getIdeaStore?: () => import('../bot/ideaStore.js').BotIdeaStore | null
}

export class HostAgentManager {
  readonly store: HostAgentStore; readonly memoryStore: HierarchicalMemoryStore
  readonly confirmations: TaskConfirmationStore
  readonly eventBus: HostEventBus
  readonly checkpoints: HostCheckpointStore
  readonly remote: HostRemoteCoordinator
  readonly triggers: TaskTriggerEngine
  private readonly lifecycle: HostAgentLifecycle
  private readonly taskBridge: HostTaskBridge
  private readonly queues: HostAgentQueueOrchestrator
  private readonly idleCompressor: HostIdleCompressor; private readonly postTurnCompression: HostPostTurnCompressionController; private readonly shadowSummary: HostShadowSummaryController; private readonly taskRecycler: TaskAutoRecycler
  private readonly turnLocks = new KeyedLock()
  private readonly turnStates = new Map<string, HostAgentTurnState>()
  private readonly activeAborts = new Map<string, AbortController>(); private readonly decisionGuard = new InFlightDecisionEventGuard()
  private readonly retryCancels = new HostTurnRetryCancels(); private readonly toolContractHealth = new ToolContractRouteHealthTracker()
  private readonly failedTurns: FailedHostTurnStore
  private readonly pendingSeqs = new HostPendingSeqs()
  private readonly eventAutonomyBudget: EventAutonomyBudgetTracker
  private readonly chatSummaryTracker = new ChatSummaryChangeTracker()
  private readonly stateBroadcaster: CoalescedBroadcaster
  private abortGeneration = 0
  private activeTurnPromise: Promise<unknown> | null = null; private readonly activeRunPromises = new Set<Promise<unknown>>(); private readonly inflightSends = new Set<Promise<unknown>>()
  private readonly now: () => Date
  private readonly logger: Logger; private readonly botOwnership?: BotTaskOwnershipFilter

  constructor(private readonly options: HostAgentManagerOptions) {
    this.now = options.now ?? (() => new Date())
    this.eventAutonomyBudget = new EventAutonomyBudgetTracker(() => this.now().getTime())
    this.logger = options.logger ?? silentLogger
    const sd = options.stateDir
    this.store = new HostAgentStore(options.brokerRoot, sd ? join(sd, 'agent') : undefined)
    this.memoryStore = new HierarchicalMemoryStore(options.brokerRoot, { now: this.now })
    this.failedTurns = new FailedHostTurnStore(hostId => this.store.dirFor(hostId))
    this.confirmations = new TaskConfirmationStore(options.brokerRoot, sd ? join(sd, 'confirmations') : undefined)
    const botOwnership = options.botContext ? {
      botId: options.botContext.id, botKind: options.botContext.kind, botName: options.botContext.name, selfDeviceId: options.remote?.selfDeviceId ?? options.botContext.hostDeviceId ?? 'local-self',
      ...(options.hostname ? { hostname: options.hostname } : {}), ...(options.listActiveScenarioBotIds ? { listActiveScenarioBotIds: options.listActiveScenarioBotIds } : {}),
    } : undefined; this.botOwnership = botOwnership
    let remoteRef: HostRemoteCoordinator | null = null; let triggersRef: TaskTriggerEngine | null = null
    this.taskBridge = new HostTaskBridge({
      brokerRoot: options.brokerRoot, getChat: options.getChat,
      ...(options.getGit ? { getGit: options.getGit } : {}), ...(options.getScm ? { getScm: options.getScm } : {}), ...(options.getDeliveryAutopilot ? { getDeliveryAutopilot: options.getDeliveryAutopilot } : {}),
      ...(options.onTriggerTaskMonitorRepo ? { onTriggerTaskMonitorRepo: options.onTriggerTaskMonitorRepo } : {}), ...(options.onTriggerTaskMonitorChat ? { onTriggerTaskMonitorChat: options.onTriggerTaskMonitorChat } : {}), logger: this.logger,
      listManagedProjects: options.listManagedProjects, confirmations: this.confirmations,
      countActiveTriggers: () => countActiveTriggers(triggersRef),
      ...(options.isIgnoredChat ? { isIgnoredChat: options.isIgnoredChat } : {}),
      getExtraActiveChatIds: () => remoteRef?.trackedRemoteChatIds() ?? new Set<string>(),
      checkArchiveOwnership: (meta, origin, actorDeviceId) => remoteRef?.ownerGuard.checkArchiveOwnership(meta, origin, actorDeviceId) ?? { allowed: true }, getAutoRecycleAt: cid => this.taskRecycler?.getAutoRecycleAt(cid), getRecycleBlockedReason: cid => this.taskRecycler?.getBlockedReason(cid), readArchiveDigests: () => this.store.readArchiveDigests(DEVICE_HOST_ID),
      ...(options.botContext?.getDefaultEngine !== undefined ? { getDefaultEngine: options.botContext.getDefaultEngine } : {}), ...(options.remote?.getSelfSummary !== undefined ? { getSelfDeviceSummary: options.remote.getSelfSummary } : {}),
      ...(botOwnership !== undefined ? { botOwnership } : {}), ...(options.sharedBoardCache !== undefined ? { sharedBoardCache: options.sharedBoardCache } : {}), now: this.now,
    })
    this.stateBroadcaster = new CoalescedBroadcaster(() => this.broadcastDeviceStateNow(), options.broadcastDebounceMs, () => this.now().getTime())
    this.remote = createRemoteCoordinatorForManager({
      brokerRoot: options.brokerRoot, ...(sd ? { stateDir: sd } : {}), hostname: options.hostname ?? 'local', store: this.store, taskBridge: this.taskBridge, confirmations: this.confirmations, listManagedProjects: options.listManagedProjects,
      publishControlEvent: ev => this.publishControlEvent(ev), broadcastDeviceState: () => this.broadcastDeviceState(),
      ensureDeviceWorkspace: () => ensureDeviceWorkspace(options.brokerRoot, options.getGit?.()),
      registerProject: input => registerManagedProject({ brokerRoot: options.brokerRoot, ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}), ...(options.extraAllowedProjectRoots !== undefined ? { extraAllowedRoots: options.extraAllowedProjectRoots } : {}), store: this.store, ...(options.localProjects !== undefined ? { localProjects: options.localProjects } : {}), ...(options.getGit?.() !== undefined ? { git: options.getGit()! } : {}), now: this.now, onRegistered: () => { this.taskBridge.invalidateProjectVcsCache(); return this.broadcastDeviceState() } }, input),
      ...(botOwnership ? { taskOwnershipFilter: botOwnership } : {}), ...(options.remote ? { remote: options.remote } : {}), now: this.now, logger: this.logger,
    })
    remoteRef = this.remote
    this.eventBus = new HostEventBus({
      ...(options.eventCoalesceWindowMs !== undefined ? { coalesceWindowMs: options.eventCoalesceWindowMs } : {}),
      isBusy: hostId =>
        this.turnStates.get(hostId) === 'running' ||
        (hostId === DEVICE_HOST_ID && this.queues.isBusy(DEVICE_HOST_SCOPE)),
      now: () => this.now().getTime(),
      logger: this.logger,
      onFlush: batch => this.handleEventBatch(batch),
    })
    this.queues = new HostAgentQueueOrchestrator({
      emit: (id, s, ev) => this.emit(id, s, ev),
      appendUserEntry: (_s, text, attachments, replyTo) => appendDeviceQueueUserEntry(this.helperDeps(), text, attachments, replyTo),
      appendAssistantSegment: (_s, segment) => appendDeviceAssistantSegment(this.helperDeps(), segment),
      launchUserTurn: (_s, text, seq, attachments, replyTo) => { this.pendingSeqs.add(DEVICE_HOST_ID, seq); this.fireUserTurn(text, seq, attachments, replyTo) },
      isStopped: () => this.stopped,
      isDraining: () => this.lifecycle.draining, deferPendingTurn: (_s, text, seq, attachments) => this.lifecycle.deferPending({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', currentSeq: seq, payloadText: text, ...(attachments && attachments.length > 0 ? { attachments: [...attachments] } : {}), enqueuedAt: this.now().toISOString() }),
      logWarning: message => this.logger.warn(message),
    })
    this.lifecycle = new HostAgentLifecycle({
      brokerRoot: options.brokerRoot,
      ...(sd !== undefined ? { checkpointBaseDir: join(sd, 'agent') } : {}),
      eventBus: this.eventBus,
      now: this.now,
      logger: this.logger,
      isManagedScope: scope => scope.kind === 'device' || this.isManagedProject(scope.projectPath),
      isLlmConfigPendingSync: () => this.options.isLlmConfigPendingSync?.() ?? false,
      readAllTranscript: hostId => this.store.readAllTranscript(hostId),
      registerPendingSeqs: (id, seqs) => { for (const seq of seqs) this.pendingSeqs.add(id, seq) },
      clearPendingSeqs: (id, seqs) => { for (const seq of seqs) this.pendingSeqs.remove(id, seq) },
      appendExhaustedRecovery: async (cp, text) => {
        const meta = this.ensureDeviceMeta()
        const entry = this.store.appendTranscriptEntry(meta, { at: this.now().toISOString(), kind: 'assistant', text, ...(cp.toolCalls.length > 0 ? { toolCalls: cp.toolCalls } : {}), origin: cp.origin })
        this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'entry_appended', entry })
        this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'summary_updated', summary: await this.buildSummary(meta) })
      },
      resumeInterruptedTurn: async cp => { await this.runTurn({ origin: cp.origin, payloadText: cp.payloadText, currentSeq: cp.currentSeq, ...(cp.attachments && cp.attachments.length > 0 ? { attachments: cp.attachments } : {}), resumeFrom: cp }) },
      runPendingTurn: async p => { await this.runTurn({ origin: p.origin, payloadText: p.payloadText, currentSeq: p.currentSeq, ...(p.attachments && p.attachments.length > 0 ? { attachments: p.attachments } : {}) }) },
      republishEvent: ev => this.publishControlEvent(ev),
      getActivePromises: () => [...this.inflightSends, ...this.activeRunPromises],
      abortAllActive: () => { for (const ctrl of this.activeAborts.values()) ctrl.abort() },
      onFlushQueuesForDrain: () => {
        for (const entry of this.queues.drainPendingForShutdown(DEVICE_HOST_SCOPE)) {
          const seq = appendDeviceQueueUserEntry(this.helperDeps(), entry.text, entry.attachments, entry.replyTo)
          this.lifecycle.deferPending({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', currentSeq: seq, payloadText: entry.text, ...(entry.attachments && entry.attachments.length > 0 ? { attachments: [...entry.attachments] } : {}), enqueuedAt: this.now().toISOString() })
        }
      },
      onFinalizeStop: () => { this.activeAborts.clear(); this.pendingSeqs.clear(); this.queues.clearAll(); this.chatSummaryTracker.clear() },
    })
    this.checkpoints = this.lifecycle.checkpoints
    this.postTurnCompression = new HostPostTurnCompressionController({ isCancelled: priority => this.stopped || this.lifecycle.draining || (priority !== 'hard_budget' && this.isHostBusy()), onSettled: () => { if (!this.stopped && !this.lifecycle.draining && !this.isHostBusy()) this.idleCompressor.schedule() } })
    this.shadowSummary = new HostShadowSummaryController({ isCancelled: () => this.stopped || this.lifecycle.draining })
    this.idleCompressor = new HostIdleCompressor({ ...this.helperDeps(), brokerRoot: options.brokerRoot, ...(options.resolveDreamLlmRoute !== undefined ? { resolveDreamLlmRoute: options.resolveDreamLlmRoute } : {}), ...(options.onBotMemoryMutated !== undefined ? { onBotMemoryMutated: options.onBotMemoryMutated } : {}), ...(options.getTelemetryRoutingContext !== undefined ? { getTelemetryRoutingContext: options.getTelemetryRoutingContext } : {}), isStopped: () => this.stopped, isDraining: () => this.lifecycle.draining, isBusy: () => this.isHostBusy() || this.postTurnCompression.isRunning(), logger: this.logger }, options.idleCompression)
    this.taskRecycler = new TaskAutoRecycler({ ...this.helperDeps(), brokerRoot: options.brokerRoot, isManagedProject: p => this.isManagedTaskProject(p), ...(botOwnership !== undefined ? { isOwnedTask: meta => matchesAutoRecycleOwner(meta, botOwnership) } : {}), ...(options.isIgnoredChat ? { isIgnoredChat: options.isIgnoredChat } : {}), hasActiveTriggers: cid => triggersRef?.store.listAll().some(t => isActiveTriggerStatus(t.status) && triggerInvolvesChatId(t, cid)) ?? false, isActiveMissionStageTask: cid => this.options.getMissionService?.()?.isStageTask(cid) === true, isStopped: () => this.stopped, isDraining: () => this.lifecycle.draining, isTaskActivelyRunning: cid => this.taskBridge.isTaskActivelyRunning(cid), archiveTask: (cid, sc, f, o) => this.taskBridge.archiveTask(cid, sc, f, o), buildStateBoard: sc => this.remote.buildEnrichedBoard(sc), onScheduleChanged: cid => { this.taskBridge.invalidateStateBoardCache(); this.options.getChat()?.invalidateChatSummary?.(cid); this.broadcastDeviceState() }, onAutoArchived: () => this.idleCompressor.notifySilentDreamActivity('auto_archive'), logger: this.logger }, { ...(options.cronAutoRecycleGraceMs !== undefined ? { idleGraceMs: options.cronAutoRecycleGraceMs } : {}), ...(options.taskAutoRecycleStageDoneGraceMs !== undefined ? { stageDoneGraceMs: options.taskAutoRecycleStageDoneGraceMs } : {}) })
    this.triggers = createTriggerEngineForManager({
      brokerRoot: options.brokerRoot, ...(sd !== undefined ? { stateDir: sd } : {}),
      getBackend: () => this.buildToolsBackend(),
      getNodeVersion: nodeId => resolveNodeVersionFromRemote(options.remote, nodeId) ?? (nodeId === undefined || nodeId === this.remote.selfDeviceId ? (options.brokerVersion ?? null) : null),
      onRemoteTargetReferenced: target => {
        if (target.deviceId !== this.remote.selfDeviceId) this.remote.tracker.track({ deviceId: target.deviceId, chatId: target.chatId, projectPath: target.projectPath || '/', title: target.title || target.chatId, relation: 'watched' })
      },
      onRemoteTargetReleased: target => { if (target.deviceId !== this.remote.selfDeviceId) this.remote.tracker.untrackWatched(target.deviceId, target.chatId) },
      publishWakeControlEvent: ev => this.publishControlEvent(ev),
      onChanged: triggers => { this.taskBridge.invalidateStateBoardCache(); this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'triggers_changed', triggers: triggers.slice(0, 200) }) },
      now: this.now, logger: this.logger,
    }); triggersRef = this.triggers
  }

  private get stopped(): boolean { return this.lifecycle.stopped }
  private isHostBusy(): boolean { return this.turnStates.get(DEVICE_HOST_ID) === 'running' || this.activeTurnPromise !== null || this.activeRunPromises.size > 0 || this.inflightSends.size > 0 || this.pendingSeqs.has(DEVICE_HOST_ID) || this.queues.isBusy(DEVICE_HOST_SCOPE) || this.queues.hasPending(DEVICE_HOST_SCOPE) }
  isBusy(): boolean { return this.isHostBusy() }
  activeTurnCount(): number { return this.activeRunPromises.size + this.inflightSends.size }
  isDraining(): boolean { return this.lifecycle.draining }
  start(): void { this.lifecycle.start(); this.triggers.start(); void this.taskRecycler.scanPendingOnStart().catch(() => undefined); this.idleCompressor.scheduleStartupReconcile() }
  attachRemotePool(): void { this.remote.tracker.ensureAttached() }
  onAgentConfigApplied(): void { this.lifecycle.onAgentConfigApplied() }
  recoverPending(): Promise<number> { return this.lifecycle.recoverPending() }
  private cancelBackgroundCompression(): void { this.idleCompressor.cancel(); this.postTurnCompression.cancel(); this.shadowSummary.cancel() }
  private cancelBackgroundForNewTurn(): void { this.idleCompressor.cancel(); this.postTurnCompression.cancelIfNormal() }
  beginDrain(reason: 'broker_updating' | 'broker_restarting' = 'broker_restarting'): void { this.cancelBackgroundCompression(); this.taskRecycler.stop(); this.lifecycle.beginDrain(reason) }
  drainAndStop(opts: HostAgentDrainOptions): Promise<void> { this.stateBroadcaster.stop(); this.idleCompressor.stop(); this.postTurnCompression.cancel(); this.shadowSummary.cancel(); this.taskRecycler.stop(); cancelDeviceWorkspaceWarmup(this.options.brokerRoot); return Promise.all([this.lifecycle.drainAndStop(opts), this.postTurnCompression.waitForIdle(), this.shadowSummary.waitForIdle(), waitForDeviceWorkspaceWarmup(this.options.brokerRoot)]).then(() => undefined) }
  invalidateStateBoardCache(): void { this.taskBridge.invalidateStateBoardCache() }; notifyBoardMutated(): void { if (this.stopped) return; this.taskBridge.invalidateStateBoardCache(); void this.broadcastDeviceState().catch(() => undefined) }
  invalidateProjectVcsCache(projectPath?: string): void { this.taskBridge.invalidateProjectVcsCache(projectPath) }

  private emit(hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent): void { this.options.publishEvent({ hostId, scope, event }) }
  private isManagedProject(projectPath: string): boolean { const norm = normalizeProjectPath(projectPath); return this.options.listManagedProjects().some(p => areProjectPathsEqual(normalizeProjectPath(p), norm)) }
  private isManagedTaskProject(projectPath: string): boolean { const selfBotId = this.options.botContext?.id; return this.isManagedProject(projectPath) || areProjectPathsEqual(normalizeProjectPath(projectPath), deviceWorkspacePathFor(this.options.brokerRoot)) || (selfBotId !== undefined && matchSafeBotUiWorkspacePath(this.options.brokerRoot, projectPath, selfBotId) !== null) }
  private assertManagedScope(scope: HostAgentScope): HostAgentScope {
    if (scope.kind === 'device') return DEVICE_HOST_SCOPE
    const norm = normalizeProjectPath(scope.projectPath)
    if (!this.isManagedProject(norm)) throw new Error(`项目路径 "${norm}" 不在当前设备已托管项目白名单中`)
    return { kind: 'project', projectPath: norm }
  }
  private projectFilterFor(scope: HostAgentScope): string | undefined { return scope.kind === 'project' ? normalizeProjectPath(scope.projectPath) : undefined }
  private ensureDeviceMeta(): HostAgentMetaRecord { return this.store.ensureMeta(DEVICE_HOST_SCOPE, this.now().toISOString(), this.options.hostname) }
  private buildSummary(meta: HostAgentMetaRecord, existingBoard?: HostAgentStateBoard, projectFilter?: string): Promise<HostAgentSummary> { return buildDeviceHostSummary(this.helperDeps(), meta, existingBoard, projectFilter) }

  /** 单机单 Host Agent：仅返回本设备唯一 device:self 实例。 */
  async listAgents(): Promise<HostAgentListResponse> {
    return { agents: [await this.buildSummary(this.ensureDeviceMeta())], models: this.options.listLlmModels() }
  }

  async getAgent(scopeInput: HostAgentScope): Promise<HostAgentGetResponse> {
    const filter = this.projectFilterFor(this.assertManagedScope(scopeInput))
    const meta = this.ensureDeviceMeta(); const board = await this.remote.buildEnrichedBoard(DEVICE_HOST_SCOPE, filter)
    const memory = filter !== undefined ? this.memoryStore.readIndex({ kind: 'project', projectPath: filter })
      : this.options.botContext !== undefined ? this.memoryStore.readIndex({ kind: 'bot', botId: this.options.botContext.id })
        : this.memoryStore.readIndex({ kind: 'global' })
    const projectMemories = Object.fromEntries(this.options.listManagedProjects().map(p => [normalizeProjectPath(p), this.memoryStore.readIndex({ kind: 'project', projectPath: normalizeProjectPath(p) })] as const).filter(([, idx]) => idx.length > 0))
    return { summary: await this.buildSummary(meta, board, filter), board, memory, projectMemories, models: this.options.listLlmModels() }
  }

  async configureAgent(input: { scope: HostAgentScope; modelSelection?: HostAgentModelSelection; memory?: string; memoryTarget?: HostAgentScope }): Promise<HostAgentConfigureResponse> {
    const callerScope = this.assertManagedScope(input.scope)
    const effectiveMemTarget = input.memoryTarget !== undefined ? this.assertManagedScope(input.memoryTarget) : callerScope
    const prevSelection = this.store.readMeta(DEVICE_HOST_ID)?.modelSelection
    if (effectiveModelChanged(this.options.resolveLlmRoute, prevSelection, input.modelSelection)) { this.retryCancels.cancel(DEVICE_HOST_ID); this.store.resetTokenCalibration(DEVICE_HOST_ID, this.now().toISOString()) }
    return configureDeviceHost(this.helperDeps(), {
      effectiveMemTarget,
      ...(input.modelSelection !== undefined ? { modelSelection: input.modelSelection } : {}),
      ...(input.memory !== undefined ? { memory: input.memory } : {}),
    })
  }

  async subscribeAgent(scopeInput: HostAgentScope, fromSeq?: number): Promise<HostAgentSubscribeResponse> {
    const filter = this.projectFilterFor(this.assertManagedScope(scopeInput))
    const meta = this.ensureDeviceMeta(); const board = await this.remote.buildEnrichedBoard(DEVICE_HOST_SCOPE, filter)
    const minAfterSeq = meta.contextStartSeq ?? 0
    const page = fromSeq !== undefined
      ? this.store.readTranscriptPage(DEVICE_HOST_ID, { afterSeq: Math.max(fromSeq, minAfterSeq), minAfterSeq, limit: 200 })
      : this.store.readTranscriptPage(DEVICE_HOST_ID, { minAfterSeq, limit: 30 })
    return { hostId: DEVICE_HOST_ID, summary: await this.buildSummary(meta, board, filter), board, entries: page.entries, hasMore: page.hasMore, queue: this.queues.snapshot(DEVICE_HOST_SCOPE) }
  }

  async getHistory(scopeInput: HostAgentScope, beforeSeqOrOptions?: number | { beforeSeq?: number; aroundSeq?: number; limit?: number }, limit?: number): Promise<HostAgentHistoryResponse> {
    this.assertManagedScope(scopeInput); const meta = this.ensureDeviceMeta()
    const options = typeof beforeSeqOrOptions === 'object' && beforeSeqOrOptions !== null
      ? beforeSeqOrOptions
      : { ...(beforeSeqOrOptions !== undefined ? { beforeSeq: beforeSeqOrOptions } : {}), ...(limit !== undefined ? { limit } : {}) }
    const page = this.store.readTranscriptPage(DEVICE_HOST_ID, { ...options, minAfterSeq: meta.contextStartSeq ?? 0 })
    return { hostId: DEVICE_HOST_ID, entries: page.entries, hasMore: page.hasMore }
  }

  private trackInflightSend<T>(fn: () => Promise<T>): Promise<T> { const p = fn(); this.inflightSends.add(p); p.then(() => { this.inflightSends.delete(p) }, () => { this.inflightSends.delete(p) }); return p }
  private async enqueueUserEntry(
    scopeInput: HostAgentScope, text: string, attachments?: readonly ChatAttachment[], replyTo?: HostAgentReplyContext, broadcastReplied = false,
  ): Promise<{ seq: number; validated?: readonly ChatAttachment[] }> {
    this.assertManagedScope(scopeInput)
    const validated = await validateHostAttachments(attachments)
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    const seq = appendDeviceQueueUserEntry(this.helperDeps(), text, validated, replyTo, broadcastReplied)
    this.pendingSeqs.add(DEVICE_HOST_ID, seq)
    return { seq, ...(validated !== undefined ? { validated } : {}) }
  }

  sendUserMessage(scopeInput: HostAgentScope, text: string, attachments?: readonly ChatAttachment[], replyTo?: HostAgentReplyContext, opts?: { isRemoteDelegatedTurn?: boolean; delegationContext?: DelegatedTurnContext; onCompleted?: (res: { ok: boolean; text: string; createdTasks?: DelegatedCreatedTask[] }) => void }): Promise<HostAgentSendResponse> {
    return this.trackInflightSend(async () => {
      if (this.stopped) throw new Error('HostAgentManager 已停止')
      this.cancelBackgroundForNewTurn()
      const { seq, validated } = await this.enqueueUserEntry(scopeInput, text, attachments, replyTo, true)
      if (this.lifecycle.draining) {
        this.pendingSeqs.remove(DEVICE_HOST_ID, seq)
        this.lifecycle.deferPending({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', currentSeq: seq, payloadText: text, ...(validated && validated.length > 0 ? { attachments: [...validated] } : {}), enqueuedAt: this.now().toISOString() })
        return { hostId: DEVICE_HOST_ID, acceptedSeq: seq }
      }
      this.fireUserTurn(text, seq, validated, replyTo, opts)
      return { hostId: DEVICE_HOST_ID, acceptedSeq: seq }
    })
  }

  /** 同步执行一轮用户对话并返回结构化结果（供集成测试与内部调用使用）。 */
  async sendUserMessageAndWait(scopeInput: HostAgentScope, text: string, parentSignal?: AbortSignal, attachments?: readonly ChatAttachment[], replyTo?: HostAgentReplyContext, opts?: { isRemoteDelegatedTurn?: boolean; delegationContext?: DelegatedTurnContext }): Promise<{ ok: boolean; text: string; createdTasks?: DelegatedCreatedTask[] }> {
    if (this.stopped) return { ok: false, text: 'HostAgentManager 已停止' }
    if (parentSignal?.aborted) return { ok: false, text: '（已中止）' }
    this.cancelBackgroundForNewTurn()
    const prepared = await this.trackInflightSend(async () => (this.stopped ? null : this.enqueueUserEntry(scopeInput, text, attachments, replyTo, false)))
    if (prepared === null || this.stopped) return { ok: false, text: 'HostAgentManager 已停止' }
    const { seq, validated } = prepared
    if (this.lifecycle.draining && parentSignal === undefined) {
      this.pendingSeqs.remove(DEVICE_HOST_ID, seq); this.lifecycle.deferPending({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: 'user', currentSeq: seq, payloadText: text, ...(validated && validated.length > 0 ? { attachments: [...validated] } : {}), enqueuedAt: this.now().toISOString() })
      return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行' }
    }
    return this.runTurn({ origin: 'user', payloadText: text, currentSeq: seq, ...(parentSignal !== undefined ? { parentSignal } : {}), ...(validated !== undefined ? { attachments: validated } : {}), ...(replyTo !== undefined ? { replyTo } : {}), ...(opts?.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}), ...(opts?.delegationContext !== undefined ? { delegationContext: opts.delegationContext } : {}) })
  }

  private fireUserTurn(text: string, seq: number, attachments?: readonly ChatAttachment[], replyTo?: HostAgentReplyContext, opts?: { isRemoteDelegatedTurn?: boolean; delegationContext?: DelegatedTurnContext; onCompleted?: (res: { ok: boolean; text: string; createdTasks?: DelegatedCreatedTask[] }) => void }): void {
    void this.runTurn({
      origin: 'user', payloadText: text, currentSeq: seq,
      ...(attachments !== undefined && attachments.length > 0 ? { attachments } : {}),
      ...(replyTo !== undefined ? { replyTo } : {}), ...(opts?.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}), ...(opts?.delegationContext !== undefined ? { delegationContext: opts.delegationContext } : {}),
    }).then(res => opts?.onCompleted?.(res)).catch(error => { this.logger.warn(`hostAgent user turn failed (${DEVICE_HOST_ID}): ${String(error)}`); opts?.onCompleted?.({ ok: false, text: error instanceof Error ? error.message : String(error) }) })
  }

  sendUserMessageWithDelivery(scopeInput: HostAgentScope, input: HostSendQueueInput): Promise<HostAgentSendResponse> {
    return this.trackInflightSend(async () => {
      if (this.stopped) throw new Error('HostAgentManager 已停止')
      this.assertManagedScope(scopeInput)
      this.cancelBackgroundForNewTurn()
      const validated = await validateHostAttachments(input.attachments)
      if (this.stopped) throw new Error('HostAgentManager 已停止')
      return this.queues.submit(DEVICE_HOST_SCOPE, { ...input, ...(validated !== undefined ? { attachments: validated } : {}) })
    })
  }

  abortTurn(scopeInput: HostAgentScope): void {
    this.assertManagedScope(scopeInput); this.cancelBackgroundCompression(); this.abortGeneration += 1
    const active = this.activeAborts.get(DEVICE_HOST_ID)
    if (active !== undefined) { active.abort(); return }
    if (this.turnStates.get(DEVICE_HOST_ID) !== 'running') { this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'turn_end', aborted: true }); void this.broadcastDeviceState() }
  }

  async abortTurnAndWait(scopeInput: HostAgentScope, maxWaitMs = 1500): Promise<void> {
    this.abortTurn(scopeInput)
    if (this.activeTurnPromise !== null) await waitWithTimeout(this.activeTurnPromise, maxWaitMs)
  }

  private helperDeps(): ManagerHelperDeps {
    return {
      store: this.store, memoryStore: this.memoryStore, confirmations: this.confirmations,
      taskBridge: this.taskBridge, remote: this.remote,
      buildStateBoard: (s, filter) => this.remote.buildEnrichedBoard(s, filter),
      ensureMeta: () => this.ensureDeviceMeta(), listManagedProjects: this.options.listManagedProjects,
      resolveLlmRoute: sel => this.options.resolveLlmRoute(sel), ...(this.options.resolveDreamLlmRoute !== undefined ? { resolveDreamLlmRoute: sel => this.options.resolveDreamLlmRoute!(sel) } : {}), getTurnState: id => this.turnStates.get(id),
      now: this.now, emit: (id, scope, ev) => this.emit(id, scope, ev),
      buildSummary: (m, b, f) => this.buildSummary(m, b, f), broadcastDeviceState: () => this.broadcastDeviceState(),
      listToolSchemas: () => { const tb = this.buildToolsBackend(); return buildHostControlTools(DEVICE_HOST_SCOPE, this.store, tb, { includeFlowTools: tb.executeFlowTool !== undefined }).map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) },
      ...(this.options.botContext !== undefined ? { botContext: this.options.botContext } : {}), isMissionStageTask: cid => this.options.getMissionService?.()?.isStageTask(cid) === true, ...(this.options.getProxyEnv !== undefined ? { getProxyEnv: this.options.getProxyEnv } : {}), ...(this.options.getScm !== undefined ? { getScm: this.options.getScm } : {}),
      ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
      ...(this.options.streamImpl !== undefined ? { streamImpl: this.options.streamImpl } : {}),
    }
  }

  async retryLastFailedTurn(scopeInput: HostAgentScope): Promise<HostAgentRetryResponse> {
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    this.assertManagedScope(scopeInput); this.ensureDeviceMeta()
    const failed = requireRetryableFailedTurn({ busy: this.turnStates.get(DEVICE_HOST_ID) === 'running' || this.pendingSeqs.has(DEVICE_HOST_ID), failed: this.failedTurns.read(DEVICE_HOST_ID) })
    const excludeFailedSeqs = failed.failedAttemptSeqs ?? [failed.errorSeq]
    this.pendingSeqs.add(DEVICE_HOST_ID, failed.triggerSeq)
    void this.runTurn({ origin: failed.origin, payloadText: failed.payloadText, currentSeq: failed.triggerSeq, excludeFailedSeqs, ...(failed.attachments && failed.attachments.length > 0 ? { attachments: failed.attachments } : {}) }).catch(error => { this.logger.warn(`hostAgent retry turn failed (${DEVICE_HOST_ID}): ${String(error)}`) })
    return { hostId: DEVICE_HOST_ID, retriedSeq: failed.triggerSeq }
  }

  async compressNow(scopeInput: HostAgentScope): Promise<HostAgentCompressResponse> {
    this.assertManagedScope(scopeInput); this.ensureDeviceMeta(); this.cancelBackgroundCompression()
    const res = await this.turnLocks.run(DEVICE_HOST_ID, () => compressDeviceHostContext(this.helperDeps()))
    this.idleCompressor.markEvaluated()
    return res
  }

  async clearContext(scopeInput: HostAgentScope): Promise<HostAgentClearResponse> {
    if (this.stopped) throw new Error('HostAgentManager 已停止')
    this.assertManagedScope(scopeInput); this.cancelBackgroundCompression(); this.retryCancels.cancel(DEVICE_HOST_ID); this.queues.clearScope(DEVICE_HOST_SCOPE)
    if (this.isHostBusy()) await this.abortTurnAndWait(DEVICE_HOST_SCOPE)
    const res = await this.turnLocks.run(DEVICE_HOST_ID, async () => {
      this.cancelBackgroundCompression(); this.retryCancels.cancel(DEVICE_HOST_ID); this.queues.clearScope(DEVICE_HOST_SCOPE); this.pendingSeqs.clear(); this.failedTurns.clear(DEVICE_HOST_ID); this.turnStates.set(DEVICE_HOST_ID, 'idle'); this.checkpoints.clearConversationTurns(DEVICE_HOST_ID, this.now().toISOString())
      captureHostTranscriptBestEffort({ brokerRoot: this.options.brokerRoot, hostDir: this.store.dirFor(DEVICE_HOST_ID), ...(this.options.botContext?.id !== undefined ? { botId: this.options.botContext.id } : this.options.hostBotId !== undefined ? { botId: this.options.hostBotId } : {}), deviceId: this.remote.selfDeviceId, ...(this.options.botContext?.name !== undefined ? { title: this.options.botContext.name } : {}), ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}), now: this.now(), closed: true, sync: true })
      return clearDeviceHostContext(this.helperDeps())
    })
    this.idleCompressor.markEvaluated(); return res
  }

  async dismissConfirmation(chatId: string, targetDeviceId?: string): Promise<HostAgentConfirmationDismissResponse> {
    const dismissed = this.confirmations.resolve(chatId, this.now().toISOString())
    if (targetDeviceId !== undefined && targetDeviceId !== this.remote.selfDeviceId && this.remote.cluster.canDispatchRemoteWrite()) {
      await this.remote.cluster.setRemoteConfirmationState(targetDeviceId, { chatId, state: 'resolved' }).catch(() => undefined)
    }
    if (dismissed) { this.taskBridge.invalidateStateBoardCache(); await this.broadcastDeviceState() }
    return { dismissed }
  }

  private broadcastDeviceState(): Promise<void> { return this.stopped ? Promise.resolve() : this.stateBroadcaster.schedule() }
  private async broadcastDeviceStateNow(): Promise<void> {
    if (this.stopped) return
    const meta = this.ensureDeviceMeta()
    const board = await this.remote.buildEnrichedBoard(DEVICE_HOST_SCOPE)
    this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'state_board', board })
    this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'summary_updated', summary: await this.buildSummary(meta, board) })
  }

  onChatEvent(body: BrokerEvtBody<'chat.event'>): void {
    if (this.stopped) return
    this.taskBridge.invalidateStateBoardCache()
    this.taskRecycler.onChatEvent(body)
    forwardChatEventToDeviceHost({
      ...this.helperDeps(), brokerRoot: this.options.brokerRoot, summaryTracker: this.chatSummaryTracker,
      ...(this.botOwnership !== undefined ? { botOwnership: this.botOwnership } : {}), ...(this.options.isIgnoredChat !== undefined ? { isIgnoredChat: this.options.isIgnoredChat } : {}),
      isManagedProject: p => this.isManagedTaskProject(p),
      publishControlEvent: ev => { notifyTriggersFromControlEvent(this.triggers, ev); if (ev.triggerOnly !== true) this.eventBus.publish(ev) },
      onDecisionResolved: info => { this.decisionGuard.onDecisionResolved(info) },
    }, body)
  }

  onTaskRemoteStatus(chatId: string, status: TaskRemoteStatus): void {
    if (this.stopped) return
    this.taskBridge.invalidateStateBoardCache(); notifyTriggersFromRemoteStatus(this.triggers, chatId, status)
    forwardRemoteStatusToDeviceHost({
      ...this.helperDeps(), ...(this.botOwnership !== undefined ? { botOwnership: this.botOwnership } : {}), isManagedProject: p => this.isManagedTaskProject(p),
      publishControlEvent: ev => { notifyTriggersFromControlEvent(this.triggers, ev); if (ev.triggerOnly !== true) this.eventBus.publish(ev) },
      ...(this.options.onCronEventTrigger !== undefined ? { onCronEventTrigger: this.options.onCronEventTrigger } : {}),
    }, chatId, status)
  }
  onTaskArchived(chatId: string): void { if (this.stopped) return; this.taskRecycler.cancel(chatId); this.notifyBoardMutated(); notifyTriggerArchived(this.triggers, chatId); this.idleCompressor.notifySilentDreamActivity('task_terminal') }
  onTaskStalled(notice: TaskStalledNotice): void {
    if (this.stopped) return
    this.taskBridge.invalidateStateBoardCache()
    const ev = buildTaskStalledControlEvent(notice)
    if (this.botOwnership === undefined || shouldTaskWakeBot(ev.orchestrator, this.botOwnership)) this.publishControlEvent(ev)
    void this.broadcastDeviceState().catch(() => undefined)
  }
  onTaskCopyApplied(chatId: string): void { if (this.stopped) return; this.notifyBoardMutated(); notifyTriggerCopyApplied(this.triggers, chatId) }
  broadcastFlowsChanged(flows: ScenarioFlow[]): void { this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'flows_changed', flows }) }
  getTaskBridge(): HostTaskBridge { return this.taskBridge }; scheduleTaskAutoRecycle(chatId: string, delayOverrideMs?: number): void { this.taskRecycler.schedule(chatId, delayOverrideMs) }; getTaskAutoRecycleAt(chatId: string): string | undefined { return this.taskRecycler.getAutoRecycleAt(chatId) }; onTaskRecyclePolicyChanged(chatId: string, policy: TaskRecyclePolicy): void { if (this.stopped) return; if (policy === 'manual') this.taskRecycler.cancel(chatId); else this.taskRecycler.schedule(chatId); this.taskBridge.invalidateStateBoardCache(); this.broadcastDeviceState() }; recordAutoArchivedTask(input: ExternalAutoArchivedTaskInput): Promise<void> { return this.stopped ? Promise.resolve() : recordExternalAutoArchivedTask({ store: this.store, confirmations: this.confirmations, ensureMeta: () => this.ensureDeviceMeta(), buildStateBoard: sc => this.remote.buildEnrichedBoard(sc), buildSummary: (m, b) => this.buildSummary(m, b), emit: (id, sc, ev) => this.emit(id, sc, ev), invalidateStateBoardCache: () => this.taskBridge.invalidateStateBoardCache(), onAutoArchived: () => this.idleCompressor.notifySilentDreamActivity('auto_archive') }, input) }

  publishControlEvent(event: HostControlEvent): void {
    if (this.stopped) return
    const projectPath = event.projectPath ?? (event.scope.kind === 'project' ? event.scope.projectPath : undefined)
    if (event.deviceId === undefined && projectPath !== undefined && !this.isManagedTaskProject(projectPath)) return
    notifyTriggersFromControlEvent(this.triggers, event)
    if (event.triggerOnly === true) return
    if (this.botOwnership !== undefined && event.deviceId === undefined && event.source.startsWith('task.') && !shouldTaskWakeBot(event.orchestrator, this.botOwnership)) {
      void this.broadcastDeviceState().catch(() => undefined); return
    }
    this.eventBus.publish({ ...event, scope: DEVICE_HOST_SCOPE, ...(projectPath !== undefined ? { projectPath } : {}) })
  }

  private async handleEventBatch(batch: HostEventBatch): Promise<void> {
    if (this.stopped) return
    if (this.lifecycle.draining) { this.lifecycle.deferEvents(batch.hostId, batch.scope, batch.events); return }
    const { wakeEvents, suppressedOnly } = this.remote.filterBatchForLocalWakeup(batch)
    const effectiveBatch = suppressedOnly ? batch : { ...batch, events: wakeEvents }
    const outcome = await processDeviceEventBatch({
      ...this.helperDeps(), logger: this.logger,
      addPendingSeq: (id, seq) => this.pendingSeqs.add(id, seq),
      runEventTurn: async turnInput => { await this.runTurn({ origin: 'event', ...turnInput }) },
    }, effectiveBatch, suppressedOnly)
    if (!outcome.wokeTurn) this.idleCompressor.notifySilentDreamActivity(outcome.autoArchivedCount > 0 ? 'auto_archive' : 'silent_event')
  }

  private buildToolsBackend(hooks?: {
    onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
    onTaskArchived?: (chatId: string) => void
    onTaskSent?: (chatId: string) => void
    delegationContext?: DelegatedTurnContext
    onTaskCreated?: (task: DelegatedCreatedTask) => void
  }): HostToolsBackend {
    const o = this.options
    const selfBotId = o.botContext?.id ?? o.hostBotId ?? STARHIVE_BOT_ID
    return {
      ...buildDeviceToolsBackend({
        ...this.helperDeps(), brokerRoot: o.brokerRoot, localProjects: o.localProjects ?? null,
        ...(o.homeDir !== undefined ? { homeDir: o.homeDir } : {}),
        ...(o.extraAllowedProjectRoots !== undefined ? { extraAllowedProjectRoots: o.extraAllowedProjectRoots } : {}),
        ...(o.getGit !== undefined ? { getGit: o.getGit } : {}),
        ...(o.getWorkspaceAgentConfig !== undefined ? { getWorkspaceAgentConfig: o.getWorkspaceAgentConfig } : {}),
        ...(o.onAgentConfigChanged !== undefined ? { onAgentConfigChanged: o.onAgentConfigChanged } : {}),
        onProjectRegistered: () => { this.taskBridge.invalidateProjectVcsCache(); return this.broadcastDeviceState() },
        ...(o.onBotMemoryMutated !== undefined ? { onBotMemoryMutated: o.onBotMemoryMutated } : {}), ...(o.botContext !== undefined ? { botContext: o.botContext } : {}), ...(o.getBotCollaboration !== undefined ? { getBotCollaboration: o.getBotCollaboration } : {}), ...(o.getMissionService !== undefined ? { getMissionService: o.getMissionService } : {}), ...(o.getFlowToolsContext !== undefined ? { getFlowToolsContext: o.getFlowToolsContext } : {}),
      }, hooks),
      triggers: createTriggerToolsBridge(this.triggers),
      ...(o.getIdeaStore?.() ? { ideas: createHostIdeasBridge({ store: o.getIdeaStore()!, botId: selfBotId, now: () => this.now().getTime() }) } : {}),
      botUi: createHostBotUiBridge({ brokerRoot: o.brokerRoot, ...(o.homeDir !== undefined ? { homeDir: o.homeDir } : {}), botId: selfBotId, selfDeviceId: this.remote.selfDeviceId, taskBridge: this.taskBridge, publishBotEvent: ev => { if (o.publishBotEvent !== undefined) o.publishBotEvent(selfBotId, ev); else this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, ev) }, ...(hooks?.delegationContext !== undefined ? { delegationContext: hooks.delegationContext } : {}), ...(hooks?.onTaskCreated !== undefined ? { onTaskCreated: hooks.onTaskCreated } : {}), now: this.now }),
      eventAutonomy: createHostEventAutonomyBridge({
        brokerRoot: o.brokerRoot,
        deviceWorkspacePath: deviceWorkspacePathFor(o.brokerRoot),
        listManagedProjects: o.listManagedProjects,
        selfBotId,
        getBotAutonomy: () => o.botContext?.getEventAutonomy?.() ?? o.botContext?.eventAutonomy ?? 'l0',
        ...(o.getScm !== undefined ? { getScm: o.getScm } : {}),
        remote: this.remote,
        budgetTracker: this.eventAutonomyBudget,
      }),
    }
  }

  private runTurn(input: { origin: HostTurnOrigin; payloadText: string; currentSeq: number; excludeFailedSeqs?: readonly number[]; parentSignal?: AbortSignal; attachments?: readonly ChatAttachment[]; replyTo?: HostAgentReplyContext; triggerEvents?: readonly HostControlEvent[]; resumeFrom?: HostTurnCheckpoint; isRemoteDelegatedTurn?: boolean; delegationContext?: DelegatedTurnContext }): Promise<{ ok: boolean; text: string; createdTasks?: DelegatedCreatedTask[] }> {
    let selfRef: Promise<unknown> | null = null
    const p = this.executeRunTurn(input, () => { if (selfRef !== null) this.activeRunPromises.delete(selfRef) })
    selfRef = p; this.activeRunPromises.add(p); p.then(() => { this.activeRunPromises.delete(p) }, () => { this.activeRunPromises.delete(p) }); return p
  }
  private async executeRunTurn(input: { origin: HostTurnOrigin; payloadText: string; currentSeq: number; excludeFailedSeqs?: readonly number[]; parentSignal?: AbortSignal; attachments?: readonly ChatAttachment[]; replyTo?: HostAgentReplyContext; triggerEvents?: readonly HostControlEvent[]; resumeFrom?: HostTurnCheckpoint; isRemoteDelegatedTurn?: boolean; delegationContext?: DelegatedTurnContext }, onSettled: () => void): Promise<{ ok: boolean; text: string; createdTasks?: DelegatedCreatedTask[] }> {
    const turnGen = this.abortGeneration; let aborted = false; let ok = false; let deferredCompression: PostTurnCompressionTask | undefined; let shadowTask: ShadowPreSummaryTask | undefined
    this.cancelBackgroundForNewTurn()
    if (input.resumeFrom === undefined && input.parentSignal === undefined) {
      this.lifecycle.trackQueued({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: input.origin, currentSeq: input.currentSeq, payloadText: input.payloadText, ...(input.attachments && input.attachments.length > 0 ? { attachments: [...input.attachments] } : {}), enqueuedAt: this.now().toISOString() })
    }
    this.queues.turnStarted(DEVICE_HOST_SCOPE)
    try {
      const res = await this.turnLocks.run(DEVICE_HOST_ID, async () => {
        this.lifecycle.untrackQueued(DEVICE_HOST_ID, input.currentSeq)
        if (this.postTurnCompression.isRunning()) await this.postTurnCompression.waitForPriorityOrCancel(DEFAULT_HARD_BUDGET_WAIT_MS, input.parentSignal)
        if (this.stopped || this.abortGeneration !== turnGen || input.parentSignal?.aborted) {
          aborted = true
          return { ok: false, text: '（已中止）', aborted: true }
        }
        if (this.lifecycle.draining && input.parentSignal === undefined) {
          this.lifecycle.deferPending({ hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: input.origin, currentSeq: input.currentSeq, payloadText: input.payloadText, ...(input.attachments && input.attachments.length > 0 ? { attachments: [...input.attachments] } : {}), enqueuedAt: this.now().toISOString() })
          return { ok: false, text: 'Broker 正在重启/更新，消息已持久化并将在重启后自动执行', aborted: true }
        }
        const token = this.queues.turnEntered(DEVICE_HOST_SCOPE, input.origin, {
          disallowSteer: input.resumeFrom?.hasExecutedMutation === true,
        })
        let payloadText = input.payloadText
        if (input.origin === 'user') {
          const deferred = this.eventBus.drainDeferred(DEVICE_HOST_ID)
          if (deferred.length > 0) payloadText = `${payloadText}\n\n【期间新到达的后台动态】\n${formatEventBatchSummary(deferred)}`
        }
        const turnPromise = executeHostTurn(
          {
            ...this.helperDeps(),
            isStopped: () => this.stopped,
            isDraining: () => this.lifecycle.draining,
            getShutdownInterruptReason: () => this.lifecycle.shutdownInterruptReason,
            saveCheckpoint: cp => this.lifecycle.saveCheckpoint(cp),
            clearCheckpoint: (id, seq) => this.lifecycle.clearCheckpoint(id, seq),
            deferPendingTurn: rec => this.lifecycle.deferPending(rec),
            buildToolsBackend: hooks => this.buildToolsBackend(hooks),
            setTurnState: (id, st) => this.turnStates.set(id, st),
            getPendingSeqs: id => this.pendingSeqs.get(id),
            clearPendingSeq: (id, seq) => this.pendingSeqs.remove(id, seq),
            drainSteerMessages: (id, seg, proto) => buildDrainedSteerResult(this.queues.drainSteerEntries(id, seg), proto),
            registerAbort: (id, ctrl) => { this.activeAborts.set(id, ctrl); if (input.origin === 'event') this.decisionGuard.begin(input.triggerEvents, ctrl) },
            clearAbort: (id, ctrl) => { if (this.activeAborts.get(id) === ctrl) this.activeAborts.delete(id); this.decisionGuard.end(ctrl) },
            isStaleEventAborted: ctrl => this.decisionGuard.isStaleAborted(ctrl),
            ...(this.options.fetchImpl !== undefined ? { fetchImpl: this.options.fetchImpl } : {}),
            ...(this.options.streamImpl !== undefined ? { streamImpl: this.options.streamImpl } : {}),
            ...(this.options.getProxyEnv !== undefined ? { getProxyEnv: this.options.getProxyEnv } : {}),
            ...(this.options.botContext !== undefined ? { botContext: this.options.botContext } : {}),
            ...this.options.turnRetry,
            registerRetryCancel: (id, ctrl) => this.retryCancels.register(id, ctrl),
            clearRetryCancel: (id, ctrl) => this.retryCancels.clear(id, ctrl),
            recordFailedTurn: (id, record) => this.failedTurns.write(id, record),
            clearFailedTurn: id => this.failedTurns.clear(id),
            resolveTrackedTaskRef: cid => this.remote.resolveTrackedTaskRef(cid), toolContractHealth: this.toolContractHealth, deferPostTurnCompression: true, logger: this.logger,
          },
          {
            hostId: DEVICE_HOST_ID, scope: DEVICE_HOST_SCOPE, origin: input.origin, payloadText, currentSeq: input.currentSeq,
            ...(input.excludeFailedSeqs && input.excludeFailedSeqs.length > 0 ? { excludeFailedSeqs: input.excludeFailedSeqs } : {}),
            ...(input.attachments && input.attachments.length > 0 ? { attachments: input.attachments } : {}),
            ...(input.replyTo ? { replyTo: input.replyTo } : {}),
            ...(input.triggerEvents ? { triggerEvents: input.triggerEvents } : {}),
            ...(input.parentSignal ? { parentSignal: input.parentSignal } : {}),
            ...(input.resumeFrom ? { resumeFrom: input.resumeFrom } : {}),
            ...(input.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
            ...(input.delegationContext !== undefined ? { delegationContext: input.delegationContext } : {}),
          },
        )
        this.activeTurnPromise = turnPromise
        try {
          const out = await turnPromise
          if (out.aborted === true) aborted = true
          if (out.aborted !== true && this.abortGeneration === turnGen && out.postTurnCompression?.priority === 'hard_budget') this.postTurnCompression.schedule(out.postTurnCompression)
          else deferredCompression = out.postTurnCompression
          shadowTask = out.shadowPreSummary
          return out
        } finally {
          this.queues.turnExited(DEVICE_HOST_SCOPE, token)
          if (this.activeTurnPromise === turnPromise) this.activeTurnPromise = null
        }
      }, input.parentSignal !== undefined ? { signal: input.parentSignal } : undefined)
      ok = res.ok
      return { ok: res.ok, text: res.text, ...(res.createdTasks !== undefined ? { createdTasks: res.createdTasks } : {}) }
    } catch (error) {
      if (input.parentSignal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
        aborted = true; return { ok: false, text: '（已中止）' }
      }
      throw error
    } finally {
      this.lifecycle.untrackQueued(DEVICE_HOST_ID, input.currentSeq)
      this.pendingSeqs.remove(DEVICE_HOST_ID, input.currentSeq)
      this.queues.turnFinished(DEVICE_HOST_SCOPE, input.origin, ok)
      onSettled()
      if (!aborted && this.abortGeneration === turnGen && !this.queues.isBusy(DEVICE_HOST_SCOPE)) {
        this.eventBus.notifyIdle(DEVICE_HOST_ID)
        if (deferredCompression !== undefined && !this.isHostBusy()) this.postTurnCompression.schedule(deferredCompression)
        else { if (shadowTask !== undefined) this.shadowSummary.schedule(shadowTask); if (!this.isHostBusy()) this.idleCompressor.schedule() }
        captureHostTranscriptBestEffort({ brokerRoot: this.options.brokerRoot, hostDir: this.store.dirFor(DEVICE_HOST_ID), ...(this.options.botContext?.id !== undefined ? { botId: this.options.botContext.id } : this.options.hostBotId !== undefined ? { botId: this.options.hostBotId } : {}), deviceId: this.remote.selfDeviceId, ...(this.options.botContext?.name !== undefined ? { title: this.options.botContext.name } : {}), ...(this.options.homeDir !== undefined ? { homeDir: this.options.homeDir } : {}), now: this.now() })
      }
    }
  }

  dispatch(op: string, body: Record<string, unknown>, caller?: HostAgentRpcCallerContext): Promise<unknown> {
    if (this.stopped) return Promise.reject(new Error('HostAgentManager 已停止'))
    if (isHostAgentRemoteOp(op)) return this.remote.dispatchRemoteRpc(op, body, caller)
    return dispatchHostAgentRpc({
      listAgents: () => this.listAgents(), getAgent: s => this.getAgent(s), configureAgent: i => this.configureAgent(i),
      subscribeAgent: (s, f) => this.subscribeAgent(s, f), getHistory: (s, o) => this.getHistory(s, o),
      sendUserMessage: (s, t, a, r) => this.sendUserMessage(s, t, a, r), sendUserMessageWithDelivery: (s, i) => this.sendUserMessageWithDelivery(s, i),
      queueEdit: i => { this.assertManagedScope(i.scope); return this.queues.queueEdit(DEVICE_HOST_SCOPE, i) },
      abortTurn: s => this.abortTurnAndWait(s), retryLastFailedTurn: s => this.retryLastFailedTurn(s),
      compressNow: s => this.compressNow(s), clearContext: s => this.clearContext(s), dismissConfirmation: (c, d) => this.dismissConfirmation(c, d),
      emitEvent: (_s, e) => this.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, e),
      listTriggers: i => listScopedTriggers({ brokerRoot: this.options.brokerRoot, selfDeviceId: this.remote.selfDeviceId, triggers: this.triggers, assertManagedScope: s => this.assertManagedScope(s), resolveRemoteTaskMeta: (chatId, deviceId) => { const ref = this.remote.resolveTrackedTaskRef(chatId, deviceId); const hostname = ref?.deviceHostname ?? this.remote.cluster.resolveHostname(deviceId); const projectName = ref?.projectPath && ref.projectPath !== '/' ? ref.projectPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : undefined; return { title: (ref?.title ?? chatId).slice(0, 200), ...(projectName ? { projectName: projectName.slice(0, 128) } : {}), deviceId, ...(hostname ? { deviceHostname: hostname.slice(0, 200) } : {}) } } }, i), cancelTriggers: i => cancelScopedTriggers({ brokerRoot: this.options.brokerRoot, selfDeviceId: this.remote.selfDeviceId, triggers: this.triggers, assertManagedScope: s => this.assertManagedScope(s) }, i),
      memoryInspect: s => inspectMemoryScopes({ store: this.memoryStore, managedProjects: this.options.listManagedProjects(), activeBotIds: this.options.listActiveScenarioBotIds ? [...this.options.listActiveScenarioBotIds()] : [], ...(s !== undefined ? { scope: s } : {}) }),
      memoryReadTopic: (t, slug) => readMemoryTopicForOps(this.memoryStore, t, slug), memoryDeleteTopic: (t, slug) => deleteMemoryTopicForOps(this.memoryStore, t, slug), memoryClearScope: t => clearMemoryScopeForOps(this.memoryStore, t),
    }, op, body)
  }
  stop(): void { this.stateBroadcaster.stop(); this.triggers.stop(); this.idleCompressor.stop(); this.postTurnCompression.cancel(); this.shadowSummary.cancel(); this.taskRecycler.stop(); cancelDeviceWorkspaceWarmup(this.options.brokerRoot); this.remote.stop(); this.lifecycle.stopSync() }
}
