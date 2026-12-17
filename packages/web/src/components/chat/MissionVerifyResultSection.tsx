import type { MissionVerifyCheck, MissionVerifyFinding, MissionVerifyResult } from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './MissionBoard.module.css'

const SEVERITY_ORDER: Record<MissionVerifyFinding['severity'], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
}

function checkStatusClass(status: MissionVerifyCheck['status']): string {
  if (status === 'pass') return `${styles.verifyCheckBadge} ${styles.verifyCheckPass}`
  if (status === 'fail') return `${styles.verifyCheckBadge} ${styles.verifyCheckFail}`
  return `${styles.verifyCheckBadge} ${styles.verifyCheckSkip}`
}

function checkStatusLabel(status: MissionVerifyCheck['status']): string {
  if (status === 'pass') return 'PASS'
  if (status === 'fail') return 'FAIL'
  return 'SKIP'
}

function findingCardClass(severity: MissionVerifyFinding['severity']): string {
  if (severity === 'P0') return `${styles.verifyFindingCard} ${styles.verifyFindingP0}`
  if (severity === 'P1') return `${styles.verifyFindingCard} ${styles.verifyFindingP1}`
  return `${styles.verifyFindingCard} ${styles.verifyFindingP2}`
}

function findingSeverityClass(severity: MissionVerifyFinding['severity']): string {
  if (severity === 'P0') return `${styles.verifySeverityTag} ${styles.verifySeverityP0}`
  if (severity === 'P1') return `${styles.verifySeverityTag} ${styles.verifySeverityP1}`
  return `${styles.verifySeverityTag} ${styles.verifySeverityP2}`
}

export interface MissionVerifyResultSectionProps {
  result: MissionVerifyResult
}

/** 阶段抽屉中的结构化验收结论区块：验收摘要、检查项证据列表与 P0/P1/P2 分级缺陷清单。 */
export function MissionVerifyResultSection({ result }: MissionVerifyResultSectionProps): ReactNode {
  const isPass = result.verdict === 'pass'
  const sortedFindings = [...result.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  )
  const p0Count = sortedFindings.filter(f => f.severity === 'P0').length
  const p1Count = sortedFindings.filter(f => f.severity === 'P1').length
  const p2Count = sortedFindings.filter(f => f.severity === 'P2').length

  return (
    <div className={styles.dSection} data-testid="mission-drawer-verify-result">
      <div className={styles.dSectionHead}>
        <span className={styles.dLabel}>验收裁决详情</span>
        <div className={styles.verifyTagGroup}>
          <span className={styles.verifyTierTag} data-testid="mission-drawer-verify-tier">
            {result.tier}
          </span>
          <span
            className={`${styles.verifyVerdictTag} ${isPass ? styles.verifyVerdictPass : styles.verifyVerdictFail}`}
            data-testid="mission-drawer-verify-verdict"
          >
            {isPass ? 'PASS' : 'FAIL'}
          </span>
        </div>
      </div>

      <div
        className={`${styles.dBox} ${isPass ? styles.dBoxOk : styles.dBoxErr}`}
        data-testid="mission-drawer-verify-summary"
      >
        {result.summary}
        {result.reportPath ? (
          <div className={styles.verifyReportPath} title={result.reportPath}>
            报告路径：{result.reportPath}
          </div>
        ) : null}
      </div>

      {result.checks.length > 0 ? (
        <div className={styles.verifySubBlock}>
          <div className={styles.dSectionHead}>
            <span className={styles.dLabel}>检查项</span>
            <span className={styles.dHint}>{result.checks.length} 项</span>
          </div>
          <ul className={styles.verifyCheckList} data-testid="mission-drawer-verify-checks">
            {result.checks.map((check, idx) => (
              <li key={`${check.name}-${idx}`} className={styles.verifyCheckItem}>
                <div className={styles.verifyCheckHead}>
                  <span className={styles.verifyCheckName}>{check.name}</span>
                  <span className={checkStatusClass(check.status)}>
                    {checkStatusLabel(check.status)}
                  </span>
                </div>
                {check.command ? (
                  <code className={styles.verifyCheckCmd}>{check.command}</code>
                ) : null}
                {check.evidence ? (
                  <div className={styles.verifyCheckEvidence}>{check.evidence}</div>
                ) : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <div className={styles.verifySubBlock}>
        <div className={styles.dSectionHead}>
          <span className={styles.dLabel}>缺陷与建议清单</span>
          <span className={styles.dHint}>
            {sortedFindings.length === 0
              ? '0 项'
              : `P0=${p0Count} · P1=${p1Count} · P2=${p2Count}`}
          </span>
        </div>
        {sortedFindings.length === 0 ? (
          <div className={styles.dHint} data-testid="mission-drawer-verify-findings-empty">
            未发现缺陷
          </div>
        ) : (
          <ul className={styles.verifyFindingList} data-testid="mission-drawer-verify-findings">
            {sortedFindings.map((finding, idx) => (
              <li
                key={`${finding.severity}-${finding.title}-${idx}`}
                className={findingCardClass(finding.severity)}
                data-severity={finding.severity}
              >
                <div className={styles.verifyFindingHead}>
                  <span className={findingSeverityClass(finding.severity)}>
                    {finding.severity}
                  </span>
                  <span className={styles.verifyFindingTitle}>{finding.title}</span>
                </div>
                {finding.file ? (
                  <code className={styles.verifyFindingFile}>{finding.file}</code>
                ) : null}
                <div className={styles.verifyFindingDetail}>{finding.detail}</div>
              </li>
            ))}
          </ul>
        )}
      </div>
    </div>
  )
}
