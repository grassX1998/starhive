import type { ChatArchiveReason, TaskArchiveResponse } from '@starhive/protocol'

import {
  listChatMetas,
  patchChatMeta,
  patchMissionLedger,
  readMissionLedger,
  withChatMetaLock,
} from '../log.js'
import { releasePlanTaskMissionLock } from '../../mission/ownerPlanBinding.js'
import type { ChatManagerOpsContext } from './types.js'

export interface TaskArchiveOrchestratorInput {
  chatId: string
  force?: boolean
  archiveSubtasks?: boolean
  forceSubtasks?: boolean
  archiveChildren?: boolean
  forceChildren?: boolean
  keepBranch?: boolean
  rollbackChanges?: boolean
}

export interface TaskArchiveOrchestratorDeps {
  ctx: ChatManagerOpsContext
  closeChatInternal: (chatId: string) => Promise<void>
}

/**
 * 归档 L2 长程编排任务（`taskKind === 'orchestrator'`）：
 * - 免 Worktree / 免写租约清理；
 * - 门禁检查未归档的下属 L3 Execution Task（`orchestrator.parentTaskId === chatId`）；
 * - 支持 `archiveChildren: true` 级联归档本地子任务，否则返回 `active_children` 拦截；
 * - 同步收口 `mission.json` 终态并落盘归档元数据。
 */
export async function archiveOrchestratorTask(
  deps: TaskArchiveOrchestratorDeps,
  input: TaskArchiveOrchestratorInput,
  archiveChildFn: (childInput: TaskArchiveOrchestratorInput) => Promise<TaskArchiveResponse>,
): Promise<TaskArchiveResponse> {
  const { ctx, closeChatInternal } = deps
  const { root, now, notifyChatsChanged, listSummaryCache } = ctx
  const initialMeta = await ctx.requireMeta(input.chatId)
  const lockPath = initialMeta.workspace?.rootPath ?? initialMeta.cwd

  return ctx.withCwdLock(lockPath, async (): Promise<TaskArchiveResponse> => {
    const latest = await ctx.requireMeta(input.chatId)
    if (latest.archived === true) {
      return {
        archived: true,
        reason: latest.archiveReason ?? 'completed',
        cleanup: {
          worktreeRemoved: false,
          branchDeleted: false,
          terminalsKilled: 0,
          sharedByOthers: false,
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
            archived: false,
            blocked: {
              reason: 'active_children',
              activeChildIds: remainingIds.slice(0, 64),
            },
          }
        }
      } else if (input.force !== true) {
        return {
          archived: false,
          blocked: {
            reason: 'active_children',
            activeChildIds: activeChildren.map(c => c.chatId).slice(0, 64),
          },
        }
      }
    }

    // 2. 关闭可能存在的底层会话并更新 mission.json 终态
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
    const ledgerForRelease = patchedLedger ?? (await readMissionLedger(root, latest.chatId).catch(() => null))
    if (ledgerForRelease?.ownerPlanChatId !== undefined) {
      await releasePlanTaskMissionLock({
        brokerRoot: root,
        planChatId: ledgerForRelease.ownerPlanChatId,
        missionChatId: latest.chatId,
        nowIso: stamp,
        ...(ctx.onTaskRecyclePolicyChanged !== undefined
          ? { onRecyclePolicyChanged: ctx.onTaskRecyclePolicyChanged }
          : {}),
        invalidateChatSummary: id => listSummaryCache.delete(id),
      }).catch(() => undefined)
    }

    // 3. 落盘归档元数据
    await withChatMetaLock(root, latest.chatId, async () => {
      await patchChatMeta(root, latest.chatId, {
        archived: true,
        archiveReason,
        closedAt: latest.closedAt ?? stamp,
        updatedAt: stamp,
        ...(latest.workspace !== undefined
          ? { workspace: { ...latest.workspace, cleanedAt: stamp } }
          : {}),
      })
    })

    listSummaryCache.delete(latest.chatId)
    notifyChatsChanged()
    ctx.onChatArchived?.(latest.chatId)

    return {
      archived: true,
      reason: archiveReason,
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled: 0,
        sharedByOthers: false,
      },
    }
  })
}
