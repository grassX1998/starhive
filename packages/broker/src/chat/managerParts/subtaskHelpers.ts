import type { GitManager } from '../../git/runner.js'
import type { EngineRuntime } from '../contracts.js'
import type { ChatMeta } from '../log.js'
import type { ChatManagerOptions } from './types.js'

/** 为单个对话合并受限 Subtask IPC 环境变量与 AGY 内置 MCP 定义。 */
export function enrichRuntimeWithSubtaskIpc(
  result: EngineRuntime,
  meta: ChatMeta,
  subtaskRuntimeFor: ChatManagerOptions['subtaskRuntimeFor'],
): EngineRuntime {
  const extra = subtaskRuntimeFor?.(meta.chatId, meta) ?? null
  const parentTask = meta.parentTask
  const isSubtask = parentTask !== undefined
  const isCronScout = meta.cronScout === true
  const contextEnv: Record<string, string> = {
    ...(isCronScout ? { STARHIVE_CRON_SCOUT: '1' } : {}),
    ...(parentTask !== undefined
      ? {
          STARHIVE_SUBTASK_PARENT: `${parentTask.parent.projectPath}:${parentTask.parent.chatId}`,
        }
      : {}),
  }
  if (extra === null) {
    return Object.keys(contextEnv).length > 0
      ? { ...result, env: { ...result.env, ...contextEnv } }
      : result
  }
  const allowTaskMcp = !isCronScout && !isSubtask
  const isAcpEngine = meta.engine === 'agy' || meta.engine === 'dsh'
  const filteredMcpServers =
    !allowTaskMcp && result.mcpServers !== undefined
      ? result.mcpServers.filter(item => item.name !== 'starhive-tasks')
      : undefined
  return {
    ...result,
    env: {
      ...result.env,
      ...extra.env,
      ...contextEnv,
    },
    ...(extra.acpMcpServer !== undefined && isAcpEngine && allowTaskMcp
      ? {
          mcpServers: [
            ...(result.mcpServers ?? []).filter(item => item.name !== extra.acpMcpServer?.name),
            extra.acpMcpServer,
          ],
        }
      : filteredMcpServers !== undefined
        ? { mcpServers: filteredMcpServers }
        : {}),
  }
}

export async function resolveDefaultSubtaskBaseRef(
  git: GitManager | undefined,
  projectPath: string,
  explicit?: string,
): Promise<string> {
  if (explicit !== undefined && explicit.trim().length > 0) return explicit.trim()
  if (git === undefined) return 'main'
  try {
    if (typeof git.remoteInfo === 'function') {
      const info = await git.remoteInfo({ root: projectPath }).catch(() => null)
      const detected = info?.defaultBranch?.trim()
      if (detected !== undefined && detected.length > 0) return detected
    }
    const branches = await git.branches({ root: projectPath })
    const local = branches.branches.filter(b => b.remote !== true)
    const preferred =
      local.find(b => b.name === 'main') ??
      local.find(b => b.name === 'master') ??
      branches.branches.find(b => b.current) ??
      branches.branches[0]
    if (preferred !== undefined) return preferred.name
  } catch {
    // 忽略探测异常，回退 main
  }
  return 'main'
}
