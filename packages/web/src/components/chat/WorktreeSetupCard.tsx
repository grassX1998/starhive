import type { TaskSetupStage, TaskSetupStageId } from '@starhive/protocol'
import type { ReactNode } from 'react'

import type { TaskSetupProgress } from '../../conn/UiConnection'
import { TASK_UI } from '../../copy'
import { Icon } from '../../icons'

export interface WorktreeSetupCardProps {
  progress: TaskSetupProgress | null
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
  branchHint,
  cancelling,
  onCancel,
  onRetry,
  onFallbackSession,
}: WorktreeSetupCardProps): ReactNode {
  const phase = progress?.phase ?? 'running'
  const stages: readonly TaskSetupStage[] = progress?.stages ?? DEFAULT_STAGES
  const branch = progress?.branch ?? branchHint

  const title =
    phase === 'cancelled'
      ? TASK_UI.setupCancelledTitle
      : phase === 'failed'
        ? TASK_UI.setupFailedTitle
        : TASK_UI.setupTitle

  return (
    <div className={`wt-setup-card ${phase}`} role="status" aria-live="polite">
      <div className="wt-setup-head">
        <Icon name="worktree" />
        <b className="grow">{title}</b>
        {branch !== undefined && branch !== '' ? <code className="wt-branch">{branch}</code> : null}
      </div>

      <ol className="wt-stages">
        {stages.map(stage => {
          const label = TASK_UI.setupStageLabels[stage.id as TaskSetupStageId] ?? stage.id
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
