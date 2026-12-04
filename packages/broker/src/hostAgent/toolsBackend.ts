import type {
  CronJob,
  HostAgentScope,
  HostAgentStreamEvent,
  HostProposal,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import { mergeCompressionSpan } from './contextPruner.js'
import { listManagedProjectDetails, registerManagedProject } from './projectAdmin.js'
import type { ProposalStore } from './proposalStore.js'
import type { HostCronBridge } from './rpcDispatch.js'
import {
  deleteSkillSourceAdmin,
  listSkillSourcesAdmin,
  syncSkillSourceAdmin,
  upsertSkillSourceAdmin,
} from './skillSourcesAdmin.js'
import { hostIdForScope, normalizeProjectPath, type HostAgentStore } from './store.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'

const DELEGATE_TIMEOUT_MS = 120_000

export interface CreateToolsBackendDeps {
  brokerRoot: string
  homeDir?: string
  extraAllowedProjectRoots?: readonly string[]
  store: HostAgentStore
  proposals: ProposalStore
  taskBridge: HostTaskBridge
  now: () => Date
  listManagedProjects: () => string[]
  localProjects?: LocalProjectsStore | null
  getGit?: () => GitManager | undefined
  getWorkspaceAgentConfig?: () => WorkspaceAgentConfigService | null
  onAgentConfigChanged?: (rev: number) => void
  onProjectRegistered?: (projectPath: string) => Promise<void> | void
  getCronBridge: () => HostCronBridge | null
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  approveProposal: HostToolsBackend['approveProposal']
  rejectProposal: (input: {
    scope: HostAgentScope
    proposalId: string
    reason?: string
    dismissPermanently?: boolean
  }) => Promise<{ proposal: HostProposal }>
  configureMemory: (scope: HostAgentScope, memory: string) => Promise<string>
  sendUserMessageAndWait: (
    scope: HostAgentScope,
    text: string,
    parentSignal?: AbortSignal,
  ) => Promise<{ ok: boolean; text: string }>
}

export function createHostToolsBackend(deps: CreateToolsBackendDeps): HostToolsBackend {
  const cron = (): HostCronBridge | null => deps.getCronBridge()
  const emitCrons = (scope: HostAgentScope, jobs: CronJob[]): void => {
    deps.emit(hostIdForScope(scope), scope, { type: 'crons_changed', jobs })
  }
  const skillDeps = {
    ...(deps.getWorkspaceAgentConfig !== undefined
      ? { getWorkspaceAgentConfig: deps.getWorkspaceAgentConfig }
      : {}),
    ...(deps.onAgentConfigChanged !== undefined
      ? { onAgentConfigChanged: deps.onAgentConfigChanged }
      : {}),
  }

  return {
    getStateBoard: scope => deps.taskBridge.buildStateBoard(scope),
    getTaskDetail: (chatId, scope) => deps.taskBridge.getTaskDetail(chatId, scope),
    createTask: input => deps.taskBridge.createTask(input),
    sendToTask: input => deps.taskBridge.sendToTask(input),
    stopTask: (chatId, scope) => deps.taskBridge.stopTask(chatId, scope),
    archiveTask: async (chatId, scope, force, origin) => {
      const res = await deps.taskBridge.archiveTask(chatId, scope, force, origin)
      if (res.ok) {
        deps.store.appendArchiveDigest(hostIdForScope(scope), {
          at: deps.now().toISOString(),
          kind: 'task',
          refId: chatId,
          line: `已归档回收任务 ${chatId}${force ? '（强制）' : ''}`,
        })
      }
      return res
    },
    answerDecision: input => deps.taskBridge.answerDecision(input),
    listProposals: (scope, status) => deps.proposals.list(hostIdForScope(scope), status),
    getProposal: (scope, proposalId) => deps.proposals.get(hostIdForScope(scope), proposalId),
    approveProposal: input => deps.approveProposal(input),
    rejectProposal: async input => (await deps.rejectProposal(input)).proposal,
    listCrons: scope => cron()?.list(scope) ?? { jobs: [], recentRuns: [] },
    upsertCron: (input, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const job = bridge.upsert(input, callerScope)
      emitCrons(job.scope, bridge.list(job.scope).jobs)
      return job
    },
    toggleCron: (jobId, enabled, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const job = bridge.toggle(jobId, enabled, callerScope)
      emitCrons(job.scope, bridge.list(job.scope).jobs)
      return job
    },
    deleteCron: (jobId, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const deletedScope = bridge.delete(jobId, callerScope)
      if (deletedScope !== null) emitCrons(deletedScope, bridge.list(deletedScope).jobs)
    },
    runCronNow: async (jobId, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      return bridge.runNow(jobId, callerScope)
    },
    delegateToProjectHost: async (projectPath, instruction, signal) => {
      const normTarget = normalizeProjectPath(projectPath)
      const managed = deps.listManagedProjects().map(normalizeProjectPath)
      if (!managed.includes(normTarget)) {
        return {
          ok: false,
          text: `拒绝委派：项目路径 "${projectPath}" 不在当前设备已托管项目列表中`,
        }
      }
      const combined = AbortSignal.any([signal, AbortSignal.timeout(DELEGATE_TIMEOUT_MS)])
      return deps.sendUserMessageAndWait(
        { kind: 'project', projectPath: normTarget },
        instruction,
        combined,
      )
    },
    updateMemory: (scope, content) => deps.configureMemory(scope, content),
    compressHistory: (hostId, startSeq, endSeq, summary) => {
      const merged = mergeCompressionSpan(deps.store.readCompressions(hostId), {
        startSeq,
        endSeq,
        summary,
        createdAt: deps.now().toISOString(),
      })
      deps.store.writeCompressions(hostId, merged)
      return { spans: merged.length }
    },
    listProjects: () =>
      listManagedProjectDetails({
        store: deps.store,
        listManagedProjects: deps.listManagedProjects,
        ...(deps.localProjects !== undefined ? { localProjects: deps.localProjects } : {}),
        ...(deps.getGit?.() !== undefined ? { git: deps.getGit()! } : {}),
        getDeviceStateBoard: () => deps.taskBridge.buildStateBoard({ kind: 'device' }),
      }),
    registerProject: input =>
      registerManagedProject(
        {
          brokerRoot: deps.brokerRoot,
          ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
          ...(deps.extraAllowedProjectRoots !== undefined
            ? { extraAllowedRoots: deps.extraAllowedProjectRoots }
            : {}),
          store: deps.store,
          ...(deps.localProjects !== undefined ? { localProjects: deps.localProjects } : {}),
          ...(deps.getGit?.() !== undefined ? { git: deps.getGit()! } : {}),
          now: deps.now,
          ...(deps.onProjectRegistered !== undefined
            ? { onRegistered: deps.onProjectRegistered }
            : {}),
        },
        input,
      ),
    listSkillSources: () => listSkillSourcesAdmin(skillDeps),
    upsertSkillSource: input => upsertSkillSourceAdmin(skillDeps, input),
    syncSkillSource: sourceId => syncSkillSourceAdmin(skillDeps, sourceId),
    deleteSkillSource: sourceId => deleteSkillSourceAdmin(skillDeps, sourceId),
  }
}
