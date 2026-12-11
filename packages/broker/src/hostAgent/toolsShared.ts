import type {
  AgentConfigSkillSourceSyncResponse,
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  EngineName,
  HostAgentDeviceOverview,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
  ProposalStatus,
  TaskConfirmationCategory,
  TaskCreateWorkspaceMode,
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
import type {
  UpsertTaskTriggerContext,
  UpsertTaskTriggerInput,
} from './triggerEngine.js'
import type {
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerStatus,
} from '@starhive/protocol'

export interface HostTriggerToolsBridge {
  upsertTrigger(
    input: UpsertTaskTriggerInput,
    ctx: UpsertTaskTriggerContext,
  ): Promise<{ trigger: TaskTriggerRecord; warning?: string }>
  listTriggers(filter?: {
    status?: TaskTriggerStatus | 'all'
    chatId?: string
    limit?: number
  }): { triggers: TaskTriggerRecord[]; recentRuns: TaskTriggerRunRecord[] }
  cancelTriggers(input: { triggerId?: string; chatId?: string; reason?: string }): string[]
}

export interface HostToolsBackend {
  listManagedProjects(): string[]
  triggers?: HostTriggerToolsBridge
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
  listProposals(scope: HostAgentScope, status?: ProposalStatus, projectPath?: string): HostProposal[]
  getProposal(scope: HostAgentScope, proposalId: string): HostProposal | null
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: EngineName
    model?: string
    allowSharedInplace?: boolean
  }): Promise<{ proposal: HostProposal; taskChatId?: string }>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostProposal>
  listCrons(scope: HostAgentScope, projectPath?: string): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  upsertCron?(input: CronJobUpsertInput, callerScope: HostAgentScope): CronJob
  toggleCron?(jobId: string, enabled: boolean, callerScope: HostAgentScope): CronJob
  deleteCron?(jobId: string, callerScope: HostAgentScope): void
  runCronNow?(jobId: string, callerScope: HostAgentScope, signal?: AbortSignal): Promise<CronRunRecord>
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
