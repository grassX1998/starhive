import type { ChatMeta } from '../chat/log.js'
import type { ScmManager } from '../scm/manager.js'
import type { TaskBridgeServer } from '../scm/taskBridge.js'
import type { SudoBridgeServer } from '../sudo/bridge.js'

/**
 * 为 Agent 会话解析运行时环境变量与受限桥接 CLI PATH：
 * - 所有会话（含普通 session 与 task）：注入 `starhive-sudo` 受限桥接 CLI 与会话 Token；
 * - Task 会话按 `git-remote` / `git-local` / `non-git` 注入 `starhive-task` 与交付环境变量。
 */
export function createTaskRuntimePatchResolver(deps: {
  scm: ScmManager | null
  taskBridge: TaskBridgeServer | null
  sudoBridge?: SudoBridgeServer | null
}): (meta: ChatMeta) => Promise<{ env: Record<string, string>; extraPathDirs?: string[] } | null> {
  return async meta => {
    const sudoCtx =
      deps.sudoBridge !== null && deps.sudoBridge !== undefined
        ? await deps.sudoBridge
            .issueForChat(meta.chatId, meta.parentTask !== undefined)
            .catch(() => null)
        : null
    const baseEnv: Record<string, string> =
      sudoCtx !== null
        ? {
            STARHIVE_SUDO_BRIDGE_SOCKET: sudoCtx.socketPath,
            STARHIVE_SUDO_BRIDGE_TOKEN: sudoCtx.token,
          }
        : {}
    const basePathDirs: string[] = sudoCtx !== null ? [sudoCtx.binDir] : []

    if (meta.kind !== 'task') {
      if (sudoCtx === null) return null
      return { env: baseEnv, extraPathDirs: basePathDirs }
    }
    const wsMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    const vcsKind =
      meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git')

    if (wsMode !== 'worktree' || meta.worktree === undefined) {
      return {
        env: {
          ...baseEnv,
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_WORKSPACE_MODE: wsMode,
          STARHIVE_TASK_VCS: vcsKind,
          STARHIVE_TASK_DELIVERY_MODE: 'none',
          STARHIVE_TASK_DELIVERY_PROMPT: '0',
        },
        ...(basePathDirs.length > 0 ? { extraPathDirs: basePathDirs } : {}),
      }
    }

    const remoteCtx =
      deps.scm !== null ? await deps.scm.resolveTaskRemote(meta).catch(() => null) : null
    const defaults =
      deps.scm !== null && meta.projectPath !== undefined
        ? (await deps.scm.getProjectTaskDefaults(meta.projectPath).catch(() => null))
            ?.deliveryDefaults
        : undefined
    const deliveryMode = remoteCtx !== null ? 'pr' : 'local-merge'
    const promptEnabled =
      meta.parentTask === undefined &&
      deliveryMode === 'pr' &&
      defaults?.deliveryPromptEnabled !== false

    const bridgeCtx =
      deps.taskBridge !== null ? await deps.taskBridge.issueForChat(meta.chatId) : null
    const extraPathDirs = [...basePathDirs, ...(bridgeCtx !== null ? [bridgeCtx.binDir] : [])]

    return {
      env: {
        ...baseEnv,
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_WORKSPACE_MODE: wsMode,
        STARHIVE_TASK_VCS: remoteCtx !== null ? 'git-remote' : vcsKind,
        STARHIVE_TASK_BRANCH: meta.worktree.branch,
        STARHIVE_TASK_BASE_BRANCH: meta.worktree.baseBranch,
        STARHIVE_TASK_DELIVERY_MODE: deliveryMode,
        STARHIVE_TASK_DELIVERY_PROMPT: promptEnabled ? '1' : '0',
        ...(bridgeCtx !== null
          ? {
              STARHIVE_TASK_BRIDGE_SOCKET: bridgeCtx.socketPath,
              STARHIVE_TASK_BRIDGE_TOKEN: bridgeCtx.token,
            }
          : {}),
      },
      ...(extraPathDirs.length > 0 ? { extraPathDirs } : {}),
    }
  }
}
