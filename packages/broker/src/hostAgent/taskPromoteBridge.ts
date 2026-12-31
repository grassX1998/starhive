import { randomUUID } from 'node:crypto'

import type {
  ChatAttachment,
  HostAgentScope,
  TaskDeliveryOverride,
  TaskIntent,
  TaskPromoteTargetMode,
  TaskPromoteUncommittedStrategy,
  TaskPromoteWorkspaceResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../chat/errors.js'
import { readChatMeta, type TaskNotifyPolicy } from '../chat/log.js'
import type { ChatManager } from '../chat/manager.js'
import { assertTaintedTaskHumanConfirmed } from '../chat/managerParts/taskGovernance.js'
import { evaluateCopyEligibility } from '../chat/storage/copyWorkspace.js'
import type { GitManager } from '../git/runner.js'
import {
  assertEligibleOwnerPlanMeta,
  clearPendingMissionStartAuth,
  issueMissionStartAuthToken,
} from '../mission/ownerPlanBinding.js'
import { canAccessHostTask, isBotUiWorkspaceTask } from './botUiWorkspaceAuth.js'
import { validateHostForwardedAttachments } from './taskAttachments.js'
import { persistTaskNotifyPolicy } from './taskBridgeHelpers.js'

export interface HostTaskControlBridgeDeps {
  brokerRoot: string
  deviceWorkspacePath: string
  listManagedProjects: () => string[]
  selfBotId?: string
  getChat: () => ChatManager | null
  getGit?: () => GitManager | undefined
  invalidateStateBoardCache: () => void
  now: () => Date
}

export interface HostPromoteTaskWorkspaceInput {
  chatId: string
  scope: HostAgentScope
  targetMode?: TaskPromoteTargetMode
  baseRef?: string
  branch?: string
  fetchRemote?: boolean
  deliveryOverride?: TaskDeliveryOverride
  notifyOn?: TaskNotifyPolicy
  carryUncommitted?: TaskPromoteUncommittedStrategy | 'drop'
  handoffNotes?: string
  message?: string
  origin?: 'user' | 'event'
}

export type HostPromoteTaskWorkspaceResult =
  | ({ ok: true } & Extract<TaskPromoteWorkspaceResponse, { promoted: true }>)
  | ({ ok: true } & Extract<TaskPromoteWorkspaceResponse, { promoted: false }>)

export interface HostSendToTaskInput {
  chatId: string
  scope: HostAgentScope
  text: string
  delivery?: 'queue' | 'steer' | 'interrupt'
  taskIntent?: TaskIntent
  notifyOn?: TaskNotifyPolicy
  authorizeMissionStart?: boolean
  origin?: 'user' | 'event'
  issuedByBotId?: string
  attachments?: readonly ChatAttachment[]
}

export async function promoteTaskWorkspaceImpl(
  deps: HostTaskControlBridgeDeps,
  input: HostPromoteTaskWorkspaceInput,
): Promise<HostPromoteTaskWorkspaceResult> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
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
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }
  if (isBotUiWorkspaceTask(deps.brokerRoot, meta)) {
    throw new ChatOpError(
      'BAD_REQUEST',
      'Bot UI 工作区采用原地本地提交模式，不支持 Worktree 晋升',
    )
  }

  let targetMode: TaskPromoteTargetMode | undefined = input.targetMode
  if (targetMode === undefined) {
    const projectPath = meta.projectPath ?? meta.cwd
    let vcsKind = meta.workspace?.vcsKind
    if (vcsKind === undefined && deps.getGit?.()?.inspectDirectory !== undefined) {
      const inspected = await deps
        .getGit()!
        .inspectDirectory!(projectPath)
        .catch(() => null)
      vcsKind = inspected?.vcsKind
    }
    if (vcsKind === 'non-git') {
      const eligibility = await evaluateCopyEligibility(projectPath).catch(() => ({
        eligible: false,
        fileCount: 0,
        totalBytes: 0,
      }))
      targetMode = eligibility.eligible ? 'copy' : 'inplace-write'
    } else {
      targetMode = 'worktree'
    }
  }

  const normalizedCarry: TaskPromoteUncommittedStrategy | undefined =
    input.carryUncommitted === 'drop' ? 'none' : input.carryUncommitted

  const res = (await chat.dispatch('task.promoteWorkspace', {
    chatId: input.chatId,
    targetMode,
    ...(input.baseRef !== undefined ? { baseRef: input.baseRef } : {}),
    ...(input.branch !== undefined ? { branch: input.branch } : {}),
    ...(input.fetchRemote !== undefined ? { fetchRemote: input.fetchRemote } : {}),
    ...(input.deliveryOverride !== undefined ? { deliveryOverride: input.deliveryOverride } : {}),
    ...(normalizedCarry !== undefined ? { carryUncommitted: normalizedCarry } : {}),
    ...(input.handoffNotes !== undefined ? { handoffNotes: input.handoffNotes } : {}),
    ...(input.message !== undefined ? { message: input.message } : {}),
    humanConfirmed: input.origin === 'user',
    clientProto: 3,
  })) as TaskPromoteWorkspaceResponse

  if (res.promoted && input.notifyOn !== undefined) {
    await persistTaskNotifyPolicy(deps.brokerRoot, input.chatId, input.notifyOn)
  }

  deps.invalidateStateBoardCache()
  return { ok: true, ...res }
}

export async function sendToTaskImpl(
  deps: HostTaskControlBridgeDeps,
  input: HostSendToTaskInput,
): Promise<{ ok: boolean }> {
  const chat = deps.getChat()
  if (chat === null) throw new Error('ChatManager 未初始化')
  const meta = await readChatMeta(deps.brokerRoot, input.chatId)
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
    throw new Error(`任务不存在或越界：${input.chatId}`)
  }

  const humanConfirmed = input.origin === 'user'
  const effectiveIntent: TaskIntent = input.taskIntent ?? meta.taskIntent ?? 'execute'
  const validatedAttachments = await validateHostForwardedAttachments(input.attachments)

  // 1. 全量前置校验（任何写盘之前，避免半成功残留与矛盾组合）
  if (input.authorizeMissionStart === true) {
    if (input.origin !== 'user') {
      throw new Error('权限拒绝：authorizeMissionStart 仅允许在 user Turn 签发')
    }
    if (input.taskIntent !== undefined && input.taskIntent !== 'plan') {
      throw new ChatOpError(
        'BAD_REQUEST',
        `矛盾参数：同轮将 taskIntent 切换为 ${input.taskIntent} 与 authorizeMissionStart=true 互斥，仅 plan 意图的顶层 Task 支持签发 authorizeMissionStart 授权令牌`,
      )
    }
    const effectiveMeta = { ...meta, taskIntent: effectiveIntent }
    assertEligibleOwnerPlanMeta(effectiveMeta, input.chatId, { usage: 'mission_auth' })
  }

  if (input.taskIntent !== undefined && meta.kind === 'task') {
    if (meta.archived === true || meta.closedAt !== undefined) {
      throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可切换意图阶段')
    }
    assertTaintedTaskHumanConfirmed(meta, 'task.setIntent', { humanConfirmed })
    const currentWorkspaceMode =
      meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    if (input.taskIntent === 'execute' && currentWorkspaceMode === 'inplace') {
      let vcsKind = meta.workspace?.vcsKind
      if (vcsKind === undefined && deps.getGit?.()?.inspectDirectory !== undefined) {
        const inspected = await deps
          .getGit()!
          .inspectDirectory!(meta.projectPath ?? meta.cwd)
          .catch(() => null)
        vcsKind = inspected?.vcsKind
      }
      if (vcsKind === 'git-remote' || vcsKind === 'git-local') {
        throw new ChatOpError(
          'BAD_REQUEST',
          'Git 仓库的 inplace 任务不可直接热切为 execute（会解除主目录只读锁并丢失隔离 Worktree 与 PR 闭环），请改用 promote_task_workspace（或 task.promoteWorkspace）晋升至隔离 Worktree',
        )
      }
    }
  }

  // 2. 落盘 notifyOn 与一次性授权令牌（务必在唤醒 agent-host 前完成，消除 Agent 抢跑竞态）
  if (input.notifyOn !== undefined) {
    await persistTaskNotifyPolicy(deps.brokerRoot, input.chatId, input.notifyOn)
  }

  let issuedTokenAt: string | undefined
  if (input.authorizeMissionStart === true) {
    const token = await issueMissionStartAuthToken({
      brokerRoot: deps.brokerRoot,
      planChatId: input.chatId,
      now: deps.now,
      ...(input.issuedByBotId !== undefined ? { issuedByBotId: input.issuedByBotId } : {}),
      ...(input.taskIntent !== undefined ? { expectedNextIntent: input.taskIntent } : {}),
    })
    issuedTokenAt = token.issuedAt
  }

  // 3. 最后执行意图热切换或发送消息；若失败则回滚刚签发的未消费令牌
  try {
    if (input.taskIntent !== undefined && meta.kind === 'task') {
      await chat.dispatch('task.setIntent', {
        chatId: input.chatId,
        taskIntent: input.taskIntent,
        message: input.text,
        ...(input.delivery !== undefined ? { delivery: input.delivery } : {}),
        humanConfirmed,
        clientProto: 3,
      })
      deps.invalidateStateBoardCache()
      return { ok: true }
    }
    if (input.delivery === 'interrupt') {
      await chat.dispatch('chat.interrupt', { chatId: input.chatId }).catch(() => undefined)
    }
    await chat.dispatch('chat.send', {
      chatId: input.chatId,
      clientMessageId: `host-send-${randomUUID().slice(0, 12)}`,
      input: {
        kind: 'prompt',
        text: input.text,
        ...(validatedAttachments !== undefined && validatedAttachments.length > 0
          ? { attachments: validatedAttachments }
          : {}),
      },
      ...(input.delivery === 'steer' || input.delivery === 'queue'
        ? { delivery: input.delivery }
        : {}),
      clientProto: 3,
    })
    deps.invalidateStateBoardCache()
    return { ok: true }
  } catch (error) {
    if (issuedTokenAt !== undefined) {
      await clearPendingMissionStartAuth({
        brokerRoot: deps.brokerRoot,
        planChatId: input.chatId,
        issuedAt: issuedTokenAt,
        now: deps.now,
      }).catch(() => undefined)
    }
    throw error
  }
}
