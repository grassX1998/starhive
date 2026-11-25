import type { TaskCiCheck, TaskPrInfo } from '@starhive/protocol'
import { useState, type ReactNode } from 'react'

import type { UiConnection } from '../../conn/UiConnection'
import { TASK_CI_UI } from '../../copy'
import { Icon } from '../../icons'

export interface TaskChecksPopoverProps {
  connection: UiConnection | null
  connectionOpen: boolean
  deviceOnline: boolean
  deviceId: string
  chatId: string
  branch: string
  pr?: TaskPrInfo
  checks: readonly TaskCiCheck[]
  summaryUrl?: string
  onClose: () => void
  onFixCi?: (prompt: string) => void
  onNotice?: (message: string) => void
}

function checkDotTone(check: TaskCiCheck): string {
  if (check.status !== 'completed') {
    return check.status === 'in_progress' ? 'running' : 'pending'
  }
  if (check.conclusion === 'failure' || check.conclusion === 'timed_out') return 'failed'
  if (check.conclusion === 'cancelled') return 'cancelled'
  return 'passed'
}

export function TaskChecksPopover({
  connection,
  connectionOpen,
  deviceOnline,
  deviceId,
  chatId,
  branch,
  pr,
  checks,
  summaryUrl,
  onClose,
  onFixCi,
  onNotice,
}: TaskChecksPopoverProps): ReactNode {
  const [fetchingId, setFetchingId] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)

  const handleFix = async (check: TaskCiCheck): Promise<void> => {
    if (onFixCi === undefined) return
    if (connection?.scm === undefined || !connectionOpen || !deviceOnline) {
      const fallback = TASK_CI_UI.fixPromptHeader({
        branch,
        checkName: check.name,
        ...(pr !== undefined ? { prNumber: pr.number, prUrl: pr.url } : {}),
        ...(check.url !== undefined ? { checkUrl: check.url } : {}),
      })
      onFixCi(fallback)
      onClose()
      return
    }
    setFetchingId(check.id)
    setError(null)
    try {
      const res = await connection.scm.taskFailedCheckLog(deviceId, chatId, check.id)
      const header = TASK_CI_UI.fixPromptHeader({
        branch,
        checkName: res.name || check.name,
        ...(pr !== undefined ? { prNumber: pr.number, prUrl: pr.url } : {}),
        ...(res.url ?? check.url !== undefined ? { checkUrl: res.url ?? check.url } : {}),
      })
      const suffix = res.truncated ? '\n（已自动截取日志末尾 8 KiB）' : ''
      onFixCi(`${header}\n\n\`\`\`\n${res.excerpt}\n\`\`\`${suffix}`)
      onNotice?.(`已将「${check.name}」失败日志填入对话输入区`)
      onClose()
    } catch (failure) {
      const msg =
        typeof failure === 'object' && failure !== null && 'message' in failure
          ? String((failure as { message: unknown }).message)
          : '获取失败日志失败'
      setError(msg)
    } finally {
      setFetchingId(null)
    }
  }

  return (
    <div className="task-checks-pop" role="dialog" aria-label={TASK_CI_UI.checksTitle}>
      <div className="task-checks-head">
        <span>{TASK_CI_UI.checksTitle}</span>
        <div className="task-check-acts">
          {summaryUrl === undefined ? null : (
            <a className="scm-link-btn" href={summaryUrl} target="_blank" rel="noreferrer">
              {TASK_CI_UI.openInBrowser} ↗
            </a>
          )}
          <button type="button" className="ib" aria-label="关闭检查明细" onClick={onClose}>
            <Icon name="x" />
          </button>
        </div>
      </div>

      {error === null ? null : (
        <div className="note err" role="alert">
          <Icon name="alert" />
          <span>{error}</span>
        </div>
      )}

      {checks.length === 0 ? (
        <p className="muted small" style={{ margin: 0 }}>
          {TASK_CI_UI.ciNone}
        </p>
      ) : (
        <div className="task-checks-list">
          {checks.map(check => {
            const tone = checkDotTone(check)
            const isFailed = tone === 'failed'
            const isLoading = fetchingId === check.id
            return (
              <div key={check.id} className="task-check-row">
                <div className="task-check-main">
                  <span className={`task-check-dot ${tone}`} aria-hidden="true" />
                  <span className="task-check-name" title={check.name}>
                    {check.name}
                  </span>
                  {check.durationSec === undefined ? null : (
                    <span className="muted small">{check.durationSec}s</span>
                  )}
                </div>
                <div className="task-check-acts">
                  {check.url === undefined ? null : (
                    <a
                      className="scm-link-btn"
                      href={check.url}
                      target="_blank"
                      rel="noreferrer"
                      title={TASK_CI_UI.openInBrowser}
                    >
                      ↗
                    </a>
                  )}
                  {isFailed && onFixCi !== undefined ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={fetchingId !== null}
                      onClick={() => void handleFix(check)}
                    >
                      {isLoading ? TASK_CI_UI.fetchingLog : TASK_CI_UI.fixWithAgentBtn}
                    </button>
                  ) : null}
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}
