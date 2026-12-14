import type { TaskRemoteStatus } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { GitMergeCheckResult } from '../../conn/types'
import { TASK_CI_UI } from '../../copy'
import { Icon } from '../../icons'

export interface TaskDiffStatSummary {
  files: number
  additions?: number
  deletions?: number
}

export interface TaskReviewSummaryCardProps {
  baseBranch: string
  mergeCheck: GitMergeCheckResult | null
  diffStat?: TaskDiffStatSummary | null
  pr?: TaskRemoteStatus['pr']
  ci?: TaskRemoteStatus['ci']
  merged: boolean
  canLocalMerge: boolean
  hasPendingChanges: boolean
  disabled: boolean
  onReviewChanges?: () => void
  onOpenLocalMerge: () => void
  onDeliverNow?: () => void
  onArchive: () => void
  onDismiss: () => void
}

/** Task 本轮完成后的轻量「交付审阅摘要卡」：聚焦 Diff 审阅、合并/提 PR 与归档动作。 */
export function TaskReviewSummaryCard({
  baseBranch,
  mergeCheck,
  diffStat,
  pr,
  ci,
  merged,
  canLocalMerge,
  hasPendingChanges,
  disabled,
  onReviewChanges,
  onOpenLocalMerge,
  onDeliverNow,
  onArchive,
  onDismiss,
}: TaskReviewSummaryCardProps): ReactNode {
  const parts: string[] = []
  const diffParts: string[] = []
  if (diffStat != null && diffStat.files > 0) {
    diffParts.push(`${diffStat.files} 个文件`)
    if (diffStat.additions !== undefined || diffStat.deletions !== undefined) {
      diffParts.push(`+${diffStat.additions ?? 0} / -${diffStat.deletions ?? 0}`)
    }
  } else if (mergeCheck !== null) {
    if (mergeCheck.dirtyFiles > 0) diffParts.push(`${mergeCheck.dirtyFiles} 个未提交改动`)
    if (mergeCheck.unpushedCommits > 0) diffParts.push(`${mergeCheck.unpushedCommits} 个待推送提交`)
  }
  if (merged) {
    parts.push('已合并到目标分支，可回收工作树')
  } else if (pr !== undefined) {
    parts.push(`PR #${pr.number}${pr.draft ? '（草稿）' : ''}`)
    if (ci !== undefined && ci.state !== 'none') {
      parts.push(
        ci.state === 'passed'
          ? 'CI 通过'
          : ci.state === 'failed'
            ? 'CI 失败'
            : ci.state === 'running'
              ? 'CI 运行中'
              : 'CI 等待中',
      )
    }
  } else if (mergeCheck !== null) {
    if (diffParts.length === 0 && mergeCheck.hasCommits === true) parts.push('已有分支提交待审阅')
  }

  return (
    <div
      className={`task-review-card${merged ? ' merged' : ''}`}
      role="region"
      aria-label="交付审阅摘要"
      data-testid="task-review-summary-card"
    >
      <div className="task-review-summary">
        <Icon name={merged ? 'check' : 'diff'} />
        <span className="task-review-text">
          <strong>{merged ? '交付完成' : '待审阅交付'}</strong>
          {parts.length > 0 ? <span className="muted"> · {parts.join(' · ')}</span> : null}
          {!merged && diffParts.length > 0 ? (
            <span className="muted" data-testid="task-review-diff-summary">
              {' · '}
              {diffParts.join(' ')}
            </span>
          ) : null}
        </span>
      </div>
      <div className="task-review-acts">
        {!merged && onReviewChanges !== undefined ? (
          <button
            type="button"
            className="btn sm"
            disabled={disabled}
            data-testid="task-review-open-diff"
            onClick={onReviewChanges}
          >
            审阅变更
          </button>
        ) : null}
        {merged ? (
          <button
            type="button"
            className="btn sm ok"
            disabled={disabled}
            onClick={onArchive}
          >
            回收归档
          </button>
        ) : hasPendingChanges && onDeliverNow !== undefined ? (
          <button
            type="button"
            className="btn sm pri"
            disabled={disabled}
            onClick={onDeliverNow}
          >
            {TASK_CI_UI.deliverNowBtn}
          </button>
        ) : canLocalMerge ? (
          <button
            type="button"
            className="btn sm pri"
            disabled={disabled}
            onClick={onOpenLocalMerge}
          >
            合并到 {baseBranch}
          </button>
        ) : pr !== undefined ? (
          <a
            className="btn sm"
            href={pr.url}
            target="_blank"
            rel="noreferrer"
          >
            查看 PR ↗
          </a>
        ) : null}
        <button
          type="button"
          className="ib"
          aria-label="收起审阅摘要"
          title="收起审阅摘要"
          onClick={onDismiss}
        >
          <Icon name="x" />
        </button>
      </div>
    </div>
  )
}
