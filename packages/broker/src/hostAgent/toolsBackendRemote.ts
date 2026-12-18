import type {
  EngineName,
  TaskApplyCopyResponse,
  TaskDiffResponse,
  TaskIntent,
  TaskLocalMergeStrategy,
  TaskRecyclePolicy,
  TaskReopenRecyclePolicy,
  TaskRollbackResponse,
  TaskCreateWorkspaceMode,
} from '@starhive/protocol'

import type { TaskConfirmationStore } from './confirmationStore.js'
import type { RegisterProjectInput, RegisterProjectResult } from './projectAdmin.js'
import type { HostRemoteCoordinator } from './remoteCoordinator.js'
import type { HostAgentStore } from './store.js'
import { DEVICE_HOST_ID } from './storeHelpers.js'
import type { DelegatedCreatedTask } from './types.js'

export interface RemoteBackendHelperDeps {
  remote: HostRemoteCoordinator
  store: HostAgentStore
  confirmations: TaskConfirmationStore
  now: () => Date
  botContext?: { id: string; name: string; enforceScope?: boolean }
  assertBotTargetAllowed: (targetDeviceId: string, projectPath?: string) => void
  onTaskArchived?: (chatId: string) => void
  onTaskCreated?: (task: DelegatedCreatedTask) => void
  onRemoteTracked?: () => void
}

async function resolveAndAssertRemoteTaskScope(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  chatId: string,
): Promise<{ projectPath?: string; title?: string }> {
  const tracked = deps.remote.resolveTrackedTaskRef(chatId, deviceId)
  let projectPath = tracked?.projectPath
  let title = tracked?.title
  if (deps.botContext?.enforceScope === true && projectPath === undefined) {
    deps.assertBotTargetAllowed(deviceId)
    const detail = await deps.remote.cluster.getRemoteTaskDetail(deviceId, chatId)
    if (typeof detail.projectPath === 'string' && detail.projectPath.length > 0) {
      projectPath = detail.projectPath
    }
    if (typeof detail.title === 'string' && detail.title.length > 0) {
      title = detail.title
    }
  }
  deps.assertBotTargetAllowed(deviceId, projectPath)
  return {
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(title !== undefined ? { title } : {}),
  }
}

export async function mergeRemoteTaskLocalBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: {
    chatId: string
    strategy?: TaskLocalMergeStrategy
    autoArchive?: boolean
    origin?: 'user' | 'event'
  },
): Promise<Record<string, unknown>> {
  const { projectPath } = await resolveAndAssertRemoteTaskScope(deps, deviceId, input.chatId)
  const res = await deps.remote.cluster.mergeRemoteTaskLocal(deviceId, {
    chatId: input.chatId,
    ...(input.strategy !== undefined ? { strategy: input.strategy } : {}),
    ...(input.autoArchive === true ? { autoArchive: true } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
  if (res.archived === true) {
    const nowIso = deps.now().toISOString()
    deps.remote.tracker.untrack(deviceId, input.chatId)
    deps.confirmations.resolve(input.chatId, nowIso)
    deps.onTaskArchived?.(input.chatId)
    deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: nowIso,
      kind: 'task',
      refId: `${deviceId}:${input.chatId}`,
      line: `已本地合并并归档远端任务 [${deps.remote.cluster.resolveHostname(deviceId)}] ${input.chatId}`,
      ...(projectPath !== undefined ? { projectPath } : {}),
    })
  }
  return res as unknown as Record<string, unknown>
}

export async function applyRemoteTaskCopyBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: {
    chatId: string
    overwriteConflicts?: boolean
    paths?: string[]
    autoArchive?: boolean
    autoApply?: boolean
    origin?: 'user' | 'event'
  },
): Promise<TaskApplyCopyResponse> {
  const { projectPath } = await resolveAndAssertRemoteTaskScope(deps, deviceId, input.chatId)
  const res = await deps.remote.cluster.applyRemoteTaskCopy(deviceId, {
    chatId: input.chatId,
    ...(input.overwriteConflicts !== undefined ? { overwriteConflicts: input.overwriteConflicts } : {}),
    ...(input.paths !== undefined ? { paths: input.paths } : {}),
    ...(input.autoArchive === true ? { autoArchive: true } : {}),
    ...(input.autoApply === true ? { autoApply: true } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
  if (res.archived === true) {
    const nowIso = deps.now().toISOString()
    deps.remote.tracker.untrack(deviceId, input.chatId)
    deps.confirmations.resolve(input.chatId, nowIso)
    deps.onTaskArchived?.(input.chatId)
    deps.store.appendArchiveDigest(DEVICE_HOST_ID, {
      at: nowIso,
      kind: 'task',
      refId: `${deviceId}:${input.chatId}`,
      line: `已回写副本并归档远端任务 [${deps.remote.cluster.resolveHostname(deviceId)}] ${input.chatId}`,
      ...(projectPath !== undefined ? { projectPath } : {}),
    })
  }
  return res
}

export async function getRemoteTaskDiffBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: { chatId: string; baseRef?: string; maxChars?: number },
): Promise<TaskDiffResponse> {
  await resolveAndAssertRemoteTaskScope(deps, deviceId, input.chatId)
  return deps.remote.cluster.getRemoteTaskDiff(deviceId, {
    chatId: input.chatId,
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
}

export async function rollbackRemoteTaskChangesBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: { chatId: string; paths?: string[]; origin?: 'user' | 'event' },
): Promise<TaskRollbackResponse | { ok: false; reason: 'policy_denied'; message: string }> {
  await resolveAndAssertRemoteTaskScope(deps, deviceId, input.chatId)
  return deps.remote.cluster.rollbackRemoteTaskChanges(deviceId, {
    chatId: input.chatId,
    ...(input.paths !== undefined ? { paths: input.paths } : {}),
    ...(input.origin !== undefined ? { origin: input.origin } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
}

export async function reopenRemoteTaskBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: { chatId: string; recyclePolicy?: TaskReopenRecyclePolicy },
): Promise<{
  ok: boolean
  chatId?: string
  recyclePolicy?: TaskRecyclePolicy
  alreadyActive?: boolean
  reason?: string
}> {
  const scopeInfo = await resolveAndAssertRemoteTaskScope(deps, deviceId, input.chatId)
  const res = await deps.remote.cluster.reopenRemoteTask(deviceId, {
    chatId: input.chatId,
    ...(input.recyclePolicy !== undefined ? { recyclePolicy: input.recyclePolicy } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
  if (res.ok) {
    let projectPath = scopeInfo.projectPath
    let title = scopeInfo.title
    if (projectPath === undefined || title === undefined) {
      const detail = await deps.remote.cluster
        .getRemoteTaskDetail(deviceId, input.chatId)
        .catch(() => null)
      if (projectPath === undefined && typeof detail?.projectPath === 'string' && detail.projectPath.length > 0) {
        projectPath = detail.projectPath
      }
      if (title === undefined && typeof detail?.title === 'string' && detail.title.length > 0) {
        title = detail.title
      }
    }
    deps.remote.tracker.track({
      deviceId,
      deviceHostname: deps.remote.cluster.resolveHostname(deviceId),
      chatId: input.chatId,
      projectPath: projectPath ?? '/',
      title: title ?? input.chatId,
      relation: 'owner',
    })
    deps.onRemoteTracked?.()
  }
  return res
}

export async function createRemoteDeviceTaskBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: {
    title: string
    prompt: string
    engine?: EngineName
    model?: string
    branch?: string
    baseRef?: string
    taskIntent?: TaskIntent
    workspaceMode?: TaskCreateWorkspaceMode
    allowSharedInplace?: boolean
  },
): Promise<{
  deviceId: string
  deviceHostname: string
  chatId: string
  branch?: string
  projectPath: string
  workspaceMode?: string
}> {
  deps.assertBotTargetAllowed(deviceId)
  const res = await deps.remote.cluster.createRemoteDeviceTask(deviceId, {
    title: input.title,
    prompt: input.prompt,
    taskIntent: input.taskIntent ?? 'ops',
    workspaceMode: input.workspaceMode ?? 'inplace',
    allowSharedInplace: input.allowSharedInplace ?? true,
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    ...(input.model !== undefined ? { model: input.model } : {}),
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    callerHostId: deps.botContext?.id ?? DEVICE_HOST_ID,
    ...(deps.botContext !== undefined
      ? { callerBotId: deps.botContext.id, callerBotName: deps.botContext.name }
      : {}),
  })
  const deviceHostname = deps.remote.cluster.resolveHostname(deviceId)
  deps.remote.tracker.track({
    deviceId,
    deviceHostname,
    chatId: res.chatId,
    projectPath: res.projectPath,
    title: input.title,
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    relation: 'owner',
  })
  deps.onRemoteTracked?.()
  deps.onTaskCreated?.({
    chatId: res.chatId,
    projectPath: res.projectPath,
    title: input.title,
    ...(input.engine !== undefined ? { engine: input.engine } : {}),
    deviceId,
    deviceHostname,
  })
  return { ...res, deviceId, deviceHostname }
}

export async function registerRemoteProjectBackend(
  deps: RemoteBackendHelperDeps,
  deviceId: string,
  input: RegisterProjectInput,
): Promise<RegisterProjectResult & { deviceId: string; deviceHostname: string }> {
  deps.assertBotTargetAllowed(deviceId, input.projectPath)
  const res = await deps.remote.cluster.registerRemoteProject(deviceId, {
    projectPath: input.projectPath,
    ...(input.name !== undefined ? { name: input.name } : {}),
    ...(input.createDir !== undefined ? { createDir: input.createDir } : {}),
    ...(input.initGit !== undefined ? { initGit: input.initGit } : {}),
    ...(input.scaffold !== undefined ? { scaffold: input.scaffold } : {}),
    ...(input.description !== undefined ? { description: input.description } : {}),
    ...(deps.botContext !== undefined ? { callerBotId: deps.botContext.id } : {}),
  })
  return {
    ...res,
    deviceId,
    deviceHostname: deps.remote.cluster.resolveHostname(deviceId),
  }
}
