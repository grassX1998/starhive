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

export interface TaskArchiveDialogProps {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  terminalCount: number
  sharedForkCount: number
  /** 若待归档任务为父 Task，透传关联跨项目 Subtask 聚合结果用于风险提醒。 */
  subtaskRollup?: ParentSubtaskRollup | null
  onOpenSubtask?: (projectKey: string, chatId: string) => void
  onCancel: () => void
  onArchived: (result: Extract<TaskArchiveResult, { archived: true }>) => void
}

function subtaskArchiveBadge(item: ResolvedSubtask): { label: string; tone: 'warn' | 'run' | 'ok' } {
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
  onCancel,
  onArchived,
}: TaskArchiveDialogProps): ReactNode {
  const worktree = chat.worktree
  const worktreePath = worktree?.path
  const worktreeBranch = worktree?.branch
  const worktreeBaseBranch = worktree?.baseBranch
  const cleaned = worktree?.cleanedAt !== undefined
  const remoteMerged =
    chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'
  const label = chat.title ?? worktreeBranch ?? KIND_LABEL[chat.engine]
  const activeSubtasks = (subtaskRollup?.items ?? []).filter(item => !item.archived)
  const riskySubtasks = activeSubtasks.filter(
    item =>
      !item.merged ||
      item.status === 'running' ||
      item.status === 'waiting' ||
      item.status === 'ci_failed',
  )

  const [checking, setChecking] = useState(!cleaned && worktree !== undefined)
  const [checkError, setCheckError] = useState<string | null>(null)
  const [checkNonce, setCheckNonce] = useState(0)
  const [mergeCheck, setMergeCheck] = useState<GitMergeCheckResult | null>(null)
  const [blocked, setBlocked] = useState<BlockedInfo | null>(null)
  const [confirmedForce, setConfirmedForce] = useState(false)
  const [confirmedSubtaskRisk, setConfirmedSubtaskRisk] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const mountedRef = useRef(true)
  const remoteStatusRef = useRef(chat.remoteStatus)
  remoteStatusRef.current = chat.remoteStatus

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
    setConfirmedSubtaskRisk(false)
    setError(null)
  }, [worktreePath, worktreeBranch, worktreeBaseBranch])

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
      const result = await withTimeout(
        connection.archiveTask(deviceId, chat.chatId, force),
        ARCHIVE_SUBMIT_TIMEOUT_MS,
        '归档请求超时',
      )
      if (!mountedRef.current) return
      if (!result.archived) {
        setBlocked(result.blocked)
        return
      }
      onArchived(result)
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
  const title = cleaned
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
        {checking ? (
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
              <span>{TASK_UI.archiveConfirmRiskLabel}</span>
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
            <div className="note warn">
              <Icon name="warn" />
              <div>
                存在 <strong>{activeSubtasks.length}</strong> 个未归档的跨项目 Subtask
                {riskySubtasks.length > 0 ? `（其中 ${riskySubtasks.length} 个仍在运行或未合并）` : ''}
                。归档父 Task 不会自动清理这些子任务的 Worktree 与分支。
              </div>
            </div>
            <ul className="task-arch-sublist">
              {activeSubtasks.map(item => {
                const badge = subtaskArchiveBadge(item)
                return (
                  <li key={`${item.targetNodeId}:${item.targetChatId}`}>
                    <span className="task-arch-subinfo">
                      <strong>{item.targetProjectName}</strong>
                      <span>· {item.title}</span>
                      {item.branch !== undefined ? <code>{item.branch}</code> : null}
                    </span>
                    <span className={`task-arch-subbadge ${badge.tone}`}>{badge.label}</span>
                    {onOpenSubtask !== undefined && item.online ? (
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
                <span>已知晓存在运行中或未合并的子任务，仍继续归档父 Task</span>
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
            {cleaned ? TASK_UI.archiveSubmitCleaned : TASK_UI.archiveSubmitMerged}
          </button>
        )}
      </div>
    </Modal>
  )
}
