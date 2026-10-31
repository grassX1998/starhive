/**
 * Neutral error card for the SSH registration and credential flow (demo v1).
 *
 * The title/copy come from the stable whitelist in `common.ts`; the raw server
 * message (which may carry SSH output) is never rendered. Unknown codes are
 * normalized and paired with a generic safe copy.
 *
 * @module @starhive/web/views/device/ErrorNotice
 */
import type { ReactNode } from 'react'
import { errorDetailOf, errorDetailOfCode, type ErrorDetail } from './common'

export interface ErrorNoticeProps {
  readonly error?: unknown
  readonly code?: string
  readonly action?: ReactNode
  readonly testId?: string
}

export function ErrorNotice({ error, code, action, testId }: ErrorNoticeProps) {
  const detail: ErrorDetail =
    code !== undefined ? errorDetailOfCode(code) : errorDetailOf(error)
  return (
    <div
      className="sh-device-errorbox"
      role="alert"
      data-device-error-notice={detail.code}
      data-device-error-title={detail.title}
      data-testid={testId}
    >
      <strong>{detail.title}</strong>
      <p>{detail.copy}</p>
      <code>{detail.code}</code>
      {action === undefined ? null : <div className="sh-device-dialog-actions">{action}</div>}
    </div>
  )
}
