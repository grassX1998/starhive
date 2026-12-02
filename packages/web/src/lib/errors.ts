import { isApiError } from '../api/client'
import { ConnectionError } from '../conn/types'
import { apiErrorText, networkErrorText } from '../copy'

/** 把 API / WS 连接错误转换为统一面向用户的中文错误文案。 */
export function humanError(error: unknown): string {
  if (error instanceof ConnectionError) return apiErrorText(0, error.code)
  if (isApiError(error)) return apiErrorText(error.status, error.code)
  return networkErrorText()
}
