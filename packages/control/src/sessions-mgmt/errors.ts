/**
 * sessions-mgmt 的结构化错误。
 *
 * API 适配层只按 `code` 分支（`failureFrom`），不解析错误文本。
 *
 * @module @starhive/control/sessions-mgmt/errors
 */

/** 会话管理错误分类。 */
export type SessionsMgmtErrorCode =
  | 'invalid_project'
  | 'project_not_found'
  | 'invalid_session'
  | 'invalid_clock_reset'

/** 带稳定 `code` 的域错误。 */
export class SessionsMgmtError extends Error {
  readonly code: SessionsMgmtErrorCode
  readonly details: Record<string, unknown>

  constructor(
    code: SessionsMgmtErrorCode,
    message: string,
    details: Record<string, unknown> = {},
    options?: ErrorOptions,
  ) {
    super(message, options)
    this.name = 'SessionsMgmtError'
    this.code = code
    this.details = details
  }
}
