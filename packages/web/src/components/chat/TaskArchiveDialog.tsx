import type { ChatSummary } from '@starhive/protocol'
import { useEffect, useRef, useState, type ReactNode } from 'react'

import {
  ConnectionError,
  type GitMergeCheckResult,
  type TaskArchiveResult,
  type UiConnection,
} from '../../conn/UiConnection'
import { KIND_LABEL, TASK_CI_UI, TASK_UI, apiErrorText } from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'
import type { ParentSubtaskRollup, ResolvedSubtask } from '../sidebar/subtaskGraph'

export interface ArchivedSubtaskRef {
  nodeId: string
  projectKey: string
  chatId: string
}

export interface TaskArchiveDialogProps {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  terminalCount: number
  sharedForkCount: number
  /** 若待归档任务为父 Task，透传关联跨项目 Subtask 聚合结果，默认随父 Task 一并归档。 */
  subtaskRollup?: ParentSubtaskRollup | null
  onOpenSubtask?: (projectKey: string, chatId: string) => void
  /** 部分或全部关联 Subtask 先行归档成功时立即通知外层刷新列表。 */
  onSubtasksArchived?: (subtasks: readonly ArchivedSubtaskRef[]) => void
  onCancel: () => void
  onArchived: (
    result: Extract<TaskArchiveResult, { archived: true }>,
    meta?: { archivedSubtasks: readonly ArchivedSubtaskRef[] },
  ) => void
}

function subtaskKey(item: Pick<ResolvedSubtask, 'targetNodeId' | 'targetChatId'>): string {
  return `${item.targetNodeId}:${item.targetChatId}`
}

function isRiskySubtask(item: ResolvedSubtask): boolean {
  return (
    !item.merged ||
    item.status === 'running' ||
    item.status === 'waiting' ||
    item.status === 'ci_failed'
  )
}

function subtaskArchiveBadge(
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

type BlockedInfo = Extract<TaskArchiveResult, { archived: false }>['blocked']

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

export function TaskArchiveDialog({
  connection,
  deviceId,
  chat,
  terminalCount,
  sharedForkCount,
  subtaskRollup,
  onOpenSubtask,
  onSubtasksArchived,
  onCancel,
  onArchived,
}: TaskArchiveDialogProps): ReactNode {
  const worktree = chat.worktree
  const isWorktreeTask = chat.kind === 'task' && worktree !== undefined
  const worktreePath = worktree?.path
  const worktreeBranch = worktree?.branch
  const worktreeBaseBranch = worktree?.baseBranch
  const cleaned = worktree?.cleanedAt !== undefined
  const remoteMerged =
    chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'
  const label = chat.title ?? worktreeBranch ?? KIND_LABEL[chat.engine]
  const runningSubagents = chat.runningSubagents ?? 0
  const runningBgTasks = chat.runningBgTasks ?? 0
  const hasRunningBackground = runningSubagents > 0 || runningBgTasks > 0

  const [checking, setChecking] = useState(!cleaned && isWorktreeTask)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checkNonce, setCheckNonce] = useState(0)
  const [mergeCheck, setMergeCheck] = useState<GitMergeCheckResult | null>(null)
  const [blocked, setBlocked] = useState<BlockedInfo | null>(null)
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
    item => !archivedSubtaskKeys.has(subtaskKey(item)),
  )
  const onlineSubtasks = remainingSubtasks.filter(item => item.online)
  const offlineSubtasks = remainingSubtasks.filter(item => !item.online)
  const riskyOnlineSubtasks = onlineSubtasks.filter(
    item => isRiskySubtask(item) || subtaskBlockedKeys.has(subtaskKey(item)),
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
            const key = subtaskKey(item)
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

  const isBlocked = blocked !== null
  const title = !isWorktreeTask
    ? '归档主目录会话'
    : cleaned
      ? TASK_UI.archiveModalTitleCleaned
      : isBlocked
        ? TASK_UI.archiveModalTitleBlocked
        : TASK_UI.archiveModalTitleMerged

  return (
    <Modal
      label={title}
      onClose={() => {
        if (!submitting) onCancel()
      }}
    >
      <div className="dh">
        <h2>{title}</h2>
        <button
          type="button"
          className="ib"
          disabled={submitting}
          aria-label="关闭"
          onClick={onCancel}
        >
          <Icon name="x" />
        </button>
      </div>

      <div className="db">
        {!isWorktreeTask ? (
          <div className="note info" role="status">
            <Icon name="check" />
            <div>
              <strong>{label}</strong> · 归档当前主目录会话，不会修改或清理项目主目录代码。
            </div>
          </div>
        ) : checking ? (
          <div className="note info" role="status">
            <span className="spin" aria-hidden="true" />
            <span>{TASK_UI.archiveChecking}</span>
          </div>
        ) : cleaned ? (
          <p style={{ margin: 0 }}>{TASK_UI.archiveCleanedNotice}</p>
        ) : isBlocked ? (
          <>
            <div className="note warn" role="alert">
              <Icon name="warn" />
              <div>{TASK_UI.archiveBlockedSummary(blocked.branch, blocked.baseBranch)}</div>
            </div>
            <ul className="task-arch-list">
              <li>
                目标分支：<code>{blocked.branch}</code> → <code>{blocked.baseBranch}</code>
              </li>
              <li>{TASK_UI.dirtyFilesCount(blocked.dirtyFiles)}</li>
              <li>{TASK_UI.unpushedCommitsCount(blocked.unpushedCommits)}</li>
              {blocked.prState !== undefined ? (
                <li>
                  PR 状态：
                  {blocked.prUrl !== undefined ? (
                    <a className="scm-link-btn" href={blocked.prUrl} target="_blank" rel="noreferrer">
                      {blocked.prState} ↗
                    </a>
                  ) : (
                    blocked.prState
                  )}
                </li>
              ) : null}
              {blocked.ciState !== undefined ? <li>CI 状态：{blocked.ciState}</li> : null}
              {hasRunningBackground ? (
                <li>{TASK_UI.archiveCheckStopBgTasks(runningSubagents, runningBgTasks)}</li>
              ) : null}
              {sharedForkCount > 0 ? (
                <li>{TASK_UI.archiveCheckSharedForks(sharedForkCount)}</li>
              ) : null}
            </ul>
            <label className="task-arch-confirm">
              <input
                type="checkbox"
                checked={confirmedForce}
                disabled={submitting}
                onChange={event => setConfirmedForce(event.target.checked)}
              />
              <span>
                {TASK_UI.archiveConfirmRiskLabel}
                {willArchiveSubtasks && riskyOnlineSubtasks.length > 0
                  ? '（含所选未合并子任务）'
                  : ''}
              </span>
            </label>
          </>
        ) : (
          <>
            {checkError !== null ? (
              <div className="note warn" role="alert">
                <Icon name="warn" />
                <div style={{ flex: 1, minWidth: 0 }}>{checkError}</div>
                <button
                  type="button"
                  className="btn sm"
                  disabled={submitting}
                  onClick={() => setCheckNonce(n => n + 1)}
                >
                  重试检查
                </button>
              </div>
            ) : (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>
                  <strong>{label}</strong> ·{' '}
                  {remoteMerged
                    ? TASK_CI_UI.archiveRemoteMergedHint(chat.remoteStatus?.pr?.number)
                    : mergeCheck !== null
                      ? mergeCheck.hasCommits === true
                        ? TASK_UI.archiveMergedSummary
                        : TASK_UI.archiveNoChangesSummary
                      : TASK_UI.archiveModalTitleMerged}
                </div>
              </div>
            )}
            <ul className="task-arch-list">
              <li>{TASK_UI.archiveCheckStopHost}</li>
              {hasRunningBackground ? (
                <li>{TASK_UI.archiveCheckStopBgTasks(runningSubagents, runningBgTasks)}</li>
              ) : null}
              {sharedForkCount > 0 ? (
                <li>{TASK_UI.archiveCheckSharedForks(sharedForkCount)}</li>
              ) : (
                <>
                  <li>{TASK_UI.archiveCheckKillTerminals(terminalCount)}</li>
                  {worktree !== undefined ? (
                    <>
                      <li>{TASK_UI.archiveCheckRemoveWorktree(worktree.path)}</li>
                      <li>{TASK_UI.archiveCheckDeleteBranch(worktree.branch)}</li>
                    </>
                  ) : null}
                </>
              )}
            </ul>
          </>
        )}

        {activeSubtasks.length > 0 ? (
          <div className="task-arch-subtasks" role="region" aria-label="未归档关联 Subtask 提醒">
            {remainingSubtasks.length === 0 ? (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>关联跨项目 Subtask 已全部归档，接下来将完成父 Task 归档。</div>
              </div>
            ) : willArchiveSubtasks &&
              riskyOnlineSubtasks.length === 0 &&
              offlineSubtasks.length === 0 ? (
              <div className="note info" role="status">
                <Icon name="check" />
                <div>
                  关联 <strong>{onlineSubtasks.length}</strong> 个已合并的跨项目 Subtask，将随父 Task 一并归档并回收 Worktree 与分支。
                </div>
              </div>
            ) : willArchiveSubtasks && riskyOnlineSubtasks.length > 0 ? (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  关联 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask（其中{' '}
                  {riskyOnlineSubtasks.length} 个仍在运行或未合并
                  {offlineSubtasks.length > 0 ? `，${offlineSubtasks.length} 个节点离线将跳过` : ''}
                  ）。将一并停止并强制回收这些在线子任务的 Worktree 与分支。
                </div>
              </div>
            ) : willArchiveSubtasks && offlineSubtasks.length > 0 ? (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  关联 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask：将一并归档{' '}
                  {onlineSubtasks.length} 个在线子任务，其余 {offlineSubtasks.length} 个因节点离线无法自动清理。
                </div>
              </div>
            ) : (
              <div className="note warn">
                <Icon name="warn" />
                <div>
                  存在 <strong>{remainingSubtasks.length}</strong> 个未归档的跨项目 Subtask
                  {riskySubtasks.length > 0 ? `（其中 ${riskySubtasks.length} 个仍在运行或未合并）` : ''}
                  。本次仅归档父 Task，不会清理这些子任务的 Worktree 与分支。
                </div>
              </div>
            )}

            {onlineSubtasks.length > 0 ? (
              <label className="task-arch-confirm task-arch-cascade">
                <input
                  type="checkbox"
                  checked={archiveSubtasks}
                  disabled={submitting}
                  onChange={event => {
                    setArchiveSubtasks(event.target.checked)
                    setConfirmedSubtaskRisk(false)
                    setError(null)
                  }}
                />
                <span>
                  {offlineSubtasks.length > 0
                    ? `同时归档并回收 ${onlineSubtasks.length} 个在线关联 Subtask（跳过 ${offlineSubtasks.length} 个离线子任务）`
                    : `同时归档并回收以上 ${onlineSubtasks.length} 个关联 Subtask`}
                </span>
              </label>
            ) : null}

            <ul className="task-arch-sublist">
              {activeSubtasks.map(item => {
                const key = subtaskKey(item)
                const archivedLocally = archivedSubtaskKeys.has(key)
                const blockedLocally = subtaskBlockedKeys.has(key)
                const subErr = subtaskErrors[key]
                const badge = subtaskArchiveBadge(item, { archivedLocally, blockedLocally })
                return (
                  <li
                    key={key}
                    className={
                      archivedLocally ? 'done' : subErr !== undefined ? 'err' : undefined
                    }
                  >
                    <div className="task-arch-subrow">
                      <span className="task-arch-subinfo">
                        <strong>{item.targetProjectName}</strong>
                        <span>· {item.title}</span>
                        {item.branch !== undefined ? <code>{item.branch}</code> : null}
                      </span>
                      <span className={`task-arch-subbadge ${badge.tone}`}>{badge.label}</span>
                      {onOpenSubtask !== undefined && item.online && !archivedLocally ? (
                        <button
                          type="button"
                          className="linkbtn"
                          onClick={() => {
                            onCancel()
                            onOpenSubtask(item.targetProjectKey, item.targetChatId)
                          }}
                        >
                          查看
                        </button>
                      ) : null}
                    </div>
                    {subErr !== undefined ? <div className="task-arch-suberr">{subErr}</div> : null}
                  </li>
                )
              })}
            </ul>
            {riskySubtasks.length > 0 && !isBlocked ? (
              <label className="task-arch-confirm">
                <input
                  type="checkbox"
                  checked={confirmedSubtaskRisk}
                  disabled={submitting}
                  onChange={event => setConfirmedSubtaskRisk(event.target.checked)}
                />
                <span>
                  {willArchiveSubtasks && riskyOnlineSubtasks.length > 0
                    ? offlineSubtasks.length > 0
                      ? '我确认强制归档并清理以上运行中或未合并的在线子任务，并知晓离线子任务将跳过'
                      : '我确认放弃未合并改动，强制归档并清理以上运行中或未合并的子任务'
                    : '已知晓存在运行中或未合并的子任务，仍继续归档父 Task'}
                </span>
              </label>
            ) : null}
          </div>
        ) : null}

        {error !== null ? (
          <div className="note err" role="alert" style={{ marginTop: 10 }}>
            <Icon name="alert" />
            <span>{error}</span>
          </div>
        ) : null}
      </div>

      <div className="df">
        <button type="button" className="btn" disabled={submitting} onClick={onCancel}>
          取消
        </button>
        {isBlocked ? (
          <button
            type="button"
            className="btn danger"
            disabled={checking || submitting || !confirmedForce}
            onClick={() => void submitArchive(true)}
          >
            {submitting ? <span className="spin" aria-hidden="true" /> : null}
            {TASK_UI.archiveSubmitForce}
          </button>
        ) : (
          <button
            type="button"
            className="btn pri"
            disabled={
              checking ||
              submitting ||
              (riskySubtasks.length > 0 && !confirmedSubtaskRisk)
            }
            onClick={() => void submitArchive(false)}
          >
            {submitting ? <span className="spin" aria-hidden="true" /> : null}
            {!isWorktreeTask
              ? '归档会话'
              : cleaned
                ? TASK_UI.archiveSubmitCleaned
                : TASK_UI.archiveSubmitMerged}
          </button>
        )}
      </div>
    </Modal>
  )
}
