import type { ChatSummary } from '@starhive/protocol'
import { useEffect, useRef, useState } from 'react'

import { ConnectionError, type GitMergeCheckResult, type TaskArchiveResult } from '../../conn/types'
import type { UiConnection } from '../../conn/UiConnection'
import { apiErrorText } from '../../copy'
import type { ParentSubtaskRollup, ResolvedSubtask } from '../../state/subtaskGraph'

export interface ArchivedSubtaskRef {
  nodeId: string
  projectKey: string
  chatId: string
}

export type BlockedArchiveInfo = Extract<TaskArchiveResult, { archived: false }>['blocked']

export function subtaskArchiveKey(
  item: Pick<ResolvedSubtask, 'targetNodeId' | 'targetChatId'>,
): string {
  return `${item.targetNodeId}:${item.targetChatId}`
}

export function isRiskySubtask(item: ResolvedSubtask): boolean {
  return (
    !item.merged ||
    item.status === 'running' ||
    item.status === 'waiting' ||
    item.status === 'ci_failed'
  )
}

export function subtaskArchiveBadge(
  item: ResolvedSubtask,
  options?: { archivedLocally?: boolean; blockedLocally?: boolean },
): { label: string; tone: 'warn' | 'run' | 'ok' } {
  if (options?.archivedLocally === true) return { label: '已归档', tone: 'ok' }
  if (options?.blockedLocally === true) return { label: '未合并', tone: 'warn' }
  if (item.status === 'waiting') return { label: '待审批', tone: 'warn' }
  if (item.status === 'ci_failed') return { label: 'CI 失败', tone: 'warn' }
  if (item.status === 'running') return { label: '运行中', tone: 'run' }
  if (item.merged) return { label: '已合并', tone: 'ok' }
  if (item.status === 'offline') return { label: '离线', tone: 'warn' }
  return { label: '未合并', tone: 'warn' }
}

const ARCHIVE_CHECK_TIMEOUT_MS = 15_000
const ARCHIVE_SUBMIT_TIMEOUT_MS = 65_000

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

const TRANSPORT_ERROR_CODES = new Set<string>([
  'UNAUTHORIZED',
  'BROKER_DISCONNECTED',
  'BROKER_UPDATING',
  'SERVICE_UNAVAILABLE',
  'PROTOCOL_UNSUPPORTED',
  'UNSUPPORTED_BY_DEVICE',
  'TIMEOUT',
])

function formatArchiveError(err: unknown): string {
  if (err instanceof ConnectionError) {
    if (!TRANSPORT_ERROR_CODES.has(err.code)) {
      const firstLine = err.message
        .split(/\r?\n/)
        .map(line => line.trim())
        .find(line => line.length > 0)
      if (firstLine !== undefined && firstLine !== err.code) {
        return firstLine.length > 200 ? `${firstLine.slice(0, 197)}...` : firstLine
      }
    }
    return apiErrorText(0, err.code)
  }
  return '归档 Task 失败，请稍后再试'
}

export interface UseTaskArchiveFlowParams {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  subtaskRollup?: ParentSubtaskRollup | null
  onSubtasksArchived?: (subtasks: readonly ArchivedSubtaskRef[]) => void
  onArchived: (
    result: Extract<TaskArchiveResult, { archived: true }>,
    meta?: { archivedSubtasks: readonly ArchivedSubtaskRef[] },
  ) => void
}

/** 封装并行 Task 归档前合并检查、关联 Subtask 级联归档与父 Task 归档提交状态机。 */
export function useTaskArchiveFlow({
  connection,
  deviceId,
  chat,
  subtaskRollup,
  onSubtasksArchived,
  onArchived,
}: UseTaskArchiveFlowParams) {
  const worktree = chat.worktree
  const isWorktreeTask = chat.kind === 'task' && worktree !== undefined
  const worktreePath = worktree?.path
  const worktreeBranch = worktree?.branch
  const worktreeBaseBranch = worktree?.baseBranch
  const cleaned = worktree?.cleanedAt !== undefined
  const remoteMerged =
    chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'

  const [checking, setChecking] = useState(!cleaned && isWorktreeTask)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checkNonce, setCheckNonce] = useState(0)
  const [mergeCheck, setMergeCheck] = useState<GitMergeCheckResult | null>(null)
  const [blocked, setBlocked] = useState<BlockedArchiveInfo | null>(null)
  const [confirmedForce, setConfirmedForce] = useState(false)
  const [archiveSubtasks, setArchiveSubtasks] = useState(true)
  const [confirmedSubtaskRisk, setConfirmedSubtaskRisk] = useState(false)
  const [archivedSubtaskKeys, setArchivedSubtaskKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [archivedSubtaskRefs, setArchivedSubtaskRefs] = useState<ArchivedSubtaskRef[]>([])
  const [subtaskBlockedKeys, setSubtaskBlockedKeys] = useState<ReadonlySet<string>>(
    () => new Set(),
  )
  const [subtaskErrors, setSubtaskErrors] = useState<Record<string, string>>({})
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const remoteStatusRef = useRef(chat.remoteStatus)
  remoteStatusRef.current = chat.remoteStatus

  const activeSubtasks = (subtaskRollup?.items ?? []).filter(item => !item.archived)
  const remainingSubtasks = activeSubtasks.filter(
    item => !archivedSubtaskKeys.has(subtaskArchiveKey(item)),
  )
  const onlineSubtasks = remainingSubtasks.filter(item => item.online)
  const offlineSubtasks = remainingSubtasks.filter(item => !item.online)
  const riskyOnlineSubtasks = onlineSubtasks.filter(
    item => isRiskySubtask(item) || subtaskBlockedKeys.has(subtaskArchiveKey(item)),
  )
  const riskyOfflineSubtasks = offlineSubtasks.filter(item => isRiskySubtask(item))
  const riskySubtasks = [...riskyOnlineSubtasks, ...riskyOfflineSubtasks]
  const willArchiveSubtasks = archiveSubtasks && onlineSubtasks.length > 0

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
    }
  }, [])

  useEffect(() => {
    setBlocked(null)
    setCheckError(null)
    setConfirmedForce(false)
    setArchiveSubtasks(true)
    setConfirmedSubtaskRisk(false)
    setArchivedSubtaskKeys(new Set())
    setArchivedSubtaskRefs([])
    setSubtaskBlockedKeys(new Set())
    setSubtaskErrors({})
    setError(null)
  }, [chat.chatId, worktreePath, worktreeBranch, worktreeBaseBranch])

  useEffect(() => {
    if (
      cleaned ||
      worktreePath === undefined ||
      worktreeBranch === undefined ||
      worktreeBaseBranch === undefined ||
      connection === null
    ) {
      setChecking(false)
      setCheckError(null)
      return
    }
    if (remoteMerged) {
      setChecking(false)
      setCheckError(null)
      setBlocked(null)
      return
    }
    let cancelled = false
    setChecking(true)
    setCheckError(null)
    const runCheck = async (): Promise<GitMergeCheckResult> => {
      try {
        return await withTimeout(
          connection.gitMergeCheck(deviceId, worktreePath, worktreeBranch, worktreeBaseBranch),
          ARCHIVE_CHECK_TIMEOUT_MS,
          '检查分支合并与工作区状态超时',
        )
      } catch (err) {
        const isMissingWorktree = err instanceof ConnectionError && err.code === 'NOT_FOUND'
        if (isMissingWorktree && chat.projectPath !== undefined && chat.projectPath !== worktreePath) {
          const fallback = await withTimeout(
            connection.gitMergeCheck(
              deviceId,
              chat.projectPath,
              worktreeBranch,
              worktreeBaseBranch,
            ),
            ARCHIVE_CHECK_TIMEOUT_MS,
            '检查分支合并与工作区状态超时',
          )
          // Worktree 目录缺失时不得把主仓脏文件算作该 Worktree 改动
          return { ...fallback, dirtyFiles: 0 }
        }
        throw err
      }
    }
    void runCheck()
      .then(result => {
        if (cancelled) return
        setMergeCheck(result)
        setCheckError(null)
        const branchGone = result.headSha === null
        const remoteStatus = remoteStatusRef.current
        if (!branchGone && (!result.isAncestor || result.dirtyFiles > 0)) {
          setBlocked({
            reason: 'not_merged',
            branch: worktreeBranch,
            baseBranch: worktreeBaseBranch,
            dirtyFiles: result.dirtyFiles,
            unpushedCommits: result.unpushedCommits,
            ...(remoteStatus?.pr !== undefined
              ? { prState: remoteStatus.pr.state, prUrl: remoteStatus.pr.url }
              : {}),
            ...(remoteStatus !== undefined ? { ciState: remoteStatus.ci.state } : {}),
          })
        } else {
          setBlocked(null)
        }
      })
      .catch(err => {
        if (cancelled) return
        setMergeCheck(null)
        setCheckError(
          err instanceof ConnectionError && err.code === 'TIMEOUT'
            ? '检查分支状态超时，可重试检查，或直接点击归档由服务端复核。'
            : `${formatArchiveError(err)}，可重试检查，或直接点击归档由服务端复核。`,
        )
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [
    chat.projectPath,
    checkNonce,
    cleaned,
    connection,
    deviceId,
    remoteMerged,
    worktreeBaseBranch,
    worktreeBranch,
    worktreePath,
  ])

  const submitArchive = async (force: boolean): Promise<void> => {
    if (connection === null || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const subtasksToArchive = archiveSubtasks ? onlineSubtasks : []
      const allowForceSubtasks = force || confirmedSubtaskRisk
      const newlyArchivedRefs: ArchivedSubtaskRef[] = []

      if (subtasksToArchive.length > 0) {
        const subOutcomes = await Promise.all(
          subtasksToArchive.map(async item => {
            const key = subtaskArchiveKey(item)
            const archiveOne = async (forceSub: boolean): Promise<TaskArchiveResult> =>
              withTimeout(
                connection.archiveTask(item.targetNodeId, item.targetChatId, forceSub),
                ARCHIVE_SUBMIT_TIMEOUT_MS,
                '归档子任务请求超时',
              )
            try {
              const first = await archiveOne(false)
              if (first.archived) return { item, key, status: 'archived' as const }
              if (allowForceSubtasks) {
                const forced = await archiveOne(true)
                if (forced.archived) return { item, key, status: 'archived' as const }
                return {
                  item,
                  key,
                  status: 'blocked' as const,
                  message: `分支 ${forced.blocked.branch} 尚未合并，归档被拒绝`,
                }
              }
              return {
                item,
                key,
                status: 'blocked' as const,
                message: `分支 ${first.blocked.branch} 存在未合并改动，请确认后强制归档或取消一并归档`,
              }
            } catch (err) {
              if (
                err instanceof ConnectionError &&
                err.code === 'NOT_FOUND' &&
                item.liveSummary === undefined
              ) {
                return { item, key, status: 'archived' as const }
              }
              if (err instanceof ConnectionError && err.code === 'CONFLICT') {
                if (allowForceSubtasks) {
                  try {
                    const forced = await archiveOne(true)
                    if (forced.archived) return { item, key, status: 'archived' as const }
                    return {
                      item,
                      key,
                      status: 'blocked' as const,
                      message: `分支 ${forced.blocked.branch} 尚未合并，归档被拒绝`,
                    }
                  } catch (retryErr) {
                    return {
                      item,
                      key,
                      status: 'error' as const,
                      message: formatArchiveError(retryErr),
                    }
                  }
                }
                return {
                  item,
                  key,
                  status: 'blocked' as const,
                  message: formatArchiveError(err),
                }
              }
              return {
                item,
                key,
                status: 'error' as const,
                message: formatArchiveError(err),
              }
            }
          }),
        )
        if (!mountedRef.current) return

        const newlyArchivedKeys: string[] = []
        const newlyBlockedKeys: string[] = []
        const nextErrors: Record<string, string> = {}
        let failedCount = 0

        for (const outcome of subOutcomes) {
          if (outcome.status === 'archived') {
            newlyArchivedKeys.push(outcome.key)
            newlyArchivedRefs.push({
              nodeId: outcome.item.targetNodeId,
              projectKey: outcome.item.targetProjectKey,
              chatId: outcome.item.targetChatId,
            })
          } else if (outcome.status === 'blocked') {
            newlyBlockedKeys.push(outcome.key)
            nextErrors[outcome.key] = outcome.message
            failedCount += 1
          } else {
            nextErrors[outcome.key] = outcome.message
            failedCount += 1
          }
        }

        if (newlyArchivedKeys.length > 0) {
          setArchivedSubtaskKeys(current => {
            const next = new Set(current)
            for (const key of newlyArchivedKeys) next.add(key)
            return next
          })
          setArchivedSubtaskRefs(current => [...current, ...newlyArchivedRefs])
          onSubtasksArchived?.(newlyArchivedRefs)
        }
        setSubtaskBlockedKeys(current => {
          const next = new Set(current)
          for (const key of newlyArchivedKeys) next.delete(key)
          for (const key of newlyBlockedKeys) next.add(key)
          return next
        })
        setSubtaskErrors(nextErrors)

        if (failedCount > 0) {
          if (newlyBlockedKeys.length > 0) setConfirmedSubtaskRisk(false)
          setError(
            newlyBlockedKeys.length === failedCount
              ? `有 ${newlyBlockedKeys.length} 个关联子任务存在未合并改动，请勾选确认后强制归档，或取消勾选「同时归档」仅归档父 Task。`
              : `有 ${failedCount} 个关联子任务归档失败，父 Task 暂未归档；可重试或取消勾选「同时归档」仅归档父 Task。`,
          )
          return
        }
      }

      if (!isWorktreeTask) {
        if (chat.closedAt === undefined) {
          await withTimeout(
            connection.closeChat(deviceId, chat.chatId),
            ARCHIVE_SUBMIT_TIMEOUT_MS,
            '关闭会话请求超时',
          )
        }
        await withTimeout(
          connection.chatArchive(deviceId, chat.chatId, true),
          ARCHIVE_SUBMIT_TIMEOUT_MS,
          '归档请求超时',
        )
        if (!mountedRef.current) return
        const allArchived = [...archivedSubtaskRefs, ...newlyArchivedRefs]
        onArchived(
          {
            archived: true,
            reason: 'merged',
            cleanup: {
              worktreeRemoved: false,
              branchDeleted: false,
              terminalsKilled: 0,
              sharedByOthers: false,
            },
          },
          { archivedSubtasks: allArchived },
        )
        return
      }

      const skipCascade = !archiveSubtasks && remainingSubtasks.length > 0
      const result = await withTimeout(
        skipCascade
          ? connection.archiveTask(deviceId, chat.chatId, force, { archiveSubtasks: false })
          : connection.archiveTask(deviceId, chat.chatId, force),
        ARCHIVE_SUBMIT_TIMEOUT_MS,
        '归档请求超时',
      )
      if (!mountedRef.current) return
      if (!result.archived) {
        setBlocked(result.blocked)
        return
      }
      const allArchived = [...archivedSubtaskRefs, ...newlyArchivedRefs]
      onArchived(result, { archivedSubtasks: allArchived })
    } catch (err) {
      if (!mountedRef.current) return
      setError(formatArchiveError(err))
      const remoteStatus = remoteStatusRef.current
      if (
        !force &&
        err instanceof ConnectionError &&
        err.code === 'CONFLICT' &&
        worktreeBranch !== undefined &&
        worktreeBaseBranch !== undefined
      ) {
        setBlocked({
          reason: 'not_merged',
          branch: worktreeBranch,
          baseBranch: worktreeBaseBranch,
          dirtyFiles: mergeCheck?.dirtyFiles ?? 0,
          unpushedCommits: mergeCheck?.unpushedCommits ?? 0,
          ...(remoteStatus?.pr !== undefined
            ? { prState: remoteStatus.pr.state, prUrl: remoteStatus.pr.url }
            : {}),
          ...(remoteStatus !== undefined ? { ciState: remoteStatus.ci.state } : {}),
        })
      }
    } finally {
      if (mountedRef.current) setSubmitting(false)
    }
  }

  return {
    worktree,
    isWorktreeTask,
    cleaned,
    remoteMerged,
    checking,
    checkError,
    retryCheck: () => setCheckNonce(n => n + 1),
    mergeCheck,
    blocked,
    confirmedForce,
    setConfirmedForce,
    archiveSubtasks,
    toggleArchiveSubtasks: (checked: boolean) => {
      setArchiveSubtasks(checked)
      setConfirmedSubtaskRisk(false)
      setError(null)
    },
    confirmedSubtaskRisk,
    setConfirmedSubtaskRisk,
    archivedSubtaskKeys,
    subtaskBlockedKeys,
    subtaskErrors,
    submitting,
    error,
    activeSubtasks,
    remainingSubtasks,
    onlineSubtasks,
    offlineSubtasks,
    riskyOnlineSubtasks,
    riskySubtasks,
    willArchiveSubtasks,
    submitArchive,
  }
}
