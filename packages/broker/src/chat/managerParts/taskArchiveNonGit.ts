import { join, resolve } from 'node:path'

import type { ChatArchiveReason, TaskArchiveResponse } from '@starhive/protocol'

import { isPathWithin } from '../../git/worktree.js'
import { TmuxSessionNotFoundError } from '../../tmux.js'
import { ChatOpError } from '../errors.js'
import {
  listChatMetas,
  loadChatState,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import {
  disposeChatRuntimeFromContext,
  patchChatMetaAndInvalidate,
} from './runtimeLifecycle.js'
import { computeCopyWorkspaceDiff, removeCopyWorkspace } from '../storage/copyWorkspace.js'
import {
  archiveNonGitSnapshotFor24h,
  cleanupNonGitSnapshot,
  rollbackNonGitInplaceChanges,
} from '../storage/nonGitSnapshot.js'
import { releaseInplaceLease } from '../storage/workspaceLease.js'
import { checkActiveManagedMissionArchiveBlock } from './taskArchiveOrchestrator.js'
import { recordArchivedFindingDismissal } from './taskGovernance.js'
import { runWithCwdLock } from './taskLifecycleGuard.js'
import { cleanupWorktreeOrphans } from './worktreeCleanup.js'
import type { ChatManagerOpsContext } from './types.js'

export interface TaskArchiveNonGitInput {
  chatId: string
  force?: boolean
  archiveSubtasks?: boolean
  forceSubtasks?: boolean
  keepBranch?: boolean
  rollbackChanges?: boolean
  dismissFindingPermanently?: boolean
  dismissFindingReason?: string
  origin?: 'user' | 'event'
  archiveReason?: ChatArchiveReason
}

export interface TaskArchiveNonGitDeps {
  ctx: ChatManagerOpsContext
  closeChatInternal: (chatId: string) => Promise<void>
  archiveSubtaskLocal?: (body: unknown) => Promise<TaskArchiveResponse>
  subtaskArchiveTimeoutMs?: number
}

/**
 * 归档非 Worktree Task（`inplace` 原地目录模式 / `copy` 受控副本隔离模式）。
 * - `inplace` 模式严禁删除项目主目录；仅检查运行态门禁、可选回滚快照、释放目录写租约、清理临时备份。
 * - `copy` 模式检查未回写改动门禁，归档时安全清理托管副本目录与关联终端。
 */
export async function archiveNonWorktreeTask(
  deps: TaskArchiveNonGitDeps,
  input: TaskArchiveNonGitInput,
  archiveSubtasksFn: (
    deps: TaskArchiveNonGitDeps,
    activeLatest: ChatMeta,
    allMetas: ChatMeta[],
    forceSubtasks: boolean,
  ) => Promise<{
    archivedReasons: Map<string, ChatArchiveReason>
    failedSubtasks: Array<{ nodeId: string; chatId: string; error: string }>
  }>,
  syncSubtaskParentFn: (
    ctx: ChatManagerOpsContext,
    meta: ChatMeta,
    reason: ChatArchiveReason,
    stamp: string,
  ) => Promise<void>,
): Promise<TaskArchiveResponse> {
  const { ctx, closeChatInternal } = deps
  const { root, logger, now, notifyChatsChanged } = ctx
  const initialMeta = await ctx.requireMeta(input.chatId)
  const wsMode = initialMeta.workspace?.mode === 'copy' ? 'copy' : 'inplace'
  const lockPath = initialMeta.workspace?.rootPath ?? initialMeta.cwd

  return runWithCwdLock(ctx, lockPath, async (): Promise<TaskArchiveResponse> => {
    const latest = await ctx.requireMeta(input.chatId)
    const projectPath = latest.projectPath ?? latest.cwd

    if (latest.archived === true) {
      await disposeChatRuntimeFromContext(ctx, latest.chatId, true)
      return {
        archived: true,
        reason: latest.archiveReason ?? 'completed',
        cleanup: {
          worktreeRemoved: false,
          branchDeleted: false,
          terminalsKilled: 0,
          sharedByOthers: false,
          ...(wsMode === 'inplace' ? { leaseReleased: true } : { copyRemoved: true }),
        },
      }
    }

    // 1. 非强制归档门禁
    if (input.force !== true) {
      const missionBlocked = await checkActiveManagedMissionArchiveBlock(root, latest)
      if (missionBlocked !== null) {
        return { archived: false, blocked: missionBlocked }
      }
      const loaded = await loadChatState(root, latest)
      const pendingApprovals = loaded.state.pending.size + loaded.state.questions.size
      if (loaded.state.turnState === 'running' || pendingApprovals > 0) {
        return {
          archived: false,
          blocked: {
            reason: 'active_running',
            turnState: loaded.state.turnState,
            pendingApprovals,
          },
        }
      }
      if (wsMode === 'copy') {
        const diff = await computeCopyWorkspaceDiff(root, latest.chatId, lockPath)
        if (diff.files.length > 0) {
          return {
            archived: false,
            blocked: {
              reason: 'unapplied_copy',
              changedFiles: diff.files.length,
            },
          }
        }
      }
    }

    // 2. 级联归档关联 Subtask
    const allMetas = await listChatMetas(root)
    const subtaskArchiveResult =
      input.archiveSubtasks !== false
        ? await archiveSubtasksFn(
            deps,
            latest,
            allMetas,
            input.force === true || input.forceSubtasks === true,
          )
        : { archivedReasons: new Map<string, ChatArchiveReason>(), failedSubtasks: [] }
    if (subtaskArchiveResult.failedSubtasks.length > 0) {
      const summary = subtaskArchiveResult.failedSubtasks
        .map(f => `${f.nodeId}:${f.chatId}(${f.error})`)
        .join(', ')
      logger.warn(
        `task.archive ${latest.chatId}: ${subtaskArchiveResult.failedSubtasks.length} linked subtask(s) failed to archive: ${summary}`,
      )
      const hasBlockedFailure = subtaskArchiveResult.failedSubtasks.some(f =>
        f.error.startsWith('blocked:'),
      )
      if (input.force !== true || hasBlockedFailure) {
        if (subtaskArchiveResult.archivedReasons.size > 0) {
          const partialStamp = now().toISOString()
          await withChatMetaLock(root, latest.chatId, async () => {
            const current = await readChatMeta(root, latest.chatId)
            if (current?.subtasks === undefined || current.subtasks.length === 0) return
            let changed = false
            const nextSubtasks = current.subtasks.map(edge => {
              const subReason = subtaskArchiveResult.archivedReasons.get(
                `${edge.target.nodeId}\u0000${edge.target.chatId}`,
              )
              if (subReason === undefined) return edge
              changed = true
              return {
                ...edge,
                snapshot: {
                  ...edge.snapshot,
                  archived: true,
                  ...(subReason === 'merged' || subReason === 'completed' ? { merged: true } : {}),
                  updatedAt: partialStamp,
                },
              }
            })
            if (changed) {
              await patchChatMetaAndInvalidate(ctx, latest.chatId, {
                subtasks: nextSubtasks,
                updatedAt: partialStamp,
              })
            }
          }).catch(() => undefined)
          notifyChatsChanged()
        }
        throw new ChatOpError(
          'CONFLICT',
          `关联子任务归档失败或存在未合并改动，父任务暂未归档：${summary}`,
        )
      }
    }

    // 3. 关闭会话
    await closeChatInternal(latest.chatId)

    let terminalsKilled = 0
    let leaseReleased = false
    let copyRemoved = false
    let rolledBackFiles: number | undefined

    const isAutoRecycled =
      input.origin === 'event' || input.archiveReason === 'auto_recycled'

    if (wsMode === 'copy') {
      const normCopyPath = resolve(lockPath)
      const sharedByOthers = allMetas.some(
        other =>
          other.chatId !== latest.chatId &&
          other.archived !== true &&
          other.workspace?.mode === 'copy' &&
          other.workspace.cleanedAt === undefined &&
          resolve(other.workspace.rootPath) === normCopyPath,
      )
      if (!sharedByOthers) {
        if (ctx.tmux !== undefined) {
          const sessions = await ctx.tmux.list().catch(() => [])
          for (const session of sessions) {
            if (!isPathWithin(session.cwd, normCopyPath)) continue
            try {
              await ctx.tmux.kill(session.name)
              terminalsKilled += 1
            } catch (err) {
              if (!(err instanceof TmuxSessionNotFoundError)) {
                logger.warn(`failed to kill copy terminal ${session.name}: ${(err as Error).message}`)
              }
            }
          }
        }
        await cleanupWorktreeOrphans({
          worktreePath: normCopyPath,
          logger,
        }).catch(err => {
          logger.warn(
            `copy workspace orphan cleanup failed for ${normCopyPath}: ${(err as Error).message}`,
          )
        })
        const worktreesDir = ctx.worktreesDir ?? join(root, 'worktrees')
        copyRemoved = await removeCopyWorkspace(root, latest.chatId, worktreesDir, normCopyPath)
      }
    } else {
      // inplace 模式：绝不删主目录；可选回滚本次改动；释放写租约；
      // 自动回收的 inplace 写任务将备份快照原子转移至 archived-backups 保留 24h，手动归档立即清理。
      if (input.rollbackChanges === true) {
        const rb = await rollbackNonGitInplaceChanges(root, latest.chatId, projectPath)
        rolledBackFiles = rb.restored.length + rb.removed.length
      }
      leaseReleased = await releaseInplaceLease(root, projectPath, latest.chatId)
      if (
        isAutoRecycled &&
        input.rollbackChanges !== true &&
        latest.workspace?.readonly !== true
      ) {
        await archiveNonGitSnapshotFor24h(root, latest.chatId, {
          now: now(),
          projectPath,
        }).catch(err => {
          logger.warn(`archiveNonGitSnapshotFor24h failed for ${latest.chatId}: ${(err as Error).message}`)
        })
      } else {
        await cleanupNonGitSnapshot(root, latest.chatId)
      }
    }

    const stamp = now().toISOString()
    const reason: ChatArchiveReason =
      input.rollbackChanges === true || input.force === true
        ? 'abandoned'
        : isAutoRecycled
          ? 'auto_recycled'
          : 'completed'

    const afterClose = await withChatMetaLock(root, latest.chatId, async () => {
      const current = (await readChatMeta(root, latest.chatId)) ?? latest
      const nextWs =
        current.workspace !== undefined
          ? { ...current.workspace, cleanedAt: current.workspace.cleanedAt ?? stamp }
          : undefined
      const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {
        archived: true,
        archiveReason: reason,
        updatedAt: stamp,
        ...(current.closedAt === undefined ? { closedAt: stamp } : {}),
        ...(nextWs !== undefined ? { workspace: nextWs } : {}),
      }
      if (
        subtaskArchiveResult.archivedReasons.size > 0 &&
        current.subtasks !== undefined &&
        current.subtasks.length > 0
      ) {
        patch.subtasks = current.subtasks.map(edge => {
          const subReason = subtaskArchiveResult.archivedReasons.get(
            `${edge.target.nodeId}\u0000${edge.target.chatId}`,
          )
          if (subReason === undefined) return edge
          return {
            ...edge,
            snapshot: {
              ...edge.snapshot,
              archived: true,
              ...(subReason === 'merged' || subReason === 'completed' ? { merged: true } : {}),
              updatedAt: stamp,
            },
          }
        })
      }
      return (await patchChatMetaAndInvalidate(ctx, current.chatId, patch)) ?? { ...current, ...patch }
    })

    await disposeChatRuntimeFromContext(ctx, latest.chatId, true)
    await syncSubtaskParentFn(ctx, afterClose, reason, stamp)
    recordArchivedFindingDismissal(root, afterClose, input, stamp)
    notifyChatsChanged()
    ctx.onChatArchived?.(latest.chatId)

    return {
      archived: true,
      reason,
      cleanup: {
        worktreeRemoved: false,
        branchDeleted: false,
        terminalsKilled,
        sharedByOthers: false,
        ...(leaseReleased ? { leaseReleased: true } : {}),
        ...(copyRemoved ? { copyRemoved: true } : {}),
        ...(rolledBackFiles !== undefined ? { rolledBackFiles } : {}),
      },
    }
  })
}
