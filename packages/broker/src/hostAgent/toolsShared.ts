import type {
  AgentConfigSkillSourceSyncResponse,
  BotKind,
  BotScope,
  CronJob,
  CronRunRecord,
  EngineName,
  HostAgentDeviceOverview,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
  ProposalStatus,
  TaskConfirmationCategory,
  TaskCreateWorkspaceMode,
  TaskDeliveryOverride,
  TaskIntent,
  TaskLocalMergeStrategy,
} from '@starhive/protocol'

import type {
  ManagedProjectDetail,
  RegisterProjectInput,
  RegisterProjectResult,
} from './projectAdmin.js'
import type { DeviceWorkspaceStateView } from './stateProjection.js'
import type { ClusterProjectItem } from './remoteCluster.js'
import type {
  DeleteSkillSourceResult,
  ListSkillSourcesResult,
  UpsertSkillSourceInput,
  UpsertSkillSourceResult,
} from './skillSourcesAdmin.js'
import type { HostResumeTaskDeliveryResult } from './taskBridgeHelpers.js'
import type {
  UpsertTaskTriggerContext,
  UpsertTaskTriggerInput,
} from './triggerEngine.js'
import type {
  MissionControlBody,
  MissionControlResponse,
  MissionGetResponse,
  MissionListBody,
  MissionListResponse,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerStatus,
} from '@starhive/protocol'
import type { TaskNotifyPolicy } from '../chat/storage/paths.js'
import type { BotFlowToolName } from '../flow/botFlowTools.js'
import type { CreateMissionInput, CreateMissionResult } from '../mission/missionService.js'
import type { TaskDetailTextOptions } from '../shared/textSlice.js'

export type { TaskDetailTextOptions }

export interface HostMissionToolsBridge {
  createMission(input: CreateMissionInput): Promise<CreateMissionResult>
  getMission(chatId: string): Promise<MissionGetResponse | null>
  listMissions(filter?: MissionListBody): Promise<MissionListResponse>
  controlMission(input: MissionControlBody): Promise<MissionControlResponse>
}

export type HostFlowToolName =
  | 'list_flows'
  | 'get_flow'
  | 'list_flow_runs'
  | 'draft_flow'
  | 'upsert_flow'
  | 'toggle_flow'
  | 'delete_flow'
  | 'run_flow_now'

export interface HostFlowToolsBridge {
  /** 是否允许在受控前提下通过 targetBotId 进行跨 Bot Flow 治理（仅 Root/Trusted 的 bot:starhive 为 true）。 */
  canCrossBotGovern: boolean
  execute(input: {
    toolName: HostFlowToolName
    args: Record<string, unknown>
    origin: 'user' | 'event'
    isRemoteDelegatedTurn?: boolean
  }): Promise<unknown>
}

export interface HostTriggerToolsBridge {
  upsertTrigger(
    input: UpsertTaskTriggerInput,
    ctx: UpsertTaskTriggerContext,
  ): Promise<{ trigger: TaskTriggerRecord; warning?: string }>
  listTriggers(filter?: {
    status?: TaskTriggerStatus | 'active' | 'all'
    chatId?: string
    limit?: number
  }): { triggers: TaskTriggerRecord[]; recentRuns: TaskTriggerRunRecord[] }
  cancelTriggers(input: { triggerId?: string; chatId?: string; reason?: string }): string[]
}

export interface BotCollaborationListItem {
  id: string
  kind: BotKind
  name: string
  avatar?: string
  description: string
  hostDeviceId: string
  hostOnline: boolean
  isSelf: boolean
  scope: BotScope
  enforceScope: boolean
}

export interface BotDelegationInput {
  targetBotId: string
  instruction: string
  context?: string
  mode?: 'async' | 'sync'
}

export interface BotDelegationResult {
  ok: boolean
  delegationId: string
  mode: 'async' | 'sync'
  targetBotId: string
  targetBotName: string
  targetHostDeviceId: string
  acceptedSeq?: number
  reply?: string
  error?: string
}

export interface HostBotCollaborationBridge {
  listBots(input?: {
    includeBuiltinHosts?: boolean
    kind?: BotKind
    selfBotId?: string
  }): BotCollaborationListItem[]
  delegateToBot(
    input: BotDelegationInput & {
      callerBotId: string
      callerBotName: string
    },
    signal?: AbortSignal,
  ): Promise<BotDelegationResult>
}

export interface HostToolsBackend {
  listManagedProjects(): string[]
  triggers?: HostTriggerToolsBridge
  missions?: HostMissionToolsBridge
  flows?: HostFlowToolsBridge
  listDevices?(includeOffline?: boolean): Promise<HostAgentDeviceOverview[]>
  listClusterProjects?(deviceId?: string): Promise<ClusterProjectItem[]>
  getStateBoard(
    scope: HostAgentScope,
    projectPath?: string,
    deviceId?: string,
  ): Promise<HostAgentStateBoard>
  getTaskDetail(
    chatId: string,
    scope: HostAgentScope,
    deviceId?: string,
    options?: TaskDetailTextOptions,
  ): Promise<Record<string, unknown>>
  createTask(input: {
    deviceId?: string
    projectPath: string
    title: string
    prompt: string
    engine?: EngineName
    model?: string
    branch?: string
    baseRef?: string
    workspaceMode?: TaskCreateWorkspaceMode
    allowSharedInplace?: boolean
    autoMergeLocal?: boolean
    autoMergeLocalStrategy?: TaskLocalMergeStrategy
    deliveryOverride?: TaskDeliveryOverride
    taskIntent?: TaskIntent
    notifyOn?: TaskNotifyPolicy
    idempotencyKey?: string
  }): Promise<{
    deviceId?: string
    deviceHostname?: string
    chatId: string
    branch?: string
    projectPath: string
    workspaceMode?: string
  }>
  mergeTaskLocal?(input: {
    chatId: string
    scope: HostAgentScope
    strategy?: TaskLocalMergeStrategy
    autoArchive?: boolean
    origin?: 'user' | 'event'
  }): Promise<Record<string, unknown>>
  sendToTask(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    text: string
    delivery?: 'queue' | 'steer' | 'interrupt'
    taskIntent?: TaskIntent
    notifyOn?: TaskNotifyPolicy
  }): Promise<{ ok: boolean }>
  stopTask(chatId: string, scope: HostAgentScope, deviceId?: string): Promise<{ ok: boolean }>
  archiveTask(
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin: 'user' | 'event',
    deviceId?: string,
  ): Promise<{ ok: boolean; reason?: string }>
  answerDecision(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    kind: 'question' | 'approval'
    requestId: string
    decision?: 'once' | 'session' | 'reject'
    answers?: Record<string, string | string[]>
    note?: string
  }): Promise<{ ok: boolean }>
  resumeTaskDelivery(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    reason?: string
  }): Promise<HostResumeTaskDeliveryResult>
  setTaskConfirmationState(input: {
    deviceId?: string
    chatId: string
    state: 'awaiting_confirmation' | 'resolved'
    category?: TaskConfirmationCategory
    summary?: string
  }): Promise<{ ok: boolean; state: string }>
  delegateToRemoteHost?(
    input: { deviceId: string; projectPath?: string; instruction: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }>
  listBots?(input?: {
    includeBuiltinHosts?: boolean
    kind?: BotKind
  }): Promise<{ selfBotId?: string; bots: BotCollaborationListItem[] }> | {
    selfBotId?: string
    bots: BotCollaborationListItem[]
  }
  delegateToBot?(
    input: BotDelegationInput,
    signal: AbortSignal,
  ): Promise<BotDelegationResult>
  listProposals(scope: HostAgentScope, status?: ProposalStatus, projectPath?: string): HostProposal[]
  getProposal(scope: HostAgentScope, proposalId: string): HostProposal | null
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: EngineName
    model?: string
    allowSharedInplace?: boolean
    deliveryOverride?: TaskDeliveryOverride
  }): Promise<{ proposal: HostProposal; taskChatId?: string }>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostProposal>
  listCrons(scope: HostAgentScope, projectPath?: string): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  executeFlowTool?(
    toolName: BotFlowToolName,
    args: Record<string, unknown>,
    opts?: { isEventTurn?: boolean },
  ): Promise<unknown>
  getMemory(projectPath?: string): string
  updateMemory(scope: HostAgentScope, content: string, projectPath?: string): Promise<string>
  compressHistory(hostId: string, startSeq: number, endSeq: number, summary: string): { spans: number }
  listProjects?(): Promise<ManagedProjectDetail[]>
  registerProject?(input: RegisterProjectInput): Promise<RegisterProjectResult>
  createDeviceTask?(input: {
    title: string
    prompt: string
    engine?: EngineName
    model?: string
    branch?: string
    baseRef?: string
  }): Promise<{ chatId: string; branch?: string; projectPath: string; workspaceMode?: string }>
  getDeviceWorkspaceView?(): DeviceWorkspaceStateView
  canManageSkillSources?(): boolean
  listSkillSources?(): Promise<ListSkillSourcesResult> | ListSkillSourcesResult
  upsertSkillSource?(input: UpsertSkillSourceInput): Promise<UpsertSkillSourceResult>
  syncSkillSource?(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse>
  deleteSkillSource?(sourceId: string): Promise<DeleteSkillSourceResult>
}

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function asEngine(value: unknown): EngineName | undefined {
  return value === 'claude' || value === 'codex' || value === 'agy' || value === 'opencode'
    ? value
    : undefined
}

export function asTaskNotifyPolicy(value: unknown): TaskNotifyPolicy | undefined {
  return value === 'terminal' || value === 'every_turn' || value === 'silent' ? value : undefined
}

export function asNonEmptyStringRecord(
  value: unknown,
): Record<string, string | string[]> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  const out: Record<string, string | string[]> = {}
  for (const [k, v] of entries) {
    if (k.trim().length === 0) return undefined
    if (typeof v === 'string') {
      out[k] = v
    } else if (Array.isArray(v) && v.length > 0 && v.every(item => typeof item === 'string')) {
      out[k] = v
    } else {
      return undefined
    }
  }
  return out
}
