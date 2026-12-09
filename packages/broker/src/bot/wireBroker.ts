import type { BrokerEvtBody, HostAgentStreamEvent } from '@starhive/protocol'

import type { AgentConfigManager } from '../agentConfig/index.js'
import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { ChatManager } from '../chat/manager.js'
import type { GitManager } from '../git/runner.js'
import { HostAgentManager, type HostRemoteBridgeOptions } from '../hostAgent/manager.js'
import type { HostRemotePeerPool } from '../hostAgent/remoteCluster.js'
import type { Logger } from '../log.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { ScmManager } from '../scm/manager.js'
import type { WorkspaceRuntime } from '../workspace/runtime.js'
import { BotManager } from './manager.js'
import { WorkspaceBotRegistryService } from './registry.js'

export interface CreateBrokerBotBundleInput {
  root: string
  selfDeviceId: string
  hostname: string
  homeDir?: string
  workspace: WorkspaceRuntime
  getChat: () => ChatManager | null
  git: GitManager
  getScm?: () => ScmManager | null
  onTriggerTaskMonitorRepo?: (repoRoot: string) => void
  agentConfig: AgentConfigManager | null
  localProjects?: LocalProjectsStore | null
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  getDeviceHostAgent: () => HostAgentManager | null
  getPeerPool: () => HostRemotePeerPool | null
  remote?: HostRemoteBridgeOptions
  getProxyEnv?: () => Promise<Record<string, string>>
  onFanoutBotEvent?: (body: BrokerEvtBody<'bot.event'>) => boolean
  logger: Logger
}

export interface BrokerBotBundle {
  registry: WorkspaceBotRegistryService
  manager: BotManager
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

  const manager = new BotManager({
    brokerRoot: input.root,
    selfDeviceId: input.selfDeviceId,
    hostname: input.hostname,
    registry,
    getLocalTaskBridge: () => null,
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
        },
        ...(input.homeDir !== undefined ? { homeDir: input.homeDir } : {}),
        hostname: input.hostname,
        getChat: input.getChat,
        getGit: () => input.git,
        ...(input.getScm !== undefined ? { getScm: input.getScm } : {}),
        ...(input.onTriggerTaskMonitorRepo !== undefined
          ? { onTriggerTaskMonitorRepo: input.onTriggerTaskMonitorRepo }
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
        isLlmConfigPendingSync: () => input.agentConfig?.isPendingInitialSync?.() ?? false,
        publishEvent: body => publishBotEvent(body.event),
        ...(input.remote !== undefined ? { remote: input.remote } : {}),
        ...(input.getProxyEnv !== undefined ? { getProxyEnv: input.getProxyEnv } : {}),
        logger: input.logger,
      }),
  })

  input.workspace.addListeners({
    onStateChanged: () => {
      manager.reconcileRuntimes()
    },
  })

  return { registry, manager }
}
