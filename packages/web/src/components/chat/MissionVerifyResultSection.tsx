import type {
  MissionAcceptanceCriterion,
  MissionVerifyCheck,
  MissionVerifyCriterionResult,
  MissionVerifyFinding,
  MissionVerifyResult,
} from '@starhive/protocol'
import type { ReactNode } from 'react'

import styles from './MissionBoard.module.css'

const SEVERITY_ORDER: Record<MissionVerifyFinding['severity'], number> = {
  P0: 0,
  P1: 1,
  P2: 2,
  P3: 3,
  info: 4,
}

type RtmDisplayStatus = MissionVerifyCriterionResult['status'] | 'missing'

interface RtmDisplayRow {
  id: string
  status: RtmDisplayStatus
  criterion?: MissionAcceptanceCriterion
  result?: MissionVerifyCriterionResult
}

function buildRtmDisplayRows(
  acceptanceCriteria: readonly MissionAcceptanceCriterion[] | undefined,
  criteriaResults: readonly MissionVerifyCriterionResult[] | undefined,
): RtmDisplayRow[] {
  const resultById = new Map<string, MissionVerifyCriterionResult>()
  for (const r of criteriaResults ?? []) {
    if (!resultById.has(r.id)) resultById.set(r.id, r)
  }

  const rows: RtmDisplayRow[] = []
  const seen = new Set<string>()
  for (const ac of acceptanceCriteria ?? []) {
    seen.add(ac.id)
    const matched = resultById.get(ac.id)
    rows.push({
      id: ac.id,
      status: matched?.status ?? 'missing',
      criterion: ac,
      ...(matched !== undefined ? { result: matched } : {}),
    })
  }
  for (const r of criteriaResults ?? []) {
    if (seen.has(r.id)) continue
    seen.add(r.id)
    rows.push({
      id: r.id,
      status: r.status,
      result: r,
    })
  }
  return rows
}

function rtmStatusClass(status: RtmDisplayStatus): string {
  if (status === 'met') return `${styles.verifyRtmStatus} ${styles.verifyRtmStatusMet}`
  if (status === 'unmet') return `${styles.verifyRtmStatus} ${styles.verifyRtmStatusUnmet}`
  if (status === 'waived') return `${styles.verifyRtmStatus} ${styles.verifyRtmStatusWaived}`
  return `${styles.verifyRtmStatus} ${styles.verifyRtmStatusMissing}`
}

function rtmStatusLabel(status: RtmDisplayStatus): string {
  if (status === 'met') return 'MET'
  if (status === 'unmet') return 'UNMET'
  if (status === 'waived') return 'WAIVED'
  return 'MISSING'
}

function rtmRowClass(status: RtmDisplayStatus, mandatoryWaiveViolation: boolean): string {
  if (status === 'unmet' || status === 'missing' || mandatoryWaiveViolation) {
    return `${styles.verifyRtmRow} ${styles.verifyRtmRowFail}`
  }
  if (status === 'waived') {
    return `${styles.verifyRtmRow} ${styles.verifyRtmRowWaived}`
  }
  return styles.verifyRtmRow ?? ''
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
  if (severity === 'P2') return `${styles.verifyFindingCard} ${styles.verifyFindingP2}`
  if (severity === 'P3') return `${styles.verifyFindingCard} ${styles.verifyFindingP3}`
  return `${styles.verifyFindingCard} ${styles.verifyFindingInfo}`
}

function findingSeverityClass(severity: MissionVerifyFinding['severity']): string {
  if (severity === 'P0') return `${styles.verifySeverityTag} ${styles.verifySeverityP0}`
  if (severity === 'P1') return `${styles.verifySeverityTag} ${styles.verifySeverityP1}`
  if (severity === 'P2') return `${styles.verifySeverityTag} ${styles.verifySeverityP2}`
  if (severity === 'P3') return `${styles.verifySeverityTag} ${styles.verifySeverityP3}`
  return `${styles.verifySeverityTag} ${styles.verifySeverityInfo}`
}

export interface MissionVerifyResultSectionProps {
  result: MissionVerifyResult
  acceptanceCriteria?: readonly MissionAcceptanceCriterion[]
  onSelectStage?: (stageId: string, scrollIntoView: boolean) => void
}

/** 阶段抽屉中的结构化验收结论区块：验收摘要、需求验收矩阵（RTM）、检查项证据列表与 P0/P1/P2/P3/info 分级缺陷清单。 */
export function MissionVerifyResultSection({
  result,
  acceptanceCriteria,
  onSelectStage,
}: MissionVerifyResultSectionProps): ReactNode {
  const isPass = result.verdict === 'pass'
  const sortedFindings = [...result.findings].sort(
    (a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity],
  )
  const p0Count = sortedFindings.filter(f => f.severity === 'P0').length
  const p1Count = sortedFindings.filter(f => f.severity === 'P1').length
  const p2Count = sortedFindings.filter(f => f.severity === 'P2').length
  const p3Count = sortedFindings.filter(f => f.severity === 'P3').length
  const infoCount = sortedFindings.filter(f => f.severity === 'info').length
  const findingCountParts = [`P0=${p0Count}`, `P1=${p1Count}`, `P2=${p2Count}`]
  if (p3Count > 0) findingCountParts.push(`P3=${p3Count}`)
  if (infoCount > 0) findingCountParts.push(`info=${infoCount}`)

  const rtmRows = buildRtmDisplayRows(acceptanceCriteria, result.criteriaResults)
  const rtmMetCount = rtmRows.filter(r => r.status === 'met').length
  const rtmUnmetCount = rtmRows.filter(r => r.status === 'unmet').length
  const rtmWaivedCount = rtmRows.filter(r => r.status === 'waived').length
  const rtmMissingCount = rtmRows.filter(r => r.status === 'missing').length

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

      {rtmRows.length > 0 ? (
        <div className={styles.verifySubBlock} data-testid="mission-drawer-verify-rtm">
          <div className={styles.dSectionHead}>
            <span className={styles.dLabel}>需求验收矩阵（RTM）</span>
            <span className={styles.dHint} data-testid="mission-drawer-verify-rtm-summary">
              {`通过 ${rtmMetCount} · 未满足 ${rtmUnmetCount} · 豁免 ${rtmWaivedCount}${
                rtmMissingCount > 0 ? ` · 缺失 ${rtmMissingCount}` : ''
              }`}
            </span>
          </div>
          <ul className={styles.verifyRtmList}>
            {rtmRows.map(row => {
              const criterion = row.criterion
              const isMandatory = criterion !== undefined && criterion.mandatory !== false
              const mandatoryWaiveViolation = isMandatory && row.status === 'waived'
              return (
                <li
                  key={row.id}
                  className={rtmRowClass(row.status, mandatoryWaiveViolation)}
                  data-testid={`mission-drawer-verify-rtm-item-${row.id}`}
                >
                  <div className={styles.verifyRtmHead}>
                    <div className={styles.verifyRtmMeta}>
                      <code className={styles.verifyRtmId}>{row.id}</code>
                      <span
                        className={rtmStatusClass(row.status)}
                        data-testid={`mission-drawer-verify-rtm-status-${row.id}`}
                      >
                        {rtmStatusLabel(row.status)}
                      </span>
                      {criterion !== undefined ? (
                        <span className={styles.verifyRtmKind}>{criterion.verifyKind}</span>
                      ) : null}
                      {isMandatory ? (
                        <span className={styles.verifyRtmMandatory}>必达</span>
                      ) : null}
                    </div>
                    {criterion !== undefined ? (
                      onSelectStage !== undefined ? (
                        <button
                          type="button"
                          className={styles.verifyRtmOwnerBtn}
                          data-testid={`mission-drawer-verify-rtm-owner-${row.id}`}
                          title={`跳转至认领阶段 ${criterion.ownerStageId}`}
                          onClick={() => onSelectStage(criterion.ownerStageId, true)}
                        >
                          {criterion.ownerStageId}
                        </button>
                      ) : (
                        <code className={styles.codeChip}>{criterion.ownerStageId}</code>
                      )
                    ) : null}
                  </div>
                  {criterion?.summary ? (
                    <div className={styles.verifyRtmSummary}>{criterion.summary}</div>
                  ) : null}
                  {row.result?.evidence ? (
                    <div className={styles.verifyRtmEvidence}>{row.result.evidence}</div>
                  ) : null}
                  {row.status === 'waived' && row.result?.waiveReason ? (
                    <div className={styles.verifyRtmWaive}>
                      豁免理由：{row.result.waiveReason}
                    </div>
                  ) : null}
                  {mandatoryWaiveViolation ? (
                    <div
                      className={styles.verifyRtmMandatoryWarn}
                      data-testid={`mission-drawer-verify-rtm-mandatory-warn-${row.id}`}
                    >
                      必达项禁自动豁免
                    </div>
                  ) : null}
                </li>
              )
            })}
          </ul>
        </div>
      ) : null}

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
          <span className={styles.dHint} data-testid="mission-drawer-verify-findings-counts">
            {sortedFindings.length === 0 ? '0 项' : findingCountParts.join(' · ')}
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
