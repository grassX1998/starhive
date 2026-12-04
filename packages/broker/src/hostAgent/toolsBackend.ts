import type {
  CronJob,
  HostAgentScope,
  HostAgentStreamEvent,
  HostProposal,
  TaskConfirmationCategory,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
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
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'

export interface CreateToolsBackendDeps {
  brokerRoot: string
  homeDir?: string
  extraAllowedProjectRoots?: readonly string[]
  store: HostAgentStore
  proposals: ProposalStore
  confirmations: TaskConfirmationStore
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
  configureMemory: (
    scope: HostAgentScope,
    memory: string,
    memoryTarget?: HostAgentScope,
  ) => Promise<string>
  onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
  onTaskArchived?: (chatId: string) => void
  onTaskSent?: (chatId: string) => void
}

export function createHostToolsBackend(deps: CreateToolsBackendDeps): HostToolsBackend {
  const cron = (): HostCronBridge | null => deps.getCronBridge()
  const emitCrons = (jobs: CronJob[]): void => {
    deps.emit(DEVICE_HOST_ID, DEVICE_HOST_SCOPE, { type: 'crons_changed', jobs })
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
    listManagedProjects: () => deps.listManagedProjects().map(normalizeProjectPath),
    getStateBoard: (scope, projectPath) => deps.taskBridge.buildStateBoard(scope, projectPath),
    getTaskDetail: (chatId, scope) => deps.taskBridge.getTaskDetail(chatId, scope),
    createTask: input => deps.taskBridge.createTask(input),
    mergeTaskLocal: async input => {
      const res = await deps.taskBridge.mergeTaskLocal(input)
      if (res.archived === true) {
        deps.confirmations.resolve(input.chatId, deps.now().toISOString())
        deps.onTaskArchived?.(input.chatId)
      }
      return res
    },
    sendToTask: async input => {
      const res = await deps.taskBridge.sendToTask(input)
      if (res.ok) {
        deps.confirmations.resolveIfCategory(
          input.chatId,
          ['review_result', 'pr_merge'],
          deps.now().toISOString(),
        )
        deps.onTaskSent?.(input.chatId)
      }
      return res
    },
    stopTask: (chatId, scope) => deps.taskBridge.stopTask(chatId, scope),
    archiveTask: async (chatId, scope, force, origin) => {
      const res = await deps.taskBridge.archiveTask(chatId, scope, force, origin)
      if (res.ok) {
        deps.confirmations.resolve(chatId, deps.now().toISOString())
        deps.onTaskArchived?.(chatId)
        deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
          at: deps.now().toISOString(),
          kind: 'task',
          refId: chatId,
          line: `已归档回收任务 ${chatId}${force ? '（强制）' : ''}`,
          ...(res.projectPath !== undefined ? { projectPath: res.projectPath } : {}),
        })
      }
      return res
    },
    answerDecision: async input => {
      const res = await deps.taskBridge.answerDecision(input)
      if (res.ok) {
        deps.confirmations.resolve(input.chatId, deps.now().toISOString())
        deps.onTaskConfirmationTouched?.(input.chatId, 'resolved')
      }
      return res
    },
    setTaskConfirmationState: async input => {
      const nowIso = deps.now().toISOString()
      if (input.state === 'resolved') {
        deps.confirmations.resolve(input.chatId, nowIso)
        deps.onTaskConfirmationTouched?.(input.chatId, 'resolved')
        return { ok: true, state: 'resolved' }
      }
      const ref = await deps.taskBridge.resolveTaskRef(input.chatId)
      if (ref === null) {
        throw new Error(`未找到任务 ${input.chatId}，无法登记待确认状态`)
      }
      const category: TaskConfirmationCategory = input.category ?? 'review_result'
      deps.confirmations.upsertPending(
        {
          taskRef: ref,
          category,
          summary: input.summary ?? `任务「${ref.title}」等待你确认`,
        },
        nowIso,
      )
      deps.onTaskConfirmationTouched?.(input.chatId, 'awaiting_confirmation')
      return { ok: true, state: 'pending' }
    },
    listProposals: (_scope, status, projectPath) =>
      deps.proposals.list(DEVICE_HOST_ID, status, projectPath),
    getProposal: (_scope, proposalId) => deps.proposals.get(DEVICE_HOST_ID, proposalId),
    approveProposal: input => deps.approveProposal(input),
    rejectProposal: async input => (await deps.rejectProposal(input)).proposal,
    listCrons: (_scope, projectPath) => {
      const bridge = cron()
      if (bridge === null) return { jobs: [], recentRuns: [] }
      if (projectPath !== undefined) {
        return bridge.list({ kind: 'project', projectPath: normalizeProjectPath(projectPath) })
      }
      return bridge.list(DEVICE_HOST_SCOPE)
    },
    upsertCron: (input, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const job = bridge.upsert(input, callerScope)
      emitCrons(bridge.list(DEVICE_HOST_SCOPE).jobs)
      return job
    },
    toggleCron: (jobId, enabled, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const job = bridge.toggle(jobId, enabled, callerScope)
      emitCrons(bridge.list(DEVICE_HOST_SCOPE).jobs)
      return job
    },
    deleteCron: (jobId, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      const deletedScope = bridge.delete(jobId, callerScope)
      if (deletedScope !== null) emitCrons(bridge.list(DEVICE_HOST_SCOPE).jobs)
    },
    runCronNow: async (jobId, callerScope) => {
      const bridge = cron()
      if (bridge === null) throw new Error('Cron 调度器未就绪')
      return bridge.runNow(jobId, callerScope)
    },
    getMemory: projectPath => {
      if (projectPath === undefined) return deps.store.readMemory(DEVICE_HOST_ID)
      const norm = normalizeProjectPath(projectPath)
      const managed = deps.listManagedProjects().map(normalizeProjectPath)
      if (!managed.includes(norm)) {
        throw new Error(`项目路径 "${projectPath}" 不在当前设备已托管项目白名单中`)
      }
      return deps.store.readProjectMemory(norm)
    },
    updateMemory: (scope, content, projectPath) => {
      if (projectPath !== undefined) {
        return deps.configureMemory(scope, content, {
          kind: 'project',
          projectPath: normalizeProjectPath(projectPath),
        })
      }
      return deps.configureMemory(scope, content, DEVICE_HOST_SCOPE)
    },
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
