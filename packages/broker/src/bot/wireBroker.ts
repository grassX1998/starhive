import {
  hostBotIdForDevice,
  type BrokerEvtBody,
  type FlowRemoteCheckResponse,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { ChatManager } from '../chat/manager.js'
import { waitForTaskCompletion } from '../cron/scoutRunner.js'
import { createFlowCronCompatBridge } from '../flow/cronCompatBridge.js'
import { ScenarioFlowEngine } from '../flow/engine.js'
import {
  buildAutoDispatchFindingMeta,
  buildFindingTaskPrompt,
  materializeFindingToPlanTask,
  resolveFindingScopeForCreation,
} from '../flow/findingDispatch.js'
import { GitHubIssuePoller } from '../flow/githubIssuePoller.js'
import { GitHubWorkflowRunPoller } from '../flow/githubWorkflowRunPoller.js'
import { ScenarioFlowStore } from '../flow/store.js'
import { isExternalTriggerSource } from '../flow/trustGuard.js'
import type { GitManager } from '../git/runner.js'
import { ensureDeviceWorkspace } from '../hostAgent/deviceWorkspace.js'
import { HostAgentManager, type HostRemoteBridgeOptions } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import type { HostCronBridge } from '../hostAgent/rpcDispatch.js'
import type { SharedStateBoardCache } from '../hostAgent/stateBoardCache.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, normalizeProjectPath } from '../hostAgent/storeHelpers.js'
import type { Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { MissionService } from '../mission/missionService.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import type { ScmManager } from '../scm/manager.js'
import { BotTelemetryRpcHandler } from '../telemetry/botTelemetryRpc.js'
import { TelemetryClusterAggregator } from '../telemetry/clusterAggregator.js'
import { FindingDedupeStore } from '../telemetry/findingDedupeStore.js'
import { TelemetryFindingInboxStore } from '../telemetry/findingInboxStore.js'
import type { TelemetryPhase2RoutingContext } from '../telemetry/phase2Runner.js'
import { captureFlowRunDigest } from '../telemetry/sessionDigest.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotIdeaRpcHandler } from './ideaRpc.js'
import { BotIdeaStore } from './ideaStore.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'
import { StarhiveOnboardingService } from './starhiveTools.js'
import { BotUiProjectDataService } from './uiProjectData.js'
import { BotUiRpcHandler } from './uiRpc.js'
import { BotUiWatcher } from './uiWatcher.js'
import { BotUiWorkspace } from './uiWorkspace.js'

export interface CreateBrokerBotBundleInput {
  root: string
  selfDeviceId: string
  hostname: string
  homeDir?: string
  workspace: WorkspaceRuntime
  getChat: () => ChatManager | null
  git: GitManager
  getScm?: () => ScmManager | null
  getDeliveryAutopilot?: () => DeliveryAutopilot | null
  getMissionService?: () => MissionService | null
  onTriggerTaskMonitorRepo?: (repoRoot: string) => void
  onTriggerTaskMonitorChat?: (chatId: string) => void
  agentConfig: AgentConfigManager | null
  localProjects?: LocalProjectsStore | null
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  getDeviceHostAgent: () => HostAgentManager | null
  getPeerPool: () => HostRemotePeerPool | null
  remote?: HostRemoteBridgeOptions
  sharedBoardCache?: SharedStateBoardCache
  getProxyEnv?: () => Promise<Record<string, string>>
  onFanoutBotEvent?: (body: BrokerEvtBody<'bot.event'>) => boolean
  logger: Logger
}

export interface BrokerBotBundle {
  registry: WorkspaceBotRegistryService
  manager: BotManager
  flowStore: ScenarioFlowStore
  flowEngine: ScenarioFlowEngine
  githubIssuePoller: GitHubIssuePoller
  githubWorkflowRunPoller: GitHubWorkflowRunPoller
  onboarding: StarhiveOnboardingService
  uiWorkspace: BotUiWorkspace
  uiWatcher: BotUiWatcher
  ideaStore: BotIdeaStore
  findingInboxStore: TelemetryFindingInboxStore
  telemetryAggregator: TelemetryClusterAggregator
  telemetryRoutingContext: TelemetryPhase2RoutingContext
  /** 3 天兼容窗口：设备级 Host Agent 的 `hostAgent.cron.*` 薄转发桥。 */
  deviceCronCompatBridge: HostCronBridge
}

/**
 * 为 Broker 装配统一 Scenario Bot 管理器：
 * - 复用 `WorkspaceBotRegistryService` 读取 NS2 `bots.registry` / `bots.tags`；
 * - 为宿主在本节点的 `starhive` / `scenario` Bot 按需创建隔离的 `HostAgentManager` 实例；
 * - 监听 NS2 变更自动清理迁移或归档的 Bot 运行时，并将 `bot.event` 扇出至本地 UI 与已连接管理端 Peer。
 */
export function createBrokerBotBundle(input: CreateBrokerBotBundleInput): BrokerBotBundle {
  const registry = new WorkspaceBotRegistryService(input.workspace)
  const listManaged = (): string[] => (input.localProjects?.list() ?? []).map(p => p.path)
  const listActiveNonHostBots = () =>
    registry.listBots({ includeBuiltinHosts: false, includeArchived: false })
  let flowStoreRef: ScenarioFlowStore | null = null
  let flowEngineRef: ScenarioFlowEngine | null = null
  let ideaStoreRef: BotIdeaStore | null = null

  const manager: BotManager = new BotManager({
    brokerRoot: input.root,
    selfDeviceId: input.selfDeviceId,
    hostname: input.hostname,
    registry,
    getLocalTaskBridge: () => input.getDeviceHostAgent()?.getTaskBridge() ?? null,
    getPeerPool: input.getPeerPool,
    getDeviceHostAgent: input.getDeviceHostAgent,
    publishBotEvent: (botId: string, event: HostAgentStreamEvent) =>
      input.onFanoutBotEvent?.({ botId, event }) ?? false,
    createBotHostAgent: (bot, stateDir, publishBotEvent) =>
      new HostAgentManager({
        brokerRoot: input.root,
        stateDir,
        botContext: {
          id: bot.id,
          kind: bot.kind,
          name: bot.name,
          description: bot.description,
          personaPrompt: bot.personaPrompt,
          hostDeviceId: bot.hostDeviceId,
          scope: bot.scope,
          getBotTags: () => registry.readTagsRecord(),
          getEventAutonomy: () =>
            registry.getBot(bot.id)?.attentionPolicy.eventAutonomy ??
            bot.attentionPolicy.eventAutonomy ??
            'l0',
        },
        onBotMemoryMutated: async mutatedBotId => {
          if (!registry.canWrite()) return
          const bundle = manager.memoryStore.exportBotMemoryBundleV2(mutatedBotId)
          await registry.writeMemorySnapshot(mutatedBotId, bundle).catch(() => undefined)
        },
        getBotCollaboration: () => manager.getCollaborationBridge(),
        listActiveScenarioBotIds: () =>
          new Set(
            registry
              .listBots({ includeBuiltinHosts: false, includeArchived: false })
              .filter(b => b.kind === 'scenario')
              .map(b => b.id),
          ),
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        hostname: input.hostname,
        getChat: input.getChat,
        getGit: () => input.git,
        ...(input.getScm !== undefined ? { getScm: input.getScm } : {}),
        ...(input.getDeliveryAutopilot !== undefined
          ? { getDeliveryAutopilot: input.getDeliveryAutopilot }
          : {}),
        ...(input.getMissionService !== undefined
          ? { getMissionService: input.getMissionService }
          : {}),
        ...(input.onTriggerTaskMonitorRepo !== undefined
          ? { onTriggerTaskMonitorRepo: input.onTriggerTaskMonitorRepo }
          : {}),
        ...(input.onTriggerTaskMonitorChat !== undefined
          ? { onTriggerTaskMonitorChat: input.onTriggerTaskMonitorChat }
          : {}),
        listManagedProjects: listManaged,
        localProjects: input.localProjects ?? null,
        ...(input.getWorkspaceAgentConfig !== undefined
          ? { getWorkspaceAgentConfig: input.getWorkspaceAgentConfig }
          : {}),
        ...(input.onAgentConfigChanged !== undefined
          ? { onAgentConfigChanged: input.onAgentConfigChanged }
          : {}),
        listLlmModels: () => input.agentConfig?.listHostLlmModels() ?? [],
        resolveLlmRoute: selection =>
          input.agentConfig !== null
            ? input.agentConfig.resolveHostLlmRoute(selection)
            : { ok: false, reason: 'Agent 配置服务尚未就绪' },
        resolveDreamLlmRoute: selection =>
          input.agentConfig !== null
            ? (input.agentConfig.resolveDreamLlmRoute?.(selection) ??
              input.agentConfig.resolveHostLlmRoute(selection))
            : { ok: false, reason: 'Agent 配置服务尚未就绪' },
        isLlmConfigPendingSync: () => input.agentConfig?.isPendingInitialSync?.() ?? false,
        publishEvent: body => publishBotEvent(body.event),
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
        ...(input.sharedBoardCache !== undefined ? { sharedBoardCache: input.sharedBoardCache } : {}),
        ...(input.getProxyEnv !== undefined ? { getProxyEnv: input.getProxyEnv } : {}),
        getCronBridge: () =>
          flowStoreRef !== null && flowEngineRef !== null
            ? createFlowCronCompatBridge({
                botId: bot.id,
                selfDeviceId: input.selfDeviceId,
                store: flowStoreRef,
                engine: flowEngineRef,
              })
            : null,
        getFlowToolsContext: () =>
          flowStoreRef !== null && flowEngineRef !== null
            ? {
                botId: bot.id,
                botKind: bot.kind,
                isTrustedNode: input.workspace.isTrusted,
                store: flowStoreRef,
                engine: flowEngineRef,
                listAllBots: () =>
                  registry.listBots({ includeBuiltinHosts: true, includeArchived: false }),
                selfDeviceId: input.selfDeviceId,
                dispatchRemoteFlowRpc: async (targetBot, action, payload) => {
                  const pool = input.getPeerPool()
                  if (pool === null) {
                    throw new Error(`peer pool is unavailable for remote ${action}`)
                  }
                  return pool.request(targetBot.hostDeviceId, 'bot.rpc', {
                    botId: targetBot.id,
                    action,
                    payload,
                  })
                },
              }
            : null,
        onCronEventTrigger: (event, scope) => {
          void flowEngineRef?.emitEvent(event, {
            deviceId: input.selfDeviceId,
            ...(scope.kind === 'project' ? { projectPath: scope.projectPath } : {}),
          })
        },
        onIdeaPromoted: (promotedBotId, ideaId, link) =>
          ideaStoreRef?.markPromoted(promotedBotId, ideaId, link) ?? Promise.resolve(null),
        logger: input.logger,
      }),
  })

  const flowStore = new ScenarioFlowStore({
    brokerRoot: input.root,
    getBotStateDir: botId => manager.store.dirFor(botId),
    workspace: input.workspace,
    onFlowsChanged: (botId, flows) => {
      flowEngine.pruneMetricStates(botId, flows)
      const bot = registry.getBot(botId)
      if (bot === undefined || bot.archived === true || bot.hostDeviceId !== input.selfDeviceId) return
      try {
        manager.getOrCreateRuntime(botId).broadcastFlowsChanged(flows)
      } catch {
        // Bot 运行时暂未就绪时忽略广播
      }
    },
  })
  const findingDedupeStore = new FindingDedupeStore(input.root)
  const flowEngine = new ScenarioFlowEngine({
    selfDeviceId: input.selfDeviceId,
    store: flowStore,
    findingDedupeStore,
    listHostedBots: () => manager.listHostedBots(),
    listActiveNonHostBots,
    getBot: botId => registry.getBot(botId),
    getTags: () => registry.readTagsRecord(),
    listKnownDeviceIds: () =>
      input.workspace
        .listMembers()
        .filter(m => !m.revoked)
        .map(m => m.deviceId),
    listDeviceProjects: deviceId =>
      deviceId === input.selfDeviceId
        ? listManaged()
        : input.getDeviceHostAgent()?.remote.cluster.getCachedDeviceProjects(deviceId) ?? [],
    dispatchTask: taskInput => manager.dispatchTask(taskInput),
    inspectProjectVcsKind: async projectPath =>
      (await input.git.inspectDirectory?.(projectPath).catch(() => null))?.vcsKind ?? null,
    waitForTaskCompletion: async ({ deviceId, chatId, timeoutMs, signal }) => {
      if (deviceId !== input.selfDeviceId) {
        return { finalAssistantText: '', timedOut: false, aborted: false }
      }
      return waitForTaskCompletion({
        brokerRoot: input.root,
        chatId,
        timeoutMs,
        signal,
      })
    },
    onFindingToPlanTask: async ({ bot, flow, run, finding, triggerContext }) => {
      const runtime = manager.getOrCreateRuntime(bot.id)
      const managedSet = new Set(listManaged().map(normalizeProjectPath))
      const baseScope =
        finding.projectPath !== undefined
          ? ({ kind: 'project', projectPath: finding.projectPath } as const)
          : DEVICE_HOST_SCOPE
      const resolvedScope = await resolveFindingScopeForCreation(
        input.root,
        baseScope,
        finding.evidenceRefs,
        managedSet.size > 0 ? proj => managedSet.has(normalizeProjectPath(proj)) : undefined,
      )
      const targetProjectPath =
        resolvedScope.kind === 'project'
          ? resolvedScope.projectPath
          : await ensureDeviceWorkspace(input.root, input.git)
      const isExternal = isExternalTriggerSource(run.triggerSource, triggerContext ?? run)
      const res = await materializeFindingToPlanTask({
        brokerRoot: input.root,
        projectPath: targetProjectPath,
        finding,
        dedupeStore: findingDedupeStore,
        createTask: taskInput => runtime.getTaskBridge().createTask(taskInput),
        confirmations: runtime.confirmations,
        sourceFlowId: flow.id,
        ...(finding.sourceChatId !== undefined ? { sourceScoutChatId: finding.sourceChatId } : {}),
        sourceLabel: `Flow「${flow.name}」`,
        ...(run.trustTier !== undefined ? { trustTier: run.trustTier } : {}),
        ...(run.taintSources !== undefined && run.taintSources.length > 0
          ? { taintSources: run.taintSources }
          : {}),
        ...(isExternal ? { triggerOrigin: 'external' as const } : {}),
      })
      if (res.skipped !== false) return null
      runtime.invalidateStateBoardCache()
      return { chatId: res.chatId, reused: res.reused, projectPath: res.projectPath }
    },
    onAutoDispatchFinding: async ({ bot, flow, run, finding, deliveryOverride }) => {
      const runtime = manager.getOrCreateRuntime(bot.id)
      const managedSet = new Set(listManaged().map(normalizeProjectPath))
      const baseScope =
        finding.projectPath !== undefined
          ? ({ kind: 'project', projectPath: finding.projectPath } as const)
          : DEVICE_HOST_SCOPE
      const resolvedScope = await resolveFindingScopeForCreation(
        input.root,
        baseScope,
        finding.evidenceRefs,
        managedSet.size > 0 ? proj => managedSet.has(normalizeProjectPath(proj)) : undefined,
      )
      const targetProjectPath =
        resolvedScope.kind === 'project'
          ? resolvedScope.projectPath
          : await ensureDeviceWorkspace(input.root, input.git)
      const created = await runtime.getTaskBridge().createTask({
        projectPath: targetProjectPath,
        title: finding.title,
        prompt: buildFindingTaskPrompt(finding, {
          mode: 'execute',
          sourceLabel: `Flow「${flow.name}」auto_if_trusted`,
          sourceFlowId: flow.id,
        }),
        ...(finding.suggestedEngine !== undefined ? { engine: finding.suggestedEngine } : {}),
        workspaceMode: 'auto',
        taskIntent: 'execute',
        notifyOn: 'terminal',
        findingMeta: buildAutoDispatchFindingMeta(finding, flow.id),
        ...(deliveryOverride !== undefined ? { deliveryOverride } : {}),
        ...(isExternalTriggerSource(run.triggerSource, run) ? { triggerOrigin: 'external' as const } : {}),
      })
      return { taskChatId: created.chatId }
    },
    onNotify: ({ bot, flow, run }) => {
      try {
        const runtime = manager.getOrCreateRuntime(bot.id)
        const prefix = run.triggerSource === 'manual' ? '[手动触发] ' : ''
        const durationNote =
          typeof run.durationMs === 'number' && run.durationMs > 0
            ? `（耗时 ${Math.max(1, Math.round(run.durationMs / 1000))}s）`
            : ''
        const planNote =
          run.createdPlanTaskIds !== undefined && run.createdPlanTaskIds.length > 0
            ? `；沉淀 ${run.createdPlanTaskIds.length} 个待审 Plan Task`
            : ''
        const autoNote =
          run.autoDispatchedTaskIds !== undefined && run.autoDispatchedTaskIds.length > 0
            ? `；已自动派发 ${run.autoDispatchedTaskIds.length} 个执行 Task`
            : ''
        const baseSummary = run.summary ?? `Flow「${flow.name}」执行结束（${run.status}）`
        runtime.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: run.status === 'failed' || run.status === 'timed_out' ? 'cron.failed' : 'cron.reported',
          summary: `${prefix}${baseSummary}${durationNote}${planNote}${autoNote}`,
          dedupeKey: `flow:${flow.id}:${run.runId}`,
          at: run.finishedAt ?? new Date().toISOString(),
        })
      } catch {
        // 忽略暂未就绪的 Bot 运行时
      }
    },
    onSilentDigest: ({ bot, flow, run }) => {
      try {
        const runtime = manager.getOrCreateRuntime(bot.id)
        runtime.store.appendArchiveDigest(DEVICE_HOST_ID, {
          at: run.finishedAt ?? new Date().toISOString(),
          kind: 'cron',
          refId: flow.id,
          line: `[Flow 静默] ${flow.name}: ${(run.summary ?? run.status).slice(0, 200)}`,
        })
      } catch {
        // 忽略暂未就绪的 Bot 运行时
      }
    },
    onRunCompleted: ({ run }) => {
      queueMicrotask(() => {
        try {
          captureFlowRunDigest(input.root, run, { deviceId: input.selfDeviceId })
        } catch {
          // best-effort telemetry capture
        }
      })
    },
    runRemoteCheck: async (deviceId, payload) => {
      const pool = input.getPeerPool()
      if (pool === null) throw new Error('peer pool is unavailable for flow.remoteCheck')
      const res = await pool.request(deviceId, 'flow.remoteCheck', payload)
      return res as FlowRemoteCheckResponse
    },
    logger: input.logger,
  })
  flowStoreRef = flowStore
  flowEngineRef = flowEngine
  const selfHostBotId = hostBotIdForDevice(input.selfDeviceId)
  let reconcileInFlight = false
  let reconcilePending = false
  const runLegacyHostFlowReconcile = async (): Promise<void> => {
    if (reconcileInFlight) {
      reconcilePending = true
      return
    }
    reconcileInFlight = true
    try {
      const targetDeviceIds = input.workspace.isTrusted
        ? input.workspace
            .listMembers()
            .filter(m => !m.revoked)
            .map(m => m.deviceId)
        : [input.selfDeviceId]
      const res = await flowStore.reconcileLegacyHostFlows({
        selfDeviceId: input.selfDeviceId,
        activeNonHostBots: listActiveNonHostBots(),
        targetDeviceIds,
        tags: registry.readTagsRecord(),
      })
      for (const item of res.cleaned) {
        input.logger.info(
          `cleaned ${item.removedFlowIds.length} superseded legacy host flow(s) on ${item.hostBotId}: ${item.removedFlowIds.join(', ')}`,
        )
      }
    } catch (err) {
      input.logger.warn(`legacy host flow reconcile skipped: ${String(err)}`)
    } finally {
      reconcileInFlight = false
      if (reconcilePending) {
        reconcilePending = false
        void runLegacyHostFlowReconcile()
      }
    }
  }

  void flowStore
    .migrateLegacyCronJobs(input.selfDeviceId, {
      resolveBotId: job => {
        if (job.botId !== undefined) {
          const target = registry.getBot(job.botId)
          if (target !== undefined && target.archived !== true) return target.id
        }
        return selfHostBotId
      },
      listActiveNonHostBots,
      getTags: () => registry.readTagsRecord(),
    })
    .catch(err => {
      input.logger.warn(`legacy cron migration skipped: ${String(err)}`)
    })
    .finally(() => {
      const botIds = [
        selfHostBotId,
        ...manager.listHostedBots().map(b => b.id),
      ]
      void flowStore
        .migrateLegacyProposalFlows(botIds)
        .then(res => {
          if (res.migratedFlowIds.length > 0) {
            input.logger.info(
              `migrated ${res.migratedFlowIds.length} legacy proposal flow(s) to json-findings/Plan Task: ${res.migratedFlowIds.join(', ')}`,
            )
          }
        })
        .catch(err => {
          input.logger.warn(`legacy proposal flow migration skipped: ${String(err)}`)
        })
      void runLegacyHostFlowReconcile()
    })
  flowEngine.start()
  const githubIssuePoller = new GitHubIssuePoller({
    store: flowStore,
    engine: flowEngine,
    listHostedBots: () => manager.listHostedBots(),
    getBotStateDir: botId => manager.store.dirFor(botId),
    resolveTarget: async source => {
      const scm = input.getScm?.()
      if (scm === null || scm === undefined || scm.resolveGitHubIssueTarget === undefined) {
        return null
      }
      return scm.resolveGitHubIssueTarget(source)
    },
    logger: input.logger,
  })
  githubIssuePoller.start()
  const githubWorkflowRunPoller = new GitHubWorkflowRunPoller({
    store: flowStore,
    engine: flowEngine,
    listHostedBots: () => manager.listHostedBots(),
    getBotStateDir: botId => manager.store.dirFor(botId),
    resolveTarget: async source => {
      const scm = input.getScm?.()
      if (scm === null || scm === undefined || scm.resolveGitHubIssueTarget === undefined) {
        return null
      }
      return scm.resolveGitHubIssueTarget(source)
    },
    onAuditNotify: ({ botId, flow, run, summary }) => {
      try {
        const runtime = manager.getOrCreateRuntime(botId)
        runtime.publishControlEvent({
          scope: DEVICE_HOST_SCOPE,
          source: 'cron.reported',
          summary,
          dedupeKey: `flow:${flow.id}:${run.runId}`,
          at: run.finishedAt ?? new Date().toISOString(),
        })
      } catch {
        // 忽略暂未就绪的 Bot 运行时
      }
    },
    logger: input.logger,
  })
  githubWorkflowRunPoller.start()
  manager.attachFlowRuntime(flowStore, flowEngine, [githubIssuePoller, githubWorkflowRunPoller])

  const deviceCronCompatBridge = createFlowCronCompatBridge({
    botId: selfHostBotId,
    selfDeviceId: input.selfDeviceId,
    store: flowStore,
    engine: flowEngine,
  })

  const onboarding = new StarhiveOnboardingService({
    brokerRoot: input.root,
    workspace: input.workspace,
    registry,
    flowStore,
  })

  const uiWorkspace = new BotUiWorkspace({
    brokerRoot: input.root,
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
  })
  const uiProjectData = new BotUiProjectDataService({
    brokerRoot: input.root,
    selfDeviceId: input.selfDeviceId,
    localProjects: input.localProjects ?? null,
    getTags: () => registry.readTagsRecord(),
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
  })
  const uiRpc = new BotUiRpcHandler({
    workspace: uiWorkspace,
    projectData: uiProjectData,
  })
  const uiWatcher = new BotUiWatcher({
    brokerRoot: input.root,
    publishBotEvent: (botId, event) => input.onFanoutBotEvent?.({ botId, event }) ?? false,
    logger: input.logger,
  })
  manager.attachUiRuntime(uiRpc, uiWatcher)
  const ideaStore = new BotIdeaStore({
    brokerRoot: input.root,
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    onIdeasChanged: (botId, ideas, updatedAt) => {
      input.onFanoutBotEvent?.({
        botId,
        event: { type: 'ideas_changed', ideas, updatedAt },
      })
    },
  })
  ideaStoreRef = ideaStore
  const ideaRpc = new BotIdeaRpcHandler({
    store: ideaStore,
    getRuntime: botId => manager.getOrCreateRuntime(botId),
    touchInteraction: botId => {
      manager.store.touchInteraction(botId)
    },
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
  })
  manager.attachIdeaRuntime(ideaRpc)
  const syncWatchedBotIds = (): void => {
    const ids = new Set<string>([selfHostBotId, ...manager.listHostedBots().map(b => b.id)])
    uiWatcher.syncBots([...ids])
  }
  syncWatchedBotIds()

  input.workspace.addListeners({
    onStateChanged: () => {
      manager.reconcileRuntimes()
      syncWatchedBotIds()
      input.sharedBoardCache?.invalidateBoard()
      void runLegacyHostFlowReconcile()
    },
  })

  const findingInboxStore = new TelemetryFindingInboxStore(input.root)
  const telemetryRoutingContext: TelemetryPhase2RoutingContext = {
    selfDeviceId: input.selfDeviceId,
    isSelfUntrusted: !input.workspace.isTrusted,
    listBots: () => registry.listBots({ includeBuiltinHosts: false, includeArchived: true }),
    getTags: () => registry.readTagsRecord(),
    inboxStore: findingInboxStore,
    resolveLocalBotTarget: botId => {
      const targetBot = registry.getBot(botId)
      if (targetBot === undefined || targetBot.archived === true || targetBot.kind === 'host' || targetBot.hostDeviceId !== input.selfDeviceId) return null
      try {
        const runtime = manager.getOrCreateRuntime(targetBot.id)
        return { botId: targetBot.id, createTask: taskInput => runtime.getTaskBridge().createTask(taskInput), confirmations: runtime.confirmations, onPlanTaskMutated: () => runtime.invalidateStateBoardCache() }
      } catch {
        return null
      }
    },
  }
  const resolveDeviceWorkspace = () => ensureDeviceWorkspace(input.root, input.git)
  const telemetryRpc = new BotTelemetryRpcHandler({ brokerRoot: input.root, inboxStore: findingInboxStore, dedupeStore: findingDedupeStore, resolveLocalBotTarget: telemetryRoutingContext.resolveLocalBotTarget, resolveDeviceWorkspace })
  const telemetryAggregator = new TelemetryClusterAggregator({ brokerRoot: input.root, selfDeviceId: input.selfDeviceId, isTrustedNode: () => input.workspace.isTrusted, getPeerRole: id => input.workspace.getRoleOf(id), getPeerPool: input.getPeerPool, listBots: telemetryRoutingContext.listBots, getTags: telemetryRoutingContext.getTags, resolveLocalBotTarget: telemetryRoutingContext.resolveLocalBotTarget, inboxStore: findingInboxStore, dedupeStore: findingDedupeStore, memoryStore: manager.memoryStore, resolveDeviceWorkspace, logger: input.logger })
  manager.attachTelemetryRuntime(telemetryRpc, telemetryAggregator)

  return {
    registry,
    manager,
    flowStore,
    flowEngine,
    githubIssuePoller,
    githubWorkflowRunPoller,
    onboarding,
    uiWorkspace,
    uiWatcher,
    ideaStore,
    findingInboxStore,
    telemetryAggregator,
    telemetryRoutingContext,
    deviceCronCompatBridge,
  }
}
