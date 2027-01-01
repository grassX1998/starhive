import type { HostAgentTaskDigest } from '@starhive/protocol'

import { ConnectionError, type TaskArchiveResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import type { ArchivedChatEntry } from '../../hooks/useProjectChatActions'
import { keyForProject } from '../../state/workspaceState'

const DEFAULT_ARCHIVE_TIMEOUT_MS = 65_000

export type BatchArchiveGateBlock = Extract<TaskArchiveResult, { archived: false }>['blocked']

export interface BatchArchiveProgress {
  completed: number
  total: number
  currentChatId: string
}

export interface BatchArchiveBlockedItem {
  task: HostAgentTaskDigest
  reason: 'blocked' | 'conflict'
  blocked?: BatchArchiveGateBlock
  message?: string
}

export interface BatchArchiveErrorItem {
  task: HostAgentTaskDigest
  code?: string
  message: string
}

export interface BatchArchiveMergedResult {
  total: number
  archived: ArchivedChatEntry[]
  archivedTasks: HostAgentTaskDigest[]
  blocked: BatchArchiveBlockedItem[]
  errors: BatchArchiveErrorItem[]
  toastMessage: string
}

export interface BatchArchiveMergedOptions {
  connection: Pick<UiConnection, 'archiveTask'>
  defaultDeviceId: string
  tasks: readonly HostAgentTaskDigest[]
  timeoutMs?: number
  onProgress?: (progress: BatchArchiveProgress) => void
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    promise,
    new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(new ConnectionError('TIMEOUT', message))
      }, timeoutMs)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

function errorMessageOf(err: unknown): string {
  if (err instanceof Error && err.message.trim() !== '') return err.message.trim()
  return '归档请求失败'
}

export function formatBatchArchiveToast(
  result: Omit<BatchArchiveMergedResult, 'toastMessage'>,
): string {
  if (result.total === 0) return ''
  const archivedCount = result.archivedTasks.length
  const gateBlockedCount = result.blocked.filter(item => item.reason === 'blocked').length
  const conflictCount = result.blocked.filter(item => item.reason === 'conflict').length
  const errorCount = result.errors.length

  if (archivedCount === result.total) {
    return `已归档 ${archivedCount} 个已合并任务`
  }

  const parts: string[] = [
    archivedCount > 0
      ? `已归档 ${archivedCount}/${result.total} 个任务`
      : '未归档任何任务',
  ]
  if (gateBlockedCount > 0) parts.push(`${gateBlockedCount} 个被门禁拦截保留`)
  if (conflictCount > 0) parts.push(`${conflictCount} 个因子任务阻断保留`)
  if (errorCount > 0) parts.push(`${errorCount} 个归档失败`)

  const summary = parts.join('，')
  if (gateBlockedCount > 0 || conflictCount > 0) {
    return `${summary}（保留项可单独点击归档查看原因）`
  }
  return summary
}

/**
 * 串行安全归档已合并任务列表：
 * - 始终以 force=false 调用 archiveTask，绝不强制归档；
 * - 遇到门禁拦截（blocked）、子任务阻断（CONFLICT）或请求异常/超时时保留该任务并继续处理后续任务；
 * - 每完成一项回调进度，全部结束后返回分类结果与摘要 Toast 文案。
 */
export async function batchArchiveMerged(
  options: BatchArchiveMergedOptions,
): Promise<BatchArchiveMergedResult> {
  const {
    connection,
    defaultDeviceId,
    tasks,
    timeoutMs = DEFAULT_ARCHIVE_TIMEOUT_MS,
    onProgress,
  } = options

  const archived: ArchivedChatEntry[] = []
  const archivedKeys = new Set<string>()
  const archivedTasks: HostAgentTaskDigest[] = []
  const blocked: BatchArchiveBlockedItem[] = []
  const errors: BatchArchiveErrorItem[] = []
  const total = tasks.length
  const pushArchived = (entry: ArchivedChatEntry): void => {
    const key = `${entry.nodeId}\u0000${entry.chatId}`
    if (archivedKeys.has(key)) return
    archivedKeys.add(key)
    archived.push(entry)
  }

  for (let i = 0; i < total; i += 1) {
    const task = tasks[i]!
    const targetDeviceId = task.deviceId ?? defaultDeviceId
    try {
      const res = await withTimeout(
        connection.archiveTask(targetDeviceId, task.chatId, false),
        timeoutMs,
        '归档请求超时',
      )
      if (res.archived) {
        const taskProjectKey = keyForProject({ deviceId: targetDeviceId, path: task.projectPath })
        archivedTasks.push(task)
        pushArchived({
          nodeId: targetDeviceId,
          projectKey: taskProjectKey,
          chatId: task.chatId,
        })
        if (
          res.archivedOwnerPlanChatId !== undefined &&
          res.archivedOwnerPlanChatId !== task.chatId
        ) {
          pushArchived({
            nodeId: targetDeviceId,
            projectKey: taskProjectKey,
            chatId: res.archivedOwnerPlanChatId,
          })
        }
      } else {
        blocked.push({
          task,
          reason: 'blocked',
          blocked: res.blocked,
        })
      }
    } catch (err) {
      if (err instanceof ConnectionError && err.code === 'CONFLICT') {
        blocked.push({
          task,
          reason: 'conflict',
          message: errorMessageOf(err),
        })
      } else {
        errors.push({
          task,
          ...(err instanceof ConnectionError ? { code: err.code } : {}),
          message: errorMessageOf(err),
        })
      }
    }
    onProgress?.({
      completed: i + 1,
      total,
      currentChatId: task.chatId,
    })
  }

  const base = { total, archived, archivedTasks, blocked, errors }
  return {
    ...base,
    toastMessage: formatBatchArchiveToast(base),
  }
}
