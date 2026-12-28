import {
  MEMORY_INDEX_MAX_BYTES,
  applyTaskIntentToDeliveryPolicy,
  deriveTaskDeliveryMode,
  hasInplaceBranchDrift,
  resolveEffectiveDeliveryPolicy,
} from '@starhive/protocol'

import type { ChatMeta } from '../chat/log.js'
import type { ScmManager } from '../scm/manager.js'
import type { TaskBridgeServer } from '../scm/taskBridge.js'
import type { SudoBridgeServer } from '../sudo/bridge.js'

/**
 * 为 Agent 会话解析精准的运行时环境变量与受限桥接 CLI PATH：
 * - 非只读、非跨项目 Subtask、非只读 Cron Scout、非不可信/带污点会话（含普通 session 与 task）：注入 `starhive-sudo` 受限桥接 CLI 与会话 Token；
 *   跨项目 Subtask（`meta.parentTask !== undefined`）、只读工作区（`meta.workspace?.readonly === true`）、`sourceTrust === 'untrusted'`、非空 `taintSources` 或只读 Cron Scout 跳过签发；
 * - 只读 Cron Scout（`meta.cronScout === true && meta.cronActionMode !== 'task'`）：跳过 `STARHIVE_TASK_MODE` 与 `starhive-task` 交付桥接注入，避免向提案/汇报巡检注入 PR 交付提示词；
 * - `git-remote`（且绑定 SCM）：`STARHIVE_TASK_DELIVERY_MODE=pr`、`STARHIVE_TASK_SCM_BOUND=1`，按项目策略开启 `STARHIVE_TASK_DELIVERY_PROMPT=1`；
 * - `git-remote`（已配置远端但未绑定 SCM 账号）：`STARHIVE_TASK_DELIVERY_MODE=pr`、`STARHIVE_TASK_SCM_BOUND=0`、`STARHIVE_TASK_DELIVERY_PROMPT=0`，不误导为纯本地无远端；
 * - `git-local`（无远端）：`STARHIVE_TASK_DELIVERY_MODE=local-merge`，关闭 PR 弹窗并仍提供 `starhive-task status`；
 * - `non-git` / `inplace` / `copy`：按 `deriveTaskDeliveryMode` 派生 `STARHIVE_TASK_DELIVERY_MODE`（`apply-copy` / `inplace-direct` / `none`），不注入 PR 交付提示词与 Git 桥接脚本。
 */
function clampUtf8Bytes(raw: string, maxBytes: number): string {
  const trimmed = raw.trim()
  if (trimmed.length === 0) return ''
  if (Buffer.byteLength(trimmed, 'utf8') <= maxBytes) return trimmed
  let out = ''
  let bytes = 0
  for (const ch of trimmed) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (bytes + chBytes > maxBytes) break
    out += ch
    bytes += chBytes
  }
  return out.trimEnd()
}

export function createTaskRuntimePatchResolver(deps: {
  scm: ScmManager | null
  taskBridge: TaskBridgeServer | null
  sudoBridge?: SudoBridgeServer | null
  readProjectMemoryIndex?: (projectPath: string) => string | undefined
}): (meta: ChatMeta) => Promise<{
  env: Record<string, string>
  extraPathDirs?: string[]
  taskProjectMemoryIndex?: string
} | null> {
  return async meta => {
    const isReadonlyCronScout = meta.cronScout === true && meta.cronActionMode !== 'task'
    if (isReadonlyCronScout) return null
    const taskIntent = meta.taskIntent ?? 'execute'
    const isExplore = taskIntent === 'explore'
    const isRestrictedSudoSession =
      meta.parentTask !== undefined ||
      meta.workspace?.readonly === true ||
      isExplore ||
      meta.sourceTrust === 'untrusted' ||
      (meta.taintSources?.length ?? 0) > 0
    const sudoCtx =
      !isRestrictedSudoSession && deps.sudoBridge !== null && deps.sudoBridge !== undefined
        ? await deps.sudoBridge.issueForChat(meta.chatId, false).catch(() => null)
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
    const projectRoot = meta.projectPath ?? meta.cwd
    const rawProjectMemory =
      deps.readProjectMemoryIndex !== undefined
        ? (() => {
            try {
              return deps.readProjectMemoryIndex(projectRoot)
            } catch {
              return undefined
            }
          })()
        : undefined
    const taskProjectMemoryIndex =
      rawProjectMemory !== undefined
        ? clampUtf8Bytes(rawProjectMemory, MEMORY_INDEX_MAX_BYTES.project)
        : ''
    const projectMemoryField =
      taskProjectMemoryIndex.length > 0 ? { taskProjectMemoryIndex } : {}
    const wsMode = meta.workspace?.mode ?? (meta.worktree !== undefined ? 'worktree' : 'inplace')
    const vcsKind =
      meta.workspace?.vcsKind ?? (meta.worktree !== undefined ? 'git-remote' : 'non-git')

    if (wsMode !== 'worktree' || meta.worktree === undefined) {
      const branchHealth = wsMode === 'inplace' ? meta.workspace?.inplaceBranchHealth : undefined
      const branchHealthEnv: Record<string, string> =
        branchHealth !== undefined && hasInplaceBranchDrift(branchHealth)
          ? {
              ...(branchHealth.currentBranch !== undefined
                ? { STARHIVE_TASK_INPLACE_BRANCH: branchHealth.currentBranch }
                : {}),
              ...(branchHealth.defaultBranch !== undefined
                ? { STARHIVE_TASK_DEFAULT_BRANCH: branchHealth.defaultBranch }
                : {}),
              ...(branchHealth.isDetached === true
                ? { STARHIVE_TASK_INPLACE_DETACHED: '1' }
                : {}),
              ...(branchHealth.behindDefaultBranch !== undefined &&
              branchHealth.behindDefaultBranch > 0
                ? { STARHIVE_TASK_INPLACE_BEHIND: String(branchHealth.behindDefaultBranch) }
                : {}),
              ...(branchHealth.dirty === true ? { STARHIVE_TASK_INPLACE_DIRTY: '1' } : {}),
            }
          : {}
      const deliveryMode = deriveTaskDeliveryMode({
        taskIntent,
        workspaceMode: wsMode,
        vcsKind,
      })
      return {
        env: {
          ...baseEnv,
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_INTENT: taskIntent,
          STARHIVE_TASK_WORKSPACE_MODE: wsMode,
          STARHIVE_TASK_VCS: vcsKind,
          STARHIVE_TASK_DELIVERY_MODE: deliveryMode,
          STARHIVE_TASK_DELIVERY_PROMPT: '0',
          ...branchHealthEnv,
        },
        ...(basePathDirs.length > 0 ? { extraPathDirs: basePathDirs } : {}),
        ...projectMemoryField,
      }
    }

    if (meta.worktree.detached === true && meta.workspace?.readonly === true) {
      const baseCommitSha = meta.worktree.headSha ?? meta.workspace.baseCommitSha
      return {
        env: {
          ...baseEnv,
          STARHIVE_TASK_MODE: '1',
          STARHIVE_TASK_INTENT: taskIntent,
          STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
          STARHIVE_TASK_VCS: vcsKind,
          STARHIVE_TASK_BRANCH: meta.worktree.branch,
          STARHIVE_TASK_BASE_BRANCH: meta.worktree.baseBranch,
          STARHIVE_TASK_DELIVERY_MODE: 'none',
          STARHIVE_TASK_DELIVERY_PROMPT: '0',
          STARHIVE_TASK_DETACHED_READONLY: '1',
          ...(baseCommitSha !== undefined ? { STARHIVE_TASK_BASE_COMMIT: baseCommitSha } : {}),
        },
        ...(basePathDirs.length > 0 ? { extraPathDirs: basePathDirs } : {}),
        ...projectMemoryField,
      }
    }
    const remoteCtx =
      deps.scm !== null ? await deps.scm.resolveTaskRemote(meta).catch(() => null) : null
    const projectInfo =
      remoteCtx === null && deps.scm !== null
        ? await deps.scm.projectGet(projectRoot).catch(() => null)
        : null
    const hasRemote =
      remoteCtx !== null ||
      (projectInfo !== null ? projectInfo.detected.remotes.length > 0 : vcsKind === 'git-remote')
    const [projectDefaults, nodeDefaults] =
      deps.scm !== null
        ? await Promise.all([
            meta.projectPath !== undefined
              ? deps.scm
                  .getProjectTaskDefaults(meta.projectPath)
                  .then(d => d?.deliveryDefaults)
                  .catch(() => undefined)
              : Promise.resolve(undefined),
            typeof deps.scm.nodeDeliveryGet === 'function'
              ? deps.scm
                  .nodeDeliveryGet()
                  .then(d => d.deliveryDefaults)
                  .catch(() => undefined)
              : Promise.resolve(undefined),
          ])
        : [undefined, undefined]
    const effectiveVcsKind = hasRemote ? 'git-remote' : vcsKind
    const deliveryMode = deriveTaskDeliveryMode({
      taskIntent,
      workspaceMode: 'worktree',
      vcsKind: effectiveVcsKind,
    })
    const isDeliveryDisabled = deliveryMode === 'none'
    const scmBound = remoteCtx !== null
    const effectivePolicy = applyTaskIntentToDeliveryPolicy(
      resolveEffectiveDeliveryPolicy(projectDefaults, meta.deliveryOverride, nodeDefaults),
      taskIntent,
    )
    const promptEnabled =
      !isDeliveryDisabled && meta.parentTask === undefined && scmBound && effectivePolicy.mode === 'prompt'

    const bridgeCtx =
      deps.taskBridge !== null ? await deps.taskBridge.issueForChat(meta.chatId) : null
    const extraPathDirs = [...basePathDirs, ...(bridgeCtx !== null ? [bridgeCtx.binDir] : [])]

    return {
      env: {
        ...baseEnv,
        STARHIVE_TASK_MODE: '1',
        STARHIVE_TASK_INTENT: taskIntent,
        STARHIVE_TASK_WORKSPACE_MODE: 'worktree',
        STARHIVE_TASK_VCS: effectiveVcsKind,
        STARHIVE_TASK_BRANCH: meta.worktree.branch,
        STARHIVE_TASK_BASE_BRANCH: meta.worktree.baseBranch,
        STARHIVE_TASK_DELIVERY_MODE: deliveryMode,
        ...(!isDeliveryDisabled && scmBound ? { STARHIVE_TASK_DELIVERY_POLICY_MODE: effectivePolicy.mode } : {}),
        STARHIVE_TASK_SCM_BOUND: scmBound ? '1' : '0',
        STARHIVE_TASK_DELIVERY_PROMPT: promptEnabled ? '1' : '0',
        ...(bridgeCtx !== null
          ? {
              STARHIVE_TASK_BRIDGE_SOCKET: bridgeCtx.socketPath,
              STARHIVE_TASK_BRIDGE_TOKEN: bridgeCtx.token,
            }
          : {}),
      },
      ...(extraPathDirs.length > 0 ? { extraPathDirs } : {}),
      ...projectMemoryField,
    }
  }
}
