import {
  hostBotIdForDevice,
  isTargetAllowedForBot,
  type BotKind,
  type BotScope,
  type BotTagsRecord,
  type HostAgentScope,
  type HostAgentStreamEvent,
} from '@starhive/protocol'

import type { WorkspaceAgentConfigService } from '../agentConfig/workspaceSync.js'
import {
  canManageCrossBotFlows,
  executeBotFlowTool,
  type BotFlowToolContext,
} from '../flow/botFlowTools.js'
import type { GitManager } from '../git/runner.js'
import type { LocalProjectsStore } from '../mesh/localProjects.js'
import type { HierarchicalMemoryStore } from '../memory/index.js'
import type { MissionService } from '../mission/missionService.js'
import type { TaskConfirmationStore } from './confirmationStore.js'
import { buildMemoryActor, createHostMemoryToolsBridge } from './memoryBridge.js'
import { mergeCompressionSpan } from './contextPruner.js'
import { ensureDeviceWorkspace } from './deviceWorkspace.js'
import {
  listManagedProjectDetails,
  registerManagedProject,
  resolveAllowedProjectRoots,
} from './projectAdmin.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostCronBridge } from './rpcDispatch.js'
import {
  deleteSkillSourceAdmin,
  listSkillSourcesAdmin,
  syncSkillSourceAdmin,
  upsertSkillSourceAdmin,
} from './skillSourcesAdmin.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID, DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'
import { dedupeTaskDetailDelivery } from '../shared/textSlice.js'
import type { HostTaskBridge } from './taskBridge.js'
import type { HostToolsBackend } from './tools.js'
import {
  applyRemoteTaskCopyBackend, createRemoteDeviceTaskBackend, getRemoteTaskDiffBackend,
  mergeRemoteTaskLocalBackend, registerRemoteProjectBackend, reopenRemoteTaskBackend,
  rollbackRemoteTaskChangesBackend, type RemoteBackendHelperDeps,
} from './toolsBackendRemote.js'
import type { HostBotCollaborationBridge } from './toolsShared.js'
import { applyTaskConfirmationState } from './turnConfirmations.js'
import type { DelegatedCreatedTask, DelegatedTurnContext } from './types.js'

export interface CreateToolsBackendDeps {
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
  getCronBridge: () => HostCronBridge | null
  emit: (hostId: string, scope: HostAgentScope, event: HostAgentStreamEvent) => void
  onTaskConfirmationTouched?: (chatId: string, state: 'awaiting_confirmation' | 'resolved') => void
  onTaskArchived?: (chatId: string) => void
  onTaskSent?: (chatId: string) => void
  delegationContext?: DelegatedTurnContext
  onTaskCreated?: (task: DelegatedCreatedTask) => void
  onRemoteTracked?: () => void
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
}

export function createHostToolsBackend(deps: CreateToolsBackendDeps): HostToolsBackend {
  const cron = (): HostCronBridge | null => deps.getCronBridge()
  const isRemoteDevice = (deviceId?: string): deviceId is string =>
    deviceId !== undefined &&
    deviceId.length > 0 &&
    deps.remote !== undefined &&
    deviceId !== deps.remote.selfDeviceId
  const skillDeps = {
    ...(deps.getWorkspaceAgentConfig !== undefined
      ? { getWorkspaceAgentConfig: deps.getWorkspaceAgentConfig }
      : {}),
    ...(deps.onAgentConfigChanged !== undefined
      ? { onAgentConfigChanged: deps.onAgentConfigChanged }
      : {}),
  }
  const selfDeviceId = deps.remote?.selfDeviceId ?? deps.botContext?.hostDeviceId ?? 'local-self'
  const selfBotId = deps.botContext?.id ?? hostBotIdForDevice(selfDeviceId)
  const selfBotName = deps.botContext?.name ?? 'Host Agent'
  const assertBotTargetAllowed = (targetDeviceId: string, projectPath?: string): void => {
    const scope = deps.botContext?.scope
    if (deps.botContext === undefined || scope === undefined || scope.enforceScope !== true) return
    const tags = deps.botContext.getBotTags?.()
    const allowed = isTargetAllowedForBot(
      { hostDeviceId: deps.botContext.hostDeviceId ?? selfDeviceId, scope },
      { deviceId: targetDeviceId, ...(projectPath !== undefined ? { projectPath } : {}) },
      tags,
    )
    if (!allowed) {
      throw new Error(
        `权限拒绝：目标 (${targetDeviceId}${projectPath !== undefined ? `:${projectPath}` : ''}) 不在 Bot「${deps.botContext.name}」显式声明的受限领地内（enforceScope=true）；可使用 delegate_to_bot 转发给对应领域 Bot 协同处理`,
      )
    }
  }
  const remoteHelperDeps = (): RemoteBackendHelperDeps => ({
    remote: deps.remote!, store: deps.store, confirmations: deps.confirmations, now: deps.now, assertBotTargetAllowed,
    ...(deps.botContext !== undefined ? { botContext: { id: deps.botContext.id, name: deps.botContext.name, ...(deps.botContext.scope?.enforceScope === true ? { enforceScope: true } : {}) } } : {}),
    ...(deps.onTaskArchived !== undefined ? { onTaskArchived: deps.onTaskArchived } : {}),
    ...(deps.onTaskCreated !== undefined ? { onTaskCreated: deps.onTaskCreated } : {}),
    ...(deps.onRemoteTracked !== undefined ? { onRemoteTracked: deps.onRemoteTracked } : {}),
  })

  return {
    listManagedProjects: () => deps.listManagedProjects().map(normalizeProjectPath),
    ...(deps.getMissionService !== undefined
      ? {
          missions: {
            getMission: async chatId => {
              const svc = deps.getMissionService!()
              if (svc === null) throw new Error('Mission 编排服务尚未就绪')
              return svc.getMission(chatId)
            },
            listMissions: async filter => {
              const svc = deps.getMissionService!()
              if (svc === null) return { missions: [] }
              return svc.listMissions(filter)
            },
            controlMission: async input => {
              const svc = deps.getMissionService!()
              if (svc === null) throw new Error('Mission 编排服务尚未就绪')
              return svc.controlMission(input)
            },
          },
        }
      : {}),
    ...(deps.remote !== undefined
      ? {
          listDevices: (includeOffline = true) => deps.remote!.cluster.listDevices(includeOffline),
          listClusterProjects: (deviceId?: string) => deps.remote!.cluster.listProjects(deviceId),
          delegateToRemoteHost: async (input, signal) => {
            const res = await deps.remote!.cluster.delegateToRemoteHost(
              input.deviceId,
              {
                ...(input.projectPath !== undefined ? { projectPath: input.projectPath } : {}),
                instruction: input.instruction,
              },
              signal,
            )
            if (res.affectedChatIds !== undefined) {
              for (const chatId of res.affectedChatIds) {
                deps.remote!.tracker.track({
                  deviceId: input.deviceId,
                  chatId,
                  projectPath: input.projectPath ?? '/',
                  relation: 'watched',
                })
              }
            }
            return res
          },
        }
      : {}),
    ...(deps.getBotCollaboration !== undefined
      ? {
          listBots: input => {
            const bridge = deps.getBotCollaboration!()
            if (bridge === null) return { selfBotId, bots: [] }
            return {
              selfBotId,
              bots: bridge.listBots({
                ...(input?.includeBuiltinHosts !== undefined
                  ? { includeBuiltinHosts: input.includeBuiltinHosts }
                  : {}),
                ...(input?.kind !== undefined ? { kind: input.kind } : {}),
                selfBotId,
              }),
            }
          },
          delegateToBot: async (input, signal) => {
            const bridge = deps.getBotCollaboration!()
            if (bridge === null) {
              return {
                ok: false,
                delegationId: 'unavailable',
                mode: input.mode ?? 'async',
                targetBotId: input.targetBotId,
                targetBotName: input.targetBotId,
                targetHostDeviceId: selfDeviceId,
                error: 'Bot 协作服务尚未就绪',
              }
            }
            const res = await bridge.delegateToBot({ ...input, callerBotId: selfBotId, callerBotName: selfBotName }, signal)
            if (res.ok) {
              const brief = input.instruction.replace(/\s+/g, ' ').trim().slice(0, 120)
              deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
                at: deps.now().toISOString(), kind: 'bot_delegation', refId: res.delegationId,
                line: `已向 Bot「${res.targetBotName}」(${res.targetBotId}) 转发需求（${res.mode}）：${brief}`,
              })
              if (deps.remote !== undefined && res.createdTasks && res.createdTasks.length > 0) {
                for (const t of res.createdTasks) {
                  const devId = t.deviceId ?? res.targetHostDeviceId
                  if (devId && devId !== selfDeviceId) deps.remote.tracker.track({ deviceId: devId, ...(t.deviceHostname ? { deviceHostname: t.deviceHostname } : {}), chatId: t.chatId, projectPath: t.projectPath || '/', title: t.title || t.chatId, ...(t.engine ? { engine: t.engine } : {}), relation: 'watched' })
                }
                deps.onRemoteTracked?.()
              }
            }
            return res
          },
        }
      : {}),
    getStateBoard: async (scope, projectPath, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        const res = await deps.remote!.cluster.getRemoteBoard(deviceId, { ...(projectPath !== undefined ? { projectPath } : {}) })
        return {
          ...res.board,
          activeTasks: res.board.activeTasks.map(t => ({ ...t, deviceId, deviceHostname: res.hostname, isRemote: true })),
          pendingDecisions: res.board.pendingDecisions.map(d => ({ ...d, deviceId, deviceHostname: res.hostname, isRemote: true })),
        }
      }
      if (deps.remote !== undefined && scope.kind === 'device') return deps.remote.buildEnrichedBoard(scope, projectPath)
      return deps.taskBridge.buildStateBoard(scope, projectPath)
    },
    getTaskDetail: async (chatId, scope, deviceId, options) =>
      isRemoteDevice(deviceId)
        ? dedupeTaskDetailDelivery(await deps.remote!.cluster.getRemoteTaskDetail(deviceId, chatId, options))
        : deps.taskBridge.getTaskDetail(chatId, scope, options),
    createTask: async input => {
      assertBotTargetAllowed(input.deviceId ?? selfDeviceId, input.projectPath)
      if (isRemoteDevice(input.deviceId)) {
        const res = await deps.remote!.cluster.createRemoteTask(input.deviceId, {
          projectPath: input.projectPath,
          title: input.title,
          prompt: input.prompt,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          ...(input.model !== undefined ? { model: input.model } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
          ...(input.workspaceMode !== undefined ? { workspaceMode: input.workspaceMode } : {}),
          ...(input.allowSharedInplace === true ? { allowSharedInplace: true } : {}),
          ...(input.deliveryOverride !== undefined
            ? { deliveryOverride: input.deliveryOverride }
            : {}),
          ...(input.taskIntent !== undefined ? { taskIntent: input.taskIntent } : {}),
          ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
          ...(input.idempotencyKey !== undefined ? { idempotencyKey: input.idempotencyKey } : {}),
          callerHostId: deps.botContext?.id ?? DEVICE_HOST_ID,
          ...(deps.botContext !== undefined
            ? { callerBotId: deps.botContext.id, callerBotName: deps.botContext.name }
            : {}),
        })
        const deviceHostname = deps.remote!.cluster.resolveHostname(input.deviceId)
        deps.remote!.tracker.track({
          deviceId: input.deviceId,
          deviceHostname,
          chatId: res.chatId,
          projectPath: res.projectPath,
          title: input.title,
          ...(input.engine !== undefined ? { engine: input.engine } : {}),
          relation: 'owner',
        })
        const out = { ...res, deviceId: input.deviceId, deviceHostname }
        deps.onTaskCreated?.({ chatId: res.chatId, projectPath: res.projectPath, title: input.title, ...(input.engine ? { engine: input.engine } : {}), deviceId: input.deviceId, deviceHostname })
        return out
      }
      const safeInput = { ...input }
      delete (safeInput as { delegation?: unknown }).delegation
      const localRes = await deps.taskBridge.createTask({
        ...safeInput,
        ...(deps.delegationContext !== undefined ? { delegation: deps.delegationContext } : {}),
      })
      deps.onTaskCreated?.({ chatId: localRes.chatId, projectPath: localRes.projectPath, title: input.title, ...(input.engine ? { engine: input.engine } : {}), deviceId: selfDeviceId })
      return localRes
    },
    mergeTaskLocal: async input => {
      if (isRemoteDevice(input.deviceId)) {
        return mergeRemoteTaskLocalBackend(remoteHelperDeps(), input.deviceId, input)
      }
      const res = await deps.taskBridge.mergeTaskLocal(input)
      if (res.archived === true) {
        deps.confirmations.resolve(input.chatId, deps.now().toISOString())
        deps.onTaskArchived?.(input.chatId)
        deps.store.appendArchiveDigest(DEVICE_HOST_ID, { at: deps.now().toISOString(), kind: 'task', refId: input.chatId, line: `已本地合并并归档任务 ${input.chatId}` })
      }
      return res
    },
    getTaskDiff: input =>
      isRemoteDevice(input.deviceId)
        ? getRemoteTaskDiffBackend(remoteHelperDeps(), input.deviceId, input)
        : deps.taskBridge.getTaskDiff(input),
    applyTaskCopy: async input => {
      if (isRemoteDevice(input.deviceId)) {
        return applyRemoteTaskCopyBackend(remoteHelperDeps(), input.deviceId, input)
      }
      const res = await deps.taskBridge.applyTaskCopy(input)
      if (res.archived === true) {
        deps.confirmations.resolve(input.chatId, deps.now().toISOString()); deps.onTaskArchived?.(input.chatId)
        deps.store.appendArchiveDigest(DEVICE_HOST_ID, { at: deps.now().toISOString(), kind: 'task', refId: input.chatId, line: `已回写副本并归档任务 ${input.chatId}` })
      }
      return res
    },
    rollbackTaskChanges: input =>
      isRemoteDevice(input.deviceId)
        ? rollbackRemoteTaskChangesBackend(remoteHelperDeps(), input.deviceId, input)
        : deps.taskBridge.rollbackTaskChanges(input),
    sendToTask: async input => {
      if (input.authorizeMissionStart === true && isRemoteDevice(input.deviceId)) {
        throw new Error('暂不支持跨设备签发 authorizeMissionStart 授权令牌')
      }
      const res = isRemoteDevice(input.deviceId)
        ? await deps.remote!.cluster.sendToRemoteTask(input.deviceId, {
            chatId: input.chatId,
            text: input.text,
            ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
            ...(input.taskIntent !== undefined ? { taskIntent: input.taskIntent } : {}),
            ...(input.notifyOn !== undefined ? { notifyOn: input.notifyOn } : {}),
            ...(input.origin !== undefined ? { origin: input.origin } : {}),
          })
        : await deps.taskBridge.sendToTask({
            ...input,
            ...(input.authorizeMissionStart === true ? { issuedByBotId: selfBotId } : {}),
          })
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
    promoteTaskWorkspace: async input => {
      const carry = input.carryUncommitted === 'drop' ? 'none' : input.carryUncommitted
      let res
      if (isRemoteDevice(input.deviceId)) {
        const tracked = deps.remote!.resolveTrackedTaskRef(input.chatId, input.deviceId)
        assertBotTargetAllowed(input.deviceId, tracked?.projectPath)
        res = await deps.remote!.cluster.promoteRemoteTask(input.deviceId, {
          chatId: input.chatId,
          ...(input.targetMode !== undefined ? { targetMode: input.targetMode } : {}),
          ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
          ...(input.branch !== undefined ? { branch: input.branch } : {}),
          ...(input.fetchRemote !== undefined ? { fetchRemote: input.fetchRemote } : {}),
          ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
          ...(carry !== undefined ? { carryUncommitted: carry } : {}),
          ...(input.handoffNotes !== undefined ? { handoffNotes: input.handoffNotes } : {}),
          ...(input.message !== undefined ? { message: input.message } : {}),
          ...(input.origin !== undefined ? { origin: input.origin } : {}),
          ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
        })
      } else {
        const ref = await deps.taskBridge.resolveTaskRef(input.chatId)
        assertBotTargetAllowed(selfDeviceId, ref?.projectPath)
        res = await deps.taskBridge.promoteTaskWorkspace(input)
      }
      if (res.promoted) {
        deps.confirmations.resolveIfCategory(input.chatId, ['plan_approval', 'review_result'], deps.now().toISOString())
        deps.onTaskSent?.(input.chatId)
      }
      return res
    },
    stopTask: (chatId, scope, deviceId) =>
      isRemoteDevice(deviceId)
        ? deps.remote!.cluster.stopRemoteTask(deviceId, chatId)
        : deps.taskBridge.stopTask(chatId, scope),
    archiveTask: async (chatId, scope, force, origin, deviceId) => {
      if (isRemoteDevice(deviceId)) {
        const res = await deps.remote!.cluster.archiveRemoteTask(
          deviceId,
          chatId,
          force,
          origin,
          deps.botContext?.id,
        )
        if (res.ok) {
          deps.remote!.tracker.untrack(deviceId, chatId)
          deps.confirmations.resolve(chatId, deps.now().toISOString())
          deps.onTaskArchived?.(chatId)
          deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
            at: deps.now().toISOString(),
            kind: 'task',
            refId: `${deviceId}:${chatId}`,
            line: `已归档回收远端任务 [${deps.remote!.cluster.resolveHostname(deviceId)}] ${chatId}${force ? '（强制）' : ''}`,
          })
        }
        return res
      }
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
    reopenTask: async input => {
      if (isRemoteDevice(input.deviceId)) {
        return reopenRemoteTaskBackend(remoteHelperDeps(), input.deviceId, input)
      }
      return deps.taskBridge.reopenTask({
        chatId: input.chatId, scope: input.scope,
        ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
      })
    },
    answerDecision: async input => {
      const res = isRemoteDevice(input.deviceId)
        ? await deps.remote!.cluster.answerRemoteDecision(input.deviceId, {
            chatId: input.chatId,
            kind: input.kind,
            requestId: input.requestId,
            ...(input.decision !== undefined ? { decision: input.decision } : {}),
            ...(input.answers !== undefined ? { answers: input.answers } : {}),
            ...(input.note !== undefined ? { note: input.note } : {}),
          })
        : await deps.taskBridge.answerDecision(input)
      if (res.ok) {
        deps.confirmations.resolve(input.chatId, deps.now().toISOString())
        deps.onTaskConfirmationTouched?.(input.chatId, 'resolved')
      }
      return res
    },
    resumeTaskDelivery: async input => {
      if (isRemoteDevice(input.deviceId)) {
        const tracked = deps.remote!.resolveTrackedTaskRef(input.chatId, input.deviceId)
        let targetProjectPath = tracked?.projectPath
        if (deps.botContext?.scope?.enforceScope === true && targetProjectPath === undefined) {
          assertBotTargetAllowed(input.deviceId)
          const detail = await deps.remote!.cluster.getRemoteTaskDetail(
            input.deviceId,
            input.chatId,
          )
          if (typeof detail.projectPath === 'string' && detail.projectPath.length > 0) {
            targetProjectPath = detail.projectPath
          }
        }
        assertBotTargetAllowed(input.deviceId, targetProjectPath)
        const res = await deps.remote!.cluster.resumeRemoteTaskDelivery(input.deviceId, {
          chatId: input.chatId,
          ...(input.reason !== undefined ? { reason: input.reason } : {}),
          ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
        })
        if (res.ok && res.resumed) {
          deps.confirmations.resolveIfCategory(
            input.chatId,
            ['ci_or_error', 'pr_merge'],
            deps.now().toISOString(),
          )
          deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
            at: deps.now().toISOString(),
            kind: 'task',
            refId: `${input.deviceId}:${input.chatId}`,
            line: `已恢复远端任务 [${deps.remote!.cluster.resolveHostname(input.deviceId)}] ${input.chatId} 的 PR 交付托管${input.reason ? `（原因：${input.reason}）` : ''}`,
            ...(targetProjectPath !== undefined ? { projectPath: targetProjectPath } : {}),
          })
        }
        return res
      }
      const ref = await deps.taskBridge.resolveTaskRef(input.chatId)
      if (ref !== null) {
        assertBotTargetAllowed(selfDeviceId, ref.projectPath)
      } else {
        assertBotTargetAllowed(selfDeviceId)
      }
      const res = await deps.taskBridge.resumeTaskDelivery({
        chatId: input.chatId,
        scope: input.scope,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      })
      if (res.ok && res.resumed) {
        deps.confirmations.resolveIfCategory(
          input.chatId,
          ['ci_or_error', 'pr_merge'],
          deps.now().toISOString(),
        )
        deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
          at: deps.now().toISOString(),
          kind: 'task',
          refId: input.chatId,
          line: `已恢复任务 ${input.chatId} 的 PR 交付托管${input.reason ? `（原因：${input.reason}）` : ''}`,
          ...(res.projectPath !== undefined ? { projectPath: res.projectPath } : {}),
        })
      }
      return res
    },
    setTaskConfirmationState: input =>
      applyTaskConfirmationState(
        {
          brokerRoot: deps.brokerRoot,
          confirmations: deps.confirmations,
          taskBridge: deps.taskBridge,
          ...(deps.remote !== undefined ? { remote: deps.remote } : {}),
          isRemoteDevice,
          now: deps.now,
          ...(deps.onTaskConfirmationTouched !== undefined
            ? { onTaskConfirmationTouched: deps.onTaskConfirmationTouched }
            : {}),
        },
        input,
      ),
    listCrons: (_scope, projectPath) => {
      const bridge = cron()
      if (bridge === null) return { jobs: [], recentRuns: [] }
      if (projectPath !== undefined) {
        return bridge.list({ kind: 'project', projectPath: normalizeProjectPath(projectPath) })
      }
      return bridge.list(DEVICE_HOST_SCOPE)
    },
    ...(deps.getFlowToolsContext !== undefined
      ? {
          canManageCrossBotFlows: () => {
            const ctx = deps.getFlowToolsContext!()
            return ctx !== null && canManageCrossBotFlows(ctx)
          },
          executeFlowTool: async (toolName, args, opts) => {
            const ctx = deps.getFlowToolsContext!()
            if (ctx === null) {
              return { ok: false, error: 'Unified Flow 引擎尚未就绪' }
            }
            return executeBotFlowTool(
              {
                ...ctx,
                ...(opts?.isEventTurn === true ? { isEventTurn: true } : {}),
                ...(opts?.isRemoteDelegatedTurn === true ? { isRemoteDelegatedTurn: true } : {}),
              },
              toolName,
              args,
            )
          },
        }
      : {}),
    memory: createHostMemoryToolsBridge({
      memoryStore: deps.memoryStore,
      actor: buildMemoryActor({
        ...(deps.botContext !== undefined ? { botContext: { id: deps.botContext.id, kind: deps.botContext.kind ?? 'scenario', name: deps.botContext.name, description: '', personaPrompt: '', ...(deps.botContext.hostDeviceId !== undefined ? { hostDeviceId: deps.botContext.hostDeviceId } : {}), ...(deps.botContext.scope !== undefined ? { scope: deps.botContext.scope } : {}), ...(deps.botContext.getBotTags !== undefined ? { getBotTags: deps.botContext.getBotTags } : {}) } } : {}),
        listManagedProjects: deps.listManagedProjects,
      }),
      ...(deps.onBotMemoryMutated !== undefined ? { onBotMemoryMutated: deps.onBotMemoryMutated } : {}),
    }),
    compressHistory: (hostId, startSeq, endSeq, summary) => {
      const merged = mergeCompressionSpan(deps.store.readCompressions(hostId), {
        startSeq,
        endSeq,
        summary,
        createdAt: deps.now().toISOString(),
        source: 'llm',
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
    registerProject: input => {
      if (isRemoteDevice(input.deviceId)) {
        return registerRemoteProjectBackend(remoteHelperDeps(), input.deviceId, input)
      }
      return registerManagedProject(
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
      )
    },
    createDeviceTask: async input => {
      if (isRemoteDevice(input.deviceId)) {
        return createRemoteDeviceTaskBackend(remoteHelperDeps(), input.deviceId, input)
      }
      assertBotTargetAllowed(selfDeviceId)
      const workspacePath = await ensureDeviceWorkspace(deps.brokerRoot, deps.getGit?.())
      const created = await deps.taskBridge.createTask({
        projectPath: workspacePath, title: input.title, prompt: input.prompt,
        taskIntent: input.taskIntent ?? 'ops', workspaceMode: input.workspaceMode ?? 'inplace', allowSharedInplace: input.allowSharedInplace ?? true,
        ...(input.engine !== undefined ? { engine: input.engine } : {}), ...(input.model !== undefined ? { model: input.model } : {}),
        ...(input.branch !== undefined ? { branch: input.branch } : {}), ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
        ...(deps.delegationContext !== undefined ? { delegation: deps.delegationContext } : {}),
      })
      deps.onTaskCreated?.({ chatId: created.chatId, projectPath: created.projectPath, title: input.title, ...(input.engine ? { engine: input.engine } : {}), deviceId: selfDeviceId })
      return created
    },
    getDeviceWorkspaceView: () => ({
      allowedRoots: resolveAllowedProjectRoots({
        ...(deps.homeDir !== undefined ? { homeDir: deps.homeDir } : {}),
        ...(deps.extraAllowedProjectRoots !== undefined
          ? { extraAllowedRoots: deps.extraAllowedProjectRoots }
          : {}),
      }),
      deviceWorkspaceReady: true,
    }),
    canManageSkillSources: () => {
      if (deps.botContext?.scope?.enforceScope === true && deps.botContext.kind !== 'starhive') {
        return false
      }
      return deps.getWorkspaceAgentConfig?.()?.canWrite() === true
    },
    listSkillSources: () => listSkillSourcesAdmin(skillDeps),
    upsertSkillSource: input => upsertSkillSourceAdmin(skillDeps, input),
    syncSkillSource: sourceId => syncSkillSourceAdmin(skillDeps, sourceId),
    deleteSkillSource: sourceId => deleteSkillSourceAdmin(skillDeps, sourceId),
  }
}
