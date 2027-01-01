import type {
  MissionAcceptanceCriterion,
  MissionStage,
  MissionVerificationPolicy,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './MissionBoard.module.css'
import {
  collectMissionDeliverySummary,
  collectMissionVerifySummary,
} from './missionBoardHelpers'

export interface MissionCompletionBannerProps {
  stages: readonly MissionStage[]
  verificationPolicy?: MissionVerificationPolicy
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
  disabled?: boolean
  archiving?: boolean
  onAcceptArchive?: () => void
}

/** 已完成 Mission 的交付 PR 清单横幅与一键「验收并归档」入口（纯基于 `phase === 'completed'` 派生）。 */
export function MissionCompletionBanner({
  stages,
  verificationPolicy,
  acceptanceCriteria,
  disabled = false,
  archiving = false,
  onAcceptArchive,
}: MissionCompletionBannerProps): ReactNode {
  const summary = collectMissionDeliverySummary(stages)
  const verifySummary = collectMissionVerifySummary(stages, verificationPolicy, acceptanceCriteria)
  const isVerifiedPass = verifySummary.status === 'verified_pass' && summary.skippedCount === 0
  const isSkippedVerify = verifySummary.status === 'skipped'
  const rtm = verifySummary.rtm
  const rtmBadgeText =
    rtm !== undefined && rtm.total > 0
      ? rtm.waived > 0
        ? `RTM ${rtm.met}/${rtm.total} · ${rtm.waived} 豁免`
        : `RTM ${rtm.met}/${rtm.total}`
      : null

  const title = isVerifiedPass
    ? '已完成 · 验收通过'
    : isSkippedVerify
      ? '已完成 · 豁免验收'
      : '已完成 · 待验收'

  const nonBlockingParts = [
    ...(verifySummary.p2Count > 0 ? [`P2=${verifySummary.p2Count}`] : []),
    ...(verifySummary.p3Count > 0 ? [`P3=${verifySummary.p3Count}`] : []),
    ...(verifySummary.infoCount > 0 ? [`info=${verifySummary.infoCount}`] : []),
  ]
  const nonBlockingNote =
    verifySummary.nonBlockingCount === 0
      ? ''
      : verifySummary.p3Count === 0 && verifySummary.infoCount === 0
        ? `（含 ${verifySummary.p2Count} 条 P2 非阻断建议）`
        : `（含 ${verifySummary.nonBlockingCount} 条非阻断建议：${nonBlockingParts.join(' · ')}）`

  const subtitle = isVerifiedPass
    ? `${verifySummary.summary ?? '自动测试验收已通过'}${nonBlockingNote}`
    : isSkippedVerify
      ? `豁免原因：${verifySummary.skipReason ?? '已声明跳过自动验收'}，请人工验收后归档`
      : summary.skippedCount > 0
        ? `含 ${summary.skippedCount} 个已跳过阶段，请人工验收后归档`
        : stages.length > 0
          ? `全部 ${stages.length} 个阶段已交付，可一键验收并归档`
          : 'Mission 已完成，可一键验收并归档'

  return (
    <div
      className={`${styles.completionBanner}${isSkippedVerify ? ` ${styles.completionBannerWarn}` : ''}`}
      role="status"
      data-testid="mission-completion-banner"
    >
      <div className={styles.completionMain}>
        <div className={styles.completionTitleRow}>
          <span className={styles.completionTitle}>{title}</span>
          {isVerifiedPass && verifySummary.tier !== undefined ? (
            <span
              className={`${styles.verifyVerdictTag} ${styles.verifyVerdictPass}`}
              data-testid="mission-completion-verify-badge"
            >
              {verifySummary.tier} PASS
            </span>
          ) : isSkippedVerify ? (
            <span
              className={`${styles.badge} ${styles.badgeWarn}`}
              data-testid="mission-completion-verify-badge"
            >
              豁免验收
            </span>
          ) : null}
          {isVerifiedPass && rtmBadgeText !== null ? (
            <span
              className={styles.verifyRtmBadge}
              data-testid="mission-completion-rtm-badge"
            >
              {rtmBadgeText}
            </span>
          ) : null}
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
