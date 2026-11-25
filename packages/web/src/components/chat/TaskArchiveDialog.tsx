import type { ChatSummary } from '@starhive/protocol'
import { useEffect, useState, type ReactNode } from 'react'

import {
  ConnectionError,
  type GitMergeCheckResult,
  type TaskArchiveResult,
  type UiConnection,
} from '../../conn/UiConnection'
import { KIND_LABEL, TASK_CI_UI, TASK_UI, apiErrorText } from '../../copy'
import { Icon } from '../../icons'
import { Modal } from '../Modal'

export interface TaskArchiveDialogProps {
  connection: UiConnection | null
  deviceId: string
  chat: ChatSummary
  terminalCount: number
  sharedForkCount: number
  onCancel: () => void
  onArchived: (result: Extract<TaskArchiveResult, { archived: true }>) => void
}

type BlockedInfo = Extract<TaskArchiveResult, { archived: false }>['blocked']

export function TaskArchiveDialog({
  connection,
  deviceId,
  chat,
  terminalCount,
  sharedForkCount,
  onCancel,
  onArchived,
}: TaskArchiveDialogProps): ReactNode {
  const worktree = chat.worktree
  const cleaned = worktree?.cleanedAt !== undefined
  const remoteMerged =
    chat.remoteStatus?.mergedIntoBase === true || chat.remoteStatus?.pr?.state === 'merged'
  const label = chat.title ?? worktree?.branch ?? KIND_LABEL[chat.engine]

  const [checking, setChecking] = useState(!cleaned && worktree !== undefined)
  const [mergeCheck, setMergeCheck] = useState<GitMergeCheckResult | null>(null)
  const [blocked, setBlocked] = useState<BlockedInfo | null>(null)
  const [confirmedForce, setConfirmedForce] = useState(false)
  const [submitting, setSubmitting] = useState(false)
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    if (cleaned || worktree === undefined || connection === null) {
      setChecking(false)
      return
    }
    if (remoteMerged) {
      setChecking(false)
      setBlocked(null)
      return
    }
    let cancelled = false
    setChecking(true)
    void connection
      .gitMergeCheck(deviceId, worktree.path, worktree.branch, worktree.baseBranch)
      .then(result => {
        if (cancelled) return
        setMergeCheck(result)
        if (!result.isAncestor || result.dirtyFiles > 0) {
          setBlocked({
            reason: 'not_merged',
            branch: worktree.branch,
            baseBranch: worktree.baseBranch,
            dirtyFiles: result.dirtyFiles,
            unpushedCommits: result.unpushedCommits,
            ...(chat.remoteStatus?.pr !== undefined
              ? { prState: chat.remoteStatus.pr.state, prUrl: chat.remoteStatus.pr.url }
              : {}),
            ...(chat.remoteStatus !== undefined ? { ciState: chat.remoteStatus.ci.state } : {}),
          })
        }
      })
      .catch(() => {
        if (!cancelled) setMergeCheck(null)
      })
      .finally(() => {
        if (!cancelled) setChecking(false)
      })
    return () => {
      cancelled = true
    }
  }, [chat.remoteStatus, cleaned, connection, deviceId, remoteMerged, worktree])

  const submitArchive = async (force: boolean): Promise<void> => {
    if (connection === null || submitting) return
    setSubmitting(true)
    setError(null)
    try {
      const result = await connection.archiveTask(deviceId, chat.chatId, force)
      if (!result.archived) {
        setBlocked(result.blocked)
        return
      }
      onArchived(result)
    } catch (err) {
      setError(
        err instanceof ConnectionError ? apiErrorText(0, err.code) : '归档 Task 失败，请稍后再试',
      )
    } finally {
      setSubmitting(false)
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
            disabled={checking || submitting}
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
