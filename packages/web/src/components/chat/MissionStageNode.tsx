import type { MissionStage, MissionStageStatus } from '@starhive/protocol'
import type { KeyboardEvent, ReactNode } from 'react'

import styles from './MissionBoard.module.css'
import {
  extractStageObjective,
  formatStageDuration,
  getStagePrTag,
} from './missionBoardHelpers'

export interface MissionStageNodeProps {
  stage: MissionStage
  selected: boolean
  taskArchived?: boolean
  onSelect: (stageId: string) => void
  onOpenStageTask?: (target: { chatId: string; projectPath: string; deviceId?: string }) => void
}

function stageStatusClass(status: MissionStageStatus): string {
  switch (status) {
    case 'merged':
      return styles.statusMerged ?? ''
    case 'completed':
      return styles.statusCompleted ?? ''
    case 'running':
      return styles.statusRunning ?? ''
    case 'pr_open':
      return styles.statusPrOpen ?? ''
    case 'paused':
      return styles.statusPaused ?? ''
    case 'failed':
      return styles.statusFailed ?? ''
    case 'skipped':
      return styles.statusSkipped ?? ''
    default:
      return styles.statusPending ?? ''
  }
}

function prTagClass(tone: 'merged' | 'open' | 'conflict' | 'neutral'): string {
  switch (tone) {
    case 'merged':
      return `${styles.prTag} ${styles.prTagMerged}`
    case 'open':
      return `${styles.prTag} ${styles.prTagOpen}`
    case 'conflict':
      return `${styles.prTag} ${styles.prTagConflict}`
    default:
      return styles.prTag ?? ''
  }
}

function StageStatusIcon({ status }: { status: MissionStageStatus }): ReactNode {
  switch (status) {
    case 'merged':
    case 'completed':
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="currentColor" opacity="0.14" />
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M5.2 8.2L7.1 10.1L10.9 6.1"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
        </svg>
      )
    case 'running':
    case 'pr_open':
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.2" stroke="currentColor" strokeWidth="1.4" opacity="0.22" />
          <path
            className={styles.spinRing}
            d="M8 1.8A6.2 6.2 0 0 1 14.2 8"
            stroke="currentColor"
            strokeWidth="1.7"
            strokeLinecap="round"
          />
          <circle cx="8" cy="8" r="2.2" fill="currentColor" />
        </svg>
      )
    case 'paused':
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="currentColor" opacity="0.14" />
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M6.4 5.6v4.8M9.6 5.6v4.8"
            stroke="currentColor"
            strokeWidth="1.6"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'failed':
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle cx="8" cy="8" r="6.5" fill="currentColor" opacity="0.14" />
          <circle cx="8" cy="8" r="6.5" stroke="currentColor" strokeWidth="1.4" />
          <path
            d="M5.8 5.8l4.4 4.4M10.2 5.8l-4.4 4.4"
            stroke="currentColor"
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </svg>
      )
    case 'skipped':
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r="6.2"
            stroke="currentColor"
            strokeWidth="1.3"
            strokeDasharray="2.5 2"
          />
          <path d="M5.5 8h5" stroke="currentColor" strokeWidth="1.4" strokeLinecap="round" />
        </svg>
      )
    default:
      return (
        <svg viewBox="0 0 16 16" fill="none" aria-hidden="true">
          <circle
            cx="8"
            cy="8"
            r="6"
            stroke="currentColor"
            strokeWidth="1.35"
            strokeDasharray="2.4 2.2"
          />
        </svg>
      )
  }
}

export function MissionStageNode({
  stage,
  selected,
  taskArchived = false,
  onSelect,
  onOpenStageTask,
}: MissionStageNodeProps): ReactNode {
  const obj = extractStageObjective(stage)
  const dur = formatStageDuration(stage.startedAt, stage.completedAt)
  const prTag = getStagePrTag(stage)
  const isVerify = stage.kind === 'verify'
  const verifyResult = stage.artifacts?.verifyResult
  const isBlocker =
    (stage.status === 'paused' || stage.status === 'failed') && Boolean(stage.errorReason)
  const descText = isBlocker ? stage.errorReason! : obj.text

  const handleKeyDown = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      onSelect(stage.id)
    }
  }

  return (
    <div
      role="button"
      tabIndex={0}
      className={`${styles.stageNode} ${stageStatusClass(stage.status)}${isVerify ? ` ${styles.stageNodeVerify}` : ''}${selected ? ` ${styles.stageNodeSelected}` : ''}`}
      data-stage-id={stage.id}
      data-stage-kind={stage.kind ?? 'execute'}
      data-testid={`mission-stage-${stage.id}`}
      aria-pressed={selected}
      onClick={() => onSelect(stage.id)}
      onKeyDown={handleKeyDown}
    >
      <span className={styles.nodeHead}>
        <span className={styles.nodeIcon}>
          <StageStatusIcon status={stage.status} />
        </span>
        <span className={styles.nodeTitle} title={stage.title}>
          {stage.title}
        </span>
      </span>

      <span
        className={`${styles.nodeDesc}${isBlocker ? ` ${styles.nodeDescBlocker}` : ''}`}
        title={descText}
        data-testid={`mission-stage-desc-${stage.id}`}
      >
        {descText}
      </span>

      <span className={styles.nodeMeta}>
        {isVerify ? (
          <>
            <span
              className={styles.verifyKindTag}
              data-testid={`mission-stage-verify-tag-${stage.id}`}
            >
              测试验收
            </span>
            {verifyResult !== undefined ? (
              <>
                <span
                  className={styles.verifyTierTag}
                  data-testid={`mission-stage-verify-tier-${stage.id}`}
                >
                  {verifyResult.tier}
                </span>
                <span
                  className={`${styles.verifyVerdictTag} ${
                    verifyResult.verdict === 'pass'
                      ? styles.verifyVerdictPass
                      : styles.verifyVerdictFail
                  }`}
                  data-testid={`mission-stage-verify-verdict-${stage.id}`}
                >
                  {verifyResult.verdict === 'pass' ? 'PASS' : 'FAIL'}
                </span>
              </>
            ) : (
              <span className={styles.statusTag}>{prTag.text}</span>
            )}
          </>
        ) : prTag.kind === 'pr' ? (
          <span className={prTagClass(prTag.tone)}>{prTag.text}</span>
        ) : (
          <span className={styles.statusTag}>{prTag.text}</span>
        )}
        {dur ? <span className={styles.durTag}>{dur}</span> : null}
        {stage.chatId && onOpenStageTask && !taskArchived ? (
          <button
            type="button"
            className={styles.nodeTaskBtn}
            data-testid={`mission-stage-open-task-${stage.id}`}
            onClick={e => {
              e.stopPropagation()
              onOpenStageTask({
                chatId: stage.chatId!,
                projectPath: stage.projectPath,
                ...(stage.deviceId !== undefined ? { deviceId: stage.deviceId } : {}),
              })
            }}
          >
            会话 ↗
          </button>
        ) : null}
      </span>
    </div>
  )
}
