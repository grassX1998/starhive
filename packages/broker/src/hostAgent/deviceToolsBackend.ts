import type {
  BotKind,
  BotScope,
  BotTagsRecord,
  CronJob,
  HostAgentProposalApproveResponse,
  HostAgentProposalRejectResponse,
  HostAgentScope,
  HostAgentStreamEvent,
  HostProposal,
  TaskDeliveryOverride,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { BotFlowToolContext } from '../flow/botFlowTools.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { MissionService } from '../mission/missionService.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import type { ProposalStore } from './proposalStore.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import { createHostToolsBackend } from './toolsBackend.js'
import type { HostBotCollaborationBridge } from './toolsShared.js'

export function buildDeviceToolsBackend(
  deps: {
    brokerRoot: string
    homeDir?: string
    extraAllowedProjectRoots?: readonly string[]
    store: HostAgentStore
    proposals: ProposalStore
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
    approveProposal: (input: {
      scope: HostAgentScope
      proposalId: string
      userNote?: string
      engine?: HostProposal['suggestedEngine']
      model?: string
      allowSharedInplace?: boolean
      deliveryOverride?: TaskDeliveryOverride
    }) => Promise<HostAgentProposalApproveResponse>
    rejectProposal: (input: {
      scope: HostAgentScope
      proposalId: string
      reason?: string
      dismissPermanently?: boolean
    }) => Promise<HostAgentProposalRejectResponse>
    configureAgent: (input: {
      scope: HostAgentScope
      memory?: string
      memoryTarget?: HostAgentScope
    }) => Promise<unknown>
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
  },
): HostToolsBackend {
  return createHostToolsBackend({
    brokerRoot: deps.brokerRoot,
    ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
    ...(deps.extraAllowedProjectRoots !== undefined
      ? { extraAllowedProjectRoots: deps.extraAllowedProjectRoots }
      : {}),
    store: deps.store,
    proposals: deps.proposals,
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
    approveProposal: deps.approveProposal,
    rejectProposal: deps.rejectProposal,
    configureMemory: async (scope, content, memoryTarget) => {
      await deps.configureAgent({ scope, memory: content, ...(memoryTarget ? { memoryTarget } : {}) })
      return memoryTarget?.kind === 'project'
        ? deps.store.readProjectMemory(memoryTarget.projectPath)
        : deps.store.readMemory(DEVICE_HOST_ID)
    },
    ...(hooks?.onTaskConfirmationTouched ? { onTaskConfirmationTouched: hooks.onTaskConfirmationTouched } : {}),
    ...(hooks?.onTaskArchived ? { onTaskArchived: hooks.onTaskArchived } : {}),
    ...(hooks?.onTaskSent ? { onTaskSent: hooks.onTaskSent } : {}),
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
