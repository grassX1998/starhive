import type {
  ChatArchiveReason,
  TaskArchiveResponse,
  TaskMergeGateBlock,
} from '@starhive/protocol'

import {
  listChatMetas,
  loadChatState,
  patchMissionLedger,
  readChatMeta,
  readMissionLedger,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import {
  disposeChatRuntimeFromContext,
  invalidateSummaryCache,
  patchChatMetaAndInvalidate,
} from './runtimeLifecycle.js'
import { countRunningTasks } from '../storage/state-reducer.js'
import {
  evaluateOwnerPlanAutoArchiveEligibility,
  releasePlanTaskMissionLock,
} from '../../mission/ownerPlanBinding.js'
import type { ChatManagerOpsContext } from './types.js'

export interface TaskArchiveOrchestratorInput {
  chatId: string
  force?: boolean
  archiveSubtasks?: boolean
  forceSubtasks?: boolean
  archiveChildren?: boolean
  forceChildren?: boolean
  archiveOwnerPlan?: boolean
  keepBranch?: boolean
  rollbackChanges?: boolean
  origin?: 'user' | 'event'
}

export interface TaskArchiveOrchestratorDeps {
  ctx: ChatManagerOpsContext
  closeChatInternal: (chatId: string) => Promise<void>
}

/**
 * 反向保护门禁：当非 `force` 归档一个持有 `managedMissionId` 的 Plan Task，
 * 且关联 Mission 尚未归档并处于非终态（planning/running/paused/waiting_decision/waiting_trigger）时，
 * 拒绝单删并返回明确的 `active_mission` 阻断信息，防止产生孤儿 Mission。
 */
export async function checkActiveManagedMissionArchiveBlock(
  root: string,
  meta: Pick<ChatMeta, 'chatId' | 'managedMissionId'>,
): Promise<TaskMergeGateBlock | null> {
  const missionId = meta.managedMissionId?.trim()
  if (missionId === undefined || missionId.length === 0 || missionId === meta.chatId) {
    return null
  }
  const [missionMeta, ledger] = await Promise.all([
    readChatMeta(root, missionId).catch(() => null),
    readMissionLedger(root, missionId).catch(() => null),
  ])
  if (missionMeta === null || missionMeta.archived === true || ledger === null) {
    return null
  }
  if (ledger.phase === 'completed' || ledger.phase === 'cancelled') {
    return null
  }
  return {
    reason: 'active_mission',
    missionChatId: missionId,
    missionPhase: ledger.phase,
    message: `该方案正托管活跃 Mission（${missionId}，状态：${ledger.phase}），请先归档或取消该 Mission，或使用 force 强制归档`,
  }
}

async function isTaskActivelyRunningInManager(
  ctx: ChatManagerOpsContext,
  chatId: string,
): Promise<boolean> {
  const runtime = ctx.runtimes.get(chatId)
  if (runtime?.connected !== true) return false
  const meta = await readChatMeta(ctx.root, chatId).catch(() => null)
  if (meta === null) return false
  const loaded = await loadChatState(ctx.root, meta).catch(() => null)
  if (loaded === null) return false
  if (loaded.state.turnState === 'running') return true
  const bg = countRunningTasks(loaded.state.runningTools, loaded.state.turnState)
  return bg.runningSubagents > 0 || bg.runningBgTasks > 0
}

/**
 * 归档 L2 长程编排任务（`taskKind === 'orchestrator'`）：
 * - 免 Worktree / 免写租约清理；
 * - 门禁检查未归档的下属 L3 Execution Task（`orchestrator.parentTaskId === chatId`）；
 * - 支持 `archiveChildren: true` 级联归档本地子任务，否则返回 `active_children` 拦截；
 * - 同步收口 `mission.json` 终态并落盘归档元数据；
 * - 在退出 `withCwdLock` 后按 `archiveOwnerPlan` 策略安全同步联动归档来源 Plan Task（与 #639 守卫对齐且幂等无死锁）。
 */
export async function archiveOrchestratorTask(
  deps: TaskArchiveOrchestratorDeps,
  input: TaskArchiveOrchestratorInput,
  archiveChildFn: (childInput: TaskArchiveOrchestratorInput) => Promise<TaskArchiveResponse>,
): Promise<TaskArchiveResponse> {
  const { ctx, closeChatInternal } = deps
  const { root, logger, now, notifyChatsChanged } = ctx
  const initialMeta = await ctx.requireMeta(input.chatId)
  const lockPath = initialMeta.workspace?.rootPath ?? initialMeta.cwd

  const lockedResult = await ctx.withCwdLock(
    lockPath,
    async (): Promise<
      | { immediate: TaskArchiveResponse }
      | {
          immediate?: undefined
          missionChatId: string
          archiveReason: ChatArchiveReason
          ownerPlanChatId?: string
          missionCompletedAt?: string
        }
    > => {
      const latest = await ctx.requireMeta(input.chatId)
      if (latest.archived === true) {
        await disposeChatRuntimeFromContext(ctx, latest.chatId, true)
        return {
          immediate: {
            archived: true,
            reason: latest.archiveReason ?? 'completed',
            cleanup: {
              worktreeRemoved: false,
              branchDeleted: false,
              terminalsKilled: 0,
              sharedByOthers: false,
            },
          },
        }
      }

      // 1. 扫描所有未归档且归属当前 Orchestrator 的本地 L3 子任务
      const allMetas = await listChatMetas(root)
      const activeChildren = allMetas.filter(
        m =>
          m.chatId !== latest.chatId &&
          m.kind === 'task' &&
          m.archived !== true &&
          m.orchestrator?.parentTaskId === latest.chatId,
      )

      if (activeChildren.length > 0) {
        if (input.archiveChildren === true) {
          const remainingIds: string[] = []
          for (const child of activeChildren) {
            try {
              const res = await archiveChildFn({
                chatId: child.chatId,
                force: input.forceChildren === true || input.force === true,
                archiveSubtasks: input.archiveSubtasks ?? true,
                forceSubtasks: input.forceSubtasks ?? input.force === true,
              })
              if (!res.archived) {
                remainingIds.push(child.chatId)
              }
            } catch {
              remainingIds.push(child.chatId)
            }
          }
          if (remainingIds.length > 0 && input.force !== true) {
            return {
              immediate: {
                archived: false,
                blocked: {
                  reason: 'active_children',
                  activeChildIds: remainingIds.slice(0, 64),
                },
              },
            }
          }
        } else if (input.force !== true) {
          return {
            immediate: {
              archived: false,
              blocked: {
                reason: 'active_children',
                activeChildIds: activeChildren.map(c => c.chatId).slice(0, 64),
              },
            },
          }
        }
      }

      // 2. 记录原账本结案时间，关闭可能存在的底层会话并更新 mission.json 终态
      const beforeLedger = await readMissionLedger(root, latest.chatId).catch(() => null)
      const missionCompletedAt =
        beforeLedger?.phase === 'completed'
          ? (beforeLedger.finalSummary?.completedAt ?? beforeLedger.updatedAt)
          : undefined

      await closeChatInternal(latest.chatId)
      const stamp = now().toISOString()
      const archiveReason: ChatArchiveReason = input.force === true ? 'abandoned' : 'completed'

      const patchedLedger = await patchMissionLedger(root, latest.chatId, current => {
        if (current.phase === 'completed' || current.phase === 'cancelled') {
          return current
        }
        return {
          ...current,
          phase: input.force === true ? 'cancelled' : 'completed',
          updatedAt: stamp,
        }
      })
      const ledgerForRelease =
        patchedLedger ?? beforeLedger ?? (await readMissionLedger(root, latest.chatId).catch(() => null))
      if (ledgerForRelease?.ownerPlanChatId !== undefined) {
        await releasePlanTaskMissionLock({
          brokerRoot: root,
          planChatId: ledgerForRelease.ownerPlanChatId,
          missionChatId: latest.chatId,
          nowIso: stamp,
          ...(ctx.onTaskRecyclePolicyChanged !== undefined
            ? { onRecyclePolicyChanged: ctx.onTaskRecyclePolicyChanged }
            : {}),
          invalidateChatSummary: id => invalidateSummaryCache(ctx, id),
        }).catch(() => undefined)
      }

      // 3. 落盘归档元数据
      await withChatMetaLock(root, latest.chatId, async () => {
        await patchChatMetaAndInvalidate(ctx, latest.chatId, {
          archived: true,
          archiveReason,
          closedAt: latest.closedAt ?? stamp,
          updatedAt: stamp,
          ...(latest.workspace !== undefined
            ? { workspace: { ...latest.workspace, cleanedAt: stamp } }
            : {}),
        })
      })

      await disposeChatRuntimeFromContext(ctx, latest.chatId, true)
      return {
        missionChatId: latest.chatId,
        archiveReason,
        ...(ledgerForRelease?.ownerPlanChatId !== undefined
          ? { ownerPlanChatId: ledgerForRelease.ownerPlanChatId }
          : {}),
        ...(missionCompletedAt !== undefined ? { missionCompletedAt } : {}),
      }
    },
  )

  if (lockedResult.immediate !== undefined) {
    return lockedResult.immediate
  }

  // 4. 在退出 cwdLock 后同步安全联动归档来源 Plan Task（避免与同 cwd 的 inplace Plan 死锁，且先于 onChatArchived 防 #639 竞态）
  let archivedOwnerPlanChatId: string | undefined
  const { missionChatId, archiveReason, ownerPlanChatId, missionCompletedAt } = lockedResult
  const shouldAttemptOwnerPlan =
    ownerPlanChatId !== undefined &&
    ownerPlanChatId !== missionChatId &&
    input.archiveOwnerPlan !== false &&
    (input.archiveOwnerPlan === true || input.force !== true)

  if (shouldAttemptOwnerPlan) {
    try {
      if (input.archiveOwnerPlan === true) {
        const planMeta = await readChatMeta(root, ownerPlanChatId).catch(() => null)
        if (
          planMeta !== null &&
          planMeta.archived !== true &&
          planMeta.kind === 'task' &&
          planMeta.taskKind !== 'orchestrator' &&
          planMeta.managedMissionId === missionChatId
        ) {
          const planRes = await archiveChildFn({
            chatId: ownerPlanChatId,
            force: input.force === true,
            archiveSubtasks: input.archiveSubtasks ?? true,
            forceSubtasks: input.forceSubtasks ?? input.force === true,
            ...(input.origin !== undefined ? { origin: input.origin } : {}),
          })
          if (planRes.archived) {
            archivedOwnerPlanChatId = ownerPlanChatId
          }
        }
      } else {
        const eligibility = await evaluateOwnerPlanAutoArchiveEligibility({
          brokerRoot: root,
          planChatId: ownerPlanChatId,
          missionChatId,
          ...(missionCompletedAt !== undefined ? { missionCompletedAt } : {}),
          isTaskActivelyRunning: id => isTaskActivelyRunningInManager(ctx, id),
        })
        if (eligibility.eligible) {
          const planRes = await archiveChildFn({
            chatId: ownerPlanChatId,
            force: false,
            archiveSubtasks: input.archiveSubtasks ?? true,
            ...(input.origin !== undefined ? { origin: input.origin } : {}),
          })
          if (planRes.archived) {
            archivedOwnerPlanChatId = ownerPlanChatId
          }
        }
      }
    } catch (error) {
      logger.warn(
        `task.archive ${missionChatId}: sync archive ownerPlanChatId ${ownerPlanChatId} skipped: ${(error as Error).message}`,
      )
    }
  }

  notifyChatsChanged()
  ctx.onChatArchived?.(missionChatId)

  return {
    archived: true,
    reason: archiveReason,
    cleanup: {
      worktreeRemoved: false,
      branchDeleted: false,
      terminalsKilled: 0,
      sharedByOthers: false,
    },
    ...(archivedOwnerPlanChatId !== undefined ? { archivedOwnerPlanChatId } : {}),
  }
}
