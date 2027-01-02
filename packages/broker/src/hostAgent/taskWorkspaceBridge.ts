import type { HostAgentScope, TaskApplyCopyResponse, TaskDiffResponse, TaskRollbackResponse } from '@starhive/protocol'

import { readChatMeta, type ChatMeta } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { isTaintedTaskSource } from '../chat/managerParts/taskGovernance.js'
import { canAccessHostTask, isBotUiWorkspaceTask } from './botUiWorkspaceAuth.js'

export interface HostTaskWorkspaceBridgeDeps {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId?: string
  getChat: () => ChatManager | null
  checkArchiveOwnership?: (
    meta: ChatMeta,
    origin: 'user' | 'event',
    actorDeviceId?: string,
  ) => { allowed: boolean; reason?: string }
  clearTaskEvents?: (chatId: string) => void
  invalidateStateBoardCache: () => void
}

export interface HostGetTaskDiffInput {
  chatId: string
  scope: HostAgentScope
  baseRef?: string
  maxChars?: number
}

export interface HostApplyTaskCopyInput {
  deviceId?: string
  chatId: string
  scope: HostAgentScope
  overwriteConflicts?: boolean
  paths?: string[]
  autoArchive?: boolean
  autoApply?: boolean
  origin?: 'user' | 'event'
  taintSources?: readonly string[]
}

export interface HostRollbackTaskChangesInput {
  chatId: string
  scope: HostAgentScope
  paths?: string[]
  origin?: 'user' | 'event'
}

export type ApplyCopyGateResult = { allowed: true } | { allowed: false; reason: string }

/**
 * 后台事件 Turn 受控自动回写门禁（与 `evaluateEventTurnLocalMergeGate` 同级）：
 * - user Turn 直接放行（仍受底层 `handleTaskApplyCopy` 的高危路径与三方冲突校验约束）；
 * - event Turn 必须同时满足：Owner 归属校验、副本隔离 `copy` Task、任务显式开启 `autoApplyCopy === true`，且严禁 `overwriteConflicts === true`。
 */
export function evaluateEventTurnApplyCopyGate(input: {
  meta: ChatMeta
  origin: 'user' | 'event'
  overwriteConflicts?: boolean
  ownerCheck?: { allowed: boolean; reason?: string }
  taintSources?: readonly string[]
}): ApplyCopyGateResult {
  const { meta, origin, overwriteConflicts, ownerCheck, taintSources } = input
  if (origin !== 'event') return { allowed: true }
  const normalizedTaints = taintSources?.map(s => s.trim()).filter(s => s.length > 0) ?? []
  if (normalizedTaints.length > 0) {
    return {
      allowed: false,
      reason: `安全拦截：当前后台事件 Turn 包含外部不可信/CI 失败污点来源（${normalizedTaints.join(', ')}），禁止自动回写副本到主目录，请交由用户确认`,
    }
  }
  if (isTaintedTaskSource(meta)) {
    return {
      allowed: false,
      reason:
        '安全拦截：目标任务携带外部不可信来源污点，后台事件 Turn 禁止自动回写副本到主目录，请交由用户确认',
    }
  }
  if (ownerCheck !== undefined && !ownerCheck.allowed) {
    return {
      allowed: false,
      reason: ownerCheck.reason ?? '该任务由远端总控节点主控，后台事件禁止非 Owner 节点自动回写主目录',
    }
  }
  if (meta.kind !== 'task' || meta.workspace?.mode !== 'copy') {
    return {
      allowed: false,
      reason: '权限拒绝：后台事件 Turn 仅允许对非 Git 副本隔离（copy）Task 执行自动回写',
    }
  }
  if (meta.workspace.autoApplyCopy !== true) {
    return {
      allowed: false,
      reason:
        '权限拒绝：该任务未显式开启受控自动回写（autoApplyCopy=true），后台事件 Turn 不允许自动覆盖主目录，请登记待确认交由用户确认',
    }
  }
  if (overwriteConflicts === true) {
    return {
      allowed: false,
      reason: '权限拒绝：后台事件 Turn 禁止强制覆盖三方冲突（overwriteConflicts=true）',
    }
  }
  return { allowed: true }
}

function canAccess(deps: HostTaskWorkspaceBridgeDeps, meta: ChatMeta, scope: HostAgentScope): boolean {
  return canAccessHostTask({
    brokerRoot: deps.brokerRoot,
    deviceWorkspacePath: deps.deviceWorkspacePath,
    listManagedProjects: deps.listManagedProjects,
    ...(deps.selfBotId !== undefined ? { selfBotId: deps.selfBotId } : {}),
    meta,
    scope,
  })
}

export async function getTaskDiffImpl(
  deps: HostTaskWorkspaceBridgeDeps,
  input: HostGetTaskDiffInput,
): Promise<TaskDiffResponse> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
  if (meta === null || !canAccess(deps, meta, input.scope)) {
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }
  return (await chat.dispatch('task.diff', {
    chatId: input.chatId,
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.maxChars !== undefined ? { maxChars: input.maxChars } : {}),
  })) as TaskDiffResponse
}

export async function applyTaskCopyImpl(
  deps: HostTaskWorkspaceBridgeDeps,
  input: HostApplyTaskCopyInput,
): Promise<TaskApplyCopyResponse> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
  if (meta === null || !canAccess(deps, meta, input.scope)) {
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }
  if (isBotUiWorkspaceTask(deps.brokerRoot, meta)) {
    return {
      applied: false,
      written: [],
      deleted: [],
      conflicts: [],
      blockedReason: 'policy_denied',
      message: 'Bot UI 工作区采用原地本地提交模式，不支持副本回写',
    }
  }
  const origin = input.origin ?? 'user'
  const ownerCheck = deps.checkArchiveOwnership?.(meta, origin)
  const gate = evaluateEventTurnApplyCopyGate({
    meta,
    origin,
    ...(input.overwriteConflicts !== undefined ? { overwriteConflicts: input.overwriteConflicts } : {}),
    ...(ownerCheck !== undefined ? { ownerCheck } : {}),
    ...(input.taintSources !== undefined ? { taintSources: input.taintSources } : {}),
  })
  if (!gate.allowed) {
    return {
      applied: false,
      written: [],
      deleted: [],
      conflicts: [],
      blockedReason: 'policy_denied',
      message: gate.reason,
    }
  }
  const isGuarded = origin === 'event' || input.autoApply === true
  const res = (await chat.dispatch('task.applyCopy', {
    chatId: input.chatId,
    ...(isGuarded
      ? { autoApply: true }
      : input.overwriteConflicts !== undefined
        ? { overwriteConflicts: input.overwriteConflicts }
        : {}),
    ...(input.paths !== undefined && input.paths.length > 0 ? { paths: input.paths } : {}),
    ...(input.autoArchive === true ? { autoArchive: true } : {}),
  })) as TaskApplyCopyResponse
  if (res.archived === true) deps.clearTaskEvents?.(input.chatId)
  deps.invalidateStateBoardCache()
  return res
}

export async function rollbackTaskChangesImpl(
  deps: HostTaskWorkspaceBridgeDeps,
  input: HostRollbackTaskChangesInput,
): Promise<TaskRollbackResponse | { ok: false; reason: 'policy_denied'; message: string }> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
  if (meta === null || !canAccess(deps, meta, input.scope)) {
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }
  if ((input.origin ?? 'user') === 'event') {
    return {
      ok: false,
      reason: 'policy_denied',
      message: '权限拒绝：后台事件 Turn 不允许执行原地快照回滚（rollback_task_changes），请交由用户确认执行',
    }
  }
  const res = (await chat.dispatch('task.rollback', {
    chatId: input.chatId,
    ...(input.paths !== undefined && input.paths.length > 0 ? { paths: input.paths } : {}),
  })) as TaskRollbackResponse
  deps.invalidateStateBoardCache()
  return res
}
