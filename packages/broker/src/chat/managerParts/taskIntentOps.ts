import { randomUUID } from 'node:crypto'

import {
  deriveDefaultRecyclePolicy,
  resolveEffectiveDeliveryPolicy,
  taskSetIntentBodySchema,
  taskSetRecyclePolicyBodySchema,
  type TaskIntent,
  type TaskSetIntentResponse,
  type TaskSetRecyclePolicyResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import { patchChatMeta, readChatMeta } from '../log.js'
import { captureNonGitBaseline, readNonGitManifest } from '../storage/nonGitSnapshot.js'
import {
  downgradeInplaceLeaseToReadonly,
  upgradeInplaceLeaseToWrite,
} from '../storage/workspaceLease.js'
import {
  assertTaintedTaskHumanConfirmed,
  isTaintedTaskSource,
  markFindingAdopted,
} from './taskGovernance.js'
import type { ChatManagerOpsContext } from './types.js'

function describeEffectiveDeliveryMode(mode: TaskSetIntentResponse['effectiveDeliveryMode']): string {
  switch (mode) {
    case 'autopilot':
      return 'autopilot（完成开发与本地验证后，可直接 commit 并执行 starhive-task push 与 starhive-task pr create 自动托管交付）'
    case 'prompt':
      return 'prompt（完成开发与本地验证后，请先使用原生问题卡向用户确认交付方式，再执行 push 与 pr create）'
    case 'manual':
      return 'manual（完成本地开发、提交与验证后仅汇报结果，不主动 push 或创建 PR）'
    case 'none':
      return 'none（当前工作区无远端 PR 交付流程，完成本地任务与验证后直接汇报即可）'
  }
}

function buildIntentTransitionText(args: {
  previousIntent: TaskIntent
  nextIntent: TaskIntent
  effectiveDeliveryMode: TaskSetIntentResponse['effectiveDeliveryMode']
  userMessage?: string
}): string {
  const { previousIntent, nextIntent, effectiveDeliveryMode, userMessage } = args
  const trimmedMsg = userMessage?.trim() ?? ''
  if (previousIntent === nextIntent) {
    return trimmedMsg
  }

  let notice: string
  if (nextIntent === 'execute') {
    notice =
      `[Starhive 任务意图热切换：${previousIntent} → execute] 任务已切换为执行阶段（无需重启会话）。` +
      `当前实时生效的交付策略：${describeEffectiveDeliveryMode(effectiveDeliveryMode)}。`
  } else if (nextIntent === 'plan') {
    notice =
      `[Starhive 任务意图热切换：${previousIntent} → plan] 任务已切换为方案设计阶段，` +
      `当前不启用 PR 或本地合并交付（允许编写计划文档，禁止直接创建 PR）。` +
      `方案定稿后可按规模推进落地与监护：单阶段可调用 request_workspace_promotion 申请隔离工作区晋升，多阶段可调用 propose_mission 提议 Mission 并使用 get_managed_mission / update_mission_stages / control_mission 持续监护。`
  } else if (nextIntent === 'ops') {
    notice =
      `[Starhive 任务意图热切换：${previousIntent} → ops] 任务已切换为设备运维阶段，` +
      `无 PR 或本地合并交付流程，禁止执行 push 或创建 PR。`
  } else {
    notice =
      `[Starhive 任务意图热切换：${previousIntent} → explore] 任务已切换为只读调研阶段，` +
      `工作区已标记只读并禁止执行 push 或创建 PR。`
  }

  if (trimmedMsg.length > 0) {
    return `${notice}\n\n${trimmedMsg}`
  }
  if (nextIntent === 'execute') {
    return `${notice}\n\n请基于已确认方案开始实施并完成本地验证。`
  }
  return notice
}

export async function handleTaskSetIntentOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskSetIntentResponse> {
  if (!ctx.tasksAllowed()) {
    throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.setIntent 需要协商 tasks.v1')
  }
  const parsed = taskSetIntentBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.setIntent body')
  }
  const input = parsed.data
  const meta = await readChatMeta(ctx.root, input.chatId)
  if (meta === null) {
    throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
  }
  if (meta.kind !== 'task') {
    throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持切换任务意图阶段')
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可切换意图阶段')
  }
  assertTaintedTaskHumanConfirmed(meta, 'task.setIntent', {
    ...(input.humanConfirmed !== undefined ? { humanConfirmed: input.humanConfirmed } : {}),
  })

  const previousIntent: TaskIntent = meta.taskIntent ?? 'execute'
  const nextIntent: TaskIntent = input.taskIntent

  // Git 仓库 inplace → execute 防呆守卫：默认拦截，引导走 promote_task_workspace 晋升至隔离 Worktree
  const currentWorkspaceMode =
    meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
  if (
    nextIntent === 'execute' &&
    currentWorkspaceMode === 'inplace' &&
    input.allowInplaceExecute !== true
  ) {
    let vcsKind = meta.workspace?.vcsKind
    if (vcsKind === undefined && ctx.git?.inspectDirectory !== undefined) {
      const inspected = await ctx.git.inspectDirectory(meta.projectPath ?? meta.cwd).catch(() => null)
      vcsKind = inspected?.vcsKind
    }
    if (vcsKind === 'git-remote' || vcsKind === 'git-local') {
      throw new ChatOpError(
        'BAD_REQUEST',
        'Git 仓库的 inplace 任务不可直接热切为 execute（会解除主目录只读锁并丢失隔离 Worktree 与 PR 闭环），请改用 promote_task_workspace（或 task.promoteWorkspace）晋升至隔离 Worktree',
      )
    }
  }

  // 非 Git 只读 inplace 任务热切为 execute：先原子升级独占写锁，再补采非 Git 基线快照；
  // 切入 explore / plan 且当前为可写 inplace 时，主动降级独占写锁为只读租约。
  const projectPath = meta.projectPath ?? meta.cwd
  const isReadonlyIntent = nextIntent === 'explore' || nextIntent === 'plan'
  let upgradedInplaceLease = false
  if (
    nextIntent === 'execute' &&
    currentWorkspaceMode === 'inplace' &&
    meta.workspace?.readonly === true
  ) {
    await upgradeInplaceLeaseToWrite(ctx.root, projectPath, input.chatId, {
      ...(meta.workspace.sharedInplace === true ? { allowShared: true } : {}),
    })
    upgradedInplaceLease = true
    if (meta.workspace?.vcsKind === 'non-git') {
      const existingManifest = await readNonGitManifest(ctx.root, input.chatId)
      if (existingManifest === null) {
        await captureNonGitBaseline(ctx.root, input.chatId, projectPath, {
          ...(ctx.home !== undefined ? { homeDir: ctx.home } : {}),
          ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
        }).catch(err => {
          ctx.logger.warn(
            `failed to capture non-git baseline on task.setIntent for ${input.chatId}: ${(err as Error).message}`,
          )
        })
      }
    }
  } else if (
    isReadonlyIntent &&
    currentWorkspaceMode === 'inplace' &&
    meta.workspace?.readonly !== true
  ) {
    await downgradeInplaceLeaseToReadonly(ctx.root, projectPath, input.chatId).catch(err => {
      ctx.logger.warn(
        `failed to downgrade inplace lease on task.setIntent('${nextIntent}') for ${input.chatId}: ${(err as Error).message}`,
      )
    })
  }

  // 同步更新 meta.taskIntent 与 workspace.readonly（explore / plan 及污点任务保持只读，仅切至 execute / ops 且非污点解除只读）
  const nextWorkspace =
    meta.workspace !== undefined
      ? isReadonlyIntent || isTaintedTaskSource(meta)
        ? { ...meta.workspace, readonly: true }
        : (() => {
            const { readonly: _removed, ...rest } = meta.workspace
            return rest
          })()
      : undefined

  const nextRecyclePolicy =
    meta.recyclePolicy === undefined ||
    meta.recyclePolicy === deriveDefaultRecyclePolicy(previousIntent)
      ? deriveDefaultRecyclePolicy(nextIntent)
      : meta.recyclePolicy

  const nowIso = ctx.now().toISOString()
  const adoptedFindingMeta =
    nextIntent === 'execute' ? markFindingAdopted(meta.findingMeta, nowIso) : undefined
  try {
    await patchChatMeta(ctx.root, input.chatId, {
      taskIntent: nextIntent,
      recyclePolicy: nextRecyclePolicy,
      ...(nextWorkspace !== undefined ? { workspace: nextWorkspace } : {}),
      ...(adoptedFindingMeta !== undefined ? { findingMeta: adoptedFindingMeta } : {}),
      ...(isTaintedTaskSource(meta) ? { triggerOrigin: 'external' } : {}),
      updatedAt: nowIso,
    })
  } catch (err) {
    if (upgradedInplaceLease) {
      await downgradeInplaceLeaseToReadonly(ctx.root, projectPath, input.chatId).catch(() => {})
    }
    throw err
  }
  ctx.listSummaryCache.delete(input.chatId)
  ctx.notifyChatsChanged()
  ctx.onTaskRecyclePolicyChanged?.(input.chatId, nextRecyclePolicy)

  // 实时按 Task > Project > Node > Global 重算有效交付策略（非 execute 强制 none）
  let effectiveDeliveryMode: TaskSetIntentResponse['effectiveDeliveryMode']
  if (
    nextIntent !== 'execute' ||
    meta.worktree === undefined ||
    meta.workspace?.vcsKind === 'git-local'
  ) {
    effectiveDeliveryMode = 'none'
  } else {
    const projectPath = meta.projectPath ?? meta.cwd
    const [projectDefaults, nodeDefaults] = await Promise.all([
      ctx.getProjectTaskDefaults?.(projectPath).then(d => d?.deliveryDefaults).catch(() => undefined) ??
        Promise.resolve(undefined),
      ctx.getNodeDeliveryDefaults?.().catch(() => undefined) ?? Promise.resolve(undefined),
    ])
    effectiveDeliveryMode = resolveEffectiveDeliveryPolicy(
      projectDefaults,
      meta.deliveryOverride,
      nodeDefaults,
    ).mode
  }

  const transitionText = buildIntentTransitionText({
    previousIntent,
    nextIntent,
    effectiveDeliveryMode,
    ...(input.message !== undefined ? { userMessage: input.message } : {}),
  })

  let notified = false
  if (transitionText.length > 0) {
    await ctx.ensureHost(input.chatId)
    const runtime = ctx.runtimeFor(input.chatId)
    if (input.delivery === 'interrupt') {
      await ctx.requestHost(runtime, 'interrupt', { chatId: input.chatId }).catch(() => undefined)
    }
    await ctx.requestHost(runtime, 'send', {
      chatId: input.chatId,
      clientMessageId: `intent-${randomUUID().slice(0, 12)}`,
      input: { kind: 'prompt', text: transitionText },
      ...(input.delivery === 'steer' || input.delivery === 'queue'
        ? { delivery: input.delivery }
        : {}),
      clientProto: 3,
    })
    notified = true
  }

  return {
    chatId: input.chatId,
    previousIntent,
    taskIntent: nextIntent,
    effectiveDeliveryMode,
    ...(notified ? { notified: true } : {}),
  }
}

export async function handleTaskSetRecyclePolicyOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskSetRecyclePolicyResponse> {
  if (!ctx.tasksAllowed()) {
    throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.setRecyclePolicy 需要协商 tasks.v1')
  }
  const parsed = taskSetRecyclePolicyBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.setRecyclePolicy body')
  }
  const input = parsed.data
  const meta = await readChatMeta(ctx.root, input.chatId)
  if (meta === null) {
    throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
  }
  if (meta.kind !== 'task') {
    throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持更新自动回收策略')
  }
  if (meta.archived === true || meta.closedAt !== undefined) {
    throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可更新自动回收策略')
  }

  const previousRecyclePolicy = meta.recyclePolicy
  await patchChatMeta(ctx.root, input.chatId, {
    recyclePolicy: input.recyclePolicy,
    updatedAt: ctx.now().toISOString(),
  })
  ctx.listSummaryCache.delete(input.chatId)
  ctx.notifyChatsChanged()
  ctx.onTaskRecyclePolicyChanged?.(input.chatId, input.recyclePolicy)

  return {
    chatId: input.chatId,
    ...(previousRecyclePolicy !== undefined ? { previousRecyclePolicy } : {}),
    recyclePolicy: input.recyclePolicy,
  }
}
