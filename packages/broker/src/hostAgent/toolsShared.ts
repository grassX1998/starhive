import type {
  CronJob,
  CronJobUpsertInput,
  CronRunRecord,
  EngineName,
  HostAgentDeviceOverview,
  HostAgentScope,
  HostAgentStateBoard,
  HostProposal,
  ProposalStatus,
  TaskConfirmationState,
} from '@starhive/protocol'

import type { ClusterProjectItem } from './remoteCluster.js'

export interface HostToolsBackend {
  listDevices(includeOffline: boolean): Promise<HostAgentDeviceOverview[]>
  listProjects(deviceId?: string): Promise<ClusterProjectItem[]>
  getStateBoard(
    scope: HostAgentScope,
    options?: { deviceId?: string; projectPath?: string },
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
    idempotencyKey?: string
  }): Promise<{ chatId: string; branch?: string; deviceId?: string; projectPath?: string }>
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
    answers?: Record<string, string>
    note?: string
  }): Promise<{ ok: boolean }>
  setTaskConfirmationState(input: {
    deviceId?: string
    chatId: string
    scope: HostAgentScope
    state: TaskConfirmationState
    note?: string
  }): Promise<{ ok: boolean; chatId: string; state: TaskConfirmationState }>
  listProposals(scope: HostAgentScope, status?: ProposalStatus): HostProposal[]
  getProposal(scope: HostAgentScope, proposalId: string): HostProposal | null
  approveProposal(input: {
    scope: HostAgentScope
    proposalId: string
    userNote?: string
    engine?: EngineName
    model?: string
  }): Promise<{ proposal: HostProposal; taskChatId: string }>
  rejectProposal(input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }): Promise<HostProposal>
  listCrons(scope: HostAgentScope): { jobs: CronJob[]; recentRuns: CronRunRecord[] }
  upsertCron?(input: CronJobUpsertInput, callerScope: HostAgentScope): CronJob
  toggleCron?(jobId: string, enabled: boolean, callerScope: HostAgentScope): CronJob
  deleteCron?(jobId: string, callerScope: HostAgentScope): void
  runCronNow?(jobId: string, callerScope: HostAgentScope): Promise<CronRunRecord>
  delegateToProjectHost?(
    projectPath: string,
    instruction: string,
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string }>
  delegateToRemoteHost?(
    input: { deviceId: string; projectPath?: string; instruction: string },
    signal: AbortSignal,
  ): Promise<{ ok: boolean; text: string; affectedChatIds?: string[] }>
  updateMemory(scope: HostAgentScope, content: string): Promise<string>
  compressHistory(hostId: string, startSeq: number, endSeq: number, summary: string): { spans: number }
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

export function asNonEmptyStringRecord(value: unknown): Record<string, string> | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined
  const entries = Object.entries(value as Record<string, unknown>)
  if (entries.length === 0) return undefined
  const out: Record<string, string> = {}
  for (const [k, v] of entries) {
    if (k.trim().length === 0 || typeof v !== 'string') return undefined
    out[k] = v
  }
  return out
}
