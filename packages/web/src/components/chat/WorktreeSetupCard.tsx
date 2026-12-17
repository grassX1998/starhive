import type { TaskSetupStage, TaskSetupStageId, TaskWorkspaceMode } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { TaskSetupProgress } from '../../conn/types'
import { TASK_UI } from '../../copy'
import { Icon } from '../../icons'

export interface WorktreeSetupCardProps {
  progress: TaskSetupProgress | null
  workspaceMode?: TaskWorkspaceMode
  branchHint?: string
  cancelling: boolean
  onCancel: () => void
  onRetry: () => void
  onFallbackSession: () => void
}

const DEFAULT_STAGES: TaskSetupStage[] = [
  { id: 'fetch', status: 'pending' },
  { id: 'checkout', status: 'pending' },
  { id: 'files', status: 'pending' },
  { id: 'setup-script', status: 'pending' },
  { id: 'agent', status: 'pending' },
]

function stageIcon(status: TaskSetupStage['status']): ReactNode {
  switch (status) {
    case 'running':
      return <span className="spin wt-stage-spin" aria-hidden="true" />
    case 'done':
      return <Icon name="check" className="wt-stage-ic ok" />
    case 'warning':
      return <Icon name="warn" className="wt-stage-ic warn" />
    case 'failed':
      return <Icon name="alert" className="wt-stage-ic err" />
    case 'skipped':
    case 'pending':
      return <span className="wt-stage-dot" aria-hidden="true" />
  }
}

export function WorktreeSetupCard({
  progress,
  workspaceMode = 'worktree',
  branchHint,
  cancelling,
  onCancel,
  onRetry,
  onFallbackSession,
}: WorktreeSetupCardProps): ReactNode {
  const phase = progress?.phase ?? 'running'
  const stages: readonly TaskSetupStage[] = progress?.stages ?? DEFAULT_STAGES
  const branch = workspaceMode === 'worktree' ? (progress?.branch ?? branchHint) : undefined
  const stageLabels =
    workspaceMode === 'copy'
      ? TASK_UI.setupStageLabelsCopy
      : workspaceMode === 'inplace'
        ? TASK_UI.setupStageLabelsInplace
        : TASK_UI.setupStageLabels
  const headIcon = workspaceMode === 'copy' ? 'layers' : workspaceMode === 'inplace' ? 'folder' : 'worktree'

  const title =
    phase === 'cancelled'
      ? TASK_UI.setupCancelledTitle
      : phase === 'failed'
        ? workspaceMode === 'copy'
          ? TASK_UI.setupFailedTitleCopy
          : workspaceMode === 'inplace'
            ? TASK_UI.setupFailedTitleInplace
            : TASK_UI.setupFailedTitle
        : workspaceMode === 'copy'
          ? TASK_UI.setupTitleCopy
          : workspaceMode === 'inplace'
            ? TASK_UI.setupTitleInplace
            : TASK_UI.setupTitle

  return (
    <div
      className={`wt-setup-card ${phase}`}
      role="status"
      aria-live="polite"
      data-testid="worktree-setup-card"
      data-workspace-mode={workspaceMode}
    >
      <div className="wt-setup-head">
        <Icon name={headIcon} />
        <b className="grow">{title}</b>
        {branch !== undefined && branch !== '' ? <code className="wt-branch">{branch}</code> : null}
      </div>

      <ol className="wt-stages">
        {stages.map(stage => {
          const label = stageLabels[stage.id as TaskSetupStageId] ?? stage.id
          return (
            <li key={stage.id} className={`wt-stage ${stage.status}`}>
              <span className="wt-stage-mark">{stageIcon(stage.status)}</span>
              <div className="wt-stage-body">
                <div className="wt-stage-line">
                  <span className="wt-stage-label">{label}</span>
                  {stage.detail !== undefined && stage.detail !== '' ? (
                    <span className="wt-stage-detail" title={stage.detail}>
                      {stage.detail}
                    </span>
                  ) : stage.status === 'skipped' ? (
                    <span className="wt-stage-detail">已跳过</span>
                  ) : null}
                </div>
                {stage.tail !== undefined && stage.tail.length > 0 ? (
                  <pre className="wt-stage-tail">{stage.tail.join('\n')}</pre>
                ) : null}
              </div>
            </li>
          )
        })}
      </ol>

      {progress?.error !== undefined && progress.error !== '' ? (
        <div className="wt-setup-err" role="alert">
          <Icon name="alert" />
          <span>{progress.error}</span>
        </div>
      ) : null}

      <div className="wt-setup-foot">
        {phase === 'running' ? (
          <button
            type="button"
            className="btn sm"
            disabled={cancelling}
            onClick={onCancel}
          >
            {cancelling ? TASK_UI.setupCancellingBtn : TASK_UI.setupCancelBtn}
          </button>
        ) : phase === 'failed' || phase === 'cancelled' ? (
          <>
            <button type="button" className="btn sm pri" onClick={onRetry}>
              {TASK_UI.setupRetryBtn}
            </button>
            <button type="button" className="btn sm" onClick={onFallbackSession}>
              {TASK_UI.setupFallbackSessionBtn}
            </button>
          </>
        ) : null}
      </div>
    </div>
  )
}
