import { lstat } from 'node:fs/promises'
import { resolve } from 'node:path'

import type { ChatArchiveReason, TaskArchiveResponse } from '@starhive/protocol'

import { isPathWithin } from '../../git/worktree.js'
import { TmuxSessionNotFoundError } from '../../tmux.js'
import { ChatOpError } from '../errors.js'
import {
  listChatMetas,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import {
  disposeChatRuntimeFromContext,
  patchChatMetaAndInvalidate,
} from './runtimeLifecycle.js'
import { archiveNonWorktreeTask } from './taskArchiveNonGit.js'
import {
  archiveOrchestratorTask,
  checkActiveManagedMissionArchiveBlock,
} from './taskArchiveOrchestrator.js'
import { recordArchivedFindingDismissal } from './taskGovernance.js'
import { runWithChatLifecycleLock, runWithCwdLock } from './taskLifecycleGuard.js'
import { cleanupWorktreeOrphans } from './worktreeCleanup.js'
import type { ChatManagerOpsContext } from './types.js'

const SUBTASK_ARCHIVE_RPC_TIMEOUT_MS = 20_000

export interface TaskArchiveInternalInput {
  chatId: string
  force?: boolean
  archiveSubtasks?: boolean
  forceSubtasks?: boolean
  archiveChildren?: boolean
  forceChildren?: boolean
  archiveOwnerPlan?: boolean
  keepBranch?: boolean
  rollbackChanges?: boolean
  dismissFindingPermanently?: boolean
  dismissFindingReason?: string
  origin?: 'user' | 'event'
  archiveReason?: ChatArchiveReason
}

export interface TaskArchiveDeps {
  ctx: ChatManagerOpsContext
  closeChatInternal: (chatId: string) => Promise<void>
  archiveSubtaskLocal?: (body: unknown) => Promise<TaskArchiveResponse>
  /** 单次远端/本地子任务级联归档超时上限（默认 20s），避免双倍超时超过外层 65s 预算。 */
  subtaskArchiveTimeoutMs?: number
}

export interface FailedLinkedSubtask {
  nodeId: string
  chatId: string
  error: string
}

export interface ArchiveLinkedSubtasksResult {
  archivedReasons: Map<string, ChatArchiveReason>
  failedSubtasks: FailedLinkedSubtask[]
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new ChatOpError('TIMEOUT', `${label} timed out after ${timeoutMs}ms`))
        }, Math.max(50, timeoutMs))
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

export async function archiveLinkedSubtasks(
  deps: TaskArchiveDeps,
  activeLatest: ChatMeta,
  allMetas: readonly ChatMeta[],
  allowForceSubtasks: boolean,
): Promise<ArchiveLinkedSubtasksResult> {
  const { ctx, archiveSubtaskLocal } = deps
  const timeoutMs = deps.subtaskArchiveTimeoutMs ?? SUBTASK_ARCHIVE_RPC_TIMEOUT_MS
  const archivedReasons = new Map<string, ChatArchiveReason>()
  const failedSubtasks: FailedLinkedSubtask[] = []
  const selfNodeId = ctx.selfNodeId ?? 'local'
  const targets = new Map<string, { nodeId: string; chatId: string }>()
  for (const edge of activeLatest.subtasks ?? []) {
    if (edge.snapshot?.archived === true) continue
    targets.set(`${edge.target.nodeId}\u0000${edge.target.chatId}`, {
      nodeId: edge.target.nodeId,
      chatId: edge.target.chatId,
    })
  }
  // 反熵兜底：同时扫描本节点上归属该父 Task 但未归档的子任务入边。
  for (const other of allMetas) {
    if (other.chatId === activeLatest.chatId || other.archived === true) continue
    if (
      other.parentTask?.parent.nodeId === selfNodeId &&
      other.parentTask?.parent.chatId === activeLatest.chatId
    ) {
      const key = `${selfNodeId}\u0000${other.chatId}`
      if (!targets.has(key)) {
        targets.set(key, { nodeId: selfNodeId, chatId: other.chatId })
      }
    }
  }
  if (targets.size === 0) return { archivedReasons, failedSubtasks }

  await Promise.all(
    [...targets.entries()].map(async ([coord, target]) => {
      const invoke = async (forceSub: boolean): Promise<TaskArchiveResponse | null> => {
        const subBody = {
          chatId: target.chatId,
          parentNodeId: selfNodeId,
          parentChatId: activeLatest.chatId,
          ...(forceSub ? { force: true } : {}),
        }
        if (target.nodeId === selfNodeId) {
          if (archiveSubtaskLocal === undefined) return null
          return withTimeout(
            archiveSubtaskLocal(subBody),
            timeoutMs,
            `local subtask.archive ${target.chatId}`,
          )
        }
        if (ctx.callClusterNode === undefined) return null
        return withTimeout(
          ctx.callClusterNode(target.nodeId, 'subtask.archive', subBody) as Promise<TaskArchiveResponse>,
          timeoutMs,
          `remote subtask.archive ${target.nodeId}:${target.chatId}`,
        )
      }
      try {
        // 单次调用严格限制在 timeoutMs（默认 20s），即使允许 force 回退最多也仅 2x20s=40s < 65s 外层超时。
        let subRes: TaskArchiveResponse | null = null
        try {
          subRes = await invoke(false)
        } catch (firstError) {
          const isBusy =
            (firstError instanceof ChatOpError && firstError.code === 'CHAT_BUSY') ||
            (typeof firstError === 'object' &&
              firstError !== null &&
              (firstError as { code?: string }).code === 'CHAT_BUSY')
          if (isBusy && allowForceSubtasks) {
            subRes = await invoke(true)
          } else {
            throw firstError
          }
        }
        if (subRes !== null && !subRes.archived && allowForceSubtasks) {
          subRes = await invoke(true)
        }
        if (subRes?.archived === true) {
          archivedReasons.set(coord, subRes.reason)
        } else if (subRes !== null) {
          const reason = `blocked:${subRes.blocked?.reason ?? 'not_archived'}`
          failedSubtasks.push({ nodeId: target.nodeId, chatId: target.chatId, error: reason })
          ctx.logger.warn(
            `auto-archive subtask ${target.nodeId}:${target.chatId} for parent ${activeLatest.chatId} was not archived (${reason})`,
          )
        }
      } catch (error) {
        const isNotFound =
          (error instanceof ChatOpError && error.code === 'NOT_FOUND') ||
          (typeof error === 'object' &&
            error !== null &&
            (error as { code?: string }).code === 'NOT_FOUND')
        if (isNotFound) {
          archivedReasons.set(coord, 'abandoned')
        } else {
          const msg = error instanceof Error ? error.message : String(error)
          failedSubtasks.push({ nodeId: target.nodeId, chatId: target.chatId, error: msg })
          ctx.logger.warn(
            `failed to auto-archive subtask ${target.nodeId}:${target.chatId} for parent ${activeLatest.chatId}: ${msg}`,
          )
        }
      }
    }),
  )
  return { archivedReasons, failedSubtasks }
}

export async function persistArchivedSubtaskSnapshots(
  ctx: ChatManagerOpsContext,
  parentChatId: string,
  archivedSubtaskReasons: ReadonlyMap<string, ChatArchiveReason>,
  stamp: string,
): Promise<void> {
  if (archivedSubtaskReasons.size === 0) return
  await withChatMetaLock(ctx.root, parentChatId, async () => {
    const current = await readChatMeta(ctx.root, parentChatId)
    if (current?.subtasks === undefined || current.subtasks.length === 0) return
    let changed = false
    const nextSubtasks = current.subtasks.map(edge => {
      const subReason = archivedSubtaskReasons.get(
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
          updatedAt: stamp,
        },
      }
    })
    if (changed) {
      await patchChatMetaAndInvalidate(ctx, parentChatId, {
        subtasks: nextSubtasks,
        updatedAt: stamp,
      })
    }
  })
}

async function syncArchivedSubtaskToParent(
  ctx: ChatManagerOpsContext,
  afterClose: ChatMeta,
  reason: ChatArchiveReason,
  stamp: string,
): Promise<void> {
  const parentRef = afterClose.parentTask?.parent
  if (parentRef === undefined || parentRef.nodeId !== (ctx.selfNodeId ?? 'local')) return
  try {
    await withChatMetaLock(ctx.root, parentRef.chatId, async () => {
      const parentMeta = await readChatMeta(ctx.root, parentRef.chatId)
      if (parentMeta?.subtasks === undefined || parentMeta.subtasks.length === 0) return
      let changed = false
      const nextSubtasks = parentMeta.subtasks.map(edge => {
        const matches =
          edge.linkId === afterClose.parentTask?.linkId ||
          (edge.target.nodeId === parentRef.nodeId && edge.target.chatId === afterClose.chatId)
        if (!matches) return edge
        changed = true
        return {
          ...edge,
          snapshot: {
            ...edge.snapshot,
            archived: true,
            ...(reason === 'merged' || reason === 'completed' ? { merged: true } : {}),
            updatedAt: stamp,
          },
        }
      })
      if (changed) {
        await patchChatMetaAndInvalidate(ctx, parentRef.chatId, {
          subtasks: nextSubtasks,
          updatedAt: stamp,
        })
      }
    })
  } catch (error) {
    ctx.logger.warn(
      `failed to sync archived subtask snapshot to parent ${parentRef.chatId}: ${(error as Error).message}`,
    )
  }
}

/** Task 归档核心执行体：合并门禁校验、关闭会话、级联归档 Subtask、回收终端/Worktree/分支与元数据落盘。 */
export async function archiveTaskInternal(
  deps: TaskArchiveDeps,
  input: TaskArchiveInternalInput,
): Promise<TaskArchiveResponse> {
  const { ctx, closeChatInternal } = deps
  const { root, logger, now, notifyChatsChanged } = ctx
  return runWithChatLifecycleLock(ctx, input.chatId, async (): Promise<TaskArchiveResponse> => {
    const meta = await ctx.requireMeta(input.chatId)
    if (meta.kind !== 'task') {
      throw new ChatOpError('BAD_REQUEST', '普通 Session 请使用 chat.archive')
    }
    if (meta.taskKind === 'orchestrator') {
      return archiveOrchestratorTask(deps, input, childInput =>
        archiveTaskInternal(deps, childInput),
      )
    }
    if (meta.worktree === undefined) {
      if (meta.workspace === undefined) {
        throw new ChatOpError('BAD_REQUEST', '普通 Session 请使用 chat.archive')
      }
      return archiveNonWorktreeTask(deps, input, archiveLinkedSubtasks, syncArchivedSubtaskToParent)
    }
    if (ctx.git === undefined) {
      throw new ChatOpError('SERVICE_UNAVAILABLE', 'Git 服务不可用')
    }
    const git = ctx.git
    const worktreePath = meta.worktree.path

    return runWithCwdLock(ctx, worktreePath, async (): Promise<TaskArchiveResponse> => {
    const latest = await ctx.requireMeta(input.chatId)
    const wt = latest.worktree
    if (latest.kind !== 'task' || wt === undefined) {
      throw new ChatOpError('BAD_REQUEST', '普通 Session 请使用 chat.archive')
    }
    if (latest.archived === true) {
      await disposeChatRuntimeFromContext(ctx, latest.chatId, true)
      const cleaned = wt.cleanedAt !== undefined
      return {
        archived: true,
        reason: latest.archiveReason ?? 'merged',
        cleanup: {
          worktreeRemoved: cleaned,
          branchDeleted: cleaned && wt.detached !== true,
          terminalsKilled: 0,
          sharedByOthers: false,
        },
      }
    }

    const projectRoot = latest.projectPath ?? resolve(wt.path)
    const wtExists = await lstat(wt.path)
      .then(() => true)
      .catch(() => false)
    const checkRoot = wtExists ? wt.path : projectRoot

    let activeLatest = latest
    let activeWt = wt
    if (wtExists && wt.detached !== true) {
      if (git.syncBranch !== undefined) {
        await git.syncBranch(wt.path).catch(() => null)
      } else {
        await git.status({ root: wt.path }).catch(() => null)
      }
      const refreshed = await readChatMeta(root, latest.chatId)
      if (refreshed?.worktree !== undefined) {
        activeLatest = refreshed
        activeWt = refreshed.worktree
      }
    }

    if (input.force !== true) {
      const missionBlocked = await checkActiveManagedMissionArchiveBlock(root, activeLatest)
      if (missionBlocked !== null) {
        return { archived: false, blocked: missionBlocked }
      }
    }

    const isDetachedReadonly = activeWt.detached === true && activeLatest.workspace?.readonly === true

    if (!isDetachedReadonly && input.force !== true) {
      const [localCheck, remoteMeta] = await Promise.all([
        git.mergeCheck({
          root: checkRoot,
          branch: activeWt.branch,
          baseRef: activeWt.baseBranch,
        }),
        typeof git.remoteInfo === 'function'
          ? git.remoteInfo({ root: projectRoot }).catch(() => ({ remotes: [] }))
          : Promise.resolve({ remotes: [] }),
      ])

      let remoteMerged = false
      let remoteInfo: Awaited<ReturnType<NonNullable<typeof ctx.checkRemoteMerged>>> = null
      if (ctx.checkRemoteMerged !== undefined) {
        const timeoutMs = Math.max(50, ctx.archiveRemoteCheckTimeoutMs)
        let timer: NodeJS.Timeout | undefined
        try {
          remoteInfo = await Promise.race([
            ctx
              .checkRemoteMerged(
                activeLatest,
                localCheck.headSha !== null ? { localHeadSha: localCheck.headSha } : undefined,
              )
              .catch(() => null),
            new Promise<null>(resolveTimeout => {
              timer = setTimeout(() => resolveTimeout(null), timeoutMs)
              timer.unref?.()
            }),
          ])
        } finally {
          if (timer !== undefined) clearTimeout(timer)
        }
        remoteMerged = remoteInfo?.merged === true
      }

      const hasRemote = remoteMeta.remotes.length > 0
      const dirtyFiles = wtExists ? localCheck.dirtyFiles : 0
      const normalizedLocalHead = localCheck.headSha?.trim().toLowerCase() ?? null
      const normalizedMergedHead = remoteInfo?.mergedHeadSha?.trim().toLowerCase()
      const remoteHeadMatches =
        remoteMerged &&
        normalizedMergedHead !== undefined &&
        normalizedMergedHead.length > 0 &&
        normalizedLocalHead !== null &&
        normalizedLocalHead === normalizedMergedHead
      const merged =
        (!wtExists && localCheck.headSha === null) ||
        (dirtyFiles === 0 && (localCheck.isAncestor || remoteHeadMatches))
      if (!merged) {
        return {
          archived: false,
          blocked: {
            reason: 'not_merged',
            branch: activeWt.branch,
            baseBranch: activeWt.baseBranch,
            dirtyFiles,
            unpushedCommits: localCheck.unpushedCommits,
            hasRemote,
            aheadOfBase: localCheck.unpushedCommits,
            ...(remoteInfo?.prState !== undefined ? { prState: remoteInfo.prState } : {}),
            ...(remoteInfo?.prUrl !== undefined ? { prUrl: remoteInfo.prUrl } : {}),
            ...(remoteInfo?.ciState !== undefined ? { ciState: remoteInfo.ciState } : {}),
          },
        }
      }
    }

    const allMetas = await listChatMetas(root)
    const normalizedWtPath = resolve(activeWt.path)
    const sharedByOthers = allMetas.some(
      other =>
        other.chatId !== activeLatest.chatId &&
        other.archived !== true &&
        other.worktree !== undefined &&
        other.worktree.cleanedAt === undefined &&
        resolve(other.worktree.path) === normalizedWtPath,
    )

    // 先级联归档关联 Subtask（单次受控超时），再关闭主会话与清理 worktree，避免半残状态。
    const subtaskArchiveResult =
      input.archiveSubtasks !== false
        ? await archiveLinkedSubtasks(
            deps,
            activeLatest,
            allMetas,
            input.force === true || input.forceSubtasks === true,
          )
        : { archivedReasons: new Map<string, ChatArchiveReason>(), failedSubtasks: [] }
    const archivedSubtaskReasons = subtaskArchiveResult.archivedReasons
    if (subtaskArchiveResult.failedSubtasks.length > 0) {
      const summary = subtaskArchiveResult.failedSubtasks
        .map(f => `${f.nodeId}:${f.chatId}(${f.error})`)
        .join(', ')
      logger.warn(
        `task.archive ${activeLatest.chatId}: ${subtaskArchiveResult.failedSubtasks.length} linked subtask(s) failed to archive: ${summary}`,
      )
      const hasBlockedFailure = subtaskArchiveResult.failedSubtasks.some(f =>
        f.error.startsWith('blocked:'),
      )
      if (input.force !== true || hasBlockedFailure) {
        if (archivedSubtaskReasons.size > 0) {
          await persistArchivedSubtaskSnapshots(
            ctx,
            latest.chatId,
            archivedSubtaskReasons,
            now().toISOString(),
          ).catch(() => undefined)
          notifyChatsChanged()
        }
        throw new ChatOpError(
          'CONFLICT',
          `关联子任务归档失败或存在未合并改动，父任务暂未归档：${summary}`,
        )
      }
    }

    let terminalsKilled = 0
    let worktreeRemoved = false
    let branchDeleted = false
    let branchKept = false

    try {
      await closeChatInternal(activeLatest.chatId)

      if (!sharedByOthers && activeWt.managed && activeWt.cleanedAt === undefined) {
        if (ctx.tmux !== undefined) {
          const sessions = await ctx.tmux.list().catch(() => [])
          for (const session of sessions) {
            if (!isPathWithin(session.cwd, normalizedWtPath)) continue
            try {
              await ctx.tmux.kill(session.name)
              terminalsKilled += 1
            } catch (error) {
              if (!(error instanceof TmuxSessionNotFoundError)) {
                logger.warn(
                  `failed to kill worktree terminal ${session.name}: ${(error as Error).message}`,
                )
              }
            }
          }
        }

        await cleanupWorktreeOrphans({
          worktreePath: normalizedWtPath,
          logger,
        }).catch(error => {
          logger.warn(
            `worktree orphan cleanup failed for ${normalizedWtPath}: ${(error as Error).message}`,
          )
        })

        const forceCleanup = input.force === true || isDetachedReadonly
        await git.worktreeRemove({
          root: projectRoot,
          path: activeWt.path,
          force: forceCleanup,
        })
        worktreeRemoved = true

        if (activeWt.detached !== true && activeWt.branch !== activeWt.baseBranch) {
          if (input.keepBranch === true) {
            branchKept = true
          } else {
            try {
              await git.branchDelete({
                root: projectRoot,
                branch: activeWt.branch,
                force: true,
              })
              branchDeleted = true
            } catch (error) {
              branchDeleted = false
              const code =
                typeof error === 'object' && error !== null
                  ? (error as { code?: string }).code
                  : undefined
              if (!(error instanceof ChatOpError) && code !== 'NOT_FOUND') {
                logger.warn(
                  `task.archive ${activeLatest.chatId}: worktree removed but branch delete failed (${activeWt.branch}): ${(error as Error).message}`,
                )
              }
            }
          }
        }
      }
    } catch (error) {
      if (archivedSubtaskReasons.size > 0) {
        await persistArchivedSubtaskSnapshots(
          ctx,
          latest.chatId,
          archivedSubtaskReasons,
          now().toISOString(),
        ).catch(() => undefined)
        notifyChatsChanged()
      }
      throw error
    }

    const stamp = now().toISOString()
    const reason = input.force === true ? 'abandoned' : isDetachedReadonly ? 'completed' : 'merged'
    const afterClose = await withChatMetaLock(root, latest.chatId, async () => {
      const current = (await readChatMeta(root, latest.chatId)) ?? latest
      const patch: Partial<Omit<ChatMeta, 'chatId' | 'engine'>> = {
        archived: true,
        archiveReason: reason,
        updatedAt: stamp,
        ...(current.closedAt === undefined ? { closedAt: stamp } : {}),
      }
      if (!sharedByOthers && wt.managed && current.worktree !== undefined) {
        patch.worktree = {
          ...current.worktree,
          cleanedAt: current.worktree.cleanedAt ?? stamp,
        }
      }
      if (!sharedByOthers && current.workspace !== undefined) {
        patch.workspace = {
          ...current.workspace,
          cleanedAt: current.workspace.cleanedAt ?? stamp,
        }
      }
      if (
        archivedSubtaskReasons.size > 0 &&
        current.subtasks !== undefined &&
        current.subtasks.length > 0
      ) {
        patch.subtasks = current.subtasks.map(edge => {
          const subReason = archivedSubtaskReasons.get(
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

    await syncArchivedSubtaskToParent(ctx, afterClose, reason, stamp)
    recordArchivedFindingDismissal(root, afterClose, input, stamp)
    notifyChatsChanged()
    ctx.onChatArchived?.(latest.chatId)

    return {
      archived: true,
      reason,
      cleanup: {
        worktreeRemoved,
        branchDeleted,
        terminalsKilled,
        sharedByOthers,
        ...(branchKept ? { branchKept: true } : {}),
      },
    }
  })
  })
}
