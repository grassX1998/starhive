import { stat } from 'node:fs/promises'

import {
  taskReopenBodySchema,
  type ChatStreamEvent,
  type TaskReopenResponse,
} from '@starhive/protocol'

import { ChatOpError } from '../errors.js'
import {
  appendChatEvent,
  loadChatState,
  readChatMeta,
  withChatMetaLock,
  type ChatMeta,
} from '../log.js'
import { patchChatMetaAndInvalidate } from './runtimeLifecycle.js'
import {
  resolveNonGitSnapshotPaths,
  restoreArchivedNonGitSnapshot,
} from '../storage/archivedBackup.js'
import { captureNonGitBaseline } from '../storage/nonGitSnapshot.js'
import { acquireInplaceLease, releaseInplaceLease } from '../storage/workspaceLease.js'
import { runWithChatLifecycleLock, runWithCwdLock } from './taskLifecycleGuard.js'
import type { ChatManagerOpsContext } from './types.js'

async function assertDirectoryExists(dirPath: string): Promise<void> {
  try {
    const info = await stat(dirPath)
    if (!info.isDirectory()) {
      throw new ChatOpError('CONFLICT', `项目路径不是有效目录（${dirPath}），无法恢复该任务`)
    }
  } catch (error) {
    if (error instanceof ChatOpError) throw error
    throw new ChatOpError('CONFLICT', `项目目录已不存在（${dirPath}），无法恢复该任务`)
  }
}

function assertReopenableWorkspace(meta: ChatMeta): void {
  if (meta.archiveReason === 'merged') {
    throw new ChatOpError(
      'CONFLICT',
      '该任务关联的 PR 或分支已合并归档，无法恢复原会话；如需继续修改请基于最新主干新建任务',
    )
  }
  const mode = meta.workspace?.mode
  if (mode === 'worktree' || (mode === undefined && meta.worktree !== undefined)) {
    throw new ChatOpError(
      'CONFLICT',
      '该任务的隔离 Worktree 工作区在归档时已清理，无法恢复原分支继续对话，请新建任务继续',
    )
  }
  if (mode === 'copy') {
    throw new ChatOpError(
      'CONFLICT',
      '该任务的受控副本工作区在归档时已清理，无法恢复继续对话，请新建任务继续',
    )
  }
}

function resolveReopenReadonly(meta: ChatMeta): boolean {
  return (
    meta.workspace?.readonly === true ||
    meta.taskIntent === 'explore' ||
    (meta.taskIntent === 'plan' && meta.workspace?.readonly !== false)
  )
}

function stripWorkspaceCleanedAt(
  workspace: NonNullable<ChatMeta['workspace']>,
): NonNullable<ChatMeta['workspace']> {
  const { cleanedAt: _cleanedAt, ...rest } = workspace
  return rest
}

/**
 * `task.reopen`：安全恢复已归档（或已关闭）且工作区可复用的 `inplace` / `none` 任务。
 *
 * 关键保证：
 * - 重复调用对已活跃任务幂等返回（`alreadyActive: true`），无副作用；
 * - 严格拦截已合并 PR、已清理 Worktree / Copy 副本或项目目录已缺失的任务；
 * - 在 `withCwdLock` + `withChatMetaLock` 内原子重申租约、清除 `archived`/`archiveReason`/`closedAt`/`workspace.cleanedAt`、切回 `manual` 策略并落盘 `task_reopened` 系统事件；
 * - 完整保留 `events.jsonl`、`meta.resumeId` 与 `$STARHIVE_PLAN_DIR` 文档，且不强制立即拉起 `agent-host`（下次发消息按 `resumeId` 懒唤醒续聊）。
 */
export async function handleTaskReopenOp(
  ctx: ChatManagerOpsContext,
  body: unknown,
): Promise<TaskReopenResponse> {
  if (!ctx.tasksAllowed()) {
    throw new ChatOpError('PROTOCOL_UNSUPPORTED', 'task.reopen 需要协商 tasks.v1')
  }
  const parsed = taskReopenBodySchema.safeParse(body)
  if (!parsed.success) {
    throw new ChatOpError('BAD_REQUEST', 'invalid task.reopen body')
  }
  const input = parsed.data
  return runWithChatLifecycleLock(ctx, input.chatId, async (): Promise<TaskReopenResponse> => {
    const initialMeta = await readChatMeta(ctx.root, input.chatId)
    if (initialMeta === null) {
      throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
    }
    if (initialMeta.kind !== 'task') {
      throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持恢复续聊')
    }
    if (initialMeta.archived !== true && initialMeta.closedAt === undefined) {
      return {
        reopened: true,
        chatId: input.chatId,
        recyclePolicy: initialMeta.recyclePolicy ?? 'manual',
        alreadyActive: true,
      }
    }

    assertReopenableWorkspace(initialMeta)

    const lockPath = initialMeta.workspace?.rootPath ?? initialMeta.projectPath ?? initialMeta.cwd

    return runWithCwdLock(ctx, lockPath, async (): Promise<TaskReopenResponse> => {
    const latest = await readChatMeta(ctx.root, input.chatId)
    if (latest === null) {
      throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
    }
    if (latest.kind !== 'task') {
      throw new ChatOpError('BAD_REQUEST', '仅 Task 会话支持恢复续聊')
    }
    if (latest.archived !== true && latest.closedAt === undefined) {
      return {
        reopened: true,
        chatId: input.chatId,
        recyclePolicy: latest.recyclePolicy ?? 'manual',
        alreadyActive: true,
      }
    }

    assertReopenableWorkspace(latest)

    const projectPath = latest.projectPath ?? latest.cwd
    const targetDir = latest.workspace?.rootPath ?? projectPath
    await assertDirectoryExists(targetDir)

    const loadedBefore = await loadChatState(ctx.root, latest).catch(error => {
      throw new ChatOpError(
        'CONFLICT',
        `任务历史事件日志不可读，无法恢复：${(error as Error).message}`,
      )
    })

    const nextRecyclePolicy = input.recyclePolicy ?? 'manual'
    const needsInplaceLease = latest.workspace?.mode === 'inplace'
    const isReadonly = resolveReopenReadonly(latest)
    let leaseAcquired = false

    if (needsInplaceLease) {
      const lease = await acquireInplaceLease(ctx.root, projectPath, latest.chatId, {
        ...(isReadonly ? { readonly: true } : {}),
        ...(latest.workspace?.sharedInplace === true ? { allowShared: true } : {}),
      })
      if (!lease.acquired) {
        const holderHint = lease.holders
          .map(h => (h.title ? `${h.title} (${h.chatId})` : h.chatId))
          .join('、')
        throw new ChatOpError(
          'CONFLICT',
          `INPLACE_LOCKED：项目目录正被其他写入任务占用（${holderHint || '未知任务'}），无法恢复该原地写入任务`,
        )
      }
      leaseAcquired = true
    }

    const reopenedAt = ctx.now().toISOString()
    const nextSeq = loadedBefore.state.lastSeq + 1
    const reopenedEvent: ChatStreamEvent = {
      type: 'notice',
      level: 'info',
      code: 'task_reopened',
      message:
        nextRecyclePolicy === 'manual'
          ? '已恢复已归档任务，可继续对话或转为执行（自动回收策略已切为手动）'
          : '已恢复已归档任务，可继续对话或转为执行',
    }

    try {
      await withChatMetaLock(ctx.root, input.chatId, async () => {
        const current = await readChatMeta(ctx.root, input.chatId)
        if (current === null) {
          throw new ChatOpError('NOT_FOUND', `对话不存在：${input.chatId}`)
        }
        const nextWorkspace =
          current.workspace !== undefined ? stripWorkspaceCleanedAt(current.workspace) : undefined
        const updated = await patchChatMetaAndInvalidate(
          ctx,
          input.chatId,
          {
            recyclePolicy: nextRecyclePolicy,
            updatedAt: reopenedAt,
            ...(nextWorkspace !== undefined ? { workspace: nextWorkspace } : {}),
          },
          { unset: ['archived', 'archiveReason', 'closedAt'] },
        )
        if (updated === null) {
          throw new Error('chat meta missing during task.reopen commit')
        }
        await appendChatEvent(ctx.root, input.chatId, nextSeq, reopenedEvent)
      })
    } catch (error) {
      if (leaseAcquired) {
        await releaseInplaceLease(ctx.root, projectPath, latest.chatId).catch(() => undefined)
      }
      if (error instanceof ChatOpError) throw error
      throw new ChatOpError('INTERNAL', `恢复任务元数据失败：${(error as Error).message}`)
    }

    if (needsInplaceLease && !isReadonly && latest.workspace?.vcsKind === 'non-git') {
      const snapLoc = await resolveNonGitSnapshotPaths(ctx.root, input.chatId, ctx.now().getTime())
      let hasActiveSnapshot = snapLoc !== null && !snapLoc.fromArchivedBackup
      if (snapLoc?.fromArchivedBackup === true) {
        hasActiveSnapshot = await restoreArchivedNonGitSnapshot(
          ctx.root,
          input.chatId,
          ctx.now().getTime(),
        ).catch(err => {
          ctx.logger.warn(
            `failed to restore archived non-git snapshot on task.reopen for ${input.chatId}: ${(err as Error).message}`,
          )
          return false
        })
      }
      if (!hasActiveSnapshot) {
        await captureNonGitBaseline(ctx.root, input.chatId, projectPath, {
          ...(ctx.home !== undefined ? { homeDir: ctx.home } : {}),
          ...(ctx.deniedRoots !== undefined ? { deniedRoots: ctx.deniedRoots } : {}),
        }).catch(err => {
          ctx.logger.warn(
            `failed to recapture non-git baseline on task.reopen for ${input.chatId}: ${(err as Error).message}`,
          )
        })
      }
    }

    ctx.emit(input.chatId, nextSeq, reopenedEvent)
    ctx.onTaskRecyclePolicyChanged?.(input.chatId, nextRecyclePolicy)
    ctx.notifyChatsChanged()

    return {
      reopened: true,
      chatId: input.chatId,
      recyclePolicy: nextRecyclePolicy,
    }
  })
  })
}
