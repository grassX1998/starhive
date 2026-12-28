import path from 'node:path'

import {
  areProjectPathsEqual,
  type HostAgentScope,
  type HostAgentTriggersCancelResponse,
  type HostAgentTriggersListResponse,
  type TaskTriggerCategory,
  type TaskTriggerRecord,
  type TaskTriggerRunRecord,
  type TaskTriggerStatus,
  type TaskTriggerTaskMeta,
} from '@starhive/protocol'

import { readChatMeta, type ChatMeta } from '../chat/log.js'
import { BrokerRequestError } from '../shared/errors.js'
import { DEVICE_HOST_SCOPE, normalizeProjectPath } from './storeHelpers.js'
import { taskProjectOf } from './taskBridgeHelpers.js'
import type { TaskTriggerEngine } from './triggerEngine.js'
import { isActiveTriggerStatus, triggerInvolvesChatId } from './triggerStore.js'

export interface ScopedTriggerRpcDeps {
  brokerRoot: string
  selfDeviceId?: string
  triggers: TaskTriggerEngine
  assertManagedScope: (scope: HostAgentScope) => HostAgentScope
  resolveRemoteTaskMeta?: (chatId: string, deviceId: string) => TaskTriggerTaskMeta | null
}

export interface ListScopedTriggersInput {
  scope?: HostAgentScope
  status?: TaskTriggerStatus | 'active' | 'all'
  chatId?: string
  ownerChatId?: string
  category?: TaskTriggerCategory
  limit?: number
}

export interface CancelScopedTriggersInput {
  scope?: HostAgentScope
  triggerId?: string
  chatId?: string
  ownerChatId?: string
  category?: TaskTriggerCategory
  reason?: string
}

function collectLocalChatIds(record: TaskTriggerRecord, selfDeviceId?: string): string[] {
  const ids = new Set<string>()
  const isLocal = (deviceId?: string) =>
    deviceId === undefined || (selfDeviceId !== undefined && deviceId === selfDeviceId)

  if (record.ownerChatId !== undefined) ids.add(record.ownerChatId)
  if (record.when.kind === 'task_event' && isLocal(record.when.target.deviceId)) {
    ids.add(record.when.target.chatId)
  } else if (record.when.kind === 'task_barrier') {
    for (const target of record.when.targets) {
      if (isLocal(target.deviceId)) ids.add(target.chatId)
    }
  }
  const then = record.then
  if (
    (then.kind === 'send_to_task' ||
      then.kind === 'stop_task' ||
      then.kind === 'restart_task' ||
      then.kind === 'archive_task' ||
      then.kind === 'promote_task') &&
    isLocal(then.target.deviceId)
  ) {
    ids.add(then.target.chatId)
  } else if (then.kind === 'wake_orchestrator' && isLocal(then.orchestratorDeviceId)) {
    ids.add(then.orchestratorChatId)
  } else if (then.kind === 'wake_mission') {
    ids.add(then.missionChatId)
  }
  return [...ids]
}

async function loadChatMetaCached(
  brokerRoot: string,
  chatId: string,
  metaCache: Map<string, ChatMeta | null>,
): Promise<ChatMeta | null> {
  if (metaCache.has(chatId)) return metaCache.get(chatId) ?? null
  const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
  metaCache.set(chatId, meta)
  return meta
}

async function isTriggerInProjectScope(
  record: TaskTriggerRecord,
  projectPath: string,
  brokerRoot: string,
  selfDeviceId: string | undefined,
  metaCache: Map<string, ChatMeta | null>,
): Promise<boolean> {
  if (record.then.kind === 'create_task') {
    return areProjectPathsEqual(normalizeProjectPath(record.then.projectPath), projectPath)
  }
  const chatIds = collectLocalChatIds(record, selfDeviceId)
  if (chatIds.length === 0) return false
  for (const chatId of chatIds) {
    const meta = await loadChatMetaCached(brokerRoot, chatId, metaCache)
    const resolved = meta !== null ? normalizeProjectPath(taskProjectOf(meta)) : null
    if (resolved !== null && areProjectPathsEqual(resolved, projectPath)) return true
  }
  return false
}

async function filterTriggersForScope(
  items: readonly TaskTriggerRecord[],
  scope: HostAgentScope,
  brokerRoot: string,
  selfDeviceId: string | undefined,
  metaCache: Map<string, ChatMeta | null>,
): Promise<TaskTriggerRecord[]> {
  if (scope.kind === 'device') return [...items]
  const targetProject = normalizeProjectPath(scope.projectPath)
  const out: TaskTriggerRecord[] = []
  for (const item of items) {
    if (await isTriggerInProjectScope(item, targetProject, brokerRoot, selfDeviceId, metaCache)) {
      out.push(item)
    }
  }
  return out
}

function collectRemoteTargets(
  record: TaskTriggerRecord,
  selfDeviceId?: string,
): Array<{ chatId: string; deviceId: string }> {
  const out = new Map<string, string>()
  const add = (chatId: string, deviceId?: string): void => {
    if (deviceId === undefined || deviceId.length === 0) return
    if (selfDeviceId !== undefined && deviceId === selfDeviceId) return
    out.set(chatId, deviceId)
  }
  if (record.when.kind === 'task_event') {
    add(record.when.target.chatId, record.when.target.deviceId)
  } else if (record.when.kind === 'task_barrier') {
    for (const target of record.when.targets) add(target.chatId, target.deviceId)
  }
  const then = record.then
  if (
    then.kind === 'send_to_task' ||
    then.kind === 'stop_task' ||
    then.kind === 'restart_task' ||
    then.kind === 'archive_task' ||
    then.kind === 'promote_task'
  ) {
    add(then.target.chatId, then.target.deviceId)
  } else if (then.kind === 'wake_orchestrator') {
    add(then.orchestratorChatId, then.orchestratorDeviceId)
  }
  return [...out.entries()].map(([chatId, deviceId]) => ({ chatId, deviceId }))
}

async function buildTaskMetaMap(
  triggers: readonly TaskTriggerRecord[],
  brokerRoot: string,
  selfDeviceId: string | undefined,
  metaCache: Map<string, ChatMeta | null>,
  resolveRemoteTaskMeta?: (chatId: string, deviceId: string) => TaskTriggerTaskMeta | null,
): Promise<Record<string, TaskTriggerTaskMeta>> {
  const out: Record<string, TaskTriggerTaskMeta> = {}
  const chatIds = new Set<string>()
  const remoteTargets = new Map<string, string>()
  for (const item of triggers) {
    for (const id of collectLocalChatIds(item, selfDeviceId)) {
      chatIds.add(id)
    }
    for (const target of collectRemoteTargets(item, selfDeviceId)) {
      remoteTargets.set(target.chatId, target.deviceId)
    }
  }
  for (const chatId of chatIds) {
    const meta = await loadChatMetaCached(brokerRoot, chatId, metaCache)
    const title = meta?.title?.trim()
    if (meta === null || title === undefined || title.length === 0) continue
    const projectRaw = taskProjectOf(meta)
    const projectName = projectRaw.length > 0 ? path.basename(projectRaw.replace(/[\\/]+$/, '')) : ''
    out[chatId] = {
      title: title.slice(0, 200),
      ...(projectName.length > 0 ? { projectName: projectName.slice(0, 128) } : {}),
      ...(meta.archived === true ? { archived: true } : {}),
    }
  }
  if (resolveRemoteTaskMeta !== undefined) {
    for (const [chatId, deviceId] of remoteTargets.entries()) {
      if (out[chatId] !== undefined) continue
      const remoteMeta = resolveRemoteTaskMeta(chatId, deviceId)
      if (remoteMeta !== null) out[chatId] = remoteMeta
    }
  }
  return out
}

function filterRunsForQuery(
  runs: readonly TaskTriggerRunRecord[],
  visibleTriggerIds: ReadonlySet<string>,
  input: ListScopedTriggersInput,
  restrictToVisibleIds: boolean,
): TaskTriggerRunRecord[] {
  return runs.filter(run => {
    if (restrictToVisibleIds && !visibleTriggerIds.has(run.triggerId)) return false
    if (input.ownerChatId !== undefined && run.ownerChatId !== input.ownerChatId) return false
    if (input.category !== undefined && run.category !== input.category) return false
    if (
      input.chatId !== undefined &&
      run.affectedChatId !== input.chatId &&
      run.ownerChatId !== input.chatId &&
      !visibleTriggerIds.has(run.triggerId)
    ) {
      return false
    }
    return true
  })
}

export async function listScopedTriggers(
  deps: ScopedTriggerRpcDeps,
  input: ListScopedTriggersInput,
): Promise<HostAgentTriggersListResponse> {
  const scope = deps.assertManagedScope(input.scope ?? DEVICE_HOST_SCOPE)
  const limit = Math.min(200, Math.max(1, input.limit ?? 200))
  const candidates = deps.triggers.store.list({
    ...(input.status !== undefined ? { status: input.status } : {}),
    ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
    ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
    ...(input.category !== undefined ? { category: input.category } : {}),
  })
  const metaCache = new Map<string, ChatMeta | null>()
  const scoped = await filterTriggersForScope(
    candidates,
    scope,
    deps.brokerRoot,
    deps.selfDeviceId,
    metaCache,
  )
  const triggers = scoped.slice(0, limit)

  const allScopedIds =
    scope.kind === 'project'
      ? new Set(
          (
            await filterTriggersForScope(
              deps.triggers.store.listAll(),
              scope,
              deps.brokerRoot,
              deps.selfDeviceId,
              metaCache,
            )
          ).map(t => t.id),
        )
      : new Set(scoped.map(t => t.id))

  const restrictRuns = scope.kind === 'project' || input.chatId !== undefined
  const recentRuns = filterRunsForQuery(
    deps.triggers.store.listRecentRuns(200),
    allScopedIds,
    input,
    restrictRuns,
  ).slice(0, limit)
  const taskMeta = await buildTaskMetaMap(
    triggers,
    deps.brokerRoot,
    deps.selfDeviceId,
    metaCache,
    deps.resolveRemoteTaskMeta,
  )
  return {
    triggers,
    recentRuns,
    ...(Object.keys(taskMeta).length > 0 ? { taskMeta } : {}),
  }
}

export async function cancelScopedTriggers(
  deps: ScopedTriggerRpcDeps,
  input: CancelScopedTriggersInput,
): Promise<HostAgentTriggersCancelResponse> {
  const scope = deps.assertManagedScope(input.scope ?? DEVICE_HOST_SCOPE)
  const hasFilter =
    input.triggerId !== undefined ||
    input.chatId !== undefined ||
    input.ownerChatId !== undefined ||
    input.category !== undefined
  if (!hasFilter) {
    throw new BrokerRequestError(
      'BAD_REQUEST',
      '取消触发器需至少指定 triggerId、chatId、ownerChatId 或 category 之一',
    )
  }

  const metaCache = new Map<string, ChatMeta | null>()
  if (input.triggerId !== undefined) {
    const existing = deps.triggers.store.get(input.triggerId)
    if (existing === null) return { cancelledIds: [] }
    if (input.ownerChatId !== undefined && existing.ownerChatId !== input.ownerChatId) {
      throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：不允许跨归属作用域取消其他触发器')
    }
    if (input.category !== undefined && existing.category !== input.category) {
      throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：目标触发器分类与请求作用域不匹配')
    }
    if (input.chatId !== undefined && !triggerInvolvesChatId(existing, input.chatId)) {
      throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：目标触发器不属于指定任务作用域')
    }
    if (scope.kind === 'project') {
      const targetProject = normalizeProjectPath(scope.projectPath)
      const inScope = await isTriggerInProjectScope(
        existing,
        targetProject,
        deps.brokerRoot,
        deps.selfDeviceId,
        metaCache,
      )
      if (!inScope) {
        throw new BrokerRequestError('UNAUTHORIZED', '权限拒绝：不允许跨项目作用域取消其他触发器')
      }
    }
    const cancelledIds = deps.triggers.cancelTriggers({
      triggerId: input.triggerId,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
    return { cancelledIds }
  }

  if (scope.kind === 'device' && (input.chatId !== undefined || input.ownerChatId !== undefined)) {
    const cancelledIds = deps.triggers.cancelTriggers({
      ...(input.chatId !== undefined ? { chatId: input.chatId } : {}),
      ...(input.ownerChatId !== undefined ? { ownerChatId: input.ownerChatId } : {}),
      ...(input.category !== undefined ? { category: input.category } : {}),
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    })
    return { cancelledIds }
  }

  const pending = deps.triggers.store.listPending().filter(t => {
    if (input.chatId !== undefined && !triggerInvolvesChatId(t, input.chatId)) return false
    if (input.ownerChatId !== undefined && t.ownerChatId !== input.ownerChatId) return false
    if (input.category !== undefined && t.category !== input.category) return false
    return true
  })
  const allowed = await filterTriggersForScope(
    pending,
    scope,
    deps.brokerRoot,
    deps.selfDeviceId,
    metaCache,
  )
  const cancelledIds: string[] = []
  for (const item of allowed) {
    cancelledIds.push(
      ...deps.triggers.cancelTriggers({
        triggerId: item.id,
        ...(input.reason !== undefined ? { reason: input.reason } : {}),
      }),
    )
  }
  return { cancelledIds }
}

export function countActiveTriggers(engine: TaskTriggerEngine | null): number {
  if (engine === null) return 0
  return engine.store.listAll().filter(t => isActiveTriggerStatus(t.status)).length
}
