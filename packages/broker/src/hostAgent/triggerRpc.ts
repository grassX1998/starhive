import type {
  HostAgentScope,
  HostAgentTriggersCancelResponse,
  HostAgentTriggersListResponse,
  TaskTriggerCategory,
  TaskTriggerRecord,
  TaskTriggerRunRecord,
  TaskTriggerStatus,
} from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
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
      then.kind === 'archive_task') &&
    isLocal(then.target.deviceId)
  ) {
    ids.add(then.target.chatId)
  } else if (then.kind === 'wake_orchestrator' && isLocal(then.orchestratorDeviceId)) {
    ids.add(then.orchestratorChatId)
  }
  return [...ids]
}

async function isTriggerInProjectScope(
  record: TaskTriggerRecord,
  projectPath: string,
  brokerRoot: string,
  selfDeviceId: string | undefined,
  projectCache: Map<string, string | null>,
): Promise<boolean> {
  if (record.then.kind === 'create_task') {
    return normalizeProjectPath(record.then.projectPath) === projectPath
  }
  const chatIds = collectLocalChatIds(record, selfDeviceId)
  if (chatIds.length === 0) return false
  for (const chatId of chatIds) {
    let resolved = projectCache.get(chatId)
    if (resolved === undefined) {
      const meta = await readChatMeta(brokerRoot, chatId).catch(() => null)
      resolved = meta !== null ? normalizeProjectPath(taskProjectOf(meta)) : null
      projectCache.set(chatId, resolved)
    }
    if (resolved === projectPath) return true
  }
  return false
}

async function filterTriggersForScope(
  items: readonly TaskTriggerRecord[],
  scope: HostAgentScope,
  brokerRoot: string,
  selfDeviceId: string | undefined,
  projectCache: Map<string, string | null>,
): Promise<TaskTriggerRecord[]> {
  if (scope.kind === 'device') return [...items]
  const targetProject = normalizeProjectPath(scope.projectPath)
  const out: TaskTriggerRecord[] = []
  for (const item of items) {
    if (await isTriggerInProjectScope(item, targetProject, brokerRoot, selfDeviceId, projectCache)) {
      out.push(item)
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
  const projectCache = new Map<string, string | null>()
  const scoped = await filterTriggersForScope(
    candidates,
    scope,
    deps.brokerRoot,
    deps.selfDeviceId,
    projectCache,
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
              projectCache,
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
  return { triggers, recentRuns }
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

  const projectCache = new Map<string, string | null>()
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
        projectCache,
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
    projectCache,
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
