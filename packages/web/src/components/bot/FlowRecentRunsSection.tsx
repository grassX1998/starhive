import type { ScenarioFlowRunRecord } from '@starhive/protocol'
import { useMemo, useState, type ReactNode } from 'react'

import hostStyles from '../hostAgent/HostWorkspace.module.css'

export interface FlowRecentRunsSectionProps {
  recentRuns: readonly ScenarioFlowRunRecord[]
  flowNameById: ReadonlyMap<string, string>
}

function formatRunRelativeTime(iso?: string): string {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const diffMin = Math.max(0, Math.floor((Date.now() - ts) / 60_000))
  if (diffMin < 1) return '刚刚'
  if (diffMin < 60) return `${diffMin}m 前`
  const diffHour = Math.floor(diffMin / 60)
  if (diffHour < 24) return `${diffHour}h 前`
  return `${Math.floor(diffHour / 24)}d 前`
}

function runStatusMeta(run: ScenarioFlowRunRecord): { label: string; pillClass: string } {
  if (run.downgradedReason) {
    return { label: '降级只读', pillClass: `${hostStyles.pill} ${hostStyles.pillWarn}` }
  }
  switch (run.status) {
    case 'running':
      return { label: '执行中', pillClass: `${hostStyles.pill} ${hostStyles.pillRun}` }
    case 'failed':
      return { label: '失败', pillClass: `${hostStyles.pill} ${hostStyles.pillErr}` }
    case 'timed_out':
      return { label: '超时', pillClass: `${hostStyles.pill} ${hostStyles.pillErr}` }
    case 'skipped':
      return { label: '已跳过', pillClass: hostStyles.pill ?? '' }
    case 'silent':
      return { label: '静默通过', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
    case 'notified':
      return { label: '已通知', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
    default:
      return { label: '成功', pillClass: `${hostStyles.pill} ${hostStyles.pillOk}` }
  }
}

function sanitizeRunSummary(raw?: string): string {
  if (!raw) return ''
  return raw
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '')
    .replace(/[（(]\s*[）)]/g, '')
    .replace(/(?:\/[A-Za-z0-9._-]+){2,}\/([A-Za-z0-9._-]+)/g, '$1')
    .replace(/[A-Za-z]:\\(?:[^\\\s]+\\)+([^\\\s]+)/g, '$1')
    .replace(/\s+/g, ' ')
    .trim()
}

/** Unified Flows 面板下的「最近执行轨迹」默认折叠区块，异常时折叠态显示警示胶囊。 */
export function FlowRecentRunsSection({
  recentRuns,
  flowNameById,
}: FlowRecentRunsSectionProps): ReactNode {
  const [runsExpanded, setRunsExpanded] = useState(false)
  const [expandedRunIds, setExpandedRunIds] = useState<Record<string, boolean>>({})

  const abnormalRunCount = useMemo(
    () =>
      recentRuns.filter(
        r => r.status === 'failed' || r.status === 'timed_out' || Boolean(r.downgradedReason),
      ).length,
    [recentRuns],
  )

  if (recentRuns.length === 0) return null

  return (
    <div
      data-testid="flow-recent-runs"
      style={{
        display: 'flex',
        flexDirection: 'column',
        marginTop: 4,
        borderRadius: 8,
        border: '1px solid var(--line)',
        background: 'var(--sub)',
        overflow: 'hidden',
        minWidth: 0,
      }}
    >
      <button
        type="button"
        data-testid="flow-recent-runs-toggle"
        aria-expanded={runsExpanded}
        onClick={() => setRunsExpanded(v => !v)}
        style={{
          width: '100%',
          border: 0,
          background: 'transparent',
          color: 'var(--muted)',
          padding: '7px 10px',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: 6,
          fontSize: 11.5,
          fontWeight: 600,
          cursor: 'pointer',
          textAlign: 'left',
          minWidth: 0,
        }}
      >
        <span style={{ display: 'inline-flex', alignItems: 'center', gap: 6, minWidth: 0 }}>
          <span>最近执行轨迹（{recentRuns.length}）</span>
          {abnormalRunCount > 0 ? (
            <span
              className={`${hostStyles.pill} ${hostStyles.pillWarn}`}
              data-testid="flow-recent-runs-alert"
            >
              {abnormalRunCount} 异常
            </span>
          ) : null}
        </span>
        <span style={{ fontWeight: 400, fontSize: 11, color: 'var(--faint)', flex: 'none' }}>
          {runsExpanded ? '收起 ▴' : '展开 ▾'}
        </span>
      </button>
      {runsExpanded ? (
        <div
          data-testid="flow-recent-runs-list"
          style={{
            display: 'flex',
            flexDirection: 'column',
            gap: 4,
            padding: '6px 8px 8px',
            borderTop: '1px solid var(--line)',
            minWidth: 0,
          }}
        >
          {recentRuns.slice(0, 6).map(run => {
            const meta = runStatusMeta(run)
            const isOpen = expandedRunIds[run.runId] === true
            const flowTitle = flowNameById.get(run.flowId) ?? run.triggerSource
            const relTime = formatRunRelativeTime(run.finishedAt ?? run.startedAt)
            const cleanSummary =
              sanitizeRunSummary(run.summary) ||
              (run.downgradedReason ? '已按安全策略降级执行（点击查看原因）' : '执行完成')
            return (
              <div
                key={run.runId}
                data-testid={`flow-run-row-${run.runId}`}
                style={{
                  borderRadius: 6,
                  border: `1px solid ${isOpen ? 'var(--line-strong)' : 'transparent'}`,
                  background: isOpen ? 'var(--card)' : 'transparent',
                  minWidth: 0,
                }}
              >
                <button
                  type="button"
                  aria-expanded={isOpen}
                  data-testid={`flow-run-toggle-${run.runId}`}
                  onClick={() =>
                    setExpandedRunIds(prev => ({ ...prev, [run.runId]: !isOpen }))
                  }
                  style={{
                    width: '100%',
                    border: 0,
                    background: 'transparent',
                    color: 'inherit',
                    textAlign: 'left',
                    padding: '5px 6px',
                    display: 'flex',
                    flexDirection: 'column',
                    gap: 3,
                    cursor: 'pointer',
                    minWidth: 0,
                  }}
                >
                  <div
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 6,
                      minWidth: 0,
                      fontSize: 11,
                    }}
                  >
                    <span
                      style={{
                        display: 'inline-flex',
                        alignItems: 'center',
                        gap: 5,
                        minWidth: 0,
                        overflow: 'hidden',
                      }}
                    >
                      <span className={meta.pillClass}>{meta.label}</span>
                      <span
                        style={{
                          fontWeight: 550,
                          color: 'var(--text)',
                          overflow: 'hidden',
                          textOverflow: 'ellipsis',
                          whiteSpace: 'nowrap',
                        }}
                        title={flowTitle}
                      >
                        {flowTitle}
                      </span>
                      {run.guardBlocks && run.guardBlocks.length > 0 ? (
                        <span className={`${hostStyles.pill} ${hostStyles.pillWarn}`}>
                          安全拦截 {run.guardBlocks.length}
                        </span>
                      ) : null}
                    </span>
                    <span style={{ color: 'var(--faint)', flex: 'none', whiteSpace: 'nowrap' }}>
                      {relTime || (isOpen ? '▴' : '▾')}
                    </span>
                  </div>
                  <div
                    style={{
                      fontSize: 11,
                      color: 'var(--muted)',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      whiteSpace: 'nowrap',
                    }}
                    title={cleanSummary}
                  >
                    {cleanSummary}
                  </div>
                </button>
                {isOpen ? (
                  <div
                    data-testid={`flow-run-detail-${run.runId}`}
                    style={{
                      margin: '0 6px 6px',
                      padding: '6px 8px',
                      borderRadius: 5,
                      background: 'var(--sub)',
                      border: '1px solid var(--line)',
                      fontFamily: 'var(--mono)',
                      fontSize: 10.5,
                      color: 'var(--muted)',
                      display: 'flex',
                      flexDirection: 'column',
                      gap: 3,
                      wordBreak: 'break-all',
                    }}
                  >
                    <div>
                      runId: {run.runId} · source: {run.triggerSource}
                      {run.trustTier ? ` · tier: ${run.trustTier}` : ''}
                      {run.attentionOutcome ? ` · attention: ${run.attentionOutcome}` : ''}
                    </div>
                    {run.downgradedReason ? (
                      <div style={{ color: 'var(--warn)' }}>
                        降级原因：{run.downgradedReason}
                      </div>
                    ) : null}
                    {run.guardBlocks && run.guardBlocks.length > 0 ? (
                      <div>guardBlocks: {run.guardBlocks.join(', ')}</div>
                    ) : null}
                    {run.summary ? <div>raw: {run.summary}</div> : null}
                  </div>
                ) : null}
              </div>
            )
          })}
        </div>
      ) : null}
    </div>
  )
}
