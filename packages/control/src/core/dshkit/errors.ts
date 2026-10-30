/**
 * dshkit 的结构化错误。
 *
 * 上层（mainagent / tasks 域）只按 `code` 分支，不解析 DSH 原生错误文本：
 * DSH 的错误类与消息属于升级漂移面，统一在驱动边界被压平到这里。
 *
 * @module @starhive/control/core/dshkit/errors
 */

/** dshkit 错误分类；M1 先收口这些，后续域如需细分再加值。 */
export type DshKitErrorCode =
  | 'session_not_found'
  | 'session_create_failed'
  | 'resume_failed'
  | 'prompt_failed'
  | 'prompt_timeout'
  | 'cancel_failed'
  | 'transcript_read_failed'
  | 'session_list_failed'
  | 'archive_failed'
  | 'archive_active'
  | 'unarchive_failed'
  | 'pin_failed'
  | 'tool_registration_failed'
  | 'driver_failed'

/** 带稳定 `code` 的适配层错误。 */
export class DshKitError extends Error {
  /** 稳定错误分类。 */
  readonly code: DshKitErrorCode

  constructor(code: DshKitErrorCode, message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = 'DshKitError'
    this.code = code
  }
}

/** 判断一个值是否是 dshkit 结构化错误。 */
export function isDshKitError(value: unknown): value is DshKitError {
  return value instanceof DshKitError
}

/** 读取任意错误的名字，用于识别 DSH 错误类（不依赖 import）。 */
export function errorName(error: unknown): string {
  return error instanceof Error ? error.name : ''
}

/** 把任意抛出值压平为 dshkit 错误；已是结构化错误时原样返回。 */
export function normalizeError(error: unknown, fallback: DshKitErrorCode): DshKitError {
  if (isDshKitError(error)) return error
  const message = error instanceof Error ? error.message : String(error)
  return new DshKitError(fallback, message, { cause: error })
}

/** 把 DSH 原生错误压平；会话不存在类错误统一为 `session_not_found`。 */
export function normalizeDshError(error: unknown, fallback: DshKitErrorCode): DshKitError {
  if (isDshKitError(error)) return error
  const name = errorName(error)
  if (name === 'SessionPersistenceNotFoundError' || name === 'WorkspaceUnknownSessionError') {
    const message = error instanceof Error ? error.message : String(error)
    return new DshKitError('session_not_found', message, { cause: error })
  }
  if (name === 'WorkspaceActiveSessionError') {
    const message = error instanceof Error ? error.message : String(error)
    return new DshKitError('archive_active', message, { cause: error })
  }
  return normalizeError(error, fallback)
}
