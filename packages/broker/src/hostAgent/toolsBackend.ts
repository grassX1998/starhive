import type {
  CronJob,
  HostAgentScope,
  HostAgentStreamEvent,
  HostProposal,
} from '@starhive/protocol'

import { mergeCompressionSpan } from './contextPruner.js'
import type { ProposalStore } from './proposalStore.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostCronBridge } from './rpcDispatch.js'
import { hostIdForScope, normalizeProjectPath, type HostAgentStore } from './store.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'

const DELEGATE_TIMEOUT_MS = 120_000

export interface CreateToolsBackendDeps {
  store: HostAgentStore
  proposals: ProposalStore
  taskBridge: HostTaskBridge
  remote: HostRemoteCoordinator
  now: () => Date
  listManagedProjects: () => string[]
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
  const isRemoteDevice = (deviceId: string | undefined): deviceId is string =>
    deviceId !== undefined && deviceId !== deps.remote.selfDeviceId

  const assertManagedLocalProject = (projectPath: string): string => {
    const norm = normalizeProjectPath(projectPath)
    const managed = deps.listManagedProjects().map(normalizeProjectPath)
    if (!managed.includes(norm)) {
      throw new Error(`项目路径 "${projectPath}" 不在当前设备已托管项目白名单中`)
    }
    return norm
  }

  return {
    listDevices: includeOffline => deps.remote.cluster.listDevices(includeOffline),
    listProjects: deviceId => deps.remote.cluster.listProjects(deviceId),
    getStateBoard: async (scope, options) => {
      if (isRemoteDevice(options?.deviceId)) {
        const res = await deps.remote.cluster.getRemoteBoard(options.deviceId, {
          ...(options.projectPath !== undefined ? { projectPath: options.projectPath } : {}),
        })
        const hostname = res.hostname || deps.remote.cluster.resolveHostname(options.deviceId)
        return {
          ...res.board,
          activeTasks: res.board.activeTasks.map(t => ({
            ...t,
            deviceId: options.deviceId,
            deviceHostname: hostname,
            isRemote: true,
          })),
          pendingDecisions: res.board.pendingDecisions.map(d => ({
            ...d,
            deviceId: options.deviceId,
            deviceHostname: hostname,
            isRemote: true,
          })),
        }
      }
      const board = await deps.remote.buildEnrichedBoard(scope)
      if (options?.projectPath !== undefined) {
        const norm = normalizeProjectPath(options.projectPath)
        return {
          ...board,
          activeTasks: board.activeTasks.filter(
            t => normalizeProjectPath(t.projectPath) === norm,
          ),
          pendingDecisions: board.pendingDecisions.filter(
            d => normalizeProjectPath(d.projectPath) === norm,
          ),
        }
      }
      return board
    },
    getTaskDetail: (chatId, scope, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        return deps.remote.cluster.getRemoteTaskDetail(deviceId, chatId)
      }
      return deps.taskBridge.getTaskDetail(chatId, scope)
    },
    createTask: async input => {
      if (isRemoteDevice(input.deviceId)) {
        const created = await deps.remote.cluster.createRemoteTask(input.deviceId, {
          projectPath: input.projectPath,
          title: input.title,
          prompt: input.prompt,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
          callerHostId: 'device:self',
        })
        deps.remote.tracker.track({
          deviceId: input.deviceId,
          chatId: created.chatId,
          projectPath: created.projectPath,
          title: input.title,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          relation: 'owner',
        })
        return {
          chatId: created.chatId,
          ...(created.branch !== undefined ? { branch: created.branch } : {}),
          deviceId: input.deviceId,
          projectPath: created.projectPath,
        }
      }
      const normProj = assertManagedLocalProject(input.projectPath)
      return deps.taskBridge.createTask({
        projectPath: normProj,
        title: input.title,
        prompt: input.prompt,
        ...(input.engine !== undefined ? { engine: input.engine } : {}),
        ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}),
        ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
      })
    },
    sendToTask: async input => {
      if (isRemoteDevice(input.deviceId)) {
        const res = await deps.remote.cluster.sendToRemoteTask(input.deviceId, {
          chatId: input.chatId,
          text: input.text,
          ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        })
        if (res.ok) {
          const detail = await deps.remote.cluster
            .getRemoteTaskDetail(input.deviceId, input.chatId)
            .catch(() => null)
          const projectPath =
            typeof detail?.projectPath === 'string' && detail.projectPath.length > 0
              ? detail.projectPath
              : '/'
          deps.remote.tracker.track({
            deviceId: input.deviceId,
            chatId: input.chatId,
            projectPath,
            ...(typeof detail?.title === 'string' ? { title: detail.title } : {}),
            relation: 'watched',
          })
        }
        return res
      }
      return deps.taskBridge.sendToTask(input)
    },
    stopTask: (chatId, scope, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        return deps.remote.cluster.stopRemoteTask(deviceId, chatId)
      }
      return deps.taskBridge.stopTask(chatId, scope)
    },
    archiveTask: async (chatId, scope, force, origin, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        if (origin === 'event' && !deps.remote.tracker.isOwner(deviceId, chatId)) {
          return {
            ok: false,
            reason: '权限拒绝：后台事件 Turn 仅允许安全回收由本总控发起（owner）的远端任务',
          }
        }
        const res = await deps.remote.cluster.archiveRemoteTask(deviceId, chatId, force, origin)
        if (res.ok) {
          deps.remote.tracker.untrack(deviceId, chatId)
          const hostLabel = deps.remote.cluster.resolveHostname(deviceId)
          deps.store.appendArchiveDigest(hostIdForScope(scope), {
            at: deps.now().toISOString(),
            kind: 'task',
            refId: `${deviceId}:${chatId}`,
            line: `已归档回收远端任务 [${hostLabel}] ${chatId}${force ? '（强制）' : ''}`,
          })
        }
        return res
      }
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
    answerDecision: input => {
      if (isRemoteDevice(input.deviceId)) {
        return deps.remote.cluster.answerRemoteDecision(input.deviceId, {
          chatId: input.chatId,
          kind: input.kind,
          requestId: input.requestId,
          ...(input.decision !== undefined ? { decision: input.decision } : {}),
          ...(input.answers !== undefined ? { answers: input.answers } : {}),
          ...(input.note !== undefined ? { note: input.note } : {}),
        })
      }
      return deps.taskBridge.answerDecision(input)
    },
    setTaskConfirmationState: input => {
      if (isRemoteDevice(input.deviceId)) {
        return deps.remote.cluster.setRemoteConfirmationState(input.deviceId, {
          chatId: input.chatId,
          state: input.state,
          ...(input.note !== undefined ? { note: input.note } : {}),
        })
      }
      return deps.taskBridge.setTaskConfirmationState(input)
    },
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
    delegateToRemoteHost: async (input, signal) => {
      if (signal.aborted) return { ok: false, text: '已中止远程委托' }
      if (!isRemoteDevice(input.deviceId)) {
        if (input.projectPath !== undefined) {
          const combined = AbortSignal.any([signal, AbortSignal.timeout(DELEGATE_TIMEOUT_MS)])
          return deps.sendUserMessageAndWait(
            { kind: 'project', projectPath: assertManagedLocalProject(input.projectPath) },
            input.instruction,
            combined,
          )
        }
        return { ok: false, text: '禁止向本机 Device Host 自委托' }
      }
      const res = await deps.remote.cluster.delegateToRemoteHost(input.deviceId, {
        ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
        instruction: input.instruction,
      })
      for (const chatId of res.affectedChatIds ?? []) {
        deps.remote.tracker.track({
          deviceId: input.deviceId,
          chatId,
          projectPath: input.projectPath ?? '/',
          relation: 'watched',
        })
      }
      return res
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
  }
}
