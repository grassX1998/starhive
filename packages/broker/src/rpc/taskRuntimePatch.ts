import type { ChatMeta } from '../chat/log.js'
import type { ScmManager } from '../scm/manager.js'
import type { TaskBridgeServer } from '../scm/taskBridge.js'

/**
 * 为 Task 会话解析精准的运行时环境变量与受限桥接 CLI PATH：
 * - `git-remote`（且绑定 SCM）：`STARHIVE_TASK_DELIVERY_MODE=pr`，按项目策略开启 `STARHIVE_TASK_DELIVERY_PROMPT=1`；
 * - `git-local`（无远端或未绑定 SCM）：`STARHIVE_TASK_DELIVERY_MODE=local-merge`，关闭 PR 弹窗并仍提供 `starhive-task status`；
 * - `non-git` / `inplace` / `copy`：`STARHIVE_TASK_DELIVERY_MODE=none`，不注入 PR 交付提示词与 Git 桥接脚本。
 */
export function createTaskRuntimePatchResolver(deps: {
  scm: ScmManager | null
  taskBridge: TaskBridgeServer | null
}): (meta: ChatMeta) => Promise<{ env: Record<string, string>; extraPathDirs?: string[] } | null> {
  return async meta => {
    if (meta.kind !== 'task') return null
    const wsMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    const vcsKind = meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git')

    if (wsMode !== 'worktree' || meta.worktree === undefined) {
      return {
        env: {
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_WORKSPACE_MODE: wsMode,
          STARHIVE_TASK_VCS: vcsKind,
          STARHIVE_TASK_DELIVERY_MODE: 'none',
          STARHIVE_TASK_DELIVERY_PROMPT: '0',
        },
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

    return {
      env: {
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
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
      ...(bridgeCtx !== null ? { extraPathDirs: [bridgeCtx.binDir] } : {}),
    }
  }
}
