import type {
  BotKind,
  BotScope,
  BotTagsRecord,
  CronJob,
  HostAgentScope,
  HostAgentStreamEvent,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { BotFlowToolContext } from '../flow/botFlowTools.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import type { MissionService } from '../mission/missionService.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostAgentStore } from './store.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import type { HostBotCollaborationBridge } from './toolsShared.js'
import type { DelegatedCreatedTask, DelegatedTurnContext } from './types.js'

/** 将委托回传的新建远端任务登记到发起方 RemoteTaskTracker。 */
export function trackDelegatedCreatedTasks(
  remote: HostRemoteCoordinator | undefined,
  selfDeviceId: string,
  fallbackDeviceId: string,
  tasks: readonly DelegatedCreatedTask[] | undefined,
): number {
  if (remote === undefined || tasks === undefined || tasks.length === 0) return 0
  let count = 0
  for (const task of tasks) {
    const deviceId = task.deviceId ?? fallbackDeviceId
    if (!deviceId || deviceId === selfDeviceId) continue
    remote.tracker.track({
      deviceId,
      ...(task.deviceHostname !== undefined ? { deviceHostname: task.deviceHostname } : {}),
      chatId: task.chatId,
      projectPath: task.projectPath || '/',
      title: task.title || task.chatId,
      ...(task.engine !== undefined ? { engine: task.engine } : {}),
      relation: 'watched',
    })
    count += 1
  }
  return count
}

export function buildDeviceToolsBackend(
  deps: {
    brokerRoot: string
    homeDir?: string
    extraAllowedProjectRoots?: readonly string[]
    store: HostAgentStore
    memoryStore: HierarchicalMemoryStore
    onBotMemoryMutated?: (botId: string) => void | Promise<void>
    confirmations: TaskConfirmationStore
    taskBridge: HostTaskBridge
    remote?: HostRemoteCoordinator
    now: () => Date
    listManagedProjects: () => string[]
    localProjects?: LocalProjectsStore | null
    getGit?: () => GitManager | undefined
    getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
    onAgentConfigChanged?: (rev: number) => void
    onProjectRegistered?: (projectPath: string) => Promise<void> | void
    getCronBridge: () => {
      list: (scope?: HostAgentScope) => { jobs: CronJob[]; recentRuns: unknown[] }
      upsert: (input: never, callerScope?: HostAgentScope) => CronJob | Promise<CronJob>
      toggle: (jobId: string, enabled: boolean, callerScope?: HostAgentScope) => CronJob | Promise<CronJob>
      delete: (jobId: string, callerScope?: HostAgentScope) => HostAgentScope | null | Promise<HostAgentScope | null>
      runNow: (jobId: string, callerScope?: HostAgentScope, signal?: AbortSignal) => Promise<unknown>
      countEnabled: (scope?: HostAgentScope) => number
    } | null
    emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
    botContext?: {
      id: string
      kind?: BotKind
      name: string
      hostDeviceId?: string
      scope?: BotScope
      getBotTags?: () => BotTagsRecord
    }
    getBotCollaboration?: () => HostBotCollaborationBridge | null
    getMissionService?: () => MissionService | null
    getFlowToolsContext?: () => BotFlowToolContext | null
  },
  hooks?: {
    onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
    onTaskArchived?: (chatId: string) => void
    onTaskSent?: (chatId: string) => void
    delegationContext?: DelegatedTurnContext
    onTaskCreated?: (task: DelegatedCreatedTask) => void
  },
): HostToolsBackend {
  return createHostToolsBackend({
    brokerRoot: deps.brokerRoot,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.extraAllowedProjectRoots !== undefined
      ? { extraAllowedProjectRoots: deps.extraAllowedProjectRoots }
      : {}),
    store: deps.store,
    memoryStore: deps.memoryStore,
    ...(deps.onBotMemoryMutated !== undefined
      ? { onBotMemoryMutated: deps.onBotMemoryMutated }
      : {}),
    confirmations: deps.confirmations,
    taskBridge: deps.taskBridge,
    ...(deps.remote !== undefined ? { remote: deps.remote } : {}),
    now: deps.now,
    listManagedProjects: deps.listManagedProjects,
    localProjects: deps.localProjects ?? null,
    ...(deps.getGit !== undefined ? { getGit: deps.getGit } : {}),
    ...(deps.getWorkspaceAgentConfig !== undefined
      ? { getWorkspaceAgentConfig: deps.getWorkspaceAgentConfig }
      : {}),
    ...(deps.onAgentConfigChanged !== undefined
      ? { onAgentConfigChanged: deps.onAgentConfigChanged }
      : {}),
    ...(deps.onProjectRegistered !== undefined
      ? { onProjectRegistered: deps.onProjectRegistered }
      : {}),
    getCronBridge: deps.getCronBridge as never,
    emit: deps.emit,
    ...(hooks?.onTaskConfirmationTouched ? { onTaskConfirmationTouched: hooks.onTaskConfirmationTouched } : {}),
    ...(hooks?.onTaskArchived ? { onTaskArchived: hooks.onTaskArchived } : {}),
    ...(hooks?.onTaskSent ? { onTaskSent: hooks.onTaskSent } : {}),
    ...(hooks?.delegationContext !== undefined ? { delegationContext: hooks.delegationContext } : {}),
    ...(hooks?.onTaskCreated !== undefined ? { onTaskCreated: hooks.onTaskCreated } : {}),
    ...(deps.botContext !== undefined ? { botContext: deps.botContext } : {}),
    ...(deps.getBotCollaboration !== undefined
      ? { getBotCollaboration: deps.getBotCollaboration }
      : {}),
    ...(deps.getMissionService !== undefined
      ? { getMissionService: deps.getMissionService }
      : {}),
    ...(deps.getFlowToolsContext !== undefined
      ? { getFlowToolsContext: deps.getFlowToolsContext }
      : {}),
  })
}
