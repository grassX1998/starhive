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
import { patchChatMeta, readChatMeta, withChatMetaLock } from '../log.js'
import {
  captureNonGitBaseline,
  cleanupNonGitSnapshot,
  readNonGitManifest,
} from '../storage/nonGitSnapshot.js'
import {
  downgradeInplaceLeaseToReadonly,
  releaseInplaceLease,
  upgradeInplaceLeaseToWrite,
} from '../storage/workspaceLease.js'
import {
  assertTaintedTaskHumanConfirmed,
  isTaintedTaskSource,
  markFindingAdopted,
} from './taskGovernance.js'
import {
  isChatInactive,
  runWithChatLifecycleLock,
  runWithCwdLock,
  withInFlightTaskMutation,
} from './taskLifecycleGuard.js'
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
  return withInFlightTaskMutation(
    ctx,
    input.chatId,
    '该任务正在执行状态切换或工作区晋升，请勿重复操作',
    async (): Promise<TaskSetIntentResponse> => {
      const meta = await readChatMeta(ctx.root, input.chatId)
      if (meta === null) {
        throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
      }
      if (meta.kind !== 'task') {
        throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持切换任务意图阶段')
      }
      if (isChatInactive(meta)) {
        throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可切换意图阶段')
      }
      assertTaintedTaskHumanConfirmed(meta, 'task.setIntent', {
        ...(input.humanConfirmed !== undefined ? { humanConfirmed: input.humanConfirmed } : {}),
      })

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
          const inspected = await ctx.git
            .inspectDirectory(meta.projectPath ?? meta.cwd)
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

      // 慢准备阶段（不持 L1/L2，避免大目录快照阻塞并发归档）：非 Git 只读 inplace 升级写租约并补采基线快照
      const projectPath = meta.projectPath ?? meta.cwd
      const isReadonlyIntent = nextIntent === 'explore' || nextIntent === 'plan'
      let upgradedInplaceLease = false
      let capturedNewBaseline = false

      const rollbackIntentPrep = async (opts: { restoreReadonlyLease: boolean }): Promise<void> => {
        if (capturedNewBaseline) {
          await cleanupNonGitSnapshot(ctx.root, input.chatId).catch(() => undefined)
          capturedNewBaseline = false
        }
        if (upgradedInplaceLease) {
          if (opts.restoreReadonlyLease) {
            await downgradeInplaceLeaseToReadonly(ctx.root, projectPath, input.chatId).catch(
              () => undefined,
            )
          } else {
            await releaseInplaceLease(ctx.root, projectPath, input.chatId).catch(() => undefined)
          }
          upgradedInplaceLease = false
        }
      }

      if (
        nextIntent === 'execute' &&
        currentWorkspaceMode === 'inplace' &&
        meta.workspace?.readonly === true
      ) {
        try {
          await upgradeInplaceLeaseToWrite(ctx.root, projectPath, input.chatId, {
            ...(meta.workspace.sharedInplace === true ? { allowShared: true } : {}),
          })
          upgradedInplaceLease = true
          if (meta.workspace?.vcsKind === 'non-git') {
            const existingManifest = await readNonGitManifest(ctx.root, input.chatId)
            if (existingManifest === null) {
              capturedNewBaseline = true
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
        } catch (error) {
          await rollbackIntentPrep({ restoreReadonlyLease: true })
          throw error
        }
      }

      // 提交与唤醒阶段：遵守 L1(chatLifecycleLock) → L2(cwdLock) → L3(withChatMetaLock) 锁序
      const lockPath = meta.worktree?.path ?? meta.workspace?.rootPath ?? projectPath
      type IntentOutcome =
        | { status: 'missing' }
        | { status: 'inactive' }
        | { status: 'ok'; result: TaskSetIntentResponse }

      let outcome: IntentOutcome
      try {
        outcome = await runWithChatLifecycleLock(
          ctx,
          input.chatId,
          async (): Promise<IntentOutcome> => {
            const committed = await runWithCwdLock(ctx, lockPath, async () => {
              const commitRes = await withChatMetaLock(ctx.root, input.chatId, async () => {
                const current = await readChatMeta(ctx.root, input.chatId)
                if (current === null) return { status: 'missing' as const }
                if (isChatInactive(current)) return { status: 'inactive' as const }

                const currentPreviousIntent: TaskIntent = current.taskIntent ?? 'execute'
                // 同步更新 meta.taskIntent 与 workspace.readonly（基于最新 current 防止抹除并发写入字段）
                const nextWorkspace =
                  current.workspace !== undefined
                    ? isReadonlyIntent || isTaintedTaskSource(current)
                      ? { ...current.workspace, readonly: true }
                      : (() => {
                          const { readonly: _removed, ...rest } = current.workspace
                          return rest
                        })()
                    : undefined
                const nextRecyclePolicy =
                  current.recyclePolicy === undefined ||
                  current.recyclePolicy === deriveDefaultRecyclePolicy(currentPreviousIntent)
                    ? deriveDefaultRecyclePolicy(nextIntent)
                    : current.recyclePolicy
                const nowIso = ctx.now().toISOString()
                const adoptedFindingMeta =
                  nextIntent === 'execute'
                    ? markFindingAdopted(current.findingMeta, nowIso)
                    : undefined
                const updated = await patchChatMeta(ctx.root, input.chatId, {
                  taskIntent: nextIntent,
                  recyclePolicy: nextRecyclePolicy,
                  ...(nextWorkspace !== undefined ? { workspace: nextWorkspace } : {}),
                  ...(adoptedFindingMeta !== undefined ? { findingMeta: adoptedFindingMeta } : {}),
                  ...(isTaintedTaskSource(current) ? { triggerOrigin: 'external' } : {}),
                  updatedAt: nowIso,
                })
                if (updated === null) return { status: 'missing' as const }
                return {
                  status: 'committed' as const,
                  current,
                  updated,
                  previousIntent: currentPreviousIntent,
                  nextRecyclePolicy,
                }
              })

              // 切入 explore / plan 且当前为可写 inplace 时，确认活跃并退出 meta 锁后再降级写租约
              if (
                commitRes.status === 'committed' &&
                isReadonlyIntent &&
                (commitRes.current.workspace?.mode ??
                  (commitRes.current.worktree !== undefined ? 'worktree' : 'inplace')) ===
                  'inplace' &&
                commitRes.current.workspace?.readonly !== true
              ) {
                const activeProjectPath = commitRes.current.projectPath ?? commitRes.current.cwd
                await downgradeInplaceLeaseToReadonly(
                  ctx.root,
                  activeProjectPath,
                  input.chatId,
                ).catch(err => {
                  ctx.logger.warn(
                    `failed to downgrade inplace lease on task.setIntent('${nextIntent}') for ${input.chatId}: ${(err as Error).message}`,
                  )
                })
              }
              return commitRes
            })

            if (committed.status !== 'committed') {
              return { status: committed.status }
            }

            upgradedInplaceLease = false
            capturedNewBaseline = false
            ctx.listSummaryCache.delete(input.chatId)
            ctx.notifyChatsChanged()
            ctx.onTaskRecyclePolicyChanged?.(input.chatId, committed.nextRecyclePolicy)

            // 实时按 Task > Project > Node > Global 重算有效交付策略（非 execute 强制 none）
            const activeMeta = committed.updated
            let effectiveDeliveryMode: TaskSetIntentResponse['effectiveDeliveryMode']
            if (
              nextIntent !== 'execute' ||
              activeMeta.worktree === undefined ||
              activeMeta.workspace?.vcsKind === 'git-local'
            ) {
              effectiveDeliveryMode = 'none'
            } else {
              const activeProjectPath = activeMeta.projectPath ?? activeMeta.cwd
              const [projectDefaults, nodeDefaults] = await Promise.all([
                ctx.getProjectTaskDefaults
                  ?.(activeProjectPath)
                  .then(d => d?.deliveryDefaults)
                  .catch(() => undefined) ?? Promise.resolve(undefined),
                ctx.getNodeDeliveryDefaults?.().catch(() => undefined) ??
                  Promise.resolve(undefined),
              ])
              effectiveDeliveryMode = resolveEffectiveDeliveryPolicy(
                projectDefaults,
                activeMeta.deliveryOverride,
                nodeDefaults,
              ).mode
            }

            const transitionText = buildIntentTransitionText({
              previousIntent: committed.previousIntent,
              nextIntent,
              effectiveDeliveryMode,
              ...(input.message !== undefined ? { userMessage: input.message } : {}),
            })

            let notified = false
            if (transitionText.length > 0) {
              const latestBeforeWake = await readChatMeta(ctx.root, input.chatId)
              if (latestBeforeWake !== null && !isChatInactive(latestBeforeWake)) {
                await ctx.ensureHost(input.chatId)
                const runtime = ctx.runtimeFor(input.chatId)
                if (input.delivery === 'interrupt') {
                  await ctx
                    .requestHost(runtime, 'interrupt', { chatId: input.chatId })
                    .catch(() => undefined)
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
            }

            return {
              status: 'ok',
              result: {
                chatId: input.chatId,
                previousIntent: committed.previousIntent,
                taskIntent: nextIntent,
                effectiveDeliveryMode,
                ...(notified ? { notified: true } : {}),
              },
            }
          },
        )
      } catch (error) {
        await rollbackIntentPrep({ restoreReadonlyLease: true })
        throw error
      }

      if (outcome.status === 'missing') {
        await rollbackIntentPrep({ restoreReadonlyLease: false })
        throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
      }
      if (outcome.status === 'inactive') {
        await rollbackIntentPrep({ restoreReadonlyLease: false })
        throw new ChatOpError('CONFLICT', '任务已归档或已关闭，意图切换已中止并回滚')
      }
      return outcome.result
    },
  )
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
  return runWithChatLifecycleLock(ctx, input.chatId, async () => {
    const previousRecyclePolicy = await withChatMetaLock(ctx.root, input.chatId, async () => {
      const meta = await readChatMeta(ctx.root, input.chatId)
      if (meta === null) {
        throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
      }
      if (meta.kind !== 'task') {
        throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持更新自动回收策略')
      }
      if (isChatInactive(meta)) {
        throw new ChatOpError('BAD_REQUEST', '已关闭或已归档的 Task 不可更新自动回收策略')
      }
      await patchChatMeta(ctx.root, input.chatId, {
        recyclePolicy: input.recyclePolicy,
        updatedAt: ctx.now().toISOString(),
      })
      return meta.recyclePolicy
    })
    ctx.listSummaryCache.delete(input.chatId)
    ctx.notifyChatsChanged()
    ctx.onTaskRecyclePolicyChanged?.(input.chatId, input.recyclePolicy)

    return {
      chatId: input.chatId,
      ...(previousRecyclePolicy !== undefined ? { previousRecyclePolicy } : {}),
      recyclePolicy: input.recyclePolicy,
    }
  })
}
