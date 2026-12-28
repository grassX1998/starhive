import type { HostAgentScope } from '@starhive/protocol'

import { readChatMeta } from '../chat/log.js'
import type { Logger } from '../log.js'
import type { DeliveryAutopilot } from '../scm/deliveryAutopilot.js'
import { canAccessHostTask, isBotUiWorkspaceTask } from './botUiWorkspaceAuth.js'
import { normalizeProjectPath } from './storeHelpers.js'

export interface HostTaskDeliveryControlDeps {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId?: string
  getDeliveryAutopilot?: () => DeliveryAutopilot | null
  onTriggerTaskMonitorChat?: (chatId: string) => void
  invalidateStateBoardCache: () => void
  logger?: Logger
}

export interface HostResumeTaskDeliveryInput {
  chatId: string
  scope: HostAgentScope
  reason?: string
}

export interface HostResumeTaskDeliveryResult {
  ok: boolean
  resumed: boolean
  chatId: string
  code?: 'not_found' | 'not_task' | 'unavailable' | 'no_delivery' | 'not_paused'
  previousPhase?: string
  phase?: string
  projectPath?: string
  message?: string
}

export interface HostPauseTaskDeliveryInput {
  chatId: string
  scope: HostAgentScope
  reason?: string
}

export interface HostPauseTaskDeliveryResult {
  ok: boolean
  paused: boolean
  chatId: string
  code?: 'not_found' | 'not_task' | 'unavailable' | 'no_delivery' | 'already_paused'
  previousPhase?: string
  phase?: string
  projectPath?: string
  message?: string
}

/** 经由既有 `DeliveryAutopilot.handleUpdate({ action: 'resume' })` 恢复已暂停的 PR 自动交付托管。 */
export async function resumeTaskDeliveryImpl(
  deps: HostTaskDeliveryControlDeps,
  input: HostResumeTaskDeliveryInput,
): Promise<HostResumeTaskDeliveryResult> {
  const meta = await readChatMeta(deps.brokerRoot, input.chatId).catch(() => null)
  if (
    meta === null ||
    !canAccessHostTask({
      brokerRoot: deps.brokerRoot,
      deviceWorkspacePath: deps.deviceWorkspacePath,
      listManagedProjects: deps.listManagedProjects,
      ...(deps.selfBotId !== undefined ? { selfBotId: deps.selfBotId } : {}),
      meta,
      scope: input.scope,
    })
  ) {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'not_found',
      message: `任务不存在或不属于当前托管范围：${input.chatId}`,
    }
  }
  const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
  if (isBotUiWorkspaceTask(deps.brokerRoot, meta)) {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'no_delivery',
      projectPath,
      message: 'Bot UI 工作区采用原地本地提交模式，不支持 PR 交付托管恢复',
    }
  }
  if (meta.kind !== 'task') {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'not_task',
      message: `会话 ${input.chatId} 不是隔离 Task，不支持 PR 交付托管恢复`,
    }
  }
  const autopilot = deps.getDeliveryAutopilot?.() ?? null
  if (autopilot === null) {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'unavailable',
      message: '当前设备未启用 PR 交付托管服务',
    }
  }
  const current = await autopilot.getState(input.chatId)
  if (current === null) {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'no_delivery',
      projectPath,
      message: `任务 ${input.chatId} 尚未绑定 PR 交付托管，无法恢复`,
    }
  }
  if (current.phase !== 'paused') {
    return {
      ok: false,
      resumed: false,
      chatId: input.chatId,
      code: 'not_paused',
      previousPhase: current.phase,
      phase: current.phase,
      projectPath,
      message: `任务 ${input.chatId} 当前交付托管状态为 "${current.phase}"（非 paused），无需恢复`,
    }
  }
  const trimmedReason = input.reason?.trim()
  const updated = await autopilot.handleUpdate({
    chatId: input.chatId,
    action: 'resume',
    ...(trimmedReason !== undefined && trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
  })
  deps.onTriggerTaskMonitorChat?.(input.chatId)
  deps.invalidateStateBoardCache()
  deps.logger?.info(
    `hostAgent resume_task_delivery: chatId=${input.chatId} previousPhase=paused nextPhase=${updated.delivery.phase}${trimmedReason ? ` reason=${trimmedReason}` : ''}`,
  )
  return {
    ok: true,
    resumed: true,
    chatId: input.chatId,
    previousPhase: 'paused',
    phase: updated.delivery.phase,
    projectPath,
    message: trimmedReason
      ? `已恢复任务 ${input.chatId} 的 PR 交付托管（当前阶段：${updated.delivery.phase}；原因：${trimmedReason}）`
      : `已恢复任务 ${input.chatId} 的 PR 交付托管（当前阶段：${updated.delivery.phase}）`,
  }
}

/** 经由既有 `DeliveryAutopilot.handleUpdate({ action: 'pause' })` 可逆暂停 PR 自动交付托管。 */
export async function pauseTaskDeliveryImpl(
  deps: HostTaskDeliveryControlDeps,
  input: HostPauseTaskDeliveryInput,
): Promise<HostPauseTaskDeliveryResult> {
  const meta = await readChatMeta(deps.brokerRoot, input.chatId).catch(() => null)
  if (
    meta === null ||
    !canAccessHostTask({
      brokerRoot: deps.brokerRoot,
      deviceWorkspacePath: deps.deviceWorkspacePath,
      listManagedProjects: deps.listManagedProjects,
      ...(deps.selfBotId !== undefined ? { selfBotId: deps.selfBotId } : {}),
      meta,
      scope: input.scope,
    })
  ) {
    return {
      ok: false,
      paused: false,
      chatId: input.chatId,
      code: 'not_found',
      message: `任务不存在或不属于当前托管范围：${input.chatId}`,
    }
  }
  const projectPath = normalizeProjectPath(meta.projectPath ?? meta.cwd)
  if (isBotUiWorkspaceTask(deps.brokerRoot, meta)) {
    return {
      ok: false,
      paused: false,
      chatId: input.chatId,
      code: 'no_delivery',
      projectPath,
      message: 'Bot UI 工作区采用原地本地提交模式，不支持 PR 交付托管暂停',
    }
  }
  if (meta.kind !== 'task') {
    return {
      ok: false,
      paused: false,
      chatId: input.chatId,
      code: 'not_task',
      message: `会话 ${input.chatId} 不是隔离 Task，不支持 PR 交付托管暂停`,
    }
  }
  const autopilot = deps.getDeliveryAutopilot?.() ?? null
  if (autopilot === null) {
    return {
      ok: false,
      paused: false,
      chatId: input.chatId,
      code: 'unavailable',
      message: '当前设备未启用 PR 交付托管服务',
    }
  }
  const current = await autopilot.getState(input.chatId)
  if (current === null) {
    return {
      ok: false,
      paused: false,
      chatId: input.chatId,
      code: 'no_delivery',
      projectPath,
      message: `任务 ${input.chatId} 尚未绑定 PR 交付托管，无法暂停`,
    }
  }
  if (current.phase === 'paused') {
    return {
      ok: true,
      paused: false,
      chatId: input.chatId,
      code: 'already_paused',
      previousPhase: 'paused',
      phase: 'paused',
      projectPath,
      message: `任务 ${input.chatId} 的 PR 交付托管已处于 paused 状态，无需重复暂停`,
    }
  }
  const trimmedReason = input.reason?.trim()
  const updated = await autopilot.handleUpdate({
    chatId: input.chatId,
    action: 'pause',
    ...(trimmedReason !== undefined && trimmedReason.length > 0 ? { reason: trimmedReason } : {}),
  })
  deps.invalidateStateBoardCache()
  deps.logger?.info(
    `hostAgent pause_task_delivery: chatId=${input.chatId} previousPhase=${current.phase} nextPhase=${updated.delivery.phase}${trimmedReason ? ` reason=${trimmedReason}` : ''}`,
  )
  return {
    ok: true,
    paused: true,
    chatId: input.chatId,
    previousPhase: current.phase,
    phase: updated.delivery.phase,
    projectPath,
    message: trimmedReason
      ? `已暂停任务 ${input.chatId} 的 PR 交付托管（原阶段：${current.phase}；原因：${trimmedReason}；后续可随时通过 resume_task_delivery 恢复）`
      : `已暂停任务 ${input.chatId} 的 PR 交付托管（原阶段：${current.phase}；后续可随时通过 resume_task_delivery 恢复）`,
  }
}
