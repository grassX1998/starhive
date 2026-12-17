import {
  hasHostAgentQueueV1,
  hasHostAgentRetryV1,
  hasHostAgentV1,
  type BrokerEvtBody,
  type BrokerFeature,
  type HostAgentScope,
  type ScenarioFlowUpsertInput,
} from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { ChatManager } from '../chat/manager.js'
import { CronScheduler } from '../cron/scheduler.js'
import type { BotFlowToolContext } from '../flow/botFlowTools.js'
import type { GitManager } from '../git/runner.js'
import type { Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { MissionService } from '../mission/missionService.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import type { ScmManager } from '../scm/manager.js'
import { scheduleDeviceWorkspaceWarmup } from './deviceWorkspace.js'
import { HostAgentManager, type HostRemoteBridgeOptions } from './manager.js'
import type { HostCronBridge } from './rpcDispatch.js'
import type { SharedStateBoardCache } from './stateBoardCache.js'
import { normalizeProjectPath } from './store.js'
import type { HostBotCollaborationBridge } from './toolsShared.js'

export interface CreateBrokerHostAgentInput {
  root: string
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
  agentConfig: AgentConfigManager | null
  localProjects?: LocalProjectsStore | null
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  getNegotiated: () => readonly BrokerFeature[]
  sendEvent: (op: 'hostAgent.event', body: BrokerEvtBody<'hostAgent.event'>) => boolean
  onFanoutHostAgentEvent?: (body: BrokerEvtBody<'hostAgent.event'>) => boolean
  remote?: HostRemoteBridgeOptions
  sharedBoardCache?: SharedStateBoardCache
  getProxyEnv?: () => Promise<Record<string, string>>
  getBotCollaboration?: () => HostBotCollaborationBridge | null
  hostBotId?: string
  listActiveScenarioBotIds?: () => ReadonlySet<string>
  getMissionService?: () => MissionService | null
  /** 3 天兼容窗口：优先将 `hostAgent.cron.*` 薄转发至 Unified Flow。 */
  getFlowCronBridge?: () => HostCronBridge | null
  /** 为单机内置 Host Bot（`bot:host:<deviceId>`）注入自管理 Unified Flow 工具上下文（严格限定自身 Flow）。 */
  getFlowToolsContext?: () => BotFlowToolContext | null
  /** 将 `ci_failed`/`task_merged` 事件路由至 UnifiedFlowEngine（替代已退场的 CronScheduler）。 */
  onFlowEventTrigger?: (event: 'ci_failed' | 'task_merged', scope: HostAgentScope) => void
  onIdeaPromoted?: (botId: string, ideaId: string, link: { chatId: string; deviceId?: string }) => Promise<unknown>
  getTelemetryRoutingContext?: () => import('../telemetry/phase2Runner.js').TelemetryPhase2RoutingContext | null
  logger: Logger
}

export function createBrokerHostAgentAndCron(input: CreateBrokerHostAgentInput): {
  hostAgent: HostAgentManager
  cron: CronScheduler
} {
  let cronRef: CronScheduler | null = null
  const listManaged = (): string[] => (input.localProjects?.list() ?? []).map(p => p.path)
  const isManagedProject = (projectPath: string): boolean => {
    const managed = listManaged().map(normalizeProjectPath)
    return managed.includes(normalizeProjectPath(projectPath))
  }

  const hostAgent = new HostAgentManager({
    brokerRoot: input.root,
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    ...(input.extraAllowedProjectRoots !== undefined
      ? { extraAllowedProjectRoots: input.extraAllowedProjectRoots }
      : {}),
    ...(input.hostname !== undefined ? { hostname: input.hostname } : {}),
    ...(input.brokerVersion !== undefined ? { brokerVersion: input.brokerVersion } : {}),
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
    publishEvent: body => {
      const negotiated = input.getNegotiated()
      const eventGated =
        (body.event.type === 'queue' && !hasHostAgentQueueV1(negotiated)) ||
        (body.event.type === 'turn_retrying' && !hasHostAgentRetryV1(negotiated))
      const hubSent =
        hasHostAgentV1(negotiated) && !eventGated
          ? input.sendEvent('hostAgent.event', body)
          : false
      const peerSent = input.onFanoutHostAgentEvent?.(body) ?? false
      return hubSent || peerSent
    },
    ...(input.remote !== undefined ? { remote: input.remote } : {}),
    ...(input.sharedBoardCache !== undefined ? { sharedBoardCache: input.sharedBoardCache } : {}),
    ...(input.getProxyEnv !== undefined ? { getProxyEnv: input.getProxyEnv } : {}),
    ...(input.getBotCollaboration !== undefined ? { getBotCollaboration: input.getBotCollaboration } : {}),
    ...(input.hostBotId !== undefined ? { hostBotId: input.hostBotId } : {}),
    ...(input.listActiveScenarioBotIds !== undefined ? { listActiveScenarioBotIds: input.listActiveScenarioBotIds } : {}),
    getCronBridge: () => input.getFlowCronBridge?.() ?? cronRef,
    ...(input.getFlowToolsContext !== undefined
      ? { getFlowToolsContext: input.getFlowToolsContext }
      : {}),
    ...(input.onIdeaPromoted !== undefined ? { onIdeaPromoted: input.onIdeaPromoted } : {}),
    ...(input.getTelemetryRoutingContext !== undefined
      ? { getTelemetryRoutingContext: input.getTelemetryRoutingContext }
      : {}),
    isIgnoredChat: chatId => cronRef?.isInternalScoutChat(chatId) ?? false,
    onCronEventTrigger: (event, scope) => {
      if (input.onFlowEventTrigger !== undefined) {
        input.onFlowEventTrigger(event, scope)
        return
      }
      void cronRef?.triggerByEvent(event, scope)
    },
    logger: input.logger,
  })

  const cron = new CronScheduler({
    brokerRoot: input.root,
    ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
    getChat: input.getChat,
    getGit: () => input.git,
    getHostAgent: () => hostAgent,
    isManagedProject,
    onCronsChanged: (scope, jobs) => hostAgent.broadcastCronsChanged(scope, jobs),
    logger: input.logger,
  })
  cronRef = cron
  scheduleDeviceWorkspaceWarmup(input.root, input.git, input.logger)
  return { hostAgent, cron }
}
