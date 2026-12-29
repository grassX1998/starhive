import {
  ENGINE_NAMES,
  PROJECT_DELIVERY_MODES,
  type AgentConfigSkillSourceSyncResponse,
  type BotKind,
  type ChatAttachment,
  type CronJob,
  type CronRunRecord,
  type EngineName,
  type EventTurnAutonomyMode,
  type HostAgentDeviceOverview,
  type HostAgentConfirmationRecommendedAction,
  type HostAgentScope,
  type HostAgentStateBoard,
  type SourceTrust,
  type TaskApplyCopyResponse,
  type TaskBlueprintRef,
  type TaskConfirmationCategory,
  type TaskCreateWorkspaceMode,
  type TaskDeliveryOverride,
  type TaskDiffResponse,
  type TaskIntent,
  type TaskLocalMergeStrategy,
  type TaskPromoteTargetMode,
  type TaskPromoteUncommittedStrategy,
  type TaskRecyclePolicy,
  type TaskReopenRecyclePolicy,
  type TaskRollbackResponse,
} from '@starhive/protocol'

import type {
  ManagedProjectDetail,
  RegisterProjectInput,
  RegisterProjectResult,
} from './projectAdmin.js'
import type { HostBotUiBridge } from './toolsBotUi.js'
import type { HostIdeasToolsBridge } from './toolsIdeas.js'
import type { HostMemoryToolsBridge } from './memoryBridge.js'
import type { DeviceWorkspaceStateView } from './stateProjection.js'
import type { ClusterProjectItem } from './remoteCluster.js'
import type {
  DeleteSkillSourceResult,
  ListSkillSourcesResult,
  UpsertSkillSourceInput,
  UpsertSkillSourceResult,
} from './skillSourcesAdmin.js'
import type {
  HostPauseTaskDeliveryResult,
  HostResumeTaskDeliveryResult,
} from './taskBridgeHelpers.js'
import type { HostPromoteTaskWorkspaceResult } from './taskPromoteBridge.js'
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
import type { TaskDetailTextOptions } from '../shared/textSlice.js'
import type { DelegatedCreatedTask } from './types.js'

export type { TaskDetailTextOptions }

export interface HostMissionToolsBridge {
  getMission(chatId: string): Promise<MissionGetResponse | null>
  listMissions(filter?: MissionListBody): Promise<MissionListResponse>
  controlMission(input: MissionControlBody): Promise<MissionControlResponse>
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
}

export interface BotDelegationInput {
  targetBotId: string
  instruction: string
  context?: string
  mode?: 'async' | 'sync'
  sourceTrust?: SourceTrust
  taintSources?: string[]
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
  createdTasks?: DelegatedCreatedTask[]
  error?: string
}

export interface HostBotCollaborationBridge {
  listBots(input?: {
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

export interface HostEventAutonomyBridge {
  getBotAutonomy(): EventTurnAutonomyMode
  getProjectAutonomy(projectPath: string, deviceId?: string): Promise<EventTurnAutonomyMode>
  resolveTargetNode(deviceId?: string): {
    isLocal: boolean
    role: import('./types.js').PeerEffectiveRole
    deviceId?: string
  }
  inspectTaskForEventSend(
    chatId: string,
    scope: HostAgentScope,
    deviceId?: string,
  ): Promise<{
    exists: boolean
    isOwnedBySelfBot: boolean
    projectPath?: string
    taskIntent?: TaskIntent
    workspaceMode?: string
    readonly?: boolean
    isTainted?: boolean
  }>
  inspectMissionForEventBrake?(chatId: string): Promise<{
    exists: boolean
    isOwnedBySelfBot: boolean
    phase?: string
  }>
  getHourlyUsedCount(): number
  recordAutoAction(): void
}

export interface HostToolsBackend {
  listManagedProjects(): string[]
  getDefaultEngine?: () => EngineName
  eventAutonomy?: HostEventAutonomyBridge
  triggers?: HostTriggerToolsBridge
  missions?: HostMissionToolsBridge
  botUi?: HostBotUiBridge
  ideas?: HostIdeasToolsBridge
  markIdeaPromoted?(ideaId: string, link: { chatId: string; deviceId?: string }): Promise<unknown>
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
    readonly?: boolean
    autoMergeLocal?: boolean
    autoMergeLocalStrategy?: TaskLocalMergeStrategy
    deliveryOverride?: TaskDeliveryOverride
    taskIntent?: TaskIntent
    recyclePolicy?: TaskRecyclePolicy
    notifyOn?: TaskNotifyPolicy
    idempotencyKey?: string
    blueprintRef?: TaskBlueprintRef
    attachments?: readonly ChatAttachment[]
    autoEventChainDepth?: number
  }): Promise<{
    deviceId?: string
    deviceHostname?: string
    chatId: string
    branch?: string
    projectPath: string
    workspaceMode?: string
  }>
  mergeTaskLocal?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    strategy?: TaskLocalMergeStrategy
    autoArchive?: boolean
    origin?: 'user' | 'event'
  }): Promise<Record<string, unknown>>
  getTaskDiff?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    baseRef?: string
    maxChars?: number
  }): Promise<TaskDiffResponse>
  applyTaskCopy?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    overwriteConflicts?: boolean
    paths?: string[]
    autoArchive?: boolean
    autoApply?: boolean
    origin?: 'user' | 'event'
  }): Promise<TaskApplyCopyResponse>
  rollbackTaskChanges?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    paths?: string[]
    origin?: 'user' | 'event'
  }): Promise<TaskRollbackResponse | { ok: false; reason: 'policy_denied'; message: string }>
  sendToTask(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    text: string
    delivery?: 'queue' | 'steer' | 'interrupt'
    taskIntent?: TaskIntent
    notifyOn?: TaskNotifyPolicy
    authorizeMissionStart?: boolean
    origin?: 'user' | 'event'
    attachments?: readonly ChatAttachment[]
    autoEventChainDepth?: number
  }): Promise<{ ok: boolean }>
  promoteTaskWorkspace?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    targetMode?: TaskPromoteTargetMode
    baseRef?: string
    branch?: string
    fetchRemote?: boolean
    deliveryOverride?: TaskDeliveryOverride
    notifyOn?: TaskNotifyPolicy
    carryUncommitted?: TaskPromoteUncommittedStrategy | 'drop'
    handoffNotes?: string
    message?: string
    origin?: 'user' | 'event'
  }): Promise<HostPromoteTaskWorkspaceResult>
  stopTask(chatId: string, scope: HostAgentScope, deviceId?: string): Promise<{ ok: boolean }>
  archiveTask(
    chatId: string,
    scope: HostAgentScope,
    force: boolean,
    origin: 'user' | 'event',
    deviceId?: string,
  ): Promise<{ ok: boolean; reason?: string }>
  reopenTask?(input: {
    chatId: string
    scope: HostAgentScope
    recyclePolicy?: TaskReopenRecyclePolicy
    deviceId?: string
  }): Promise<{
    ok: boolean
    chatId?: string
    recyclePolicy?: TaskRecyclePolicy
    alreadyActive?: boolean
    reason?: string
  }>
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
  pauseTaskDelivery?(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    reason?: string
  }): Promise<HostPauseTaskDeliveryResult>
  setTaskConfirmationState(input: {
    deviceId?: string
    chatId: string
    state: 'awaiting_confirmation' | 'resolved'
    category?: TaskConfirmationCategory
    summary?: string
    recommendedAction?: HostAgentConfirmationRecommendedAction
  }): Promise<{ ok: boolean; state: string }>
  listBots?(input?: {
    kind?: BotKind
  }): Promise<{ selfBotId?: string; bots: BotCollaborationListItem[] }> | {
    selfBotId?: string
    bots: BotCollaborationListItem[]
  }
  delegateToBot?(
    input: BotDelegationInput,
    signal: AbortSignal,
  ): Promise<BotDelegationResult>
  listCrons(scope: HostAgentScope, projectPath?: string): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  canManageCrossBotFlows?(): boolean
  executeFlowTool?(
    toolName: BotFlowToolName,
    args: Record<string, unknown>,
    opts?: { isEventTurn?: boolean; isRemoteDelegatedTurn?: boolean },
  ): Promise<unknown>
  memory?: HostMemoryToolsBridge
  compressHistory(hostId: string, startSeq: number, endSeq: number, summary: string): { spans: number }
  listProjects?(): Promise<ManagedProjectDetail[]>
  registerProject?(
    input: RegisterProjectInput & { deviceId?: string },
  ): Promise<RegisterProjectResult & { deviceId?: string; deviceHostname?: string }>
  createDeviceTask?(input: {
    deviceId?: string
    title: string
    prompt: string
    engine?: EngineName
    model?: string
    branch?: string
    baseRef?: string
    taskIntent?: TaskIntent
    workspaceMode?: TaskCreateWorkspaceMode
    allowSharedInplace?: boolean
    attachments?: readonly ChatAttachment[]
  }): Promise<{
    deviceId?: string
    deviceHostname?: string
    chatId: string
    branch?: string
    projectPath: string
    workspaceMode?: string
  }>
  getDeviceWorkspaceView?(): DeviceWorkspaceStateView
  canManageSkillSources?(): boolean
  listSkillSources?(): Promise<ListSkillSourcesResult> | ListSkillSourcesResult
  upsertSkillSource?(input: UpsertSkillSourceInput): Promise<UpsertSkillSourceResult>
  syncSkillSource?(sourceId: string): Promise<AgentConfigSkillSourceSyncResponse>
  deleteSkillSource?(sourceId: string): Promise<DeleteSkillSourceResult>
}

export const DELIVERY_OVERRIDE_SCHEMA = {
  type: 'object',
  properties: {
    mode: { type: 'string', enum: [...PROJECT_DELIVERY_MODES] },
    autoMerge: { type: 'boolean' },
    autoFixCi: { type: 'boolean' },
    autoFixConflict: { type: 'boolean' },
    draft: { type: 'boolean' },
    maxAutoMergeFiles: { type: 'number' },
    maxAutoMergeDiffLines: { type: 'number' },
  },
} as const

export function asString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

export function asNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

export function asEngine(value: unknown): EngineName | undefined {
  return typeof value === 'string' && (ENGINE_NAMES as readonly string[]).includes(value)
    ? (value as EngineName)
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
