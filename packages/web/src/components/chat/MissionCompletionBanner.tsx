import type { MissionStage } from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './MissionBoard.module.css'
import { collectMissionDeliverySummary } from './missionBoardHelpers'

export interface MissionCompletionBannerProps {
  stages: readonly MissionStage[]
  disabled?: boolean
  archiving?: boolean
  onAcceptArchive?: () => void
}

/** 已完成 Mission 的交付 PR 清单横幅与一键「验收并归档」入口（纯基于 `phase === 'completed'` 派生）。 */
export function MissionCompletionBanner({
  stages,
  disabled = false,
  archiving = false,
  onAcceptArchive,
}: MissionCompletionBannerProps): ReactNode {
  const summary = collectMissionDeliverySummary(stages)
  const subtitle =
    summary.skippedCount > 0
      ? `含 ${summary.skippedCount} 个已跳过阶段，请人工验收后归档`
      : stages.length > 0
        ? `全部 ${stages.length} 个阶段已交付，可一键验收并归档`
        : 'Mission 已完成，可一键验收并归档'

  return (
    <div
      className={styles.completionBanner}
      role="status"
      data-testid="mission-completion-banner"
    >
      <div className={styles.completionMain}>
        <div className={styles.completionTitleRow}>
          <span className={styles.completionTitle}>已完成 · 待验收</span>
          <span className={styles.completionSubtitle}>{subtitle}</span>
        </div>
        {summary.prs.length > 0 ? (
          <div className={styles.completionPrList} data-testid="mission-delivered-prs">
            <span className={styles.completionPrLabel}>交付 PR：</span>
            {summary.prs.map(pr =>
              pr.prUrl !== undefined ? (
                <a
                  key={`${pr.stageId}-${pr.prNumber}`}
                  href={pr.prUrl}
                  target="_blank"
                  rel="noreferrer"
                  className={styles.completionPrChip}
                  title={`${pr.stageTitle} · PR #${pr.prNumber}`}
                >
                  #{pr.prNumber}
                  {pr.merged ? ' 已合并' : pr.prState ? ` ${pr.prState}` : ''} ↗
                </a>
              ) : (
                <span
                  key={`${pr.stageId}-${pr.prNumber}`}
                  className={styles.completionPrChip}
                  title={`${pr.stageTitle} · PR #${pr.prNumber}`}
                >
                  #{pr.prNumber}
                  {pr.merged ? ' 已合并' : pr.prState ? ` ${pr.prState}` : ''}
                </span>
              ),
            )}
          </div>
        ) : null}
      </div>
      {onAcceptArchive !== undefined ? (
        <button
          type="button"
          className={`${styles.btn} ${styles.btnOk}`}
          data-testid="mission-btn-accept-archive"
          disabled={disabled || archiving}
          onClick={onAcceptArchive}
        >
          {archiving ? '归档中…' : '验收并归档'}
        </button>
      ) : null}
    </div>
  )
}
